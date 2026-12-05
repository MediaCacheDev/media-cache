import type { VuePlugin, VueApi } from "./types.js";
import {
  type CacheName,
  type CacheProviderValue,
  resolveCache,
} from "../cache-registry.js";
import type { MediaCache } from "../media-cache.js";

export const CACHE_INJECT_KEY = Symbol("media-cache");

/**
 * Vue 3 plugin that provides a {@link MediaCache} instance - or a
 * named registry of caches - via inject/provide.
 *
 * ```ts
 * // Single cache
 * app.use(createCachePlugin(cache));
 *
 * // Named registry (multi-cache)
 * app.use(createCachePlugin({
 *   default: appCache,
 *   thumbs: thumbCache,
 *   videos: videoCache,
 * }));
 * ```
 */
export function createCachePlugin(value: CacheProviderValue): VuePlugin {
  return {
    install(app: any) {
      app.provide(CACHE_INJECT_KEY, value);
    },
  };
}

/**
 * Composable to retrieve a {@link MediaCache} instance from the
 * plugin. Pass a name (or an explicit `MediaCache`) to pick from a
 * registry; omit it to use the single-cache provider's value or the
 * registry's `"default"` entry.
 */
export function useMediaCache(
  vue: VueApi,
  selector?: CacheName | string | MediaCache,
): MediaCache {
  const provided = vue.inject<CacheProviderValue>(CACHE_INJECT_KEY);
  if (!provided) {
    throw new Error(
      "[MediaCache] No cache provided. Use app.use(createCachePlugin(cache)) first.",
    );
  }
  return resolveCache(provided, selector);
}
