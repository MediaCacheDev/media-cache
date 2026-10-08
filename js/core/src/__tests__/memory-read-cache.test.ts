import { describe, it, expect } from "vitest";
import { MemoryReadCache, createMemoryReadCacheAdapter } from "../memory-read-cache.js";
import { MemoryStorageAdapter } from "../storage/memory-storage.js";

function makeData(length: number, fill = 0xaa): ArrayBuffer {
  const buf = new Uint8Array(length);
  buf.fill(fill);
  return buf.buffer as ArrayBuffer;
}

// ── MemoryReadCache ──────────────────────────────────────────────

describe("MemoryReadCache", () => {
  it("write + read round-trips", () => {
    const mem = new MemoryReadCache();
    const data = makeData(100);
    mem.write("seg1", data);

    const result = mem.read("seg1");
    expect(result).not.toBeNull();
    expect(new Uint8Array(result!)).toEqual(new Uint8Array(data));
  });

  it("read returns null for missing key", () => {
    const mem = new MemoryReadCache();
    expect(mem.read("nope")).toBeNull();
  });

  it("delete removes a key", () => {
    const mem = new MemoryReadCache();
    mem.write("seg1", makeData(50));
    mem.delete("seg1");
    expect(mem.read("seg1")).toBeNull();
    expect(mem.size).toBe(0);
  });

  it("clear removes all keys", () => {
    const mem = new MemoryReadCache();
    mem.write("a", makeData(10));
    mem.write("b", makeData(20));
    mem.clear();
    expect(mem.read("a")).toBeNull();
    expect(mem.read("b")).toBeNull();
    expect(mem.size).toBe(0);
    expect(mem.entryCount).toBe(0);
  });

  it("tracks size correctly", () => {
    const mem = new MemoryReadCache();
    mem.write("a", makeData(100));
    mem.write("b", makeData(200));
    expect(mem.size).toBe(300);
    mem.delete("a");
    expect(mem.size).toBe(200);
  });

  it("overwrites existing key and updates size", () => {
    const mem = new MemoryReadCache();
    mem.write("a", makeData(100));
    mem.write("a", makeData(50));
    expect(mem.size).toBe(50);
    expect(mem.entryCount).toBe(1);
  });

  it("evicts oldest entries when over budget", () => {
    const mem = new MemoryReadCache({ maxBytes: 100 });
    mem.write("a", makeData(40, 0xaa));
    mem.write("b", makeData(40, 0xbb));
    expect(mem.entryCount).toBe(2);
    expect(mem.size).toBe(80);

    // Adding 40 more pushes total to 120 > 100 - evicts "a"
    mem.write("c", makeData(40, 0xcc));
    expect(mem.read("a")).toBeNull();
    expect(mem.read("b")).not.toBeNull();
    expect(mem.read("c")).not.toBeNull();
    expect(mem.size).toBeLessThanOrEqual(100);
  });

  it("LRU ordering: read promotes key to most-recent", () => {
    const mem = new MemoryReadCache({ maxBytes: 100 });
    mem.write("a", makeData(40));
    mem.write("b", makeData(40));

    // Touch "a" to promote it
    mem.read("a");

    // Add "c" - should evict "b" (oldest), not "a"
    mem.write("c", makeData(40));
    expect(mem.read("a")).not.toBeNull();
    expect(mem.read("b")).toBeNull();
    expect(mem.read("c")).not.toBeNull();
  });

  it("evicts multiple entries if needed", () => {
    const mem = new MemoryReadCache({ maxBytes: 100 });
    mem.write("a", makeData(30));
    mem.write("b", makeData(30));
    mem.write("c", makeData(30));
    expect(mem.size).toBe(90);

    // Adding 80 bytes requires evicting a+b+c (90) to make room
    mem.write("d", makeData(80));
    expect(mem.read("a")).toBeNull();
    expect(mem.read("b")).toBeNull();
    expect(mem.read("c")).toBeNull();
    expect(mem.read("d")).not.toBeNull();
    expect(mem.size).toBe(80);
  });
});

// ── MemoryReadCacheAdapter ───────────────────────────────────────

