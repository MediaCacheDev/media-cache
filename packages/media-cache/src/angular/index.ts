/**
 * Angular binding for MediaCache.
 *
 * Provides a framework-agnostic service wrapper, injection token,
 * and provider factory. Does NOT depend on @angular/core at compile time —
 * uses plain TypeScript with documented Angular patterns.
 *
 * The consumer provides the Angular DI wiring; this module provides
 * the logic and types.
 */

import type {
  MediaCache,
  MediaCacheConfig,
  CacheRequestOptions,
  CacheResult,
  CacheEvent,
  CacheEventType,
  CacheStats,
  DownloadHandle,
} from "../types.js";
import type { CacheStore, CacheSnapshot, DownloadState } from "../state-store.js";
import { createCacheStore } from "../state-store.js";

export { createMediaCache } from "../media-cache.js";

// ─── Injection token name ─────────────────────────────────────────────────────

export const MEDIA_CACHE_TOKEN = "MEDIA_CACHE";

// ─── Service class ────────────────────────────────────────────────────────────

type Observer<T> = {
  next?: (value: T) => void;
  error?: (err: Error) => void;
  complete?: () => void;
};

type Subscription = { unsubscribe: () => void };

/**
 * Observable-like wrapper for Angular consumption.
 * Angular projects will typically wrap this with RxJS `from()` or use it directly.
 */
export class CacheObservable<T> {
  constructor(private _subscribe: (observer: Observer<T>) => Subscription | (() => void)) {}

  subscribe(observerOrNext: Observer<T> | ((value: T) => void)): Subscription {
    const observer: Observer<T> =
      typeof observerOrNext === "function"
        ? { next: observerOrNext }
        : observerOrNext;

    const teardown = this._subscribe(observer);
    if (typeof teardown === "function") {
      return { unsubscribe: teardown };
    }
    return teardown;
  }
}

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
 *     this.uri = result.uri;
 *   });
 * }
 * ```
 */
export class MediaCacheService {
  private _store: CacheStore;

  constructor(private cache: MediaCache) {
    this._store = createCacheStore(cache);
  }

  get(url: string, options?: CacheRequestOptions): CacheObservable<CacheResult> {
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

// ─── Provider helper ──────────────────────────────────────────────────────────

/**
 * Helper to generate Angular provider configuration.
 *
 * Returns a plain object array that Angular's DI can consume.
 * The consumer passes this to their `providers` array.
 *
 * ```typescript
 * // app.config.ts
 * import { provideMediaCache } from "media-cache/angular"
 * import { IndexedDBStorageAdapter } from "media-cache/web"
 *
 * export const appConfig = {
 *   providers: [
 *     ...provideMediaCache({
 *       storage: new IndexedDBStorageAdapter(),
 *     })
 *   ]
 * }
 * ```
 */
export function provideMediaCache(config: MediaCacheConfig): Array<{
  provide: string | typeof MediaCacheService;
  useValue?: MediaCache;
  useFactory?: () => MediaCacheService;
  deps?: string[];
}> {
  const cache = createMediaCacheFromCore(config);

  return [
    { provide: MEDIA_CACHE_TOKEN, useValue: cache },
    {
      provide: MediaCacheService,
      useFactory: () => new MediaCacheService(cache),
    },
  ];
}

import { createMediaCache as createMediaCacheFromCore } from "../media-cache.js";

// ─── Type exports ─────────────────────────────────────────────────────────────

export type {
  MediaCache,
  MediaCacheConfig,
  CacheRequestOptions,
  CacheResult,
  CacheEvent,
  CacheEventType,
  CacheStats,
  CacheStore,
  CacheSnapshot,
  DownloadState,
  DownloadHandle,
};
