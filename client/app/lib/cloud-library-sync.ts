import { getSupabaseBrowserClient } from "./supabase/browser";
import {
  createCloudLibrarySnapshot,
  readLikedSongs,
  readStoredPlaylists,
  type CloudLibrarySnapshot,
} from "./local-library";
import {
  getMaterializedLibraryCounts,
  hasPendingLibrarySyncChanges,
  syncLibraryNow,
} from "./library-sync-runtime";

const LAST_SYNCED_CLOUD_LIBRARY_SNAPSHOT_STORAGE_KEY =
  "streamify-last-synced-cloud-library-snapshot";

export type LocalLibrarySyncSource = {
  playlists: ReturnType<typeof readStoredPlaylists>;
  likedSongs: ReturnType<typeof readLikedSongs>;
  snapshot: CloudLibrarySnapshot;
};

export function buildCurrentLocalLibrarySyncSource(): LocalLibrarySyncSource {
  const playlists = readStoredPlaylists();
  const likedSongs = readLikedSongs();
  return {
    playlists,
    likedSongs,
    snapshot: createCloudLibrarySnapshot(playlists, likedSongs),
  };
}

export function readLastSyncedCloudLibrarySnapshot(): CloudLibrarySnapshot | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(
      LAST_SYNCED_CLOUD_LIBRARY_SNAPSHOT_STORAGE_KEY,
    );
    if (!raw) return null;
    const parsed = JSON.parse(raw) as CloudLibrarySnapshot;
    return parsed && Array.isArray(parsed.playlists) ? parsed : null;
  } catch {
    return null;
  }
}

export function saveLastSyncedCloudLibrarySnapshot(snapshot: CloudLibrarySnapshot) {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(
      LAST_SYNCED_CLOUD_LIBRARY_SNAPSHOT_STORAGE_KEY,
      JSON.stringify(snapshot),
    );
  } catch {}
}

export function clearLastSyncedCloudLibrarySnapshot() {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.removeItem(LAST_SYNCED_CLOUD_LIBRARY_SNAPSHOT_STORAGE_KEY);
  } catch {}
}

export type CloudLibrarySyncResult = {
  source: "cloud" | "local" | "empty";
  syncedPlaylists: number;
  syncedLikes: number;
  pushed: number;
  pulledChanges: number;
  cursor: string;
  pendingLocalChanges: boolean;
};

async function requireSignedInUser(): Promise<void> {
  const supabase = getSupabaseBrowserClient();
  if (!supabase) {
    throw new Error("Cloud library sync is unavailable in this build.");
  }
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) {
    throw new Error("Sign in to sync your library.");
  }
}

/**
 * Push the durable outbox through sync_push, pull the cursor through sync_pull,
 * and re-project the materialized local state. Never replaces arrays wholesale.
 */
export async function syncCloudLibrarySnapshot(): Promise<CloudLibrarySyncResult> {
  await requireSignedInUser();
  const result = await syncLibraryNow();
  const counts = getMaterializedLibraryCounts();
  const total = counts.playlists + counts.likes;
  return {
    source: total > 0 ? "cloud" : "empty",
    syncedPlaylists: counts.playlists,
    syncedLikes: counts.likes,
    pushed: result.pushed,
    pulledChanges: result.pulledChanges,
    cursor: result.cursor,
    pendingLocalChanges: hasPendingLibrarySyncChanges(),
  };
}

export async function pullCloudLibrarySnapshot(): Promise<CloudLibrarySnapshot> {
  await syncCloudLibrarySnapshot();
  return buildCurrentLocalLibrarySyncSource().snapshot;
}

export async function pushCloudLibrarySnapshot(
  _snapshot?: CloudLibrarySnapshot,
): Promise<CloudLibrarySyncResult> {
  // Local mutations are captured into the durable outbox at write time, so a
  // manual push is just an immediate sync of that outbox.
  return syncCloudLibrarySnapshot();
}
