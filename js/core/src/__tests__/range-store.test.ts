import { describe, it, expect, beforeEach, vi } from "vitest";
import {
  RangeStore,
  resolveEvictionGranularity,
} from "../range-store.js";
import { createLog, createRecordingLogger } from "../logging/index.js";
import { MemoryStorageAdapter } from "../storage/memory-storage.js";

/** A KV adapter with no writeAt/readAt — exercises the RMW segment path. */
class KvOnlyAdapter extends MemoryStorageAdapter {
  writeAt = undefined as any;
  readAt = undefined as any;
}

function bytes(...vals: number[]): ArrayBuffer {
  return new Uint8Array(vals).buffer as ArrayBuffer;
}

function ramp(len: number, base = 0): ArrayBuffer {
  const a = new Uint8Array(len);
  for (let i = 0; i < len; i++) a[i] = (base + i) & 0xff;
  return a.buffer as ArrayBuffer;
}

describe("RangeStore", () => {
  let storage: MemoryStorageAdapter;
  let store: RangeStore;

  beforeEach(() => {
    storage = new MemoryStorageAdapter();
    store = new RangeStore(storage);
  });

  it("writeRange + readRange round-trips", async () => {
    const data = new Uint8Array([10, 20, 30, 40, 50]).buffer as ArrayBuffer;
    await store.writeRange("video.mp4", 0, data);

    const result = await store.readRange("video.mp4", 0, 5);
    expect(result).not.toBeNull();
    expect(new Uint8Array(result!)).toEqual(new Uint8Array([10, 20, 30, 40, 50]));
  });

  it("reads a sub-range of stored data", async () => {
    const data = new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]).buffer as ArrayBuffer;
    await store.writeRange("file", 0, data);

    const sub = await store.readRange("file", 3, 7);
    expect(sub).not.toBeNull();
    expect(new Uint8Array(sub!)).toEqual(new Uint8Array([3, 4, 5, 6]));
  });

  it("returns null for uncached range", async () => {
    const data = new Uint8Array([1, 2, 3]).buffer as ArrayBuffer;
    await store.writeRange("file", 0, data);

    const result = await store.readRange("file", 5, 10);
    expect(result).toBeNull();
  });

  it("tracks range map across multiple writes", async () => {
    await store.writeRange("file", 0, new ArrayBuffer(100));
    await store.writeRange("file", 200, new ArrayBuffer(100));

    const map = await store.getRangeMap("file");
    expect(map.getAll()).toEqual([
      { start: 0, end: 100 },
      { start: 200, end: 300 },
    ]);
  });

  it("getMissing identifies gaps", async () => {
    await store.writeRange("file", 0, new ArrayBuffer(100));
    await store.writeRange("file", 200, new ArrayBuffer(100));

    const missing = await store.getMissing("file", 0, 400);
    expect(missing).toEqual([
      { start: 100, end: 200 },
      { start: 300, end: 400 },
    ]);
  });

  it("isComplete checks total coverage", async () => {
    await store.writeRange("file", 0, new ArrayBuffer(50));
    expect(await store.isComplete("file", 100)).toBe(false);

    await store.writeRange("file", 50, new ArrayBuffer(50));
    expect(await store.isComplete("file", 100)).toBe(true);
  });

  it("getCachedBytes sums all ranges", async () => {
    await store.writeRange("file", 0, new ArrayBuffer(100));
    await store.writeRange("file", 500, new ArrayBuffer(200));

    expect(await store.getCachedBytes("file")).toBe(300);
  });

  it("deleteAll removes all range data", async () => {
    await store.writeRange("file", 0, new ArrayBuffer(100));
    await store.writeRange("file", 200, new ArrayBuffer(100));

    await store.deleteAll("file");

    const map = await store.getRangeMap("file");
    expect(map.isEmpty()).toBe(true);
    expect(await store.getCachedBytes("file")).toBe(0);
  });

  it("assembles contiguous ranges into a single buffer", async () => {
    const part1 = new Uint8Array([1, 2, 3, 4, 5]).buffer as ArrayBuffer;
    const part2 = new Uint8Array([6, 7, 8, 9, 10]).buffer as ArrayBuffer;

    await store.writeRange("file", 0, part1);
    await store.writeRange("file", 5, part2);

    const assembled = await store.assembleFile("file", 10);
    expect(assembled).not.toBeNull();
    expect(new Uint8Array(assembled!)).toEqual(
      new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
    );
  });

  it("assembleFile returns null when incomplete", async () => {
    await store.writeRange("file", 0, new ArrayBuffer(50));
    const result = await store.assembleFile("file", 100);
    expect(result).toBeNull();
  });

  it("reads a sub-range spanning two adjacent fragments", async () => {
    await store.writeRange("file", 0, new Uint8Array([0, 1, 2, 3, 4]).buffer as ArrayBuffer);
    await store.writeRange("file", 5, new Uint8Array([5, 6, 7, 8, 9]).buffer as ArrayBuffer);

    // 3..7 crosses the 0-5 / 5-10 fragment boundary
    const sub = await store.readRange("file", 3, 7);
    expect(sub).not.toBeNull();
    expect(new Uint8Array(sub!)).toEqual(new Uint8Array([3, 4, 5, 6]));
  });

  it("records fragments in the manifest", async () => {
    await store.writeRange("file", 0, new ArrayBuffer(100));
    await store.writeRange("file", 200, new ArrayBuffer(50));

    const manifest = await store.getManifest("file");
    expect(manifest.fragments).toEqual([
      { start: 0, end: 100 },
      { start: 200, end: 250 },
    ]);
    expect(manifest.ranges).toEqual([
      { start: 0, end: 100 },
      { start: 200, end: 250 },
    ]);
  });

  it("setMeta / getMeta fold totalSize + contentType into the manifest", async () => {
    await store.writeRange("file", 0, new ArrayBuffer(100));
    await store.setMeta("file", { totalSize: 5000, contentType: "video/mp4" });

    expect(await store.getMeta("file")).toEqual({
      totalSize: 5000,
      contentType: "video/mp4",
    });

    // A subsequent range write must preserve the meta.
    await store.writeRange("file", 100, new ArrayBuffer(100));
    const manifest = await store.getManifest("file");
    expect(manifest.totalSize).toBe(5000);
    expect(manifest.contentType).toBe("video/mp4");
    expect(manifest.fragments.length).toBe(2);
  });

  it("deleteRange drops the matching fragment from the manifest", async () => {
    await store.writeRange("file", 0, new ArrayBuffer(100));
    await store.writeRange("file", 100, new ArrayBuffer(100));

    await store.deleteRange("file", 0, 100);

    const manifest = await store.getManifest("file");
    expect(manifest.fragments).toEqual([{ start: 100, end: 200 }]);
    expect(manifest.ranges).toEqual([{ start: 100, end: 200 }]);
  });

  it("records mode=chunked in the manifest by default", async () => {
    await store.writeRange("file", 0, new ArrayBuffer(10));
    const manifest = await store.getManifest("file");
    expect(manifest.mode).toBe("chunked");
  });
});

