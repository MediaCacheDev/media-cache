import type { MediaCacheConfig } from "../types.js";
import type { MediaCacheBackend } from "./backend.js";
import { JsBackend } from "./js-backend.js";
import { detectPlatform } from "./platform-storage.js";

type Platform = "ios" | "android" | "web" | "macos" | "windows" | "unknown";

/** Per-platform backend specification. */
export type BackendSpec = "js" | MediaCacheBackend;

/** Configuration for createReactNativeCache(). */
export interface ReactNativeCacheConfig {
  /**
   * Backend to use on each platform.
   *
   * - `"js"` — JavaScript engine (works everywhere, no native code required).
   * - `MediaCacheBackend` — a pre-built backend instance (e.g. a NativeBackend
   *   from `media-cache-react-native`).
   *
   * If a platform is not specified it falls through to `default`.
   */
  backends?: {
    ios?: BackendSpec;
    android?: BackendSpec;
    web?: BackendSpec;
    macos?: BackendSpec;
    windows?: BackendSpec;
    default?: BackendSpec;
  };

  /**
   * JS engine config — required when any platform resolves to `"js"`.
   * Ignored for platforms that use a pre-built native backend.
   */
  jsConfig?: MediaCacheConfig;
}

function resolveBackendSpec(
  config: ReactNativeCacheConfig,
  platform: Platform,
): BackendSpec {
  const map = config.backends ?? {};

  switch (platform) {
    case "ios":
      if (map.ios !== undefined) return map.ios;
      break;
    case "android":
      if (map.android !== undefined) return map.android;
      break;
    case "web":
      if (map.web !== undefined) return map.web;
      break;
    case "macos":
      if (map.macos !== undefined) return map.macos;
      break;
    case "windows":
      if (map.windows !== undefined) return map.windows;
      break;
  }

  return map.default ?? "js";
}

/**
 * Factory for creating a `MediaCacheBackend` in React Native with per-platform
 * backend selection.
 *
 * @example
 * ```ts
 * import { createReactNativeCache, BlobUtilStorageAdapter } from "media-cache/react-native";
 * import { createNativeBackend } from "media-cache-react-native";
 *
 * const cache = createReactNativeCache({
 *   backends: {
 *     web: "js",
 *     ios: createNativeBackend({ maxSize: 500 * 1024 * 1024 }),
 *     android: createNativeBackend({ maxSize: 500 * 1024 * 1024 }),
 *   },
 *   jsConfig: {
 *     storage: new BlobUtilStorageAdapter({ fs: ReactNativeBlobUtil.fs }),
 *     maxCacheSize: 500 * 1024 * 1024,
 *   },
 * });
 * ```
 */
export function createReactNativeCache(
  config: ReactNativeCacheConfig,
): MediaCacheBackend {
  const platform = detectPlatform();
  const spec = resolveBackendSpec(config, platform);

  if (spec === "js") {
    if (!config.jsConfig) {
      throw new Error(
        `Platform "${platform}" resolved to the JS backend but no jsConfig was provided.`,
      );
    }
    return new JsBackend(config.jsConfig);
  }

  return spec;
}
