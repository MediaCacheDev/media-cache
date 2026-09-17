import { describe, it, expect } from "vitest";
import { TeeBuffer, computeTeeCapacity } from "../tee-buffer.js";

function makeData(length: number, fill = 0xaa): ArrayBuffer {
  const buf = new Uint8Array(length);
  buf.fill(fill);
  return buf.buffer as ArrayBuffer;
}

function makeSequence(length: number, start = 0): ArrayBuffer {
  const buf = new Uint8Array(length);
  for (let i = 0; i < length; i++) buf[i] = (start + i) & 0xff;
  return buf.buffer as ArrayBuffer;
}

function toU8(ab: ArrayBuffer | null): Uint8Array | null {
  return ab ? new Uint8Array(ab) : null;
}

// ── computeTeeCapacity ──────────────────────────────────────────────

describe("computeTeeCapacity", () => {
  it("returns min capacity for zero duration", () => {
    expect(computeTeeCapacity(100_000, 0)).toBe(512 * 1024);
  });

  it("returns min capacity for zero totalSize", () => {
    expect(computeTeeCapacity(0, 60_000)).toBe(512 * 1024);
  });

  it("returns min capacity for negative inputs", () => {
    expect(computeTeeCapacity(-1, 1000)).toBe(512 * 1024);
    expect(computeTeeCapacity(100_000, -5)).toBe(512 * 1024);
  });

  it("computes ~700 KB for 480p video (100 MB / 10 min)", () => {
    const cap = computeTeeCapacity(100 * 1024 * 1024, 10 * 60 * 1000);
    expect(cap).toBeGreaterThanOrEqual(512 * 1024);
    expect(cap).toBeLessThanOrEqual(2 * 1024 * 1024);
  });

  it("computes ~14 MB for 4K video (2 GB / 10 min)", () => {
    const cap = computeTeeCapacity(2 * 1024 * 1024 * 1024, 10 * 60 * 1000);
    expect(cap).toBeGreaterThan(10 * 1024 * 1024);
    expect(cap).toBeLessThanOrEqual(32 * 1024 * 1024);
  });

  it("clamps to max for extreme bitrate", () => {
    const cap = computeTeeCapacity(100 * 1024 * 1024 * 1024, 60_000);
    expect(cap).toBe(32 * 1024 * 1024);
  });

  it("respects custom teeSeconds", () => {
    const cap2s = computeTeeCapacity(100 * 1024 * 1024, 100_000, { teeSeconds: 2 });
    const cap8s = computeTeeCapacity(100 * 1024 * 1024, 100_000, { teeSeconds: 8 });
    expect(cap8s).toBeGreaterThan(cap2s);
  });

  it("respects custom min/max capacity", () => {
    const cap = computeTeeCapacity(1000, 60_000, {
      minCapacity: 256,
      maxCapacity: 1024,
    });
    expect(cap).toBe(256);
  });
});

// ── TeeBuffer ───────────────────────────────────────────────────────

