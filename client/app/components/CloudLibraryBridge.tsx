"use client";

import { useEffect } from "react";
import { getSupabaseBrowserClient } from "../lib/supabase/browser";
import { clearLastSyncedCloudLibrarySnapshot } from "../lib/cloud-library-sync";
import {
  clearLibrarySyncSession,
  hasPendingLibrarySyncChanges,
  initializeLibrarySync,
  isApplyingLibrarySyncRemote,
  subscribeLibrarySyncProjection,
  syncLibraryNow,
} from "../lib/library-sync-runtime";
import {
  LOCAL_LIBRARY_UPDATED_EVENT,
  refreshLocalLibrarySongMetadata,
} from "../lib/local-library";

const AUTO_SYNC_DEBOUNCE_MS = 300;
const PULL_FALLBACK_INTERVAL_MS = 45000;

export default function CloudLibraryBridge() {
  useEffect(() => {
    const supabase = getSupabaseBrowserClient();
    if (!supabase) return;

    let disposed = false;
    let startedUserId: string | null = null;
    let channel: ReturnType<typeof supabase.channel> | null = null;

    const startForUser = async (userId: string) => {
      if (disposed || !userId) return;
      if (startedUserId === userId) return;
      startedUserId = userId;
      try {
        await initializeLibrarySync(userId);
        if (disposed) return;
        void refreshLocalLibrarySongMetadata().catch(() => {});
      } catch (error) {
        startedUserId = null;
        console.warn("Library sync initialization failed:", error);
        return;
      }
      if (disposed) return;
      if (channel) {
        void supabase.removeChannel(channel);
        channel = null;
      }
      try {
        channel = supabase
          .channel(`streamify-library-sync:${userId}`)
          .on(
            "postgres_changes",
            {
              event: "INSERT",
              schema: "public",
              table: "library_sync_changes",
              filter: `user_id=eq.${userId}`,
            },
            () => {
              void syncLibraryNow()
                .then(() => refreshLocalLibrarySongMetadata())
                .catch(() => {});
            },
          )
          .subscribe();
      } catch {
        // Realtime is only a nudge; focus/online/timer pull remains the fallback.
      }
    };

    void supabase.auth
      .getUser()
      .then(({ data }) => {
        if (data.user?.id) void startForUser(data.user.id);
      })
      .catch(() => {});

    const {
      data: { subscription },
    } = supabase.auth.onAuthStateChange((event, session) => {
      if (event === "SIGNED_OUT") {
        startedUserId = null;
        if (channel) {
          void supabase.removeChannel(channel);
          channel = null;
        }
        clearLibrarySyncSession();
        clearLastSyncedCloudLibrarySnapshot();
        return;
      }
      if (session?.user?.id) {
        void startForUser(session.user.id);
      }
    });

    return () => {
      disposed = true;
      subscription.unsubscribe();
      if (channel) void supabase.removeChannel(channel);
    };
  }, []);

  useEffect(() => {
    let disposed = false;
    let timer: number | null = null;

    const runSync = () => {
      if (disposed) return;
      void syncLibraryNow()
        .then(() => refreshLocalLibrarySongMetadata())
        .catch(() => {});
    };

    const schedule = (delayMs: number) => {
      if (disposed) return;
      if (timer != null) window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        timer = null;
        runSync();
      }, delayMs);
    };

    const handleLocalLibraryUpdated = () => {
      if (isApplyingLibrarySyncRemote()) return;
      if (hasPendingLibrarySyncChanges()) schedule(AUTO_SYNC_DEBOUNCE_MS);
    };

    const handleWake = () => {
      if (typeof navigator !== "undefined" && navigator.onLine === false) return;
      schedule(50);
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === "visible") handleWake();
    };

    window.addEventListener(LOCAL_LIBRARY_UPDATED_EVENT, handleLocalLibraryUpdated);
    window.addEventListener("online", handleWake);
    window.addEventListener("focus", handleWake);
    document.addEventListener("visibilitychange", handleVisibilityChange);
    const interval = window.setInterval(handleWake, PULL_FALLBACK_INTERVAL_MS);
    const unsubscribeProjection = subscribeLibrarySyncProjection(() => {
      void refreshLocalLibrarySongMetadata().catch(() => {});
    });

    return () => {
      disposed = true;
      if (timer != null) window.clearTimeout(timer);
      window.removeEventListener(
        LOCAL_LIBRARY_UPDATED_EVENT,
        handleLocalLibraryUpdated,
      );
      window.removeEventListener("online", handleWake);
      window.removeEventListener("focus", handleWake);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      window.clearInterval(interval);
      unsubscribeProjection();
    };
  }, []);

  return null;
}
