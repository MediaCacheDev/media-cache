// @vitest-environment jsdom
import { describe, it, expect, beforeEach, vi } from "vitest";
import { OPFSStorageAdapter } from "../storage/opfs-storage.js";

/**
 * In-memory mock of the OPFS API surface used by OPFSStorageAdapter.
 * jsdom doesn't implement the File System Access API, so we simulate
 * FileSystemDirectoryHandle, FileSystemFileHandle, and related types.
 */
function createOPFSMock() {
  const files = new Map<string, ArrayBuffer>();

  class MockWritableFileStream {
    private _name: string;
    private _data: ArrayBuffer | null = null;

    constructor(name: string) {
      this._name = name;
    }

    async write(data: ArrayBuffer | Uint8Array | Blob) {
      if (data instanceof Blob) {
        this._data = await data.arrayBuffer();
      } else if (ArrayBuffer.isView(data)) {
        this._data = data.buffer.slice(
          data.byteOffset,
          data.byteOffset + data.byteLength
        ) as ArrayBuffer;
      } else {
        this._data = data;
      }
    }

    async close() {
      if (this._data !== null) {
        files.set(this._name, this._data);
      }
    }
  }

  class MockFileHandle {
    kind = "file" as const;

    constructor(public name: string) {}

    async getFile() {
      const data = files.get(this.name);
      if (!data) {
        throw new DOMException(
          "A requested file or directory could not be found at the time an operation was processed.",
          "NotFoundError"
        );
      }
      return new File([data], this.name);
    }

    async createWritable() {
      return new MockWritableFileStream(this.name);
    }
  }

  class MockDirectoryHandle {
    kind = "directory" as const;

    async getFileHandle(name: string, options?: { create?: boolean }) {
      if (!files.has(name) && !options?.create) {
        throw new DOMException(
          "A requested file or directory could not be found at the time an operation was processed.",
          "NotFoundError"
        );
      }
      if (options?.create && !files.has(name)) {
        // Don't write yet — the writable stream will do that on close
      }
      return new MockFileHandle(name);
    }

    async getDirectoryHandle(_name: string, _options?: { create?: boolean }) {
      return this;
    }

    async removeEntry(name: string) {
      if (!files.has(name)) {
        throw new DOMException(
          "A requested file or directory could not be found at the time an operation was processed.",
          "NotFoundError"
        );
      }
      files.delete(name);
    }

    async *keys() {
      for (const key of files.keys()) {
        yield key;
      }
    }

    async *entries() {
      for (const [name] of files) {
        yield [name, new MockFileHandle(name)] as const;
      }
    }
  }

  const root = new MockDirectoryHandle();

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

  it("listKeys returns all string keys", async () => {
    await storage.write("alpha", new ArrayBuffer(1));
    await storage.write("beta", new ArrayBuffer(1));
    await storage.write("gamma", new ArrayBuffer(1));

    const keys = await storage.listKeys();
    expect(keys).toContain("alpha");
    expect(keys).toContain("beta");
    expect(keys).toContain("gamma");
    expect(keys).toHaveLength(3);
  });

  it("listKeys with prefix filters results", async () => {
    await storage.write("images/a.jpg", new ArrayBuffer(1));
    await storage.write("images/b.jpg", new ArrayBuffer(1));
    await storage.write("videos/c.mp4", new ArrayBuffer(1));

    const imageKeys = await storage.listKeys("images/");
    expect(imageKeys).toHaveLength(2);
    expect(imageKeys).toContain("images/a.jpg");
    expect(imageKeys).toContain("images/b.jpg");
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

    expect(await storage.listKeys()).toHaveLength(0);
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
    const specialKeys = [
      "https://example.com/video.mp4",
      "cache:key:with:colons",
      "path/to/file?query=1&other=2",
      "emoji-key-🎬",
      "range:0-65536",
    ];

    for (const key of specialKeys) {
      await storage.write(key, new TextEncoder().encode(key).buffer as ArrayBuffer);
    }

    for (const key of specialKeys) {
      const result = await storage.read(key);
      expect(result).not.toBeNull();
      expect(new TextDecoder().decode(result!)).toBe(key);
    }

    const allKeys = await storage.listKeys();
    expect(allKeys).toHaveLength(specialKeys.length);
    for (const key of specialKeys) {
      expect(allKeys).toContain(key);
    }
  });

  it("handles empty ArrayBuffer", async () => {
    await storage.write("empty", new ArrayBuffer(0));

    const result = await storage.read("empty");
    expect(result).not.toBeNull();
    expect(result!.byteLength).toBe(0);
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
