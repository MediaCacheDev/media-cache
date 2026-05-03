import type { StorageAdapter, StorageLayout, StorageWriteOptions } from "../../types.js";
import { mirrorPath, hashedPath, flatPath } from "../../cache-key.js";

const DEFAULT_DIR_NAME = "media-cache";

export interface OPFSStorageConfig {
  /** Name of the OPFS subdirectory to store files in. Default: "media-cache" */
  directoryName?: string;
  /**
   * On-disk layout for cached entries inside the OPFS root. Defaults to
   * `"mirror"` so cacheKey path segments become real OPFS directories.
   *
   * - `"mirror"`: e.g. `<root>/example.com/team/img.png`. Real nested
   *   folders via `getDirectoryHandle({ create: true })`. Inspectable in
   *   browser DevTools' OPFS panel; sibling entries cluster naturally.
   * - `"flat"`:   single OPFS folder with basename-only files (collision
   *   resolved via `-<8-hex(key)>` suffix on the basename).
   * - `"hashed"`: legacy `<root>/<fnv1a64-hex(key)>/<basename>` shape.
   *   Mirrors the libmediacache C++ Hashed layout for parity.
   */
  layout?: StorageLayout;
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
  private layout: StorageLayout;
  private dirPromise: Promise<FileSystemDirectoryHandle> | null = null;

  constructor(config: OPFSStorageConfig = {}) {
    this.directoryName = config.directoryName ?? DEFAULT_DIR_NAME;
    this.layout = config.layout ?? "mirror";
  }

  private getDir(): Promise<FileSystemDirectoryHandle> {
    if (!this.dirPromise) {
      this.dirPromise = navigator.storage
        .getDirectory()
        .then((root) => root.getDirectoryHandle(this.directoryName, { create: true }));
    }
    return this.dirPromise;
  }

  /** Decompose a key into the OPFS path segments (parent dirs + filename). */
  private pathSegments(key: string): string[] {
    const stripped = key.replace(/^https?:\/\//i, "").replace(/^\/+/, "");
    const segments = stripped.split("/").filter(Boolean);
    const basename = segments.length > 0 ? segments[segments.length - 1] : "data.bin";

    let rel: string;
    switch (this.layout) {
      case "flat":   rel = flatPath(key, basename); break;
      case "hashed": rel = hashedPath(key, basename); break;
      case "mirror":
      default:       rel = mirrorPath(key, basename); break;
    }
    return rel.split("/").filter(Boolean);
  }

  /**
   * Resolve a key to a `(parentDir, filename)` pair, walking
   * `getDirectoryHandle({ create: createDirs })` for each parent segment.
   * Returns `null` (instead of throwing) when `createDirs` is false and
   * an intermediate folder is missing — convenient for `read`/`exists`.
   */
  private async resolveHandle(
    key: string,
    createDirs: boolean,
  ): Promise<{ parent: FileSystemDirectoryHandle; filename: string } | null> {
    const segments = this.pathSegments(key);
    if (segments.length === 0) return null;
    const filename = segments[segments.length - 1];
    let parent = await this.getDir();
    for (let i = 0; i < segments.length - 1; i++) {
      try {
        parent = await parent.getDirectoryHandle(segments[i], { create: createDirs });
      } catch (err: any) {
        if (!createDirs && err?.name === "NotFoundError") return null;
        throw err;
      }
    }
    return { parent, filename };
  }

  async read(key: string): Promise<ArrayBuffer | null> {
    try {
      const loc = await this.resolveHandle(key, false);
      if (!loc) return null;
      const handle = await loc.parent.getFileHandle(loc.filename);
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
    const loc = await this.resolveHandle(key, true);
    if (!loc) throw new Error(`OPFS: cannot resolve write path for key "${key}"`);
    const handle = await loc.parent.getFileHandle(loc.filename, { create: true });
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
    const loc = await this.resolveHandle(key, true);
    if (!loc) throw new Error(`OPFS: cannot resolve meta path for key "${key}"`);
    const handle = await loc.parent.getFileHandle(loc.filename + ".meta", { create: true });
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
      const loc = await this.resolveHandle(key, false);
      if (!loc) return null;
      const handle = await loc.parent.getFileHandle(loc.filename + ".meta");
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
    const loc = await this.resolveHandle(key, false);
    if (!loc) return;
    try {
      await loc.parent.removeEntry(loc.filename);
    } catch (err: any) {
      if (err?.name !== "NotFoundError") throw err;
    }
    try {
      await loc.parent.removeEntry(loc.filename + ".meta");
    } catch {
      // .meta may not exist — that's fine.
    }
  }

  async exists(key: string): Promise<boolean> {
    try {
      const loc = await this.resolveHandle(key, false);
      if (!loc) return false;
      await loc.parent.getFileHandle(loc.filename);
      return true;
    } catch (err: any) {
      if (err?.name === "NotFoundError") return false;
      throw err;
    }
  }

  async getSize(key: string): Promise<number | null> {
    try {
      const loc = await this.resolveHandle(key, false);
      if (!loc) return null;
      const handle = await loc.parent.getFileHandle(loc.filename);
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
    // Walk the OPFS tree and rebuild keys from the path. Mirror layout's
    // path *is* the key (without the URL scheme); flat layout's filenames
    // are the basenames; hashed layout's first segment is the opaque hash
    // and the second is the basename. We reconstruct the key string from
    // path-joined segments — same shape returned by `keyToUrl`'s
    // listing. Files written with the legacy base64-url scheme are still
    // surfaced here via `filenameToKey` for back-compat during migration.
    await walkOPFS(dir, "", keys);
    if (!prefix) return keys;
    return keys.filter((k) => k.startsWith(prefix));
  }

  async getTotalSize(): Promise<number> {
    const dir = await this.getDir();
    return totalSizeOPFS(dir);
  }

  async clear(): Promise<void> {
    const dir = await this.getDir();
    const names: string[] = [];
    for await (const name of (dir as any).keys()) {
      names.push(name);
    }
    for (const name of names) {
      try { await dir.removeEntry(name, { recursive: true }); }
      catch { await dir.removeEntry(name); }
    }
  }
}

async function walkOPFS(
  dir: FileSystemDirectoryHandle,
  prefix: string,
  out: string[],
): Promise<void> {
  for await (const [name, handle] of (dir as any).entries()) {
    if (name === ".meta") continue;
    if (name.endsWith(".meta")) continue;
    if (handle.kind === "directory") {
      await walkOPFS(handle as FileSystemDirectoryHandle, prefix ? `${prefix}/${name}` : name, out);
    } else {
      out.push(prefix ? `${prefix}/${name}` : name);
    }
  }
}

async function totalSizeOPFS(dir: FileSystemDirectoryHandle): Promise<number> {
  let total = 0;
  for await (const [name, handle] of (dir as any).entries()) {
    if (handle.kind === "directory") {
      total += await totalSizeOPFS(handle as FileSystemDirectoryHandle);
    } else if (!name.endsWith(".meta")) {
      const file = await (handle as FileSystemFileHandle).getFile();
      total += file.size;
    }
  }
  return total;
}

