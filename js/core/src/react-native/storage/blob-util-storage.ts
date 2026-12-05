import type {
  StorageAdapter,
  DownloadToStorageInit,
  DownloadToStorageResult,
} from "../../types.js";
import { asError } from "../../errors.js";
import { silentLog, type Log } from "../../logging/index.js";

/** Task returned by `ReactNativeBlobUtil.config({...}).fetch(...)`. */
export interface BlobUtilFetchTask extends Promise<BlobUtilFetchResponse> {
  /** Subscribe to download byte-progress. */
  progress(handler: (received: string | number, total: string | number) => void): BlobUtilFetchTask;
  /** Abort the in-flight download. */
  cancel(): void;
}

export interface BlobUtilFetchResponse {
  /** Response metadata: `{ status, headers, ... }`. */
  info(): { status: number; headers: Record<string, string> };
}

/**
 * Minimal interface for react-native-blob-util.
 * Accepts only what we use, so consumers aren't locked to a specific version.
 */
export interface BlobUtil {
  fs: {
    dirs: {
      CacheDir: string;
      DocumentDir: string;
    };
    writeFile(path: string, data: number[], encoding: "ascii"): Promise<void>;
    readFile(path: string, encoding: "ascii"): Promise<number[]>;
    appendFile(path: string, data: number[], encoding: "ascii"): Promise<number>;
    unlink(path: string): Promise<void>;
    /** Move/rename a file (used to commit a staged download onto its final key). */
    mv(from: string, to: string): Promise<void>;
    exists(path: string): Promise<boolean>;
    stat(path: string): Promise<{ size: number; type: "file" | "directory" }>;
    ls(path: string): Promise<string[]>;
    mkdir(path: string): Promise<void>;
    isDir(path: string): Promise<boolean>;
  };
  /** Configure a fetch that streams the response body straight to `path`. */
  config(options: { path: string }): {
    fetch(method: string, url: string, headers?: Record<string, string>): BlobUtilFetchTask;
  };
}

export type BlobUtilStorageLocation = "cache" | "documents";

export interface BlobUtilStorageConfig {
  blobUtil: BlobUtil;
  location?: BlobUtilStorageLocation;
  subdir?: string;
}

/**
 * Recommended storage adapter for React Native - backed by react-native-blob-util.
 *
 * Uses `ascii` encoding (raw byte arrays) instead of base64, avoiding the
 * 33% memory inflation and encode/decode CPU cost of base64 on every read/write.
 *
 * For files larger than `CHUNK_SIZE` (64 KiB), writes are chunked via `appendFile`
 * to keep peak bridge transfer size bounded.
 */
export class BlobUtilStorageAdapter implements StorageAdapter {
  private log: Log = silentLog;

  /** @internal */
  _attachLog(log: Log): void {
    this.log = log.child({ plugin: "react-native-blob-util" });
  }

  private fs: BlobUtil["fs"];
  private blobUtil: BlobUtil;
  private baseDir: string;
  private initializing?: Promise<void>;

  constructor(config: BlobUtilStorageConfig) {
    this.blobUtil = config.blobUtil;
    this.fs = config.blobUtil.fs;
    const root = config.location === "documents"
      ? this.fs.dirs.DocumentDir
      : this.fs.dirs.CacheDir;
    this.baseDir = config.subdir ? `${root}/${config.subdir}` : `${root}/media-cache`;
  }

  /**
   * Memoised rather than flag-guarded: every public method awaits this, so the
   * first burst of concurrent operations would otherwise all observe the
   * directory missing and race to create it, and blob-util's `mkdir` rejects
   * on an existing folder. Callers share one in-flight attempt; a failed one is
   * discarded so the next call can retry.
   */
  private ensureDir(): Promise<void> {
    if (!this.initializing) {
      this.initializing = (async () => {
        if (!(await this.fs.exists(this.baseDir))) {
          await this.fs.mkdir(this.baseDir);
        }
      })().catch((err) => {
        this.initializing = undefined;
        throw err;
      });
    }
    return this.initializing;
  }

  private path(cacheKey: string): string {
    return `${this.baseDir}/${encodeURIComponent(cacheKey)}`;
  }

  async read(cacheKey: string): Promise<ArrayBuffer | null> {
    await this.ensureDir();
    const filePath = this.path(cacheKey);
    try {
      const exists = await this.fs.exists(filePath);
      if (!exists) return null;
      const bytes = await this.fs.readFile(filePath, "ascii");
      return numberArrayToArrayBuffer(bytes);
    } catch (err) {
      // We checked the file exists, so this is a real read failure: the entry is
      // effectively lost and will be fetched again.
      this.log.warn("storage.read_failed", {
        reason: "read-file",
        cacheKey: cacheKey,
        path: filePath,
        error: asError(err),
      });
      return null;
    }
  }

