/*
 * Library sync protocol — Postgres RPC / RLS tests.
 *
 * Runs the real Supabase migration against PGlite (an in-process Postgres WASM
 * build). No Docker, psql, or Supabase CLI is required.
 *
 *   npm install --no-save @electric-sql/pglite@0.2.17
 *   NODE_PATH=node_modules node tests/library-sync-postgres.cjs
 *
 * Covers: migration apply (fresh + legacy backfill, rerunnable), sync_push
 * idempotency/per-mutation acks, set_liked(bool), per-field patches, delete-wins
 * tombstones, cursor pagination/hasMore/future-cursor reset, compaction floor
 * snapshot reset, authenticated RLS isolation, and direct-write denial.
 */
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { PGlite } = require("@electric-sql/pglite");

const migrationPath = path.join(
  __dirname,
  "..",
  "supabase",
  "migrations",
  "20261231000000_library_sync_protocol.sql",
);
const migrationSql = fs.readFileSync(migrationPath, "utf8");

const USER_A = "11111111-1111-7111-8111-111111111111";
const USER_B = "22222222-2222-7222-8222-222222222222";

let mutationCounter = 0;
let entryCounter = 0;

function mutationId() {
  mutationCounter += 1;
  return `01900000-0000-7000-8000-${mutationCounter.toString(16).padStart(12, "0")}`;
}

function entryId() {
  entryCounter += 1;
  return `01900000-0000-7000-9000-${entryCounter.toString(16).padStart(12, "0")}`;
}

function mutation(type, fields) {
  return {
    id: mutationId(),
    type,
    deviceId: "test-device",
    clientSeq: mutationCounter,
    createdAt: new Date().toISOString(),
    ...fields,
  };
}

async function createDb({ legacy = false } = {}) {
  const db = new PGlite();
  await db.exec(`
    create schema if not exists auth;
    create table auth.users (id uuid primary key, email text);
    create or replace function auth.uid() returns uuid language sql stable as $$
      select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
    $$;
    do $$ begin
      if not exists (select 1 from pg_roles where rolname = 'authenticated') then
        create role authenticated nologin;
      end if;
      if not exists (select 1 from pg_roles where rolname = 'anon') then
        create role anon nologin;
      end if;
    end $$;
    grant usage on schema public, auth to authenticated, anon;
    grant select on auth.users to authenticated;
    grant execute on function auth.uid() to authenticated, anon;
    insert into auth.users (id, email) values
      ('${USER_A}', 'a@example.test'),
      ('${USER_B}', 'b@example.test');
  `);
  if (legacy) await createLegacySchema(db);
  return db;
}

async function createLegacySchema(db) {
  await db.exec(`
    create table public.playlists (
      id uuid primary key,
      user_id uuid references auth.users(id) on delete cascade,
      client_playlist_id text,
      name text,
      description text,
      created_at timestamptz,
      updated_at timestamptz,
      created_at_client timestamptz
    );
    create table public.playlist_tracks (
      id uuid primary key,
      playlist_id uuid references public.playlists(id) on delete cascade,
      user_id uuid references auth.users(id) on delete cascade,
      track_id text,
      source text,
      created_at timestamptz,
      updated_at timestamptz
    );
    create table public.liked_tracks (
      id uuid primary key,
      user_id uuid references auth.users(id) on delete cascade,
      track_id text,
      source text,
      created_at timestamptz,
      updated_at timestamptz
    );
  `);
}

async function asUser(db, uid, fn) {
  await db.exec("begin");
  try {
    await db.query("select set_config('request.jwt.claim.sub', $1, true)", [uid || ""]);
    await db.exec("set local role authenticated");
    const result = await fn();
    await db.exec("commit");
    return result;
  } catch (error) {
    await db.exec("rollback");
    throw error;
  }
}

async function asRole(db, role, fn) {
  await db.exec("begin");
  try {
    await db.exec(`set local role ${role}`);
    const result = await fn();
    await db.exec("commit");
    return result;
  } catch (error) {
    await db.exec("rollback");
    throw error;
  }
}

async function push(db, uid, mutations, device = "device-1") {
  const result = await asUser(db, uid, () =>
    db.query("select public.sync_push($1, $2::jsonb) as result", [device, JSON.stringify(mutations)]),
  );
  return result.rows[0].result;
}

