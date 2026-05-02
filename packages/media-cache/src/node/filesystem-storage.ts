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
import type { StorageAdapter, StorageWriteOptions } from "../types.js";

export interface FilesystemStorageOptions {
  /** Base directory for the cache. Defaults to `os.tmpdir() + '/.media-cache'`. */
  directory: string;
}

/**
 * Filesystem-backed storage adapter for Node.js.
 * Writes each cache entry as a file on disk, keyed by a sanitized path.
 */
export class FilesystemStorageAdapter implements StorageAdapter {
  private dir: string;
  private initialized = false;

  constructor(options: FilesystemStorageOptions) {
    this.dir = options.directory;
  }

  private async ensureDir(): Promise<void> {
    if (this.initialized) return;
    await mkdir(this.dir, { recursive: true });
    this.initialized = true;
  }

  private resolve(key: string): string {
    const safe = sanitizeKey(key);
    return join(this.dir, safe);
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
    } catch {
      return false;
    }
  }

  async getSize(key: string): Promise<number | null> {
    try {
      const s = await stat(this.resolve(key));
      return s.size;
    } catch {
      return null;
    }
  }

  async listKeys(prefix?: string): Promise<string[]> {
    try {
      const files = await readdirRecursive(this.dir);
      const keys = files.map((f) => f.slice(this.dir.length + 1));
      if (!prefix) return keys;
      return keys.filter((k) => k.startsWith(prefix));
    } catch {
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

/**
 * Sanitizes a cache key into a safe filesystem path.
 * Replaces protocol and special characters with safe alternatives.
 */
function sanitizeKey(key: string): string {
  return key
    .replace(/^https?:\/\//, "")
    .replace(/[<>:"|?*\\]/g, "_")
    .replace(/\/{2,}/g, "/");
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
