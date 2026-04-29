import { useSyncExternalStore, useCallback, useEffect, useRef } from "react";
import type { CacheStore, CacheSnapshot, DownloadState, StoreEntry, ResolveOptions } from "../state-store.js";

/**
 * React Native hook that subscribes to the CacheStore and re-renders
 * when cache state changes.
 *
 * React Native ships React 18+ with useSyncExternalStore —
 * concurrent-mode safe, no tearing.
 */
export function useCacheState(store: CacheStore): CacheSnapshot {
  return useSyncExternalStore(store.subscribe, store.getSnapshot);
}

/**
 * React Native hook that tracks a single download by cache key.
 *
 * Returns null if the key has no active or completed download.
 */
export function useCacheDownload(
  store: CacheStore,
  key: string
): DownloadState | null {
  const getSnapshot = useCallback(
    () => store.getDownload(key),
    [store, key]
  );
  return useSyncExternalStore(store.subscribe, getSnapshot);
}

const EMPTY_ENTRY: StoreEntry = {
  key: "", url: "", filename: "", size: 0, contentType: null,
  etag: null, lastModified: null, createdAt: 0, lastAccessedAt: 0,
  expiresAt: null, swrExpiresAt: null, ttl: null, strategy: "cache-first", tags: [],
  version: null, storedHash: null, headers: {},
  bytesReceived: 0, totalBytes: null, complete: false, stale: false,
  signedUrlExpiresAt: null, score: 0, accessCount: 0, pinned: false,
  src: null, resolveStatus: "idle", progress: null, error: null,
};

/**
 * Reactive hook that reads a cache entry from the store and
 * auto-triggers `resolve()` if the entry has no on-disk bytes yet.
 *
 * Returns a `StoreEntry` with:
 * - `src` — local file URI when resolved (cross-platform field name shared
 *   with `useCachedMedia(...).src`, Capacitor watcher, Flutter
 *   `MediaCache.watch()` Stream, etc.)
 * - `resolveStatus` — "idle" | "resolving" | "cached" | "downloading" | "error"
 * - `progress` — download progress (0-1) or null
 * - `error` — error message or null
 *
 * One `backend.get()` per URL. Subsequent renders with the same URL
 * return from store with 0 bridge crossings.
 */
export function useCachedEntry(
  store: CacheStore,
  urlOrKey: string | null | undefined,
  options?: ResolveOptions,
): StoreEntry {
  const optionsRef = useRef(options);
  optionsRef.current = options;

  const getSnapshot = useCallback(() => {
    if (!urlOrKey) return EMPTY_ENTRY;
    const key = optionsRef.current?.cacheKey ?? urlOrKey;
    return store.getSnapshot().entries[key] ?? EMPTY_ENTRY;
  }, [store, urlOrKey]);

  const entry = useSyncExternalStore(store.subscribe, getSnapshot);

  useEffect(() => {
    if (!urlOrKey) return;
    if (entry.src && entry.resolveStatus === "cached") return;
    if (entry.resolveStatus === "resolving") return;
    store.resolve(urlOrKey, optionsRef.current);
  }, [store, urlOrKey, entry.resolveStatus, entry.src]);

  return entry;
}
