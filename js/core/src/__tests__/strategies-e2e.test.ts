import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { MediaCache } from "../media-cache.js";
import { MemoryStorageAdapter } from "../storage/memory-storage.js";
import { createRecordingLogger } from "../logging/index.js";
import type { CacheEvent, CacheEventType } from "../types.js";

// ─── Test Helpers ────────────────────────────────────────────

const BODY = new TextEncoder().encode("hello-world-content");

function spyFetcher(
  body: Uint8Array = BODY,
  headers: Record<string, string> = {}
) {
  return vi.fn(async (_url: string, init?: RequestInit) => {
    return new Response(body as unknown as BodyInit, {
      status: 200,
      headers: {
        "Content-Length": String(body.byteLength),
        "Content-Type": "application/octet-stream",
        ...headers,
      },
    });
  });
}

function etagFetcher(etag = '"v1"') {
  return spyFetcher(BODY, { ETag: etag });
}

function conditionalFetcher(etag = '"v1"') {
  const fresh = new TextEncoder().encode("updated-content");
  return vi.fn(async (_url: string, init?: RequestInit) => {
    const reqHeaders = init?.headers as Record<string, string> | undefined;
    if (reqHeaders?.["If-None-Match"] === etag) {
      return new Response(null, { status: 304 });
    }
    return new Response(fresh, {
      status: 200,
      headers: {
        "Content-Length": String(fresh.byteLength),
        "Content-Type": "application/octet-stream",
        ETag: etag,
      },
    });
  });
}

function failingFetcher() {
  return vi.fn(async () => {
    throw new Error("Network failure");
  });
}

function collectEvents(cache: MediaCache, ...types: CacheEventType[]) {
  const events: CacheEvent[] = [];
  for (const type of types) {
    cache.on(type, (e) => events.push(e));
  }
  return events;
}

const URL_A = "https://cdn.test/a.jpg";
const URL_B = "https://cdn.test/b.jpg";

// ─── Strategy End-to-End Tests ────────────────────────────────

