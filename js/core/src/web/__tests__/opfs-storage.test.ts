// @vitest-environment jsdom
import { describe, it, expect, beforeEach, vi } from "vitest";
import { OPFSStorageAdapter } from "../storage/opfs-storage.js";

/**
 * In-memory mock of the OPFS API surface used by OPFSStorageAdapter.
 * jsdom doesn't implement the File System Access API, so we simulate
 * FileSystemDirectoryHandle, FileSystemFileHandle, and related types.
 */
function createOPFSMock() {
  // Backing store: each directory holds its own children map, mirroring
  // real OPFS behaviour so the layout-aware adapter (`getDirectoryHandle`
  // chains for mirror/hashed layouts) actually exercises nested folders.
  // The flat `files` map is a debug helper that surfaces every leaf at its
  // joined path (`a/b/c.bin`) for tests that want to peek at everything.
  const files = new Map<string, ArrayBuffer>();

  class MockWritableFileStream {
    private buf: Uint8Array;
    private pos = 0;
    constructor(private file: MockFileHandle, keepExistingData: boolean) {
      const existing = keepExistingData ? file._getData() : null;
      this.buf = existing ? new Uint8Array(existing.slice(0)) : new Uint8Array(0);
    }

    async seek(offset: number) {
      this.pos = offset;
    }

    async write(data: ArrayBuffer | Uint8Array | Blob) {
      let incoming: Uint8Array;
      if (data instanceof Blob) {
        incoming = new Uint8Array(await data.arrayBuffer());
      } else if (ArrayBuffer.isView(data)) {
        incoming = new Uint8Array(
          data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength)
        );
      } else {
        incoming = new Uint8Array(data);
      }
      const end = this.pos + incoming.byteLength;
      if (end > this.buf.byteLength) {
        const grown = new Uint8Array(end);
        grown.set(this.buf, 0);
        this.buf = grown;
      }
      this.buf.set(incoming, this.pos);
      this.pos = end;
    }

    async close() {
      this.file._setData(this.buf.buffer as ArrayBuffer);
    }
  }

  class MockFileHandle {
    kind = "file" as const;
    private data: ArrayBuffer | null = null;

    constructor(public name: string, public path: string) {}

    _setData(d: ArrayBuffer): void {
      this.data = d;
      files.set(this.path, d);
    }

    _getData(): ArrayBuffer | null {
      return this.data;
    }

    async getFile(): Promise<File> {
      if (this.data == null) {
        throw new DOMException(
          "A requested file or directory could not be found at the time an operation was processed.",
          "NotFoundError"
        );
      }
      return new File([this.data], this.name);
    }

    async createWritable(options?: { keepExistingData?: boolean }) {
      return new MockWritableFileStream(this, options?.keepExistingData ?? false);
    }
  }

  class MockDirectoryHandle {
    kind = "directory" as const;
    private children = new Map<string, MockFileHandle | MockDirectoryHandle>();

    constructor(public name: string, public path: string) {}

    async getFileHandle(name: string, options?: { create?: boolean }) {
      const existing = this.children.get(name);
      if (existing && existing.kind === "file") return existing as MockFileHandle;
      if (existing) {
        throw new DOMException("Mismatched type", "TypeMismatchError");
      }
      if (!options?.create) {
        throw new DOMException(
          "A requested file or directory could not be found at the time an operation was processed.",
          "NotFoundError"
        );
      }
      const childPath = this.path ? `${this.path}/${name}` : name;
      const handle = new MockFileHandle(name, childPath);
      this.children.set(name, handle);
      return handle;
    }

    async getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<MockDirectoryHandle> {
      const existing = this.children.get(name);
      if (existing && existing.kind === "directory") return existing as MockDirectoryHandle;
      if (existing) {
        throw new DOMException("Mismatched type", "TypeMismatchError");
      }
      if (!options?.create) {
        throw new DOMException(
          "A requested file or directory could not be found at the time an operation was processed.",
          "NotFoundError"
        );
      }
      const childPath = this.path ? `${this.path}/${name}` : name;
      const handle = new MockDirectoryHandle(name, childPath);
      this.children.set(name, handle);
      return handle;
    }

    async removeEntry(name: string, _options?: { recursive?: boolean }) {
      const child = this.children.get(name);
      if (!child) {
        throw new DOMException(
          "A requested file or directory could not be found at the time an operation was processed.",
          "NotFoundError"
        );
      }
      if (child.kind === "file") files.delete((child as MockFileHandle).path);
      this.children.delete(name);
    }

    async *keys() {
      for (const cacheKey of this.children.keys()) yield cacheKey;
    }

    async *entries() {
      for (const [name, handle] of this.children) yield [name, handle] as const;
    }
  }

  const root = new MockDirectoryHandle("", "");

  // Install the mock on navigator.storage
  Object.defineProperty(navigator, "storage", {
    value: {
      getDirectory: vi.fn().mockResolvedValue(root),
      estimate: vi.fn().mockResolvedValue({ usage: 0, quota: 0 }),
      persist: vi.fn().mockResolvedValue(true),
      persisted: vi.fn().mockResolvedValue(false),
    },
    writable: true,
    configurable: true,
  });

  return { files, root };
}

