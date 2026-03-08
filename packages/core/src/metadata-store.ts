import type { CacheEntryMetadata, CacheStrategy, StorageAdapter } from "./types.js";

const METADATA_PREFIX = "__meta__:";
const METADATA_INDEX_KEY = "__meta_index__";

/**
 * Manages cache entry metadata, persisted via the storage adapter.
 * Metadata is stored as JSON alongside the cached binary data.
 */
export class MetadataStore {
  private cache = new Map<string, CacheEntryMetadata>();
  private dirty = false;

  constructor(private storage: StorageAdapter) {}

  async load(): Promise<void> {
    const indexData = await this.storage.read(METADATA_INDEX_KEY);
    if (!indexData) return;

    try {
      const json = new TextDecoder().decode(indexData);
      const entries: CacheEntryMetadata[] = JSON.parse(json);
      for (const entry of entries) {
        this.cache.set(entry.key, entry);
      }
    } catch {
      // Corrupt metadata — start fresh
      this.cache.clear();
    }
  }

  async persist(): Promise<void> {
    if (!this.dirty) return;
    const entries = Array.from(this.cache.values());
    const json = JSON.stringify(entries);
    const data = new TextEncoder().encode(json).buffer as ArrayBuffer;
    await this.storage.write(METADATA_INDEX_KEY, data);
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

  updateLastAccess(key: string): void {
    const entry = this.cache.get(key);
    if (entry) {
      entry.lastAccessedAt = Date.now();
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
    return this.getAll()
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
    };
  }
}
