/**
 * Shared helpers for the framework bindings.
 *
 * Two responsibilities, both consumed by every UI adapter (React,
 * Preact, Solid, Vue, Svelte, Angular, React Native):
 *
 *   1. **Cache resolution** - a `CacheProvider` in any framework can
 *      carry either a single {@link MediaCache} or a *named registry*
 *      (`Record<string, MediaCache>`). {@link resolveCache} normalises
 *      the access pattern; hooks call it with an optional name (or an
 *      explicit instance escape-hatch) and get a single cache back.
 *
 *   2. **Lazy default store** - most apps only ever want the default
 *      reactive store for a cache. {@link getOrCreateDefaultStore}
 *      keeps a per-cache singleton in a module-level `WeakMap` so
 *      hooks can derive a store from a cache without forcing every
 *      consumer to wire up `<StoreProvider>` or call
 *      {@link createCacheStore} manually.
 *
 * Both are framework-agnostic - pure functions over `MediaCache`
 * instances and a JS `WeakMap`. The framework adapters layer their
 * own context / DI plumbing on top.
 */

import type { CacheStore } from "./state-store.js";
import { createCacheStore } from "./state-store.js";
import type { MediaCache } from "./media-cache.js";

/**
 * Reserved key used by every framework binding to look up the
 * implicit default cache from a registry. Picked at design time so
 * consumers writing `<CacheProvider value={{ default: cache, … }}>`
 * get the exact key tooling expects.
 */
export const DEFAULT_CACHE_KEY = "default";

/**
 * Module augmentation hook for application code. Apps that use a
 * named registry can declare their cache names once and get
 * autocomplete + type-safe lookups everywhere a hook accepts
 * `cache: keyof CacheRegistry`.
 *
 * ```ts
 * declare module "media-cache" {
 *   interface CacheRegistry {
 *     thumbs: MediaCache;
 *     videos: MediaCache;
 *   }
 * }
 *
 * useCachedMedia(url, { cache: "thumbs" }); // ✅ autocomplete
 * useCachedMedia(url, { cache: "typo" });   // ❌ type error
 * ```
 *
 * The default empty interface keeps single-cache callers free of
 * extra type ceremony - `cache: string` is always accepted as a
 * fallback when no augmentation is present.
 */
// eslint-disable-next-line @typescript-eslint/no-empty-object-type
export interface CacheRegistry {}

/**
 * Convenience name resolver. When `CacheRegistry` is augmented this
 * resolves to `"thumbs" | "videos" | …`; otherwise it falls back to
 * a generic `string` so untyped registries still work.
 */
export type CacheName = keyof CacheRegistry extends never
  ? string
  : keyof CacheRegistry & string;

/**
 * Shape accepted by every framework's `CacheProvider` `value` prop.
 * Either a single cache (the common case) or a name → cache record
 * for multi-cache apps.
 */
export type CacheProviderValue =
  | MediaCache
  | Record<string, MediaCache>;

/**
 * Binding-layer options surfaced on every reactive hook. Lets the
 * caller pick which cache from the registry to consult, or pass an
 * explicit `MediaCache` instance to bypass the registry entirely
 * (handy for tests and library code).
 */
export interface CacheBindingOptions {
  /**
   * Cache selector. Resolution order (highest → lowest priority):
   *
   *   1. `MediaCache` instance - used directly.
   *   2. `string` name - looked up in the ambient registry; throws
   *      if the provider doesn't carry a registry or the key is
   *      missing.
   *   3. `undefined` - falls back to the registry's `"default"`
   *      entry, or to a single-cache provider's only value.
   */
  cache?: CacheName | (string & {}) | MediaCache;
}

/**
 * Type guard distinguishing the two shapes a framework's
 * `CacheProvider` can carry. A registry is any plain object that
 * isn't a `MediaCache` instance - `MediaCache` is a class with
 * methods like `get`, `put`, etc., so structural detection on
 * `typeof value.get === "function"` is reliable.
 */
export function isCacheRegistry(
  value: CacheProviderValue,
): value is Record<string, MediaCache> {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as MediaCache).get !== "function"
  );
}

/**
 * Resolve a cache from a provider value + optional selector.
 *
 *   - `selector` is an explicit `MediaCache` → returned as-is.
 *   - `selector` is a string name → looked up in the registry.
 *   - `selector` is undefined → registry `"default"` key, or the
 *     lone cache from a single-cache provider.
 *
 * Throws a clear, actionable error when resolution fails so
 * mis-configured trees fail fast at render time rather than silently
 * binding to the wrong cache.
 */
export function resolveCache(
  provider: CacheProviderValue,
  selector?: CacheName | string | MediaCache,
): MediaCache {
  if (selector && typeof selector !== "string") {
    return selector;
  }

  if (!isCacheRegistry(provider)) {
    if (selector && selector !== DEFAULT_CACHE_KEY) {
      throw new Error(
        `[MediaCache] Cannot resolve cache "${selector}": provider is a single MediaCache instance, ` +
          `not a registry. Pass a Record<string, MediaCache> to <CacheProvider> to enable named lookups.`,
      );
    }
    return provider;
  }

  const name = selector ?? DEFAULT_CACHE_KEY;
  const hit = provider[name];
  if (!hit) {
    const known = Object.keys(provider).join(", ") || "(empty registry)";
    throw new Error(
      `[MediaCache] Cache "${name}" not found in registry. Known names: ${known}.`,
    );
  }
  return hit;
}

// ─── Lazy default store ──────────────────────────────────────

/**
 * Per-cache reactive-store singletons. Keyed weakly so caches that
 * fall out of scope let their stores be GC'd alongside them.
 */
const defaultStores: WeakMap<MediaCache, CacheStore> = new WeakMap();

/**
 * Resolve (or lazily create) the default {@link CacheStore} for a
 * cache. All framework hooks that need a reactive store route
 * through this so consumers don't have to wire one up manually -
 * `<CacheProvider value={cache}>` is enough for the common case.
 *
 * Advanced users wanting a custom store (e.g. a mock for tests, a
 * separate snapshot for SSR, or a derived projection) should still
 * wrap the relevant subtree with their framework's `<StoreProvider>`
 * - the explicit override always wins over the lazy default.
 */
export function getOrCreateDefaultStore(cache: MediaCache): CacheStore {
  let store = defaultStores.get(cache);
  if (!store) {
    store = createCacheStore(cache);
    defaultStores.set(cache, store);
  }
  return store;
}

/**
 * Test-only helper: clear the cached default store for a cache so
 * the next `getOrCreateDefaultStore(cache)` builds a fresh one.
 * Useful when a test re-creates a cache instance and wants the
 * subsequent store reads to start clean. Not exported from
 * `media-cache` proper - bindings can re-export from their own
 * `testing` entrypoint when needed.
 */
export function _resetDefaultStore(cache: MediaCache): void {
  defaultStores.delete(cache);
}