describe("RangeStore — segmented mode", () => {
  let storage: MemoryStorageAdapter;
  let store: RangeStore;
  const SEG = 16;

  beforeEach(() => {
    storage = new MemoryStorageAdapter();
    store = new RangeStore(storage, undefined, {
      mode: "segmented",
      segmentSize: SEG,
    });
  });

  it("round-trips a write that spans multiple segments", async () => {
    // 40 bytes over 16-byte segments → segments 0,1,2
    await store.writeRange("v", 0, ramp(40));
    const out = await store.readRange("v", 0, 40);
    expect(out).not.toBeNull();
    expect(new Uint8Array(out!)).toEqual(new Uint8Array(ramp(40)));

    const manifest = await store.getManifest("v");
    expect(manifest.mode).toBe("segmented");
    expect(manifest.segments).toEqual([0, 1, 2]);
    expect(manifest.segmentSize).toBe(SEG);
    // The physical blobs are per-segment, not per-range.
    expect(await storage.read("v:seg:0")).not.toBeNull();
    expect(await storage.read("v:seg:2")).not.toBeNull();
  });

  it("reads a sub-range crossing a segment boundary", async () => {
    await store.writeRange("v", 0, ramp(40));
    const sub = await store.readRange("v", 10, 22);
    expect(new Uint8Array(sub!)).toEqual(new Uint8Array(ramp(12, 10)));
  });

  it("fills partial segments across two separate writes", async () => {
    await store.writeRange("v", 0, ramp(8)); // first half of seg 0
    await store.writeRange("v", 8, ramp(8, 8)); // second half of seg 0
    const out = await store.readRange("v", 0, 16);
    expect(new Uint8Array(out!)).toEqual(new Uint8Array(ramp(16)));
    expect((await store.getManifest("v")).segments).toEqual([0]);
  });

  it("works on a KV-only adapter via read-modify-write", async () => {
    const kv = new KvOnlyAdapter();
    const s = new RangeStore(kv, undefined, { mode: "segmented", segmentSize: SEG });
    await s.writeRange("v", 4, ramp(8, 4)); // partial fill of seg 0 at offset 4
    const out = await s.readRange("v", 4, 12);
    expect(new Uint8Array(out!)).toEqual(new Uint8Array(ramp(8, 4)));
  });

  it("deleteRange evicts whole segments inside the range", async () => {
    await store.writeRange("v", 0, ramp(48)); // segments 0,1,2
    await store.deleteRange("v", 0, 16); // drop segment 0

    expect(await storage.read("v:seg:0")).toBeNull();
    expect(await storage.read("v:seg:1")).not.toBeNull();

    const manifest = await store.getManifest("v");
    expect(manifest.segments).toEqual([1, 2]);
    const map = await store.getRangeMap("v");
    expect(map.contains(0, 16)).toBe(false);
    expect(map.contains(16, 48)).toBe(true);
  });

  it("deleteAll removes every segment blob and the manifest", async () => {
    await store.writeRange("v", 0, ramp(48));
    await store.deleteAll("v");
    expect(await storage.read("v:seg:0")).toBeNull();
    expect(await storage.read("v:seg:2")).toBeNull();
    expect((await store.getRangeMap("v")).isEmpty()).toBe(true);
  });
});

