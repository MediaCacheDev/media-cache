import {
  subscribeKeyThrottled,
  type CacheStore,
  type CacheSnapshot,
  type DownloadState,
  type StoreEntry,
  type ResolveOptions,
  type SubscribeKeyOptions,
} from "../state-store.js";
import type { Readable } from "./types.js";

/**
 * Svelte readable store for CacheSnapshot state.
 */
export function createCacheStateStore(
  store: CacheStore
): Readable<CacheSnapshot> {
  return {
    subscribe(run: (value: CacheSnapshot) => void): () => void {
      run(store.getSnapshot());
      return store.subscribe(() => {
        run(store.getSnapshot());
      });
    },
  };
}

/**
 * Svelte readable store that tracks a single download by cache key.
 *
 * Emits the latest {@link DownloadState} (or `null` if no download
 * exists for this key) every time the store fires an event for this
 * key. Backed by {@link CacheStore.subscribeKey} — events for other
 * keys are skipped at the dispatch layer.
 *
 * ```svelte
 * <script>
 *   const dl = createCacheDownloadStore(store, url);
 * </script>
 * <progress value={$dl?.percent ?? 0} max="1" />
 * ```
 *
 * Cross-framework parity with `useCacheDownload` (React / Preact / RN
 * / Vue), `createCacheDownload` (Solid), and `service.download()`
 * (Angular).
 */
export function createCacheDownloadStore(
  store: CacheStore,
  key: string,
  opts?: SubscribeKeyOptions,
): Readable<DownloadState | null> {
  return {
    subscribe(run: (value: DownloadState | null) => void): () => void {
      run(store.getDownload(key));
      return subscribeKeyThrottled(store, key, () => {
        run(store.getDownload(key));
      }, opts);
    },
  };
}

/**
 * Svelte readable store that emits the latest {@link StoreEntry} for
 * `urlOrKey`. Auto-triggers `store.resolve()` on first subscribe if
 * no entry exists yet and no download is in flight — same auto-fetch
 * contract as {@link createCachedMediaStore} but exposes the *raw*
 * store row instead of a render-ready shape.
 *
 * Backed by {@link CacheStore.subscribeKey}.
 *
 * Cross-framework parity with `useCachedEntry` (React / Preact / RN /
 * Vue), `createCachedEntry` (Solid), and `service.entry()`
 * (Angular).
 */
export function createCachedEntryStore(
  store: CacheStore,
  urlOrKey: string,
  options?: ResolveOptions,
): Readable<StoreEntry | null> {
  const key = options?.cacheKey ?? urlOrKey;

  return {
    subscribe(run: (value: StoreEntry | null) => void): () => void {
      const get = (): StoreEntry | null =>
        store.getSnapshot().entries[key] ?? null;
      const current = get();
      run(current);

      // Auto-fetch on first subscribe — dedup'd by key inside
      // `store.resolve()` so concurrent subscribers don't duplicate.
      if (!(current?.complete && current.src)) {
        const dl = store.getDownload(key);
        if (dl?.status !== "downloading" && dl?.status !== "pending") {
          store.resolve(urlOrKey, options);
        }
      }

      return store.subscribeKey(key, () => {
        run(get());
      });
    },
  };
}