  async write(cacheKey: string, data: ArrayBuffer): Promise<void> {
    await this.ensureDir();
    const filePath = this.path(cacheKey);
    const bytes = new Uint8Array(data);

    if (bytes.length <= CHUNK_SIZE) {
      await this.fs.writeFile(filePath, Array.from(bytes), "ascii");
      return;
    }

    // Chunked write: first chunk creates the file, subsequent chunks append.
    // Keeps peak bridge transfer size bounded.
    let offset = 0;
    let first = true;
    while (offset < bytes.length) {
      const end = Math.min(offset + CHUNK_SIZE, bytes.length);
      const chunk = Array.from(bytes.subarray(offset, end));
      if (first) {
        await this.fs.writeFile(filePath, chunk, "ascii");
        first = false;
      } else {
        await this.fs.appendFile(filePath, chunk, "ascii");
      }
      offset = end;
    }
  }

  async delete(cacheKey: string): Promise<void> {
    await this.ensureDir();
    try {
      await this.fs.unlink(this.path(cacheKey));
    } catch (err) {
      // Usually the file was already gone, which is indistinguishable here
      // without an extra stat - so this stays below the default level.
      this.log.debug("storage.delete_failed", {
        reason: "unlink",
        cacheKey: cacheKey,
        error: asError(err),
      });
    }
  }

  async move(srcKey: string, destKey: string): Promise<void> {
    await this.ensureDir();
    const from = this.path(srcKey);
    const to = this.path(destKey);

    // `mv` won't overwrite an existing destination - clear it first so the
    // commit atomically replaces any prior cached file.
    try {
      if (await this.fs.exists(to)) await this.fs.unlink(to);
    } catch {
      // best-effort
    }
    await this.fs.mv(from, to);
  }

  async exists(cacheKey: string): Promise<boolean> {
    await this.ensureDir();
    return this.fs.exists(this.path(cacheKey));
  }

  async getSize(cacheKey: string): Promise<number | null> {
    await this.ensureDir();
    try {
      const exists = await this.fs.exists(this.path(cacheKey));
      if (!exists) return null;
      const stat = await this.fs.stat(this.path(cacheKey));
      return stat.size;
    } catch (err) {
      this.log.warn("storage.read_failed", {
        reason: "stat-size",
        cacheKey: cacheKey,
        error: asError(err),
      });
      return null;
    }
  }

  async listCacheKeys(): Promise<string[]> {
    await this.ensureDir();
    try {
      const files = await this.fs.ls(this.baseDir);
      return files.map((name) => decodeURIComponent(name));
    } catch (err) {
      this.log.warn("storage.read_failed", {
        reason: "list-keys",
        path: this.baseDir,
        error: asError(err),
        message: "the cache will appear empty to eviction and index sync",
      });
      return [];
    }
  }

  async getTotalSize(): Promise<number> {
    await this.ensureDir();
    try {
      const files = await this.fs.ls(this.baseDir);
      let total = 0;
      for (const name of files) {
        try {
          const stat = await this.fs.stat(`${this.baseDir}/${name}`);
          total += stat.size;
        } catch (err) {
          // One unreadable file only skews the total slightly.
          this.log.trace("storage.read_failed", {
            reason: "stat-during-total",
            path: `${this.baseDir}/${name}`,
            error: asError(err),
          });
        }
      }
      return total;
    } catch (err) {
      // Reporting zero makes an over-budget cache look empty, so eviction will
      // never run - worse than the error itself.
      this.log.warn("storage.read_failed", {
        reason: "total-size",
        path: this.baseDir,
        error: asError(err),
        message: "reporting 0 bytes used, which suppresses eviction",
      });
      return 0;
    }
  }

  getFilePath(cacheKey: string): string {
    return this.path(cacheKey);
  }

  /**
   * Native fetch-to-disk - streams the response body straight to the cache
   * file via `ReactNativeBlobUtil.config({ path }).fetch`, so the payload
   * never enters the JS heap or crosses the bridge. The flat key layout means
   * no parent directories beyond `baseDir` need creating.
   */
  async downloadToStorage(
    cacheKey: string,
    url: string,
    init: DownloadToStorageInit
  ): Promise<DownloadToStorageResult> {
    await this.ensureDir();
    const dest = this.path(cacheKey);

    const task = this.blobUtil.config({ path: dest }).fetch("GET", url, init.headers);

    if (init.onProgress) {
      task.progress((received, total) => {
        const r = typeof received === "string" ? parseInt(received, 10) : received;
        const t = typeof total === "string" ? parseInt(total, 10) : total;
        init.onProgress!(r, t > 0 ? t : null);
      });
    }

    // Wire abort → task.cancel().
    const onAbort = () => { try { task.cancel(); } catch { /* */ } };
    init.signal?.addEventListener("abort", onAbort, { once: true });

    try {
      const res = await task;
      const info = res.info();
      const size = (await this.getSize(cacheKey)) ?? 0;
      return { size, status: info.status, headers: normalizeHeaders(info.headers) };
    } finally {
      init.signal?.removeEventListener("abort", onAbort);
    }
  }
}

/** 64 KB - keeps each bridge call's payload manageable */
const CHUNK_SIZE = 65_536;

/** Lower-case header names so the engine's case-insensitive lookups work. */
function normalizeHeaders(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k in headers) out[k.toLowerCase()] = headers[k];
  return out;
}

function numberArrayToArrayBuffer(nums: number[]): ArrayBuffer {
  const bytes = new Uint8Array(nums.length);
  for (let i = 0; i < nums.length; i++) {
    bytes[i] = nums[i];
  }
  return bytes.buffer as ArrayBuffer;
}
