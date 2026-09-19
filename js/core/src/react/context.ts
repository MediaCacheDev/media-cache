import { createContext, useContext, useMemo } from "react";
import type { CacheStore } from "../state-store.js";
import {
  type CacheBindingOptions,
  type CacheName,
  type CacheProviderValue,
  getOrCreateDefaultStore,
  resolveCache,
} from "../cache-registry.js";
import type { MediaCache } from "../media-cache.js";

const MediaCacheContext = createContext<CacheProviderValue | null>(null);

/**
 * Provides one or more {@link MediaCache} instances to the
 * component tree. Two valid `value` shapes:
 *
 *   - **Single cache** - `<CacheProvider value={cache}>`. The
 *     ambient cache is used by every hook with no extra ceremony.
 *   - **Named registry** - `<CacheProvider value={{ default: appCache,
 *     thumbs: thumbCache, videos: videoCache }}>`. Hooks pick a
 *     cache by name through `{ cache: "thumbs" }`; an unnamed
 *     selector falls back to the `"default"` key.
 *
 * Providers can stack - a nested `<CacheProvider>` overrides the
 * outer one for its subtree. Hooks always resolve against the
 * nearest provider.
 */
export const CacheProvider = MediaCacheContext.Provider;

/**
 * Returns the {@link MediaCache} from the nearest {@link CacheProvider}.
 *
 * Pass a name (or an explicit `MediaCache` instance) to pick from a
 * registry; omit it to use the single ambient cache or the
 * registry's `"default"` entry. Throws when no provider is mounted
 * or when a named lookup misses, so misconfigurations fail fast.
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

/**
 * Resolve a cache from a hook's binding options + the ambient
 * provider. Internal helper; surfaced via the framework hooks as
 * the `cache` option on `CacheBindingOptions`.
 */
export function useResolvedCache(
  options?: CacheBindingOptions,
): MediaCache {
  return useMediaCacheContext(options?.cache);
}

// ─── CacheStore context (advanced override) ──────────────────

/**
 * Optional override for the default per-cache {@link CacheStore}
 * singleton. Most apps never use it - the framework hooks fall
 * back to a lazy default store derived from the cache. Wrap a
 * subtree with `<StoreProvider value={customStore}>` to inject a
 * mock for tests, an SSR-pre-populated snapshot, or a derived
 * projection.
 */
export const CacheStoreContext = createContext<CacheStore | null>(null);

/** Convenience alias matching the existing `CacheProvider` naming. */
export const StoreProvider = CacheStoreContext.Provider;

/**
 * Resolve the active {@link CacheStore} for a hook call. Lookup
 * priority:
 *
 *   1. Explicit `<StoreProvider>` override mounted above this hook.
 *   2. Lazy per-cache default created on first access (cached in a
 *      module-level `WeakMap`, so the same cache always yields the
 *      same store).
 */
export function useCacheStoreContext(
  options?: CacheBindingOptions,
): CacheStore {
  const explicit = useContext(CacheStoreContext);
  const cache = useResolvedCache(options);
  return useMemo(
    () => explicit ?? getOrCreateDefaultStore(cache),
    [explicit, cache],
  );
}

export { MediaCacheContext };
