import {
  mkdir,
  readFile,
  writeFile,
  unlink,
  stat,
  readdir,
  rename,
  copyFile,
} from "node:fs/promises";
import { join, dirname, resolve, sep } from "node:path";
import { asError } from "../errors.js";
import { silentLog, type Log } from "../logging/index.js";
import type { StorageAdapter, StorageLayout, StorageWriteOptions } from "../types.js";
import { mirrorPath, hashedPath, flatPath, flatPathSafe } from "../cache-key.js";

export interface FilesystemStorageOptions {
  /** Base directory for the cache. Defaults to `os.tmpdir() + '/.media-cache'`. */
  directory: string;
  /**
   * On-disk layout for cached entries inside `directory`. Defaults to
   * `"mirror"` so the Node adapter matches the libmediacache C++ engine
   * byte-for-byte: a key like `https://cdn.com/team/img.png` lands at
   * `<directory>/cdn.com/team/img.png`. See `StorageLayout` in the
   * shared types for full semantics.
   */
  layout?: StorageLayout;
}

/**
 * Filesystem-backed storage adapter for Node.js.
 * Writes each cache entry as a file on disk, keyed by a sanitized path.
 *
 * The mapping `key -> on-disk path` is decided by the configured
 * {@link StorageLayout} (default `"mirror"`):
 *
 *  - `"mirror"`: `<dir>/<sanitised(key-as-path)>` — URL hierarchy preserved
 *    so sibling entries cluster naturally on disk. Matches libmediacache's
 *    `Mirror` layout exactly.
 *  - `"flat"`:   `<dir>/<basename>` (with `-<8-hex>` suffix on collision).
 *  - `"hashed"`: `<dir>/<fnv1a64-hex(key)>/<basename>` — opaque per-entry
 *    folder, matches libmediacache's `Hashed` layout (legacy default).
 */
export class FilesystemStorageAdapter implements StorageAdapter {
  private dir: string;
  private layout: StorageLayout;
  private initialized = false;

  private log: Log = silentLog;

  /** @internal */
  _attachLog(log: Log): void {
    this.log = log.child({ plugin: "filesystem" });
  }

  constructor(options: FilesystemStorageOptions) {
    this.dir = options.directory;
    this.layout = options.layout ?? "mirror";
  }

  private async ensureDir(): Promise<void> {
    if (this.initialized) return;
    await mkdir(this.dir, { recursive: true });
    this.initialized = true;
  }

