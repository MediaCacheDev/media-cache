import { createContext, useContext, createMemo } from "solid-js";
import type { CacheStore } from "../state-store.js";
import {
  type CacheBindingOptions,
  type CacheName,
  type CacheProviderValue,
  getOrCreateDefaultStore,
  resolveCache,
} from "../cache-registry.js";
import type { MediaCache } from "../media-cache.js";

/**
 * Solid context that supplies one or more {@link MediaCache}
 * instances to descendants. Two valid `value` shapes:
 *
 *   - **Single cache** - `<CacheProvider value={cache}>`.
 *   - **Named registry** - `<CacheProvider value={{ default,
 *     thumbs, videos }}>`. Primitives accept `{ cache: "thumbs" }`
 *     to pick a specific cache.
 */
export const MediaCacheContext = createContext<CacheProviderValue>();

/**
 * Returns the {@link MediaCache} from the nearest
 * {@link MediaCacheContext}. Pass a name (or an explicit
 * `MediaCache` instance) to pick from a registry.
 */
export function useMediaCacheContext(
  selector?: CacheName | string | MediaCache,
): MediaCache {
  const provider = useContext(MediaCacheContext);
  if (!provider) {
    throw new Error(
      "[MediaCache] No CacheProvider found. " +
        "Wrap your component tree with <CacheProvider value={cache}>.",
    );
  }
  return resolveCache(provider, selector);
}

export function useResolvedCache(
  options?: CacheBindingOptions,
): MediaCache {
  return useMediaCacheContext(options?.cache);
}

/** Optional override for the default per-cache CacheStore singleton. */
export const CacheStoreContext = createContext<CacheStore>();

/**
 * Resolve the active {@link CacheStore} for a hook call. Lookup
 * priority: explicit `<CacheStoreContext.Provider>` override →
 * lazy per-cache default singleton.
 */
export function useCacheStoreContext(
  options?: CacheBindingOptions,
): CacheStore {
  const explicit = useContext(CacheStoreContext);
  const cache = useResolvedCache(options);
  return createMemo(() => explicit ?? getOrCreateDefaultStore(cache))();
}

export const CacheProvider = MediaCacheContext.Provider;
export const StoreProvider = CacheStoreContext.Provider;
