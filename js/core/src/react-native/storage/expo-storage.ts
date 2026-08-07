import type {
  StorageAdapter,
  DownloadToStorageInit,
  DownloadToStorageResult,
} from "../../types.js";
import { StorageError } from "../../errors.js";
import type { ExpoFS, ExpoStorageConfig } from "../types.js";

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

  private resolve(key: string): string {
    return `${this.baseDir}/${sanitizeKey(key)}`;
  }

  async read(key: string): Promise<ArrayBuffer | null> {
    const uri = this.resolve(key);
    const info = await this.fs.getInfoAsync(uri);
    if (!info.exists) return null;

    const base64 = await this.fs.readAsStringAsync(uri, {
      encoding: "base64",
    });
    return base64ToArrayBuffer(base64);
  }

  async write(key: string, data: ArrayBuffer): Promise<void> {
    await this.ensureDir();
    const uri = this.resolve(key);

    const dir = uri.substring(0, uri.lastIndexOf("/"));
    const dirInfo = await this.fs.getInfoAsync(dir);
    if (!dirInfo.exists) {
      await this.fs.makeDirectoryAsync(dir, { intermediates: true });
    }

    const base64 = arrayBufferToBase64(data);
    await this.fs.writeAsStringAsync(uri, base64, { encoding: "base64" });
  }

  async delete(key: string): Promise<void> {
    const uri = this.resolve(key);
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

    // `moveAsync` won't overwrite an existing destination — clear it first so
    // the commit atomically replaces any prior cached file.
    await this.fs.deleteAsync(to, { idempotent: true });
    await this.fs.moveAsync({ from, to });
  }

  async exists(key: string): Promise<boolean> {
    const info = await this.fs.getInfoAsync(this.resolve(key));
    return info.exists;
  }

  async getSize(key: string): Promise<number | null> {
    const info = await this.fs.getInfoAsync(this.resolve(key));
    if (!info.exists) return null;
    return info.size ?? null;
  }

  async listKeys(prefix?: string): Promise<string[]> {
    const keys = await readdirRecursiveExpo(this.fs, this.baseDir, this.baseDir);
    if (!prefix) return keys;
    return keys.filter((k) => k.startsWith(prefix));
  }

  async getTotalSize(): Promise<number> {
    const keys = await this.listKeys();
    let total = 0;
    for (const key of keys) {
      const size = await this.getSize(key);
      if (size !== null) total += size;
    }
    return total;
  }

  getBaseDir(): string {
    return this.baseDir;
  }

  getFilePath(key: string): string {
    return this.resolve(key);
  }

  /**
   * Native fetch-to-disk via `FileSystem.downloadAsync` — the response body
   * streams straight to the cache file, never entering the JS heap or crossing
   * the bridge.
   *
   * Note: `downloadAsync` exposes no byte-progress callback (only the
   * `createDownloadResumable` API does), so `init.onProgress` is ignored here.
   * Progress events still fire on the standard fetch path.
   */
  async downloadToStorage(
    key: string,
    url: string,
    init: DownloadToStorageInit
  ): Promise<DownloadToStorageResult> {
    await this.ensureDir();
    const uri = this.resolve(key);

    // Mirror layout: ensure the parent directory exists.
    const dir = uri.substring(0, uri.lastIndexOf("/"));
    if (dir && dir !== this.baseDir) {
      const dirInfo = await this.fs.getInfoAsync(dir);
      if (!dirInfo.exists) {
        await this.fs.makeDirectoryAsync(dir, { intermediates: true });
      }
    }

    const res = await this.fs.downloadAsync(url, uri, { headers: init.headers });
    const size = (await this.getSize(key)) ?? 0;
    return { size, status: res.status, headers: normalizeHeaders(res.headers) };
  }
}

/** Lower-case header names so the engine's case-insensitive lookups work. */
function normalizeHeaders(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k in headers) out[k.toLowerCase()] = headers[k];
  return out;
}

function sanitizeKey(key: string): string {
  return key
    .replace(/^https?:\/\//, "")
    .replace(/[<>:"|?*\\]/g, "_")
    .replace(/\/{2,}/g, "/");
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

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function base64ToArrayBuffer(base64: string): ArrayBuffer {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes.buffer as ArrayBuffer;
}
