// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { describe, it, expect, beforeEach } from "vitest";
import { IndexedDBStorageAdapter } from "../storage/indexeddb-storage.js";

describe("IndexedDBStorageAdapter", () => {
  let storage: IndexedDBStorageAdapter;

  beforeEach(() => {
    storage = new IndexedDBStorageAdapter({
      dbName: `test-db-${Date.now()}-${Math.random()}`,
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
});
