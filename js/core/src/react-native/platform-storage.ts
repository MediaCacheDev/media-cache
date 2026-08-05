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
 * Detect the current platform, synchronously.
 *
 * Resolution order:
 *
 * 1. **`globalThis.__MEDIA_CACHE_PLATFORM__`** — published by
 *    `media-cache-react-native` at module init (both native `index.ts`
 *    and web `index.web.ts` set it), so any consumer that imports the
 *    binding eagerly has the answer before the first `useEffect` runs.
 * 2. **Dynamic `require("react-native")`** — works on Node and on
 *    bundlers that preserve string-literal CJS requires (Webpack,
 *    Vite, esbuild). Notably it does *not* work under Metro: tsup
 *    rewrites the call into its own `__require()` helper, which Metro
 *    cannot statically analyse, so at runtime the lookup throws.
 * 3. **Browser DOM heuristic** — `window` + `document` defined →
 *    plain web (e.g. raw browser, no `react-native-web`). Web RN apps
 *    going through `react-native-web` set the global in step 1 via
 *    `index.web.ts`; this step catches the case where someone imports
 *    `media-cache/react-native` from a non-RN web app.
 * 4. Fall through to `"unknown"`.
 *
 * Under Metro that leaves only step 1, which is a problem for an app that
 * defers `require("media-cache-react-native")` into a backend factory — the
 * arrangement this package recommends, since the point of the
 * `media-cache/react-native/hooks` entry is to keep the binding out of the
 * eager graph. Detection would then run before anything had tagged the global
 * and report `"unknown"`. {@link detectPlatformAsync} closes that gap; prefer
 * it wherever an `await` is available.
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
 * Is this a React Native runtime?
 *
 * Asked before importing `react-native`, because merely having the package
 * installed says nothing about where the code is running: in Node, importing it
 * resolves `Platform.ios.js` and cheerfully reports `"ios"`, so a server-rendered
 * app in any React Native monorepo would pick the iOS backend. These globals are
 * set by the runtime itself, not by the package being present.
 *
 * `navigator.product` is React Native's own long-standing marker, set during
 * `InitializeCore` and so in place well before app code runs. The other three
 * cover a runtime whose navigator shim has not been set up: Hermes, the old
 * architecture's bridge config, and bridgeless.
 */
function isReactNativeRuntime(): boolean {
  const nav = (globalThis as { navigator?: { product?: string } }).navigator;
  if (nav?.product === "ReactNative") return true;

  const g = globalThis as {
    HermesInternal?: unknown;
    __fbBatchedBridgeConfig?: unknown;
    RN$Bridgeless?: unknown;
  };
  return (
    g.HermesInternal != null ||
    g.__fbBatchedBridgeConfig != null ||
    g.RN$Bridgeless != null
  );
}

/**
 * Detect the current platform, consulting React Native itself when the
 * synchronous paths come up empty.
 *
 * Everything {@link detectPlatform} knows is tried first, so this only reaches
 * for React Native when nothing has tagged the global and there is no DOM.
 *
 * The import is dynamic on purpose. A static one would make `react-native` a
 * hard dependency of a package that also runs on the server and in browsers,
 * and the `require()` form in `detectPlatform` is the one thing Metro cannot
 * see through: tsup rewrites it to `__require()`. `import()` survives tsup
 * verbatim in both the ESM and CJS builds, and Metro resolves the specifier
 * statically, so this works under Metro without the app importing
 * `media-cache-react-native` first.
 */
export async function detectPlatformAsync(): Promise<
  "ios" | "android" | "web" | "macos" | "windows" | "unknown"
> {
  const sync = detectPlatform();
  if (sync !== "unknown") return sync;
  if (!isReactNativeRuntime()) return "unknown";

  try {
    const rn = (await import("react-native")) as {
      Platform?: { OS?: string };
      default?: { Platform?: { OS?: string } };
    };
    const os = rn.Platform?.OS ?? rn.default?.Platform?.OS;
    if (os) {
      // Tag the global the way `media-cache-react-native` does at module init,
      // so the synchronous detector — which `resolvePlatformStorage` is stuck
      // with — stops answering "unknown" and starts agreeing with whatever
      // backend was just built on the strength of this answer.
      (globalThis as { __MEDIA_CACHE_PLATFORM__?: string }).__MEDIA_CACHE_PLATFORM__ =
        os;
      return os as "ios" | "android" | "web" | "macos" | "windows";
    }
  } catch {
    // A React Native runtime that cannot load its own package is not one this
    // can say anything about.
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
