import type {
  StorageAdapter,
  DownloadToStorageInit,
  DownloadToStorageResult,
} from "../../types.js";
import { StorageError } from "../../errors.js";
import type { ExpoFS, ExpoStorageConfig } from "../types.js";
import { base64ToArrayBuffer, bytesToBase64 } from "../../base64.js";

/**
 * Storage adapter backed by expo-file-system.
 *
 * The Expo module is accepted via dependency injection.
 */
export class ExpoStorageAdapter implements StorageAdapter {
  private fs: ExpoFS;
  private baseDir: string;
  private initializing?: Promise<void>;

  constructor(config: ExpoStorageConfig) {
    this.fs = config.fs;
    const root =
      config.location === "documents"
        ? config.fs.documentDirectory
        : config.fs.cacheDirectory;
    if (!root) {
      throw new StorageError(
        "Expo filesystem directory not available. Ensure expo-file-system is properly installed."
      );
    }
    const base = root.endsWith("/") ? root.slice(0, -1) : root;
    this.baseDir = config.subdir ? `${base}/${config.subdir}` : `${base}/media-cache`;
  }

  /** Memoised so a first burst of concurrent operations shares one attempt
   *  rather than each racing to create the directory. See BlobUtilStorageAdapter. */
  private ensureDir(): Promise<void> {
    if (!this.initializing) {
      this.initializing = (async () => {
        const info = await this.fs.getInfoAsync(this.baseDir);
        if (!info.exists) {
          await this.fs.makeDirectoryAsync(this.baseDir, { intermediates: true });
        }
      })().catch((err) => {
        this.initializing = undefined;
        throw err;
      });
    }
    return this.initializing;
  }

  private resolve(cacheKey: string): string {
    return `${this.baseDir}/${sanitizeKey(cacheKey)}`;
  }

  async read(cacheKey: string): Promise<ArrayBuffer | null> {
    const uri = this.resolve(cacheKey);
    const info = await this.fs.getInfoAsync(uri);
    if (!info.exists) return null;

    const base64 = await this.fs.readAsStringAsync(uri, {
      encoding: "base64",
    });
    return base64ToArrayBuffer(base64);
  }

  async write(cacheKey: string, data: ArrayBuffer): Promise<void> {
    await this.ensureDir();
    const uri = this.resolve(cacheKey);

    const dir = uri.substring(0, uri.lastIndexOf("/"));
    const dirInfo = await this.fs.getInfoAsync(dir);
    if (!dirInfo.exists) {
      await this.fs.makeDirectoryAsync(dir, { intermediates: true });
    }

    const base64 = bytesToBase64(new Uint8Array(data));
    await this.fs.writeAsStringAsync(uri, base64, { encoding: "base64" });
  }

  async delete(cacheKey: string): Promise<void> {
    const uri = this.resolve(cacheKey);
    await this.fs.deleteAsync(uri, { idempotent: true });
  }

  async move(srcKey: string, destKey: string): Promise<void> {
    await this.ensureDir();
    const from = this.resolve(srcKey);
    const to = this.resolve(destKey);

    const dir = to.substring(0, to.lastIndexOf("/"));
    if (dir && dir !== this.baseDir) {
      const dirInfo = await this.fs.getInfoAsync(dir);
      if (!dirInfo.exists) {
        await this.fs.makeDirectoryAsync(dir, { intermediates: true });
      }
    }

    // `moveAsync` won't overwrite an existing destination - clear it first so
    // the commit atomically replaces any prior cached file.
    await this.fs.deleteAsync(to, { idempotent: true });
    await this.fs.moveAsync({ from, to });
  }

  async exists(cacheKey: string): Promise<boolean> {
    const info = await this.fs.getInfoAsync(this.resolve(cacheKey));
    return info.exists;
  }

  async getSize(cacheKey: string): Promise<number | null> {
    const info = await this.fs.getInfoAsync(this.resolve(cacheKey));
    if (!info.exists) return null;
    return info.size ?? null;
  }

  async listCacheKeys(prefix?: string): Promise<string[]> {
    const cacheKeys = await readdirRecursiveExpo(this.fs, this.baseDir, this.baseDir);
    if (!prefix) return cacheKeys;
    return cacheKeys.filter((k) => k.startsWith(prefix));
  }

  async getTotalSize(): Promise<number> {
    const cacheKeys = await this.listCacheKeys();
    let total = 0;
    for (const cacheKey of cacheKeys) {
      const size = await this.getSize(cacheKey);
      if (size !== null) total += size;
    }
    return total;
  }

  getBaseDir(): string {
    return this.baseDir;
  }

  getFilePath(cacheKey: string): string {
    return this.resolve(cacheKey);
  }

  /**
   * Native fetch-to-disk via `FileSystem.downloadAsync` - the response body
   * streams straight to the cache file, never entering the JS heap or crossing
   * the bridge.
   *
   * Note: `downloadAsync` exposes no byte-progress callback (only the
   * `createDownloadResumable` API does), so `init.onProgress` is ignored here.
   * Progress events still fire on the standard fetch path.
   */
  async downloadToStorage(
    cacheKey: string,
    url: string,
    init: DownloadToStorageInit
  ): Promise<DownloadToStorageResult> {
    await this.ensureDir();
    const uri = this.resolve(cacheKey);

    // Mirror layout: ensure the parent directory exists.
    const dir = uri.substring(0, uri.lastIndexOf("/"));
    if (dir && dir !== this.baseDir) {
      const dirInfo = await this.fs.getInfoAsync(dir);
      if (!dirInfo.exists) {
        await this.fs.makeDirectoryAsync(dir, { intermediates: true });
      }
    }

    const res = await this.fs.downloadAsync(url, uri, { headers: init.headers });
    const size = (await this.getSize(cacheKey)) ?? 0;
    return { size, status: res.status, headers: normalizeHeaders(res.headers) };
  }
}

/** Lower-case header names so the engine's case-insensitive lookups work. */
function normalizeHeaders(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k in headers) out[k.toLowerCase()] = headers[k];
  return out;
}

// An explicit `cacheKey` is any string and skips URL normalization, so a `.`
// or `..` segment here would resolve outside `baseDir`.
function sanitizeKey(cacheKey: string): string {
  return cacheKey
    .replace(/^https?:\/\//, "")
    .replace(/[<>:"|?*\\]/g, "_")
    .replace(/\/{2,}/g, "/")
    .split("/")
    .map((seg) => (seg === "." || seg === ".." ? "_" : seg))
    .join("/");
}

async function readdirRecursiveExpo(
  fs: ExpoFS,
  dir: string,
  baseDir: string
): Promise<string[]> {
  const results: string[] = [];
  try {
    const entries = await fs.readDirectoryAsync(dir);
    for (const name of entries) {
      const fullPath = `${dir}/${name}`;
      const info = await fs.getInfoAsync(fullPath);
      if (info.isDirectory) {
        results.push(...(await readdirRecursiveExpo(fs, fullPath, baseDir)));
      } else {
        const relative = fullPath.slice(baseDir.length + 1);
        results.push(relative);
      }
    }
  } catch {
    // Directory doesn't exist
  }
  return results;
}
