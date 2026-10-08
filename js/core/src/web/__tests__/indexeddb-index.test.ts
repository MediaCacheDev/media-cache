// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { describe, it, expect, beforeEach } from "vitest";
import { IndexedDBIndexAdapter } from "../storage/indexeddb-index.js";
import type { CacheEntry, ChunkMeta } from "../../types.js";

function makeEntry(cacheKey: string, overrides: Partial<CacheEntry> = {}): CacheEntry {
  return {
    cacheKey,
    url: `https://cdn.test/${cacheKey}`,
    filename: cacheKey,
    size: 100,
    contentType: "application/octet-stream",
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

describe("IndexedDBIndexAdapter", () => {
  let index: IndexedDBIndexAdapter;

  beforeEach(() => {
    index = new IndexedDBIndexAdapter({
      dbName: `idx-${Date.now()}-${Math.random()}`,
    });
  });

  it("declares granular capabilities", () => {
    expect(index.capabilities.granularEntries).toBe(true);
    expect(index.capabilities.granularChunks).toBe(true);
  });

  // ── Tier 0 ──
  it("getBlob returns null for missing key", async () => {
    expect(await index.getBlob("nope")).toBeNull();
  });

  it("setBlob then getBlob round-trips (sidecars)", async () => {
    await index.setBlob("video::__sidecar__", '{"a":1}');
    expect(await index.getBlob("video::__sidecar__")).toBe('{"a":1}');
    await index.deleteBlob("video::__sidecar__");
    expect(await index.getBlob("video::__sidecar__")).toBeNull();
  });

  // ── Tier 1 ──
  it("putEntry then getEntry returns the record", async () => {
    const e = makeEntry("a", { size: 42 });
    await index.putEntry(e);
    const got = await index.getEntry("a");
    expect(got?.size).toBe(42);
    expect(got?.cacheKey).toBe("a");
  });

  it("putEntry overwrites in place (one row per key)", async () => {
    await index.putEntry(makeEntry("a", { size: 1 }));
    await index.putEntry(makeEntry("a", { size: 2 }));
    expect((await index.getEntry("a"))?.size).toBe(2);
    const all: CacheEntry[] = [];
    for await (const e of index.iterate()) all.push(e);
    expect(all.filter((e) => e.cacheKey === "a")).toHaveLength(1);
  });

  it("deleteEntry removes the record", async () => {
    await index.putEntry(makeEntry("a"));
    await index.deleteEntry("a");
    expect(await index.getEntry("a")).toBeNull();
  });

  it("iterate yields all entries", async () => {
    await index.putEntry(makeEntry("a"));
    await index.putEntry(makeEntry("b"));
    await index.putEntry(makeEntry("c"));
    const cacheKeys: string[] = [];
    for await (const e of index.iterate()) cacheKeys.push(e.cacheKey);
    expect(cacheKeys.sort()).toEqual(["a", "b", "c"]);
  });

  // ── Tier 2 ──
  it("putChunk / getChunks / deleteChunk keyed by [parentKey, chunkId]", async () => {
    const meta: ChunkMeta = {
      offset: 0,
      length: 10,
      lastAccessedAt: 1000,
      accessCount: 1,
      createdAt: 1000,
    };
    await index.putChunk("video", "0-10", meta);
    await index.putChunk("video", "10-20", { ...meta, offset: 10 });
    await index.putChunk("other", "0-10", meta);

    const chunks = await index.getChunks("video");
    expect(Object.keys(chunks).sort()).toEqual(["0-10", "10-20"]);
    expect(chunks["0-10"].length).toBe(10);
    expect((chunks as Record<string, unknown>)["parentCacheKey"]).toBeUndefined();

    await index.deleteChunk("video", "0-10");
    expect(Object.keys(await index.getChunks("video"))).toEqual(["10-20"]);
    // other parent's chunk untouched
    expect(Object.keys(await index.getChunks("other"))).toEqual(["0-10"]);
  });
});