describe("TeeBuffer", () => {
  it("write + read round-trips", () => {
    const tee = new TeeBuffer();
    const data = makeSequence(100);
    tee.write("k", 0, data);

    const result = toU8(tee.read("k", 0, 100));
    expect(result).toEqual(new Uint8Array(data));
  });

  it("reads a sub-range of buffered data", () => {
    const tee = new TeeBuffer();
    tee.write("k", 0, makeSequence(100));

    const result = toU8(tee.read("k", 10, 40));
    expect(result).not.toBeNull();
    expect(result!.length).toBe(30);
    expect(result![0]).toBe(10);
    expect(result![29]).toBe(39);
  });

  it("returns null for missing key", () => {
    const tee = new TeeBuffer();
    expect(tee.read("unknown", 0, 10)).toBeNull();
  });

  it("returns null for range beyond buffered data", () => {
    const tee = new TeeBuffer();
    tee.write("k", 0, makeData(50));
    expect(tee.read("k", 0, 100)).toBeNull();
  });

  it("returns null for range before buffered data", () => {
    const tee = new TeeBuffer();
    tee.write("k", 100, makeData(50));
    expect(tee.read("k", 0, 50)).toBeNull();
  });

  it("appends contiguous writes", () => {
    const tee = new TeeBuffer();
    tee.write("k", 0, makeSequence(50, 0));
    tee.write("k", 50, makeSequence(50, 50));

    const result = toU8(tee.read("k", 0, 100));
    expect(result).not.toBeNull();
    expect(result![0]).toBe(0);
    expect(result![50]).toBe(50);
    expect(result![99]).toBe(99);
  });

  it("gap in writes resets the buffer", () => {
    const tee = new TeeBuffer();
    tee.write("k", 0, makeData(50, 0xaa));
    tee.write("k", 200, makeData(50, 0xbb));

    expect(tee.read("k", 0, 50)).toBeNull();
    const result = toU8(tee.read("k", 200, 250));
    expect(result).not.toBeNull();
    expect(result![0]).toBe(0xbb);
  });

  it("duplicate write is a no-op", () => {
    const tee = new TeeBuffer();
    tee.write("k", 0, makeSequence(100));
    tee.write("k", 0, makeData(50, 0xff));

    const result = toU8(tee.read("k", 0, 100));
    expect(result![0]).toBe(0);
    expect(result![99]).toBe(99);
  });

  it("evicts oldest data when buffer is full", () => {
    const tee = new TeeBuffer({ defaultCapacity: 100 });
    tee.write("k", 0, makeSequence(80, 0));
    tee.write("k", 80, makeSequence(40, 80));

    // Total written = 120, capacity = 100 → oldest 20 bytes evicted
    expect(tee.read("k", 0, 10)).toBeNull();
    const result = toU8(tee.read("k", 20, 120));
    expect(result).not.toBeNull();
    expect(result!.length).toBe(100);
  });

  it("isolates data between keys", () => {
    const tee = new TeeBuffer();
    tee.write("a", 0, makeData(50, 0xaa));
    tee.write("b", 0, makeData(50, 0xbb));

    expect(toU8(tee.read("a", 0, 50))![0]).toBe(0xaa);
    expect(toU8(tee.read("b", 0, 50))![0]).toBe(0xbb);
  });

  it("clear removes a single key", () => {
    const tee = new TeeBuffer();
    tee.write("a", 0, makeData(50));
    tee.write("b", 0, makeData(50));

    tee.clear("a");
    expect(tee.read("a", 0, 50)).toBeNull();
    expect(tee.read("b", 0, 50)).not.toBeNull();
  });

  it("reset discards data but keeps the key entry", () => {
    const tee = new TeeBuffer();
    tee.write("k", 0, makeData(50));

    tee.reset("k");
    expect(tee.read("k", 0, 50)).toBeNull();

    // Can still write after reset
    tee.write("k", 100, makeData(50, 0xcc));
    expect(toU8(tee.read("k", 100, 150))![0]).toBe(0xcc);
  });

  it("handles non-zero starting offset", () => {
    const tee = new TeeBuffer();
    tee.write("k", 1000, makeSequence(100));

    expect(tee.read("k", 0, 100)).toBeNull();
    const result = toU8(tee.read("k", 1000, 1100));
    expect(result).not.toBeNull();
    expect(result![0]).toBe(0);
    expect(result![99]).toBe(99);
  });

  it("ignores zero-length writes", () => {
    const tee = new TeeBuffer();
    tee.write("k", 0, new ArrayBuffer(0));
    expect(tee.read("k", 0, 0)).toBeNull();
  });

  // ── resize ──

  it("resize increases capacity", () => {
    const tee = new TeeBuffer({ defaultCapacity: 512 * 1024 });
    tee.write("k", 0, makeData(500));

    const larger = 4 * 1024 * 1024;
    tee.resize("k", larger);
    expect(tee.getCapacity("k")).toBe(larger);

    // Old data still readable
    expect(tee.read("k", 0, 500)).not.toBeNull();
  });

  it("resize shrinks and truncates oldest data", () => {
    const MB = 1024 * 1024;
    const tee = new TeeBuffer({ defaultCapacity: 4 * MB });
    tee.write("k", 0, makeSequence(2 * MB));

    tee.resize("k", MB); // shrink from 4MB to 1MB (clamped to 1MB since > 512KB min)
    expect(tee.getCapacity("k")).toBe(MB);

    // Oldest (2MB - 1MB = 1MB) bytes evicted, newest 1MB remain
    expect(tee.read("k", 0, MB)).toBeNull();
    const result = toU8(tee.read("k", MB, 2 * MB));
    expect(result).not.toBeNull();
    expect(result!.length).toBe(MB);
  });

  it("resize clamps to min/max", () => {
    const tee = new TeeBuffer();
    tee.resize("k", 100);
    expect(tee.getCapacity("k")).toBe(512 * 1024);

    tee.resize("k", 100 * 1024 * 1024);
    expect(tee.getCapacity("k")).toBe(32 * 1024 * 1024);
  });

  it("resize on unknown key creates entry", () => {
    const tee = new TeeBuffer();
    tee.resize("newkey", 1024 * 1024);
    expect(tee.getCapacity("newkey")).toBe(1024 * 1024);
  });

  // ── getBufferedWindow ──

  it("getBufferedWindow returns null for empty key", () => {
    const tee = new TeeBuffer();
    expect(tee.getBufferedWindow("k")).toBeNull();
  });

  it("getBufferedWindow returns the correct range", () => {
    const tee = new TeeBuffer();
    tee.write("k", 100, makeData(50));

    const win = tee.getBufferedWindow("k");
    expect(win).toEqual({ fromBytes: 100, toBytes: 150 });
  });

  it("getBufferedWindow updates after appends", () => {
    const tee = new TeeBuffer();
    tee.write("k", 0, makeData(100));
    tee.write("k", 100, makeData(100));

    expect(tee.getBufferedWindow("k")).toEqual({ fromBytes: 0, toBytes: 200 });
  });

  // ── getCapacity ──

  it("getCapacity returns default for unseen key", () => {
    const tee = new TeeBuffer({ defaultCapacity: 4096 });
    expect(tee.getCapacity("nosuchkey")).toBe(4096);
  });

  // ── setReadCursor / hot-zone ──

  it("setReadCursor positions hot zone correctly", () => {
    const tee = new TeeBuffer({ defaultCapacity: 100 });
    tee.setReadCursor("k", 500);

    // Write within hot zone [500, 600) - should be buffered
    const result = tee.write("k", 500, makeSequence(50));
    expect(result).toBe(true);
    expect(tee.read("k", 500, 550)).not.toBeNull();
  });

  it("write ignores data entirely outside hot zone (returns false)", () => {
    const tee = new TeeBuffer({ defaultCapacity: 100 });
    tee.setReadCursor("k", 500);

    // Write before hot zone
    expect(tee.write("k", 0, makeData(50))).toBe(false);
    expect(tee.read("k", 0, 50)).toBeNull();

    // Write after hot zone
    expect(tee.write("k", 700, makeData(50))).toBe(false);
    expect(tee.read("k", 700, 750)).toBeNull();
  });

  it("write clips data that partially overlaps hot zone start", () => {
    const tee = new TeeBuffer({ defaultCapacity: 100 });
    tee.setReadCursor("k", 500);

    // Write spans [450, 550) - only [500, 550) should be buffered
    const result = tee.write("k", 450, makeSequence(100, 0));
    expect(result).toBe(true);

    expect(tee.read("k", 450, 500)).toBeNull();
    const readResult = toU8(tee.read("k", 500, 550));
    expect(readResult).not.toBeNull();
    expect(readResult![0]).toBe(50); // byte at original offset 50
  });

  it("write clips data that partially overlaps hot zone end", () => {
    const tee = new TeeBuffer({ defaultCapacity: 100 });
    tee.setReadCursor("k", 500);

    // Write spans [550, 650) - only [550, 600) should be buffered
    const result = tee.write("k", 550, makeSequence(100, 0));
    expect(result).toBe(true);

    const readResult = toU8(tee.read("k", 550, 600));
    expect(readResult).not.toBeNull();
    expect(readResult!.length).toBe(50);
    // Beyond hot zone end should not be readable
    expect(tee.read("k", 550, 650)).toBeNull();
  });

  it("setReadCursor trims data before new cursor position", () => {
    const tee = new TeeBuffer({ defaultCapacity: 200 });

    // Buffer some data first
    tee.write("k", 100, makeSequence(100, 0));
    expect(tee.read("k", 100, 200)).not.toBeNull();

    // Move cursor forward - trims data before offset 150
    tee.setReadCursor("k", 150);

    expect(tee.read("k", 100, 150)).toBeNull();
    const readResult = toU8(tee.read("k", 150, 200));
    expect(readResult).not.toBeNull();
    expect(readResult![0]).toBe(50); // byte at original position 150
  });

  it("legacy mode (no setReadCursor) still works as before", () => {
    const tee = new TeeBuffer({ defaultCapacity: 200 });

    // No setReadCursor - should behave exactly like the old sliding-window
    tee.write("k", 0, makeSequence(100));
    tee.write("k", 100, makeSequence(100, 100));

    const result = toU8(tee.read("k", 0, 200));
    expect(result).not.toBeNull();
    expect(result![0]).toBe(0);
    expect(result![199]).toBe(199);
  });

  it("reset clears hot-zone mode, reverting to legacy", () => {
    const tee = new TeeBuffer({ defaultCapacity: 200 });
    tee.setReadCursor("k", 500);

    // Hot zone active: write outside should fail
    expect(tee.write("k", 0, makeData(50))).toBe(false);

    // Reset clears hot-zone
    tee.reset("k");

    // Now writes anywhere should be accepted (legacy mode)
    expect(tee.write("k", 0, makeData(50))).toBe(true);
    expect(tee.read("k", 0, 50)).not.toBeNull();
  });

  it("seek repositions hot zone correctly", () => {
    const tee = new TeeBuffer({ defaultCapacity: 100 });

    // Initial cursor at 100
    tee.setReadCursor("k", 100);
    tee.write("k", 100, makeSequence(50));

    // Seek to 500 - repositions hot zone to [500, 600)
    tee.setReadCursor("k", 500);

    // Old data should be gone (trimmed because 500 > old bufEnd)
    expect(tee.read("k", 100, 150)).toBeNull();

    // New writes near 500 should work
    tee.write("k", 500, makeSequence(60));
    expect(tee.read("k", 500, 560)).not.toBeNull();

    // Write outside new hot zone should fail
    expect(tee.write("k", 700, makeData(50))).toBe(false);
  });
});

