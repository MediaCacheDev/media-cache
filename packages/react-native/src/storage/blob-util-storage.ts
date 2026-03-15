import type { StorageAdapter } from "media-cache-core";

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
    writeFile(path: string, data: string, encoding: "base64"): Promise<void>;
    readFile(path: string, encoding: "base64"): Promise<string>;
    unlink(path: string): Promise<void>;
    exists(path: string): Promise<boolean>;
    stat(path: string): Promise<{ size: number; type: "file" | "directory" }>;
    ls(path: string): Promise<string[]>;
    mkdir(path: string): Promise<void>;
    isDir(path: string): Promise<boolean>;
  };
}

export type BlobUtilStorageLocation = "cache" | "documents";

export interface BlobUtilStorageConfig {
  blobUtil: BlobUtil;
  location?: BlobUtilStorageLocation;
  subdir?: string;
}

/**
 * Storage adapter backed by react-native-blob-util.
 *
 * Usage:
 * ```ts
 * import ReactNativeBlobUtil from "react-native-blob-util";
 * const storage = new BlobUtilStorageAdapter({
 *   blobUtil: ReactNativeBlobUtil,
 *   location: "cache",
 * });
 * ```
 */
export class BlobUtilStorageAdapter implements StorageAdapter {
  private fs: BlobUtil["fs"];
  private baseDir: string;
  private initialized = false;

  constructor(config: BlobUtilStorageConfig) {
    this.fs = config.blobUtil.fs;
    const root = config.location === "documents"
      ? this.fs.dirs.DocumentDir
      : this.fs.dirs.CacheDir;
    this.baseDir = config.subdir ? `${root}/${config.subdir}` : `${root}/media-cache`;
  }

  private async ensureDir(): Promise<void> {
    if (this.initialized) return;
    const exists = await this.fs.exists(this.baseDir);
    if (!exists) {
      await this.fs.mkdir(this.baseDir);
    }
    this.initialized = true;
  }

  private path(key: string): string {
    return `${this.baseDir}/${encodeURIComponent(key)}`;
  }

  async read(key: string): Promise<ArrayBuffer | null> {
    await this.ensureDir();
    const filePath = this.path(key);
    try {
      const exists = await this.fs.exists(filePath);
      if (!exists) return null;
      const base64 = await this.fs.readFile(filePath, "base64");
      return base64ToArrayBuffer(base64);
    } catch {
      return null;
    }
  }

  async write(key: string, data: ArrayBuffer): Promise<void> {
    await this.ensureDir();
    const base64 = arrayBufferToBase64(data);
    await this.fs.writeFile(this.path(key), base64, "base64");
  }

  async delete(key: string): Promise<void> {
    await this.ensureDir();
    try {
      await this.fs.unlink(this.path(key));
    } catch {
      // File may not exist
    }
  }

  async exists(key: string): Promise<boolean> {
    await this.ensureDir();
    return this.fs.exists(this.path(key));
  }

  async getSize(key: string): Promise<number | null> {
    await this.ensureDir();
    try {
      const exists = await this.fs.exists(this.path(key));
      if (!exists) return null;
      const stat = await this.fs.stat(this.path(key));
      return stat.size;
    } catch {
      return null;
    }
  }

  async listKeys(): Promise<string[]> {
    await this.ensureDir();
    try {
      const files = await this.fs.ls(this.baseDir);
      return files.map((name) => decodeURIComponent(name));
    } catch {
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
        } catch {
          // Skip inaccessible files
        }
      }
      return total;
    } catch {
      return 0;
    }
  }
}

// ─── Base64 Helpers ──────────────────────────────────────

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
