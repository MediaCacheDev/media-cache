import type { StorageAdapter } from "../types.js";

/**
 * In-memory storage adapter. Volatile — data is lost when the process exits.
 * Useful for tests, short-lived caches, and as a reference implementation.
 */
export class MemoryStorageAdapter implements StorageAdapter {
  private store = new Map<string, ArrayBuffer>();

  async read(key: string): Promise<ArrayBuffer | null> {
    return this.store.get(key) ?? null;
  }

  async write(key: string, data: ArrayBuffer): Promise<void> {
    this.store.set(key, data);
  }

  async delete(key: string): Promise<void> {
    this.store.delete(key);
  }

  async exists(key: string): Promise<boolean> {
    return this.store.has(key);
  }

  async getSize(key: string): Promise<number | null> {
    const data = this.store.get(key);
    return data ? data.byteLength : null;
  }

  async listKeys(prefix?: string): Promise<string[]> {
    const keys = Array.from(this.store.keys());
    if (!prefix) return keys;
    return keys.filter((k) => k.startsWith(prefix));
  }

  async getTotalSize(): Promise<number> {
    let total = 0;
    for (const data of this.store.values()) {
      total += data.byteLength;
    }
    return total;
  }

  clear(): void {
    this.store.clear();
  }
}
