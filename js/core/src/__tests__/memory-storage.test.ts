import { describe, it, expect, beforeEach } from "vitest";
import { MemoryStorageAdapter } from "../storage/memory-storage.js";

describe("MemoryStorageAdapter", () => {
  let storage: MemoryStorageAdapter;

  beforeEach(() => {
    storage = new MemoryStorageAdapter();
  });

  it("reads null for non-existent keys", async () => {
    expect(await storage.read("missing")).toBeNull();
  });

  it("writes and reads data", async () => {
    const data = new TextEncoder().encode("hello").buffer as ArrayBuffer;
    await storage.write("key1", data);
    const result = await storage.read("key1");
    expect(result).not.toBeNull();
    expect(new TextDecoder().decode(result!)).toBe("hello");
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
    expect(await storage.read("key1")).toBeNull();
  });

  it("reports size of entries", async () => {
    expect(await storage.getSize("missing")).toBeNull();
    await storage.write("key1", new ArrayBuffer(42));
    expect(await storage.getSize("key1")).toBe(42);
  });

  it("lists keys with optional prefix", async () => {
    await storage.write("images/a.jpg", new ArrayBuffer(1));
    await storage.write("images/b.jpg", new ArrayBuffer(1));
    await storage.write("videos/c.mp4", new ArrayBuffer(1));

    const all = await storage.listCacheKeys();
    expect(all).toHaveLength(3);

    const images = await storage.listCacheKeys("images/");
    expect(images).toHaveLength(2);
    expect(images).toContain("images/a.jpg");
    expect(images).toContain("images/b.jpg");
  });

  it("calculates total size", async () => {
    await storage.write("a", new ArrayBuffer(100));
    await storage.write("b", new ArrayBuffer(200));
    expect(await storage.getTotalSize()).toBe(300);
  });

  it("clears all entries", async () => {
    await storage.write("a", new ArrayBuffer(1));
    await storage.write("b", new ArrayBuffer(1));
    storage.clear();
    expect(await storage.listCacheKeys()).toHaveLength(0);
    expect(await storage.getTotalSize()).toBe(0);
  });
});
