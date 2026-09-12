import { describe, it, expect, beforeEach, vi } from "vitest";
import { createCompositeManager } from "../composite.js";
import type { CompositeManagerDeps } from "../composite.js";
import { MemoryStorageAdapter } from "../storage/memory-storage.js";
import type { VideoShape } from "../types.js";

/** A KV adapter with no writeAt/readAt — forces sparse→chunked degrade + RMW. */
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

function u8(buf: ArrayBuffer | null): number[] {
  return buf ? Array.from(new Uint8Array(buf)) : [];
}

describe("composite — Layer 1 (offset-addressed)", () => {
  let storage: MemoryStorageAdapter;
  let manager: ReturnType<typeof createCompositeManager>;

  beforeEach(() => {
    storage = new MemoryStorageAdapter();
    manager = createCompositeManager({ storage });
  });

  it("writeChunk + readChunk round-trips", async () => {
    const c = manager.composite("parent");
    await c.writeChunk(0, bytes(10, 20, 30, 40, 50));
    expect(u8(await c.readChunk(0, 5))).toEqual([10, 20, 30, 40, 50]);
  });

  it("readChunk returns null when the range is not fully present", async () => {
    const c = manager.composite("parent");
    await c.writeChunk(0, bytes(1, 2, 3, 4));
    expect(await c.readChunk(0, 8)).toBeNull();
  });

  it("ranges() reports merged coverage", async () => {
    const c = manager.composite("parent");
    await c.writeChunk(0, ramp(4));
    await c.writeChunk(4, ramp(4, 4));
    expect(await c.ranges()).toEqual([{ fromBytes: 0, toBytes: 8 }]);
  });

  it("evictChunk drops coverage so readChunk returns null", async () => {
    const c = manager.composite("parent");
    await c.writeChunk(0, ramp(4));
    await c.evictChunk(0, 4);
    expect(await c.readChunk(0, 4)).toBeNull();
    expect(await c.ranges()).toEqual([]);
  });

  it("invokes parent/chunk lifecycle hooks for eviction wiring", async () => {
    const onParent = vi.fn();
    const onChunkWritten = vi.fn();
    const onChunkEvicted = vi.fn();
    const deps: CompositeManagerDeps = {
      storage,
      onParent,
      onChunkWritten,
      onChunkEvicted,
    };
    const c = createCompositeManager(deps).composite("p", { ttl: 60 });

    await c.writeChunk(0, ramp(4));
    await c.writeChunk(4, ramp(4));
    await c.evictChunk(0, 4);

    expect(onParent).toHaveBeenCalledTimes(1); // once per handle, on first write
    expect(onParent).toHaveBeenCalledWith("p", expect.objectContaining({ ttl: 60 }));
    expect(onChunkWritten).toHaveBeenCalledWith("p", 0, 4);
    expect(onChunkWritten).toHaveBeenCalledWith("p", 4, 8);
    expect(onChunkEvicted).toHaveBeenCalledWith("p", 0, 4);
  });
});

