import type { StorageAdapter } from "../../types.js";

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
 * Recommended storage adapter for React Native — backed by react-native-blob-util.
 *
 * Uses `ascii` encoding (raw byte arrays) instead of base64, avoiding the
 * 33% memory inflation and encode/decode CPU cost of base64 on every read/write.
 *
 * For files larger than {@link CHUNK_SIZE}, writes are chunked via `appendFile`
 * to keep peak bridge transfer size bounded.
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
      const bytes = await this.fs.readFile(filePath, "ascii");
      return numberArrayToArrayBuffer(bytes);
    } catch {
      return null;
    }
  }

  async write(key: string, data: ArrayBuffer): Promise<void> {
    await this.ensureDir();
    const filePath = this.path(key);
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

/** 64 KB — keeps each bridge call's payload manageable */
const CHUNK_SIZE = 65_536;

function numberArrayToArrayBuffer(nums: number[]): ArrayBuffer {
  const bytes = new Uint8Array(nums.length);
  for (let i = 0; i < nums.length; i++) {
    bytes[i] = nums[i];
  }
  return bytes.buffer as ArrayBuffer;
}
