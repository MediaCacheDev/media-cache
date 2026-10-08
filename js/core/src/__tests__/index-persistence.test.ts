/**
 * Index consistency model (design §9.6) + capability-driven persistence (§9.4):
 * per-entry dirty set, coalesced write-back cadence, lifecycle flush, and the
 * blob-vs-granular strategy split.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { MetadataStore } from "../metadata-store.js";
import { MemoryStorageAdapter } from "../storage/memory-storage.js";
import { MemoryIndexAdapter } from "../index-storage.js";
import type { IndexAdapter, IndexCapabilities } from "../index-storage.js";
import { MediaCache } from "../media-cache.js";
import type { CacheEntry, ChunkMeta } from "../types.js";

/** A granular (tier-1/2) in-memory index adapter for exercising the granular path. */
class GranularMemoryIndexAdapter implements IndexAdapter {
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

  async getBlob(k: string) {
    return this.blobs.get(k) ?? null;
  }
  async setBlob(k: string, v: string) {
    this.blobs.set(k, v);
  }
  async deleteBlob(k: string) {
    this.blobs.delete(k);
  }
  async getEntry(k: string) {
    return this.entries.get(k) ?? null;
  }
  async putEntry(e: CacheEntry) {
    this.entries.set(e.cacheKey, { ...e });
  }
  async deleteEntry(k: string) {
    this.entries.delete(k);
  }
  async *iterate() {
    for (const e of this.entries.values()) yield e;
  }
  async putChunk(parentCacheKey: string, chunkId: string, meta: ChunkMeta) {
    this.chunks.set(`${parentCacheKey}::${chunkId}`, meta);
  }
  async deleteChunk(parentCacheKey: string, chunkId: string) {
    this.chunks.delete(`${parentCacheKey}::${chunkId}`);
  }
  async getChunks(parentCacheKey: string) {
    const out: Record<string, ChunkMeta> = {};
    for (const [k, v] of this.chunks) {
      const [p, id] = k.split("::");
      if (p === parentCacheKey) out[id] = v;
    }
    return out;
  }
}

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

// ─── Granular write-back (tier 1) ────────────────────────────

describe("MetadataStore - granular write-back", () => {
  it("persists only the entries that changed (not a whole blob)", async () => {
    const adapter = new GranularMemoryIndexAdapter();
    const putSpy = vi.spyOn(adapter, "putEntry");
    const delSpy = vi.spyOn(adapter, "deleteEntry");
    const store = new MetadataStore(new MemoryStorageAdapter(), adapter);

    store.set("a", makeEntry("a"));
    store.set("b", makeEntry("b"));
    await store.persist();
    expect(putSpy).toHaveBeenCalledTimes(2);

    putSpy.mockClear();
    // Only "a" changes → only "a" is written back.
    store.updateLastAccess("a");
    await store.persist();
    expect(putSpy).toHaveBeenCalledTimes(1);
    expect(putSpy.mock.calls[0][0].cacheKey).toBe("a");

    putSpy.mockClear();
    store.delete("b");
    await store.persist();
    expect(putSpy).not.toHaveBeenCalled();
    expect(delSpy).toHaveBeenCalledWith("b");
  });

  it("loads via iterate() on a granular backend", async () => {
    const adapter = new GranularMemoryIndexAdapter();
    await adapter.putEntry(makeEntry("x", { size: 11 }));
    await adapter.putEntry(makeEntry("y", { size: 22 }));

    const store = new MetadataStore(new MemoryStorageAdapter(), adapter);
    await store.load();
    expect(store.get("x")?.size).toBe(11);
    expect(store.get("y")?.size).toBe(22);
  });

  it("does not write the blob index key on a granular backend", async () => {
    const adapter = new GranularMemoryIndexAdapter();
    const blobSpy = vi.spyOn(adapter, "setBlob");
    const store = new MetadataStore(new MemoryStorageAdapter(), adapter);
    store.set("a", makeEntry("a"));
    await store.persist();
    expect(blobSpy).not.toHaveBeenCalled();
    expect(adapter.entries.has("a")).toBe(true);
  });
});

// ─── Blob write-back (tier 0) ────────────────────────────────

describe("MetadataStore - blob write-back", () => {
  it("rewrites the whole index blob and never calls granular methods", async () => {
    const adapter = new MemoryIndexAdapter();
    const blobSpy = vi.spyOn(adapter, "setBlob");
    const store = new MetadataStore(new MemoryStorageAdapter(), adapter);
    store.set("a", makeEntry("a"));
    store.set("b", makeEntry("b"));
    await store.persist();
    expect(blobSpy).toHaveBeenCalledTimes(1);
  });
});

// ─── Coalesced cadence (design §9.6) ─────────────────────────

