import type {
  StorageAdapter,
  DownloadToStorageInit,
  DownloadToStorageResult,
} from "../../types.js";
import { asError } from "../../errors.js";
import { silentLog, type Log } from "../../logging/index.js";
import type { RNFS, RNStorageConfig } from "../types.js";

/**
 * Storage adapter backed by react-native-fs.
 *
 * The native module is accepted via dependency injection - pass the RNFS
 * module at construction time. This keeps the adapter testable and avoids
 * hard imports that would fail outside React Native.
 */
export class RNFSStorageAdapter implements StorageAdapter {
  private log: Log = silentLog;

  /** @internal */
  _attachLog(log: Log): void {
    this.log = log.child({ plugin: "react-native-fs" });
  }


  private fs: RNFS;
  private baseDir: string;
  private initializing?: Promise<void>;

  constructor(config: RNStorageConfig) {
    this.fs = config.fs;
    const root =
      config.location === "documents"
        ? config.fs.DocumentDirectoryPath
        : config.fs.CachesDirectoryPath;
    this.baseDir = config.subdir ? `${root}/${config.subdir}` : `${root}/media-cache`;
  }

  /** Memoised so a first burst of concurrent operations shares one attempt
   *  rather than each racing to create the directory. See BlobUtilStorageAdapter. */
  private ensureDir(): Promise<void> {
    if (!this.initializing) {
      this.initializing = (async () => {
        if (!(await this.fs.exists(this.baseDir))) {
          await this.fs.mkdir(this.baseDir, {
            NSURLIsExcludedFromBackupKey: true,
          });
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
    const path = this.resolve(key);
    const exists = await this.fs.exists(path);
    if (!exists) return null;

    const base64 = await this.fs.readFile(path, "base64");
    return base64ToArrayBuffer(base64);
  }

  async write(key: string, data: ArrayBuffer): Promise<void> {
    await this.ensureDir();
    const path = this.resolve(key);

    const dir = path.substring(0, path.lastIndexOf("/"));
    const dirExists = await this.fs.exists(dir);
    if (!dirExists) {
      await this.fs.mkdir(dir);
    }

    const base64 = arrayBufferToBase64(data);
    await this.fs.writeFile(path, base64, "base64");
  }

  async delete(key: string): Promise<void> {
    const path = this.resolve(key);
    const exists = await this.fs.exists(path);
    if (exists) {
      await this.fs.unlink(path);
    }
  }

  async move(srcKey: string, destKey: string): Promise<void> {
    await this.ensureDir();
    const src = this.resolve(srcKey);
    const dest = this.resolve(destKey);

    const dir = dest.substring(0, dest.lastIndexOf("/"));
    if (dir && dir !== this.baseDir) {
      const dirExists = await this.fs.exists(dir);
      if (!dirExists) await this.fs.mkdir(dir);
    }

    // `moveFile` won't overwrite an existing destination on all platforms -
    // clear it first so the commit atomically replaces any prior cached file.
    if (await this.fs.exists(dest)) {
      await this.fs.unlink(dest);
    }
    await this.fs.moveFile(src, dest);
  }

  async exists(key: string): Promise<boolean> {
    return this.fs.exists(this.resolve(key));
  }

  async getSize(key: string): Promise<number | null> {
    const path = this.resolve(key);
    try {
      const info = await this.fs.stat(path);
      return info.size;
    } catch (err) {
      this.log.warn("storage.read_failed", {
        reason: "stat-size",
        cacheKey: key,
        error: asError(err),
      });
      return null;
    }
  }

  async listKeys(prefix?: string): Promise<string[]> {
    const files = await readdirRecursiveRNFS(this.fs, this.baseDir);
    const keys = files.map((f) =>
      f.startsWith(this.baseDir + "/")
        ? f.slice(this.baseDir.length + 1)
        : f
    );
    if (!prefix) return keys;
    return keys.filter((k) => k.startsWith(prefix));
  }

  async getTotalSize(): Promise<number> {
    const files = await readdirRecursiveRNFS(this.fs, this.baseDir);
    let total = 0;
    for (const file of files) {
      try {
        const info = await this.fs.stat(file);
        total += info.size;
      } catch (err) {
        // Raced with a delete between listing and stat; the total is off by one
        // file, which is not worth a warning.
        this.log.trace("storage.read_failed", {
          reason: "stat-during-total",
          error: asError(err),
        });
      }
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
   * Native fetch-to-disk via `RNFS.downloadFile` - the response body streams
   * straight to the cache file, never entering the JS heap or crossing the
   * bridge. Response status + headers are captured from the `begin` callback
   * (the `downloadFile` result only carries `statusCode` + `bytesWritten`).
   */
  async downloadToStorage(
    key: string,
    url: string,
    init: DownloadToStorageInit
  ): Promise<DownloadToStorageResult> {
    await this.ensureDir();
    const path = this.resolve(key);

    // Mirror layout: ensure the parent directory exists.
    const dir = path.substring(0, path.lastIndexOf("/"));
    if (dir && dir !== this.baseDir) {
      const dirExists = await this.fs.exists(dir);
      if (!dirExists) await this.fs.mkdir(dir);
    }

    let headers: Record<string, string> = {};

    const { jobId, promise } = this.fs.downloadFile({
      fromUrl: url,
      toFile: path,
      headers: init.headers,
      begin: (res) => {
        headers = normalizeHeaders(res.headers);
      },
      progress: init.onProgress
        ? (res) =>
            init.onProgress!(
              res.bytesWritten,
              res.contentLength > 0 ? res.contentLength : null
            )
        : undefined,
      progressInterval: init.onProgress ? 250 : undefined,
    });

    const onAbort = () => { try { this.fs.stopDownload?.(jobId); } catch { /* */ } };
    init.signal?.addEventListener("abort", onAbort, { once: true });

    try {
      const res = await promise;
      const size = (await this.getSize(key)) ?? res.bytesWritten ?? 0;
      return { size, status: res.statusCode, headers };
    } finally {
      init.signal?.removeEventListener("abort", onAbort);
    }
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

async function readdirRecursiveRNFS(
  fs: RNFS,
  dir: string
): Promise<string[]> {
  const results: string[] = [];
  try {
    const entries = await fs.readDir(dir);
    for (const entry of entries) {
      if (entry.isDirectory()) {
        results.push(...(await readdirRecursiveRNFS(fs, entry.path)));
      } else {
        results.push(entry.path);
      }
    }
  } catch {
    // Directory doesn't exist or unreadable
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