// ── RangeStore + TeeBuffer integration ──────────────────────────────

import { RangeStore } from "../range-store.js";
import { MemoryStorageAdapter } from "../storage/memory-storage.js";

describe("RangeStore with TeeBuffer", () => {
  it("writeRange populates tee; readRange hits tee first", async () => {
    const tee = new TeeBuffer();
    const storage = new MemoryStorageAdapter();
    const store = new RangeStore(storage, tee);

    const data = makeSequence(200);
    await store.writeRange("file", 0, data);

    // Tee should have it
    const teeHit = tee.read("file", 0, 200);
    expect(teeHit).not.toBeNull();

    // RangeStore read should work (and hit tee fast path)
    const result = await store.readRange("file", 0, 200);
    expect(result).not.toBeNull();
    expect(new Uint8Array(result!)).toEqual(new Uint8Array(data));
  });

  it("readRange falls back to storage when tee misses", async () => {
    const tee = new TeeBuffer({ defaultCapacity: 100 });
    const storage = new MemoryStorageAdapter();
    const store = new RangeStore(storage, tee);

    // Write 200 bytes - tee capacity is 100 so only last 100 bytes remain
    await store.writeRange("file", 0, makeData(200));

    // First 100 bytes: tee misses, storage should have it
    const result = await store.readRange("file", 0, 100);
    expect(result).not.toBeNull();
  });

  it("resetTee clears tee but storage remains", async () => {
    const tee = new TeeBuffer();
    const storage = new MemoryStorageAdapter();
    const store = new RangeStore(storage, tee);

    await store.writeRange("file", 0, makeData(100));
    store.resetTee("file");

    // Tee is cleared
    expect(tee.read("file", 0, 100)).toBeNull();

    // Storage still has data
    const result = await store.readRange("file", 0, 100);
    expect(result).not.toBeNull();
  });

  it("getTeeBuffer returns the attached tee", () => {
    const tee = new TeeBuffer();
    const storage = new MemoryStorageAdapter();
    const store = new RangeStore(storage, tee);

    expect(store.getTeeBuffer()).toBe(tee);
  });

  it("getTeeBuffer returns undefined when no tee", () => {
    const storage = new MemoryStorageAdapter();
    const store = new RangeStore(storage);

    expect(store.getTeeBuffer()).toBeUndefined();
  });

  it("works correctly without a tee buffer attached", async () => {
    const storage = new MemoryStorageAdapter();
    const store = new RangeStore(storage);

    const data = makeSequence(100);
    await store.writeRange("file", 0, data);

    const result = await store.readRange("file", 0, 100);
    expect(result).not.toBeNull();
    expect(new Uint8Array(result!)).toEqual(new Uint8Array(data));
  });

  it("setReadCursor activates hot-zone filtering via RangeStore", async () => {
    const tee = new TeeBuffer({ defaultCapacity: 100 });
    const storage = new MemoryStorageAdapter();
    const store = new RangeStore(storage, tee);

    store.setReadCursor("file", 500);

    // Write within hot zone - tee should buffer it
    await store.writeRange("file", 500, makeData(50));
    expect(tee.read("file", 500, 550)).not.toBeNull();

    // Write outside hot zone - tee should NOT buffer (but storage still has it)
    await store.writeRange("file", 0, makeData(50));
    expect(tee.read("file", 0, 50)).toBeNull();

    // Storage still has both ranges
    const result = await store.readRange("file", 0, 50);
    expect(result).not.toBeNull();
  });
});
