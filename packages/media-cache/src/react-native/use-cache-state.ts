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

/**
 * Reactive hook that reads a {@link StoreEntry} for `urlOrKey` from the
 * store and auto-triggers `store.resolve()` if it isn't cached yet.
 *
 * The returned shape is `CacheEntry` decorated with `src` (local file URI
 * once resolved) and `error` (last-known error message, persists across
 * renders until the next successful resolve).
 *
 * Live transient state (loading/percent/status) is **not** carried on the
 * entry — read it off `useCacheDownload(store, key)` for granular progress,
 * or use {@link useCachedMedia} for the bundled UI-friendly shape.
 *
 * One `backend.get()` per URL; subsequent renders with the same URL hit the
 * snapshot path with zero bridge crossings.
 */
export function useCachedEntry(
  store: CacheStore,
  urlOrKey: string | null | undefined,
  options?: ResolveOptions,
): StoreEntry | null {
  const optionsRef = useRef(options);
  optionsRef.current = options;

  const getSnapshot = useCallback(() => {
    if (!urlOrKey) return null;
    const key = optionsRef.current?.cacheKey ?? urlOrKey;
    return store.getSnapshot().entries[key] ?? null;
  }, [store, urlOrKey]);

  const entry = useSyncExternalStore(store.subscribe, getSnapshot);

  useEffect(() => {
    if (!urlOrKey) return;
    const key = optionsRef.current?.cacheKey ?? urlOrKey;
    // Already cached and complete → no work to do. Signed-URL refresh
    // happens inside `store.resolve()` itself when needed.
    if (entry?.complete && entry.src) return;
    // In flight from a previous render → let it finish; the snapshot will
    // re-trigger this effect when downloadCompleted lands.
    const dl = store.getDownload(key);
    if (dl?.status === "downloading" || dl?.status === "pending") return;
    store.resolve(urlOrKey, optionsRef.current);
  }, [store, urlOrKey, entry?.complete, entry?.src]);

  return entry;
}
