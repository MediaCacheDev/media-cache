import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createMediaCache } from "../media-cache.js";
import { MemoryStorageAdapter } from "../storage/memory-storage.js";
import type { MediaCache, CacheStrategy } from "../types.js";

const TEST_URL = "https://cdn.example.com/resource.bin";
const TEST_BODY = "test-data-payload";

function createMockFetcher(body = TEST_BODY, status = 200, headers: Record<string, string> = {}) {
  const encoder = new TextEncoder();
  const encoded = encoder.encode(body);
  return vi.fn(async () =>
    new Response(encoded, {
      status,
      headers: { "Content-Length": String(encoded.byteLength), "Content-Type": "application/octet-stream", ...headers },
    }),
  );
}

function createFailingFetcher() {
  return vi.fn(async () => { throw new Error("Network failure"); });
}

function makeCache(storage: MemoryStorageAdapter, fetcher: ReturnType<typeof createMockFetcher>, strategy?: CacheStrategy) {
  return createMediaCache({ storage, request: fetcher, defaultStrategy: strategy });
}

describe("Strategy lifecycle — storage side-effects", () => {
  let storage: MemoryStorageAdapter;
  let fetcher: ReturnType<typeof createMockFetcher>;
  let cache: MediaCache;

  beforeEach(() => {
    storage = new MemoryStorageAdapter();
    fetcher = createMockFetcher();
    cache = makeCache(storage, fetcher);
  });

  afterEach(() => { cache.destroy(); });

  // ─── cache-first ──────────────────────────────────────────────

  describe("cache-first", () => {
    const strategy: CacheStrategy = "cache-first";

    it("cold: fetches from network and writes to cache", async () => {
      const result = await cache.get(TEST_URL, { strategy });

      expect(result.fromCache).toBe(false);
      expect(fetcher).toHaveBeenCalledOnce();
      expect(await cache.has(TEST_URL)).toBe(true);
    });

    it("warm: serves from cache without network call", async () => {
      await cache.get(TEST_URL, { strategy });
      fetcher.mockClear();

      const result = await cache.get(TEST_URL, { strategy });

      expect(result.fromCache).toBe(true);
      expect(fetcher).not.toHaveBeenCalled();
      expect(await cache.has(TEST_URL)).toBe(true);
    });

    it("network failure on cold: throws", async () => {
      const failCache = makeCache(storage, createFailingFetcher(), strategy);
      await expect(failCache.get(TEST_URL, { strategy })).rejects.toThrow();
      expect(await failCache.has(TEST_URL)).toBe(false);
      failCache.destroy();
    });
  });

  // ─── network-first ────────────────────────────────────────────

  describe("network-first", () => {
    const strategy: CacheStrategy = "network-first";

    it("cold: fetches from network and writes to cache", async () => {
      const result = await cache.get(TEST_URL, { strategy });

      expect(result.fromCache).toBe(false);
      expect(fetcher).toHaveBeenCalledOnce();
      expect(await cache.has(TEST_URL)).toBe(true);
    });

    it("warm: hits network again and updates cache", async () => {
      await cache.get(TEST_URL, { strategy });
      fetcher.mockClear();

      const result = await cache.get(TEST_URL, { strategy });

      expect(fetcher).toHaveBeenCalledOnce();
      expect(result.fromCache).toBe(false);
      expect(await cache.has(TEST_URL)).toBe(true);
    });

    it("network failure with cache: falls back to cached data", async () => {
      await cache.get(TEST_URL, { strategy });
      const failCache = makeCache(storage, createFailingFetcher(), strategy);

      const result = await failCache.get(TEST_URL, { strategy });

      expect(result.fromCache).toBe(true);
      failCache.destroy();
    });

    it("network failure without cache: throws", async () => {
      const failCache = makeCache(storage, createFailingFetcher(), strategy);
      await expect(failCache.get(TEST_URL, { strategy })).rejects.toThrow();
      failCache.destroy();
    });
  });

  // ─── stale-while-revalidate ───────────────────────────────────

  describe("stale-while-revalidate", () => {
    const strategy: CacheStrategy = "stale-while-revalidate";

    it("cold: fetches from network and writes to cache", async () => {
      const result = await cache.get(TEST_URL, { strategy });

      expect(result.fromCache).toBe(false);
      expect(fetcher).toHaveBeenCalledOnce();
      expect(await cache.has(TEST_URL)).toBe(true);
    });

    it("warm: returns stale from cache immediately, triggers background revalidation", async () => {
      await cache.get(TEST_URL, { strategy });
      fetcher.mockClear();

      const result = await cache.get(TEST_URL, { strategy });

      expect(result.fromCache).toBe(true);
      expect(result.status).toBe("cached");
      expect(await cache.has(TEST_URL)).toBe(true);
      // Background fetch fires asynchronously
      await new Promise((r) => setTimeout(r, 50));
      expect(fetcher).toHaveBeenCalledOnce();
    });

    it("cold + network failure: throws", async () => {
      const failCache = makeCache(storage, createFailingFetcher(), strategy);
      await expect(failCache.get(TEST_URL, { strategy })).rejects.toThrow();
      failCache.destroy();
    });
  });

  // ─── cache-only ───────────────────────────────────────────────

  describe("cache-only", () => {
    const strategy: CacheStrategy = "cache-only";

    it("cold: returns null (nothing in cache, no network)", async () => {
      const result = await cache.get(TEST_URL, { strategy });
      expect(result).toBeNull();
      expect(fetcher).not.toHaveBeenCalled();
    });

    it("warm: serves from cache without network", async () => {
      await cache.get(TEST_URL); // populate with default strategy
      fetcher.mockClear();

      const result = await cache.get(TEST_URL, { strategy });

      expect(result.fromCache).toBe(true);
      expect(fetcher).not.toHaveBeenCalled();
    });

    it("does not write to cache", async () => {
      await cache.get(TEST_URL); // populate
      const entries = await cache.list();
      expect(entries.length).toBe(1);

      await cache.get(TEST_URL, { strategy }); // read-only
      const entriesAfter = await cache.list();
      expect(entriesAfter.length).toBe(1);
    });
  });

  // ─── network-only ─────────────────────────────────────────────

  describe("network-only", () => {
    const strategy: CacheStrategy = "network-only";

    it("cold: fetches from network and does NOT write to cache", async () => {
      const result = await cache.get(TEST_URL, { strategy });

      expect(result.fromCache).toBe(false);
      expect(fetcher).toHaveBeenCalledOnce();
      expect(await cache.has(TEST_URL)).toBe(false);
    });

    it("second call: fetches from network again, still nothing in cache", async () => {
      await cache.get(TEST_URL, { strategy });
      fetcher.mockClear();

      await cache.get(TEST_URL, { strategy });

      expect(fetcher).toHaveBeenCalledOnce();
      expect(await cache.has(TEST_URL)).toBe(false);
    });

    it("does not create metadata entry", async () => {
      await cache.get(TEST_URL, { strategy });

      const entries = await cache.list();
      expect(entries.length).toBe(0);
    });

    it("network failure: throws (no cache fallback)", async () => {
      const failCache = makeCache(storage, createFailingFetcher(), strategy);
      await expect(failCache.get(TEST_URL, { strategy })).rejects.toThrow("Network failure");
      failCache.destroy();
    });

    it("does not pollute cache when used alongside other strategies", async () => {
      await cache.get(TEST_URL, { strategy: "cache-first" });
      expect(await cache.has(TEST_URL)).toBe(true);

      await cache.invalidate(TEST_URL);
      expect(await cache.has(TEST_URL)).toBe(false);

      await cache.get(TEST_URL, { strategy });
      expect(await cache.has(TEST_URL)).toBe(false);
    });

    it("previously cached item is not affected by network-only call", async () => {
      await cache.get(TEST_URL, { strategy: "cache-first" });
      expect(await cache.has(TEST_URL)).toBe(true);

      // network-only should NOT overwrite or touch the existing entry
      await cache.get(TEST_URL, { strategy });
      expect(await cache.has(TEST_URL)).toBe(true);
    });

    it("returns the original URL (not a cache key) as uri", async () => {
      const result = await cache.get(TEST_URL, { strategy });
      expect(result.uri).toBe(TEST_URL);
    });
  });
});

