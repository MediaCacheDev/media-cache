/**
 * §9 (storage-vs-index-what-lives-where.md) - packed chunk table as the single
 * source of truth, with tier-driven persistence:
 *
 * - tier-2 (`granularChunks`): a chunk mutation persists as ONE O(1)
 *   `putChunk`/`deleteChunk`; the parent record is NOT rewritten and is stored
 *   with its `chunks` field stripped; load rehydrates via `getChunks`.
 * - tier-1 (granular entries only): the packed table rides the parent record.
 * - tier-0 (blob): the packed table rides the index blob.
 *
 * These tests pin intended behaviour == actual behaviour (per-call assertions
 * on fake adapters) so the tiers can't silently drift again.
 */
import { describe, it, expect, vi } from "vitest";
import { MetadataStore } from "../metadata-store.js";
import { MemoryStorageAdapter } from "../storage/memory-storage.js";
import { MemoryIndexAdapter } from "../index-storage.js";
import type { IndexAdapter, IndexCapabilities } from "../index-storage.js";
import { EvictionManager } from "../eviction.js";
import { CacheEventEmitter } from "../event-emitter.js";
import { PluginRunner } from "../plugin-runner.js";
import { RangeStore } from "../range-store.js";
import { MediaCache } from "../media-cache.js";
import type { CacheEntry, ChunkMeta } from "../types.js";

class Tier2IndexAdapter implements IndexAdapter {
  readonly capabilities: IndexCapabilities = {
    granularEntries: true,
    granularChunks: true,
    query: false,
    append: false,
    atomic: false,
  };
  blobs = new Map<string, string>();
  entries = new Map<string, CacheEntry>();
  chunks = new Map<string, ChunkMeta>();

  async getBlob(k: string) { return this.blobs.get(k) ?? null; }
  async setBlob(k: string, v: string) { this.blobs.set(k, v); }
  async deleteBlob(k: string) { this.blobs.delete(k); }
  async getEntry(k: string) { return this.entries.get(k) ?? null; }
  async putEntry(e: CacheEntry) { this.entries.set(e.cacheKey, structuredClone(e)); }
  async deleteEntry(k: string) { this.entries.delete(k); }
  async *iterate() { for (const e of this.entries.values()) yield structuredClone(e); }
  async putChunk(p: string, id: string, meta: ChunkMeta) { this.chunks.set(`${p}\u0000${id}`, { ...meta }); }
  async deleteChunk(p: string, id: string) { this.chunks.delete(`${p}\u0000${id}`); }
  async getChunks(p: string) {
    const out: Record<string, ChunkMeta> = {};
    for (const [k, v] of this.chunks) {
      const [parent, id] = k.split("\u0000");
      if (parent === p) out[id] = v;
    }
    return out;
  }
}

/** Tier-1 only: granular entries, NO granular chunks. */
class Tier1IndexAdapter implements IndexAdapter {
  readonly capabilities: IndexCapabilities = {
    granularEntries: true,
    granularChunks: false,
    query: false,
    append: false,
    atomic: false,
  };
  blobs = new Map<string, string>();
  entries = new Map<string, CacheEntry>();

  async getBlob(k: string) { return this.blobs.get(k) ?? null; }
  async setBlob(k: string, v: string) { this.blobs.set(k, v); }
  async deleteBlob(k: string) { this.blobs.delete(k); }
  async getEntry(k: string) { return this.entries.get(k) ?? null; }
  async putEntry(e: CacheEntry) { this.entries.set(e.cacheKey, structuredClone(e)); }
  async deleteEntry(k: string) { this.entries.delete(k); }
  async *iterate() { for (const e of this.entries.values()) yield structuredClone(e); }
}

