/**
 * Browser runtime for the shared library sync core (web + desktop).
 *
 * Confirmed server state + durable outbox live in localStorage. The existing
 * library localStorage keys remain the UI projection so the rest of the app
 * keeps reading its library as local truth; every user write is diffed into
 * action-time mutations before any network call.
 */
import {
  acknowledgeOutbox,
  applySyncPull,
  createEmptyState,
  createInitialStore,
  diffUiChangeToMutations,
  materializeState,
  normalizeStore,
  snapshotFromState,
  trackKey,
  uiFromState,
  uuidv7,
  visiblePlaylists,
  type LibraryState,
  type PushResponse,
  type SyncMutation,
  type SyncPullResponse,
  type SyncResult,
  type SyncStore,
  type UiLibrary,
  type UiPlaylist,
} from "./library-sync-core";

const SYNC_STORE_STORAGE_KEY = "streamify-library-sync-store-v1";
const LEGACY_PLAYLISTS_KEY = "libraryUserPlaylists";
const LEGACY_LIKED_KEY = "libraryLikedSongs";
const LEGACY_DELETIONS_KEY = "libraryDeletedRefs";
const LEGACY_UPDATED_EVENT = "streamify-local-library-updated";
const MAX_PUSH_BATCH = 100;
const MAX_SYNC_PAGES = 60;

type SongLike = {
  id: string;
  source?: string;
  title?: string;
  artist?: string;
  [key: string]: unknown;
};

type PersistedStore = SyncStore & {
  metadata: Record<string, SongLike>;
};

export type LibrarySyncTransport = {
  push(deviceId: string, mutations: SyncMutation[]): Promise<PushResponse>;
  pull(cursor: string): Promise<SyncPullResponse>;
};

let transportOverride: LibrarySyncTransport | null = null;
let cache: PersistedStore | null = null;
let applyingRemote = false;
let captureSuppressed = 0;
let syncQueue: Promise<unknown> = Promise.resolve();

export function runWithLibrarySyncCaptureSuppressed<T>(fn: () => T): T {
  captureSuppressed += 1;
  try {
    return fn();
  } finally {
    captureSuppressed -= 1;
  }
}

function hasWindow(): boolean {
  return typeof window !== "undefined" && Boolean(window.localStorage);
}

function defaultTransport(): LibrarySyncTransport {
  return {
    async push(deviceId, mutations) {
      const response = await fetch("/api/library/sync", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ op: "push", deviceId, mutations }),
      });
      if (!response.ok) {
        throw new Error(`Library sync push failed (${response.status})`);
      }
      return (await response.json()) as PushResponse;
    },
    async pull(cursor) {
      const response = await fetch(
        `/api/library/sync?cursor=${encodeURIComponent(cursor)}`,
        { method: "GET", cache: "no-store" },
      );
      if (!response.ok) {
        throw new Error(`Library sync pull failed (${response.status})`);
      }
      return (await response.json()) as SyncPullResponse;
    },
  };
}

function getTransport(): LibrarySyncTransport {
  return transportOverride || defaultTransport();
}

export function setLibrarySyncTransport(transport: LibrarySyncTransport | null): void {
  transportOverride = transport;
}

export function isApplyingLibrarySyncRemote(): boolean {
  return applyingRemote;
}

function loadStore(): PersistedStore {
  if (cache) return cache;
  const fallback = createInitialStore(uuidv7());
  let persisted: PersistedStore = { ...fallback, metadata: {} };
  if (hasWindow()) {
    try {
      const raw = window.localStorage.getItem(SYNC_STORE_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        const store = normalizeStore(parsed, fallback.deviceId);
        const metadata =
          parsed && typeof parsed.metadata === "object" && !Array.isArray(parsed.metadata)
            ? (parsed.metadata as Record<string, SongLike>)
            : {};
        persisted = { ...store, metadata };
      }
    } catch {
      persisted = { ...fallback, metadata: {} };
    }
  }
  cache = persisted;
  return persisted;
}

function saveStore(store: PersistedStore): void {
  cache = store;
  if (!hasWindow()) return;
  try {
    window.localStorage.setItem(SYNC_STORE_STORAGE_KEY, JSON.stringify(store));
  } catch {
    // Storage quota failures must not crash a user edit; the next write retries.
  }
}