describe("MetadataStore - coalesced write-back", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("debounces scheduled flushes", async () => {
    const adapter = new MemoryIndexAdapter();
    const spy = vi.spyOn(adapter, "setBlob");
    const store = new MetadataStore(new MemoryStorageAdapter(), adapter, {
      debounceMs: 100,
      maxDelayMs: 1000,
    });

    store.set("a", makeEntry("a"));
    store.schedulePersist();
    store.set("a", makeEntry("a", { size: 2 }));
    store.schedulePersist();
    expect(spy).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(120);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("flushes immediately once maxBatch pending changes accumulate", async () => {
    const adapter = new MemoryIndexAdapter();
    const spy = vi.spyOn(adapter, "setBlob");
    const store = new MetadataStore(new MemoryStorageAdapter(), adapter, {
      debounceMs: 1000,
      maxBatch: 2,
    });

    store.set("a", makeEntry("a"));
    store.schedulePersist();
    expect(spy).not.toHaveBeenCalled();
    store.set("b", makeEntry("b"));
    store.schedulePersist();
    // 2 pending ≥ maxBatch → synchronous flush kicked off without the timer.
    await Promise.resolve();
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("caps latency at maxDelayMs under a steady write stream", async () => {
    const adapter = new MemoryIndexAdapter();
    const spy = vi.spyOn(adapter, "setBlob");
    const store = new MetadataStore(new MemoryStorageAdapter(), adapter, {
      debounceMs: 100,
      maxDelayMs: 250,
      maxBatch: 1000,
    });

    // Keep resetting the debounce every 80ms; maxDelay must still force a flush.
    for (let i = 0; i < 5; i++) {
      store.set(`k${i}`, makeEntry(`k${i}`));
      store.schedulePersist();
      await vi.advanceTimersByTimeAsync(80);
    }
    expect(spy).toHaveBeenCalled();
  });
});

// ─── Lifecycle flush ─────────────────────────────────────────

describe("MetadataStore - dispose", () => {
  it("flushes pending changes on dispose and then no-ops", async () => {
    const adapter = new MemoryIndexAdapter();
    const spy = vi.spyOn(adapter, "setBlob");
    const store = new MetadataStore(new MemoryStorageAdapter(), adapter);

    store.set("a", makeEntry("a"));
    await store.dispose();
    expect(spy).toHaveBeenCalledTimes(1);

    spy.mockClear();
    store.schedulePersist(); // disposed → ignored
    await store.dispose(); // idempotent
    expect(spy).not.toHaveBeenCalled();
  });
});

// ─── `through` mode gating ───────────────────────────────────

describe("MetadataStore - through mode", () => {
  it("write-through is immediate on a granular backend", async () => {
    const adapter = new GranularMemoryIndexAdapter();
    const putSpy = vi.spyOn(adapter, "putEntry");
    const store = new MetadataStore(new MemoryStorageAdapter(), adapter, {
      mode: "through",
    });
    store.set("a", makeEntry("a"));
    store.schedulePersist();
    await Promise.resolve();
    expect(putSpy).toHaveBeenCalledTimes(1);
  });

  it("falls back to coalesced (with a warning) on a blob backend", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const store = new MetadataStore(new MemoryStorageAdapter(), new MemoryIndexAdapter(), {
      mode: "through",
    });
    expect(store).toBeDefined();
    warn.mockRestore();
  });
});

// ─── End-to-end: namespaced granular adapter ─────────────────

describe("MediaCache - granular index adapter", () => {
  let cache: MediaCache;
  afterEach(() => cache?.destroy());

  function fetcher(body = "x") {
    const bytes = new TextEncoder().encode(body);
    return vi.fn(async () =>
      new Response(bytes, {
        status: 200,
        headers: { "Content-Length": String(bytes.byteLength), "Content-Type": "text/plain" },
      }),
    );
  }

  it("round-trips through a namespaced granular adapter (prefix + iterate + strip)", async () => {
    const adapter = new GranularMemoryIndexAdapter();
    const storage = new MemoryStorageAdapter();

    cache = new MediaCache({ storage, request: fetcher(), indexStorage: adapter, name: "v" });
    await cache.get("https://cdn.example.com/a.jpg");
    cache.destroy();

    // Stored under the namespaced key (the wrapper strips it back to a logical
    // key only when read through the wrapper, e.g. on iterate()).
    const stored = await adapter.getEntry("v::https://cdn.example.com/a.jpg");
    expect(stored).not.toBeNull();
    expect(stored!.cacheKey).toBe("v::https://cdn.example.com/a.jpg");

    // Re-open: loads via iterate(), strips the namespace back to logical keys.
    cache = new MediaCache({ storage, request: fetcher(), indexStorage: adapter, name: "v" });
    expect(await cache.has("https://cdn.example.com/a.jpg")).toBe(true);
  });
});
