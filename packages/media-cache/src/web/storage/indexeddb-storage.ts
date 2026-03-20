import type { StorageAdapter } from "../../types.js";

const DEFAULT_DB_NAME = "media-cache";
const DEFAULT_STORE_NAME = "files";
const DB_VERSION = 1;

export interface IndexedDBStorageConfig {
  dbName?: string;
  storeName?: string;
}

/**
 * IndexedDB-backed storage adapter for browser environments.
 * Stores binary data in an IDB object store with string keys.
 */
export class IndexedDBStorageAdapter implements StorageAdapter {
  private dbName: string;
  private storeName: string;
  private dbPromise: Promise<IDBDatabase> | null = null;

  constructor(config: IndexedDBStorageConfig = {}) {
    this.dbName = config.dbName ?? DEFAULT_DB_NAME;
    this.storeName = config.storeName ?? DEFAULT_STORE_NAME;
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

  async read(key: string): Promise<ArrayBuffer | null> {
    const store = await this.tx("readonly");
    const data = await this.wrap(store.get(key));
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

  async write(key: string, data: ArrayBuffer): Promise<void> {
    const store = await this.tx("readwrite");
    await this.wrap(store.put(data, key));
  }

  async delete(key: string): Promise<void> {
    const store = await this.tx("readwrite");
    await this.wrap(store.delete(key));
  }

  async exists(key: string): Promise<boolean> {
    const store = await this.tx("readonly");
    const count = await this.wrap(store.count(key));
    return count > 0;
  }

  async getSize(key: string): Promise<number | null> {
    const data = await this.read(key);
    return data ? data.byteLength : null;
  }

  async listKeys(prefix?: string): Promise<string[]> {
    const store = await this.tx("readonly");
    const allKeys = await this.wrap(store.getAllKeys());
    const stringKeys = allKeys
      .filter((k): k is string => typeof k === "string");

    if (prefix) {
      return stringKeys.filter((k) => k.startsWith(prefix));
    }
    return stringKeys;
  }

  async getTotalSize(): Promise<number> {
    const keys = await this.listKeys();
    let total = 0;
    for (const key of keys) {
      const size = await this.getSize(key);
      if (size != null) total += size;
    }
    return total;
  }

  async clear(): Promise<void> {
    const store = await this.tx("readwrite");
    await this.wrap(store.clear());
  }

  close(): void {
    if (this.dbPromise) {
      this.dbPromise.then((db) => db.close()).catch(() => {});
      this.dbPromise = null;
    }
  }
}