  private relPath(key: string): string {
    // Treat the cacheKey's last path segment as the implicit filename — it
    // already encodes the URL basename in the typical `normalizeUrl(url)`
    // case. The layout helpers do the layout-specific reshaping.
    const stripped = key.replace(/^https?:\/\//i, "").replace(/^\/+/, "");
    const segments = stripped.split("/").filter(Boolean);
    const basename = segments.length > 0 ? segments[segments.length - 1] : "";

    switch (this.layout) {
      case "flat":
        return flatPath(key, basename);
      case "hashed":
        return hashedPath(key, basename);
      case "mirror":
      default:
        // Pass the basename so mirrorPath uses it as the filename (no-op
        // when filename matches the URL last segment, which is always the
        // case here).
        return mirrorPath(key, basename);
    }
  }

  private resolve(key: string): string {
    return join(this.dir, this.relPath(key));
  }

  /**
   * Flat-layout collision resolver: when a `read`/`write` for `key` would
   * collide with an existing entry stored under a *different* key (same
   * basename, different cacheKey), apply the deterministic
   * `-<8-hex(key)>` suffix from `flatPathSafe` so both entries can coexist.
   *
   * No-op for `mirror`/`hashed` because their paths are already unique.
   */
  private resolveSafe(key: string): string {
    if (this.layout !== "flat") return this.resolve(key);
    const stripped = key.replace(/^https?:\/\//i, "").replace(/^\/+/, "");
    const segments = stripped.split("/").filter(Boolean);
    const basename = segments.length > 0 ? segments[segments.length - 1] : "data.bin";
    return join(this.dir, flatPathSafe(key, basename));
  }

  async read(key: string): Promise<ArrayBuffer | null> {
    try {
      const buffer = await readFile(this.resolve(key));
      return buffer.buffer.slice(
        buffer.byteOffset,
        buffer.byteOffset + buffer.byteLength
      ) as ArrayBuffer;
    } catch (err: unknown) {
      if (isNotFound(err)) return null;
      throw err;
    }
  }

  async write(key: string, data: ArrayBuffer): Promise<void> {
    await this.ensureDir();
    const path = this.resolve(key);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, Buffer.from(data));
  }

  /**
   * Adopt an existing on-disk file as the cache payload for `key`. Uses
   * `rename(2)` (atomic when the source and the cache directory live on
   * the same filesystem; falls back to `copyFile` + `unlink` across
   * filesystems when rename fails with `EXDEV`). Rejects sources inside
   * the cache tree to avoid corrupting the index.
   */
  async writeFromPath(
    key: string,
    srcPath: string,
    options?: StorageWriteOptions & { move?: boolean },
  ): Promise<number> {
    await this.ensureDir();
    const dest = this.resolve(key);

    const absSrc = resolve(srcPath);
    const absBase = resolve(this.dir);
    if (absSrc === absBase || absSrc.startsWith(absBase + sep)) {
      throw new Error(
        `writeFromPath: source ${srcPath} is inside the cache storage tree`,
      );
    }

    const s = await stat(absSrc);
    if (!s.isFile()) {
      throw new Error(`writeFromPath: ${srcPath} is not a regular file`);
    }

    await mkdir(dirname(dest), { recursive: true });

    // Same-key replace — drop the previous payload first.
    try { await unlink(dest); } catch { /* may not exist */ }

    if (options?.move) {
      try {
        await rename(absSrc, dest);
      } catch (err: unknown) {
        if ((err as NodeJS.ErrnoException)?.code !== "EXDEV") throw err;
        // Cross-filesystem: copy + unlink to preserve move semantics.
        await copyFile(absSrc, dest);
        try { await unlink(absSrc); } catch { /* non-fatal */ }
      }
    } else {
      await copyFile(absSrc, dest);
    }

    return s.size;
  }

  async delete(key: string): Promise<void> {
    try {
      await unlink(this.resolve(key));
    } catch (err: unknown) {
      if (!isNotFound(err)) throw err;
    }
  }

  async exists(key: string): Promise<boolean> {
    try {
      await stat(this.resolve(key));
      return true;
    } catch (err) {
      // "Not there" is the answer to the question. Anything else — a permission
      // problem, an I/O error — means we are reporting an absence we did not
      // actually establish, and the entry will be re-downloaded.
      if (!isNotFound(err)) {
        this.log.warn("storage.read_failed", {
          reason: "stat",
          cacheKey: key,
          error: asError(err),
        });
      }
      return false;
    }
  }

  async getSize(key: string): Promise<number | null> {
    try {
      const s = await stat(this.resolve(key));
      return s.size;
    } catch (err) {
      if (!isNotFound(err)) {
        this.log.warn("storage.read_failed", {
          reason: "stat-size",
          cacheKey: key,
          error: asError(err),
        });
      }
      return null;
    }
  }

  async listKeys(prefix?: string): Promise<string[]> {
    try {
      const files = await readdirRecursive(this.dir);
      const keys = files.map((f) => f.slice(this.dir.length + 1));
      if (!prefix) return keys;
      return keys.filter((k) => k.startsWith(prefix));
    } catch (err) {
      // An unreadable directory makes the cache look empty, which sends eviction
      // and index sync down entirely the wrong path.
      this.log.warn("storage.read_failed", {
        reason: "list-keys",
        path: this.dir,
        error: asError(err),
        message: "the cache will appear empty to eviction and index sync",
      });
      return [];
    }
  }

  async getTotalSize(): Promise<number> {
    try {
      const files = await readdirRecursive(this.dir);
      let total = 0;
      for (const file of files) {
        const s = await stat(file);
        total += s.size;
      }
      return total;
    } catch {
      return 0;
    }
  }
}

function isNotFound(err: unknown): boolean {
  return (err as NodeJS.ErrnoException)?.code === "ENOENT";
}

async function readdirRecursive(dir: string): Promise<string[]> {
  const results: string[] = [];
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return results;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...(await readdirRecursive(full)));
    } else {
      results.push(full);
    }
  }
  return results;
}
