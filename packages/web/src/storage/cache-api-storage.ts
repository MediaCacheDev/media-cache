import type { StorageAdapter } from "media-cache-core";

export interface CacheApiStorageConfig {
  /** Name of the Cache storage bucket. Default: "media-cache" */
  cacheName?: string;
}

/**
 * Browser Cache API storage adapter.
 * Uses `caches.open()` / `cache.match()` / `cache.put()` / `cache.delete()`.
 * Well-suited for HTTP response caching and available in browsers + service workers.
 */
export class CacheApiStorageAdapter implements StorageAdapter {
  private cacheName: string;
  private cachePromise: Promise<Cache> | null = null;

  constructor(config: CacheApiStorageConfig = {}) {
    this.cacheName = config.cacheName ?? "media-cache";
  }

  private getCache(): Promise<Cache> {
    if (!this.cachePromise) {
      this.cachePromise = caches.open(this.cacheName);
    }
    return this.cachePromise;
  }

  private keyToUrl(key: string): string {
    return `https://media-cache.internal/${encodeURIComponent(key)}`;
  }

  async read(key: string): Promise<ArrayBuffer | null> {
    const cache = await this.getCache();
    const response = await cache.match(this.keyToUrl(key));
    if (!response) return null;
    return response.arrayBuffer();
  }

  async write(key: string, data: ArrayBuffer): Promise<void> {
    const cache = await this.getCache();
    const url = this.keyToUrl(key);
    const response = new Response(data, {
      headers: {
        "Content-Length": String(data.byteLength),
        "Content-Type": "application/octet-stream",
        "X-MediaCache-Key": key,
      },
    });
    await cache.put(url, response);
  }

  async delete(key: string): Promise<void> {
    const cache = await this.getCache();
    await cache.delete(this.keyToUrl(key));
  }

  async exists(key: string): Promise<boolean> {
    const cache = await this.getCache();
    const response = await cache.match(this.keyToUrl(key));
    return response !== undefined;
  }

  async getSize(key: string): Promise<number | null> {
    const cache = await this.getCache();
    const response = await cache.match(this.keyToUrl(key));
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
      return decodeURIComponent(url.pathname.slice(1)); // strip leading /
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
