import {
  subscribeKeyThrottled,
  type CacheStore,
  type CacheSnapshot,
  type DownloadState,
  type StoreEntry,
  type ResolveOptions,
  type SubscribeKeyOptions,
} from "../state-store.js";
import type { Ref, VueApi } from "./types.js";

/**
 * Vue 3 composable that subscribes to the CacheStore.
 */
export function useCacheState(
  store: CacheStore,
  vue?: VueApi
): Ref<CacheSnapshot> {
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
 * Vue composable that tracks a single download by cache key. Returns
 * a ref that updates whenever the store emits an event for this key.
 *
 * Backed by {@link CacheStore.subscribeKey} — events for other keys
 * never wake this listener.
 *
 * ```vue
 * const dl = useCacheDownload(store, 'https://cdn/photo.jpg')
 * <progress :value="dl.value?.percent ?? 0" max="1" />
 * ```
 *
 * Cross-framework parity with `useCacheDownload` (React / Preact /
 * RN), `createCacheDownload` (Solid), `createCacheDownloadStore`
 * (Svelte), and `service.download()` (Angular).
 */
export function useCacheDownload(
  store: CacheStore,
  key: string,
  opts?: SubscribeKeyOptions,
  vue?: VueApi,
): Ref<DownloadState | null> {
  const defaultRef = <T>(v: T): Ref<T> =>
    vue ? vue.ref(v) : { value: v };

  const state = defaultRef<DownloadState | null>(store.getDownload(key));
  const unsub = subscribeKeyThrottled(store, key, () => {
    state.value = store.getDownload(key);
  }, opts);

  if (vue) vue.onUnmounted(unsub);

  return state;
}

/**
 * Vue composable that reactively reads a single {@link StoreEntry}
 * and auto-triggers `store.resolve()` if no entry exists yet. Returns
 * the *raw* store row — for render-ready output use
 * {@link useCachedMedia} instead.
 *
 * Backed by {@link CacheStore.subscribeKey}.
 *
 * Cross-framework parity with `useCachedEntry` (React / Preact / RN),
 * `createCachedEntry` (Solid), `createCachedEntryStore` (Svelte), and
 * `service.entry()` (Angular).
 */
export function useCachedEntry(
  store: CacheStore,
  urlOrKey: string | null | undefined,
  options?: ResolveOptions,
  vue?: VueApi,
): Ref<StoreEntry | null> {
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

  // Auto-fetch on mount (and on subsequent state changes that leave
  // us without bytes). Re-runs cheaply since `store.resolve()` dedupes
  // in-flight requests by key.
  const maybeResolve = (): void => {
    if (!urlOrKey) return;
    const e = state.value;
    if (e?.complete && e.src) return;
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
