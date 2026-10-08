import type { CacheEntry, ChunkMeta } from "../../types.js";
import type { IndexAdapter, IndexCapabilities } from "../../index-storage.js";
import { DEFAULT_CACHE_NAME } from "../../namespaced-storage.js";

const DEFAULT_INDEX_CACHE_NAME = `${DEFAULT_CACHE_NAME}-index`;

/**
 * Synthetic origin for index records. `.invalid` is an RFC 2606 reserved TLD,
 * so these URLs can never collide with (or be fetched as) real resources -
 * the bucket is only ever read through this adapter, never by a SW handler.
 */
const INDEX_ORIGIN = "https://mediacache-index.invalid";
const BLOB_PREFIX = `${INDEX_ORIGIN}/blob/`;
const ENTRY_PREFIX = `${INDEX_ORIGIN}/entry/`;
const CHUNK_PREFIX = `${INDEX_ORIGIN}/chunk/`;

export interface CacheApiIndexConfig {
  /** Cache storage bucket for the index (kept separate from the data bucket). */
  cacheName?: string;
}

/**
 * Granular Cache API index adapter (design §9.4 tier 1/2; storage-vs-index §8
 * Phase 2). The Cache API is a perfectly good per-key KV store, so there is no
 * reason to degrade a Cache-API-backed index to the blob tier (one giant
 * `__meta_index__` JSON rewritten on every flush) - this adapter stores **one
 * `Response` per record** and a single mutation touches exactly one of them.
 *
 * Keyspace (three disjoint synthetic-URL prefixes in one bucket):
 *  - `blob/<enc(cacheKey)>`                 - tier-0 string KV (sidecars, legacy blob key)
 *  - `entry/<enc(cacheKey)>`                - tier-1, one JSON `CacheEntry` per key
 *  - `chunk/<enc(parent)>/<enc(id)>`   - tier-2, one JSON `ChunkMeta` per chunk
 *
 * Keys are `encodeURIComponent`-encoded into a single path segment, which is
 * lossless - no exact-key header is needed to round-trip `iterate()` /
 * `getChunks()`.
 */
export class CacheApiIndexAdapter implements IndexAdapter {
  readonly capabilities: IndexCapabilities = {
    granularEntries: true,
    granularChunks: true,
    query: false,
    append: false,
    atomic: false,
  };

  private cacheName: string;
  private cachePromise: Promise<Cache> | null = null;

  constructor(config: CacheApiIndexConfig = {}) {
    this.cacheName = config.cacheName ?? DEFAULT_INDEX_CACHE_NAME;
  }

  private getCache(): Promise<Cache> {
    if (!this.cachePromise) {
      this.cachePromise = caches.open(this.cacheName);
    }
    return this.cachePromise;
  }

  private async putJson(url: string, body: string): Promise<void> {
    const cache = await this.getCache();
    await cache.put(
      url,
      new Response(body, { headers: { "Content-Type": "application/json" } }),
    );
  }

  private async readText(url: string): Promise<string | null> {
    const cache = await this.getCache();
    const response = await cache.match(url);
    if (!response) return null;
    return response.text();
  }

  // ── Tier 0 - blob KV (sidecars, legacy index key) ──
  async getBlob(cacheKey: string): Promise<string | null> {
    return this.readText(BLOB_PREFIX + encodeURIComponent(cacheKey));
  }

  async setBlob(cacheKey: string, value: string): Promise<void> {
    await this.putJson(BLOB_PREFIX + encodeURIComponent(cacheKey), value);
  }

  async deleteBlob(cacheKey: string): Promise<void> {
    const cache = await this.getCache();
    await cache.delete(BLOB_PREFIX + encodeURIComponent(cacheKey));
  }

  // ── Tier 1 - per-entry records ──
  async getEntry(cacheKey: string): Promise<CacheEntry | null> {
    const text = await this.readText(ENTRY_PREFIX + encodeURIComponent(cacheKey));
    return text ? (JSON.parse(text) as CacheEntry) : null;
  }

  async putEntry(entry: CacheEntry): Promise<void> {
    await this.putJson(
      ENTRY_PREFIX + encodeURIComponent(entry.cacheKey),
      JSON.stringify(entry),
    );
  }

  async deleteEntry(cacheKey: string): Promise<void> {
    const cache = await this.getCache();
    await cache.delete(ENTRY_PREFIX + encodeURIComponent(cacheKey));
  }

  async *iterate(): AsyncIterable<CacheEntry> {
    const cache = await this.getCache();
    // Snapshot the request list first - the async awaits between yields must
    // not observe a mutating key set.
    const requests = await cache.keys();
    for (const request of requests) {
      if (!request.url.startsWith(ENTRY_PREFIX)) continue;
      const response = await cache.match(request);
      if (!response) continue;
      yield (await response.json()) as CacheEntry;
    }
  }

  // ── Tier 2 - per-chunk records ──
  private chunkUrl(parentCacheKey: string, chunkId: string): string {
    return `${CHUNK_PREFIX}${encodeURIComponent(parentCacheKey)}/${encodeURIComponent(chunkId)}`;
  }

  async putChunk(parentCacheKey: string, chunkId: string, meta: ChunkMeta): Promise<void> {
    await this.putJson(this.chunkUrl(parentCacheKey, chunkId), JSON.stringify(meta));
  }

  async deleteChunk(parentCacheKey: string, chunkId: string): Promise<void> {
    const cache = await this.getCache();
    await cache.delete(this.chunkUrl(parentCacheKey, chunkId));
  }

  async getChunks(parentCacheKey: string): Promise<Record<string, ChunkMeta>> {
    const cache = await this.getCache();
    const parentPrefix = `${CHUNK_PREFIX}${encodeURIComponent(parentCacheKey)}/`;
    const requests = await cache.keys();
    const out: Record<string, ChunkMeta> = {};
    for (const request of requests) {
      if (!request.url.startsWith(parentPrefix)) continue;
      const response = await cache.match(request);
      if (!response) continue;
      const chunkId = decodeURIComponent(request.url.slice(parentPrefix.length));
      out[chunkId] = (await response.json()) as ChunkMeta;
    }
    return out;
  }
}
