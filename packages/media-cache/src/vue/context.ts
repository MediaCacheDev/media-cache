import type { MediaCache } from "../types.js";
import type { Plugin, VueApi } from "./types.js";

export const CACHE_INJECT_KEY = Symbol("media-cache");

/**
 * Vue 3 plugin that provides the MediaCache instance via inject/provide.
 *
 * Usage: `app.use(createCachePlugin(cache))`
 */
export function createCachePlugin(cache: MediaCache): Plugin {
  return {
    install(app: any) {
      app.provide(CACHE_INJECT_KEY, cache);
    },
  };
}

/**
 * Composable to retrieve the MediaCache instance from the plugin.
 */
export function useMediaCache(vue: VueApi): MediaCache {
  const cache = vue.inject<MediaCache>(CACHE_INJECT_KEY);
  if (!cache) {
    throw new Error(
      "[MediaCache] No cache provided. Use app.use(createCachePlugin(cache)) first."
    );
  }
  return cache;
}
