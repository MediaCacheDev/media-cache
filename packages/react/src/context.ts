import { createContext, useContext } from "react";
import type { MediaCache } from "media-cache-core";

const MediaCacheContext = createContext<MediaCache | null>(null);

export const CacheProvider = MediaCacheContext.Provider;

/**
 * Returns the MediaCache instance from the nearest CacheProvider.
 * Throws if no provider is found — the cache must exist before it can be consulted.
 */
export function useMediaCacheContext(): MediaCache {
  const cache = useContext(MediaCacheContext);
  if (!cache) {
    throw new Error(
      "[MediaCache] No CacheProvider found. " +
        "Wrap your component tree with <CacheProvider value={cache}>."
    );
  }
  return cache;
}

export { MediaCacheContext };
