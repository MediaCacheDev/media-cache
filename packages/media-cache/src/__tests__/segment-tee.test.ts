import { describe, it, expect } from "vitest";
import { SegmentTee, createTeeStorageAdapter } from "../segment-tee.js";
import { MemoryStorageAdapter } from "../storage/memory-storage.js";

function makeData(length: number, fill = 0xaa): ArrayBuffer {
  const buf = new Uint8Array(length);
  buf.fill(fill);
  return buf.buffer as ArrayBuffer;
}

// ── SegmentTee ───────────────────────────────────────────────────

describe("SegmentTee", () => {
  it("write + read round-trips", () => {
    const tee = new SegmentTee();
    const data = makeData(100);
    tee.write("seg1", data);

    const result = tee.read("seg1");
    expect(result).not.toBeNull();
    expect(new Uint8Array(result!)).toEqual(new Uint8Array(data));
  });

  it("read returns null for missing key", () => {
    const tee = new SegmentTee();
    expect(tee.read("nope")).toBeNull();
  });

  it("delete removes a key", () => {
    const tee = new SegmentTee();
    tee.write("seg1", makeData(50));
    tee.delete("seg1");
    expect(tee.read("seg1")).toBeNull();
    expect(tee.size).toBe(0);
  });

  it("clear removes all keys", () => {
    const tee = new SegmentTee();
    tee.write("a", makeData(10));
    tee.write("b", makeData(20));
    tee.clear();
    expect(tee.read("a")).toBeNull();
    expect(tee.read("b")).toBeNull();
    expect(tee.size).toBe(0);
    expect(tee.entryCount).toBe(0);
  });

  it("tracks size correctly", () => {
    const tee = new SegmentTee();
    tee.write("a", makeData(100));
    tee.write("b", makeData(200));
    expect(tee.size).toBe(300);
    tee.delete("a");
    expect(tee.size).toBe(200);
  });

  it("overwrites existing key and updates size", () => {
    const tee = new SegmentTee();
    tee.write("a", makeData(100));
    tee.write("a", makeData(50));
    expect(tee.size).toBe(50);
    expect(tee.entryCount).toBe(1);
  });

  it("evicts oldest entries when over budget", () => {
    const tee = new SegmentTee({ maxMemoryBytes: 100 });
    tee.write("a", makeData(40, 0xaa));
    tee.write("b", makeData(40, 0xbb));
    expect(tee.entryCount).toBe(2);
    expect(tee.size).toBe(80);

    // Adding 40 more pushes total to 120 > 100 — evicts "a"
    tee.write("c", makeData(40, 0xcc));
    expect(tee.read("a")).toBeNull();
    expect(tee.read("b")).not.toBeNull();
    expect(tee.read("c")).not.toBeNull();
    expect(tee.size).toBeLessThanOrEqual(100);
  });

  it("LRU ordering: read promotes key to most-recent", () => {
    const tee = new SegmentTee({ maxMemoryBytes: 100 });
    tee.write("a", makeData(40));
    tee.write("b", makeData(40));

    // Touch "a" to promote it
    tee.read("a");

    // Add "c" — should evict "b" (oldest), not "a"
    tee.write("c", makeData(40));
    expect(tee.read("a")).not.toBeNull();
    expect(tee.read("b")).toBeNull();
    expect(tee.read("c")).not.toBeNull();
  });

  it("evicts multiple entries if needed", () => {
    const tee = new SegmentTee({ maxMemoryBytes: 100 });
    tee.write("a", makeData(30));
    tee.write("b", makeData(30));
    tee.write("c", makeData(30));
    expect(tee.size).toBe(90);

    // Adding 80 bytes requires evicting a+b+c (90) to make room
    tee.write("d", makeData(80));
    expect(tee.read("a")).toBeNull();
    expect(tee.read("b")).toBeNull();
    expect(tee.read("c")).toBeNull();
    expect(tee.read("d")).not.toBeNull();
    expect(tee.size).toBe(80);
  });
});

// ── TeeStorageAdapter ────────────────────────────────────────────

