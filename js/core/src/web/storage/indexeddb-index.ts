import type { CacheEntry, ChunkMeta } from "../../types.js";
import type { IndexAdapter, IndexCapabilities } from "../../index-storage.js";
import { DEFAULT_CACHE_NAME } from "../../namespaced-storage.js";

const DEFAULT_DB_NAME = `${DEFAULT_CACHE_NAME}-index`;
const BLOBS_STORE = "blobs";
const ENTRIES_STORE = "entries";
const CHUNKS_STORE = "chunks";
const DB_VERSION = 1;

export interface IndexedDBIndexConfig {
  /** IDB database name for the index (kept separate from the data DB). */
  dbName?: string;
}

/**
 * Granular IndexedDB index adapter (design §9.4 tier 1/2, §9.6).
 *
 * Unlike the blob-tier {@link StorageBackedIndexAdapter} (one giant JSON value
 * rewritten on every mutation), this stores **one record per cache entry** so a
 * single segment/access touches exactly one row - no whole-index rewrite. The
 * core (`MetadataStore`) detects `capabilities.granularEntries` and switches to
 * per-entry write-back + `iterate()`-based load automatically.
 *
 * Stores:
 *  - `blobs`   - tier-0 string KV (sidecars, the legacy index blob key).
 *  - `entries` - tier-1, one `CacheEntry` per key, indexed on `lastAccessedAt`
 *                (for future query/eviction pushdown, design §9.4 tier 3).
 *  - `chunks`  - tier-2, keyed `[parentKey, chunkId]`, indexed on `parentKey`.
 */
export class IndexedDBIndexAdapter implements IndexAdapter {
  readonly capabilities: IndexCapabilities = {
    granularEntries: true,
    granularChunks: true,
    query: false,
    append: false,
    atomic: false,
  };

  private dbName: string;
  private dbPromise: Promise<IDBDatabase> | null = null;

  constructor(config: IndexedDBIndexConfig = {}) {
    this.dbName = config.dbName ?? DEFAULT_DB_NAME;
  }

  private getDb(): Promise<IDBDatabase> {
    if (!this.dbPromise) {
      this.dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open(this.dbName, DB_VERSION);
        request.onupgradeneeded = () => {
          const db = request.result;
          if (!db.objectStoreNames.contains(BLOBS_STORE)) {
            db.createObjectStore(BLOBS_STORE);
          }
          if (!db.objectStoreNames.contains(ENTRIES_STORE)) {
            const entries = db.createObjectStore(ENTRIES_STORE, { keyPath: "key" });
            entries.createIndex("lastAccessedAt", "lastAccessedAt", { unique: false });
          }
          if (!db.objectStoreNames.contains(CHUNKS_STORE)) {
            const chunks = db.createObjectStore(CHUNKS_STORE, {
              keyPath: ["parentKey", "chunkId"],
            });
            chunks.createIndex("parentKey", "parentKey", { unique: false });
          }
        };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
    }
    return this.dbPromise;
  }

  private async store(name: string, mode: IDBTransactionMode): Promise<IDBObjectStore> {
    const db = await this.getDb();
    return db.transaction(name, mode).objectStore(name);
  }

  private wrap<T>(request: IDBRequest<T>): Promise<T> {
    return new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }

  // ── Tier 0 - blob KV (sidecars, legacy index key) ──
  async getBlob(key: string): Promise<string | null> {
    const store = await this.store(BLOBS_STORE, "readonly");
    const value = await this.wrap(store.get(key));
    return typeof value === "string" ? value : null;
  }

  async setBlob(key: string, value: string): Promise<void> {
    const store = await this.store(BLOBS_STORE, "readwrite");
    await this.wrap(store.put(value, key));
  }

  async deleteBlob(key: string): Promise<void> {
    const store = await this.store(BLOBS_STORE, "readwrite");
    await this.wrap(store.delete(key));
  }

  // ── Tier 1 - per-entry records ──
  async getEntry(key: string): Promise<CacheEntry | null> {
    const store = await this.store(ENTRIES_STORE, "readonly");
    const value = await this.wrap(store.get(key));
    return (value as CacheEntry | undefined) ?? null;
  }

  async putEntry(entry: CacheEntry): Promise<void> {
    const store = await this.store(ENTRIES_STORE, "readwrite");
    // keyPath is `key`; clone to a plain object so structured-clone succeeds.
    await this.wrap(store.put({ ...entry }));
  }

  async deleteEntry(key: string): Promise<void> {
    const store = await this.store(ENTRIES_STORE, "readwrite");
    await this.wrap(store.delete(key));
  }

  async *iterate(): AsyncIterable<CacheEntry> {
    const store = await this.store(ENTRIES_STORE, "readonly");
    // getAll() reads the whole store in one transaction - safe across the awaits
    // an async generator introduces (a live cursor's tx would auto-close).
    const all = await this.wrap(store.getAll());
    for (const entry of all as CacheEntry[]) yield entry;
  }

  // ── Tier 2 - per-chunk records ──
  async putChunk(parentKey: string, chunkId: string, meta: ChunkMeta): Promise<void> {
    const store = await this.store(CHUNKS_STORE, "readwrite");
    await this.wrap(store.put({ parentKey, chunkId, ...meta }));
  }

  async deleteChunk(parentKey: string, chunkId: string): Promise<void> {
    const store = await this.store(CHUNKS_STORE, "readwrite");
    await this.wrap(store.delete([parentKey, chunkId]));
  }

  async getChunks(parentKey: string): Promise<Record<string, ChunkMeta>> {
    const store = await this.store(CHUNKS_STORE, "readonly");
    const index = store.index("parentKey");
    const rows = await this.wrap(index.getAll(IDBKeyRange.only(parentKey)));
    const out: Record<string, ChunkMeta> = {};
    for (const row of rows as Array<ChunkMeta & { parentKey: string; chunkId: string }>) {
      const { parentKey: _p, chunkId, ...meta } = row;
      out[chunkId] = meta;
    }
    return out;
  }

  close(): void {
    if (this.dbPromise) {
      this.dbPromise.then((db) => db.close()).catch(() => {});
      this.dbPromise = null;
    }
  }
}
