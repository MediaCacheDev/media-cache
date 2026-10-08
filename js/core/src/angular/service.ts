/**
 * MediaCacheService - the Angular-idiomatic interface to MediaCache.
 *
 * Usage:
 * ```typescript
 * // In a provider:
 * { provide: MEDIA_CACHE_TOKEN, useValue: new MediaCache({ ... }) }
 * { provide: MediaCacheService, useFactory: (cache) => new MediaCacheService(cache), deps: [MEDIA_CACHE_TOKEN] }
 *
 * // In a component:
 * constructor(private cacheService: MediaCacheService) {}
 * ngOnInit() {
 *   this.cacheService.get("https://cdn.example.com/hero.jpg").subscribe(result => {
 *     this.src = result.src;
 *   });
 * }
 * ```
 */

import type {
  CacheRequestOptions,
  CachedMedia,
  CacheEvent,
  CacheEventType,
  CacheStats,
  HandleState,
} from "../types.js";
import type {
  CacheStore,
  CacheSnapshot,
  DownloadState,
  StoreEntry,
  ResolveOptions,
  SubscribeCacheKeyOptions,
} from "../state-store.js";
import { subscribeCacheKeyThrottled } from "../state-store.js";
import { getOrCreateDefaultStore } from "../cache-registry.js";
import { CacheObservable } from "./observable.js";
import type { MediaCache } from "../media-cache.js";

export const MEDIA_CACHE_TOKEN = "MEDIA_CACHE";

export class MediaCacheService {
  private _store: CacheStore;

  constructor(private cache: MediaCache) {
    // Re-use the lazy per-cache default store so other framework
    // bindings sharing the same cache see the same projection.
    this._store = getOrCreateDefaultStore(cache);
  }

  get(url: string, options?: CacheRequestOptions): CacheObservable<CachedMedia> {
    return new CacheObservable((observer) => {
      const handle = this.cache.get(url, options);
      handle
        .then((result) => {
          observer.next?.(result);
          observer.complete?.();
        })
        .catch((err) => {
          observer.error?.(err instanceof Error ? err : new Error(String(err)));
        });

      // release(): revoke the handle's blob URL (non-SW web mode) on
      // unsubscribe. No-op when src is not a blob URL.
      return { unsubscribe: () => { handle.cancel(); handle.release(); } };
    });
  }

  /**
   * Observable that emits live handle state updates (src, version, loading,
   * status, error). With SW active, the first emission has `src = url`
   * immediately. The `version` field flips on every meaningful entry mutation
   * (etag → version → size:lastAccessedAt) so consumers can use it as a
   * trackBy / change-detection key for `<img>` / `<video>` re-renders.
   *
   * **One-shot semantics:** completes on the first emission with
   * `loading=false`. Use {@link watchMedia} for long-lived subscriptions
   * that keep emitting on SWR revalidation events.
   */
  getLive(url: string, options?: CacheRequestOptions): CacheObservable<HandleState> {
    return new CacheObservable((observer) => {
      const handle = this.cache.get(url, options);

      observer.next?.({
        src: handle.src,
        version: handle.version,
        status: handle.status,
        loading: handle.loading,
        error: handle.error,
        entry: handle.entry,
      });

      const unsub = handle.onChange((state) => {
        observer.next?.(state);
        if (!state.loading) observer.complete?.();
      });

      return { unsubscribe: () => { unsub(); handle.cancel(); handle.release(); } };
    });
  }

  /**
   * Long-lived reactive watcher for a single URL. Emits {@link HandleState}
   * snapshots on every meaningful entry mutation - initial fetch resolution,
   * SWR background revalidation (`revalidating` → `revalidated`/`cached`),
   * 304 TTL refreshes, and explicit `invalidate()` cycles - until the
   * consumer unsubscribes.
   *
   * Cross-platform parity: mirrors the Capacitor `watchMedia()` watcher,
   * the Flutter `MediaCache.watch()` Stream, and the React Native /
   * web React/Vue/Solid/Svelte/Preact `useCachedMedia()` hooks. Drop the
   * emitted `state.src` straight into a stamped `<img [src]="src$ | async">`
   * binding and use `state.version` as a `trackBy` to force a re-render
   * when fresh bytes land.
   *
   * Differs from {@link getLive} in two ways:
   *
   * 1. Never completes - keep listening until you unsubscribe.
   * 2. Re-issues `cache.get()` is **not** required to receive revalidation
   *    events; the underlying handle's `onChange` fires for SWR
   *    transitions automatically, just like the JS-core `Handle`.
   */
  watchMedia(url: string, options?: CacheRequestOptions): CacheObservable<HandleState> {
    return new CacheObservable((observer) => {
      const handle = this.cache.get(url, options);

      observer.next?.({
        src: handle.src,
        version: handle.version,
        status: handle.status,
        loading: handle.loading,
        error: handle.error,
        entry: handle.entry,
      });

      const unsub = handle.onChange((state) => {
        observer.next?.(state);
        // Deliberately *no* observer.complete?.() on `!loading` - SWR
        // revalidation flips `loading` back to true on every background
        // refresh, and consumers want to keep receiving those updates.
      });

      return { unsubscribe: () => { unsub(); handle.cancel(); handle.release(); } };
    });
  }

