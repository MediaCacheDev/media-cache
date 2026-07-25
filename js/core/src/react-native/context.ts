import { createContext, useContext, useMemo } from "react";
import type { MediaCacheBackend } from "./backend.js";
import type { CacheStore } from "../state-store.js";
import type {
  CacheBindingOptions,
  CacheName,
} from "../cache-registry.js";
import { createBackendCacheStore } from "./backend-store.js";

/**
 * Provider value shape for React Native — either a single backend
 * (the common case) or a name → backend registry for multi-cache
 * apps.
 */
export type CacheBackendProviderValue =
  | MediaCacheBackend
  | Record<string, MediaCacheBackend>;

const CacheBackendContext = createContext<CacheBackendProviderValue | null>(null);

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

function isBackendRegistry(
  value: CacheBackendProviderValue,
): value is Record<string, MediaCacheBackend> {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as MediaCacheBackend).get !== "function"
  );
}

function resolveBackend(
  provider: CacheBackendProviderValue,
  selector?: CacheName | string | MediaCacheBackend,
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

export { CacheBackendContext, CacheStoreContext };