describe("composite — Layer 2 (members)", () => {
  let storage: MemoryStorageAdapter;
  let manager: ReturnType<typeof createCompositeManager>;

  beforeEach(() => {
    storage = new MemoryStorageAdapter();
    manager = createCompositeManager({ storage });
  });

  it("write + read a member by id", async () => {
    const m = manager.composite("video").members();
    await m.write("https://cdn/seg0.ts", bytes(1, 2, 3));
    expect(u8(await m.read("https://cdn/seg0.ts"))).toEqual([1, 2, 3]);
  });

  it("read of an unknown member is null; has() reflects presence", async () => {
    const m = manager.composite("video").members();
    expect(await m.read("missing")).toBeNull();
    expect(await m.has("missing")).toBe(false);
    await m.write("seg", bytes(9));
    expect(await m.has("seg")).toBe(true);
  });

  it("supports byte-range member ids (url#start-end)", async () => {
    const m = manager.composite("video").members();
    await m.write("https://cdn/v.mp4#0-99", ramp(100));
    await m.write("https://cdn/v.mp4#100-149", ramp(50, 100));
    expect(u8(await m.read("https://cdn/v.mp4#0-99"))).toEqual(u8(ramp(100)));
    expect(u8(await m.read("https://cdn/v.mp4#100-149"))).toEqual(u8(ramp(50, 100)));
  });

  it("appends members at distinct, non-overlapping offsets", async () => {
    const c = manager.composite("video");
    const m = c.members();
    await m.write("a", ramp(4, 1));
    await m.write("b", ramp(6, 100));
    // Contiguous append from 0 → single merged coverage range [0,10).
    expect(await c.ranges()).toEqual([{ fromBytes: 0, toBytes: 10 }]);
    expect(u8(await m.read("a"))).toEqual(u8(ramp(4, 1)));
    expect(u8(await m.read("b"))).toEqual(u8(ramp(6, 100)));
  });

  it("re-writing the same id+size reuses the offset (idempotent allocation)", async () => {
    const c = manager.composite("video");
    const m = c.members();
    await m.write("a", ramp(4));
    await m.write("a", ramp(4, 9)); // overwrite, same length
    await m.write("b", ramp(4));
    // b must land at offset 4 (not 8) — a's slot was reused, cursor unchanged.
    expect(await c.ranges()).toEqual([{ fromBytes: 0, toBytes: 8 }]);
    expect(u8(await m.read("a"))).toEqual(u8(ramp(4, 9)));
  });

  it("list() reports id, size, and presence", async () => {
    const m = manager.composite("video").members();
    await m.write("a", ramp(4));
    await m.write("b", ramp(6));
    const list = await m.list();
    expect(list).toEqual(
      expect.arrayContaining([
        { id: "a", size: 4, present: true },
        { id: "b", size: 6, present: true },
      ]),
    );
  });

  it("evicting the backing chunk flips the member to present:false", async () => {
    const c = manager.composite("video");
    const m = c.members();
    await m.write("a", ramp(4)); // [0,4)
    await m.write("b", ramp(6)); // [4,10)
    await c.evictChunk(0, 4); // drop a's bytes
    expect(await m.has("a")).toBe(false);
    expect(await m.read("a")).toBeNull();
    expect(await m.has("b")).toBe(true);
    const list = await m.list();
    expect(list.find((x) => x.id === "a")?.present).toBe(false);
    expect(list.find((x) => x.id === "b")?.present).toBe(true);
  });

  it("evict(memberId) drops bytes but retains the slot (present:false, re-writable)", async () => {
    const c = manager.composite("video");
    const m = c.members();
    await m.write("a", ramp(4)); // [0,4)
    await m.write("b", ramp(6, 100)); // [4,10)

    await m.evict("a");
    expect(await m.has("a")).toBe(false);
    expect(await m.read("a")).toBeNull();
    // Slot record retained → still listed, just not present.
    const list = await m.list();
    expect(list.find((x) => x.id === "a")).toEqual({ id: "a", size: 4, present: false });
    expect(await m.has("b")).toBe(true);

    // Re-writing the same id+size reuses the freed slot (cursor unchanged):
    // b stays at [4,10), so coverage is the full [0,10) again.
    await m.write("a", ramp(4, 7));
    expect(await m.has("a")).toBe(true);
    expect(u8(await m.read("a"))).toEqual(u8(ramp(4, 7)));
    expect(await c.ranges()).toEqual([{ fromBytes: 0, toBytes: 10 }]);
  });

  it("evict(memberId) of an unknown member is a no-op", async () => {
    const m = manager.composite("video").members();
    await expect(m.evict("never-written")).resolves.toBeUndefined();
  });

  it("forwards eviction to the chunk-evicted hook", async () => {
    const onChunkEvicted = vi.fn();
    const m = createCompositeManager({ storage, onChunkEvicted })
      .composite("video")
      .members();
    await m.write("seg", ramp(4));
    await m.evict("seg");
    expect(onChunkEvicted).toHaveBeenCalledWith("video", 0, 4);
  });

  it("persists the member map + bytes (reload-safe across managers)", async () => {
    await manager.composite("video").members().write("a", ramp(4, 1));
    await manager.composite("video").members().write("b", ramp(4, 5));

    // Fresh manager (new locks, new in-memory state) over the SAME storage.
    const reloaded = createCompositeManager({ storage });
    const c2 = reloaded.composite("video");
    const m2 = c2.members();
    expect(u8(await m2.read("a"))).toEqual(u8(ramp(4, 1)));
    expect(u8(await m2.read("b"))).toEqual(u8(ramp(4, 5)));

    // Allocator cursor survived: a new member appends after b (no overlap).
    await m2.write("c", ramp(4, 9));
    expect(await c2.ranges()).toEqual([{ fromBytes: 0, toBytes: 12 }]);
    expect(u8(await m2.read("c"))).toEqual(u8(ramp(4, 9)));
  });

  it("forwards per-member ttl to the chunk hook", async () => {
    const onChunkWritten = vi.fn();
    const m = createCompositeManager({ storage, onChunkWritten })
      .composite("video")
      .members();
    await m.write("seg", ramp(4), { ttl: 3600 });
    expect(onChunkWritten).toHaveBeenCalledWith("video", 0, 4, 3600);
  });

  it("serialises concurrent member writes without colliding (atomic allocator)", async () => {
    const c = manager.composite("video");
    const m = c.members();
    const N = 25;
    const segLen = 8;

    // Fire all writes concurrently; each member has a unique byte signature.
    await Promise.all(
      Array.from({ length: N }, (_, i) =>
        m.write(`seg${i}`, ramp(segLen, i + 1)),
      ),
    );

    // No lost manifest updates and no overlap → one contiguous range [0, N*segLen).
    expect(await c.ranges()).toEqual([{ fromBytes: 0, toBytes: N * segLen }]);

    // Every member reads back its exact, uncorrupted bytes (proves distinct offsets).
    for (let i = 0; i < N; i++) {
      expect(u8(await m.read(`seg${i}`))).toEqual(u8(ramp(segLen, i + 1)));
    }
    expect(await m.list()).toHaveLength(N);
  });
});