async function pull(db, uid, cursor) {
  const result = await asUser(db, uid, () =>
    db.query("select public.sync_pull($1) as result", [cursor]),
  );
  return result.rows[0].result;
}

function likedKeys(snapshot) {
  return snapshot.liked.map((item) => `${item.source || "unknown"}:${item.trackId}`).sort();
}

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

test("fresh migration applies; authenticated RPC works; RLS isolates users; direct writes denied", async () => {
  const db = await createDb();
  await db.exec(migrationSql);

  // Re-applying the migration is safe (fresh DB has no legacy tables).
  await db.exec(migrationSql);

  const first = await push(db, USER_A, [
    mutation("liked.set", { trackId: "a-track", source: "youtube", liked: true }),
  ]);
  assert.equal(first.results.length, 1);
  assert.equal(first.results[0].applied, true);
  assert.equal(first.cursor, "1");

  const second = await push(db, USER_B, [
    mutation("liked.set", { trackId: "b-track", source: "youtube", liked: true }),
  ]);
  assert.equal(second.results[0].applied, true);

  const rowA = await asUser(db, USER_A, () => db.query("select track_id, user_id from public.library_sync_liked"));
  assert.deepEqual(rowA.rows.map((row) => row.track_id), ["a-track"]);
  assert.equal(rowA.rows[0].user_id, USER_A);

  const rowB = await asUser(db, USER_B, () => db.query("select track_id, user_id from public.library_sync_liked"));
  assert.deepEqual(rowB.rows.map((row) => row.track_id), ["b-track"]);

  // No INSERT/UPDATE/DELETE grants to authenticated: direct writes are rejected.
  await assert.rejects(
    asUser(db, USER_A, () =>
      db.query("insert into public.library_sync_liked (user_id, track_id, source, liked) values ($1, 'x', 'youtube', true)", [USER_A]),
    ),
    /permission denied/i,
  );
  await assert.rejects(
    asUser(db, USER_A, () =>
      db.query("update public.library_sync_liked set liked = false where track_id = 'a-track'"),
    ),
    /permission denied/i,
  );

  // anon has no EXECUTE on the RPCs.
  await assert.rejects(
    asRole(db, "anon", () => db.query("select public.sync_pull('0')")),
    /permission denied/i,
  );

  // authenticated with no JWT sub is rejected by the RPC guard.
  await assert.rejects(
    asUser(db, "", () => db.query("select public.sync_pull('0')")),
    /Not authenticated/i,
  );

  // RLS denies reading the other user's rows even with a direct select.
  const cross = await asUser(db, USER_A, () =>
    db.query("select * from public.library_sync_liked where user_id = $1", [USER_B]),
  );
  assert.equal(cross.rows.length, 0);

  await db.close();
});

test("sync_push is idempotent per mutation; duplicate retries do not append changes", async () => {
  const db = await createDb();
  await db.exec(migrationSql);

  const m1 = mutation("liked.set", { trackId: "dup-track", source: "youtube", liked: true });
  const m2 = mutation("liked.set", { trackId: "same-batch", source: "soundcloud", liked: true });
  const batch = [m1, m2, { ...m2 }];

  const first = await push(db, USER_A, batch);
  assert.deepEqual(first.results.map((item) => item.applied), [true, true, true]);
  assert.equal(first.results[0].duplicate, false);
  assert.equal(first.results[1].duplicate, false);
  assert.equal(first.results[2].duplicate, true);
  assert.equal(first.results[1].seq, first.results[2].seq);
  assert.equal(first.results[2].applied, true);
  assert.equal(first.cursor, "2");

  const retry = await push(db, USER_A, [m1, m2]);
  assert.deepEqual(retry.results.map((item) => item.duplicate), [true, true]);
  assert.deepEqual(retry.results.map((item) => item.applied), [true, true]);
  assert.deepEqual(retry.results.map((item) => item.seq), ["1", "2"]);
  assert.equal(retry.cursor, "2");

  const counts = await asUser(db, USER_A, async () => {
    const changes = await db.query("select count(*)::int as count from public.library_sync_changes");
    const processed = await db.query("select count(*)::int as count from public.library_sync_processed_mutations");
    return { changes: changes.rows[0].count, processed: processed.rows[0].count };
  });
  assert.deepEqual(counts, { changes: 2, processed: 2 });

  // Retry after a new mutation still returns original acks, not new seqs.
  const m3 = mutation("liked.set", { trackId: "third", source: "youtube", liked: true });
  const after = await push(db, USER_A, [m1, m3]);
  assert.equal(after.results[0].duplicate, true);
  assert.equal(after.results[0].seq, "1");
  assert.equal(after.results[1].seq, "3");
  assert.equal(after.cursor, "3");

  await db.close();
});

