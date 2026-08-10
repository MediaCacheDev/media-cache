import { useSyncExternalStore, useCallback, useEffect, useRef } from "react";
import {
  subscribeKeyThrottled,
  type CacheSnapshot,
  type DownloadState,
  type StoreEntry,
  type ResolveOptions,
  type SubscribeKeyOptions,
} from "../state-store.js";
import type { CacheBindingOptions } from "../cache-registry.js";
import { useCacheStoreContext } from "./context.js";

export interface UseCachedEntryOptions
  extends ResolveOptions,
    CacheBindingOptions {}

export interface UseCacheDownloadOptions
  extends SubscribeKeyOptions,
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
 * Subscribes via {@link CacheStore.subscribeKey} so the listener
 * only fires for events that touch this specific key.
 *
 * Pass `options` (extends {@link SubscribeKeyOptions}) to coalesce
 * re-renders — useful for image grids where 60fps progress would
 * otherwise rerender the host on every chunk. Terminal state
 * transitions are passed through by default.
 */
export function useCacheDownload(
  key: string,
  options?: UseCacheDownloadOptions,
): DownloadState | null {
  const store = useCacheStoreContext(options);
  const optsRef = useRef(options);
  optsRef.current = options;

  const subscribe = useCallback(
    (listener: () => void) =>
      subscribeKeyThrottled(store, key, listener, optsRef.current),
    [store, key],
  );
  const getSnapshot = useCallback(
    () => store.getDownload(key),
    [store, key],
  );
  return useSyncExternalStore(subscribe, getSnapshot);
}

/**
 * Reactive hook that reads a {@link StoreEntry} for `urlOrKey`
 * from the store and auto-triggers `store.resolve()` if it isn't
 * cached yet.
 *
 * The returned shape is `CacheEntry` decorated with `src` (local
 * file URI once resolved) and `error` (last-known error message).
 * Live transient state (loading/percent/status) is **not** carried
 * on the entry — read it off `useCacheDownload(key)` for granular
 * progress, or use {@link useCachedMedia} for the bundled
 * UI-friendly shape.
 *
 * One `backend.get()` per URL; subsequent renders with the same
 * URL hit the snapshot path with zero bridge crossings.
 */
export function useCachedEntry(
  urlOrKey: string | null | undefined,
  options?: UseCachedEntryOptions,
): StoreEntry | null {
  const store = useCacheStoreContext(options);
  const optionsRef = useRef(options);
  optionsRef.current = options;

  const explicitKey = options?.cacheKey ?? urlOrKey ?? null;
  const subscribe = useCallback(
    (listener: () => void) => {
      if (!explicitKey) return () => {};
      return store.subscribeKey(explicitKey, listener);
    },
    [store, explicitKey],
  );

  const getSnapshot = useCallback(() => {
    if (!urlOrKey) return null;
    const key = optionsRef.current?.cacheKey ?? urlOrKey;
    return store.getSnapshot().entries[key] ?? null;
  }, [store, urlOrKey]);

  const entry = useSyncExternalStore(subscribe, getSnapshot);

  useEffect(() => {
    if (!urlOrKey) return;
    const key = optionsRef.current?.cacheKey ?? urlOrKey;
    if (entry?.complete && entry.src !== null) return;
    const dl = store.getDownload(key);
    if (dl?.status === "downloading" || dl?.status === "pending") return;
    store.resolve(urlOrKey, optionsRef.current);
  }, [store, urlOrKey, entry?.complete, entry?.src]);

  return entry;
}
