import {
  subscribeCacheKeyThrottled,
  type CacheSnapshot,
  type DownloadState,
  type StoreEntry,
  type ResolveOptions,
  type SubscribeCacheKeyOptions,
} from "../state-store.js";
import { getOrCreateDefaultStore } from "../cache-registry.js";
import type { PreactHooks } from "./types.js";
import type { MediaCache } from "../media-cache.js";

/**
 * Preact hook that subscribes to a cache's reactive store and
 * re-renders when state changes. Resolves the store from `cache`
 * via the lazy default-store registry - wrap a subtree with the HOC
 * entrypoint's `<StoreProvider>` for advanced overrides.
 *
 * Without `hooks`, returns a static snapshot (SSR / non-hook
 * contexts).
 */
export function useCacheState(
  cache: MediaCache,
  hooks?: PreactHooks,
): CacheSnapshot {
  const store = getOrCreateDefaultStore(cache);
  if (!hooks) return store.getSnapshot();

  if (hooks.useSyncExternalStore) {
    return hooks.useSyncExternalStore(store.subscribe, store.getSnapshot);
  }

  const { useState, useEffect } = hooks;
  const [state, setState] = useState(store.getSnapshot());

  useEffect(() => {
    return store.subscribe(() => {
      setState(store.getSnapshot());
    });
  }, [store]);

  return state;
}

/**
 * Preact hook that tracks a single download by cache key.
 *
 * Subscribes via {@link CacheStore.subscribeCacheKey} so the listener
 * only fires for events that touch this specific key. Pass `opts`
 * to coalesce re-renders ({@link SubscribeCacheKeyOptions}); terminal
 * state transitions are passed through by default.
 */
export function useCacheDownload(
  cache: MediaCache,
  cacheKey: string,
  opts?: SubscribeCacheKeyOptions,
  hooks?: PreactHooks,
): DownloadState | null {
  const store = getOrCreateDefaultStore(cache);
  if (!hooks) return store.getDownload(cacheKey);

  const { useState, useEffect, useRef } = hooks;
  const [state, setState] = useState<DownloadState | null>(store.getDownload(cacheKey));
  const optsRef = useRef(opts);
  optsRef.current = opts;

  useEffect(() => {
    return subscribeCacheKeyThrottled(store, cacheKey, () => {
      setState(store.getDownload(cacheKey));
    }, optsRef.current);
  }, [store, cacheKey]);

  return state;
}

/**
 * Reactive read of a single {@link StoreEntry}. Mirrors the React /
 * Vue / Solid / Svelte / Angular equivalents - see the React
 * docstring for the full contract.
 *
 * Auto-triggers `store.resolve()` on mount if the entry isn't
 * cached and no download is in flight. Subscribes via
 * {@link CacheStore.subscribeCacheKey} so other keys' events are
 * skipped.
 */
export function useCachedEntry(
  cache: MediaCache,
  urlOrCacheKey: string | null | undefined,
  options?: ResolveOptions,
  hooks?: PreactHooks,
): StoreEntry | null {
  const store = getOrCreateDefaultStore(cache);
  const explicitCacheKey = options?.cacheKey ?? urlOrCacheKey ?? null;

  if (!hooks) {
    return explicitCacheKey ? store.getSnapshot().entries[explicitCacheKey] ?? null : null;
  }

  const { useState, useEffect, useRef } = hooks;
  const optionsRef = useRef(options);
  optionsRef.current = options;

  const initial = explicitCacheKey ? store.getSnapshot().entries[explicitCacheKey] ?? null : null;
  const [entry, setEntry] = useState<StoreEntry | null>(initial);

  useEffect(() => {
    if (!explicitCacheKey) {
      setEntry(null);
      return;
    }
    setEntry(store.getSnapshot().entries[explicitCacheKey] ?? null);
    return store.subscribeCacheKey(explicitCacheKey, () => {
      setEntry(store.getSnapshot().entries[explicitCacheKey] ?? null);
    });
  }, [store, explicitCacheKey]);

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