test("delete wins, tombstones persist, patches are per-field, and liked is a bool set", async () => {
  const db = await createDb();
  await db.exec(migrationSql);

  const playlistId = "playlist-1";
  const e1 = entryId();
  const e2 = entryId();
  const e3 = entryId();

  const created = await push(db, USER_A, [
    mutation("playlist.create", {
      playlistId,
      name: "Original",
      description: "Original description",
      createdAtClient: 1000,
    }),
    mutation("entry.add", { playlistId, entryId: e1, trackId: "track-1", source: "youtube", rank: 1000000 }),
    mutation("entry.add", { playlistId, entryId: e2, trackId: "track-2", source: "youtube", rank: 2000000 }),
    mutation("liked.set", { trackId: "liked-1", source: "youtube", liked: true }),
  ]);
  assert.equal(created.results.every((item) => item.applied), true);

  // Per-field patches do not clobber untouched fields.
  await push(db, USER_A, [
    mutation("playlist.patch", { playlistId, patch: { name: "Renamed" } }),
  ]);
  await push(db, USER_A, [
    mutation("playlist.patch", { playlistId, patch: { description: "New description" } }),
  ]);
  // Reorder entry-2 before entry-1 using a fractional rank.
  const moved = await push(db, USER_A, [
    mutation("entry.move", { playlistId, entryId: e2, rank: 500000 }),
  ]);
  assert.equal(moved.results[0].applied, true);

  // set_liked(bool) semantics, never a toggle: true -> false -> true; old retry is a duplicate.
  const unlikeMove = await push(db, USER_A, [
    mutation("liked.set", { trackId: "liked-1", source: "youtube", liked: false }),
  ]);
  assert.equal(unlikeMove.results[0].applied, true);
  let snapshot = await pull(db, USER_A, "0");
  assert.equal(snapshot.mode, "snapshot");
  assert.deepEqual(likedKeys(snapshot.snapshot), []);
  assert.equal(snapshot.snapshot.playlists[0].name, "Renamed");
  assert.equal(snapshot.snapshot.playlists[0].description, "New description");
  assert.deepEqual(snapshot.snapshot.playlists[0].entries.map((entry) => entry.entryId), [e2, e1]);

  const likeAgain = await push(db, USER_A, [
    mutation("liked.set", { trackId: "liked-1", source: "youtube", liked: true }),
  ]);
  assert.equal(likeAgain.results[0].applied, true);
  snapshot = await pull(db, USER_A, "0");
  assert.deepEqual(likedKeys(snapshot.snapshot), ["youtube:liked-1"]);

  // entry.remove writes a tombstone; late entry.add with the removed entry id is rejected.
  const removeEntry = await push(db, USER_A, [
    mutation("entry.remove", { playlistId, entryId: e1 }),
  ]);
  assert.equal(removeEntry.results[0].applied, true);
  const lateEntry = await push(db, USER_A, [
    mutation("entry.add", { playlistId, entryId: e1, trackId: "track-1", source: "youtube", rank: 1000 }),
  ]);
  assert.equal(lateEntry.results[0].applied, false);
  assert.equal(lateEntry.results[0].reason, "entry_deleted");

  snapshot = await pull(db, USER_A, "0");
  assert.deepEqual(snapshot.snapshot.playlists[0].entries.map((entry) => entry.entryId), [e2]);
  assert.equal(snapshot.snapshot.tombstones.entries.includes(e1), true);

  // Duplicate entry.add with a new mutation id for an existing live entry is rejected.
  const e2New = await push(db, USER_A, [
    mutation("entry.add", { playlistId, entryId: e3, trackId: "track-3", source: "youtube", rank: 3000000 }),
    mutation("entry.add", { playlistId, entryId: e3, trackId: "track-3", source: "youtube", rank: 3000000 }),
  ]);
  assert.equal(e2New.results[0].applied, true);
  assert.equal(e2New.results[1].applied, false);
  assert.equal(e2New.results[1].reason, "entry_exists");

  // Playlist delete wins against later patch/entry/create operations.
  const deleted = await push(db, USER_A, [
    mutation("playlist.delete", { playlistId }),
  ]);
  assert.equal(deleted.results[0].applied, true);

  const lateOps = await push(db, USER_A, [
    mutation("playlist.patch", { playlistId, patch: { name: "Zombie" } }),
    mutation("entry.add", { playlistId, entryId: entryId(), trackId: "track-9", source: "youtube", rank: 1 }),
    mutation("playlist.create", { playlistId, name: "Zombie", description: "", createdAtClient: 2000 }),
  ]);
  assert.deepEqual(lateOps.results.map((item) => item.applied), [false, false, false]);
  assert.equal(lateOps.results[0].reason, "playlist_deleted_or_missing");
  assert.equal(lateOps.results[1].reason, "playlist_deleted_or_missing");
  assert.equal(lateOps.results[2].reason, "playlist_deleted");

  snapshot = await pull(db, USER_A, "0");
  assert.equal(snapshot.mode, "snapshot");
  assert.deepEqual(snapshot.snapshot.playlists, []);
  assert.equal(snapshot.snapshot.tombstones.playlists.includes(playlistId), true);
  assert.equal(snapshot.snapshot.tombstones.entries.includes(e1), true);

  // Invalid mutations are reported per mutation and do not abort the batch.
  const invalidBatch = await push(db, USER_A, [
    { id: "not-a-uuid", type: "liked.set", trackId: "x", source: "youtube", liked: true },
    mutation("unknown.type", {}),
    mutation("entry.add", { playlistId, entryId: entryId(), trackId: "", source: "youtube", rank: 1 }),
    mutation("liked.set", { trackId: "valid-after-invalid", source: "youtube", liked: true }),
  ]);
  assert.equal(invalidBatch.results.length, 4);
  assert.equal(invalidBatch.results[0].applied, false);
  assert.equal(invalidBatch.results[0].reason, "invalid_mutation");
  assert.equal(invalidBatch.results[1].applied, false);
  assert.equal(invalidBatch.results[1].reason, "unknown_mutation_type");
  assert.equal(invalidBatch.results[2].applied, false);
  assert.equal(invalidBatch.results[2].reason, "invalid_mutation");
  assert.equal(invalidBatch.results[3].applied, true);

  // Batch size limit.
  const tooMany = Array.from({ length: 201 }, () =>
    mutation("liked.set", { trackId: "limit", source: "youtube", liked: true }),
  );
  await assert.rejects(push(db, USER_A, tooMany), /too large/i);

  await db.close();
});

