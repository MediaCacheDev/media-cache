import { createContext, useContext } from "react";
import type { MediaCacheBackend } from "./backend.js";

const CacheBackendContext = createContext<MediaCacheBackend | null>(null);

/**
 * Provides a `MediaCacheBackend` to the component tree.
 *
 * ```tsx
 * import { CacheProvider, createReactNativeCache, createJSBackend } from "media-cache/react-native";
 * import { createNativeBackend } from "media-cache-react-native";
 *
 * const cache = createReactNativeCache({
 *   backends: {
 *     web: createJSBackend({ storage, maxSizeBytes: 500 * 1024 * 1024 }),
 *     default: createNativeBackend({ maxSizeBytes: 500 * 1024 * 1024 }),
 *   },
 * });
 *
 * <CacheProvider value={cache}>
 *   <App />
 * </CacheProvider>
 * ```
 */
export const CacheProvider = CacheBackendContext.Provider;

/**
 * Returns the `MediaCacheBackend` from the nearest `CacheProvider`.
 * Throws if no provider is found.
 */
export function useCacheBackend(): MediaCacheBackend {
  const backend = useContext(CacheBackendContext);
  if (!backend) {
    throw new Error(
      "[MediaCache] No CacheProvider found. " +
        "Wrap your component tree with <CacheProvider value={cache}>.",
    );
  }
  return backend;
}

export { CacheBackendContext };
