import { describe, it, expect, beforeEach, vi } from "vitest";
import { RangeStore } from "../range-store.js";
import {
  DEFAULT_CHUNK_SIZE_BYTES,
  physicalStorageMode,
  resolveVideoShape,
  warnIfEvictionDowngraded,
} from "../video-shape.js";
import { createLog, createRecordingLogger } from "../logging/index.js";
import { MemoryStorageAdapter } from "../storage/memory-storage.js";

/** A KV adapter with no writeAt/readAt - exercises the RMW segment path. */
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
      { fromBytes: 0, toBytes: 100 },
      { fromBytes: 200, toBytes: 300 },
    ]);
  });

  it("getMissing identifies gaps", async () => {
    await store.writeRange("file", 0, new ArrayBuffer(100));
    await store.writeRange("file", 200, new ArrayBuffer(100));

    const missing = await store.getMissing("file", 0, 400);
    expect(missing).toEqual([
      { fromBytes: 100, toBytes: 200 },
      { fromBytes: 300, toBytes: 400 },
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
      { fromBytes: 0, toBytes: 100 },
      { fromBytes: 200, toBytes: 250 },
    ]);
    expect(manifest.ranges).toEqual([
      { fromBytes: 0, toBytes: 100 },
      { fromBytes: 200, toBytes: 250 },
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
    expect(manifest.fragments).toEqual([{ fromBytes: 100, toBytes: 200 }]);
    expect(manifest.ranges).toEqual([{ fromBytes: 100, toBytes: 200 }]);
  });

  it("records mode=chunked in the manifest by default", async () => {
    await store.writeRange("file", 0, new ArrayBuffer(10));
    const manifest = await store.getManifest("file");
    expect(manifest.mode).toBe("chunked");
  });
});

