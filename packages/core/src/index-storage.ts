/**
 * Index storage adapter — a simple key/value store for cache metadata.
 *
 * Separate from the binary StorageAdapter so users can choose a faster
 * backend for metadata (MMKV, AsyncStorage, localStorage, etc.)
 * while keeping large files on disk/IndexedDB.
 */
export interface IndexStorageAdapter {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
}

/**
 * In-memory index storage — default, non-persistent.
 * Suitable for testing or ephemeral caches.
 */
export class MemoryIndexStorage implements IndexStorageAdapter {
  private store = new Map<string, string>();

  async get(key: string): Promise<string | null> {
    return this.store.get(key) ?? null;
  }

  async set(key: string, value: string): Promise<void> {
    this.store.set(key, value);
  }

  async delete(key: string): Promise<void> {
    this.store.delete(key);
  }
}

/**
 * Wraps a binary StorageAdapter to serve as an IndexStorageAdapter.
 * This is the default behaviour — the index is stored alongside the binary data.
 */
export class StorageBackedIndexStorage implements IndexStorageAdapter {
  constructor(
    private storage: {
      read(key: string): Promise<ArrayBuffer | null>;
      write(key: string, data: ArrayBuffer): Promise<void>;
      delete(key: string): Promise<void>;
    }
  ) {}

  async get(key: string): Promise<string | null> {
    const data = await this.storage.read(key);
    if (!data) return null;
    return new TextDecoder().decode(data);
  }

  async set(key: string, value: string): Promise<void> {
    const data = new TextEncoder().encode(value).buffer as ArrayBuffer;
    await this.storage.write(key, data);
  }

  async delete(key: string): Promise<void> {
    await this.storage.delete(key);
  }
}
