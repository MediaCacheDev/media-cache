/**
 * CacheApiIndexAdapter (storage-vs-index design §8 Phase 2) - the Cache API as
 * a granular tier-0/1/2 index, plus the companion-factory / default-derivation
 * wiring that stops Cache-API-backed indexes degrading to the blob tier.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { CacheApiIndexAdapter } from "../storage/cache-api-index.js";
import { CacheApiStorageAdapter } from "../storage/cache-api-storage.js";
import { IndexedDBIndexAdapter } from "../storage/indexeddb-index.js";
import { OPFSIndexAdapter } from "../storage/opfs-index.js";
import { IndexedDBStorageAdapter } from "../storage/indexeddb-storage.js";
import { OPFSStorageAdapter } from "../storage/opfs-storage.js";
import type { CacheEntry } from "../../types.js";

// ── Minimal in-memory Cache API (enough for the adapter's usage) ──

class FakeCache {
  store = new Map<string, { body: string; headers: Record<string, string> }>();

  private urlOf(input: RequestInfo | URL): string {
    if (typeof input === "string") return input;
    if (input instanceof URL) return input.href;
    return input.url;
  }

  async put(input: RequestInfo | URL, response: Response): Promise<void> {
    // See auth-schemes.test.ts: Headers.forEach is a merged overload set here,
    // so its callback parameters cannot be contextually typed.
    const headers: Record<string, string> = Object.fromEntries(response.headers);
    this.store.set(this.urlOf(input), { body: await response.text(), headers });
  }

  async match(input: RequestInfo | URL): Promise<Response | undefined> {
    const hit = this.store.get(this.urlOf(input));
    if (!hit) return undefined;
    return new Response(hit.body, { headers: hit.headers });
  }

  async delete(input: RequestInfo | URL): Promise<boolean> {
    return this.store.delete(this.urlOf(input));
  }

  async keys(): Promise<Request[]> {
    return [...this.store.keys()].map((u) => new Request(u));
  }
}

class FakeCacheStorage {
  buckets = new Map<string, FakeCache>();
  open = async (name: string): Promise<Cache> => {
    let bucket = this.buckets.get(name);
    if (!bucket) {
      bucket = new FakeCache();
      this.buckets.set(name, bucket);
    }
    return bucket as unknown as Cache;
  };
}

let fakeCaches: FakeCacheStorage;
let originalCaches: unknown;

beforeEach(() => {
  fakeCaches = new FakeCacheStorage();
  originalCaches = (globalThis as { caches?: unknown }).caches;
  (globalThis as { caches?: unknown }).caches = fakeCaches;
});

afterEach(() => {
  if (originalCaches === undefined) {
    delete (globalThis as { caches?: unknown }).caches;
  } else {
    (globalThis as { caches?: unknown }).caches = originalCaches;
  }
});

function makeEntry(cacheKey: string, overrides: Partial<CacheEntry> = {}): CacheEntry {
  return {
    cacheKey,
    url: `https://cdn.test/${cacheKey}`,
    filename: cacheKey,
    size: 100,
    contentType: null,
    etag: null,
    lastModified: null,
    createdAt: 1,
    lastAccessedAt: 1,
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

describe("CacheApiIndexAdapter", () => {
  let index: CacheApiIndexAdapter;

  beforeEach(() => {
    index = new CacheApiIndexAdapter({ cacheName: "test-index" });
  });

  it("declares full granular capabilities (tier 1 + 2)", () => {
    expect(index.capabilities.granularEntries).toBe(true);
    expect(index.capabilities.granularChunks).toBe(true);
  });

  it("tier-0 blob get/set/delete round-trips", async () => {
    expect(await index.getBlob("sidecar")).toBeNull();
    await index.setBlob("sidecar", '{"a":1}');
    expect(await index.getBlob("sidecar")).toBe('{"a":1}');
    await index.deleteBlob("sidecar");
    expect(await index.getBlob("sidecar")).toBeNull();
  });

  it("tier-1 entry put/get/delete round-trips", async () => {
    await index.putEntry(makeEntry("https://cdn.test/a.jpg", { size: 42 }));
    const entry = await index.getEntry("https://cdn.test/a.jpg");
    expect(entry?.size).toBe(42);
    await index.deleteEntry("https://cdn.test/a.jpg");
    expect(await index.getEntry("https://cdn.test/a.jpg")).toBeNull();
  });

  it("iterate yields entries only (blob and chunk records are invisible)", async () => {
    await index.setBlob("legacy-blob", "[]");
    await index.putEntry(makeEntry("x"));
    await index.putEntry(makeEntry("y"));
    await index.putChunk("x", "0-10", {
      offset: 0, length: 10, lastAccessedAt: 1, accessCount: 0, createdAt: 1,
    });

    const cacheKeys: string[] = [];
    for await (const e of index.iterate()) cacheKeys.push(e.cacheKey);
    expect(cacheKeys.sort()).toEqual(["x", "y"]);
  });

  it("tier-2 putChunk / getChunks / deleteChunk keyed per parent", async () => {
    const meta = { offset: 0, length: 10, lastAccessedAt: 5, accessCount: 2, createdAt: 1 };
    await index.putChunk("video", "0-10", meta);
    await index.putChunk("video", "10-20", { ...meta, offset: 10 });
    await index.putChunk("other", "0-10", meta);

    const chunks = await index.getChunks("video");
    expect(Object.keys(chunks).sort()).toEqual(["0-10", "10-20"]);
    expect(chunks["0-10"]).toEqual(meta);

    await index.deleteChunk("video", "0-10");
    expect(Object.keys(await index.getChunks("video"))).toEqual(["10-20"]);
    expect(Object.keys(await index.getChunks("other"))).toEqual(["0-10"]);
  });

  it("getChunks for an unknown parent returns {}", async () => {
    expect(await index.getChunks("nope")).toEqual({});
  });

  it("keys with URLs / colons / slashes / unicode round-trip losslessly", async () => {
    const nasty = "mediacache::https://cdn.example.com/α/β.m3u8?tok=a:b/c";
    await index.putEntry(makeEntry(nasty));
    expect((await index.getEntry(nasty))?.cacheKey).toBe(nasty);

    const cacheKeys: string[] = [];
    for await (const e of index.iterate()) cacheKeys.push(e.cacheKey);
    expect(cacheKeys).toEqual([nasty]);

    const meta = { offset: 0, length: 4, lastAccessedAt: 1, accessCount: 0, createdAt: 1 };
    await index.putChunk(nasty, "0-4", meta);
    expect(Object.keys(await index.getChunks(nasty))).toEqual(["0-4"]);
  });

  it("a parent whose key prefixes another parent does not leak chunks", async () => {
    const meta = { offset: 0, length: 4, lastAccessedAt: 1, accessCount: 0, createdAt: 1 };
    await index.putChunk("video", "0-4", meta);
    await index.putChunk("video2", "4-8", { ...meta, offset: 4 });
    expect(Object.keys(await index.getChunks("video"))).toEqual(["0-4"]);
    expect(Object.keys(await index.getChunks("video2"))).toEqual(["4-8"]);
  });
});

// ── Companion factory + default derivation ──

describe("StorageAdapter.createIndexAdapter companions", () => {
  it("CacheApiStorageAdapter derives a CacheApiIndexAdapter in a '-index' bucket", async () => {
    const storage = new CacheApiStorageAdapter({ cacheName: "photos" });
    const index = storage.createIndexAdapter();
    expect(index).toBeInstanceOf(CacheApiIndexAdapter);

    await index.setBlob("k", "v");
    expect(fakeCaches.buckets.has("photos-index")).toBe(true);
    expect(fakeCaches.buckets.has("photos")).toBe(false); // data bucket untouched
  });

  it("IndexedDBStorageAdapter derives an IndexedDBIndexAdapter (separate db)", () => {
    const storage = new IndexedDBStorageAdapter({ dbName: "vids" });
    expect(storage.createIndexAdapter()).toBeInstanceOf(IndexedDBIndexAdapter);
  });

  it("OPFSStorageAdapter derives an OPFSIndexAdapter (separate dir)", () => {
    const storage = new OPFSStorageAdapter({ directoryName: "vids" });
    expect(storage.createIndexAdapter()).toBeInstanceOf(OPFSIndexAdapter);
  });
});

describe("MediaCache index derivation (design §8 Phase 2)", () => {
  it("Cache API storage without indexStorage gets the granular companion (not blob)", async () => {
    const { MediaCache } = await import("../../media-cache.js");
    const storage = new CacheApiStorageAdapter({ cacheName: "derive-test" });
    const cache = new MediaCache({ storage, request: vi.fn() });

    // The resolved index is granular: persisting an entry must create a record
    // in the companion bucket instead of a __meta_index__ blob in the data bucket.
    const md = (cache as any)._metadata;
    md.set("https://cdn.test/a.jpg", makeEntry("https://cdn.test/a.jpg"));
    await md.persist();

    const indexBucket = fakeCaches.buckets.get("derive-test-index")!;
    expect(indexBucket).toBeDefined();
    const urls = [...indexBucket.store.keys()];
    expect(urls.some((u) => u.includes("/entry/"))).toBe(true);
    const dataBucket = fakeCaches.buckets.get("derive-test");
    const dataUrls = dataBucket ? [...dataBucket.store.keys()] : [];
    expect(dataUrls.every((u) => !u.includes("__meta_index__"))).toBe(true);
    cache.destroy();
  });

  it("an explicit indexStorage still wins over the derived companion", async () => {
    const { MediaCache } = await import("../../media-cache.js");
    const { MemoryIndexAdapter } = await import("../../index-storage.js");
    const storage = new CacheApiStorageAdapter({ cacheName: "explicit-test" });
    const explicit = new MemoryIndexAdapter();
    const setBlob = vi.spyOn(explicit, "setBlob");
    const cache = new MediaCache({ storage, request: vi.fn(), indexStorage: explicit });

    const md = (cache as any)._metadata;
    md.set("k", makeEntry("k"));
    await md.persist();

    expect(setBlob).toHaveBeenCalled(); // blob tier of the explicit adapter
    expect(fakeCaches.buckets.has("explicit-test-index")).toBe(false);
    cache.destroy();
  });

  it("chunk records land granularly in the companion bucket (tier-2 end-to-end)", async () => {
    const { MediaCache } = await import("../../media-cache.js");
    const storage = new CacheApiStorageAdapter({ cacheName: "e2e-vid" });
    const cache = new MediaCache({ storage, request: vi.fn() });
    const KEY = "https://cdn.example.com/video.m3u8";

    const m = cache.composite(KEY, { composite: { format: "hls" } }).members();
    await m.write("a", new ArrayBuffer(4));
    await m.write("b", new ArrayBuffer(6));
    await (cache as any)._metadata.persist();

    const indexBucket = fakeCaches.buckets.get("e2e-vid-index")!;
    const chunkUrls = [...indexBucket.store.keys()].filter((u) => u.includes("/chunk/"));
    expect(chunkUrls.length).toBe(2);
    // Parent entry record exists and has no embedded chunks (stripped on tier-2).
    const entryUrls = [...indexBucket.store.keys()].filter((u) => u.includes("/entry/"));
    expect(entryUrls.length).toBe(1);
    const parentRecord = JSON.parse(indexBucket.store.get(entryUrls[0])!.body);
    expect(parentRecord.chunks).toBeUndefined();

    // Reload from the same buckets: packed table rehydrates.
    cache.destroy();
    const cache2 = new MediaCache({
      storage: new CacheApiStorageAdapter({ cacheName: "e2e-vid" }),
      request: vi.fn(),
    });
    await cache2.has(KEY);
    expect(Object.keys(cache2.getEntrySync(KEY)?.chunks ?? {}).sort()).toEqual(["0-4", "4-10"]);
    cache2.destroy();
  });
});
