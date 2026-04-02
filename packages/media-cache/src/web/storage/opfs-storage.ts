import type { StorageAdapter } from "../../types.js";

const DEFAULT_DIR_NAME = "media-cache";

export interface OPFSStorageConfig {
  /** Name of the OPFS subdirectory to store files in. Default: "media-cache" */
  directoryName?: string;
}

/**
 * Encode a cache key into an OPFS-safe filename.
 * OPFS filenames cannot contain '/' or '\0', and some platforms
 * restrict other characters. Base64url is safe everywhere.
 */
function keyToFilename(key: string): string {
  const bytes = new TextEncoder().encode(key);
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function filenameToKey(filename: string): string {
  let base64 = filename.replace(/-/g, "+").replace(/_/g, "/");
  while (base64.length % 4 !== 0) base64 += "=";
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new TextDecoder().decode(bytes);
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

  async write(key: string, data: ArrayBuffer): Promise<void> {
    const dir = await this.getDir();
    const handle = await dir.getFileHandle(keyToFilename(key), { create: true });
    const writable = await handle.createWritable();
    await writable.write(data);
    await writable.close();
  }

  async delete(key: string): Promise<void> {
    try {
      const dir = await this.getDir();
      await dir.removeEntry(keyToFilename(key));
    } catch (err: any) {
      if (err?.name === "NotFoundError") return;
      throw err;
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
      if (handle.kind === "file") {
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
