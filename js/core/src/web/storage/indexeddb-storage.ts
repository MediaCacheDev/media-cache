import type { StorageAdapter, StorageLayout } from "../../types.js";
import type { IndexAdapter } from "../../index-storage.js";
import { mirrorPath, hashedPath, flatPath } from "../../cache-key.js";
import { IndexedDBIndexAdapter } from "./indexeddb-index.js";
import { DEFAULT_CACHE_NAME } from "../../namespaced-storage.js";

const DEFAULT_DB_NAME = DEFAULT_CACHE_NAME;
const DEFAULT_STORE_NAME = "files";
const DB_VERSION = 1;

export interface IndexedDBStorageConfig {
  dbName?: string;
  storeName?: string;
  /**
   * On-disk layout for IDB keys. Defaults to `"mirror"` so the IDB primary
   * key mirrors the cacheKey's URL path (`example.com/team/img.png`) and
   * `IDBKeyRange.bound(prefix, prefix + "\uffff")` queries can list every
   * entry under a given URL prefix. `"flat"` collapses to the basename;
   * `"hashed"` opaquefies via `<fnv1a64-hex(cacheKey)>/<basename>`.
   *
   * IDB itself is a flat KV at the storage layer - these layout values
   * change the *shape* of the key string, not the storage hierarchy.
   */
  layout?: StorageLayout;
}

/**
 * IndexedDB-backed storage adapter for browser environments.
 * Stores binary data in an IDB object store with string keys.
 */
/**
 * Suffix for the per-entry key-stamp record: `<physicalKey>\u0000key` → the
 * exact logical key string. Every layout is lossy (scheme stripped, `:` → `_`,
 * …), so physical keys can't be mapped back to the logical keys exact-match
 * consumers need (e.g. the namespaced wrapper's `${ns}::` prefix filter and
 * the SW handler's namespace discovery). `\u0000` never appears in a physical
 * key (sanitised out), so stamps can't collide with data records.
 */
const KEY_STAMP_SUFFIX = "\u0000key";

export class IndexedDBStorageAdapter implements StorageAdapter {
  private dbName: string;
  private storeName: string;
  private layout: StorageLayout;
  private dbPromise: Promise<IDBDatabase> | null = null;
  /** Logical keys whose exact string was already stamped this session. */
  private keyStamped = new Set<string>();

  constructor(config: IndexedDBStorageConfig = {}) {
    this.dbName = config.dbName ?? DEFAULT_DB_NAME;
    this.storeName = config.storeName ?? DEFAULT_STORE_NAME;
    this.layout = config.layout ?? "mirror";
  }

