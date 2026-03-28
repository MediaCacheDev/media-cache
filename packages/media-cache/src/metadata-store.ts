import type { CacheEntryMetadata, CacheStrategy, StorageAdapter } from "./types.js";
import type { IndexStorageAdapter } from "./index-storage.js";
import type { EvictionPolicy } from "./eviction-policy.js";
import { StorageBackedIndexStorage } from "./index-storage.js";
import { createNamespacedLogger } from "./log.js";

const log = createNamespacedLogger("metadata");

const METADATA_PREFIX = "__meta__:";
const METADATA_INDEX_KEY = "__meta_index__";

/**
 * Manages cache entry metadata, persisted via an IndexStorageAdapter.
 * By default falls back to the main StorageAdapter (wrapped).
 */
export class MetadataStore {
  private cache = new Map<string, CacheEntryMetadata>();
  private dirty = false;
  private indexStorage: IndexStorageAdapter;
  private evictionPolicy: EvictionPolicy | null = null;

  constructor(storage: StorageAdapter, indexStorage?: IndexStorageAdapter) {
    this.indexStorage = indexStorage ?? new StorageBackedIndexStorage(storage);
  }

  setEvictionPolicy(policy: EvictionPolicy): void {
    this.evictionPolicy = policy;
  }

  async load(): Promise<void> {
    const json = await this.indexStorage.get(METADATA_INDEX_KEY);
    if (!json) return;

    try {
      const entries: CacheEntryMetadata[] = JSON.parse(json);
      for (const entry of entries) {
        // Backward compat: entries persisted before eviction policies lack these fields
        if (entry.score === undefined) entry.score = 0;
        if (entry.accessCount === undefined) entry.accessCount = 0;
        if (entry.pinned === undefined) entry.pinned = false;
        this.cache.set(entry.key, entry);
      }
    } catch (err) {
      log.warn("Corrupt metadata index — starting fresh:", String(err));
      this.cache.clear();
    }
  }

  async persist(): Promise<void> {
    if (!this.dirty) return;
    const entries = Array.from(this.cache.values());
    const json = JSON.stringify(entries);
    await this.indexStorage.set(METADATA_INDEX_KEY, json);
    this.dirty = false;
  }

  get(key: string): CacheEntryMetadata | null {
    return this.cache.get(key) ?? null;
  }

  set(key: string, metadata: CacheEntryMetadata): void {
    this.cache.set(key, metadata);
    this.dirty = true;
  }

  delete(key: string): void {
    this.cache.delete(key);
    this.dirty = true;
  }

  has(key: string): boolean {
    return this.cache.has(key);
  }

  getAll(): CacheEntryMetadata[] {
    return Array.from(this.cache.values());
  }

  upsertStreamingEntry(key: string, url: string, totalSize: number | null): void {
    const existing = this.cache.get(key);
    if (existing) {
      if (totalSize != null && totalSize > 0) {
        existing.totalBytes = totalSize;
      }
      existing.lastAccessedAt = Date.now();
      this.dirty = true;
    } else {
      const entry = this.createEntry(key, url, key, {
        totalBytes: totalSize,
        size: 0,
      });
      this.cache.set(key, entry);
      this.dirty = true;
    }
  }

  updateLastAccess(key: string): void {
    const entry = this.cache.get(key);
    if (entry) {
      const now = Date.now();
      if (this.evictionPolicy) {
        this.evictionPolicy.onAccess(entry, now);
      } else {
        entry.lastAccessedAt = now;
        entry.accessCount++;
      }
      this.dirty = true;
    }
  }

  markStale(key: string): void {
    const entry = this.cache.get(key);
    if (entry) {
      entry.stale = true;
      this.dirty = true;
    }
  }

  getByTag(tag: string): CacheEntryMetadata[] {
    return this.getAll().filter((e) => e.tags.includes(tag));
  }

  getByPattern(pattern: string | RegExp): CacheEntryMetadata[] {
    const regex =
      pattern instanceof RegExp
        ? pattern
        : new RegExp("^" + pattern.replace(/\*/g, ".*") + "$");
    return this.getAll().filter((e) => regex.test(e.key) || regex.test(e.url));
  }

  getExpired(now: number = Date.now()): CacheEntryMetadata[] {
    return this.getAll().filter(
      (e) => e.expiresAt !== null && e.expiresAt <= now
    );
  }

  getLruEntries(count: number): CacheEntryMetadata[] {
    return this.getEvictionCandidates(count);
  }

  getEvictionCandidates(count: number): CacheEntryMetadata[] {
    const all = this.getAll().filter((e) => !e.pinned);
    if (this.evictionPolicy) {
      return this.evictionPolicy.getEvictionCandidates(all).slice(0, count);
    }
    return all
      .sort((a, b) => a.lastAccessedAt - b.lastAccessedAt)
      .slice(0, count);
  }

  get size(): number {
    return this.cache.size;
  }

  clear(): void {
    this.cache.clear();
    this.dirty = true;
  }

  createEntry(
    key: string,
    url: string,
    filename: string,
    options: {
      strategy?: CacheStrategy;
      ttl?: number | null;
      tags?: string[];
      version?: string | null;
      integrity?: string | null;
      contentType?: string | null;
      size?: number;
      totalBytes?: number | null;
      headers?: Record<string, string>;
      signedUrlExpiresAt?: number | null;
    } = {}
  ): CacheEntryMetadata {
    const now = Date.now();
    return {
      key,
      url,
      filename,
      size: options.size ?? 0,
      contentType: options.contentType ?? null,
      etag: null,
      lastModified: null,
      createdAt: now,
      lastAccessedAt: now,
      expiresAt:
        options.ttl !== undefined && options.ttl !== null
          ? now + options.ttl * 1000
          : null,
      ttl: options.ttl ?? null,
      strategy: options.strategy ?? "cache-first",
      tags: options.tags ?? [],
      version: options.version ?? null,
      integrity: options.integrity ?? null,
      storedHash: null,
      headers: options.headers ?? {},
      bytesReceived: options.size ?? 0,
      totalBytes: options.totalBytes ?? null,
      complete: true,
      stale: false,
      signedUrlExpiresAt: options.signedUrlExpiresAt ?? null,
      score: 1.0,
      accessCount: 1,
      pinned: false,
    };
  }
}
