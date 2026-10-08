import { useSyncExternalStore, useCallback, useEffect, useRef } from "react";
import {
  subscribeCacheKeyThrottled,
  type CacheSnapshot,
  type DownloadState,
  type StoreEntry,
  type ResolveOptions,
  type SubscribeCacheKeyOptions,
} from "../state-store.js";
import type { CacheBindingOptions } from "../cache-registry.js";
import { useCacheStoreContext } from "./context.js";

export interface UseCachedEntryOptions
  extends ResolveOptions,
    CacheBindingOptions {}

export interface UseCacheDownloadOptions
  extends SubscribeCacheKeyOptions,
    CacheBindingOptions {}

/**
 * React Native hook that subscribes to the backend's reactive
 * store and re-renders when state changes.
 *
 * The store is resolved automatically from the ambient
 * `<CacheProvider>` (lazy per-backend singleton). Wrap a subtree
 * with `<StoreProvider value={mock}>` to inject a custom store
 * (rare; mostly useful in tests).
 */
export function useCacheState(
  options?: CacheBindingOptions,
): CacheSnapshot {
  const store = useCacheStoreContext(options);
  return useSyncExternalStore(store.subscribe, store.getSnapshot);
}

/**
 * React Native hook that tracks a single download by cache key.
 *
 * Returns null if the key has no active or completed download.
 * Subscribes via {@link CacheStore.subscribeCacheKey} so the listener
 * only fires for events that touch this specific key.
 *
 * Pass `options` (extends {@link SubscribeCacheKeyOptions}) to coalesce
 * re-renders - useful for image grids where 60fps progress would
 * otherwise rerender the host on every chunk. Terminal state
 * transitions are passed through by default.
 */
export function useCacheDownload(
  cacheKey: string,
  options?: UseCacheDownloadOptions,
): DownloadState | null {
  const store = useCacheStoreContext(options);
  const optsRef = useRef(options);
  optsRef.current = options;

  const subscribe = useCallback(
    (listener: () => void) =>
      subscribeCacheKeyThrottled(store, cacheKey, listener, optsRef.current),
    [store, cacheKey],
  );
  const getSnapshot = useCallback(
    () => store.getDownload(cacheKey),
    [store, cacheKey],
  );
  return useSyncExternalStore(subscribe, getSnapshot);
}

/**
 * Reactive hook that reads a {@link StoreEntry} for `urlOrCacheKey`
 * from the store and auto-triggers `store.resolve()` if it isn't
 * cached yet.
 *
 * The returned shape is `CacheEntry` decorated with `src` (local
 * file URI once resolved) and `error` (last-known error message).
 * Live transient state (loading/percent/status) is **not** carried
 * on the entry - read it off `useCacheDownload(cacheKey)` for granular
 * progress, or use {@link useCachedMedia} for the bundled
 * UI-friendly shape.
 *
 * One `backend.get()` per URL; subsequent renders with the same
 * URL hit the snapshot path with zero bridge crossings.
 */
export function useCachedEntry(
  urlOrCacheKey: string | null | undefined,
  options?: UseCachedEntryOptions,
): StoreEntry | null {
  const store = useCacheStoreContext(options);
  const optionsRef = useRef(options);
  optionsRef.current = options;

  const explicitCacheKey = options?.cacheKey ?? urlOrCacheKey ?? null;
  const subscribe = useCallback(
    (listener: () => void) => {
      if (!explicitCacheKey) return () => {};
      return store.subscribeCacheKey(explicitCacheKey, listener);
    },
    [store, explicitCacheKey],
  );

  const getSnapshot = useCallback(() => {
    if (!urlOrCacheKey) return null;
    const cacheKey = optionsRef.current?.cacheKey ?? urlOrCacheKey;
    return store.getSnapshot().entries[cacheKey] ?? null;
  }, [store, urlOrCacheKey]);

  const entry = useSyncExternalStore(subscribe, getSnapshot);

  useEffect(() => {
    if (!urlOrCacheKey) return;
    const cacheKey = optionsRef.current?.cacheKey ?? urlOrCacheKey;
    if (entry?.complete && entry.src !== null) return;
    const dl = store.getDownload(cacheKey);
    if (dl?.status === "downloading" || dl?.status === "pending") return;
    store.resolve(urlOrCacheKey, optionsRef.current);
  }, [store, urlOrCacheKey, entry?.complete, entry?.src]);

  return entry;
}
