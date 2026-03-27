import { createContext, useContext } from "solid-js";
import type { MediaCache } from "../types.js";

export const MediaCacheContext = createContext<MediaCache>();

/**
 * Returns the MediaCache instance from the nearest CacheProvider.
 * Throws if no provider is found.
 */
export function useMediaCacheContext(): MediaCache {
  const cache = useContext(MediaCacheContext);
  if (!cache) {
    throw new Error(
      "[MediaCache] No CacheProvider found. " +
        "Wrap your component tree with <MediaCacheContext.Provider value={cache}>."
    );
  }
  return cache;
}

export const CacheProvider = MediaCacheContext.Provider;
