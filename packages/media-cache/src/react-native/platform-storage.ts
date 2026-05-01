import type { StorageAdapter } from "../types.js";
import { PlatformError } from "../errors.js";

export interface PlatformStorageConfig {
  /** Storage adapter for Android and iOS. */
  native?: StorageAdapter;
  /** Storage adapter for react-native-web. */
  web?: StorageAdapter;
  /** Storage adapter for macOS (react-native-macos). */
  macos?: StorageAdapter;
  /** Storage adapter for Windows (react-native-windows). */
  windows?: StorageAdapter;
  /** Fallback adapter if no platform match is found. */
  default?: StorageAdapter;
}

/**
 * Detect the current platform.
 *
 * Resolution order:
 *
 * 1. **`globalThis.__MEDIA_CACHE_PLATFORM__`** — published by
 *    `media-cache-react-native` at module init (both native `index.ts`
 *    and web `index.web.ts` set it). This is the only path that
 *    actually works under Metro: tsup wraps the source-level
 *    `require("react-native")` call in step 2 below into its
 *    `__require()` helper, which Metro's bundler cannot statically
 *    analyse → at runtime the lookup throws → `detectPlatform`
 *    silently falls through to "unknown" → `createReactNativeCache`
 *    bails with `No backend configured for platform "unknown"`. Any
 *    consumer that imports `media-cache-react-native` gets the global
 *    set at module-init time, well before the first `useEffect`
 *    invokes `detectPlatform`.
 * 2. **Dynamic `require("react-native")`** — works on Node and on
 *    bundlers that preserve string-literal CJS requires (Webpack,
 *    Vite, esbuild). Stays here as a fallback for non-Metro RN-ish
 *    environments and for users that don't depend on the optional
 *    `media-cache-react-native` package.
 * 3. **Browser DOM heuristic** — `window` + `document` defined →
 *    plain web (e.g. raw browser, no `react-native-web`). Web RN apps
 *    going through `react-native-web` set the global in step 1 via
 *    `index.web.ts`; this step catches the case where someone imports
 *    `media-cache/react-native` from a non-RN web app.
 * 4. Fall through to `"unknown"`.
 */
export function detectPlatform(): "ios" | "android" | "web" | "macos" | "windows" | "unknown" {
  const tagged = (globalThis as { __MEDIA_CACHE_PLATFORM__?: unknown })
    .__MEDIA_CACHE_PLATFORM__;
  if (typeof tagged === "string") {
    return tagged as "ios" | "android" | "web" | "macos" | "windows" | "unknown";
  }

  try {
    const Platform = require("react-native").Platform;
    if (Platform?.OS) return Platform.OS as any;
  } catch {
    // Not in React Native context, or Metro can't resolve a wrapped require
    // (see the global-tag rationale above).
  }

  if (typeof window !== "undefined" && typeof document !== "undefined") {
    return "web";
  }

  return "unknown";
}

/**
 * Resolve the correct StorageAdapter for the current platform.
 *
 * Throws if no adapter is configured for the detected platform
 * and no default is provided.
 */
export function resolvePlatformStorage(config: PlatformStorageConfig): StorageAdapter {
  const platform = detectPlatform();

  switch (platform) {
    case "ios":
    case "android":
      if (config.native) return config.native;
      break;
    case "web":
      if (config.web) return config.web;
      break;
    case "macos":
      if (config.macos) return config.macos;
      if (config.native) return config.native;
      break;
    case "windows":
      if (config.windows) return config.windows;
      if (config.native) return config.native;
      break;
  }

  if (config.default) return config.default;

  throw new PlatformError(
    `No storage adapter configured for platform "${platform}". ` +
    `Provide a "${platform === "ios" || platform === "android" ? "native" : platform}" or "default" adapter.`,
    platform
  );
}
