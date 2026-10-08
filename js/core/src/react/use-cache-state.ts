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

/**
 * Options for {@link useCachedEntry}. Combines the core
 * {@link ResolveOptions} (`cacheKey`, `strategy`, `tags`, …) with
 * the binding-layer {@link CacheBindingOptions}
 * (`cache: "thumbs" | thumbCache | undefined`).
 */
export interface UseCachedEntryOptions
  extends ResolveOptions,
    CacheBindingOptions {}

/**
 * Options for {@link useCacheDownload}. Combines the core throttle
 * settings ({@link SubscribeCacheKeyOptions}) with the cache selector.
 */
export interface UseCacheDownloadOptions
  extends SubscribeCacheKeyOptions,
    CacheBindingOptions {}

/**
 * React hook that subscribes to the cache's reactive store and
 * re-renders when state changes. Concurrent-mode safe via
 * `useSyncExternalStore` - no tearing.
 *
 * The store is resolved automatically from the ambient
 * `<CacheProvider>`. Wrap a subtree with `<StoreProvider value={mock}>`
 * to inject a custom store (rare; mostly useful in tests).
 *
 * ```tsx
 * function CacheStatus() {
 *   const state = useCacheState();
 *   return <div>Hit rate: {(state.metrics.hitRate * 100).toFixed(0)}%</div>;
 * }
 * ```
 */
export function useCacheState(
  options?: CacheBindingOptions,
): CacheSnapshot {
  const store = useCacheStoreContext(options);
  return useSyncExternalStore(store.subscribe, store.getSnapshot);
}

/**
 * React hook that tracks a single download by cache key.
 *
 * Returns `null` if the key has no active or completed download.
 * Re-renders only when the store emits an event for this key
 * (not on every event for any key) - backed by
 * {@link CacheStore.subscribeCacheKey}.
 *
 * Pass `options` to coalesce re-renders. Throttling matches the
 * shape of the per-handle `handle.on('progress', cb, opts)` API
 * ({@link SubscribeCacheKeyOptions}) - terminal state transitions are
 * passed through by default so the final 100% / failed / cancelled
 * state is never lost.
 *
 * ```tsx
 * function DownloadIndicator({ url }) {
 *   const dl = useCacheDownload(url, { everyMs: 100, deltaPercent: 5 });
 *   if (!dl) return null;
 *   return <progress value={dl.percent ?? 0} max={1} />;
 * }
 * ```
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
 * Reactive read of a single {@link StoreEntry} for `urlOrCacheKey`.
 * Returns the durable, on-disk row (`size`, `etag`, `expiresAt`,
 * `pinned`, `tags`, `score`, `lastAccessedAt`, …) plus the
 * convenience `src` / `error` fields populated by
 * `store.resolve()`.
 *
 * Auto-triggers a `store.resolve()` if no entry exists yet and no
 * download is in flight - same auto-fetch contract as
 * {@link useCachedMedia} but exposes the *raw* row, not a
 * render-ready shape. Use this for cache-management UIs (per-item
 * size, pin toggles, expiry display) where you need fields that
 * `useCachedMedia` hides.
 *
 * Backed by {@link CacheStore.subscribeCacheKey} - re-renders only when
 * an event for this key lands.
 *
 * Cross-framework parity with `useCachedEntry` (Preact, RN, Vue),
 * `createCachedEntry` (Solid), `createCachedEntryStore` (Svelte),
 * and `service.entry(urlOrCacheKey)` (Angular).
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
