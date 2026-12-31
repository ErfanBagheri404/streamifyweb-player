-- Streamify library sync: server-authoritative operation protocol.
-- Deploy before releasing web/desktop/mobile builds with operation sync.
--
-- Design:
--   * UI keeps local truth; each user action becomes an idempotent mutation
--     with a client UUIDv7 and is pushed through sync_push.
--   * Server rows are per entity (playlist, entry, liked set bool), never
--     whole-array delete+reinsert. Entries have their own UUID + fractional rank.
--   * processed_mutations gives per-mutation idempotency; library_sync_changes
--     is the ordered delta log consumed by sync_pull with a cursor.
--   * Deletes write tombstones and win over stale creates/adds. Tombstones are
--     returned in snapshots and as change-log mutations.
--   * Cursors older than compaction_floor_seq (or ahead of last_seq) receive a
--     fresh snapshot (snapshot-floor reset). gone markers + xid floor support
--     safe purge/compaction by maintenance jobs.

create table if not exists public.library_sync_state (
  user_id uuid primary key references auth.users(id) on delete cascade,
  last_seq bigint not null default 0,
  compaction_floor_seq bigint not null default 0,
  gone_before_seq bigint not null default 0,
  gone_floor_xid bigint not null default txid_current(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.library_sync_playlists (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  client_playlist_id text not null,
  name text not null default '',
  description text not null default '',
  created_at_client bigint not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  unique (user_id, client_playlist_id)
);

create table if not exists public.library_sync_entries (
  user_id uuid not null references auth.users(id) on delete cascade,
  entry_id uuid not null,
  playlist_client_id text not null,
  track_id text not null default '',
  source text not null default 'unknown',
  rank double precision not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  primary key (user_id, entry_id)
);

create index if not exists library_sync_entries_playlist_idx
  on public.library_sync_entries (user_id, playlist_client_id, deleted_at, rank, entry_id);

create table if not exists public.library_sync_liked (
  user_id uuid not null references auth.users(id) on delete cascade,
  track_id text not null,
  source text not null,
  liked boolean not null default true,
  updated_at timestamptz not null default now(),
  primary key (user_id, source, track_id)
);

create table if not exists public.library_sync_changes (
  seq bigint generated always as identity primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  mutation_id uuid not null,
  device_id text,
  mutation jsonb not null,
  created_at timestamptz not null default now(),
  unique (user_id, mutation_id)
);

create index if not exists library_sync_changes_user_seq_idx
  on public.library_sync_changes (user_id, seq);

create table if not exists public.library_sync_processed_mutations (
  user_id uuid not null references auth.users(id) on delete cascade,
  mutation_id uuid not null,
  device_id text,
  applied boolean not null default false,
  reason text,
  seq bigint,
  created_at timestamptz not null default now(),
  primary key (user_id, mutation_id)
);

create table if not exists public.library_sync_gone (
  id bigint generated always as identity primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  entity_type text not null,
  entity_id text not null,
  gone_before_seq bigint not null,
  gone_xid bigint not null default txid_current(),
  created_at timestamptz not null default now()
);

create index if not exists library_sync_gone_user_idx
  on public.library_sync_gone (user_id, gone_before_seq);

alter table public.library_sync_state enable row level security;
alter table public.library_sync_playlists enable row level security;
alter table public.library_sync_entries enable row level security;
alter table public.library_sync_liked enable row level security;
alter table public.library_sync_changes enable row level security;
alter table public.library_sync_processed_mutations enable row level security;
alter table public.library_sync_gone enable row level security;

do $$
declare
  v_table text;
begin
  foreach v_table in array array[
    'library_sync_state',
    'library_sync_playlists',
    'library_sync_entries',
    'library_sync_liked',
    'library_sync_changes',
    'library_sync_processed_mutations',
    'library_sync_gone'
  ]
  loop
    execute format('drop policy if exists "library_sync_own_rows_select" on public.%I', v_table);
    execute format(
      'create policy "library_sync_own_rows_select" on public.%I for select to authenticated using (user_id = auth.uid())',
      v_table
    );
  end loop;
end $$;

grant select on public.library_sync_state to authenticated;
grant select on public.library_sync_playlists to authenticated;
grant select on public.library_sync_entries to authenticated;
grant select on public.library_sync_liked to authenticated;
grant select on public.library_sync_changes to authenticated;
grant select on public.library_sync_processed_mutations to authenticated;
grant select on public.library_sync_gone to authenticated;

create or replace function public.sync_push(
  p_device_id text,
  p_mutations jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_user_id uuid := auth.uid();
  v_device_id text := coalesce(nullif(trim(p_device_id), ''), 'unknown');
  v_state public.library_sync_state%rowtype;
  v_item jsonb;
  v_mutation_id uuid;
  v_duplicate boolean;
  v_dup_applied boolean;
  v_dup_reason text;
  v_dup_seq bigint;
  v_applied boolean;
  v_reason text;
  v_seq bigint;
  v_results jsonb := '[]'::jsonb;
  v_rows integer := 0;
  v_type text;
  v_playlist_id text;
  v_entry_id uuid;
  v_entry_deleted_at timestamptz;
  v_playlist_deleted_at timestamptz;
  v_track_id text;
  v_source text;
  v_rank double precision;
  v_liked boolean;
  v_new_floor bigint;
begin
  if v_user_id is null then
    raise exception 'Not authenticated' using errcode = '42501';
  end if;
  if p_mutations is null or jsonb_typeof(p_mutations) <> 'array' then
    raise exception 'p_mutations must be a JSON array' using errcode = '22023';
  end if;
  if jsonb_array_length(p_mutations) > 200 then
    raise exception 'Mutation batch is too large (max 200)' using errcode = '22023';
  end if;

  perform pg_advisory_xact_lock(hashtext('library_sync:' || v_user_id::text)::bigint);

  insert into public.library_sync_state (user_id)
  values (v_user_id)
  on conflict (user_id) do nothing;

  select * into v_state
  from public.library_sync_state
  where user_id = v_user_id
  for update;

  for v_item in
    select value
    from jsonb_array_elements(p_mutations) with ordinality as t(value, ord)
    order by ord
  loop
    v_duplicate := false;
    v_dup_applied := false;
    v_dup_reason := null;
    v_dup_seq := null;
    v_applied := false;
    v_reason := null;
    v_seq := null;

    begin
      if v_item is null or jsonb_typeof(v_item) <> 'object' then
        raise exception 'Mutation must be a JSON object';
      end if;
      v_mutation_id := (v_item->>'id')::uuid;
      v_type := v_item->>'type';
    exception when others then
      v_results := v_results || jsonb_build_array(
        jsonb_build_object(
          'mutationId', coalesce(nullif(v_item->>'id', ''), ''),
          'applied', false,
          'duplicate', false,
          'reason', 'invalid_mutation',
          'seq', null
        )
      );
      continue;
    end;

    select applied, reason, seq
      into v_dup_applied, v_dup_reason, v_dup_seq
    from public.library_sync_processed_mutations
    where user_id = v_user_id and mutation_id = v_mutation_id;

    if found then
      v_results := v_results || jsonb_build_array(
        jsonb_build_object(
          'mutationId', v_mutation_id::text,
          'applied', v_dup_applied,
          'duplicate', true,
          'reason', v_dup_reason,
          'seq', case when v_dup_seq is null then null else to_jsonb(v_dup_seq::text) end
        )
      );
      continue;
    end if;

    begin
      if v_type = 'playlist.create' then
        v_playlist_id := nullif(trim(v_item->>'playlistId'), '');
        if v_playlist_id is null or char_length(v_playlist_id) > 191 then
          raise exception 'Invalid playlistId';
        end if;
        if jsonb_typeof(v_item->'createdAtClient') <> 'number' then
          raise exception 'Invalid createdAtClient';
        end if;
        select deleted_at into v_playlist_deleted_at
        from public.library_sync_playlists
        where user_id = v_user_id and client_playlist_id = v_playlist_id
        for update;
        if found then
          if v_playlist_deleted_at is not null then
            v_applied := false;
            v_reason := 'playlist_deleted';
          else
            update public.library_sync_playlists
            set name = left(coalesce(v_item->>'name', ''), 120),
                description = left(coalesce(v_item->>'description', ''), 1000),
                updated_at = now()
            where user_id = v_user_id and client_playlist_id = v_playlist_id;
            v_applied := true;
          end if;
        else
          insert into public.library_sync_playlists (
            user_id, client_playlist_id, name, description,
            created_at_client, created_at, updated_at
          ) values (
            v_user_id,
            v_playlist_id,
            left(coalesce(v_item->>'name', ''), 120),
            left(coalesce(v_item->>'description', ''), 1000),
            (v_item->>'createdAtClient')::bigint,
            now(),
            now()
          );
          v_applied := true;
        end if;

      elsif v_type = 'playlist.patch' then
        v_playlist_id := nullif(trim(v_item->>'playlistId'), '');
        if v_playlist_id is null then raise exception 'Invalid playlistId'; end if;
        update public.library_sync_playlists
        set name = case
              when (coalesce(v_item->'patch', '{}'::jsonb) ? 'name')
                then left(coalesce(v_item->'patch'->>'name', ''), 120)
              else name
            end,
            description = case
              when (coalesce(v_item->'patch', '{}'::jsonb) ? 'description')
                then left(coalesce(v_item->'patch'->>'description', ''), 1000)
              else description
            end,
            updated_at = now()
        where user_id = v_user_id
          and client_playlist_id = v_playlist_id
          and deleted_at is null;
        get diagnostics v_rows = row_count;
        if v_rows > 0 then
          v_applied := true;
        else
          v_applied := false;
          v_reason := 'playlist_deleted_or_missing';
        end if;

      elsif v_type = 'playlist.delete' then
        v_playlist_id := nullif(trim(v_item->>'playlistId'), '');
        if v_playlist_id is null then raise exception 'Invalid playlistId'; end if;
        insert into public.library_sync_playlists (
          user_id, client_playlist_id, name, description,
          created_at_client, created_at, updated_at, deleted_at
        ) values (
          v_user_id, v_playlist_id, '', '', 0, now(), now(), now()
        )
        on conflict (user_id, client_playlist_id) do update
        set deleted_at = coalesce(public.library_sync_playlists.deleted_at, now()),
            updated_at = now();
        v_applied := true;

      elsif v_type = 'entry.add' then
        v_playlist_id := nullif(trim(v_item->>'playlistId'), '');
        v_entry_id := (v_item->>'entryId')::uuid;
        v_track_id := trim(coalesce(v_item->>'trackId', ''));
        v_source := lower(trim(coalesce(v_item->>'source', 'unknown')));
        if v_playlist_id is null or v_track_id = '' then
          raise exception 'Invalid entry.add payload';
        end if;
        if jsonb_typeof(v_item->'rank') <> 'number' then
          raise exception 'Invalid rank';
        end if;
        v_rank := (v_item->>'rank')::double precision;
        if v_rank is null or v_rank = 'NaN'::double precision then
          raise exception 'Invalid rank';
        end if;
        select deleted_at into v_playlist_deleted_at
        from public.library_sync_playlists
        where user_id = v_user_id and client_playlist_id = v_playlist_id;
        if not found or v_playlist_deleted_at is not null then
          v_applied := false;
          v_reason := 'playlist_deleted_or_missing';
        else
          select deleted_at into v_entry_deleted_at
          from public.library_sync_entries
          where user_id = v_user_id and entry_id = v_entry_id;
          if found then
            if v_entry_deleted_at is not null then
              v_applied := false;
              v_reason := 'entry_deleted';
            else
              v_applied := false;
              v_reason := 'entry_exists';
            end if;
          else
            insert into public.library_sync_entries (
              entry_id, user_id, playlist_client_id, track_id, source,
              rank, created_at, updated_at
            ) values (
              v_entry_id, v_user_id, v_playlist_id, left(v_track_id, 191),
              left(coalesce(nullif(v_source, ''), 'unknown'), 50),
              v_rank, now(), now()
            );
            v_applied := true;
          end if;
        end if;

      elsif v_type = 'entry.move' then
        v_playlist_id := nullif(trim(v_item->>'playlistId'), '');
        v_entry_id := (v_item->>'entryId')::uuid;
        if jsonb_typeof(v_item->'rank') <> 'number' then
          raise exception 'Invalid rank';
        end if;
        v_rank := (v_item->>'rank')::double precision;
        update public.library_sync_entries e
        set rank = v_rank, updated_at = now()
        from public.library_sync_playlists p
        where e.user_id = v_user_id
          and e.entry_id = v_entry_id
          and e.playlist_client_id = v_playlist_id
          and e.deleted_at is null
          and p.user_id = v_user_id
          and p.client_playlist_id = e.playlist_client_id
          and p.deleted_at is null;
        get diagnostics v_rows = row_count;
        if v_rows > 0 then
          v_applied := true;
        else
          v_applied := false;
          v_reason := 'entry_deleted_or_missing';
        end if;

      elsif v_type = 'entry.remove' then
        v_playlist_id := nullif(trim(coalesce(v_item->>'playlistId', '')), '');
        v_entry_id := (v_item->>'entryId')::uuid;
        insert into public.library_sync_entries (
          entry_id, user_id, playlist_client_id, track_id, source,
          rank, created_at, updated_at, deleted_at
        ) values (
          v_entry_id, v_user_id, coalesce(v_playlist_id, ''), '', 'unknown',
          0, now(), now(), now()
        )
        on conflict (user_id, entry_id) do update
        set deleted_at = coalesce(public.library_sync_entries.deleted_at, now()),
            updated_at = now();
        v_applied := true;

      elsif v_type = 'liked.set' then
        v_track_id := trim(coalesce(v_item->>'trackId', ''));
        v_source := lower(trim(coalesce(v_item->>'source', 'unknown')));
        if v_track_id = '' then raise exception 'Invalid trackId'; end if;
        if jsonb_typeof(v_item->'liked') <> 'boolean' then
          raise exception 'liked must be boolean';
        end if;
        v_liked := (v_item->>'liked')::boolean;
        insert into public.library_sync_liked (
          user_id, track_id, source, liked, updated_at
        ) values (
          v_user_id, left(v_track_id, 191),
          left(coalesce(nullif(v_source, ''), 'unknown'), 50),
          v_liked, now()
        )
        on conflict (user_id, source, track_id) do update
        set liked = excluded.liked,
            updated_at = now();
        v_applied := true;

      else
        v_applied := false;
        v_reason := 'unknown_mutation_type';
      end if;
    exception when others then
      v_applied := false;
      v_reason := 'invalid_mutation';
    end;

    if v_applied then
      insert into public.library_sync_changes (user_id, mutation_id, device_id, mutation)
      values (v_user_id, v_mutation_id, v_device_id, v_item)
      returning seq into v_seq;

      update public.library_sync_state
      set last_seq = v_seq, updated_at = now()
      where user_id = v_user_id;
    end if;

    insert into public.library_sync_processed_mutations (
      user_id, mutation_id, device_id, applied, reason, seq
    ) values (
      v_user_id, v_mutation_id, v_device_id, v_applied, v_reason, v_seq
    )
    on conflict (user_id, mutation_id) do nothing;

    v_results := v_results || jsonb_build_array(
      jsonb_build_object(
        'mutationId', v_mutation_id::text,
        'applied', v_applied,
        'duplicate', false,
        'reason', v_reason,
        'seq', case when v_seq is null then null else to_jsonb(v_seq::text) end
      )
    );
  end loop;

  -- Bound the delta log. Clients whose cursor predates the floor request a
  -- fresh snapshot; tombstones remain authoritative in entity tables.
  select * into v_state from public.library_sync_state where user_id = v_user_id;
  if v_state.last_seq - v_state.compaction_floor_seq > 5000 then
    v_new_floor := v_state.last_seq - 1000;
    update public.library_sync_state
    set compaction_floor_seq = v_new_floor,
        gone_before_seq = v_new_floor,
        gone_floor_xid = txid_current(),
        updated_at = now()
    where user_id = v_user_id;
    delete from public.library_sync_changes
    where user_id = v_user_id and seq <= v_new_floor;
  end if;

  select last_seq into v_seq from public.library_sync_state where user_id = v_user_id;
  return jsonb_build_object(
    'results', v_results,
    'cursor', to_jsonb(coalesce(v_seq, 0)::text)
  );
end;
$$;

revoke all on function public.sync_push(text, jsonb) from public;
grant execute on function public.sync_push(text, jsonb) to authenticated;

create or replace function public.sync_pull(p_cursor text)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_user_id uuid := auth.uid();
  v_cursor bigint;
  v_state public.library_sync_state%rowtype;
  v_reset boolean := false;
  v_mode text;
  v_changes jsonb;
  v_gone jsonb;
  v_change_count integer := 0;
  v_next_cursor bigint;
  v_snapshot jsonb;
begin
  if v_user_id is null then
    raise exception 'Not authenticated' using errcode = '42501';
  end if;
  if p_cursor is null or p_cursor = '' then
    v_cursor := 0;
  elsif p_cursor ~ '^[0-9]+$' then
    v_cursor := p_cursor::bigint;
  else
    raise exception 'Invalid cursor' using errcode = '22023';
  end if;

  -- Shared lock: snapshot + cursor are read from one consistent server state
  -- relative to sync_push (which takes the exclusive form of the same lock).
  perform pg_advisory_xact_lock_shared(hashtext('library_sync:' || v_user_id::text)::bigint);

  insert into public.library_sync_state (user_id)
  values (v_user_id)
  on conflict (user_id) do nothing;

  select * into v_state from public.library_sync_state where user_id = v_user_id;

  if v_cursor = 0 and v_state.last_seq = 0 then
    v_reset := false;
  elsif v_cursor = 0
     or v_cursor < v_state.compaction_floor_seq
     or v_cursor > v_state.last_seq then
    v_reset := true;
  end if;

  if v_reset then
    select jsonb_build_object(
      'playlists', coalesce((
        select jsonb_agg(
          jsonb_build_object(
            'playlistId', p.client_playlist_id,
            'name', p.name,
            'description', p.description,
            'createdAtClient', p.created_at_client,
            'updatedAt', p.updated_at,
            'entries', coalesce((
              select jsonb_agg(
                jsonb_build_object(
                  'entryId', e.entry_id::text,
                  'trackId', e.track_id,
                  'source', e.source,
                  'rank', e.rank
                )
                order by e.rank, e.entry_id
              )
              from public.library_sync_entries e
              where e.user_id = v_user_id
                and e.playlist_client_id = p.client_playlist_id
                and e.deleted_at is null
            ), '[]'::jsonb)
          )
          order by p.created_at_client, p.client_playlist_id
        )
        from public.library_sync_playlists p
        where p.user_id = v_user_id and p.deleted_at is null
      ), '[]'::jsonb),
      'liked', coalesce((
        select jsonb_agg(
          jsonb_build_object('trackId', l.track_id, 'source', l.source)
          order by l.source, l.track_id
        )
        from public.library_sync_liked l
        where l.user_id = v_user_id and l.liked
      ), '[]'::jsonb),
      'tombstones', jsonb_build_object(
        'playlists', coalesce((
          select jsonb_agg(p.client_playlist_id)
          from public.library_sync_playlists p
          where p.user_id = v_user_id and p.deleted_at is not null
        ), '[]'::jsonb),
        'entries', coalesce((
          select jsonb_agg(e.entry_id::text)
          from public.library_sync_entries e
          where e.user_id = v_user_id and e.deleted_at is not null
        ), '[]'::jsonb)
      )
    ) into v_snapshot;

    return jsonb_build_object(
      'mode', 'snapshot',
      'cursor', to_jsonb(v_state.last_seq::text),
      'snapshotFloor', to_jsonb(v_state.compaction_floor_seq::text),
      'hasMore', false,
      'reset', (v_cursor <> 0),
      'snapshot', v_snapshot,
      'gone', '[]'::jsonb
    );
  end if;

  v_mode := 'delta';
  select coalesce(jsonb_agg(
    jsonb_build_object(
      'seq', to_jsonb(c.seq::text),
      'mutationId', c.mutation_id::text,
      'mutation', c.mutation
    )
    order by c.seq
  ), '[]'::jsonb)
  into v_changes
  from (
    select c.seq, c.mutation_id, c.mutation
    from public.library_sync_changes c
    where c.user_id = v_user_id and c.seq > v_cursor
    order by c.seq
    limit 500
  ) c;

  select count(*) into v_change_count
  from jsonb_array_elements(v_changes);

  select coalesce(jsonb_agg(
    jsonb_build_object(
      'entityType', g.entity_type,
      'entityId', g.entity_id,
      'goneXid', to_jsonb(g.gone_xid::text),
      'goneBeforeSeq', to_jsonb(g.gone_before_seq::text)
    )
    order by g.id
  ), '[]'::jsonb)
  into v_gone
  from public.library_sync_gone g
  where g.user_id = v_user_id and g.gone_before_seq > v_cursor;

  select coalesce(max((item->>'seq')::bigint), v_state.last_seq)
    into v_next_cursor
  from jsonb_array_elements(v_changes) as item;

  return jsonb_build_object(
    'mode', v_mode,
    'cursor', to_jsonb(v_next_cursor::text),
    'snapshotFloor', to_jsonb(v_state.compaction_floor_seq::text),
    'hasMore', (v_change_count = 500),
    'changes', v_changes,
    'gone', v_gone,
    'reset', false
  );
end;
$$;

revoke all on function public.sync_pull(text) from public;
grant execute on function public.sync_pull(text) to authenticated;

-- Realtime is only a nudge to pull sync_pull. Add the change log to the
-- Supabase publication when present (no-op for plain Postgres test instances).
do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime')
     and not exists (
       select 1
       from pg_publication_tables
       where pubname = 'supabase_realtime'
         and schemaname = 'public'
         and tablename = 'library_sync_changes'
     ) then
    alter publication supabase_realtime add table public.library_sync_changes;
  end if;
end $$;

-- Backfill current legacy library tables into the operation tables. Safe to
-- rerun; existing synced libraries keep their playlists, songs, order and likes.
-- Guarded so fresh databases without the legacy snapshot tables can apply the
-- migration too.
do $backfill$
begin
  if to_regclass('public.playlists') is not null then
    execute $sql$
      insert into public.library_sync_playlists (
        user_id, client_playlist_id, name, description,
        created_at_client, created_at, updated_at
      )
      select
        p.user_id,
        p.client_playlist_id,
        coalesce(p.name, ''),
        coalesce(p.description, ''),
        coalesce((extract(epoch from p.created_at_client) * 1000)::bigint, 0),
        coalesce(p.created_at, now()),
        coalesce(p.updated_at, now())
      from public.playlists p
      where p.client_playlist_id is not null and p.client_playlist_id <> ''
      on conflict (user_id, client_playlist_id) do nothing
    $sql$;
  end if;

  if to_regclass('public.playlists') is not null
     and to_regclass('public.playlist_tracks') is not null then
    execute $sql$
      insert into public.library_sync_entries (
        user_id, entry_id, playlist_client_id, track_id, source,
        rank, created_at, updated_at
      )
      select
        pt.user_id,
        md5(pt.id::text)::uuid,
        p.client_playlist_id,
        pt.track_id,
        lower(coalesce(nullif(trim(pt.source), ''), 'unknown')),
        row_number() over (
          partition by pt.playlist_id
          order by pt.created_at nulls last, pt.id
        ) * 1000000.0,
        coalesce(pt.created_at, now()),
        coalesce(pt.updated_at, now())
      from public.playlist_tracks pt
      join public.playlists p
        on p.id = pt.playlist_id and p.user_id = pt.user_id
      where p.client_playlist_id is not null and p.client_playlist_id <> ''
        and pt.track_id is not null and pt.track_id <> ''
      on conflict (user_id, entry_id) do nothing
    $sql$;
  end if;

  if to_regclass('public.liked_tracks') is not null then
    execute $sql$
      insert into public.library_sync_liked (user_id, track_id, source, liked, updated_at)
      select
        lt.user_id,
        lt.track_id,
        lower(coalesce(nullif(trim(lt.source), ''), 'unknown')),
        true,
        coalesce(lt.updated_at, now())
      from public.liked_tracks lt
      where lt.track_id is not null and lt.track_id <> ''
      on conflict (user_id, source, track_id) do update
      set liked = true,
          updated_at = greatest(public.library_sync_liked.updated_at, excluded.updated_at)
    $sql$;
  end if;

  -- Legacy rows arrive as a baseline snapshot. Reserve a change-log sequence
  -- value as the baseline cursor so new clients (cursor 0) get that snapshot
  -- and later pushes still land at strictly higher seq values.
  insert into public.library_sync_state (user_id)
  select distinct legacy.user_id
  from (
    select user_id from public.library_sync_playlists where user_id is not null
    union
    select user_id from public.library_sync_entries where user_id is not null
    union
    select user_id from public.library_sync_liked where user_id is not null
  ) legacy
  on conflict (user_id) do nothing;

  update public.library_sync_state s
  set last_seq = nextval(pg_get_serial_sequence('public.library_sync_changes', 'seq')),
      updated_at = now()
  where s.last_seq = 0
    and (
      exists (select 1 from public.library_sync_playlists p where p.user_id = s.user_id)
      or exists (select 1 from public.library_sync_entries e where e.user_id = s.user_id)
      or exists (select 1 from public.library_sync_liked l where l.user_id = s.user_id)
    );
end $backfill$;
