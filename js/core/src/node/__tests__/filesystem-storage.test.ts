import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FilesystemStorageAdapter } from "../filesystem-storage.js";

describe("FilesystemStorageAdapter", () => {
  let tempDir: string;
  let storage: FilesystemStorageAdapter;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "media-cache-test-"));
    storage = new FilesystemStorageAdapter({ directory: tempDir });
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it("reads null for non-existent keys", async () => {
    expect(await storage.read("missing")).toBeNull();
  });

  it("writes and reads data", async () => {
    const data = new TextEncoder().encode("hello cache").buffer as ArrayBuffer;
    await storage.write("test-key", data);

    const result = await storage.read("test-key");
    expect(result).not.toBeNull();
    expect(new TextDecoder().decode(result!)).toBe("hello cache");
  });

  it("checks existence", async () => {
    expect(await storage.exists("test-key")).toBe(false);
    await storage.write("test-key", new ArrayBuffer(0));
    expect(await storage.exists("test-key")).toBe(true);
  });

  it("deletes entries", async () => {
    await storage.write("test-key", new ArrayBuffer(10));
    await storage.delete("test-key");
    expect(await storage.exists("test-key")).toBe(false);
  });

  it("delete of non-existent key does not throw", async () => {
    await expect(storage.delete("ghost")).resolves.toBeUndefined();
  });

  it("reports size of entries", async () => {
    expect(await storage.getSize("missing")).toBeNull();
    await storage.write("test-key", new ArrayBuffer(42));
    expect(await storage.getSize("test-key")).toBe(42);
  });

  it("handles URL-like keys by sanitizing", async () => {
    const data = new TextEncoder().encode("image-data").buffer as ArrayBuffer;
    await storage.write("https://cdn.example.com/images/hero.jpg", data);

    const result = await storage.read("https://cdn.example.com/images/hero.jpg");
    expect(result).not.toBeNull();
    expect(new TextDecoder().decode(result!)).toBe("image-data");
  });

  it("lists keys", async () => {
    await storage.write("a.jpg", new ArrayBuffer(1));
    await storage.write("b.jpg", new ArrayBuffer(1));

    const cacheKeys = await storage.listCacheKeys();
    expect(cacheKeys).toHaveLength(2);
    expect(cacheKeys).toContain("a.jpg");
    expect(cacheKeys).toContain("b.jpg");
  });

  it("lists keys with prefix filter", async () => {
    await storage.write("images/a.jpg", new ArrayBuffer(1));
    await storage.write("images/b.jpg", new ArrayBuffer(1));
    await storage.write("videos/c.mp4", new ArrayBuffer(1));

    const images = await storage.listCacheKeys("images/");
    expect(images).toHaveLength(2);
  });

  it("calculates total size", async () => {
    await storage.write("a", new ArrayBuffer(100));
    await storage.write("b", new ArrayBuffer(200));
    expect(await storage.getTotalSize()).toBe(300);
  });
});
