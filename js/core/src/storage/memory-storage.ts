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

  async writeAt(key: string, offset: number, data: ArrayBuffer): Promise<void> {
    const incoming = new Uint8Array(data);
    const existing = this.store.get(key);
    const existingLen = existing ? existing.byteLength : 0;
    const out = new Uint8Array(Math.max(existingLen, offset + incoming.byteLength));
    if (existing) out.set(new Uint8Array(existing), 0);
    out.set(incoming, offset);
    this.store.set(key, out.buffer);
  }

  async readAt(
    key: string,
    offset: number,
    length: number
  ): Promise<ArrayBuffer | null> {
    const existing = this.store.get(key);
    if (!existing) return null;
    const view = new Uint8Array(existing);
    if (offset >= view.byteLength) return new ArrayBuffer(0);
    const end = Math.min(offset + length, view.byteLength);
    return view.slice(offset, end).buffer;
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