describe("RangeStore - segmented mode", () => {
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

describe("RangeStore - sparse mode", () => {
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
    const s = new RangeStore(
      kv,
      undefined,
      { mode: "sparse", modeExplicit: true },
      createLog({ sink: logger, level: "warn" }),
    );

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

  it("a second store with no configured mode fills a sparse video sparsely", async () => {
    // What the Service Worker does: it builds its own `RangeStore` over the
    // same adapter with no mode at all, then fills the gaps the page left. If
    // it wrote those gaps in its own default mode it would stamp the manifest
    // `chunked`, and every byte the page had written into the sparse file would
    // become unreachable - reads would report full coverage and hand back
    // holes, which a demuxer sees as a corrupt file rather than a missing one.
    await store.writeRange("v", 0, ramp(10));
    await store.writeRange("v", 30, ramp(10, 30));

    const sw = new RangeStore(storage);
    expect(sw.effectiveMode).toBe("chunked");
    await sw.writeRange("v", 10, ramp(20, 10));

    const manifest = await sw.getManifest("v");
    expect(manifest.mode).toBe("sparse");
    expect(await storage.read("v:range:10-30")).toBeNull();

    // The whole span reads back intact through either store.
    for (const s of [store, sw]) {
      const out = await s.readRange("v", 0, 40);
      expect(new Uint8Array(out!)).toEqual(new Uint8Array(ramp(40)));
    }
  });

  it("stays quiet about a downgrade nobody asked for", async () => {
    // The default shape is `whole`, so on a key/value adapter every single
    // stream would print a warning about a choice the caller never made.
    const logger = createRecordingLogger();
    const s = new RangeStore(
      new KvOnlyAdapter(),
      undefined,
      { mode: "sparse", modeExplicit: false },
      createLog({ sink: logger, level: "warn" }),
    );
    expect(logger.records).toEqual([]);
    expect(s.effectiveMode).toBe("chunked");
  });
});

describe("RangeStore - concurrent manifest updates", () => {
  // Concurrent writes to one video are the normal case: the MSE feeder fills
  // its playback window while an explicit `requestRange` fills the rest, and
  // the Service Worker fills gaps of its own off-thread. Each one is a
  // read-modify-write of the same coverage map, so without serialisation the
  // later save drops the earlier one's range - and because the bytes really
  // are on disk, nothing ever notices except the next session, which
  // re-downloads a range it already has.
  for (const mode of ["chunked", "segmented", "sparse"] as const) {
    it(`keeps every concurrently written range in the map (${mode})`, async () => {
      const store = new RangeStore(new MemoryStorageAdapter(), undefined, { mode });

      await Promise.all([
        store.writeRange("v", 0, ramp(10)),
        store.writeRange("v", 10, ramp(10, 10)),
        store.writeRange("v", 20, ramp(10, 20)),
      ]);

      expect((await store.getRangeMap("v")).getAll()).toEqual([{ fromBytes: 0, toBytes: 30 }]);
      const out = await store.readRange("v", 0, 30);
      expect(new Uint8Array(out!)).toEqual(new Uint8Array(ramp(30)));
    });
  }

  it("does not lose coverage to a concurrent setMeta", async () => {
    const store = new RangeStore(new MemoryStorageAdapter(), undefined, { mode: "sparse" });

    await Promise.all([
      store.writeRange("v", 0, ramp(10)),
      store.setMeta("v", { totalSize: 100, contentType: "video/mp4" }),
      store.writeRange("v", 10, ramp(10, 10)),
    ]);

    const manifest = await store.getManifest("v");
    expect(manifest.totalSize).toBe(100);
    expect(manifest.contentType).toBe("video/mp4");
    expect((await store.getRangeMap("v")).getAll()).toEqual([{ fromBytes: 0, toBytes: 20 }]);
  });

  it("lets a write queued behind a failed one still land", async () => {
    const storage = new MemoryStorageAdapter();
    const store = new RangeStore(storage, undefined, { mode: "chunked" });
    const write = vi.spyOn(storage, "write");
    write.mockRejectedValueOnce(new Error("disk full"));

    const [failed] = await Promise.allSettled([
      store.writeRange("v", 0, ramp(10)),
      store.writeRange("v", 10, ramp(10, 10)),
    ]);

    expect(failed.status).toBe("rejected");
    expect((await store.getRangeMap("v")).getAll()).toEqual([{ fromBytes: 10, toBytes: 20 }]);
  });
});

describe("resolveVideoShape", () => {
  it("defaults both knobs to whole", () => {
    const r = resolveVideoShape(undefined);
    expect(r.storage).toBe("whole");
    expect(r.eviction).toBe("whole");
    expect(r.chunkSizeBytes).toBe(DEFAULT_CHUNK_SIZE_BYTES);
    expect(r.evictionDowngraded).toBe(false);
  });

  it("promotes a defaulted storage shape when chunk eviction is asked for", () => {
    const r = resolveVideoShape(undefined, { videoEvictionMode: "chunk" });
    expect(r.storage).toBe("chunk");
    expect(r.eviction).toBe("chunk");
    expect(r.evictionDowngraded).toBe(false);
  });

  it("keeps an explicit whole storage and downgrades the eviction ask", () => {
    const r = resolveVideoShape(undefined, {
      videoStorageMode: "whole",
      videoEvictionMode: "chunk",
    });
    expect(r.storage).toBe("whole");
    expect(r.eviction).toBe("whole");
    expect(r.evictionDowngraded).toBe(true);
  });

  it("treats a cache-level choice as just as explicit as an item-level one", () => {
    const r = resolveVideoShape(
      { videoStorageMode: "whole" },
      { videoEvictionMode: "chunk" },
    );
    expect(r.storage).toBe("whole");
    expect(r.evictionDowngraded).toBe(true);
  });

  it("lets the item override the cache on every knob", () => {
    const r = resolveVideoShape(
      { videoStorageMode: "whole", videoEvictionMode: "whole", chunkSizeBytes: 1024 },
      { videoStorageMode: "chunk", videoEvictionMode: "chunk", chunkSizeBytes: 8192 },
    );
    expect(r.storage).toBe("chunk");
    expect(r.eviction).toBe("chunk");
    expect(r.chunkSizeBytes).toBe(8192);
    expect(r.evictionDowngraded).toBe(false);
  });

  it("inherits the cache choice when the item says nothing", () => {
    const r = resolveVideoShape({
      videoStorageMode: "chunk",
      videoEvictionMode: "chunk",
      chunkSizeBytes: 1024,
    });
    expect(r.storage).toBe("chunk");
    expect(r.eviction).toBe("chunk");
    expect(r.chunkSizeBytes).toBe(1024);
  });

  it("falls back to the default chunk size for a non-positive value", () => {
    expect(resolveVideoShape({ chunkSizeBytes: 0 }).chunkSizeBytes).toBe(
      DEFAULT_CHUNK_SIZE_BYTES,
    );
    expect(resolveVideoShape(undefined, { chunkSizeBytes: -5 }).chunkSizeBytes).toBe(
      DEFAULT_CHUNK_SIZE_BYTES,
    );
  });

  it("warns only for the reconciliation that refuses a stated choice", () => {
    const logger = createRecordingLogger();
    const log = createLog({ sink: logger, level: "warn" });

    warnIfEvictionDowngraded(resolveVideoShape(undefined, { videoEvictionMode: "chunk" }), log);
    expect(logger.records).toEqual([]);

    warnIfEvictionDowngraded(
      resolveVideoShape(undefined, {
        videoStorageMode: "whole",
        videoEvictionMode: "chunk",
      }),
      log,
    );
    expect(logger.records).toHaveLength(1);
    expect(logger.records[0]).toMatchObject({
      level: "warn",
      event: "config.option_downgraded",
      context: {
        field: "videoEvictionMode",
        reason: "chunk-eviction-needs-chunk-storage",
      },
    });
  });

  it("stays silent when no log is supplied, as a standalone utility should", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    warnIfEvictionDowngraded(
      resolveVideoShape(undefined, {
        videoStorageMode: "whole",
        videoEvictionMode: "chunk",
      }),
    );
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });
});

describe("physicalStorageMode", () => {
  it("picks the layout that delivers each shape on this adapter", () => {
    expect(physicalStorageMode("whole", true)).toBe("sparse");
    expect(physicalStorageMode("chunk", true)).toBe("segmented");
    // Without random access there is only one shape available, so both
    // requests land on blob-per-range.
    expect(physicalStorageMode("whole", false)).toBe("chunked");
    expect(physicalStorageMode("chunk", false)).toBe("chunked");
  });
});
