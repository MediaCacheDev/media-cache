/**
 * The platform, as published by the React Native binding.
 *
 * `media-cache-react-native` writes `Platform.OS` here at module init, and its
 * web entry writes `"web"`, which is how a bundled build learns where it is
 * running without reaching for `react-native` itself.
 *
 * ## Nothing may resolve `react-native` by name at runtime
 *
 * The obvious implementation - `require("react-native")` inside a `try` - is
 * not merely unreliable under Metro. It is fatal, and only in release builds.
 *
 * tsup rewrites a bare `require` into its own `__require()` helper. Metro
 * rewrites `require("…")`, but `__require("…")` is just a function call it
 * leaves alone, so the string reaches Metro's runtime resolver, whose registry
 * is keyed by the numeric ids assigned at bundle time. In development the
 * resolver has a branch for string ids and throws from `metroRequire` itself,
 * which a `catch` sees. In release that branch is compiled out, the lookup
 * misses, and the miss is handled by `guardedLoadModule`:
 *
 * ```js
 * try { return loadModuleImplementation(moduleId, module); }
 * catch (e) { global.ErrorUtils.reportFatalError(e); }
 * ```
 *
 * It swallows the error and reports it as **fatal** - the app is torn down
 * with `Requiring unknown module "react-native"` and the surrounding `catch`
 * never runs, because nothing was rethrown. So the guard reads as harmless,
 * every development build agrees, and the app dies on launch in production.
 *
 * Read this tag instead. {@link detectPlatformAsync} covers the case where
 * nothing has set it, using a dynamic `import()` - which Metro resolves at
 * bundle time into a numeric id, and so never reaches that path.
 */
const PLATFORM_TAG = "__MEDIA_CACHE_PLATFORM__";

/** The platform the React Native binding published, if it has loaded. */
export function taggedPlatform(): string | undefined {
  const tagged = (globalThis as Record<string, unknown>)[PLATFORM_TAG];
  return typeof tagged === "string" ? tagged : undefined;
}

/** Publish the platform, so later synchronous callers can read it. */
export function tagPlatform(os: string): void {
  (globalThis as Record<string, unknown>)[PLATFORM_TAG] = os;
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
export function isReactNativeRuntime(): boolean {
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
