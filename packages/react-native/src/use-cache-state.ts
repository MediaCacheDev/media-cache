import { useSyncExternalStore, useCallback } from "react";
import type { CacheStore, CacheSnapshot, DownloadState } from "media-cache-core";

/**
 * React Native hook that subscribes to the CacheStore and re-renders
 * when cache state changes.
 *
 * React Native ships React 18+ with `useSyncExternalStore` —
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