  prefetch(urls: string[], options?: CacheRequestOptions): CacheObservable<void> {
    return new CacheObservable((observer) => {
      this.cache
        .prefetch(urls, options)
        .then(() => {
          observer.next?.(undefined);
          observer.complete?.();
        })
        .catch((err) => {
          observer.error?.(err instanceof Error ? err : new Error(String(err)));
        });
      return { unsubscribe: () => {} };
    });
  }

  stats(): CacheObservable<CacheStats> {
    return new CacheObservable((observer) => {
      this.cache
        .stats()
        .then((stats) => {
          observer.next?.(stats);
          observer.complete?.();
        })
        .catch((err) => {
          observer.error?.(err instanceof Error ? err : new Error(String(err)));
        });
      return { unsubscribe: () => {} };
    });
  }

  state(): CacheObservable<CacheSnapshot> {
    return new CacheObservable((observer) => {
      observer.next?.(this._store.getSnapshot());
      const unsub = this._store.subscribe(() => {
        observer.next?.(this._store.getSnapshot());
      });
      return { unsubscribe: unsub };
    });
  }

  /**
   * Observable that emits the latest {@link DownloadState} for `cacheKey`
   * (or `null` if no download exists for this key) every time the
   * store fires an event for this key.
   *
   * Backed by {@link CacheStore.subscribeCacheKey} - events for unrelated
   * keys are skipped at the dispatch layer, so this observable stays
   * quiet for everything except `cacheKey`.
   *
   * Cross-framework parity with `useCacheDownload` (React / Preact /
   * RN / Vue), `createCacheDownload` (Solid), and
   * `createCacheDownloadStore` (Svelte).
   */
  download(
    cacheKey: string,
    opts?: SubscribeCacheKeyOptions,
  ): CacheObservable<DownloadState | null> {
    return new CacheObservable((observer) => {
      observer.next?.(this._store.getDownload(cacheKey));
      const unsub = subscribeCacheKeyThrottled(this._store, cacheKey, () => {
        observer.next?.(this._store.getDownload(cacheKey));
      }, opts);
      return { unsubscribe: unsub };
    });
  }

  /**
   * Observable that emits the latest {@link StoreEntry} for
   * `urlOrCacheKey`. Auto-triggers `store.resolve()` on first subscribe if
   * no entry exists yet and no download is in flight - same auto-fetch
   * contract as {@link watchMedia} but exposes the *raw* store row
   * (size, etag, expiresAt, pinned, tags, score, …) instead of a
   * render-ready shape.
   *
   * Backed by {@link CacheStore.subscribeCacheKey}.
   *
   * Cross-framework parity with `useCachedEntry` (React / Preact / RN
   * / Vue), `createCachedEntry` (Solid), and `createCachedEntryStore`
   * (Svelte).
   */
  entry(urlOrCacheKey: string, options?: ResolveOptions): CacheObservable<StoreEntry | null> {
    const cacheKey = options?.cacheKey ?? urlOrCacheKey;

    return new CacheObservable((observer) => {
      const get = (): StoreEntry | null =>
        this._store.getSnapshot().entries[cacheKey] ?? null;
      const current = get();
      observer.next?.(current);

      // Auto-fetch on first subscribe - `store.resolve()` dedupes
      // concurrent in-flight requests by key.
      if (!(current?.complete && current.src !== null)) {
        const dl = this._store.getDownload(cacheKey);
        if (dl?.status !== "downloading" && dl?.status !== "pending") {
          this._store.resolve(urlOrCacheKey, options);
        }
      }

      const unsub = this._store.subscribeCacheKey(cacheKey, () => {
        observer.next?.(get());
      });
      return { unsubscribe: unsub };
    });
  }

  on<T extends CacheEvent = CacheEvent>(type: CacheEventType): CacheObservable<T> {
    return new CacheObservable((observer) => {
      const unsub = this.cache.on(type, (event) => {
        observer.next?.(event as unknown as T);
      });
      return { unsubscribe: unsub };
    });
  }

  has(url: string): CacheObservable<boolean> {
    return new CacheObservable((observer) => {
      this.cache
        .has(url)
        .then((exists) => {
          observer.next?.(exists);
          observer.complete?.();
        })
        .catch((err) => {
          observer.error?.(err instanceof Error ? err : new Error(String(err)));
        });
      return { unsubscribe: () => {} };
    });
  }

  getDownload(cacheKey: string): DownloadState | null {
    return this._store.getDownload(cacheKey);
  }

  destroy(): void {
    this._store.destroy();
  }
}
