import { describe, it, expect, vi, beforeEach } from "vitest";
import { RNFSStorageAdapter } from "../storage/rnfs-storage.js";
import type { RNFS } from "../types.js";

/**
 * Mock react-native-fs — an in-memory simulation that fulfils the RNFS interface.
 * This lets us test the adapter without a React Native runtime.
 */
function createMockRNFS(): RNFS {
  const files = new Map<string, { content: string; size: number }>();

  return {
    CachesDirectoryPath: "/data/caches",
    DocumentDirectoryPath: "/data/documents",

    async readFile(path: string, _encoding: "base64"): Promise<string> {
      const file = files.get(path);
      if (!file) throw new Error(`ENOENT: ${path}`);
      return file.content;
    },

    async writeFile(path: string, content: string, _encoding: "base64"): Promise<void> {
      files.set(path, { content, size: atob(content).length });
    },

    async unlink(path: string): Promise<void> {
      files.delete(path);
    },

    async exists(path: string): Promise<boolean> {
      // Check exact path or if it's a "directory" (prefix of stored paths)
      if (files.has(path)) return true;
      for (const key of files.keys()) {
        if (key.startsWith(path + "/")) return true;
      }
      return false;
    },

    async stat(path: string): Promise<{ size: number; isDirectory(): boolean }> {
      const file = files.get(path);
      if (file) return { size: file.size, isDirectory: () => false };

      // Check if it's a directory
      for (const key of files.keys()) {
        if (key.startsWith(path + "/")) {
          return { size: 0, isDirectory: () => true };
        }
      }
      throw new Error(`ENOENT: ${path}`);
    },

    async readDir(path: string): Promise<Array<{
      path: string; name: string; isDirectory(): boolean; size: number;
    }>> {
      const entries = new Map<string, { path: string; name: string; isDir: boolean; size: number }>();
      const prefix = path.endsWith("/") ? path : path + "/";

      for (const [filePath, file] of files.entries()) {
        if (!filePath.startsWith(prefix)) continue;
        const rest = filePath.slice(prefix.length);
        const firstSlash = rest.indexOf("/");
        if (firstSlash === -1) {
          entries.set(rest, {
            path: filePath,
            name: rest,
            isDir: false,
            size: file.size,
          });
        } else {
          const dirName = rest.slice(0, firstSlash);
          if (!entries.has(dirName)) {
            entries.set(dirName, {
              path: prefix + dirName,
              name: dirName,
              isDir: true,
              size: 0,
            });
          }
        }
      }

      return Array.from(entries.values()).map((e) => ({
        path: e.path,
        name: e.name,
        isDirectory: () => e.isDir,
        size: e.size,
      }));
    },

    async mkdir(_path: string): Promise<void> {
      // No-op in our mock — directories are implicit
    },
  };
}

describe("RNFSStorageAdapter", () => {
  let mockFS: RNFS;
  let storage: RNFSStorageAdapter;

  beforeEach(() => {
    mockFS = createMockRNFS();
    storage = new RNFSStorageAdapter({ fs: mockFS, location: "cache" });
  });

  it("reads null for non-existent keys", async () => {
    expect(await storage.read("missing")).toBeNull();
  });

  it("writes and reads data", async () => {
    const data = new TextEncoder().encode("hello react native").buffer as ArrayBuffer;
    await storage.write("key1", data);

    const result = await storage.read("key1");
    expect(result).not.toBeNull();
    expect(new TextDecoder().decode(result!)).toBe("hello react native");
  });

  it("checks existence", async () => {
    expect(await storage.exists("key1")).toBe(false);
    await storage.write("key1", new ArrayBuffer(0));
    expect(await storage.exists("key1")).toBe(true);
  });

  it("deletes entries", async () => {
    await storage.write("key1", new ArrayBuffer(10));
    await storage.delete("key1");
    expect(await storage.exists("key1")).toBe(false);
  });

  it("reports size of entries", async () => {
    expect(await storage.getSize("missing")).toBeNull();
    const data = new TextEncoder().encode("12345").buffer as ArrayBuffer;
    await storage.write("key1", data);
    expect(await storage.getSize("key1")).toBe(5);
  });

  it("uses cache directory by default", () => {
    expect(storage.getBaseDir()).toBe("/data/caches/media-cache");
  });

  it("uses documents directory when configured", () => {
    const docStorage = new RNFSStorageAdapter({
      fs: mockFS,
      location: "documents",
    });
    expect(docStorage.getBaseDir()).toBe("/data/documents/media-cache");
  });

  it("supports custom subdirectory", () => {
    const customStorage = new RNFSStorageAdapter({
      fs: mockFS,
      location: "cache",
      subdir: "my-app-cache",
    });
    expect(customStorage.getBaseDir()).toBe("/data/caches/my-app-cache");
  });

  it("handles URL-like keys by sanitizing", async () => {
    const data = new TextEncoder().encode("image").buffer as ArrayBuffer;
    await storage.write("https://cdn.example.com/hero.jpg", data);

    const result = await storage.read("https://cdn.example.com/hero.jpg");
    expect(result).not.toBeNull();
    expect(new TextDecoder().decode(result!)).toBe("image");
  });

  it("returns file path for a key", () => {
    const path = storage.getFilePath("https://cdn.example.com/hero.jpg");
    expect(path).toContain("/data/caches/media-cache/");
    expect(path).toContain("cdn.example.com");
    expect(path).toContain("hero.jpg");
  });

  it("lists keys", async () => {
    await storage.write("a.jpg", new TextEncoder().encode("a").buffer as ArrayBuffer);
    await storage.write("b.jpg", new TextEncoder().encode("b").buffer as ArrayBuffer);

    const keys = await storage.listKeys();
    expect(keys).toHaveLength(2);
  });

  it("calculates total size", async () => {
    await storage.write("a", new TextEncoder().encode("aaa").buffer as ArrayBuffer);
    await storage.write("b", new TextEncoder().encode("bbbbb").buffer as ArrayBuffer);

    const total = await storage.getTotalSize();
    expect(total).toBe(8);
  });
});
