import { describe, it, expect, vi, beforeEach } from "vitest";
import { createMediaCache } from "../media-cache.js";
import { MemoryStorageAdapter } from "../storage/memory-storage.js";
import { RangeStore } from "../range-store.js";
import type { MediaCache } from "../types.js";

/**
 * Phase 1.7 - eviction wiring through the real cache.
 *
 * Member writes register ONE parent entry whose packed chunk table (§9) is the
 * single source of truth for per-chunk metadata (no per-chunk child rows - the
 * eviction engine synthesizes candidates from the table), and dropping a
 * chunk's bytes via `RangeStore.deleteRange` - exactly what the eviction
 * engine's chunk-evict callback does - flips the affected member to
 * `present:false` while leaving its neighbours intact, because presence is
 * derived from RangeStore coverage.
 */

function ramp(len: number, base = 0): ArrayBuffer {
  const a = new Uint8Array(len);
  for (let i = 0; i < len; i++) a[i] = (base + i) & 0xff;
  return a.buffer as ArrayBuffer;
}

const KEY = "https://cdn.example.com/video.m3u8";

describe("composite eviction through the real cache", () => {
  let storage: MemoryStorageAdapter;
  let cache: MediaCache;

  beforeEach(() => {
    storage = new MemoryStorageAdapter();
    cache = createMediaCache({ storage, request: vi.fn() });
  });

  it("registers a parent entry with packed chunk records for members (no child rows)", async () => {
    const m = cache.composite(KEY, { composite: { format: "hls" } }).members();
    await m.write("a", ramp(4)); // [0,4)
    await m.write("b", ramp(6)); // [4,10)

    expect(cache.getEntrySync(KEY)).not.toBeNull();
    // §9: chunk metadata lives ONLY in the parent's packed table - per-chunk
    // index entries are never materialised.
    expect(cache.getEntrySync(`${KEY}:range:0-4`)).toBeNull();
    expect(cache.getEntrySync(`${KEY}:range:4-10`)).toBeNull();
    const chunks = cache.getEntrySync(KEY)!.chunks!;
    expect(Object.keys(chunks).sort()).toEqual(["0-4", "4-10"]);
    // The eviction surface still sees per-chunk rows, synthesized on demand.
    expect((await cache.listChunks(KEY)).map((c) => c.key)).toEqual([
      `${KEY}:range:0-4`,
      `${KEY}:range:4-10`,
    ]);
  });

  it("deleteRange (eviction callback) flips the member to present:false", async () => {
    const m = cache.composite(KEY).members();
    await m.write("a", ramp(4)); // [0,4)
    await m.write("b", ramp(6)); // [4,10)

    // Mimic the eviction engine's chunk-evict callback (a separate RangeStore
    // over the same storage, like `evictionRangeStore`).
    await new RangeStore(storage).deleteRange("mediacache::" + KEY, 0, 4);

    const members = cache.composite(KEY).members();
    expect(await members.has("a")).toBe(false);
    expect(await members.read("a")).toBeNull();
    expect(await members.has("b")).toBe(true);

    const list = await members.list();
    expect(list.find((x) => x.id === "a")?.present).toBe(false);
    expect(list.find((x) => x.id === "b")?.present).toBe(true);
  });

  // ── Phase 2: packed chunk table (design §6) ──────────────────────────────

  it("maintains a packed chunk table on the parent (one record per chunk)", async () => {
    const m = cache.composite(KEY, { composite: { format: "hls" } }).members();
    await m.write("a", ramp(4)); // [0,4)
    await m.write("b", ramp(6)); // [4,10)

    const parent = cache.getEntrySync(KEY);
    expect(parent?.chunks).toBeDefined();
    const chunks = parent!.chunks!;
    expect(Object.keys(chunks).sort()).toEqual(["0-4", "4-10"]);
    expect(chunks["0-4"]).toMatchObject({ offset: 0, length: 4 });
    expect(chunks["4-10"]).toMatchObject({ offset: 4, length: 6 });
    expect(chunks["0-4"].createdAt).toBeGreaterThan(0);
    expect(chunks["0-4"].lastAccessedAt).toBeGreaterThan(0);

    // bytesReceived (aggregated) equals Σ packed chunk lengths.
    const packedBytes = Object.values(chunks).reduce((s, c) => s + c.length, 0);
    expect(packedBytes).toBe(10);
  });

  it("drops the packed record when a member is evicted", async () => {
    const m = cache.composite(KEY).members();
    await m.write("a", ramp(4)); // [0,4)
    await m.write("b", ramp(6)); // [4,10)
    await m.evict("a");

    const parent = cache.getEntrySync(KEY);
    const chunks = parent!.chunks!;
    expect(Object.keys(chunks)).toEqual(["4-10"]);
    expect(chunks["0-4"]).toBeUndefined();
  });
});
