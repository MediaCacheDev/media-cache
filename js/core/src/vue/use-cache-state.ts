import {
  subscribeKeyThrottled,
  type CacheSnapshot,
  type DownloadState,
  type StoreEntry,
  type ResolveOptions,
  type SubscribeKeyOptions,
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
 * Backed by {@link CacheStore.subscribeKey} - events for other keys
 * never wake this listener.
 *
 * ```vue
 * const dl = useCacheDownload(cache, 'https://cdn/photo.jpg')
 * <progress :value="dl.value?.percent ?? 0" max="1" />
 * ```
 */
export function useCacheDownload(
  cache: MediaCache,
  key: string,
  opts?: SubscribeKeyOptions,
  vue?: VueApi,
): Ref<DownloadState | null> {
  const store = getOrCreateDefaultStore(cache);
  const defaultRef = <T>(v: T): Ref<T> =>
    vue ? vue.ref(v) : { value: v };

  const state = defaultRef<DownloadState | null>(store.getDownload(key));
  const unsub = subscribeKeyThrottled(
    store,
    key,
    () => {
      state.value = store.getDownload(key);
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
 * Backed by {@link CacheStore.subscribeKey}.
 */
export function useCachedEntry(
  cache: MediaCache,
  urlOrKey: string | null | undefined,
  options?: ResolveOptions,
  vue?: VueApi,
): Ref<StoreEntry | null> {
  const store = getOrCreateDefaultStore(cache);
  const defaultRef = <T>(v: T): Ref<T> =>
    vue ? vue.ref(v) : { value: v };

  const explicitKey = options?.cacheKey ?? urlOrKey ?? null;
  const initial = explicitKey ? store.getSnapshot().entries[explicitKey] ?? null : null;
  const state = defaultRef<StoreEntry | null>(initial);

  if (!explicitKey) return state;

  const sync = (): void => {
    state.value = store.getSnapshot().entries[explicitKey] ?? null;
  };

  const unsub = store.subscribeKey(explicitKey, sync);

  const maybeResolve = (): void => {
    if (!urlOrKey) return;
    const e = state.value;
    if (e?.complete && e.src !== null) return;
    const dl = store.getDownload(explicitKey);
    if (dl?.status === "downloading" || dl?.status === "pending") return;
    store.resolve(urlOrKey, options);
  };
  maybeResolve();

  if (vue) {
    vue.onUnmounted(unsub);
  }

  return state;
}