function makeEntry(cacheKey: string, overrides: Partial<CacheEntry> = {}): CacheEntry {
  return {
    cacheKey,
    url: `https://cdn.test/${cacheKey}`,
    filename: cacheKey,
    size: 100,
    contentType: null,
    etag: null,
    lastModified: null,
    createdAt: Date.now(),
    lastAccessedAt: Date.now(),
    expiresAt: null,
    ttl: null,
    strategy: "cache-first",
    tags: [],
    version: null,
    storedHash: null,
    headers: {},
    bytesReceived: 100,
    totalBytes: null,
    complete: true,
    stale: false,
    signedUrlExpiresAt: null,
    swrExpiresAt: null,
    score: 1.0,
    accessCount: 1,
    pinned: false,
    ...overrides,
  };
}

// ─── Tier-2: O(1) chunk persistence ──────────────────────────

describe("packed chunks - tier-2 (granularChunks)", () => {
  it("a chunk mutation flushes as one putChunk and does NOT re-put the parent", async () => {
    const adapter = new Tier2IndexAdapter();
    const putEntry = vi.spyOn(adapter, "putEntry");
    const putChunk = vi.spyOn(adapter, "putChunk");
    const store = new MetadataStore(new MemoryStorageAdapter(), adapter);

    store.set("video", makeEntry("video", { videoEvictionMode: "chunk" }));
    await store.persist();
    putEntry.mockClear();

    // Only a chunk changes → exactly one putChunk, zero putEntry.
    store.upsertChunkMeta("video", 0, 100);
    await store.persist();
    expect(putChunk).toHaveBeenCalledTimes(1);
    expect(putChunk).toHaveBeenCalledWith(
      "video",
      "0-100",
      expect.objectContaining({ offset: 0, length: 100 }),
    );
    expect(putEntry).not.toHaveBeenCalled();

    // N more chunks → N putChunk calls, still no parent rewrite (O(1) each).
    putChunk.mockClear();
    for (let i = 1; i <= 5; i++) store.upsertChunkMeta("video", i * 100, (i + 1) * 100);
    await store.persist();
    expect(putChunk).toHaveBeenCalledTimes(5);
    expect(putEntry).not.toHaveBeenCalled();
  });

  it("parent records are stored with the chunks field STRIPPED", async () => {
    const adapter = new Tier2IndexAdapter();
    const store = new MetadataStore(new MemoryStorageAdapter(), adapter);

    store.set("video", makeEntry("video", { videoEvictionMode: "chunk" }));
    store.upsertChunkMeta("video", 0, 100);
    // Touch the parent so it flushes AFTER the table exists in memory.
    store.updateLastAccess("video");
    await store.persist();

    const stored = adapter.entries.get("video")!;
    expect(stored.chunks).toBeUndefined();
    // …while the in-memory parent keeps its table.
    expect(store.get("video")!.chunks!["0-100"]).toBeDefined();
    // And the chunk landed as its own record.
    expect(adapter.chunks.get("video\u00000-100")).toBeDefined();
  });

  it("removeChunkMeta flushes as one deleteChunk", async () => {
    const adapter = new Tier2IndexAdapter();
    const deleteChunk = vi.spyOn(adapter, "deleteChunk");
    const store = new MetadataStore(new MemoryStorageAdapter(), adapter);

    store.set("video", makeEntry("video", { videoEvictionMode: "chunk" }));
    store.upsertChunkMeta("video", 0, 100);
    await store.persist();

    store.removeChunkMeta("video", 0, 100);
    await store.persist();
    expect(deleteChunk).toHaveBeenCalledTimes(1);
    expect(deleteChunk).toHaveBeenCalledWith("video", "0-100");
    expect(adapter.chunks.size).toBe(0);
  });

  it("load rehydrates the packed table via getChunks", async () => {
    const adapter = new Tier2IndexAdapter();
    const s1 = new MetadataStore(new MemoryStorageAdapter(), adapter);
    s1.set("video", makeEntry("video", { videoEvictionMode: "chunk" }));
    s1.upsertChunkMeta("video", 0, 100, 111, 60);
    s1.upsertChunkMeta("video", 100, 300, 222);
    await s1.persist();

    const s2 = new MetadataStore(new MemoryStorageAdapter(), adapter);
    await s2.load();
    const table = s2.get("video")!.chunks!;
    expect(Object.keys(table).sort()).toEqual(["0-100", "100-300"]);
    expect(table["0-100"].ttl).toBe(60);
    expect(table["100-300"].length).toBe(200);
    // Synthesized eviction rows come back too.
    expect(s2.getChunks("video").map((c) => c.cacheKey)).toEqual([
      "video:range:0-100",
      "video:range:100-300",
    ]);
  });

  it("deleting the parent cascades deleteChunk for every chunk record", async () => {
    const adapter = new Tier2IndexAdapter();
    const store = new MetadataStore(new MemoryStorageAdapter(), adapter);
    store.set("video", makeEntry("video", { videoEvictionMode: "chunk" }));
    store.upsertChunkMeta("video", 0, 100);
    store.upsertChunkMeta("video", 100, 200);
    await store.persist();
    expect(adapter.chunks.size).toBe(2);

    store.delete("video");
    await store.persist();
    expect(adapter.entries.has("video")).toBe(false);
    expect(adapter.chunks.size).toBe(0);
  });

  it("clear() cascades chunk-record deletion", async () => {
    const adapter = new Tier2IndexAdapter();
    const store = new MetadataStore(new MemoryStorageAdapter(), adapter);
    store.set("video", makeEntry("video", { videoEvictionMode: "chunk" }));
    store.upsertChunkMeta("video", 0, 100);
    await store.persist();

    store.clear();
    await store.persist();
    expect(adapter.entries.size).toBe(0);
    expect(adapter.chunks.size).toBe(0);
  });

  it("through mode: each chunk write is one immediate putChunk", async () => {
    const adapter = new Tier2IndexAdapter();
    const putChunk = vi.spyOn(adapter, "putChunk");
    const store = new MetadataStore(new MemoryStorageAdapter(), adapter, {
      mode: "through",
    });
    store.set("video", makeEntry("video", { videoEvictionMode: "chunk" }));
    store.schedulePersist();
    await Promise.resolve();

    store.upsertChunkMeta("video", 0, 100);
    store.schedulePersist();
    await Promise.resolve();
    expect(putChunk).toHaveBeenCalledTimes(1);
  });
});