describe("RangeStore — sparse mode", () => {
  let storage: MemoryStorageAdapter;
  let store: RangeStore;

  beforeEach(() => {
    storage = new MemoryStorageAdapter();
    store = new RangeStore(storage, undefined, { mode: "sparse" });
  });

  it("writes to a single file and reads back a sub-range", async () => {
    await store.writeRange("v", 0, ramp(20));
    await store.writeRange("v", 20, ramp(20, 20));

    const out = await store.readRange("v", 15, 25);
    expect(new Uint8Array(out!)).toEqual(new Uint8Array(ramp(10, 15)));

    const manifest = await store.getManifest("v");
    expect(manifest.mode).toBe("sparse");
    // Single physical file at the bare key, no :range:/:seg: blobs.
    expect(await storage.read("v")).not.toBeNull();
    expect(await storage.read("v:seg:0")).toBeNull();
  });

  it("returns null for an uncached gap", async () => {
    await store.writeRange("v", 0, ramp(10));
    expect(await store.readRange("v", 20, 30)).toBeNull();
  });

  it("deleteAll removes the single file and manifest", async () => {
    await store.writeRange("v", 0, ramp(10));
    await store.deleteAll("v");
    expect(await storage.read("v")).toBeNull();
    expect((await store.getRangeMap("v")).isEmpty()).toBe(true);
  });

  it("falls back to chunked on writeAt-less adapters", async () => {
    const logger = createRecordingLogger();
    const kv = new KvOnlyAdapter();
    const s = new RangeStore(kv, undefined, { mode: "sparse" }, createLog({ sink: logger, level: "warn" }));

    expect(logger.records).toHaveLength(1);
    expect(logger.records[0]).toMatchObject({
      level: "warn",
      event: "config.option_downgraded",
      context: { field: "videoStorageMode", reason: "adapter-has-no-writeAt" },
    });

    // No throw: the requested sparse mode degrades to chunked.
    expect(s.effectiveMode).toBe("chunked");
    await s.writeRange("v", 0, ramp(10));

    const manifest = await s.getManifest("v");
    expect(manifest.mode).toBe("chunked");
    // Chunked stores fragment blobs, not a single sparse file.
    expect(manifest.fragments.length).toBeGreaterThan(0);
    const out = await s.readRange("v", 0, 10);
    expect(new Uint8Array(out!)).toEqual(new Uint8Array(ramp(10)));
  });
});

describe("resolveEvictionGranularity", () => {
  it("chunked/segmented default to chunk and honour video", () => {
    expect(resolveEvictionGranularity("chunked")).toBe("chunk");
    expect(resolveEvictionGranularity("segmented")).toBe("chunk");
    expect(resolveEvictionGranularity("chunked", "video")).toBe("video");
    expect(resolveEvictionGranularity("segmented", "chunk")).toBe("chunk");
  });

  it("sparse forces video and reports the downgrade when chunk is requested", () => {
    const logger = createRecordingLogger();
    const log = createLog({ sink: logger, level: "warn" });

    // Asking for what sparse can actually do says nothing.
    expect(resolveEvictionGranularity("sparse", undefined, log)).toBe("video");
    expect(logger.records).toEqual([]);

    expect(resolveEvictionGranularity("sparse", "chunk", log)).toBe("video");
    expect(logger.records).toHaveLength(1);
    expect(logger.records[0]).toMatchObject({
      level: "warn",
      event: "config.option_downgraded",
      context: { field: "evictionGranularity", reason: "sparse-has-no-per-range-delete" },
    });
  });

  it("stays silent when no log is supplied, as a standalone utility should", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(resolveEvictionGranularity("sparse", "chunk")).toBe("video");
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });
});