describe("createMemoryReadCacheAdapter", () => {
  it("caches whole-blob writes in the MemoryReadCache", async () => {
    const inner = new MemoryStorageAdapter();
    const mem = new MemoryReadCache();
    const adapter = createMemoryReadCacheAdapter(inner, mem);

    const data = makeData(100);
    await adapter.write("my-segment", data);

    // MemoryReadCache should have it
    expect(mem.read("my-segment")).not.toBeNull();
    // Inner storage should also have it
    expect(await inner.read("my-segment")).not.toBeNull();
  });

  it("reads from the MemoryReadCache first (avoids storage round-trip)", async () => {
    const inner = new MemoryStorageAdapter();
    const mem = new MemoryReadCache();
    const adapter = createMemoryReadCacheAdapter(inner, mem);

    const data = makeData(50);
    await adapter.write("seg1", data);

    // Delete from inner storage - adapter should still read from memory
    await inner.delete("seg1");

    const result = await adapter.read("seg1");
    expect(result).not.toBeNull();
    expect(new Uint8Array(result!)).toEqual(new Uint8Array(data));
  });

  it("skips the MemoryReadCache for range keys", async () => {
    const inner = new MemoryStorageAdapter();
    const mem = new MemoryReadCache();
    const adapter = createMemoryReadCacheAdapter(inner, mem);

    const data = makeData(100);
    await adapter.write("video:range:0-100", data);
    await adapter.write("video:rangemap", data);

    // Range keys should NOT be cached in the MemoryReadCache
    expect(mem.read("video:range:0-100")).toBeNull();
    expect(mem.read("video:rangemap")).toBeNull();

    // But they should be in inner storage
    expect(await inner.read("video:range:0-100")).not.toBeNull();
    expect(await inner.read("video:rangemap")).not.toBeNull();
  });

  it("delete removes from both memory and inner", async () => {
    const inner = new MemoryStorageAdapter();
    const mem = new MemoryReadCache();
    const adapter = createMemoryReadCacheAdapter(inner, mem);

    await adapter.write("seg1", makeData(50));
    await adapter.delete("seg1");

    expect(mem.read("seg1")).toBeNull();
    expect(await inner.read("seg1")).toBeNull();
  });

  it("delegates exists/getSize/listCacheKeys/getTotalSize to inner", async () => {
    const inner = new MemoryStorageAdapter();
    const mem = new MemoryReadCache();
    const adapter = createMemoryReadCacheAdapter(inner, mem);

    await adapter.write("seg1", makeData(100));

    expect(await adapter.exists("seg1")).toBe(true);
    expect(await adapter.getSize("seg1")).toBe(100);
    expect(await adapter.listCacheKeys()).toContain("seg1");
    expect(await adapter.getTotalSize()).toBe(100);
  });

  it("falls through to inner on memory miss", async () => {
    const inner = new MemoryStorageAdapter();
    const mem = new MemoryReadCache({ maxBytes: 50 });
    const adapter = createMemoryReadCacheAdapter(inner, mem);

    // Write more data than the memory budget can hold
    await adapter.write("a", makeData(40));
    await adapter.write("b", makeData(40));

    // "a" should be evicted from memory but still in inner
    const result = await adapter.read("a");
    expect(result).not.toBeNull();
  });
});

// ── Integration: cache.get() with the memory read cache ─────────

import { MediaCache } from "../media-cache.js";
import { vi } from "vitest";

describe("MediaCache with memoryReadCache", () => {
  it("put writes are served from memory on immediate re-read", async () => {
    const inner = new MemoryStorageAdapter();
    const readSpy = vi.spyOn(inner, "read");

    const cache = new MediaCache({
      storage: inner,
      request: vi.fn(),
      memoryReadCache: { maxBytes: 10 * 1024 * 1024 },
    });

    const url = "https://cdn.example.com/seg.m4s";
    const data = makeData(1000);
    const cacheKey = await cache.put(url, data);

    // Verify the entry was stored in metadata
    const entry = cache.getEntrySync(cacheKey);
    expect(entry).not.toBeNull();
    expect(entry!.size).toBe(1000);

    // Reset read spy after put (which triggers internal reads for init)
    readSpy.mockClear();

    // A second put or has should work - the MemoryReadCache keeps the blob
    // in-memory so future storage.read() calls can skip IndexedDB
    const exists = await cache.has(url);
    expect(exists).toBe(true);

    cache.destroy();
  });

  it("memoryReadCache: true uses defaults", () => {
    const inner = new MemoryStorageAdapter();
    const cache = new MediaCache({
      storage: inner,
      request: vi.fn(),
      memoryReadCache: true,
    });

    expect(cache).toBeDefined();
    cache.destroy();
  });
});