// ─── Tier-1 / tier-0: table rides the parent ─────────────────

describe("packed chunks - tier-1 (entries only) and tier-0 (blob)", () => {
  it("tier-1: a chunk mutation dirties the parent; record embeds the table", async () => {
    const adapter = new Tier1IndexAdapter();
    const putEntry = vi.spyOn(adapter, "putEntry");
    const store = new MetadataStore(new MemoryStorageAdapter(), adapter);

    store.set("video", makeEntry("video", { videoEvictionMode: "chunk" }));
    await store.persist();
    putEntry.mockClear();

    store.upsertChunkMeta("video", 0, 100);
    await store.persist();
    expect(putEntry).toHaveBeenCalledTimes(1);
    expect(adapter.entries.get("video")!.chunks!["0-100"]).toBeDefined();

    // Round-trip.
    const s2 = new MetadataStore(new MemoryStorageAdapter(), adapter);
    await s2.load();
    expect(s2.get("video")!.chunks!["0-100"].length).toBe(100);
  });

  it("tier-0: the table round-trips inside the index blob", async () => {
    const adapter = new MemoryIndexAdapter();
    const s1 = new MetadataStore(new MemoryStorageAdapter(), adapter);
    s1.set("video", makeEntry("video", { videoEvictionMode: "chunk" }));
    s1.upsertChunkMeta("video", 0, 100);
    await s1.persist();

    const s2 = new MetadataStore(new MemoryStorageAdapter(), adapter);
    await s2.load();
    expect(s2.get("video")!.chunks!["0-100"].offset).toBe(0);
    expect(s2.getChunks("video")).toHaveLength(1);
  });
});

// ─── Eviction integration on the packed model ────────────────