test("cursor pagination, hasMore, snapshot reset for stale/future cursors, invalid cursor", async () => {
  const db = await createDb();
  await db.exec(migrationSql);

  const makes = [];
  for (let i = 0; i < 505; i += 1) {
    makes.push(mutation("liked.set", { trackId: `page-${i}`, source: "youtube", liked: true }));
  }
  const p1 = await push(db, USER_A, makes.slice(0, 200));
  const p2 = await push(db, USER_A, makes.slice(200, 400));
  const p3 = await push(db, USER_A, makes.slice(400, 505));
  assert.equal(p1.cursor, "200");
  assert.equal(p2.cursor, "400");
  assert.equal(p3.cursor, "505");

  // cursor 0 with existing history returns the snapshot baseline.
  const base = await pull(db, USER_A, "0");
  assert.equal(base.mode, "snapshot");
  assert.equal(base.reset, false);
  assert.equal(base.cursor, "505");
  assert.equal(base.snapshot.liked.length, 505);

  // Cursor "1" gets the first 500 delta items and hasMore.
  const page1 = await pull(db, USER_A, "1");
  assert.equal(page1.mode, "delta");
  assert.equal(page1.changes.length, 500);
  assert.equal(page1.hasMore, true);
  assert.equal(page1.cursor, "501");
  assert.equal(page1.changes[0].seq, "2");
  assert.equal(page1.changes[499].seq, "501");
  assert.equal(page1.changes[0].mutationId, makes[1].id);

  const page2 = await pull(db, USER_A, page1.cursor);
  assert.equal(page2.mode, "delta");
  assert.equal(page2.changes.length, 4);
  assert.equal(page2.hasMore, false);
  assert.equal(page2.cursor, "505");

  const tail = await pull(db, USER_A, "500");
  assert.equal(tail.changes.length, 5);
  assert.deepEqual(tail.changes.map((item) => item.seq), ["501", "502", "503", "504", "505"]);
  assert.equal(tail.hasMore, false);

  const empty = await pull(db, USER_A, "505");
  assert.equal(empty.mode, "delta");
  assert.deepEqual(empty.changes, []);
  assert.equal(empty.cursor, "505");

  // Future cursor is reset to a snapshot; stale cursor too (no compaction here).
  const future = await pull(db, USER_A, "999");
  assert.equal(future.mode, "snapshot");
  assert.equal(future.reset, true);
  assert.equal(future.cursor, "505");

  await assert.rejects(pull(db, USER_A, "abc"), /Invalid cursor/i);
  await assert.rejects(pull(db, USER_A, "-1"), /Invalid cursor/i);

  const emptyPush = await push(db, USER_A, []);
  assert.deepEqual(emptyPush.results, []);
  assert.equal(emptyPush.cursor, "505");

  await db.close();
});