describe("Strategy lifecycle — events", () => {
  let storage: MemoryStorageAdapter;
  let fetcher: ReturnType<typeof createMockFetcher>;
  let cache: MediaCache;
  let events: string[];

  function trackEvents(c: MediaCache) {
    const types = ["cacheHit", "cacheMiss", "downloadStarted", "downloadCompleted", "downloadFailed", "cacheStored"] as const;
    for (const t of types) {
      c.on(t, () => events.push(t));
    }
  }

  beforeEach(() => {
    storage = new MemoryStorageAdapter();
    fetcher = createMockFetcher();
    cache = makeCache(storage, fetcher);
    events = [];
    trackEvents(cache);
  });

  afterEach(() => { cache.destroy(); });

  it("cache-first cold emits miss + downloadStarted + downloadCompleted + cacheStored", async () => {
    await cache.get(TEST_URL, { strategy: "cache-first" });
    expect(events).toContain("cacheMiss");
    expect(events).toContain("downloadStarted");
    expect(events).toContain("downloadCompleted");
    expect(events).toContain("cacheStored");
  });

  it("cache-first warm emits cacheHit only", async () => {
    await cache.get(TEST_URL, { strategy: "cache-first" });
    events.length = 0;

    await cache.get(TEST_URL, { strategy: "cache-first" });
    expect(events).toContain("cacheHit");
    expect(events).not.toContain("downloadStarted");
    expect(events).not.toContain("cacheStored");
  });

  it("network-only emits downloadStarted + downloadCompleted but NOT cacheStored", async () => {
    await cache.get(TEST_URL, { strategy: "network-only" });
    expect(events).toContain("downloadStarted");
    expect(events).toContain("downloadCompleted");
    expect(events).not.toContain("cacheStored");
    expect(events).not.toContain("cacheHit");
  });
});
