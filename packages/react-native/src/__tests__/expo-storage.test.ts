import { describe, it, expect, vi, beforeEach } from "vitest";
import { ExpoStorageAdapter } from "../storage/expo-storage.js";
import type { ExpoFS } from "../types.js";

/**
 * Mock expo-file-system — in-memory simulation of the Expo filesystem API.
 */
function createMockExpoFS(): ExpoFS {
  const files = new Map<string, { content: string; size: number }>();

  return {
    cacheDirectory: "file:///data/caches/",
    documentDirectory: "file:///data/documents/",

    async readAsStringAsync(uri: string, _options?: { encoding: string }): Promise<string> {
      const file = files.get(uri);
      if (!file) throw new Error(`File not found: ${uri}`);
      return file.content;
    },

    async writeAsStringAsync(uri: string, content: string, _options?: { encoding: string }): Promise<void> {
      files.set(uri, { content, size: atob(content).length });
    },

    async deleteAsync(uri: string, _options?: { idempotent?: boolean }): Promise<void> {
      files.delete(uri);
    },

    async getInfoAsync(uri: string): Promise<{
      exists: boolean; size?: number; isDirectory?: boolean; uri: string;
    }> {
      const file = files.get(uri);
      if (file) {
        return { exists: true, size: file.size, isDirectory: false, uri };
      }
      // Check if it's a directory prefix
      for (const key of files.keys()) {
        if (key.startsWith(uri + "/") || key.startsWith(uri)) {
          return { exists: true, size: 0, isDirectory: true, uri };
        }
      }
      return { exists: false, uri };
    },

    async makeDirectoryAsync(_uri: string, _options?: { intermediates?: boolean }): Promise<void> {
      // No-op in mock
    },

    async readDirectoryAsync(uri: string): Promise<string[]> {
      const prefix = uri.endsWith("/") ? uri : uri + "/";
      const names = new Set<string>();

      for (const key of files.keys()) {
        if (!key.startsWith(prefix)) continue;
        const rest = key.slice(prefix.length);
        const firstSlash = rest.indexOf("/");
        if (firstSlash === -1) {
          names.add(rest);
        } else {
          names.add(rest.slice(0, firstSlash));
        }
      }

      return Array.from(names);
    },
  };
}

describe("ExpoStorageAdapter", () => {
  let mockFS: ExpoFS;
  let storage: ExpoStorageAdapter;

  beforeEach(() => {
    mockFS = createMockExpoFS();
    storage = new ExpoStorageAdapter({ fs: mockFS, location: "cache" });
  });

  it("reads null for non-existent keys", async () => {
    expect(await storage.read("missing")).toBeNull();
  });

  it("writes and reads data", async () => {
    const data = new TextEncoder().encode("expo data").buffer as ArrayBuffer;
    await storage.write("key1", data);

    const result = await storage.read("key1");
    expect(result).not.toBeNull();
    expect(new TextDecoder().decode(result!)).toBe("expo data");
  });

  it("checks existence", async () => {
    expect(await storage.exists("key1")).toBe(false);
    const data = new TextEncoder().encode("x").buffer as ArrayBuffer;
    await storage.write("key1", data);
    expect(await storage.exists("key1")).toBe(true);
  });

  it("deletes entries", async () => {
    const data = new TextEncoder().encode("x").buffer as ArrayBuffer;
    await storage.write("key1", data);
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
    expect(storage.getBaseDir()).toBe("file:///data/caches/media-cache");
  });

  it("uses documents directory when configured", () => {
    const docStorage = new ExpoStorageAdapter({
      fs: mockFS,
      location: "documents",
    });
    expect(docStorage.getBaseDir()).toBe("file:///data/documents/media-cache");
  });

  it("supports custom subdirectory", () => {
    const custom = new ExpoStorageAdapter({
      fs: mockFS,
      location: "cache",
      subdir: "my-cache",
    });
    expect(custom.getBaseDir()).toBe("file:///data/caches/my-cache");
  });

  it("throws when directory not available", () => {
    const noDir: ExpoFS = { ...mockFS, cacheDirectory: null, documentDirectory: null };
    expect(() => new ExpoStorageAdapter({ fs: noDir })).toThrow(
      "directory not available"
    );
  });
});