describe.each<VideoShape>(["whole", "chunk"])(
  "composite — members over %s storage",
  (shape) => {
    it("round-trips, reports presence, and evicts via coverage", async () => {
      const storage = new MemoryStorageAdapter();
      const c = createCompositeManager({ storage }).composite("video", {
        videoStorageMode: shape,
        chunkSizeBytes: 16,
      });
      const m = c.members();

      await m.write("a", ramp(20, 1));
      await m.write("b", ramp(12, 50));

      expect(u8(await m.read("a"))).toEqual(u8(ramp(20, 1)));
      expect(u8(await m.read("b"))).toEqual(u8(ramp(12, 50)));
      expect(await m.has("a")).toBe(true);

      await c.evictChunk(0, 20); // a occupies [0,20)
      expect(await m.has("a")).toBe(false);
      // b still resolvable from coverage regardless of physical mode.
      expect(await m.has("b")).toBe(true);
    });
  },
);

describe("composite — KV-only adapter (no writeAt/readAt)", () => {
  it("stores a whole-shaped composite in chunks and still serves members", async () => {
    const storage = new KvOnlyAdapter();
    const c = createCompositeManager({ storage }).composite("video", {
      videoStorageMode: "whole",
    });
    const m = c.members();
    await m.write("a", ramp(8, 1));
    await m.write("b", ramp(8, 9));
    expect(u8(await m.read("a"))).toEqual(u8(ramp(8, 1)));
    expect(u8(await m.read("b"))).toEqual(u8(ramp(8, 9)));
    expect(await c.ranges()).toEqual([{ fromBytes: 0, toBytes: 16 }]);
  });
});
