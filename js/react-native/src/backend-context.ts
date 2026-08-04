// ─────────────────────────────────────────────────────────────────────────────
// GENERATED FILE — do not edit.
//
//   source:     js/core/src/react-native/backend-context.ts
//   regenerate: make gen-rn-shared
//
// The provider both packages' components read. Copied rather than
// imported — the context itself is shared through a global, see the file
// and docs/react-native-core-peer-dependency.md §15.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * The React context a `<CacheProvider>` fills, and the lookup both packages'
 * video components do against it.
 *
 * Copied into `media-cache-react-native` rather than imported from it
 * (docs/react-native-core-peer-dependency.md §15), which raises the problem
 * this file exists to solve: two copies of `createContext()` are two different
 * contexts, and a provider mounted from one package would be invisible to a
 * component from the other. So the context object is created once and parked on
 * a global — whichever package loads first makes it, both then read the same
 * one, and an app that has both installed has one provider tree rather than two
 * that silently ignore each other.
 *
 * The alternative was `require("media-cache/react-native")` in a try/catch,
 * which is what the binding's components used to do. It reads as optional and
 * is not: Metro resolves a literal `require()` at build time, so a native-only
 * app — the one the whole optional-peer arrangement is for — failed to bundle
 * before the `catch` could run.
 */
import { createContext } from "react";
import type { MediaCacheBackend } from "./backend-contract";

/**
 * Provider value shape for React Native — either a single backend
 * (the common case) or a name → backend registry for multi-cache
 * apps.
 */
export type CacheBackendProviderValue =
  | MediaCacheBackend
  | Record<string, MediaCacheBackend>;

/**
 * The one context object, shared across both packages through the global.
 *
 * `globalThis` rather than a module-level `const` because module identity is
 * exactly what is not shared here: each package has its own copy of this file.
 */
const CONTEXT_KEY = "__MEDIA_CACHE_RN_BACKEND_CONTEXT__";

type ContextHolder = {
  [CONTEXT_KEY]?: React.Context<CacheBackendProviderValue | null>;
};

const holder = globalThis as ContextHolder;

export const CacheBackendContext: React.Context<CacheBackendProviderValue | null> =
  (holder[CONTEXT_KEY] ??= createContext<CacheBackendProviderValue | null>(null));

/**
 * Provides one or more {@link MediaCacheBackend} instances to the
 * component tree.
 *
 * ```tsx
 * // Single backend
 * <CacheProvider value={backend}>
 *   <App />
 * </CacheProvider>
 *
 * // Named registry
 * <CacheProvider value={{ default: appBackend, thumbs, videos }}>
 *   <App />
 * </CacheProvider>
 * ```
 *
 * `createReactNativeCache` is async — wrap in `useEffect` /
 * top-level await and only render `<CacheProvider>` once the
 * backend resolves.
 */
export const CacheProvider = CacheBackendContext.Provider;

/** A registry is a plain object; a single backend has the backend methods. */
export function isBackendRegistry(
  value: CacheBackendProviderValue,
): value is Record<string, MediaCacheBackend> {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as MediaCacheBackend).get !== "function"
  );
}

/**
 * Pick a backend out of a provider value. `selector` is a registry name, an
 * explicit backend (used as-is), or nothing for the single/`"default"` case.
 * Throws with the known names rather than returning undefined, because a
 * missing backend is a wiring mistake and silence makes it a rendering one.
 */
export function resolveBackend(
  provider: CacheBackendProviderValue,
  selector?: string | MediaCacheBackend,
): MediaCacheBackend {
  if (selector && typeof selector !== "string") {
    return selector;
  }
  if (!isBackendRegistry(provider)) {
    if (selector && selector !== "default") {
      throw new Error(
        `[MediaCache] Cannot resolve backend "${selector}": provider is a single backend, not a registry.`,
      );
    }
    return provider;
  }
  const name = selector ?? "default";
  const hit = provider[name];
  if (!hit) {
    const known = Object.keys(provider).join(", ") || "(empty registry)";
    throw new Error(
      `[MediaCache] Backend "${name}" not found in registry. Known: ${known}.`,
    );
  }
  return hit;
}