describe("packed chunks - eviction integration", () => {
  function makeEviction(storage: MemoryStorageAdapter, metadata: MetadataStore, maxSize: number | null = null) {
    const rangeStore = new RangeStore(storage);
    const eviction = new EvictionManager(
      storage,
      metadata,
      new CacheEventEmitter(),
      new PluginRunner([]),
      maxSize,
      null,
      "lru",
      undefined,
      undefined,
      undefined,
      async (parentCacheKey, start, end) => {
        await rangeStore.deleteRange(parentCacheKey, start, end);
      },
    );
    return { eviction, rangeStore };
  }

  it("removeExpired sweeps packed-table chunk TTLs (bytes + record)", async () => {
    const storage = new MemoryStorageAdapter();
    const metadata = new MetadataStore(storage);
    const { eviction, rangeStore } = makeEviction(storage, metadata);

    metadata.set("video", makeEntry("video", { videoEvictionMode: "chunk", size: 200 }));
    await rangeStore.writeRange("video", 0, new ArrayBuffer(100));
    await rangeStore.writeRange("video", 100, new ArrayBuffer(100));
    // Chunk 0 expired 10s ago (ttl 1s, created 11s ago); chunk 1 fresh.
    metadata.upsertChunkMeta("video", 0, 100, Date.now() - 11_000, 1);
    metadata.upsertChunkMeta("video", 100, 200, Date.now(), 3600);

    await eviction.removeExpired();

    const table = metadata.get("video")!.chunks!;
    expect(table["0-100"]).toBeUndefined();
    expect(table["100-200"]).toBeDefined();
    const map = await rangeStore.getRangeMap("video");
    expect(map.contains(0, 100)).toBe(false);
    expect(map.contains(100, 200)).toBe(true);
  });

  it("size sweep evicts LRU chunks from the packed table until under budget", async () => {
    const storage = new MemoryStorageAdapter();
    const metadata = new MetadataStore(storage);
    const CHUNK = 1000;
    const { eviction, rangeStore } = makeEviction(storage, metadata, 2 * CHUNK);

    metadata.set("video", makeEntry("video", { videoEvictionMode: "chunk", size: 3 * CHUNK }));
    for (let i = 0; i < 3; i++) {
      await rangeStore.writeRange("video", i * CHUNK, new ArrayBuffer(CHUNK));
      metadata.upsertChunkMeta("video", i * CHUNK, (i + 1) * CHUNK, 1000 + i);
    }

    await eviction.enforceSizeLimit();

    // Oldest chunk (offset 0) evicted first; newer ones survive.
    const table = metadata.get("video")!.chunks!;
    expect(table[`0-${CHUNK}`]).toBeUndefined();
    expect(Object.keys(table).length).toBeLessThan(3);
    expect(table[`${2 * CHUNK}-${3 * CHUNK}`]).toBeDefined();
  });

  it("video-granularity: chunks are NOT independent candidates - the parent is the unit", async () => {
    const storage = new MemoryStorageAdapter();
    const metadata = new MetadataStore(storage);
    const { eviction, rangeStore } = makeEviction(storage, metadata);

    // Whole-video eviction granularity, but chunk metadata still tracked.
    metadata.set("video", makeEntry("video", { videoEvictionMode: "whole", size: 200 }));
    await rangeStore.writeRange("video", 0, new ArrayBuffer(100));
    await rangeStore.writeRange("video", 100, new ArrayBuffer(100));
    metadata.upsertChunkMeta("video", 0, 100);
    metadata.upsertChunkMeta("video", 100, 200);

    // The candidate is the parent itself - never synthesized chunk rows.
    const candidates = metadata.getEvictionCandidates(10);
    expect(candidates.map((c) => c.cacheKey)).toEqual(["video"]);
    expect(candidates[0].parentCacheKey).toBeUndefined();

    // TTL sweep also treats the video as a unit: per-chunk TTLs are not
    // surfaced for video-granularity parents.
    metadata.upsertChunkMeta("video", 0, 100, Date.now() - 11_000, 1);
    expect(metadata.getExpired().map((e) => e.cacheKey)).toEqual([]);

    // Evicting the parent removes bytes + table + entry in one operation.
    await eviction.evict("video", "test");
    expect(metadata.get("video")).toBeNull();
    const map = await rangeStore.getRangeMap("video");
    expect(map.isEmpty()).toBe(true);
  });

  it("evicting the last chunk drops the parent entry", async () => {
    const storage = new MemoryStorageAdapter();
    const metadata = new MetadataStore(storage);
    const { eviction, rangeStore } = makeEviction(storage, metadata);

    metadata.set("video", makeEntry("video", { videoEvictionMode: "chunk", size: 100 }));
    await rangeStore.writeRange("video", 0, new ArrayBuffer(100));
    metadata.upsertChunkMeta("video", 0, 100);

    await eviction.evict("video:range:0-100", "test");
    expect(metadata.get("video")).toBeNull();
  });
});

