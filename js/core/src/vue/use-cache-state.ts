import {
  subscribeCacheKeyThrottled,
  type CacheSnapshot,
  type DownloadState,
  type StoreEntry,
  type ResolveOptions,
  type SubscribeCacheKeyOptions,
} from "../state-store.js";
import { getOrCreateDefaultStore } from "../cache-registry.js";
import type { Ref, VueApi } from "./types.js";
import type { MediaCache } from "../media-cache.js";

/**
 * Vue 3 composable that subscribes to the cache's reactive store
 * and re-renders when state changes. The store is resolved
 * automatically from the supplied `cache` via the lazy default-store
 * registry.
 */
export function useCacheState(
  cache: MediaCache,
  vue?: VueApi,
): Ref<CacheSnapshot> {
  const store = getOrCreateDefaultStore(cache);
  const defaultRef = <T>(v: T): Ref<T> =>
    vue ? vue.ref(v) : { value: v };

  const state = defaultRef(store.getSnapshot());
  const unsub = store.subscribe(() => {
    state.value = store.getSnapshot();
  });

  if (vue) {
    vue.onUnmounted(unsub);
  }

  return state;
}

/**
 * Vue composable that tracks a single download by cache key.
 * Returns a ref that updates whenever the store emits an event for
 * this key.
 *
 * Backed by {@link CacheStore.subscribeCacheKey} - events for other keys
 * never wake this listener.
 *
 * ```vue
 * const dl = useCacheDownload(cache, 'https://cdn/photo.jpg')
 * <progress :value="dl.value?.percent ?? 0" max="1" />
 * ```
 */
export function useCacheDownload(
  cache: MediaCache,
  cacheKey: string,
  opts?: SubscribeCacheKeyOptions,
  vue?: VueApi,
): Ref<DownloadState | null> {
  const store = getOrCreateDefaultStore(cache);
  const defaultRef = <T>(v: T): Ref<T> =>
    vue ? vue.ref(v) : { value: v };

  const state = defaultRef<DownloadState | null>(store.getDownload(cacheKey));
  const unsub = subscribeCacheKeyThrottled(
    store,
    cacheKey,
    () => {
      state.value = store.getDownload(cacheKey);
    },
    opts,
  );

  if (vue) vue.onUnmounted(unsub);

  return state;
}

/**
 * Vue composable that reactively reads a single {@link StoreEntry}
 * and auto-triggers `store.resolve()` if no entry exists yet.
 * Returns the *raw* store row - for render-ready output use
 * {@link useCachedMedia} instead.
 *
 * Backed by {@link CacheStore.subscribeCacheKey}.
 */
export function useCachedEntry(
  cache: MediaCache,
  urlOrCacheKey: string | null | undefined,
  options?: ResolveOptions,
  vue?: VueApi,
): Ref<StoreEntry | null> {
  const store = getOrCreateDefaultStore(cache);
  const defaultRef = <T>(v: T): Ref<T> =>
    vue ? vue.ref(v) : { value: v };

  const explicitCacheKey = options?.cacheKey ?? urlOrCacheKey ?? null;
  const initial = explicitCacheKey ? store.getSnapshot().entries[explicitCacheKey] ?? null : null;
  const state = defaultRef<StoreEntry | null>(initial);

  if (!explicitCacheKey) return state;

  const sync = (): void => {
    state.value = store.getSnapshot().entries[explicitCacheKey] ?? null;
  };

  const unsub = store.subscribeCacheKey(explicitCacheKey, sync);

  const maybeResolve = (): void => {
    if (!urlOrCacheKey) return;
    const e = state.value;
    if (e?.complete && e.src !== null) return;
    const dl = store.getDownload(explicitCacheKey);
    if (dl?.status === "downloading" || dl?.status === "pending") return;
    store.resolve(urlOrCacheKey, options);
  };
  maybeResolve();

  if (vue) {
    vue.onUnmounted(unsub);
  }

  return state;
}
