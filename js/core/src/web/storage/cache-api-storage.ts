import type { StorageAdapter, StorageLayout, StorageWriteOptions } from "../../types.js";
import type { IndexAdapter } from "../../index-storage.js";
import { asError } from "../../errors.js";
import { silentLog, type Log } from "../../logging/index.js";
import { cacheKeyToUrl } from "../../sw/key-to-url.js";
import { DEFAULT_CACHE_NAME } from "../../namespaced-storage.js";
import { CacheApiIndexAdapter } from "./cache-api-index.js";

export interface CacheApiStorageConfig {
  /** Name of the Cache storage bucket. Default: "mediacache" */
  cacheName?: string;
  /**
   * Layout for synthetic URLs in the Cache API bucket. Defaults to
   * `"mirror"` so cacheKey path segments are preserved as URL path segments
   * (`<origin>/example.com/team/img.png`). The Cache API itself is a flat
   * KV at the storage layer - the URL hierarchy is a developer-experience
   * affordance (DevTools cache view groups by path) and lets the Service
   * Worker fetch handler reuse the same `cacheKeyToUrl` helper for lookup.
   */
  layout?: StorageLayout;
  /**
   * Eviction callback invoked when a write hits QuotaExceededError.
   * Should free space and resolve. If not provided, the error is rethrown.
   */
  onQuotaExceeded?: () => Promise<void>;
}

/**
 * Browser Cache API storage adapter.
 * Uses `caches.open()` / `cache.match()` / `cache.put()` / `cache.delete()`.
 * Well-suited for HTTP response caching and available in browsers + service workers.
 *
 * When used with a Service Worker, the SW fetch handler imports the same
 * `cacheKeyToUrl` function to look up responses in this exact bucket - zero
 * duplication, single source of truth.
 */
export class CacheApiStorageAdapter implements StorageAdapter {
  private log: Log = silentLog;

  /** @internal */
  _attachLog(log: Log): void {
    this.log = log.child({ plugin: "cache-api" });
  }


  private cacheName: string;
  private layout: StorageLayout;
  private cachePromise: Promise<Cache> | null = null;
  private onQuotaExceeded?: () => Promise<void>;

  constructor(config: CacheApiStorageConfig = {}) {
    this.cacheName = config.cacheName ?? DEFAULT_CACHE_NAME;
    this.layout = config.layout ?? "mirror";
    this.onQuotaExceeded = config.onQuotaExceeded;
  }

  private getCache(): Promise<Cache> {
    if (!this.cachePromise) {
      this.cachePromise = caches.open(this.cacheName);
    }
    return this.cachePromise;
  }

  private url(cacheKey: string): string {
    return cacheKeyToUrl(cacheKey, this.layout);
  }

  async read(cacheKey: string): Promise<ArrayBuffer | null> {
    const cache = await this.getCache();
    const response = await cache.match(this.url(cacheKey));
    if (!response) return null;
    return response.arrayBuffer();
  }

  async write(cacheKey: string, data: ArrayBuffer, options?: StorageWriteOptions): Promise<void> {
    const cache = await this.getCache();
    const url = this.url(cacheKey);
    const ct = options?.contentType ?? "application/octet-stream";
    const response = new Response(data, {
      headers: {
        "Content-Length": String(data.byteLength),
        "Content-Type": ct,
        "X-MediaCache-Key": cacheKey,
      },
    });

    try {
      await cache.put(url, response);
    } catch (err: unknown) {
      if (
        err instanceof DOMException &&
        err.name === "QuotaExceededError" &&
        this.onQuotaExceeded
      ) {
        // The browser refused the write for space. We free some and retry once;
        // either way the app deserves to know it is at its storage ceiling.
        this.log.warn("storage.pressure", {
          reason: "quota-exceeded",
          cacheKey: cacheKey,
          bytes: data.byteLength,
          message: "evicting to make room and retrying the write once",
        });
        await this.onQuotaExceeded();
        const retryResponse = new Response(data, {
          headers: {
            "Content-Length": String(data.byteLength),
            "Content-Type": ct,
            "X-MediaCache-Key": cacheKey,
          },
        });
        await cache.put(url, retryResponse);
      } else {
        throw err;
      }
    }
  }

  async delete(cacheKey: string): Promise<void> {
    const cache = await this.getCache();
    await cache.delete(this.url(cacheKey));
  }

  async exists(cacheKey: string): Promise<boolean> {
    const cache = await this.getCache();
    const response = await cache.match(this.url(cacheKey));
    return response !== undefined;
  }

  async getSize(cacheKey: string): Promise<number | null> {
    const cache = await this.getCache();
    const response = await cache.match(this.url(cacheKey));
    if (!response) return null;
    const lengthHeader = response.headers.get("Content-Length");
    if (lengthHeader) return parseInt(lengthHeader, 10);
    const data = await response.arrayBuffer();
    return data.byteLength;
  }

  async listCacheKeys(prefix?: string): Promise<string[]> {
    const cache = await this.getCache();
    const requests = await cache.keys();
    const cacheKeys: string[] = [];
    for (const request of requests) {
      const response = await cache.match(request);
      if (!response) continue;
      // Exact round-trip via the X-MediaCache-Key header stamped by write().
      // The synthetic URL alone can't be reversed: cacheKeyToUrl drops the scheme
      // and sanitizes characters like `:` and `?` to `_`, so a path-derived
      // key would no longer match what read()/getSize()/delete() expect -
      // which silently breaks everything built on listCacheKeys round-trips
      // (namespaced getTotalSize → the eviction size budget, clear(), ...).
      const exact = response.headers.get("X-MediaCache-Key");
      const cacheKey = exact ?? this.cacheKeyFromUrl(request.url);
      if (prefix !== undefined && !cacheKey.startsWith(prefix)) continue;
      cacheKeys.push(cacheKey);
    }
    return cacheKeys;
  }

  /**
   * Legacy fallback for entries written before the X-MediaCache-Key header
   * existed: reconstruct an approximate key from the synthetic URL's path
   * (scheme dropped, sanitized characters not restored).
   */
  private cacheKeyFromUrl(requestUrl: string): string {
    const url = new URL(requestUrl);
    const pathname = url.pathname.slice(1);
    return pathname.split("/").map(decodeURIComponent).join("/");
  }

  async getTotalSize(): Promise<number> {
    const cache = await this.getCache();
    const requests = await cache.keys();
    let total = 0;
    for (const request of requests) {
      const response = await cache.match(request);
      if (response) {
        const lengthHeader = response.headers.get("Content-Length");
        if (lengthHeader) {
          total += parseInt(lengthHeader, 10);
        } else {
          const data = await response.arrayBuffer();
          total += data.byteLength;
        }
      }
    }
    return total;
  }

  /** Companion granular index on the Cache API, in a separate `-index` bucket. */
  createIndexAdapter(): IndexAdapter {
    return new CacheApiIndexAdapter({ cacheName: `${this.cacheName}-index` });
  }
}
