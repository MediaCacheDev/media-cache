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
 * settings ({@link SubscribeKeyOptions}) with the cache selector.
 */
export interface UseCacheDownloadOptions
  extends SubscribeKeyOptions,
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
 * {@link CacheStore.subscribeKey}.
 *
 * Pass `options` to coalesce re-renders. Throttling matches the
 * shape of the per-handle `handle.on('progress', cb, opts)` API
 * ({@link SubscribeKeyOptions}) - terminal state transitions are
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
 * Reactive read of a single {@link StoreEntry} for `urlOrKey`.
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
 * Backed by {@link CacheStore.subscribeKey} - re-renders only when
 * an event for this key lands.
 *
 * Cross-framework parity with `useCachedEntry` (Preact, RN, Vue),
 * `createCachedEntry` (Solid), `createCachedEntryStore` (Svelte),
 * and `service.entry(urlOrKey)` (Angular).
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