describe("OPFSStorageAdapter", () => {
  let storage: OPFSStorageAdapter;
  let mock: ReturnType<typeof createOPFSMock>;

  beforeEach(() => {
    mock = createOPFSMock();
    storage = new OPFSStorageAdapter({
      directoryName: `test-${Date.now()}`,
    });
  });

  it("read returns null for missing key", async () => {
    const result = await storage.read("missing");
    expect(result).toBeNull();
  });

  it("write + read round-trips ArrayBuffer", async () => {
    const data = new TextEncoder().encode("hello world").buffer as ArrayBuffer;
    await storage.write("greeting", data);

    const result = await storage.read("greeting");
    expect(result).not.toBeNull();
    expect(new TextDecoder().decode(result!)).toBe("hello world");
  });

  it("exists returns false then true", async () => {
    expect(await storage.exists("key")).toBe(false);
    await storage.write("key", new ArrayBuffer(8));
    expect(await storage.exists("key")).toBe(true);
  });

  it("delete removes entry", async () => {
    await storage.write("key", new ArrayBuffer(8));
    expect(await storage.exists("key")).toBe(true);

    await storage.delete("key");
    expect(await storage.exists("key")).toBe(false);
    expect(await storage.read("key")).toBeNull();
  });

  it("delete on missing key is a no-op", async () => {
    await expect(storage.delete("nonexistent")).resolves.toBeUndefined();
  });

  it("getSize returns byte length", async () => {
    expect(await storage.getSize("missing")).toBeNull();

    const data = new ArrayBuffer(42);
    await storage.write("sized", data);
    expect(await storage.getSize("sized")).toBe(42);
  });

  it("listCacheKeys returns all string keys", async () => {
    await storage.write("alpha", new ArrayBuffer(1));
    await storage.write("beta", new ArrayBuffer(1));
    await storage.write("gamma", new ArrayBuffer(1));

    const cacheKeys = await storage.listCacheKeys();
    expect(cacheKeys).toContain("alpha");
    expect(cacheKeys).toContain("beta");
    expect(cacheKeys).toContain("gamma");
    expect(cacheKeys).toHaveLength(3);
  });

  it("listCacheKeys with prefix filters results", async () => {
    await storage.write("images/a.jpg", new ArrayBuffer(1));
    await storage.write("images/b.jpg", new ArrayBuffer(1));
    await storage.write("videos/c.mp4", new ArrayBuffer(1));

    const imageCacheKeys = await storage.listCacheKeys("images/");
    expect(imageCacheKeys).toHaveLength(2);
    expect(imageCacheKeys).toContain("images/a.jpg");
    expect(imageCacheKeys).toContain("images/b.jpg");
  });

  it("getTotalSize sums all entries", async () => {
    await storage.write("a", new ArrayBuffer(100));
    await storage.write("b", new ArrayBuffer(200));
    await storage.write("c", new ArrayBuffer(300));

    const total = await storage.getTotalSize();
    expect(total).toBe(600);
  });

  it("clear removes all entries", async () => {
    await storage.write("a", new ArrayBuffer(1));
    await storage.write("b", new ArrayBuffer(1));

    await storage.clear();

    expect(await storage.listCacheKeys()).toHaveLength(0);
    expect(await storage.exists("a")).toBe(false);
  });

  it("overwrite replaces existing data", async () => {
    await storage.write("key", new TextEncoder().encode("old").buffer as ArrayBuffer);
    await storage.write("key", new TextEncoder().encode("new").buffer as ArrayBuffer);

    const result = await storage.read("key");
    expect(new TextDecoder().decode(result!)).toBe("new");
  });

  it("handles binary data correctly", async () => {
    const bytes = new Uint8Array([0, 1, 2, 255, 254, 253]);
    await storage.write("binary", bytes.buffer as ArrayBuffer);

    const result = await storage.read("binary");
    const view = new Uint8Array(result!);
    expect(view).toEqual(bytes);
  });

  it("handles keys with special characters (URLs, colons, slashes)", async () => {
    // Mirror layout normalises keys: scheme is stripped, path segments
    // become real folders, special characters in segments are sanitised,
    // and everything past `?` is dropped from the visible key (it stays
    // part of the cache identity at the engine layer when
    // `includeQueryString` is enabled).
    //
    // Each tuple is `[input, expected listCacheKeys output]` - the input
    // round-trips for read/write/delete (transform is deterministic).
    const specialCacheKeys: Array<[string, string]> = [
      ["https://example.com/video.mp4", "example.com/video.mp4"],
      ["cache:key:with:colons", "cache_key_with_colons"],
      ["emoji-key-🎬", "emoji-key-🎬"],
      ["range:0-65536", "range_0-65536"],
    ];

    for (const [cacheKey] of specialCacheKeys) {
      await storage.write(cacheKey, new TextEncoder().encode(cacheKey).buffer as ArrayBuffer);
    }

    for (const [cacheKey] of specialCacheKeys) {
      const result = await storage.read(cacheKey);
      expect(result).not.toBeNull();
      expect(new TextDecoder().decode(result!)).toBe(cacheKey);
    }

    const allCacheKeys = await storage.listCacheKeys();
    expect(allCacheKeys).toHaveLength(specialCacheKeys.length);
    for (const [, listed] of specialCacheKeys) {
      expect(allCacheKeys).toContain(listed);
    }
  });

  it("handles empty ArrayBuffer", async () => {
    await storage.write("empty", new ArrayBuffer(0));

    const result = await storage.read("empty");
    expect(result).not.toBeNull();
    expect(result!.byteLength).toBe(0);
  });

  it("writeAt fills at an offset and preserves existing bytes", async () => {
    await storage.write("sparse", new Uint8Array([1, 2, 3, 4]).buffer as ArrayBuffer);
    await storage.writeAt("sparse", 6, new Uint8Array([9, 9]).buffer as ArrayBuffer);

    const full = new Uint8Array((await storage.read("sparse"))!);
    expect(full.byteLength).toBe(8);
    expect(Array.from(full)).toEqual([1, 2, 3, 4, 0, 0, 9, 9]);
  });

  it("writeAt grows a fresh file (sparse start)", async () => {
    await storage.writeAt("fresh", 4, new Uint8Array([7, 7, 7]).buffer as ArrayBuffer);
    const full = new Uint8Array((await storage.read("fresh"))!);
    expect(full.byteLength).toBe(7);
    expect(Array.from(full.subarray(4))).toEqual([7, 7, 7]);
  });

  it("readAt returns a slice and null for missing keys", async () => {
    await storage.write("data", new Uint8Array([10, 11, 12, 13, 14, 15]).buffer as ArrayBuffer);
    const slice = await storage.readAt("data", 2, 3);
    expect(Array.from(new Uint8Array(slice!))).toEqual([12, 13, 14]);
    expect(await storage.readAt("missing", 0, 4)).toBeNull();
  });

  it("handles large data", async () => {
    const size = 1024 * 1024; // 1 MB
    const data = new ArrayBuffer(size);
    new Uint8Array(data).fill(0xAB);

    await storage.write("large", data);

    const result = await storage.read("large");
    expect(result).not.toBeNull();
    expect(result!.byteLength).toBe(size);
    expect(new Uint8Array(result!)[0]).toBe(0xAB);
    expect(new Uint8Array(result!)[size - 1]).toBe(0xAB);
  });
});
