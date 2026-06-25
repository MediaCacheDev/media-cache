import { describe, it, expect, vi, beforeEach } from "vitest";
import { createMediaCache } from "../media-cache.js";
import { MemoryStorageAdapter } from "../storage/memory-storage.js";
import { RangeStore } from "../range-store.js";
import type { MediaCache } from "../types.js";

/**
 * Phase 1.7 — eviction wiring through the real cache.
 *
 * Member writes register a parent entry plus per-chunk metadata entries (so the
 * eviction engine can target individual chunks), and dropping a chunk's bytes
 * via `RangeStore.deleteRange` — exactly what the eviction engine's chunk-evict
 * callback does — flips the affected member to `present:false` while leaving its
 * neighbours intact, because presence is derived from RangeStore coverage.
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

  it("registers a parent entry and per-chunk metadata entries for members", async () => {
    const m = cache.composite(KEY, { composite: { format: "hls" } }).members();
    await m.write("a", ramp(4)); // [0,4)
    await m.write("b", ramp(6)); // [4,10)

    expect(cache.getEntrySync(KEY)).not.toBeNull();
    expect(cache.getEntrySync(`${KEY}:range:0-4`)).not.toBeNull();
    expect(cache.getEntrySync(`${KEY}:range:4-10`)).not.toBeNull();
  });

  it("deleteRange (eviction callback) flips the member to present:false", async () => {
    const m = cache.composite(KEY).members();
    await m.write("a", ramp(4)); // [0,4)
    await m.write("b", ramp(6)); // [4,10)

    // Mimic the eviction engine's chunk-evict callback (a separate RangeStore
    // over the same storage, like `evictionRangeStore`).
    await new RangeStore(storage).deleteRange(KEY, 0, 4);

    const members = cache.composite(KEY).members();
    expect(await members.has("a")).toBe(false);
    expect(await members.read("a")).toBeNull();
    expect(await members.has("b")).toBe(true);

    const list = await members.list();
    expect(list.find((x) => x.id === "a")?.present).toBe(false);
    expect(list.find((x) => x.id === "b")?.present).toBe(true);
  });
});