test("legacy backfill preserves playlists, track order and likes; baseline cursor serves snapshot and future pushes continue", async () => {
  const db = await createDb({ legacy: true });
  await db.exec(`
    insert into public.playlists (id, user_id, client_playlist_id, name, description, created_at, updated_at, created_at_client)
    values (
      'aaaaaaaa-aaaa-7aaa-8aaa-aaaaaaaaaaaa', '${USER_A}', 'legacy-playlist', 'Legacy',
      'Old description', '2026-01-02T03:04:05Z', '2026-01-02T03:04:05Z', '2026-01-02T03:04:05Z'
    );
    insert into public.playlist_tracks (id, playlist_id, user_id, track_id, source, created_at, updated_at)
    values
      ('bbbbbbbb-bbbb-7bbb-8bbb-bbbbbbbbbbb1', 'aaaaaaaa-aaaa-7aaa-8aaa-aaaaaaaaaaaa', '${USER_A}', 'legacy-b', 'youtube', '2026-01-02T03:04:06Z', '2026-01-02T03:04:06Z'),
      ('bbbbbbbb-bbbb-7bbb-8bbb-bbbbbbbbbbb2', 'aaaaaaaa-aaaa-7aaa-8aaa-aaaaaaaaaaaa', '${USER_A}', 'legacy-a', 'youtube', '2026-01-02T03:04:05Z', '2026-01-02T03:04:05Z');
    insert into public.liked_tracks (id, user_id, track_id, source, created_at, updated_at)
    values ('cccccccc-cccc-7ccc-8ccc-cccccccccccc', '${USER_A}', 'legacy-liked', 'SoundCloud', '2026-01-02T03:04:07Z', '2026-01-02T03:04:07Z');
  `);

  await db.exec(migrationSql);
  // Re-running migration is safe and does not duplicate entities.
  await db.exec(migrationSql);

  const baseline = await pull(db, USER_A, "0");
  assert.equal(baseline.mode, "snapshot");
  assert.equal(baseline.reset, false);
  assert.equal(Number(baseline.cursor) > 0, true);
  assert.equal(baseline.snapshot.playlists.length, 1);
  const playlist = baseline.snapshot.playlists[0];
  assert.equal(playlist.playlistId, "legacy-playlist");
  assert.equal(playlist.name, "Legacy");
  assert.equal(playlist.description, "Old description");
  assert.deepEqual(playlist.entries.map((entry) => entry.trackId), ["legacy-a", "legacy-b"]);
  assert.deepEqual(likedKeys(baseline.snapshot), ["soundcloud:legacy-liked"]);

  // A baseline cursor is returned in the snapshot and can be used for deltas.
  const cursor = baseline.cursor;
  const pushed = await push(db, USER_A, [
    mutation("liked.set", { trackId: "post-migration", source: "youtube", liked: true }),
  ]);
  assert.equal(pushed.results[0].applied, true);
  assert.equal(Number(pushed.cursor) > Number(cursor), true);
  const delta = await pull(db, USER_A, cursor);
  assert.equal(delta.mode, "delta");
  assert.equal(delta.changes.length, 1);
  assert.equal(delta.changes[0].mutation.type, "liked.set");
  assert.equal(delta.cursor, pushed.cursor);

  // Existing legacy entry ids are deterministic md5(uuid) and stable across reruns.
  const entryIds = playlist.entries.map((entry) => entry.entryId).sort();
  assert.equal(new Set(entryIds).size, 2);

  await db.close();
});

