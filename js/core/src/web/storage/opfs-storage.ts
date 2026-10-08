import type { StorageAdapter, StorageLayout, StorageWriteOptions } from "../../types.js";
import type { IndexAdapter } from "../../index-storage.js";
import { asError } from "../../errors.js";
import { silentLog, type Log } from "../../logging/index.js";
import { mirrorPath, hashedPath, flatPath } from "../../cache-key.js";
import { OPFSIndexAdapter } from "./opfs-index.js";
import { DEFAULT_CACHE_NAME } from "../../namespaced-storage.js";

const DEFAULT_DIR_NAME = DEFAULT_CACHE_NAME;

export interface OPFSStorageConfig {
  /** Name of the OPFS subdirectory to store files in. Default: "mediacache" */
  directoryName?: string;
  /**
   * On-disk layout for cached entries inside the OPFS root. Defaults to
   * `"mirror"` so cacheKey path segments become real OPFS directories.
   *
   * - `"mirror"`: e.g. `<root>/example.com/team/img.png`. Real nested
   *   folders via `getDirectoryHandle({ create: true })`. Inspectable in
   *   browser DevTools' OPFS panel; sibling entries cluster naturally.
   * - `"flat"`:   single OPFS folder with basename-only files (collision
   *   resolved via `-<8-hex(cacheKey)>` suffix on the basename).
   * - `"hashed"`: legacy `<root>/<fnv1a64-hex(cacheKey)>/<basename>` shape.
   *   Mirrors the libmediacache C++ Hashed layout for parity.
   */
  layout?: StorageLayout;
}

/**
 * Origin Private File System (OPFS) storage adapter.
 *
 * Significantly faster than IndexedDB for large binary blobs because OPFS
 * bypasses the IDB transaction/structured-clone overhead - reads and writes
 * go almost directly to disk.
 *
 * Browser support: Chrome 102+, Firefox 111+, Safari 15.2+.
 *
 * Uses the async main-thread API (`createWritable` / `getFile`). For even
 * higher throughput, a future version could use `createSyncAccessHandle()`
 * inside a Web Worker for synchronous byte-level I/O.
 */
export class OPFSStorageAdapter implements StorageAdapter {
  private log: Log = silentLog;

  /** @internal */
  _attachLog(log: Log): void {
    this.log = log.child({ plugin: "opfs" });
  }


  private directoryName: string;
  private layout: StorageLayout;
  private dirPromise: Promise<FileSystemDirectoryHandle> | null = null;
  /**
   * Per-file write serialization. OPFS `createWritable()` does not guard
   * against concurrent writers to the same file: overlapping streams race the
   * temp-swap-on-close and surface transient `InvalidStateError` /
   * `NotReadableError` (or silently drop updates). In chunked mode every
   * `writeRange` also rewrites the shared `key:rangemap` manifest, so this is a
   * real hot path. We chain all mutations of a given path through one promise.
   */
  private writeLocks = new Map<string, Promise<unknown>>();
  /**
   * Keys whose `.meta` sidecar already carries the exact `cacheKey` string.
   * Every on-disk layout is lossy (scheme stripped, `:` sanitized, …), so
   * `listCacheKeys` cannot reconstruct exact keys from paths alone - the sidecar
   * stamp is the lossless source (same idea as CacheApiStorageAdapter's
   * `X-MediaCache-Key` header). This set makes the stamp a one-time cost
   * per key per adapter instance.
   */
  private keyStamped = new Set<string>();

  constructor(config: OPFSStorageConfig = {}) {
    this.directoryName = config.directoryName ?? DEFAULT_DIR_NAME;
    this.layout = config.layout ?? "mirror";
  }

