import { mkdir, readFile, writeFile, unlink, stat, readdir } from "node:fs/promises";
import { join, dirname } from "node:path";
import type { StorageAdapter } from "media-cache-core";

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
