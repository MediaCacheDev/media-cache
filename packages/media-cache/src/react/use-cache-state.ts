import { useSyncExternalStore, useCallback } from "react";
import type { CacheStore, CacheSnapshot, DownloadState } from "../state-store.js";

/**
 * React hook that subscribes to the CacheStore and re-renders
 * when cache state changes.
 *
 * Uses `useSyncExternalStore` — concurrent-mode safe, no tearing.
 *
 * Usage:
 * ```tsx
 * const store = createCacheStore(cache);
 *
 * function CacheStatus() {
 *   const state = useCacheState(store);
 *   return <div>Hit rate: {(state.metrics.hitRate * 100).toFixed(0)}%</div>;
 * }
 * ```
 */
export function useCacheState(store: CacheStore): CacheSnapshot {
  return useSyncExternalStore(store.subscribe, store.getSnapshot);
}

/**
 * React hook that tracks a single download by cache key.
 *
 * Returns null if the key has no active or completed download.
 * Re-renders only when the store emits an event for this key
 * (not on every event for any key) — backed by
 * {@link CacheStore.subscribeKey}.
 *
 * Usage:
 * ```tsx
 * function DownloadIndicator({ url }) {
 *   const dl = useCacheDownload(store, url);
 *   if (!dl) return null;
 *   return <progress value={dl.percent ?? 0} max={1} />;
 * }
 * ```
 */
export function useCacheDownload(
  store: CacheStore,
  key: string
): DownloadState | null {
  const subscribe = useCallback(
    (listener: () => void) => store.subscribeKey(key, listener),
    [store, key],
  );
  const getSnapshot = useCallback(
    () => store.getDownload(key),
    [store, key]
  );
  return useSyncExternalStore(subscribe, getSnapshot);
}