test("empty legacy tables do not reserve a baseline; fresh cursor starts empty", async () => {
  const db = await createDb({ legacy: true });
  await db.exec(migrationSql);
  const empty = await pull(db, USER_A, "0");
  assert.equal(empty.mode, "delta");
  assert.equal(empty.cursor, "0");
  assert.deepEqual(empty.changes, []);

  const pushed = await push(db, USER_A, [
    mutation("liked.set", { trackId: "only-after", source: "youtube", liked: true }),
  ]);
  assert.equal(pushed.results[0].applied, true);
  assert.equal(pushed.cursor, "1");
  await db.close();
});

test("compaction floor: 5,100 mutations compact to 1,000 changes and stale cursors reset via snapshot", async () => {
  const db = await createDb();
  await db.exec(migrationSql);

  const total = 5100;
  let cursor = "0";
  for (let start = 0; start < total; start += 200) {
    const batch = [];
    for (let i = start; i < Math.min(start + 200, total); i += 1) {
      batch.push(mutation("liked.set", { trackId: `compact-${i}`, source: "youtube", liked: true }));
    }
    const result = await push(db, USER_A, batch);
    assert.equal(result.results.every((item) => item.applied), true);
    cursor = result.cursor;
  }
  assert.equal(cursor, String(total));

  const admin = await db.query(`
    select last_seq::text, compaction_floor_seq::text, gone_before_seq::text, gone_floor_xid > 0 as xid_ok
    from public.library_sync_state where user_id = $1
  `, [USER_A]);
  assert.equal(admin.rows[0].last_seq, "5100");
  assert.equal(admin.rows[0].compaction_floor_seq, "4100");
  assert.equal(admin.rows[0].gone_before_seq, "4100");
  assert.equal(admin.rows[0].xid_ok, true);

  const counts = await asUser(db, USER_A, () =>
    db.query("select count(*)::int as count from public.library_sync_changes"),
  );
  assert.equal(counts.rows[0].count, 1000);

  // Cursor inside the compacted range resets to a complete snapshot.
  const reset = await pull(db, USER_A, "100");
  assert.equal(reset.mode, "snapshot");
  assert.equal(reset.reset, true);
  assert.equal(reset.cursor, "5100");
  assert.equal(reset.snapshotFloor, "4100");
  assert.equal(reset.snapshot.liked.length, 5100);

  // Cursor above the floor still receives a bounded delta.
  const delta = await pull(db, USER_A, "4200");
  assert.equal(delta.mode, "delta");
  assert.equal(delta.changes.length, 500);
  assert.equal(delta.changes[0].seq, "4201");
  assert.equal(delta.cursor, "4700");
  assert.equal(delta.hasMore, true);
  const deltaPage2 = await pull(db, USER_A, delta.cursor);
  assert.equal(deltaPage2.changes.length, 400);
  assert.equal(deltaPage2.changes[0].seq, "4701");
  assert.equal(deltaPage2.cursor, "5100");
  assert.equal(deltaPage2.hasMore, false);

  // New push gets seq > 5100 and is visible from the compacted cursor.
  const next = await push(db, USER_A, [
    mutation("liked.set", { trackId: "after-compaction", source: "youtube", liked: true }),
  ]);
  assert.equal(next.results[0].seq, "5101");
  const after = await pull(db, USER_A, "5100");
  assert.equal(after.mode, "delta");
  assert.equal(after.changes.length, 1);
  assert.equal(after.changes[0].seq, "5101");
  assert.equal(after.cursor, "5101");

  await db.close();
});

async function main() {
  let failed = 0;
  console.log("Library sync Postgres tests (PGlite) using supabase/migrations/20261231000000_library_sync_protocol.sql");
  for (const item of tests) {
    const started = Date.now();
    try {
      await item.fn();
      console.log(`ok   ${item.name} (${Date.now() - started}ms)`);
    } catch (error) {
      failed += 1;
      console.log(`FAIL ${item.name}`);
      console.log(`  ${error && error.stack ? error.stack.split("\n").slice(0, 8).join("\n  ") : error}`);
    }
  }
  console.log(`\n${tests.length - failed}/${tests.length} checks passed`);
  if (failed > 0) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