  /** Serialize `fn` against other writes to the same logical key. */
  private withLock<T>(cacheKey: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.writeLocks.get(cacheKey) ?? Promise.resolve();
    // Run after the previous op settles (success OR failure) so one rejection
    // doesn't wedge the queue.
    const result = prev.then(fn, fn) as Promise<T>;
    const tail = result.then(
      () => {},
      () => {},
    );
    this.writeLocks.set(cacheKey, tail);
    // Drop the entry once it's the idle tail, to bound the map.
    void tail.then(() => {
      if (this.writeLocks.get(cacheKey) === tail) this.writeLocks.delete(cacheKey);
    });
    return result;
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
  private pathSegments(cacheKey: string): string[] {
    const stripped = cacheKey.replace(/^https?:\/\//i, "").replace(/^\/+/, "");
    const segments = stripped.split("/").filter(Boolean);
    const basename = segments.length > 0 ? segments[segments.length - 1] : "data.bin";

    let rel: string;
    switch (this.layout) {
      case "flat":   rel = flatPath(cacheKey, basename); break;
      case "hashed": rel = hashedPath(cacheKey, basename); break;
      case "mirror":
      default:       rel = mirrorPath(cacheKey, basename); break;
    }
    return rel.split("/").filter(Boolean);
  }

  /**
   * Resolve a key to a `(parentDir, filename)` pair, walking
   * `getDirectoryHandle({ create: createDirs })` for each parent segment.
   * Returns `null` (instead of throwing) when `createDirs` is false and
   * an intermediate folder is missing - convenient for `read`/`exists`.
   */
  private async resolveHandle(
    cacheKey: string,
    createDirs: boolean,
  ): Promise<{ parent: FileSystemDirectoryHandle; filename: string } | null> {
    const segments = this.pathSegments(cacheKey);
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

  /**
   * Reads go through the same per-key promise chain as writes: a `File`
   * snapshot obtained while a `createWritable()` temp-swap is in flight throws
   * `NotReadableError` ("file could not be read … after a reference to a file
   * was acquired"). The rangemap manifest is rewritten on every `writeRange`,
   * so unserialized reads of hot keys hit this race constantly.
   */
  read(cacheKey: string): Promise<ArrayBuffer | null> {
    return this.withLock(cacheKey, async () => {
      try {
        const loc = await this.resolveHandle(cacheKey, false);
        if (!loc) return null;
        const handle = await loc.parent.getFileHandle(loc.filename);
        const file = await handle.getFile();
        if (typeof file.arrayBuffer === "function") {
          return file.arrayBuffer();
        }
        return await new Promise<ArrayBuffer>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(reader.result as ArrayBuffer);
          reader.onerror = () => reject(reader.error);
          reader.readAsArrayBuffer(file);
        });
      } catch (err: any) {
        if (err?.name === "NotFoundError") return null;
        throw err;
      }
    });
  }

  write(cacheKey: string, data: ArrayBuffer, options?: StorageWriteOptions): Promise<void> {
    return this.withLock(cacheKey, async () => {
      const loc = await this.resolveHandle(cacheKey, true);
      if (!loc) throw new Error(`OPFS: cannot resolve write path for key "${cacheKey}"`);
      const handle = await loc.parent.getFileHandle(loc.filename, { create: true });
      const writable = await handle.createWritable();
      await writable.write(data);
      await writable.close();

      if (options?.contentType || !this.keyStamped.has(cacheKey)) {
        const existing = await this.readMeta(cacheKey);
        await this._writeMeta(cacheKey, {
          totalSize: existing?.totalSize ?? data.byteLength,
          contentType:
            options?.contentType ?? existing?.contentType ?? "application/octet-stream",
          ranges: existing?.ranges,
          cacheKey,
        });
        this.keyStamped.add(cacheKey);
      }
    });
  }

  writeAt(cacheKey: string, offset: number, data: ArrayBuffer): Promise<void> {
    return this.withLock(cacheKey, async () => {
      const loc = await this.resolveHandle(cacheKey, true);
      if (!loc) throw new Error(`OPFS: cannot resolve writeAt path for key "${cacheKey}"`);
      const handle = await loc.parent.getFileHandle(loc.filename, { create: true });
      const writable = await handle.createWritable({ keepExistingData: true });
      if (offset > 0) await writable.seek(offset);
      await writable.write(data);
      await writable.close();

      // Sparse-mode entries may only ever see writeAt - stamp them too.
      if (!this.keyStamped.has(cacheKey)) {
        const existing = await this.readMeta(cacheKey);
        await this._writeMeta(cacheKey, {
          totalSize: existing?.totalSize ?? offset + data.byteLength,
          contentType: existing?.contentType ?? "application/octet-stream",
          ranges: existing?.ranges,
          cacheKey,
        });
        this.keyStamped.add(cacheKey);
      }
    });
  }

  /** Serialized like {@link read} - sparse-mode files are rewritten in place. */
  readAt(
    cacheKey: string,
    offset: number,
    length: number
  ): Promise<ArrayBuffer | null> {
    return this.withLock(cacheKey, async () => {
      try {
        const loc = await this.resolveHandle(cacheKey, false);
        if (!loc) return null;
        const handle = await loc.parent.getFileHandle(loc.filename);
        const file = await handle.getFile();
        const slice = file.slice(offset, offset + length);
        if (typeof slice.arrayBuffer === "function") {
          return slice.arrayBuffer();
        }
        return await new Promise<ArrayBuffer>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(reader.result as ArrayBuffer);
          reader.onerror = () => reject(reader.error);
          reader.readAsArrayBuffer(slice);
        });
      } catch (err: any) {
        if (err?.name === "NotFoundError") return null;
        throw err;
      }
    });
  }

  /**
   * Write a `.meta` JSON sidecar for a key. The SW range handler reads these
   * to learn `totalSize` and `contentType` when serving `206 Partial Content`.
   * Call after writing the data file (or progressively updating it).
   */
  writeMeta(
    cacheKey: string,
    meta: { totalSize: number; contentType: string; ranges?: [number, number][] },
  ): Promise<void> {
    return this.withLock(cacheKey, () => this._writeMeta(cacheKey, { ...meta, cacheKey }));
  }

  /** Unlocked meta write - callers must already hold the per-key lock. */
  private async _writeMeta(
    cacheKey: string,
    meta: {
      totalSize: number;
      contentType: string;
      ranges?: [number, number][];
      /** Exact key string - the lossless source `listCacheKeys` reads back. */
      cacheKey?: string;
    },
  ): Promise<void> {
    const loc = await this.resolveHandle(cacheKey, true);
    if (!loc) throw new Error(`OPFS: cannot resolve meta path for key "${cacheKey}"`);
    const handle = await loc.parent.getFileHandle(loc.filename + ".meta", { create: true });
    const writable = await handle.createWritable();
    await writable.write(JSON.stringify(meta));
    await writable.close();
  }

  /**
   * Read the `.meta` sidecar for a key (if it exists).
   */
  async readMeta(
    cacheKey: string,
  ): Promise<{ totalSize: number; contentType: string; ranges?: [number, number][]; cacheKey?: string } | null> {
    try {
      const loc = await this.resolveHandle(cacheKey, false);
      if (!loc) return null;
      const handle = await loc.parent.getFileHandle(loc.filename + ".meta");
      const file = await handle.getFile();
      const text = await file.text();
      return JSON.parse(text);
    } catch (err) {
      // A sidecar that is absent is normal; one that is present and unreadable
      // means we serve the bytes without their content type, which players and
      // `Response` handling care about.
      if ((err as { name?: string } | undefined)?.name !== "NotFoundError") {
        this.log.warn("storage.corrupt", {
          cacheKey: cacheKey,
          reason: "meta-sidecar-unreadable",
          error: asError(err),
          message: "serving without a stored content type",
        });
      }
      return null;
    }
  }

  async readContentType(cacheKey: string): Promise<string | null> {
    const meta = await this.readMeta(cacheKey);
    return meta?.contentType ?? null;
  }

  delete(cacheKey: string): Promise<void> {
    return this.withLock(cacheKey, async () => {
      const loc = await this.resolveHandle(cacheKey, false);
      if (!loc) return;
      try {
        await loc.parent.removeEntry(loc.filename);
      } catch (err: any) {
        if (err?.name !== "NotFoundError") throw err;
      }
      try {
        await loc.parent.removeEntry(loc.filename + ".meta");
      } catch (err) {
        // Usually there was no sidecar to remove.
        if ((err as { name?: string } | undefined)?.name !== "NotFoundError") {
          this.log.warn("storage.delete_failed", {
            reason: "meta-sidecar",
            cacheKey: cacheKey,
            error: asError(err),
          });
        }
      }
    });
  }

  async exists(cacheKey: string): Promise<boolean> {
    try {
      const loc = await this.resolveHandle(cacheKey, false);
      if (!loc) return false;
      await loc.parent.getFileHandle(loc.filename);
      return true;
    } catch (err: any) {
      if (err?.name === "NotFoundError") return false;
      throw err;
    }
  }

  async getSize(cacheKey: string): Promise<number | null> {
    try {
      const loc = await this.resolveHandle(cacheKey, false);
      if (!loc) return null;
      const handle = await loc.parent.getFileHandle(loc.filename);
      const file = await handle.getFile();
      return file.size;
    } catch (err: any) {
      if (err?.name === "NotFoundError") return null;
      throw err;
    }
  }

  async listCacheKeys(prefix?: string): Promise<string[]> {
    const dir = await this.getDir();
    // Walk the OPFS tree. For each data file, prefer the exact key stamped
    // into its `.meta` sidecar - every on-disk layout is lossy (scheme
    // stripped, `:` → `_`, …), so a path-derived key can fail exact-match
    // consumers like the namespaced wrapper's `${ns}::` prefix filter (which
    // getTotalSize / the eviction budget depend on). Files without a stamped
    // sidecar (legacy writes) fall back to the path-joined reconstruction.
    const cacheKeys: string[] = [];
    await walkOPFS(dir, "", cacheKeys);
    if (!prefix) return cacheKeys;
    return cacheKeys.filter((k) => k.startsWith(prefix));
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

  /** Companion granular index in a separate `<directoryName>-index` OPFS dir. */
  createIndexAdapter(): IndexAdapter {
    return new OPFSIndexAdapter({ directoryName: `${this.directoryName}-index` });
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
      out.push(
        (await exactKeyFromSidecar(dir, name)) ??
          (prefix ? `${prefix}/${name}` : name),
      );
    }
  }
}

/** The exact key stamped into a data file's `.meta` sidecar, if present. */
async function exactKeyFromSidecar(
  dir: FileSystemDirectoryHandle,
  filename: string,
): Promise<string | null> {
  try {
    const handle = await dir.getFileHandle(`${filename}.meta`);
    const file = await handle.getFile();
    const meta = JSON.parse(await file.text());
    return typeof meta?.cacheKey === "string" ? meta.cacheKey : null;
  } catch {
    return null;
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

