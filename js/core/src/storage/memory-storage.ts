import type { StorageAdapter } from "../types.js";
import type { IndexAdapter } from "../index-storage.js";
import { GranularMemoryIndexAdapter } from "../index-storage.js";

/**
 * In-memory storage adapter. Volatile - data is lost when the process exits.
 * Useful for tests, short-lived caches, and as a reference implementation.
 *
 * This is also the default off the web (Node, React Native's JS core, any
 * runtime without the Cache API). That default is deliberate rather than a
 * fallback: the persistent alternatives all need a decision only the caller can
 * make - which directory, on which volume, with what lifetime - and guessing
 * one would either lose data at reboot or write into someone's project tree.
 * The cache warns once when it lands here without an explicit adapter.
 */
export class MemoryStorageAdapter implements StorageAdapter {
  private store = new Map<string, ArrayBuffer>();
  private index?: GranularMemoryIndexAdapter;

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

  /**
   * Companion granular index. Memory has no persistence to gain from an index,
   * so the win here is purely the tier: the blob-tier fallback would rebuild
   * one JSON string of the whole index every time a single entry was touched.
   *
   * Memoised, because for every other backend `createIndexAdapter()` returns a
   * fresh handle onto the *same* durable bucket. Here the object is the bucket,
   * so handing out a new one each call would mean a second cache over this
   * adapter - the way a restart is modelled - came up with an empty index.
   */
  createIndexAdapter(): IndexAdapter {
    if (!this.index) this.index = new GranularMemoryIndexAdapter();
    return this.index;
  }
}
