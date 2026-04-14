import type { StorageAdapter, StorageWriteOptions } from "../../types.js";
import { keyToUrl } from "../../sw/key-to-url.js";

export interface CacheApiStorageConfig {
  /** Name of the Cache storage bucket. Default: "media-cache" */
  cacheName?: string;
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
 * `keyToUrl` function to look up responses in this exact bucket — zero
 * duplication, single source of truth.
 */
export class CacheApiStorageAdapter implements StorageAdapter {
  private cacheName: string;
  private cachePromise: Promise<Cache> | null = null;
  private onQuotaExceeded?: () => Promise<void>;

  constructor(config: CacheApiStorageConfig = {}) {
    this.cacheName = config.cacheName ?? "media-cache";
    this.onQuotaExceeded = config.onQuotaExceeded;
  }

  private getCache(): Promise<Cache> {
    if (!this.cachePromise) {
      this.cachePromise = caches.open(this.cacheName);
    }
    return this.cachePromise;
  }

  async read(key: string): Promise<ArrayBuffer | null> {
    const cache = await this.getCache();
    const response = await cache.match(keyToUrl(key));
    if (!response) return null;
    return response.arrayBuffer();
  }

  async write(key: string, data: ArrayBuffer, options?: StorageWriteOptions): Promise<void> {
    const cache = await this.getCache();
    const url = keyToUrl(key);
    const ct = options?.contentType ?? "application/octet-stream";
    const response = new Response(data, {
      headers: {
        "Content-Length": String(data.byteLength),
        "Content-Type": ct,
        "X-MediaCache-Key": key,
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
        await this.onQuotaExceeded();
        const retryResponse = new Response(data, {
          headers: {
            "Content-Length": String(data.byteLength),
            "Content-Type": ct,
            "X-MediaCache-Key": key,
          },
        });
        await cache.put(url, retryResponse);
      } else {
        throw err;
      }
    }
  }

  async delete(key: string): Promise<void> {
    const cache = await this.getCache();
    await cache.delete(keyToUrl(key));
  }

  async exists(key: string): Promise<boolean> {
    const cache = await this.getCache();
    const response = await cache.match(keyToUrl(key));
    return response !== undefined;
  }

  async getSize(key: string): Promise<number | null> {
    const cache = await this.getCache();
    const response = await cache.match(keyToUrl(key));
    if (!response) return null;
    const lengthHeader = response.headers.get("Content-Length");
    if (lengthHeader) return parseInt(lengthHeader, 10);
    const data = await response.arrayBuffer();
    return data.byteLength;
  }

  async listKeys(): Promise<string[]> {
    const cache = await this.getCache();
    const requests = await cache.keys();
    return requests.map((req) => {
      const url = new URL(req.url);
      return decodeURIComponent(url.pathname.slice(1));
    });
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
}