export function resetLibrarySyncRuntimeCacheForTests(): void {
  cache = null;
  transportOverride = null;
  applyingRemote = false;
  syncQueue = Promise.resolve();
}

function parseJson<T>(raw: string | null, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function readRawPlaylists(): unknown[] {
  if (!hasWindow()) return [];
  const parsed = parseJson<unknown[]>(
    window.localStorage.getItem(LEGACY_PLAYLISTS_KEY),
    [],
  );
  return Array.isArray(parsed) ? parsed : [];
}

function readRawLiked(): unknown[] {
  if (!hasWindow()) return [];
  const parsed = parseJson<unknown[]>(
    window.localStorage.getItem(LEGACY_LIKED_KEY),
    [],
  );
  return Array.isArray(parsed) ? parsed : [];
}

function legacyPlaylistsToUi(rawPlaylists: unknown[]): UiPlaylist[] {
  const output: UiPlaylist[] = [];
  for (const item of rawPlaylists) {
    if (!item || typeof item !== "object") continue;
    const playlist = item as Record<string, unknown>;
    const id = typeof playlist.id === "string" ? playlist.id : "";
    if (!id) continue;
    const songs = Array.isArray(playlist.songs) ? playlist.songs : [];
    output.push({
      id,
      name: typeof playlist.name === "string" ? playlist.name : "",
      description: typeof playlist.description === "string" ? playlist.description : "",
      createdAt:
        typeof playlist.createdAt === "number" || typeof playlist.createdAt === "string"
          ? playlist.createdAt
          : Date.now(),
      songs: songs
        .filter((song): song is Record<string, unknown> => Boolean(song && typeof song === "object"))
        .filter((song) => song.id != null && String(song.id).trim())
        .map((song) => ({
          id: String(song.id),
          source: typeof song.source === "string" ? song.source : undefined,
        })),
    });
  }
  return output;
}

function legacyTracksToUi(rawTracks: unknown[]): UiLibrary["likedSongs"] {
  return rawTracks
    .filter((song): song is Record<string, unknown> => Boolean(song && typeof song === "object"))
    .filter((song) => song.id != null && String(song.id).trim())
    .map((song) => ({
      id: String(song.id),
      source: typeof song.source === "string" ? song.source : undefined,
    }));
}

function rememberSongs(playlists: unknown[], liked: unknown[]): void {
  const store = loadStore();
  let changed = false;
  const addSong = (song: unknown) => {
    if (!song || typeof song !== "object") return;
    const candidate = song as Record<string, unknown>;
    if (candidate.id == null || !String(candidate.id).trim()) return;
    const source = typeof candidate.source === "string" ? candidate.source : "unknown";
    const key = trackKey(candidate.id, source);
    store.metadata[key] = {
      ...(candidate as SongLike),
      id: String(candidate.id),
      source,
    };
    changed = true;
  };
  for (const playlist of playlists) {
    if (!playlist || typeof playlist !== "object") continue;
    const songs = (playlist as Record<string, unknown>).songs;
    if (Array.isArray(songs)) songs.forEach(addSong);
  }
  liked.forEach(addSong);
  if (changed) {
    // Metadata-only updates should not trigger a sync loop, but persist them so
    // projections after a restart keep resolved titles/artwork.
    if (store.accountId || hasWindow()) {
      try {
        window.localStorage.setItem(SYNC_STORE_STORAGE_KEY, JSON.stringify(store));
      } catch {}
    }
  }
}

function appendUiChange(previousUi: UiLibrary, nextUi: UiLibrary): void {
  const store = loadStore();
  if (!store.accountId) return;
  const currentState = materializeState(store.serverState, store.outbox);
  let seq = store.nextClientSeq;
  const mutations = diffUiChangeToMutations(previousUi, nextUi, currentState, {
    deviceId: store.deviceId,
    clientSeq: () => seq++,
    allowDeletes: true,
  });
  if (mutations.length === 0) return;
  store.nextClientSeq = seq;
  store.outbox = [...store.outbox, ...mutations];
  saveStore(store);
}

/** Called by writeStoredPlaylists after the legacy UI keys have been written. */
export function captureStoredPlaylistsWrite(
  previousPlaylists: unknown[],
  nextPlaylists: unknown[],
): void {
  if (!hasWindow()) return;
  try {
    rememberSongs(nextPlaylists, []);
    if (captureSuppressed > 0) return;
    const liked = readRawLiked();
    const previousUi: UiLibrary = {
      playlists: legacyPlaylistsToUi(previousPlaylists),
      likedSongs: legacyTracksToUi(liked),
    };
    const nextUi: UiLibrary = {
      playlists: legacyPlaylistsToUi(nextPlaylists),
      likedSongs: legacyTracksToUi(liked),
    };
    appendUiChange(previousUi, nextUi);
  } catch (error) {
    console.error("Failed to enqueue library playlist change:", error);
  }
}

/** Called by writeLikedSongs after the legacy UI keys have been written. */
export function captureLikedSongsWrite(
  previousLiked: unknown[],
  nextLiked: unknown[],
): void {
  if (!hasWindow()) return;
  try {
    rememberSongs([], nextLiked);
    if (captureSuppressed > 0) return;
    const playlists = readRawPlaylists();
    const previousUi: UiLibrary = {
      playlists: legacyPlaylistsToUi(playlists),
      likedSongs: legacyTracksToUi(previousLiked),
    };
    const nextUi: UiLibrary = {
      playlists: legacyPlaylistsToUi(playlists),
      likedSongs: legacyTracksToUi(nextLiked),
    };
    appendUiChange(previousUi, nextUi);
  } catch (error) {
    console.error("Failed to enqueue library liked-songs change:", error);
  }
}

function readLegacyTombstones(): { playlists: string[]; likedSongs: string[] } {
  if (!hasWindow()) return { playlists: [], likedSongs: [] };
  const parsed = parseJson<Record<string, unknown>>(
    window.localStorage.getItem(LEGACY_DELETIONS_KEY),
    {},
  );
  const list = (value: unknown) =>
    Array.isArray(value)
      ? value.filter((item): item is string => typeof item === "string" && Boolean(item))
      : [];
  return {
    playlists: list(parsed?.playlists),
    likedSongs: list(parsed?.likedSongs),
  };
}

function readLegacyUi(): UiLibrary {
  return {
    playlists: legacyPlaylistsToUi(readRawPlaylists()),
    likedSongs: legacyTracksToUi(readRawLiked()),
  };
}

function rememberLegacyMetadata(ui: UiLibrary): void {
  const store = loadStore();
  for (const playlist of ui.playlists) {
    for (const song of playlist.songs) {
      if (!song?.id) continue;
      const key = trackKey(song.id, song.source);
      if (!store.metadata[key]) {
        store.metadata[key] = {
          id: String(song.id),
          source: typeof song.source === "string" ? song.source : "unknown",
          title: String(song.id),
          artist: typeof song.source === "string" ? song.source : "unknown",
        };
      }
    }
  }
  for (const song of ui.likedSongs) {
    if (!song?.id) continue;
    const key = trackKey(song.id, song.source);
    if (!store.metadata[key]) {
      store.metadata[key] = {
        id: String(song.id),
        source: typeof song.source === "string" ? song.source : "unknown",
        title: String(song.id),
        artist: typeof song.source === "string" ? song.source : "unknown",
      };
    }
  }
}

function writeLegacyUiFromState(state: LibraryState): void {
  if (!hasWindow()) return;
  const store = loadStore();
  const existingById = new Map<string, Record<string, unknown>>();
  for (const item of readRawPlaylists()) {
    if (item && typeof item === "object") {
      const record = item as Record<string, unknown>;
      if (typeof record.id === "string") existingById.set(record.id, record);
    }
  }
  const songFor = (trackId: string, source: string): SongLike => {
    const key = trackKey(trackId, source);
    const known = store.metadata[key];
    if (known) {
      return {
        ...known,
        id: trackId,
        source,
      };
    }
    return {
      id: trackId,
      source,
      title: trackId,
      artist: source,
    };
  };
  const projectedPlaylists = visiblePlaylists(state).map((playlist) => {
    const existing = existingById.get(playlist.playlistId) || {};
    const songs = playlist.entries.map((entry) => songFor(entry.trackId, entry.source));
    return {
      id: playlist.playlistId,
      name: playlist.name,
      description: playlist.description,
      createdAt: playlist.createdAtClient || Date.now(),
      songs,
      ...(existing.sourceCollectionId
        ? { sourceCollectionId: existing.sourceCollectionId }
        : {}),
      ...(existing.sourceCollectionKind
        ? { sourceCollectionKind: existing.sourceCollectionKind }
        : {}),
      ...(existing.sourceCollectionSource
        ? { sourceCollectionSource: existing.sourceCollectionSource }
        : {}),
      ...(existing.sourceCollectionUrl
        ? { sourceCollectionUrl: existing.sourceCollectionUrl }
        : {}),
    };
  });
  const likedSongs = state.liked
    .filter((record) => record.liked)
    .map((record) => songFor(record.trackId, record.source));
  window.localStorage.setItem(LEGACY_PLAYLISTS_KEY, JSON.stringify(projectedPlaylists));
  window.localStorage.setItem(LEGACY_LIKED_KEY, JSON.stringify(likedSongs));
  try {
    window.dispatchEvent(new CustomEvent(LEGACY_UPDATED_EVENT));
  } catch {
    try {
      window.dispatchEvent(new Event(LEGACY_UPDATED_EVENT));
    } catch {}
  }
}

function projectMaterializedState(): void {
  const store = loadStore();
  const state = materializeState(store.serverState, store.outbox);
  applyingRemote = true;
  try {
    writeLegacyUiFromState(state);
  } finally {
    applyingRemote = false;
  }
  for (const listener of projectionListeners) {
    try {
      listener();
    } catch {}
  }
}

async function pullAll(
  store: PersistedStore,
  ackedClientIds: string[],
): Promise<{ store: PersistedStore; pulledChanges: number; snapshot: boolean }> {
  let current = store;
  let pulledChanges = 0;
  let snapshot = false;
  let acknowledged = false;
  const ackList = ackedClientIds.map((mutationId) => ({
    mutationId,
    applied: true,
    duplicate: false,
    reason: null,
    seq: null,
  }));
  for (let page = 0; page < MAX_SYNC_PAGES; page += 1) {
    const response = await getTransport().pull(current.cursor);
    const applied = applySyncPull(current, response);
    let nextStore: PersistedStore = {
      ...current,
      ...applied.store,
      metadata: current.metadata,
    };
    if (!acknowledged && ackList.length > 0) {
      nextStore = { ...nextStore, ...acknowledgeOutbox(nextStore, ackList) };
      acknowledged = true;
    }
    current = nextStore;
    pulledChanges += applied.appliedChanges;
    snapshot = snapshot || applied.snapshot;
    saveStore(current);
    if (!response.hasMore) break;
  }
  return { store: current, pulledChanges, snapshot };
}

async function runSync(): Promise<SyncResult> {
  const initial = loadStore();
  if (!hasWindow() || !initial.accountId) {
    return {
      pushed: 0,
      acked: 0,
      pulledChanges: 0,
      snapshot: false,
      cursor: initial.cursor,
    };
  }
  let store = initial;
  let pushed = 0;
  let acked = 0;
  const ackedIds: string[] = [];
  const pushedIds = new Set<string>();

  for (let batchIndex = 0; batchIndex < MAX_SYNC_PAGES; batchIndex += 1) {
    const pending = store.outbox.filter((mutation) => !pushedIds.has(mutation.id));
    if (pending.length === 0) break;
    const batch = pending.slice(0, MAX_PUSH_BATCH);
    const response = await getTransport().push(store.deviceId, batch);
    if (!response || !Array.isArray(response.results)) {
      throw new Error("Library sync push returned an invalid acknowledgement");
    }
    if (response.results.length !== batch.length) {
      throw new Error("Library sync push returned incomplete acknowledgements");
    }
    for (const mutation of batch) pushedIds.add(mutation.id);
    pushed += batch.length;
    for (const ack of response.results) {
      if (ack?.mutationId && batch.some((m) => m.id === ack.mutationId)) {
        ackedIds.push(ack.mutationId);
        acked += 1;
      }
    }
  }

  if (pushed > 0 && ackedIds.length === 0) {
    throw new Error("Library sync push did not acknowledge any mutation");
  }

  const pulled = await pullAll(store, ackedIds);
  store = pulled.store;
  // A push ack whose mutation is not in the pull (e.g. server ignored an op)
  // still needs its ack removed if the pull returned empty changes.
  if (ackedIds.length > 0 && store.outbox.some((m) => ackedIds.includes(m.id))) {
    store = { ...store, ...acknowledgeOutbox(store, ackedIds.map((mutationId) => ({ mutationId, applied: true, duplicate: false, reason: null, seq: null }))) };
    saveStore(store);
  }
  store.lastSyncedAt = new Date().toISOString();
  saveStore(store);
  projectMaterializedState();
  return {
    pushed,
    acked,
    pulledChanges: pulled.pulledChanges,
    snapshot: pulled.snapshot,
    cursor: store.cursor,
  };
}

export function syncLibraryNow(): Promise<SyncResult> {
  const run = syncQueue.then(runSync, runSync);
  syncQueue = run.then(
    () => {},
    () => {},
  );
  return run;
}

/**
 * Pull the server snapshot, bootstrap pre-upgrade local data safely, flush the
 * outbox and project server+outbox state into the legacy UI keys.
 */
export async function initializeLibrarySync(userId: string): Promise<SyncResult> {
  if (!hasWindow() || !userId) {
    return {
      pushed: 0,
      acked: 0,
      pulledChanges: 0,
      snapshot: false,
      cursor: "0",
    };
  }
  const store = loadStore();
  if (store.accountId !== userId) {
    store.accountId = userId;
    store.bootstrappedAccountId = null;
    store.cursor = "0";
    store.serverState = createEmptyState();
    store.outbox = [];
    store.lastSyncedAt = null;
    saveStore(store);
  }
  const run = syncQueue.then(
    () => initializeInternal(userId),
    () => initializeInternal(userId),
  );
  syncQueue = run.then(
    () => {},
    () => {},
  );
  return run;
}

async function initializeInternal(userId: string): Promise<SyncResult> {
  let store = loadStore();
  // Pull initial snapshot before diffing legacy data so server IDs/entries are
  // the baseline and pending local additions don't duplicate them.
  const pulled = await pullAll(store, []);
  store = pulled.store;

  if (store.bootstrappedAccountId !== userId) {
    const legacyUi = readLegacyUi();
    rememberLegacyMetadata(legacyUi);
    const legacyTombstones = readLegacyTombstones();
    const currentState = materializeState(store.serverState, store.outbox);
    let seq = store.nextClientSeq;
    const mutations = diffUiChangeToMutations(
      uiFromState(currentState),
      legacyUi,
      currentState,
      {
        deviceId: store.deviceId,
        clientSeq: () => seq++,
        allowDeletes: false,
        forceDeletePlaylistIds: legacyTombstones.playlists,
        forceUnlikeKeys: legacyTombstones.likedSongs,
      },
    );
    store.nextClientSeq = seq;
    store.outbox = [...store.outbox, ...mutations];
    store.bootstrappedAccountId = userId;
    saveStore(store);
  }

  const result = await runSync();
  return {
    ...result,
    pulledChanges: pulled.pulledChanges + result.pulledChanges,
    snapshot: pulled.snapshot || result.snapshot,
  };
}

/** Clear account session state while keeping device metadata on sign-out. */
export function clearLibrarySyncSession(): void {
  const store = loadStore();
  store.accountId = null;
  store.bootstrappedAccountId = null;
  store.cursor = "0";
  store.serverState = createEmptyState();
  store.outbox = [];
  store.lastSyncedAt = null;
  saveStore(store);
}

export function hasPendingLibrarySyncChanges(): boolean {
  const store = loadStore();
  return Boolean(store.accountId) && store.outbox.length > 0;
}

export function getLibrarySyncSnapshotForDebug(): {
  store: PersistedStore;
  materialized: LibraryState;
} {
  const store = loadStore();
  return {
    store,
    materialized: materializeState(store.serverState, store.outbox),
  };
}

export function getMaterializedLibraryCounts(): { playlists: number; likes: number } {
  const store = loadStore();
  const state = materializeState(store.serverState, store.outbox);
  return {
    playlists: visiblePlaylists(state).length,
    likes: state.liked.filter((record) => record.liked).length,
  };
}

export function getMaterializedServerSnapshotForTests() {
  const store = loadStore();
  return snapshotFromState(store.serverState);
}

/** Register a listener that fires after a successful pull/projection. */
const projectionListeners = new Set<() => void>();
export function subscribeLibrarySyncProjection(listener: () => void): () => void {
  projectionListeners.add(listener);
  return () => projectionListeners.delete(listener);
}
