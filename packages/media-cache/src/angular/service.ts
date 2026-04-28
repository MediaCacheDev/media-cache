/**
 * MediaCacheService — the Angular-idiomatic interface to MediaCache.
 *
 * Usage:
 * ```typescript
 * // In a provider:
 * { provide: MEDIA_CACHE_TOKEN, useValue: createMediaCache({ ... }) }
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
  MediaCache,
  CacheRequestOptions,
  CachedMedia,
  CacheEvent,
  CacheEventType,
  CacheStats,
  HandleState,
} from "../types.js";
import type { CacheStore, CacheSnapshot, DownloadState } from "../state-store.js";
import { createCacheStore } from "../state-store.js";
import { CacheObservable } from "./observable.js";

export const MEDIA_CACHE_TOKEN = "MEDIA_CACHE";

export class MediaCacheService {
  private _store: CacheStore;

  constructor(private cache: MediaCache) {
    this._store = createCacheStore(cache);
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

      return { unsubscribe: () => handle.cancel() };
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

      return { unsubscribe: () => { unsub(); handle.cancel(); } };
    });
  }

  /**
   * Long-lived reactive watcher for a single URL. Emits {@link HandleState}
   * snapshots on every meaningful entry mutation — initial fetch resolution,
   * SWR background revalidation (`revalidating` → `revalidated`/`cached`),
   * 304 TTL refreshes, and explicit `invalidate()` cycles — until the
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
   * 1. Never completes — keep listening until you unsubscribe.
   * 2. Re-issues `cache.get()` is **not** required to receive revalidation
   *    events; the underlying handle's `onChange` fires for SWR
   *    transitions automatically, just like the JS-core `DownloadHandle`.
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
        // Deliberately *no* observer.complete?.() on `!loading` — SWR
        // revalidation flips `loading` back to true on every background
        // refresh, and consumers want to keep receiving those updates.
      });

      return { unsubscribe: () => { unsub(); handle.cancel(); } };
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

  getDownload(key: string): DownloadState | null {
    return this._store.getDownload(key);
  }

  destroy(): void {
    this._store.destroy();
  }
}
