import { createContext, useContext, useMemo } from "react";
import type { MediaCacheBackend } from "./backend.js";
import type { CacheStore } from "../state-store.js";
import type {
  CacheBindingOptions,
  CacheName,
} from "../cache-registry.js";
import { createBackendCacheStore } from "./backend-store.js";
import {
  CacheBackendContext,
  CacheProvider,
  resolveBackend,
  type CacheBackendProviderValue,
} from "./backend-context.js";

// The context, the provider and the lookup live in `./backend-context.ts`
// because `media-cache-react-native` needs them too and cannot import them
// (docs/react-native-core-peer-dependency.md §15). Re-exported here so this
// stays the module callers reach for.
export { CacheProvider };
export type { CacheBackendProviderValue };

/**
 * Returns a {@link MediaCacheBackend} from the nearest
 * {@link CacheProvider}. Pass a name (or an explicit backend
 * instance) to pick from a registry.
 */
export function useCacheBackend(
  selector?: CacheName | string | MediaCacheBackend,
): MediaCacheBackend {
  const provider = useContext(CacheBackendContext);
  if (!provider) {
    throw new Error(
      "[MediaCache] No CacheProvider found. " +
        "Wrap your component tree with <CacheProvider value={cache}>.",
    );
  }
  return resolveBackend(provider, selector);
}

function useResolvedBackend(
  options?: CacheBindingOptions,
): MediaCacheBackend {
  return useCacheBackend(
    options?.cache as CacheName | string | MediaCacheBackend | undefined,
  );
}

// ─── BackendCacheStore singletons ────────────────────────────

const defaultBackendStores: WeakMap<MediaCacheBackend, CacheStore> = new WeakMap();

/**
 * Resolve (or lazily create) the default {@link CacheStore} for a
 * backend. Mirrors the JS-core `getOrCreateDefaultStore` but uses
 * `createBackendCacheStore` so the underlying transport is the RN
 * backend (with native bridge events).
 */
export function getOrCreateDefaultBackendStore(
  backend: MediaCacheBackend,
): CacheStore {
  let store = defaultBackendStores.get(backend);
  if (!store) {
    store = createBackendCacheStore(backend, backend._log);
    defaultBackendStores.set(backend, store);
  }
  return store;
}

// ─── Optional CacheStore override ────────────────────────────

const CacheStoreContext = createContext<CacheStore | null>(null);

/**
 * Optional override for the default per-backend {@link CacheStore}
 * singleton. Most apps never use it — the RN hooks fall back to a
 * lazy default store derived from the backend. Wrap a subtree with
 * `<StoreProvider value={mock}>` to inject a custom store (mostly
 * useful for tests).
 */
export const StoreProvider = CacheStoreContext.Provider;

/**
 * Resolve the active {@link CacheStore} for a hook call. Lookup
 * priority: explicit `<StoreProvider>` override → lazy per-backend
 * default singleton. The backend lookup is skipped entirely when an
 * explicit store is mounted, so test code can inject a mock store
 * via `<StoreProvider>` without also wiring up a `<CacheProvider>`.
 */
export function useCacheStoreContext(
  options?: CacheBindingOptions,
): CacheStore {
  const explicit = useContext(CacheStoreContext);
  const provider = useContext(CacheBackendContext);
  return useMemo(() => {
    if (explicit) return explicit;
    if (!provider) {
      throw new Error(
        "[MediaCache] No CacheProvider found. " +
          "Wrap your component tree with <CacheProvider value={cache}>.",
      );
    }
    const backend = resolveBackend(
      provider,
      options?.cache as CacheName | string | MediaCacheBackend | undefined,
    );
    return getOrCreateDefaultBackendStore(backend);
  }, [explicit, provider, options?.cache]);
}

// ─── Adaptive (HLS/DASH) player libraries ────────────────────

/**
 * The `hls.js` / `dashjs` modules an app has bundled, for
 * {@link AdaptiveLibsProvider}.
 *
 * Typed as `unknown` for the same reason `AdaptiveStreamConfig` does: neither
 * library is a dependency of this package, so naming their types here would
 * make them one.
 */
export interface AdaptiveLibs {
  /** The `hls.js` default export (the `Hls` constructor). */
  hls?: unknown;
  /** The `dashjs` module namespace. */
  dash?: unknown;
}

const AdaptiveLibsContext = createContext<AdaptiveLibs | null>(null);

/**
 * Supply `hls.js` / `dashjs` to every `<StreamingVideo>` below it, so an app
 * wires them once rather than at each call site. A `hlsLib` / `dashLib` prop on
 * an individual video still wins.
 *
 * Needed because the fallback — `import("hls.js")` at runtime — cannot work in
 * a browser: the specifier is bare, and nothing resolves bare specifiers
 * without an import map. Bundling the libraries unconditionally instead would
 * cost every app that plays only progressive MP4 several hundred KB, so the
 * app passes in what it already has:
 *
 * ```tsx
 * import Hls from 'hls.js';
 * import * as dashjs from 'dashjs';
 *
 * <AdaptiveLibsProvider value={{ hls: Hls, dash: dashjs }}>
 *   <App />
 * </AdaptiveLibsProvider>
 * ```
 *
 * Only relevant on web. Native resolves HLS/DASH in the platform player.
 */
export const AdaptiveLibsProvider = AdaptiveLibsContext.Provider;

/** The nearest {@link AdaptiveLibsProvider}'s libraries, or none. */
export function useAdaptiveLibs(): AdaptiveLibs | null {
  return useContext(AdaptiveLibsContext);
}

export { CacheBackendContext, CacheStoreContext, AdaptiveLibsContext };