describe("Strategy E2E - cache-first", () => {
  let storage: MemoryStorageAdapter;
  let fetcher: ReturnType<typeof spyFetcher>;
  let cache: MediaCache;

  beforeEach(() => {
    storage = new MemoryStorageAdapter();
    fetcher = spyFetcher();
    cache = new MediaCache({ storage, request: fetcher });
  });

  afterEach(() => cache.destroy());

  it("first request: status=downloaded, fromCache=false, one network call", async () => {
    const result = await cache.get(URL_A, { strategy: "cache-first" });

    expect(result.status).toBe("downloaded");
    expect(result.fromCache).toBe(false);
    expect(result.metadata.size).toBe(BODY.byteLength);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("second request (warm): status=cached, fromCache=true, zero network calls", async () => {
    await cache.get(URL_A, { strategy: "cache-first" });
    fetcher.mockClear();

    const result = await cache.get(URL_A, { strategy: "cache-first" });

    expect(result.status).toBe("cached");
    expect(result.fromCache).toBe(true);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("emits cacheMiss then cacheHit on sequential calls", async () => {
    const misses = collectEvents(cache, "cacheMiss");
    const hits = collectEvents(cache, "cacheHit");

    await cache.get(URL_A, { strategy: "cache-first" });
    await cache.get(URL_A, { strategy: "cache-first" });

    expect(misses).toHaveLength(1);
    expect(hits).toHaveLength(1);
  });

  it("after hard invalidation: re-fetches from network", async () => {
    await cache.get(URL_A, { strategy: "cache-first" });
    await cache.invalidate(URL_A, { mode: "hard" });
    fetcher.mockClear();

    const result = await cache.get(URL_A, { strategy: "cache-first" });

    expect(result.status).toBe("downloaded");
    expect(result.fromCache).toBe(false);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("after soft invalidation: re-fetches stale entry", async () => {
    await cache.get(URL_A, { strategy: "cache-first" });
    await cache.invalidate(URL_A, { mode: "soft" });
    fetcher.mockClear();

    const result = await cache.get(URL_A, { strategy: "cache-first" });

    expect(result.status).toBe("downloaded");
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("TTL expiry triggers re-fetch", async () => {
    cache.destroy(); // re-open: one live cache per name+storage
    const c = new MediaCache({
      storage,
      request: fetcher,
      ttl: 0,
    });

    await c.get(URL_A, { strategy: "cache-first" });
    await new Promise((r) => setTimeout(r, 15));
    fetcher.mockClear();

    const result = await c.get(URL_A, { strategy: "cache-first" });
    expect(result.status).toBe("downloaded");
    expect(fetcher).toHaveBeenCalledTimes(1);

    c.destroy();
  });

  it("different URLs are cached independently", async () => {
    await cache.get(URL_A, { strategy: "cache-first" });
    await cache.get(URL_B, { strategy: "cache-first" });

    expect(fetcher).toHaveBeenCalledTimes(2);

    fetcher.mockClear();
    await cache.get(URL_A, { strategy: "cache-first" });
    await cache.get(URL_B, { strategy: "cache-first" });
    expect(fetcher).not.toHaveBeenCalled();
  });
});

describe("Strategy E2E - network-first", () => {
  let storage: MemoryStorageAdapter;
  let fetcher: ReturnType<typeof spyFetcher>;
  let cache: MediaCache;

  beforeEach(() => {
    storage = new MemoryStorageAdapter();
    fetcher = etagFetcher('"v1"');
    cache = new MediaCache({ storage, request: fetcher });
  });

  afterEach(() => cache.destroy());

  it("first request: fetches from network", async () => {
    const result = await cache.get(URL_A, { strategy: "network-first" });

    expect(result.status).toBe("downloaded");
    expect(result.fromCache).toBe(false);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("second request: still hits network", async () => {
    await cache.get(URL_A, { strategy: "network-first" });
    fetcher.mockClear();

    await cache.get(URL_A, { strategy: "network-first" });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("sends conditional headers when entry has ETag", async () => {
    await cache.get(URL_A, { strategy: "network-first" });
    fetcher.mockClear();

    await cache.get(URL_A, { strategy: "network-first" });

    const lastCall = fetcher.mock.calls[0];
    const sentHeaders = lastCall[1]?.headers as Record<string, string>;
    expect(sentHeaders["If-None-Match"]).toBe('"v1"');
  });

  it("returns revalidated when server sends 304", async () => {
    const condFetcher = conditionalFetcher('"v1"');
    cache.destroy(); // re-open: one live cache per name+storage
    const c = new MediaCache({ storage, request: condFetcher });

    await c.get(URL_A, { strategy: "network-first" });
    const result = await c.get(URL_A, { strategy: "network-first" });

    expect(result.status).toBe("revalidated");
    expect(result.fromCache).toBe(true);

    c.destroy();
  });

  it("falls back to cache when network fails", async () => {
    await cache.get(URL_A, { strategy: "network-first" });

    cache.destroy(); // re-open: one live cache per name+storage
    const failCache = new MediaCache({
      storage,
      request: failingFetcher(),
    });

    const result = await failCache.get(URL_A, { strategy: "network-first" });

    expect(result.status).toBe("cached");
    expect(result.fromCache).toBe(true);

    failCache.destroy();
  });

  it("throws when network fails and nothing is cached", async () => {
    const failCache = new MediaCache({
      storage: new MemoryStorageAdapter(),
      request: failingFetcher(),
    });

    await expect(
      failCache.get(URL_A, { strategy: "network-first" })
    ).rejects.toThrow("Network failure");

    failCache.destroy();
  });
});

describe("Strategy E2E - network-only", () => {
  let storage: MemoryStorageAdapter;
  let fetcher: ReturnType<typeof spyFetcher>;
  let cache: MediaCache;

  beforeEach(() => {
    storage = new MemoryStorageAdapter();
    fetcher = etagFetcher('"v1"');
    cache = new MediaCache({ storage, request: fetcher });
  });

  afterEach(() => cache.destroy());

  it("first request: status=downloaded, fromCache=false", async () => {
    const result = await cache.get(URL_A, { strategy: "network-only" });

    expect(result.status).toBe("downloaded");
    expect(result.fromCache).toBe(false);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("second request: still fetches fresh, never returns cached", async () => {
    await cache.get(URL_A, { strategy: "network-only" });
    fetcher.mockClear();

    const result = await cache.get(URL_A, { strategy: "network-only" });

    expect(result.status).toBe("downloaded");
    expect(result.fromCache).toBe(false);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("NEVER sends If-None-Match even when ETag is stored", async () => {
    await cache.get(URL_A, { strategy: "network-only" });
    fetcher.mockClear();

    await cache.get(URL_A, { strategy: "network-only" });

    const lastCall = fetcher.mock.calls[0];
    const sentHeaders = lastCall[1]?.headers as Record<string, string>;
    expect(sentHeaders["If-None-Match"]).toBeUndefined();
  });

  it("NEVER sends If-Modified-Since even when Last-Modified is stored", async () => {
    const lmFetcher = spyFetcher(BODY, { "Last-Modified": "Tue, 01 Jan 2025 00:00:00 GMT" });
    cache.destroy(); // re-open: one live cache per name+storage
    const c = new MediaCache({ storage, request: lmFetcher });

    await c.get(URL_A, { strategy: "network-only" });
    lmFetcher.mockClear();

    await c.get(URL_A, { strategy: "network-only" });

    const lastCall = lmFetcher.mock.calls[0];
    const sentHeaders = lastCall[1]?.headers as Record<string, string>;
    expect(sentHeaders["If-Modified-Since"]).toBeUndefined();

    c.destroy();
  });

  it("does NOT write to cache (pure passthrough)", async () => {
    await cache.get(URL_A, { strategy: "network-only" });

    expect(await cache.has(URL_A)).toBe(false);
    const entries = await cache.listAll();
    expect(entries.some((e) => e.cacheKey === URL_A)).toBe(false);
  });

  it("after network-only, cache-first must fetch from network (nothing cached)", async () => {
    await cache.get(URL_A, { strategy: "network-only" });
    fetcher.mockClear();

    const result = await cache.get(URL_A, { strategy: "cache-first" });

    expect(result.status).toBe("downloaded");
    expect(result.fromCache).toBe(false);
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it("cross-strategy: cache-first stores ETag, network-only ignores it", async () => {
    await cache.get(URL_A, { strategy: "cache-first" });
    fetcher.mockClear();

    const result = await cache.get(URL_A, { strategy: "network-only" });

    expect(result.status).toBe("downloaded");
    expect(result.fromCache).toBe(false);

    const sentHeaders = fetcher.mock.calls[0][1]?.headers as Record<string, string>;
    expect(sentHeaders["If-None-Match"]).toBeUndefined();
  });

  it("throws when network fails (no fallback to cache)", async () => {
    await cache.get(URL_A, { strategy: "network-only" });

    cache.destroy(); // re-open: one live cache per name+storage
    const failCache = new MediaCache({
      storage,
      request: failingFetcher(),
    });

    await expect(
      failCache.get(URL_A, { strategy: "network-only" })
    ).rejects.toThrow("Network failure");

    failCache.destroy();
  });
});

describe("Strategy E2E - cache-only", () => {
  let storage: MemoryStorageAdapter;
  let fetcher: ReturnType<typeof spyFetcher>;
  let cache: MediaCache;

  beforeEach(() => {
    storage = new MemoryStorageAdapter();
    fetcher = spyFetcher();
    cache = new MediaCache({ storage, request: fetcher });
  });

  afterEach(() => cache.destroy());

  it("rejects with CacheOnlyMissError when nothing is cached", async () => {
    await expect(
      cache.get(URL_A, { strategy: "cache-only" })
    ).rejects.toMatchObject({ name: "CacheOnlyMissError", code: "CACHE_ONLY_MISS" });
  });

  it("never touches the network - even on miss", async () => {
    await cache.get(URL_A, { strategy: "cache-only" }).catch(() => {});
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("returns cached data when available", async () => {
    await cache.get(URL_A, { strategy: "cache-first" });
    fetcher.mockClear();

    const result = await cache.get(URL_A, { strategy: "cache-only" });

    expect(result.status).toBe("cached");
    expect(result.fromCache).toBe(true);
    expect(result.metadata.size).toBe(BODY.byteLength);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("after clearing cache, rejects again", async () => {
    await cache.get(URL_A, { strategy: "cache-first" });
    await cache.clear();

    await expect(
      cache.get(URL_A, { strategy: "cache-only" })
    ).rejects.toMatchObject({ code: "CACHE_ONLY_MISS" });
  });

  it("emits cacheMiss event when entry not found", async () => {
    const misses = collectEvents(cache, "cacheMiss");

    await cache.get(URL_A, { strategy: "cache-only" }).catch(() => {});

    expect(misses).toHaveLength(1);
  });

  it("emits cacheHit event when entry found", async () => {
    await cache.get(URL_A, { strategy: "cache-first" });
    const hits = collectEvents(cache, "cacheHit");

    await cache.get(URL_A, { strategy: "cache-only" });

    expect(hits).toHaveLength(1);
  });
});

describe("Strategy E2E - stale-while-revalidate", () => {
  let storage: MemoryStorageAdapter;
  let fetcher: ReturnType<typeof spyFetcher>;
  let cache: MediaCache;

  beforeEach(() => {
    storage = new MemoryStorageAdapter();
    fetcher = spyFetcher();
    cache = new MediaCache({ storage, request: fetcher });
  });

  afterEach(() => cache.destroy());

  it("first request (cold): fetches from network", async () => {
    const result = await cache.get(URL_A, { strategy: "stale-while-revalidate" });

    expect(result.status).toBe("downloaded");
    expect(result.fromCache).toBe(false);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("second request (warm, stale): returns stale immediately, revalidates in background", async () => {
    const staleFetcher = spyFetcher(BODY, { "Cache-Control": "max-age=0" });
    cache.destroy(); // re-open: one live cache per name+storage
    const staleCache = new MediaCache({ storage, request: staleFetcher });

    await staleCache.get(URL_A, { strategy: "stale-while-revalidate" });
    staleFetcher.mockClear();

    const result = await staleCache.get(URL_A, { strategy: "stale-while-revalidate" });

    expect(result.status).toBe("cached");
    expect(result.fromCache).toBe(true);

    await vi.waitFor(() => {
      expect(staleFetcher).toHaveBeenCalledTimes(1);
    });

    staleCache.destroy();
  });

  it("background revalidation updates cached data", async () => {
    const v1 = new TextEncoder().encode("version-1");
    const v2 = new TextEncoder().encode("version-2-longer");

    let callCount = 0;
    const versionedFetcher = vi.fn(async () => {
      callCount++;
      const body = callCount === 1 ? v1 : v2;
      return new Response(body, {
        status: 200,
        headers: {
          "Content-Length": String(body.byteLength),
          "Content-Type": "application/octet-stream",
          "Cache-Control": "max-age=0",
        },
      });
    });

    cache.destroy(); // re-open: one live cache per name+storage
    const c = new MediaCache({ storage, request: versionedFetcher });

    await c.get(URL_A, { strategy: "stale-while-revalidate" });
    await c.get(URL_A, { strategy: "stale-while-revalidate" });

    await vi.waitFor(async () => {
      const data = await storage.read("mediacache::" + URL_A);
      expect(data!.byteLength).toBe(v2.byteLength);
    }, { timeout: 2000, interval: 50 });

    c.destroy();
  });

  it("emits cacheHit on stale serve", async () => {
    await cache.get(URL_A, { strategy: "stale-while-revalidate" });
    const hits = collectEvents(cache, "cacheHit");

    await cache.get(URL_A, { strategy: "stale-while-revalidate" });

    expect(hits).toHaveLength(1);
  });

  it("background revalidation failure does not affect stale response", async () => {
    await cache.get(URL_A, { strategy: "stale-while-revalidate" });

    cache.destroy(); // re-open: one live cache per name+storage
    const bgFailCache = new MediaCache({
      storage,
      request: failingFetcher(),
    });

    const result = await bgFailCache.get(URL_A, {
      strategy: "stale-while-revalidate",
    });

    expect(result.status).toBe("cached");
    expect(result.fromCache).toBe(true);

    bgFailCache.destroy();
  });

  it("reports a failed background revalidation instead of swallowing it", async () => {
    // The caller is served stale-but-valid bytes and sees no error, which is the
    // designed behaviour - so the log is the only place this failure can surface.
    //
    // Seed with an entry that is stale but inside its SWR window, since that is
    // the one state that actually triggers a background revalidation.
    cache.destroy();
    const seedCache = new MediaCache({
      storage,
      request: spyFetcher(BODY, { "Cache-Control": "max-age=0, stale-while-revalidate=3600" }),
    });
    await seedCache.get(URL_A, { strategy: "stale-while-revalidate" });
    seedCache.destroy();

    const logger = createRecordingLogger();
    const bgFailCache = new MediaCache({
      storage,
      request: failingFetcher(),
      logLevel: "warn",
      logger,
    });

    await bgFailCache.get(URL_A, { strategy: "stale-while-revalidate" });
    await vi.waitFor(() => expect(logger.first("revalidate.failed")).toBeDefined());

    const record = logger.first("revalidate.failed");
    expect(record?.level).toBe("warn");
    expect(record?.context?.error).toBeInstanceOf(Error);

    bgFailCache.destroy();
  });
});

// ─── Cross-Strategy Interaction Tests ─────────────────────────

describe("Strategy E2E - cross-strategy interactions", () => {
  let storage: MemoryStorageAdapter;
  let fetcher: ReturnType<typeof spyFetcher>;
  let cache: MediaCache;

  beforeEach(() => {
    storage = new MemoryStorageAdapter();
    fetcher = etagFetcher('"etag-1"');
    cache = new MediaCache({ storage, request: fetcher });
  });

  afterEach(() => cache.destroy());

  it("network-only does NOT populate cache - cache-first must re-fetch", async () => {
    await cache.get(URL_A, { strategy: "network-only" });
    fetcher.mockClear();

    const result = await cache.get(URL_A, { strategy: "cache-first" });
    expect(result.fromCache).toBe(false);
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it("cache-first populates cache for cache-only", async () => {
    await cache.get(URL_A, { strategy: "cache-first" });
    fetcher.mockClear();

    const result = await cache.get(URL_A, { strategy: "cache-only" });
    expect(result.fromCache).toBe(true);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("network-first with 304 does NOT affect network-only", async () => {
    const condFetcher = conditionalFetcher('"etag-1"');
    cache.destroy(); // re-open: one live cache per name+storage
    const c = new MediaCache({ storage, request: condFetcher });

    // Warm cache via network-first
    await c.get(URL_A, { strategy: "network-first" });
    // Revalidate - gets 304
    const r2 = await c.get(URL_A, { strategy: "network-first" });
    expect(r2.status).toBe("revalidated");

    condFetcher.mockClear();

    // network-only should still get a full download
    const r3 = await c.get(URL_A, { strategy: "network-only" });
    expect(r3.status).toBe("downloaded");
    expect(r3.fromCache).toBe(false);

    const sentHeaders = condFetcher.mock.calls[0][1]?.headers as Record<string, string>;
    expect(sentHeaders["If-None-Match"]).toBeUndefined();

    c.destroy();
  });

  it("invalidation affects all strategies equally", async () => {
    await cache.get(URL_A, { strategy: "cache-first" });
    await cache.invalidate(URL_A, { mode: "hard" });

    await expect(
      cache.get(URL_A, { strategy: "cache-only" })
    ).rejects.toMatchObject({ code: "CACHE_ONLY_MISS" });
  });
});

// ─── Event Integrity Tests ───────────────────────────────────

describe("Strategy E2E - event integrity", () => {
  let storage: MemoryStorageAdapter;
  let fetcher: ReturnType<typeof spyFetcher>;
  let cache: MediaCache;

  beforeEach(() => {
    storage = new MemoryStorageAdapter();
    fetcher = spyFetcher();
    cache = new MediaCache({ storage, request: fetcher });
  });

  afterEach(() => cache.destroy());

  it("full download lifecycle: requested → started → completed → stored", async () => {
    const types: string[] = [];
    for (const t of [
      "mediaRequested",
      "downloadStarted",
      "downloadCompleted",
      "cacheStored",
      "cacheMiss",
    ] as const) {
      cache.on(t, () => types.push(t));
    }

    await cache.get(URL_A);

    expect(types).toEqual([
      "mediaRequested",
      "cacheMiss",
      "downloadStarted",
      "downloadCompleted",
      "cacheStored",
    ]);
  });

  it("cache hit lifecycle: requested → hit (no download events)", async () => {
    await cache.get(URL_A);

    const types: string[] = [];
    for (const t of [
      "mediaRequested",
      "cacheHit",
      "downloadStarted",
      "downloadCompleted",
    ] as const) {
      cache.on(t, () => types.push(t));
    }

    await cache.get(URL_A, { strategy: "cache-first" });

    expect(types).toEqual(["mediaRequested", "cacheHit"]);
  });

  it("failed download emits downloadFailed event", async () => {
    const failCache = new MediaCache({
      storage: new MemoryStorageAdapter(),
      request: failingFetcher(),
    });

    const events = collectEvents(failCache, "downloadFailed");

    try {
      await failCache.get(URL_A);
    } catch {
      // expected
    }

    expect(events).toHaveLength(1);
    expect(events[0].cacheKey).toBe(URL_A);

    failCache.destroy();
  });

  it("metrics track hits and misses correctly", async () => {
    await cache.get(URL_A);
    await cache.get(URL_A); // hit
    await cache.get(URL_B);
    await cache.get(URL_A); // hit

    const metrics = await cache.metrics();
    expect(metrics.totalRequests).toBe(4);
    expect(metrics.cacheHits).toBe(2);
    expect(metrics.cacheMisses).toBe(2);
    expect(metrics.completedDownloads).toBe(2);
  });
});

// ─── Concurrency & Deduplication ────────────────────────────

describe("Strategy E2E - concurrency and deduplication", () => {
  let storage: MemoryStorageAdapter;
  let fetcher: ReturnType<typeof spyFetcher>;
  let cache: MediaCache;

  beforeEach(() => {
    storage = new MemoryStorageAdapter();
    fetcher = spyFetcher();
    cache = new MediaCache({ storage, request: fetcher });
  });

  afterEach(() => cache.destroy());

  it("concurrent requests for the same URL deduplicate to one fetch", async () => {
    const [r1, r2, r3] = await Promise.all([
      cache.get(URL_A),
      cache.get(URL_A),
      cache.get(URL_A),
    ]);

    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(r1.status).toBe("downloaded");
    expect(r2.status).toBe("downloaded");
    expect(r3.status).toBe("downloaded");
  });

  it("concurrent requests for different URLs run in parallel", async () => {
    await Promise.all([cache.get(URL_A), cache.get(URL_B)]);

    expect(fetcher).toHaveBeenCalledTimes(2);
  });
});

// ─── Cancellation ────────────────────────────────────────────

describe("Strategy E2E - cancellation", () => {
  let storage: MemoryStorageAdapter;
  let cache: MediaCache;

  beforeEach(() => {
    storage = new MemoryStorageAdapter();
  });

  afterEach(() => cache.destroy());

  it("cancelled download rejects with abort error", async () => {
    const slowFetcher = vi.fn((_url: string, init?: RequestInit) => {
      return new Promise<Response>((resolve, reject) => {
        const timer = setTimeout(() => resolve(new Response("ok")), 10000);
        init?.signal?.addEventListener("abort", () => {
          clearTimeout(timer);
          reject(new DOMException("The operation was aborted.", "AbortError"));
        });
      });
    });

    cache = new MediaCache({ storage, request: slowFetcher });

    const handle = cache.get(URL_A);
    // Let the queue start processing before cancelling
    await new Promise((r) => setTimeout(r, 10));
    handle.cancel();

    await expect(handle).rejects.toThrow();
  });

  // `get()` reaches the queue only after a few awaits, so a cancel in the same
  // tick used to find no queue handle to withdraw and the transfer ran anyway.
  it("a cancel straight after get() stops the download before it starts", async () => {
    const fetcher = vi.fn(async () => new Response("ok"));
    cache = new MediaCache({ storage, request: fetcher });

    const handle = cache.get(URL_A);
    handle.cancel();

    await expect(handle).rejects.toMatchObject({ name: "AbortError" });
    expect(handle.status).toBe("cancelled");
    expect(fetcher).not.toHaveBeenCalled();
    expect(await cache.has(URL_A)).toBe(false);
  });

  it("cancelling a download emits downloadCancelled on the bus (C++-core parity)", async () => {
    const slowFetcher = vi.fn((_url: string, init?: RequestInit) => {
      return new Promise<Response>((resolve, reject) => {
        const timer = setTimeout(() => resolve(new Response("ok")), 10000);
        init?.signal?.addEventListener("abort", () => {
          clearTimeout(timer);
          reject(new DOMException("The operation was aborted.", "AbortError"));
        });
      });
    });

    cache = new MediaCache({ storage, request: slowFetcher });

    const cancelled: string[] = [];
    cache.on("downloadCancelled", (e) => cancelled.push(e.cacheKey));

    const handle = cache.get(URL_A);
    await new Promise((r) => setTimeout(r, 10));
    handle.cancel();
    await expect(handle).rejects.toThrow();

    expect(cancelled).toContain(URL_A);
  });
});