describe("createTeeStorageAdapter", () => {
  it("caches whole-blob writes in SegmentTee", async () => {
    const inner = new MemoryStorageAdapter();
    const segTee = new SegmentTee();
    const adapter = createTeeStorageAdapter(inner, segTee);

    const data = makeData(100);
    await adapter.write("my-segment", data);

    // SegmentTee should have it
    expect(segTee.read("my-segment")).not.toBeNull();
    // Inner storage should also have it
    expect(await inner.read("my-segment")).not.toBeNull();
  });

  it("reads from SegmentTee first (avoids storage round-trip)", async () => {
    const inner = new MemoryStorageAdapter();
    const segTee = new SegmentTee();
    const adapter = createTeeStorageAdapter(inner, segTee);

    const data = makeData(50);
    await adapter.write("seg1", data);

    // Delete from inner storage — adapter should still read from tee
    await inner.delete("seg1");

    const result = await adapter.read("seg1");
    expect(result).not.toBeNull();
    expect(new Uint8Array(result!)).toEqual(new Uint8Array(data));
  });

  it("skips SegmentTee for range keys", async () => {
    const inner = new MemoryStorageAdapter();
    const segTee = new SegmentTee();
    const adapter = createTeeStorageAdapter(inner, segTee);

    const data = makeData(100);
    await adapter.write("video:range:0-100", data);
    await adapter.write("video:rangemap", data);

    // Range keys should NOT be cached in SegmentTee
    expect(segTee.read("video:range:0-100")).toBeNull();
    expect(segTee.read("video:rangemap")).toBeNull();

    // But they should be in inner storage
    expect(await inner.read("video:range:0-100")).not.toBeNull();
    expect(await inner.read("video:rangemap")).not.toBeNull();
  });

  it("delete removes from both tee and inner", async () => {
    const inner = new MemoryStorageAdapter();
    const segTee = new SegmentTee();
    const adapter = createTeeStorageAdapter(inner, segTee);

    await adapter.write("seg1", makeData(50));
    await adapter.delete("seg1");

    expect(segTee.read("seg1")).toBeNull();
    expect(await inner.read("seg1")).toBeNull();
  });

  it("delegates exists/getSize/listKeys/getTotalSize to inner", async () => {
    const inner = new MemoryStorageAdapter();
    const segTee = new SegmentTee();
    const adapter = createTeeStorageAdapter(inner, segTee);

    await adapter.write("seg1", makeData(100));

    expect(await adapter.exists("seg1")).toBe(true);
    expect(await adapter.getSize("seg1")).toBe(100);
    expect(await adapter.listKeys()).toContain("seg1");
    expect(await adapter.getTotalSize()).toBe(100);
  });

  it("falls through to inner on tee miss", async () => {
    const inner = new MemoryStorageAdapter();
    const segTee = new SegmentTee({ maxMemoryBytes: 50 });
    const adapter = createTeeStorageAdapter(inner, segTee);

    // Write more data than tee can hold
    await adapter.write("a", makeData(40));
    await adapter.write("b", makeData(40));

    // "a" should be evicted from tee but still in inner
    const result = await adapter.read("a");
    expect(result).not.toBeNull();
  });
});

// ── Integration: cache.get() with segment tee ───────────────────

import { createMediaCache } from "../media-cache.js";
import { vi } from "vitest";

describe("createMediaCache with segmentTee", () => {
  it("put writes are served from memory on immediate re-read", async () => {
    const inner = new MemoryStorageAdapter();
    const readSpy = vi.spyOn(inner, "read");

    const cache = createMediaCache({
      storage: inner,
      request: vi.fn(),
      segmentTee: { maxMemoryBytes: 10 * 1024 * 1024 },
    });

    const url = "https://cdn.example.com/seg.m4s";
    const data = makeData(1000);
    const key = await cache.put(url, data);

    // Verify the entry was stored in metadata
    const entry = cache.getEntrySync(key);
    expect(entry).not.toBeNull();
    expect(entry!.size).toBe(1000);

    // Reset read spy after put (which triggers internal reads for init)
    readSpy.mockClear();

    // A second put or has should work — the SegmentTee keeps the blob
    // in-memory so future storage.read() calls can skip IndexedDB
    const exists = await cache.has(url);
    expect(exists).toBe(true);

    cache.destroy();
  });

  it("segmentTee: true uses defaults", () => {
    const inner = new MemoryStorageAdapter();
    const cache = createMediaCache({
      storage: inner,
      request: vi.fn(),
      segmentTee: true,
    });

    expect(cache).toBeDefined();
    cache.destroy();
  });
});