  private storageKey(cacheKey: string): string {
    const stripped = cacheKey.replace(/^https?:\/\//i, "").replace(/^\/+/, "");
    const segments = stripped.split("/").filter(Boolean);
    const basename = segments.length > 0 ? segments[segments.length - 1] : "data.bin";
    switch (this.layout) {
      case "flat":   return flatPath(cacheKey, basename);
      case "hashed": return hashedPath(cacheKey, basename);
      case "mirror":
      default:       return mirrorPath(cacheKey, basename);
    }
  }

  private getDb(): Promise<IDBDatabase> {
    if (!this.dbPromise) {
      this.dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open(this.dbName, DB_VERSION);

        request.onupgradeneeded = () => {
          const db = request.result;
          if (!db.objectStoreNames.contains(this.storeName)) {
            db.createObjectStore(this.storeName);
          }
        };

        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
    }
    return this.dbPromise;
  }

  private async tx(
    mode: IDBTransactionMode
  ): Promise<IDBObjectStore> {
    const db = await this.getDb();
    const transaction = db.transaction(this.storeName, mode);
    return transaction.objectStore(this.storeName);
  }

  private wrap<T>(request: IDBRequest<T>): Promise<T> {
    return new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }

  async read(cacheKey: string): Promise<ArrayBuffer | null> {
    const store = await this.tx("readonly");
    const data = await this.wrap(store.get(this.storageKey(cacheKey)));
    if (data == null) return null;
    if (data instanceof ArrayBuffer) return data;
    if (ArrayBuffer.isView(data)) {
      return data.buffer.slice(
        data.byteOffset,
        data.byteOffset + data.byteLength
      ) as ArrayBuffer;
    }
    if (data instanceof Blob) {
      return data.arrayBuffer();
    }
    if (typeof data === "object" && "byteLength" in data) {
      return data as ArrayBuffer;
    }
    return null;
  }

  async write(cacheKey: string, data: ArrayBuffer): Promise<void> {
    const physKey = this.storageKey(cacheKey);
    const store = await this.tx("readwrite");
    await this.wrap(store.put(data, physKey));
    if (!this.keyStamped.has(cacheKey)) {
      const stampStore = await this.tx("readwrite");
      await this.wrap(
        stampStore.put(
          new TextEncoder().encode(cacheKey).buffer,
          physKey + KEY_STAMP_SUFFIX,
        ),
      );
      this.keyStamped.add(cacheKey);
    }
  }

  async delete(cacheKey: string): Promise<void> {
    const physKey = this.storageKey(cacheKey);
    const store = await this.tx("readwrite");
    await this.wrap(store.delete(physKey));
    const stampStore = await this.tx("readwrite");
    await this.wrap(stampStore.delete(physKey + KEY_STAMP_SUFFIX));
    this.keyStamped.delete(cacheKey);
  }

  async exists(cacheKey: string): Promise<boolean> {
    const store = await this.tx("readonly");
    const count = await this.wrap(store.count(this.storageKey(cacheKey)));
    return count > 0;
  }

  async getSize(cacheKey: string): Promise<number | null> {
    const data = await this.read(cacheKey);
    return data ? data.byteLength : null;
  }

  async listCacheKeys(prefix?: string): Promise<string[]> {
    // Return LOGICAL keys: prefer the exact key stamped next to each data
    // record; fall back to the physical key for legacy (unstamped) records.
    const store = await this.tx("readonly");
    const allKeys = (await this.wrap(store.getAllKeys())).filter(
      (k): k is string => typeof k === "string",
    );
    const stamps = new Set(allKeys.filter((k) => k.endsWith(KEY_STAMP_SUFFIX)));

    const cacheKeys: string[] = [];
    for (const physKey of allKeys) {
      if (physKey.endsWith(KEY_STAMP_SUFFIX)) continue;
      const stampKey = physKey + KEY_STAMP_SUFFIX;
      if (stamps.has(stampKey)) {
        const stampStore = await this.tx("readonly");
        const raw = await this.wrap(stampStore.get(stampKey));
        if (raw instanceof ArrayBuffer) {
          cacheKeys.push(new TextDecoder().decode(raw));
          continue;
        }
      }
      cacheKeys.push(physKey);
    }

    if (prefix) return cacheKeys.filter((k) => k.startsWith(prefix));
    return cacheKeys;
  }

  async getTotalSize(): Promise<number> {
    const cacheKeys = await this.listCacheKeys();
    let total = 0;
    for (const cacheKey of cacheKeys) {
      const size = await this.getSize(cacheKey);
      if (size != null) total += size;
    }
    return total;
  }

  async clear(): Promise<void> {
    const store = await this.tx("readwrite");
    await this.wrap(store.clear());
    this.keyStamped.clear();
  }

  close(): void {
    if (this.dbPromise) {
      this.dbPromise.then((db) => db.close()).catch(() => {});
      this.dbPromise = null;
    }
  }

  /** Companion granular index in a separate `<dbName>-index` IDB database. */
  createIndexAdapter(): IndexAdapter {
    return new IndexedDBIndexAdapter({ dbName: `${this.dbName}-index` });
  }
}
