import {
  subscribeCacheKeyThrottled,
  type CacheSnapshot,
  type DownloadState,
  type StoreEntry,
  type ResolveOptions,
  type SubscribeCacheKeyOptions,
} from "../state-store.js";
import { getOrCreateDefaultStore } from "../cache-registry.js";
import type { Readable } from "./types.js";
import type { MediaCache } from "../media-cache.js";

/**
 * Svelte readable store for CacheSnapshot state. Resolves the
 * underlying reactive store from `cache` via the lazy default-store
 * registry - no need to instantiate one yourself.
 */
export function createCacheStateStore(
  cache: MediaCache,
): Readable<CacheSnapshot> {
  const store = getOrCreateDefaultStore(cache);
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
 * Svelte readable store that tracks a single download by cache
 * key.
 *
 * Emits the latest {@link DownloadState} (or `null` if no download
 * exists for this key) every time the store fires an event for
 * this key. Backed by {@link CacheStore.subscribeCacheKey} - events for
 * other keys are skipped at the dispatch layer.
 *
 * ```svelte
 * <script>
 *   const dl = createCacheDownloadStore(cache, url);
 * </script>
 * <progress value={$dl?.percent ?? 0} max="1" />
 * ```
 */
export function createCacheDownloadStore(
  cache: MediaCache,
  cacheKey: string,
  opts?: SubscribeCacheKeyOptions,
): Readable<DownloadState | null> {
  const store = getOrCreateDefaultStore(cache);
  return {
    subscribe(run: (value: DownloadState | null) => void): () => void {
      run(store.getDownload(cacheKey));
      return subscribeCacheKeyThrottled(store, cacheKey, () => {
        run(store.getDownload(cacheKey));
      }, opts);
    },
  };
}

/**
 * Svelte readable store that emits the latest {@link StoreEntry}
 * for `urlOrCacheKey`. Auto-triggers `store.resolve()` on first
 * subscribe if no entry exists yet and no download is in flight -
 * same auto-fetch contract as {@link createCachedMediaStore} but
 * exposes the *raw* store row instead of a render-ready shape.
 */
export function createCachedEntryStore(
  cache: MediaCache,
  urlOrCacheKey: string,
  options?: ResolveOptions,
): Readable<StoreEntry | null> {
  const store = getOrCreateDefaultStore(cache);
  const cacheKey = options?.cacheKey ?? urlOrCacheKey;

  return {
    subscribe(run: (value: StoreEntry | null) => void): () => void {
      const get = (): StoreEntry | null =>
        store.getSnapshot().entries[cacheKey] ?? null;
      const current = get();
      run(current);

      if (!(current?.complete && current.src !== null)) {
        const dl = store.getDownload(cacheKey);
        if (dl?.status !== "downloading" && dl?.status !== "pending") {
          store.resolve(urlOrCacheKey, options);
        }
      }

      return store.subscribeCacheKey(cacheKey, () => {
        run(get());
      });
    },
  };
}
