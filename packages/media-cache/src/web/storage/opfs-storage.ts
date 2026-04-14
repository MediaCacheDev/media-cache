import type { StorageAdapter, StorageWriteOptions } from "../../types.js";
import { keyToFilename, filenameToKey } from "../../sw/opfs-filename.js";

const DEFAULT_DIR_NAME = "media-cache";

export interface OPFSStorageConfig {
  /** Name of the OPFS subdirectory to store files in. Default: "media-cache" */
  directoryName?: string;
}

/**
 * Origin Private File System (OPFS) storage adapter.
 *
 * Significantly faster than IndexedDB for large binary blobs because OPFS
 * bypasses the IDB transaction/structured-clone overhead — reads and writes
 * go almost directly to disk.
 *
 * Browser support: Chrome 102+, Firefox 111+, Safari 15.2+.
 *
 * Uses the async main-thread API (`createWritable` / `getFile`). For even
 * higher throughput, a future version could use `createSyncAccessHandle()`
 * inside a Web Worker for synchronous byte-level I/O.
 */
export class OPFSStorageAdapter implements StorageAdapter {
  private directoryName: string;
  private dirPromise: Promise<FileSystemDirectoryHandle> | null = null;

  constructor(config: OPFSStorageConfig = {}) {
    this.directoryName = config.directoryName ?? DEFAULT_DIR_NAME;
  }

  private getDir(): Promise<FileSystemDirectoryHandle> {
    if (!this.dirPromise) {
      this.dirPromise = navigator.storage
        .getDirectory()
        .then((root) => root.getDirectoryHandle(this.directoryName, { create: true }));
    }
    return this.dirPromise;
  }

  async read(key: string): Promise<ArrayBuffer | null> {
    try {
      const dir = await this.getDir();
      const handle = await dir.getFileHandle(keyToFilename(key));
      const file = await handle.getFile();
      if (typeof file.arrayBuffer === "function") {
        return file.arrayBuffer();
      }
      return new Promise<ArrayBuffer>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result as ArrayBuffer);
        reader.onerror = () => reject(reader.error);
        reader.readAsArrayBuffer(file);
      });
    } catch (err: any) {
      if (err?.name === "NotFoundError") return null;
      throw err;
    }
  }

  async write(key: string, data: ArrayBuffer, options?: StorageWriteOptions): Promise<void> {
    const dir = await this.getDir();
    const handle = await dir.getFileHandle(keyToFilename(key), { create: true });
    const writable = await handle.createWritable();
    await writable.write(data);
    await writable.close();

    if (options?.contentType) {
      const existing = await this.readMeta(key);
      await this.writeMeta(key, {
        totalSize: existing?.totalSize ?? data.byteLength,
        contentType: options.contentType,
        ranges: existing?.ranges,
      });
    }
  }

  /**
   * Write a `.meta` JSON sidecar for a key. The SW range handler reads these
   * to learn `totalSize` and `contentType` when serving `206 Partial Content`.
   * Call after writing the data file (or progressively updating it).
   */
  async writeMeta(
    key: string,
    meta: { totalSize: number; contentType: string; ranges?: [number, number][] },
  ): Promise<void> {
    const dir = await this.getDir();
    const filename = keyToFilename(key) + ".meta";
    const handle = await dir.getFileHandle(filename, { create: true });
    const writable = await handle.createWritable();
    await writable.write(JSON.stringify(meta));
    await writable.close();
  }

  /**
   * Read the `.meta` sidecar for a key (if it exists).
   */
  async readMeta(
    key: string,
  ): Promise<{ totalSize: number; contentType: string; ranges?: [number, number][] } | null> {
    try {
      const dir = await this.getDir();
      const filename = keyToFilename(key) + ".meta";
      const handle = await dir.getFileHandle(filename);
      const file = await handle.getFile();
      const text = await file.text();
      return JSON.parse(text);
    } catch {
      return null;
    }
  }

  async readContentType(key: string): Promise<string | null> {
    const meta = await this.readMeta(key);
    return meta?.contentType ?? null;
  }

  async delete(key: string): Promise<void> {
    const dir = await this.getDir();
    const filename = keyToFilename(key);
    try {
      await dir.removeEntry(filename);
    } catch (err: any) {
      if (err?.name !== "NotFoundError") throw err;
    }
    try {
      await dir.removeEntry(filename + ".meta");
    } catch {
      // .meta may not exist — that's fine
    }
  }

  async exists(key: string): Promise<boolean> {
    try {
      const dir = await this.getDir();
      await dir.getFileHandle(keyToFilename(key));
      return true;
    } catch (err: any) {
      if (err?.name === "NotFoundError") return false;
      throw err;
    }
  }

  async getSize(key: string): Promise<number | null> {
    try {
      const dir = await this.getDir();
      const handle = await dir.getFileHandle(keyToFilename(key));
      const file = await handle.getFile();
      return file.size;
    } catch (err: any) {
      if (err?.name === "NotFoundError") return null;
      throw err;
    }
  }

  async listKeys(prefix?: string): Promise<string[]> {
    const dir = await this.getDir();
    const keys: string[] = [];
    for await (const name of (dir as any).keys()) {
      if (name.endsWith(".meta")) continue;
      try {
        const key = filenameToKey(name);
        if (!prefix || key.startsWith(prefix)) {
          keys.push(key);
        }
      } catch {
        // Skip files with names we didn't encode (not ours)
      }
    }
    return keys;
  }

  async getTotalSize(): Promise<number> {
    const dir = await this.getDir();
    let total = 0;
    for await (const [name, handle] of (dir as any).entries()) {
      if (handle.kind === "file" && !name.endsWith(".meta")) {
        const file = await (handle as FileSystemFileHandle).getFile();
        total += file.size;
      }
    }
    return total;
  }

  async clear(): Promise<void> {
    const dir = await this.getDir();
    const names: string[] = [];
    for await (const name of (dir as any).keys()) {
      names.push(name);
    }
    for (const name of names) {
      await dir.removeEntry(name);
    }
  }
}