// ─── End-to-end through MediaCache with a tier-2 adapter ─

describe("packed chunks - media-cache round-trip on a tier-2 adapter", () => {
  it("composite writes persist chunk records; reload rehydrates; no child rows", async () => {
    const storage = new MemoryStorageAdapter();
    const adapter = new Tier2IndexAdapter();
    const KEY = "https://cdn.example.com/video.m3u8";

    let cache = new MediaCache({ storage, request: vi.fn(), indexStorage: adapter });
    const m = cache.composite(KEY, { composite: { format: "hls" } }).members();
    await m.write("a", new ArrayBuffer(4));
    await m.write("b", new ArrayBuffer(6));
    // destroy() flushes fire-and-forget; flush deterministically for assertions.
    await (cache as any)._metadata.persist();
    cache.destroy();

    // Chunk records actually landed in the tier-2 store (they were silently
    // never written before §9), namespaced under `mediacache::`.
    const chunkKeys = [...adapter.chunks.keys()];
    expect(chunkKeys.sort()).toEqual([
      `mediacache::${KEY}\u00000-4`,
      `mediacache::${KEY}\u00004-10`,
    ]);
    // Parent record has no embedded table.
    expect(adapter.entries.get(`mediacache::${KEY}`)!.chunks).toBeUndefined();
    // No per-chunk child rows were persisted.
    expect([...adapter.entries.keys()].filter((k) => /:range:\d+-\d+$/.test(k))).toEqual([]);

    // Reload: packed table rehydrates, members replay, eviction rows synthesize.
    cache = new MediaCache({ storage, request: vi.fn(), indexStorage: adapter });
    await cache.has(KEY); // ensure initialized
    const entry = cache.getEntrySync(KEY)!;
    expect(Object.keys(entry.chunks ?? {}).sort()).toEqual(["0-4", "4-10"]);
    expect((await cache.listChunks(KEY)).map((c) => c.cacheKey)).toEqual([
      `${KEY}:range:0-4`,
      `${KEY}:range:4-10`,
    ]);
    const members = cache.composite(KEY).members();
    expect(await members.has("a")).toBe(true);
    expect(await members.has("b")).toBe(true);
    cache.destroy();
  });

  it("progressive path (_registerVideoChunk) uses the packed table too", async () => {
    const storage = new MemoryStorageAdapter();
    const adapter = new Tier2IndexAdapter();
    const cache = new MediaCache({ storage, request: vi.fn(), indexStorage: adapter });
    await cache.has("vid.mp4"); // ensure initialized

    cache._registerVideoChunk("vid.mp4", "https://cdn/vid.mp4", 0, 100, 0);
    cache._registerVideoChunk("vid.mp4", "https://cdn/vid.mp4", 100, 200, 1);

    const entry = cache.getEntrySync("vid.mp4")!;
    expect(Object.keys(entry.chunks ?? {}).sort()).toEqual(["0-100", "100-200"]);
    // No child rows in the index map.
    expect(cache.getEntrySync("vid.mp4:range:0-100")).toBeNull();

    await (cache as any)._metadata.persist();
    cache.destroy();
    expect(adapter.chunks.has("mediacache::vid.mp4\u00000-100")).toBe(true);
    expect(adapter.chunks.has("mediacache::vid.mp4\u0000100-200")).toBe(true);
  });
});
