import { createContext, useContext } from "react";
import type { MediaCacheBackend } from "./backend.js";

const CacheBackendContext = createContext<MediaCacheBackend | null>(null);

/**
 * Provides a `MediaCacheBackend` to the component tree.
 *
 * ```tsx
 * import { CacheProvider, createReactNativeCache } from "media-cache/react-native";
 * import { createNativeBackend, createJSBackend } from "media-cache-react-native";
 *
 * // `createReactNativeCache` is async — wrap in useEffect / top-level
 * // await and only render <CacheProvider> once the backend resolves.
 * const cache = await createReactNativeCache({
 *   backends: {
 *     ios:     () => createNativeBackend({ name: "media", maxSizeBytes: 500 * 1024 * 1024 }),
 *     android: () => createNativeBackend({ name: "media", maxSizeBytes: 500 * 1024 * 1024 }),
 *     web:     () => createJSBackend({ storage, maxSizeBytes: 500 * 1024 * 1024 }),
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
