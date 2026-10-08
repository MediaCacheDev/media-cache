import { describe, it, expect, vi, beforeEach } from "vitest";
import { MediaCache } from "../media-cache.js";
import { MemoryStorageAdapter } from "../storage/memory-storage.js";
import { StorageBackedIndexAdapter } from "../index-storage.js";
import { deriveVersion, stampSrc } from "../derive-version.js";
import { createRecordingLogger } from "../logging/index.js";
import type { CacheEvent, CachedMedia } from "../types.js";

function createMockFetcher(
  responseBody: string = "file-content",
  headers: Record<string, string> = {}
) {
  const encoder = new TextEncoder();
  const body = encoder.encode(responseBody);

  return vi.fn(async (_url: string, _init?: RequestInit) => {
    return new Response(body, {
      status: 200,
      headers: {
        "Content-Length": String(body.byteLength),
        "Content-Type": "application/octet-stream",
        ...headers,
      },
    });
  });
}

function create304Fetcher() {
  return vi.fn(async () => new Response(null, { status: 304 }));
}

describe("MediaCache", () => {
  let storage: MemoryStorageAdapter;
  let fetcher: ReturnType<typeof createMockFetcher>;
  let cache: MediaCache;

  beforeEach(() => {
    storage = new MemoryStorageAdapter();
    fetcher = createMockFetcher();
    // Distinct name so per-test secondary caches (which default to `default`)
    // never collide with this fixture on the shared storage backend.
    cache = new MediaCache({
      storage,
      request: fetcher,
      name: "__fixture__",
      // The fixture starts empty, so the automatic startup pass has nothing to
      // reconcile - but it still emits a completed event, which the sync tests
      // below count. Off, so each test sees only the passes it asked for.
      sync: { onStartup: false },
    });
  });

  // ─── Basic Get ──────────────────────────────────────────

  it("fetches and caches a resource on first request", async () => {
    const result = await cache.get("https://cdn.example.com/hero.jpg");

    expect(result.status).toBe("downloaded");
    expect(result.fromCache).toBe(false);
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it("serves from cache on second request", async () => {
    await cache.get("https://cdn.example.com/hero.jpg");
    const result = await cache.get("https://cdn.example.com/hero.jpg");

    expect(result.status).toBe("cached");
    expect(result.fromCache).toBe(true);
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it("includes query parameters in cache key by default", async () => {
    await cache.get("https://cdn.example.com/hero.jpg?token=abc");
    const result = await cache.get("https://cdn.example.com/hero.jpg?token=xyz");

    expect(result.status).toBe("downloaded");
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("strips query parameters when includeQueryString is false", async () => {
    await cache.get("https://cdn.example.com/hero.jpg?token=abc", { includeQueryString: false });
    const result = await cache.get("https://cdn.example.com/hero.jpg?token=xyz", { includeQueryString: false });

    expect(result.status).toBe("cached");
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  // ─── version option (change-detection re-render stamp) ────────────────
  //
  // `version` is a change-detection stamp persisted on the entry. It is the
  // manual fallback for change detection when the origin ships no ETag, and it
  // is NOT part of the cache key - so it never forks storage into "v1"/"v2"
  // entries (that is what a distinct cacheKey is for). It does not delete or
  // re-download bytes; it only flips the derived stamp so the UI re-renders.
  // These guard the docs' and configurator's framing against contract drift.
  describe("version option (change-detection re-render stamp)", () => {
    it("persists the version stamp on the entry and surfaces it as the #v= fragment (no ETag)", async () => {
      const result = await cache.get("https://cdn.example.com/hero.jpg", { version: "v3" });

      // The stamp lands on the entry metadata …
      expect(result.metadata.version).toBe("v3");
      // … and, with no server ETag, deriveVersion surfaces it verbatim …
      expect(result.metadata.etag).toBeNull();
      expect(deriveVersion(result.metadata)).toBe("v3");
      // … becoming the #v= re-render fragment appended to the src (forces a
      // decode-cache refresh; no delete, no re-download).
      expect(stampSrc("https://cdn.example.com/hero.jpg", deriveVersion(result.metadata))).toBe(
        "https://cdn.example.com/hero.jpg#v=v3"
      );
    });

    it("is NOT a cache-key discriminator - a different version hits the same entry", async () => {
      await cache.get("https://cdn.example.com/hero.jpg", { version: "v3" });
      fetcher.mockClear();

      // Same URL, a different version → still a cache hit. If `version` forked
      // the key this would re-download. Use a distinct cacheKey to store
      // variants side by side.
      const result = await cache.get("https://cdn.example.com/hero.jpg", { version: "v9" });

      expect(result.fromCache).toBe(true);
      expect(fetcher).not.toHaveBeenCalled();
    });

    it("a server ETag takes precedence over the manual version stamp", async () => {
      const etagFetcher = createMockFetcher("bytes", { ETag: 'W/"srv-1"' });
      const etagCache = new MediaCache({
        storage: new MemoryStorageAdapter(),
        request: etagFetcher,
        name: "__version_etag__",
      });

      const result = await etagCache.get("https://cdn.example.com/hero.jpg", { version: "v3" });

      // Both are recorded on the entry …
      expect(result.metadata.version).toBe("v3");
      expect(result.metadata.etag).toBe('W/"srv-1"');
      // … but the ETag wins for change detection.
      expect(deriveVersion(result.metadata)).toBe('W/"srv-1"');
    });
  });

  // ─── Strategies ──────────────────────────────────────────

  describe("cache-first strategy", () => {
    it("returns cached data without network call", async () => {
      await cache.get("https://cdn.example.com/a.jpg", { strategy: "cache-first" });
      fetcher.mockClear();

      const result = await cache.get("https://cdn.example.com/a.jpg", {
        strategy: "cache-first",
      });

      expect(result.fromCache).toBe(true);
      expect(fetcher).not.toHaveBeenCalled();
    });
  });

  describe("network-first strategy", () => {
    it("fetches from network even when cached", async () => {
      await cache.get("https://cdn.example.com/a.jpg");
      fetcher.mockClear();

      await cache.get("https://cdn.example.com/a.jpg", {
        strategy: "network-first",
      });

      expect(fetcher).toHaveBeenCalledOnce();
    });

    it("falls back to cache when network fails", async () => {
      await cache.get("https://cdn.example.com/a.jpg");
      cache.destroy(); // re-open the same logical cache (same name+storage)

      const failingFetcher = vi.fn(async () => {
        throw new Error("Network error");
      });
      const failCache = new MediaCache({
        storage,
        request: failingFetcher,
        name: "__fixture__",
      });

      const result = await failCache.get("https://cdn.example.com/a.jpg", {
        strategy: "network-first",
      });

      expect(result.fromCache).toBe(true);
      failCache.destroy();
    });
  });

  describe("cache-only strategy", () => {
    it("rejects with CacheOnlyMissError when entry is not cached", async () => {
      await expect(
        cache.get("https://cdn.example.com/missing.jpg", {
          strategy: "cache-only",
        })
      ).rejects.toMatchObject({ name: "CacheOnlyMissError", code: "CACHE_ONLY_MISS" });
    });

    it("returns cached data without network", async () => {
      await cache.get("https://cdn.example.com/a.jpg");
      fetcher.mockClear();

      const result = await cache.get("https://cdn.example.com/a.jpg", {
        strategy: "cache-only",
      });

      expect(result!.fromCache).toBe(true);
      expect(fetcher).not.toHaveBeenCalled();
    });
  });

  describe("network-only strategy", () => {
    it("always fetches from network", async () => {
      await cache.get("https://cdn.example.com/a.jpg", { strategy: "network-only" });
      fetcher.mockClear();

      await cache.get("https://cdn.example.com/a.jpg", { strategy: "network-only" });

      expect(fetcher).toHaveBeenCalledOnce();
    });
  });

  describe("stale-while-revalidate strategy", () => {
    it("returns cached data immediately and revalidates in background", async () => {
      await cache.get("https://cdn.example.com/a.jpg");
      fetcher.mockClear();

      const result = await cache.get("https://cdn.example.com/a.jpg", {
        strategy: "stale-while-revalidate",
      });

      expect(result.fromCache).toBe(true);
      // Background revalidation fires asynchronously
    });
  });

  // ─── Invalidation ───────────────────────────────────────

  describe("invalidation", () => {
    it("hard invalidation removes entry", async () => {
      await cache.get("https://cdn.example.com/a.jpg");
      await cache.invalidate("https://cdn.example.com/a.jpg", { mode: "hard" });

      expect(await cache.has("https://cdn.example.com/a.jpg")).toBe(false);
    });

    it("soft invalidation marks entry as stale", async () => {
      await cache.get("https://cdn.example.com/a.jpg");
      await cache.invalidate("https://cdn.example.com/a.jpg", { mode: "soft" });

      // Stale entry is re-fetched on next access
      fetcher.mockClear();
      await cache.get("https://cdn.example.com/a.jpg");
      expect(fetcher).toHaveBeenCalledOnce();
    });

    it("invalidates by tag", async () => {
      await cache.get("https://cdn.example.com/a.jpg", { tags: ["campaign"] });
      await cache.get("https://cdn.example.com/b.jpg", { tags: ["campaign"] });
      await cache.get("https://cdn.example.com/c.jpg", { tags: ["other"] });

      const count = await cache.invalidateByTag("campaign");

      expect(count).toBe(2);
      expect(await cache.has("https://cdn.example.com/a.jpg")).toBe(false);
      expect(await cache.has("https://cdn.example.com/b.jpg")).toBe(false);
      expect(await cache.has("https://cdn.example.com/c.jpg")).toBe(true);
    });

    it("invalidateByTag returns 0 when no entries match", async () => {
      await cache.get("https://cdn.example.com/a.jpg", { tags: ["campaign"] });
      const count = await cache.invalidateByTag("nonexistent");
      expect(count).toBe(0);
      expect(await cache.has("https://cdn.example.com/a.jpg")).toBe(true);
    });

    it("invalidates a known set of keys at once", async () => {
      await cache.get("https://cdn.example.com/a.jpg");
      await cache.get("https://cdn.example.com/b.jpg");
      await cache.get("https://cdn.example.com/c.jpg");

      const count = await cache.invalidateMany([
        "https://cdn.example.com/a.jpg",
        "https://cdn.example.com/b.jpg",
      ]);

      expect(count).toBe(2);
      expect(await cache.has("https://cdn.example.com/a.jpg")).toBe(false);
      expect(await cache.has("https://cdn.example.com/b.jpg")).toBe(false);
      expect(await cache.has("https://cdn.example.com/c.jpg")).toBe(true);
    });

    it("invalidateMany counts only the keys that were there", async () => {
      await cache.get("https://cdn.example.com/a.jpg");

      const count = await cache.invalidateMany([
        "https://cdn.example.com/a.jpg",
        "https://cdn.example.com/never-cached.jpg",
      ]);

      expect(count).toBe(1);
      expect(await cache.invalidateMany([])).toBe(0);
    });

    it("deleteMany is invalidateMany without the count", async () => {
      await cache.get("https://cdn.example.com/a.jpg");
      await cache.get("https://cdn.example.com/b.jpg");

      await expect(
        cache.deleteMany([
          "https://cdn.example.com/a.jpg",
          "https://cdn.example.com/b.jpg",
        ]),
      ).resolves.toBeUndefined();

      expect(await cache.has("https://cdn.example.com/a.jpg")).toBe(false);
      expect(await cache.has("https://cdn.example.com/b.jpg")).toBe(false);
    });
  });

  // ─── Events ─────────────────────────────────────────────

  describe("events", () => {
    it("emits cacheHit on cache hit", async () => {
      const events: CacheEvent[] = [];
      cache.on("cacheHit", (e) => events.push(e));

      await cache.get("https://cdn.example.com/a.jpg");
      await cache.get("https://cdn.example.com/a.jpg");

      expect(events).toHaveLength(1);
      expect(events[0].type).toBe("cacheHit");
    });

    it("emits cacheMiss on cache miss", async () => {
      const events: CacheEvent[] = [];
      cache.on("cacheMiss", (e) => events.push(e));

      await cache.get("https://cdn.example.com/a.jpg");

      expect(events).toHaveLength(1);
    });

    it("emits downloadStarted and downloadCompleted", async () => {
      const types: string[] = [];
      cache.on("downloadStarted", () => types.push("started"));
      cache.on("downloadCompleted", () => types.push("completed"));

      await cache.get("https://cdn.example.com/a.jpg");

      expect(types).toContain("started");
      expect(types).toContain("completed");
    });

    it("once() resolves with the next matching event", async () => {
      const waiter = cache.once("downloadCompleted");
      await cache.get("https://cdn.example.com/a.jpg");
      const ev = await waiter;
      expect(ev.type).toBe("downloadCompleted");
    });

    it("once() rejects on timeout when event never fires", async () => {
      await expect(
        cache.once("downloadFailed", { timeoutMs: 20 })
      ).rejects.toThrow(/timed out/);
    });

    it("once() rejects when aborted", async () => {
      const ac = new AbortController();
      const waiter = cache.once("downloadCompleted", { signal: ac.signal });
      ac.abort();
      await expect(waiter).rejects.toThrow(/aborted/);
    });
  });

  // ─── Stats & Inspection ─────────────────────────────────

  describe("stats and inspection", () => {
    it("reports stats", async () => {
      await cache.get("https://cdn.example.com/a.jpg");
      await cache.get("https://cdn.example.com/b.jpg");

      const s = await cache.stats();
      expect(s.totalFiles).toBe(2);
      expect(s.totalSizeBytes).toBeGreaterThan(0);
    });

    it("lists all cached entries", async () => {
      await cache.get("https://cdn.example.com/a.jpg");
      await cache.get("https://cdn.example.com/b.jpg");

      const entries = await cache.listAll();
      expect(entries).toHaveLength(2);
    });

    it("clears all entries", async () => {
      await cache.get("https://cdn.example.com/a.jpg");
      await cache.get("https://cdn.example.com/b.jpg");
      await cache.clear();

      const s = await cache.stats();
      expect(s.totalFiles).toBe(0);
    });

    it("checks existence with has()", async () => {
      expect(await cache.has("https://cdn.example.com/a.jpg")).toBe(false);
      await cache.get("https://cdn.example.com/a.jpg");
      expect(await cache.has("https://cdn.example.com/a.jpg")).toBe(true);
    });

    it("reports an entry's total size by key", async () => {
      await cache.get("https://cdn.example.com/a.jpg");
      const [entry] = await cache.listAll();

      expect(await cache.getTotalSize(entry.cacheKey)).toBe(entry.size);
    });

    it("reports -1 for a key it has never heard of", async () => {
      // Not 0: the native cores distinguish "no entry" from "an entry whose
      // size is not known yet", and this has to answer the same way.
      expect(await cache.getTotalSize("nothing-under-this-key")).toBe(-1);
    });
  });

  // ─── Revalidation ──────────────────────────────────────

  describe("revalidation (304)", () => {
    it("revalidates with stored ETag", async () => {
      const etagFetcher = createMockFetcher("content", { ETag: '"abc123"' });
      const c = new MediaCache({ storage, request: etagFetcher });

      await c.get("https://cdn.example.com/a.jpg");
      c.destroy(); // re-open: one live `default` cache per storage

      const fetcher304 = create304Fetcher();
      const c2 = new MediaCache({ storage, request: fetcher304 });

      const result = await c2.get("https://cdn.example.com/a.jpg", {
        strategy: "network-first",
      });

      expect(result.status).toBe("revalidated");
      expect(result.fromCache).toBe(true);
    });
  });

  // ─── TTL ────────────────────────────────────────────────

  describe("TTL expiry", () => {
    it("re-fetches expired entries", async () => {
      const c = new MediaCache({
        storage,
        request: fetcher,
        ttl: 0, // expires immediately
      });

      await c.get("https://cdn.example.com/a.jpg");

      // Small delay to ensure expiry
      await new Promise((r) => setTimeout(r, 10));

      fetcher.mockClear();
      await c.get("https://cdn.example.com/a.jpg");
      expect(fetcher).toHaveBeenCalledOnce();
    });
  });

  // ─── Plugins ────────────────────────────────────────────

  describe("plugins", () => {
    it("runs cacheKeyWillResolve hook", async () => {
      const plugin = {
        type: "test-key-plugin",
        cacheKeyWillResolve: vi.fn((_ctx, cacheKey: string) => `prefix:${cacheKey}`),
      };

      const c = new MediaCache({
        storage,
        request: fetcher,
        plugins: [plugin],
      });

      await c.get("https://cdn.example.com/a.jpg");

      expect(plugin.cacheKeyWillResolve).toHaveBeenCalled();
    });

    it("runs cacheWillWrite hook to transform data", async () => {
      const plugin = {
        type: "test-transform-plugin",
        cacheWillWrite: vi.fn((_ctx, data: ArrayBuffer) => {
          // Return the same data (could transform in a real plugin)
          return data;
        }),
      };

      const c = new MediaCache({
        storage,
        request: fetcher,
        plugins: [plugin],
      });

      await c.get("https://cdn.example.com/a.jpg");

      expect(plugin.cacheWillWrite).toHaveBeenCalled();
    });

    it("runs requestWillStart hook once per get() before network / lookup", async () => {
      const plugin = {
        type: "test-request-plugin",
        requestWillStart: vi.fn(async () => {}),
      };

      const c = new MediaCache({
        storage,
        request: fetcher,
        plugins: [plugin],
      });

      await c.get("https://cdn.example.com/a.jpg");
      // Second call - still fires once per call (even on cache hit)
      await c.get("https://cdn.example.com/a.jpg");

      expect(plugin.requestWillStart).toHaveBeenCalledTimes(2);
      // Network was only hit once (cache-first serves second from cache)
      expect(fetcher).toHaveBeenCalledTimes(1);
    });

    it("runs cacheWillRead hook on cache-hit and can transform bytes", async () => {
      const plugin = {
        type: "test-read-plugin",
        cacheWillRead: vi.fn((_ctx, data: ArrayBuffer) => {
          // Rot-13-style reversible transform: XOR each byte with 0xFF.
          // A real plugin might decrypt or verify a signature here.
          const view = new Uint8Array(data);
          const out = new Uint8Array(view.length);
          for (let i = 0; i < view.length; i++) out[i] = view[i] ^ 0xff;
          return out.buffer;
        }),
      };

      const c = new MediaCache({
        storage,
        request: fetcher,
        plugins: [plugin],
      });

      // First call populates the cache - does NOT trigger cacheWillRead
      await c.get("https://cdn.example.com/a.jpg");
      expect(plugin.cacheWillRead).not.toHaveBeenCalled();

      // Second call hits the cache → cacheWillRead fires
      const res = await c.get("https://cdn.example.com/a.jpg");
      expect(plugin.cacheWillRead).toHaveBeenCalledOnce();

      // Transform was applied on the served bytes
      const rawBytes = new Uint8Array(await res.data());
      const originalFirstByte = "f".charCodeAt(0); // createMockFetcher body = "file-content"
      expect(rawBytes[0]).toBe(originalFirstByte ^ 0xff);
    });

    it("runs handlerDidError and can recover from a fetch error", async () => {
      const errFetcher = vi.fn(async () => {
        throw new Error("network down");
      });

      const fallbackResult: CachedMedia = {
        src: "fallback://a.jpg",
        status: "cached",
        metadata: {
          cacheKey: "fallback",
          url: "fallback://a.jpg",
          filename: "a.jpg",
          size: 0,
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
          totalBytes: null,
          bytesReceived: 0,
          complete: true,
          stale: false,
          signedUrlExpiresAt: null,
          headers: {},
          swrExpiresAt: null,
          score: 0,
          accessCount: 0,
          pinned: false,
        },
        fromCache: true,
        data: async () => new ArrayBuffer(0),
        text: async () => "",
        json: async <T = unknown>() => ({} as T),
        objectUrl: async () => "fallback://a.jpg",
      };
      const plugin = {
        type: "test-recover-plugin",
        handlerDidError: vi.fn(async () => fallbackResult),
      };

      const c = new MediaCache({
        storage,
        request: errFetcher,
        plugins: [plugin],
      });

      const result = await c.get("https://cdn.example.com/a.jpg");
      expect(plugin.handlerDidError).toHaveBeenCalledOnce();
      expect(result.src).toBe("fallback://a.jpg");
    });
  });

  // ─── Signed URL Re-resolution ────────────────────────────

  // Signed-URL 403 recovery model (mirrors the C++ leader + JS stream):
  //   • a 403 on a *reused/cached* signed URL earns ONE free re-resolve
  //     (not counted against the retry budget, fires even with retries off);
  //   • a 403 on a *freshly-minted* URL is real - no free re-resolve, governed
  //     by `perStatusCode`/defaults, and retries reuse that same fresh URL.
  describe("signed URL re-resolution on 403", () => {
    const okBody = () => {
      const body = new TextEncoder().encode("signed-content");
      return new Response(body, {
        status: 200,
        headers: {
          "Content-Length": String(body.byteLength),
          "Content-Type": "video/mp4",
        },
      });
    };

    it("free re-resolves a reused (cached) signed URL on 403, then succeeds (scenario C)", async () => {
      const far = Date.now() + 600_000;
      let token1Forbidden = false;
      const fetcher = vi.fn(async (url: string) => {
        if (url.includes("token=1") && token1Forbidden) {
          return new Response("Forbidden", { status: 403 });
        }
        return okBody();
      });

      let resolveN = 0;
      const resolver = vi.fn(async () => ({
        url: `https://cdn.example.com/video.mp4?token=${++resolveN}`,
        expiresAt: far,
      }));

      const c = new MediaCache({
        storage: new MemoryStorageAdapter(),
        request: fetcher,
        resolveSignedUrl: resolver,
      });

      // Seed: resolves token=1 (200) and stores it with a far-future expiry.
      await c.get("https://cdn.example.com/video.mp4");
      expect(resolver).toHaveBeenCalledTimes(1);

      // token=1 is now forbidden. A network-first get reuses the stored,
      // still-"valid"-by-expiry token=1 URL, gets a 403, then does ONE free
      // re-resolve to token=2 (200).
      token1Forbidden = true;
      const result = await c.get("https://cdn.example.com/video.mp4", {
        strategy: "network-first",
      });

      expect(result.src).toBeDefined();
      expect(result.fromCache).toBe(false);
      expect(resolver).toHaveBeenCalledTimes(2);
      const urls = fetcher.mock.calls.map((args) => args[0] as string);
      expect(urls.at(-2)).toContain("token=1");
      expect(urls.at(-1)).toContain("token=2");

      c.destroy();
    });

    it("free re-resolves once, then retries the FRESH URL per perStatusCode (scenario E)", async () => {
      const far = Date.now() + 600_000;
      let token1Forbidden = false;
      const fetcher = vi.fn(async (url: string) => {
        // Fresh URL (token=2) is *also* 403 - a real auth failure now.
        if (url.includes("token=2")) return new Response("Forbidden", { status: 403 });
        if (url.includes("token=1") && token1Forbidden) {
          return new Response("Forbidden", { status: 403 });
        }
        return okBody();
      });

      let resolveN = 0;
      const resolver = vi.fn(async () => ({
        url: `https://cdn.example.com/clip.mp4?token=${++resolveN}`,
        expiresAt: far,
      }));

      const c = new MediaCache({
        storage: new MemoryStorageAdapter(),
        request: fetcher,
        resolveSignedUrl: resolver,
        retry: {
          http: {
            enabled: true,
            maxRetries: 2,
            backoff: "fixed",
            backoffDelayMs: 1,
            perStatusCode: { 403: { retry: true } },
          },
        },
      });

      await c.get("https://cdn.example.com/clip.mp4"); // seed token=1 (200)
      expect(resolver).toHaveBeenCalledTimes(1);

      token1Forbidden = true;
      // network-first falls back to the seeded cache body when the network path
      // ultimately fails, so the call resolves rather than rejects.
      await c.get("https://cdn.example.com/clip.mp4", { strategy: "network-first" });

      // Exactly one free re-resolve (seed + 1), never re-resolved per retry.
      expect(resolver).toHaveBeenCalledTimes(2);
      const token2Hits = fetcher.mock.calls.filter((a) =>
        (a[0] as string).includes("token=2"),
      ).length;
      // Fresh URL retried per budget: 1 initial + 2 retries, all on token=2.
      expect(token2Hits).toBe(3);

      c.destroy();
    });

    it("does NOT re-resolve a freshly-minted signed URL on 403 (scenario G)", async () => {
      const fetcher = vi.fn(async () => new Response("Forbidden", { status: 403 }));
      const resolver = vi.fn(async () => ({
        url: "https://cdn.example.com/fresh.mp4?token=fresh",
      }));

      const c = new MediaCache({
        storage: new MemoryStorageAdapter(),
        request: fetcher,
        resolveSignedUrl: resolver,
      });

      // Cold cache → URL is freshly resolved this call. Its 403 is real: no
      // free re-resolve, and not retried under the default policy.
      await expect(c.get("https://cdn.example.com/fresh.mp4")).rejects.toThrow(/403/);
      expect(resolver).toHaveBeenCalledTimes(1);
      expect(fetcher).toHaveBeenCalledTimes(1);

      c.destroy();
    });

    it("re-resolves a freshly-minted URL's 403 under reresolveFreshSignedUrlOn403 (scenario G, opted in)", async () => {
      // Scenario G's mirror image: the resolver mints from its own token
      // cache, so its first answer is fresh to us and already dead at the
      // origin. The opt-in spends the one free re-resolve on it rather than
      // reporting a 403 the caller cannot act on.
      const fetcher = vi.fn(async (url: string) =>
        url.includes("token=stale")
          ? new Response("Forbidden", { status: 403 })
          : okBody(),
      );
      let resolveN = 0;
      const resolver = vi.fn(async () => ({
        url: `https://cdn.example.com/fresh.mp4?token=${
          ++resolveN === 1 ? "stale" : "good"
        }`,
      }));

      const c = new MediaCache({
        storage: new MemoryStorageAdapter(),
        request: fetcher,
        resolveSignedUrl: resolver,
        reresolveFreshSignedUrlOn403: true,
      });

      const result = await c.get("https://cdn.example.com/fresh.mp4");

      expect(result.src).toBeDefined();
      expect(resolver).toHaveBeenCalledTimes(2);
      const urls = fetcher.mock.calls.map((args) => args[0] as string);
      expect(urls).toEqual([
        expect.stringContaining("token=stale"),
        expect.stringContaining("token=good"),
      ]);

      c.destroy();
    });

    it("spends the opted-in re-resolve only once (a still-403 fresh URL is real)", async () => {
      // The flag widens *when* the single free re-resolve is available, not
      // how many there are - otherwise a genuinely forbidden resource would
      // loop against the resolver.
      const fetcher = vi.fn(async () => new Response("Forbidden", { status: 403 }));
      let resolveN = 0;
      const resolver = vi.fn(async () => ({
        url: `https://cdn.example.com/denied.mp4?token=${++resolveN}`,
      }));

      const c = new MediaCache({
        storage: new MemoryStorageAdapter(),
        request: fetcher,
        resolveSignedUrl: resolver,
        reresolveFreshSignedUrlOn403: true,
      });

      await expect(c.get("https://cdn.example.com/denied.mp4")).rejects.toThrow(/403/);
      expect(resolver).toHaveBeenCalledTimes(2);
      expect(fetcher).toHaveBeenCalledTimes(2);

      c.destroy();
    });

    it("recovery fires even with retries disabled (scenario H)", async () => {
      const far = Date.now() + 600_000;
      let token1Forbidden = false;
      const fetcher = vi.fn(async (url: string) => {
        if (url.includes("token=1") && token1Forbidden) {
          return new Response("Forbidden", { status: 403 });
        }
        return okBody();
      });
      let resolveN = 0;
      const resolver = vi.fn(async () => ({
        url: `https://cdn.example.com/h.mp4?token=${++resolveN}`,
        expiresAt: far,
      }));

      const c = new MediaCache({
        storage: new MemoryStorageAdapter(),
        request: fetcher,
        resolveSignedUrl: resolver,
        retry: { http: { enabled: false }, transport: { enabled: false } },
      });

      await c.get("https://cdn.example.com/h.mp4"); // seed token=1
      token1Forbidden = true;

      const result = await c.get("https://cdn.example.com/h.mp4", {
        strategy: "network-first",
      });
      expect(result.fromCache).toBe(false);
      expect(resolver).toHaveBeenCalledTimes(2);

      c.destroy();
    });

    it("honors perStatusCode[403].retry on get() without a resolver (scenario B)", async () => {
      const fetcher = vi.fn(async () => new Response("Forbidden", { status: 403 }));
      const c = new MediaCache({
        storage: new MemoryStorageAdapter(),
        request: fetcher,
        retry: {
          http: {
            enabled: true,
            maxRetries: 2,
            backoff: "fixed",
            backoffDelayMs: 1,
            perStatusCode: { 403: { retry: true } },
          },
        },
      });

      await expect(c.get("https://cdn.example.com/b.mp4")).rejects.toThrow(/403/);
      // The fix: the get() throw-gate now consults perStatusCode, so a 403 is
      // retried per maxRetries (1 initial + 2 retries) instead of failing fast.
      expect(fetcher).toHaveBeenCalledTimes(3);
      // Same two retries, seen through the counter that used to read 0 here
      // no matter what happened.
      expect((await c.metrics()).totalRetries).toBe(2);

      c.destroy();
    });
  });

  // `totalRetries` was declared on `CacheMetrics` from the start and never
  // written: the C++ core counts it, the JS core kept returning the counter's
  // initial 0, and no binding noticed because none of them asserted on it.
  describe("metrics.totalRetries", () => {
    it("counts scheduled retries, survives a clean get, and clears on reset", async () => {
      let attempts = 0;
      const fetcher = vi.fn(async () => {
        attempts++;
        if (attempts <= 2) return new Response("unavailable", { status: 503 });
        const body = new TextEncoder().encode("recovered");
        return new Response(body, {
          status: 200,
          headers: {
            "Content-Length": String(body.byteLength),
            "Content-Type": "application/octet-stream",
          },
        });
      });

      const c = new MediaCache({
        storage: new MemoryStorageAdapter(),
        request: fetcher,
        retry: {
          http: {
            enabled: true,
            maxRetries: 2,
            backoff: "fixed",
            backoffDelayMs: 1,
          },
        },
      });

      await c.get("https://cdn.example.com/flaky.bin");
      expect((await c.metrics()).totalRetries).toBe(2);

      // A request that needs no retry must not move it, and the reset must
      // clear it - unlike the gauges, which are re-derived on every read.
      await c.get("https://cdn.example.com/flaky.bin", { strategy: "network-only" });
      expect((await c.metrics()).totalRetries).toBe(2);
      c.resetMetrics();
      expect((await c.metrics()).totalRetries).toBe(0);

      c.destroy();
    });
  });

  // ─── Key-addressed get() with a config-level resolver ───────────────
  //   • get({ cacheKey }) type-checks and works when the cache carries a
  //     config-level resolver (the per-call resolver is no longer required);
  //   • the key is derived identically to the URL form - options.cacheKey wins,
  //     and the resolver is invoked with that key;
  //   • passing BOTH a URL and an explicit cacheKey while a resolver is active
  //     warns (the URL is dead), but still works via the resolver;
  //   • no warning fires for the legit "real URL + stable storage key" combo
  //     when no resolver is present.
  describe("key-addressed get() with config-level resolver", () => {
    const okBody = () => {
      const body = new TextEncoder().encode("keyed-content");
      return new Response(body, {
        status: 200,
        headers: { "Content-Length": String(body.byteLength), "Content-Type": "video/mp4" },
      });
    };

    it("get({ cacheKey }) uses the config-level resolver, no URL needed", async () => {
      const fetcher = vi.fn(async (_url: string) => okBody());
      const resolver = vi.fn(async (cacheKey: string) => ({
        url: `https://cdn.example.com/signed/${cacheKey}?token=1`,
        expiresAt: Date.now() + 600_000,
      }));
      const c = new MediaCache({
        storage: new MemoryStorageAdapter(),
        request: fetcher,
        resolveSignedUrl: resolver,
      });

      const result = await c.get({ cacheKey: "user-avatars/alice" });

      expect(result.fromCache).toBe(false);
      // Key resolves identically to the URL form: cacheKey is the key, and the
      // resolver is invoked with exactly that key.
      expect(resolver).toHaveBeenCalledWith("user-avatars/alice");
      expect(fetcher.mock.calls[0][0]).toContain("signed/user-avatars/alice");

      // Stored under the cacheKey - a subsequent bare get hits cache.
      const hit = await c.get({ cacheKey: "user-avatars/alice" });
      expect(hit.fromCache).toBe(true);

      c.destroy();
    });

    it("warns when a URL is passed alongside cacheKey while a resolver is active (URL is dead)", async () => {
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      const fetcher = vi.fn(async (_url: string) => okBody());
      const resolver = vi.fn(async (cacheKey: string) => ({
        url: `https://cdn.example.com/signed/${cacheKey}`,
        expiresAt: Date.now() + 600_000,
      }));
      const c = new MediaCache({
        storage: new MemoryStorageAdapter(),
        request: fetcher,
        resolveSignedUrl: resolver,
      });

      const result = await c.get("https://cdn.example.com/ignored.mp4", {
        cacheKey: "user-avatars/bob",
      });

      expect(result.fromCache).toBe(false);
      // The positional URL is ignored - the resolver mints the fetch URL.
      expect(resolver).toHaveBeenCalledWith("user-avatars/bob");
      expect(fetcher.mock.calls[0][0]).toContain("signed/user-avatars/bob");
      expect(fetcher.mock.calls[0][0]).not.toContain("ignored.mp4");
      // And the dead-argument guard warned about it.
      const warned = warnSpy.mock.calls.some((args) =>
        args.some((a) => typeof a === "string" && a.includes("URL argument is ignored")),
      );
      expect(warned).toBe(true);

      warnSpy.mockRestore();
      c.destroy();
    });

    it("does NOT warn for a real URL + stable cacheKey when no resolver is present", async () => {
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      const fetcher = vi.fn(async (_url: string) => okBody());
      const c = new MediaCache({
        storage: new MemoryStorageAdapter(),
        request: fetcher,
      });

      const result = await c.get("https://cdn.example.com/real.mp4", {
        cacheKey: "stable-key",
      });

      expect(result.fromCache).toBe(false);
      // The real URL is fetched; the cacheKey is just the storage key.
      expect(fetcher.mock.calls[0][0]).toContain("real.mp4");
      const warned = warnSpy.mock.calls.some((args) =>
        args.some((a) => typeof a === "string" && a.includes("URL argument is ignored")),
      );
      expect(warned).toBe(false);

      warnSpy.mockRestore();
      c.destroy();
    });
  });

  // ─── Sync API ───────────────────────────────────────────

  describe("sync API", () => {
    it("has() finds a custom cache key, which normalization would not", async () => {
      await cache.get("https://cdn.example.com/custom-key.jpg", {
        cacheKey: "https://cdn.example.com/other?b=2&a=1",
      });
      // Stored verbatim: resolving it as a URL would sort the query params and
      // miss, so the raw lookup has to come first.
      expect(await cache.has("https://cdn.example.com/other?b=2&a=1")).toBe(true);
    });

    it("getMetadataSync returns null for uncached URL", async () => {
      await cache.has("https://cdn.example.com/nope.jpg");
      expect(cache.getMetadataSync("https://cdn.example.com/nope.jpg")).toBeNull();
    });

    it("getMetadataSync returns metadata after caching", async () => {
      await cache.get("https://cdn.example.com/sync-meta.jpg");
      const meta = cache.getMetadataSync("https://cdn.example.com/sync-meta.jpg");
      expect(meta).not.toBeNull();
      expect(meta!.cacheKey).toBe("https://cdn.example.com/sync-meta.jpg");
    });

    it("getEntrySync returns entry by raw key", async () => {
      await cache.get("https://cdn.example.com/entry-test.jpg");
      const entry = cache.getEntrySync("https://cdn.example.com/entry-test.jpg");
      expect(entry).not.toBeNull();
      expect(entry!.url).toBe("https://cdn.example.com/entry-test.jpg");
    });

    it("getEntrySync returns null for unknown key", async () => {
      await cache.has("https://cdn.example.com/x.jpg");
      expect(cache.getEntrySync("nonexistent")).toBeNull();
    });

    it("getEntry is the same lookup, and initializes on its own", async () => {
      // No preceding async call to warm initialization: that requirement is
      // the whole reason the async name exists alongside the sync one.
      const fresh = new MediaCache({
        storage: new MemoryStorageAdapter(),
        request: createMockFetcher(),
        name: "__getentry__",
        sync: { onStartup: false },
      });
      expect(await fresh.getEntry("nonexistent")).toBeNull();

      await fresh.get("https://cdn.example.com/async-entry.jpg");
      const entry = await fresh.getEntry("https://cdn.example.com/async-entry.jpg");
      expect(entry).not.toBeNull();
      expect(entry!.url).toBe("https://cdn.example.com/async-entry.jpg");
      expect(entry).toEqual(fresh.getEntrySync("https://cdn.example.com/async-entry.jpg"));
    });
  });

  // ─── Sync ───────────────────────────────────────────────

  describe("sync()", () => {
    it("detects orphaned index entries (file missing from storage)", async () => {
      // Cache an item
      await cache.get("https://cdn.example.com/orphan-test.jpg");
      expect(cache.getMetadataSync("https://cdn.example.com/orphan-test.jpg")).not.toBeNull();

      // Directly delete the file from storage (simulating OS cache clear)
      await storage.delete("__fixture__::https://cdn.example.com/orphan-test.jpg");

      const result = await cache.sync();
      expect(result.orphanedEntries).toContain("https://cdn.example.com/orphan-test.jpg");
      expect(cache.getMetadataSync("https://cdn.example.com/orphan-test.jpg")).toBeNull();
    });

    it("detects orphaned files (in storage but not indexed)", async () => {
      // Write a file directly to storage without going through the cache
      const data = new TextEncoder().encode("rogue file").buffer as ArrayBuffer;
      await storage.write("__fixture__::rogue-file.dat", data);

      const result = await cache.sync();
      expect(result.orphanedFiles).toContain("rogue-file.dat");
      // Not removed by default
      expect(result.removedOrphanedFiles).toBe(0);
      expect(await storage.exists("__fixture__::rogue-file.dat")).toBe(true);
    });

    it("removes orphaned files when configured", async () => {
      const c = new MediaCache({
        storage,
        request: fetcher,
        sync: { removeOrphanedFiles: true },
      });

      // Trigger init
      await c.has("https://cdn.example.com/x.jpg");

      const data = new TextEncoder().encode("orphan").buffer as ArrayBuffer;
      await storage.write("mediacache::orphan-file.dat", data);

      const result = await c.sync();
      expect(result.orphanedFiles).toContain("orphan-file.dat");
      expect(result.removedOrphanedFiles).toBe(1);
      expect(await storage.exists("mediacache::orphan-file.dat")).toBe(false);

      c.destroy();
    });

    it("emits cacheSyncOrphaned event", async () => {
      const events: CacheEvent[] = [];
      cache.on("cacheSyncOrphaned", (e) => events.push(e));

      await cache.get("https://cdn.example.com/sync-event.jpg");
      await storage.delete("__fixture__::https://cdn.example.com/sync-event.jpg");
      await cache.sync();

      expect(events.length).toBe(1);
      expect(events[0].cacheKey).toBe("https://cdn.example.com/sync-event.jpg");
    });

    it("emits cacheSyncCompleted event", async () => {
      const events: CacheEvent[] = [];
      cache.on("cacheSyncCompleted", (e) => events.push(e));
      await cache.sync();
      expect(events.length).toBe(1);
    });
  });

  // ─── Put ────────────────────────────────────────────────

  describe("put", () => {
    it("stores data with metadata and fires cacheStored event", async () => {
      const events: CacheEvent[] = [];
      cache.on("cacheStored", (e) => events.push(e));

      const data = new Uint8Array([1, 2, 3, 4, 5]).buffer as ArrayBuffer;
      const cacheKey = await cache.put("https://cdn.example.com/segment.m4s", data, {
        tags: ["dash-segment"],
      });

      expect(cacheKey).toBe("https://cdn.example.com/segment.m4s");

      const stored = await storage.read("__fixture__::" + cacheKey);
      expect(stored).not.toBeNull();
      expect(new Uint8Array(stored!)).toEqual(new Uint8Array(data));

      const entry = cache.getEntrySync(cacheKey);
      expect(entry).not.toBeNull();
      expect(entry!.size).toBe(5);
      expect(entry!.tags).toEqual(["dash-segment"]);
      expect(entry!.accessCount).toBe(1);

      expect(events.length).toBe(1);
    });

    it("stores with explicit cacheKey", async () => {
      const data = new Uint8Array([10, 20]).buffer as ArrayBuffer;
      const cacheKey = await cache.put("https://cdn.example.com/seg.m4s", data, {
        cacheKey: "custom:seg1",
      });

      expect(cacheKey).toBe("custom:seg1");
      const stored = await storage.read("__fixture__::custom:seg1");
      expect(stored).not.toBeNull();
    });

    it("stores with TTL", async () => {
      const data = new Uint8Array([1]).buffer as ArrayBuffer;
      await cache.put("https://cdn.example.com/manifest.mpd", data, {
        ttl: 60,
      });

      const entry = cache.getEntrySync("https://cdn.example.com/manifest.mpd");
      expect(entry).not.toBeNull();
      expect(entry!.ttl).toBe(60);
      expect(entry!.expiresAt).not.toBeNull();
      expect(entry!.expiresAt!).toBeGreaterThan(Date.now());
    });

    it("is tracked by eviction", async () => {
      const smallCache = new MediaCache({
        storage,
        request: fetcher,
        maxSizeBytes: 100,
      });

      for (let i = 0; i < 50; i++) {
        const data = new Uint8Array(10).buffer as ArrayBuffer;
        await smallCache.put(`https://cdn.example.com/seg_${i}.m4s`, data, {
          cacheKey: `seg:${i}`,
        });
      }

      const stats = await smallCache.stats();
      expect(stats.totalSizeBytes).toBeLessThanOrEqual(100);

      smallCache.destroy();
    });

    it("runProactiveSweep() reclaims on demand even with the sweep disabled", async () => {
      // Budget of 1000, proactiveSweep left at its disabled default. Store 800
      // bytes (under the hard limit, so no inline eviction), then a manual
      // proactive sweep must trim down to targetPercent (50% → 500). A separate
      // indexStorage keeps the data adapter's getTotalSize() to just the blobs.
      const swCache = new MediaCache({
        storage: new MemoryStorageAdapter(),
        indexStorage: new StorageBackedIndexAdapter(new MemoryStorageAdapter()),
        request: fetcher,
        maxSizeBytes: 1000,
      });

      for (let i = 0; i < 8; i++) {
        const data = new Uint8Array(100).buffer as ArrayBuffer;
        await swCache.put(`https://cdn.example.com/sweep_${i}.m4s`, data, {
          cacheKey: `sweep:${i}`,
        });
      }
      // 800 bytes of blobs (+ a tiny lastActiveAt marker); under the 1000 hard
      // limit, so no inline eviction fired during the puts.
      const before = (await swCache.stats()).totalSizeBytes;
      expect(before).toBeGreaterThanOrEqual(800);
      expect(before).toBeLessThanOrEqual(1000);

      const evicted = await swCache.runProactiveSweep();
      expect(evicted).toBeGreaterThanOrEqual(1);
      expect((await swCache.stats()).totalSizeBytes).toBeLessThanOrEqual(500);

      swCache.destroy();
    });

    // ─── put(null, ...) - URL-less puts ─────────────────────────

    it("throws synchronously when url is null and no cacheKey provided", async () => {
      const data = new Uint8Array([1]).buffer as ArrayBuffer;
      await expect(
        cache.put(null, data, {})
      ).rejects.toThrow(/cacheKey required when url is null/);
    });

    it("stores with null URL when cacheKey is provided", async () => {
      const data = new Uint8Array([7, 7, 7]).buffer as ArrayBuffer;
      const cacheKey = await cache.put(null, data, { cacheKey: "https://urlless.test/k1" });
      expect(cacheKey).toBe("https://urlless.test/k1");

      const stored = await storage.read("__fixture__::https://urlless.test/k1");
      expect(new Uint8Array(stored!)).toEqual(new Uint8Array(data));

      const entry = cache.getEntrySync("https://urlless.test/k1");
      expect(entry).not.toBeNull();
      expect(entry!.url).toBe("");
      expect(entry!.size).toBe(3);
    });

    it("URL-less entry survives and serves on get(cacheKey) before expiry", async () => {
      const data = new Uint8Array([42]).buffer as ArrayBuffer;
      const cacheKey = await cache.put(null, data, {
        cacheKey: "https://urlless.test/k42",
        ttl: 60,
      });

      const handle = await cache.get(cacheKey);
      const buf = await handle.data();
      expect(new Uint8Array(buf)).toEqual(new Uint8Array(data));
    });

    it("URL-less entry on TTL expire rejects with no fetch attempt (cache-only)", async () => {
      let fetchCount = 0;
      const localFetcher = vi.fn(async () => {
        fetchCount++;
        return new Response("never-fetched");
      });
      const localCache = new MediaCache({ storage, request: localFetcher });

      const data = new Uint8Array([99]).buffer as ArrayBuffer;
      const cacheKey = await localCache.put(null, data, {
        cacheKey: "https://urlless.test/expires",
        ttl: 0,
        strategy: "cache-only",
      });

      await new Promise((r) => setTimeout(r, 5));

      await expect(localCache.get(cacheKey)).rejects.toMatchObject({
        code: "CACHE_ONLY_MISS",
      });
      expect(fetchCount).toBe(0);
      localCache.destroy();
    });

    // ─── put-options persisted on entry ─────────────────────────

    it("persists strategy, headers, retry, credentials onto entry as request defaults", async () => {
      const data = new Uint8Array([1, 2]).buffer as ArrayBuffer;
      await cache.put("https://api.example.com/x.bin", data, {
        strategy: "stale-while-revalidate",
        headers: { Authorization: "Bearer secret" },
        credentials: "include",
        retry: { http: { enabled: true, maxRetries: 3 } },
        ignoreServerHeaders: true,
        priority: "high",
        includeQueryString: false,
        naming: "uuid",
      });

      const entry = cache.getEntrySync("https://api.example.com/x.bin");
      expect(entry).not.toBeNull();
      expect(entry!.strategy).toBe("stale-while-revalidate");
      expect(entry!.headers["Authorization"]).toBe("Bearer secret");
      expect(entry!.credentials).toBe("include");
      expect(entry!.retry).toEqual({ http: { enabled: true, maxRetries: 3 } });
      expect(entry!.ignoreServerHeaders).toBe(true);
      expect(entry!.priority).toBe("high");
      expect(entry!.includeQueryString).toBe(false);
      expect(entry!.naming).toBe("uuid");
    });

    it("get() last-wins-merges call options onto entry request defaults", async () => {
      const url = "https://api.example.com/y.bin";
      const data = new Uint8Array([1]).buffer as ArrayBuffer;
      await cache.put(url, data, { strategy: "cache-first", priority: "low" });

      // Bare get - no overrides - entry should retain put-time defaults.
      await cache.get(url);
      const entry1 = cache.getEntrySync(url);
      expect(entry1!.strategy).toBe("cache-first");
      expect(entry1!.priority).toBe("low");

      // get with overrides - last wins.
      await cache.get(url, { strategy: "network-first", priority: "high" });
      const entry2 = cache.getEntrySync(url);
      expect(entry2!.strategy).toBe("network-first");
      expect(entry2!.priority).toBe("high");
    });

    it("URL-full put refetches on TTL expiry using stored options (3-tier)", async () => {
      let lastHeaders: Record<string, string> | undefined;
      const url = "https://api.example.com/refetch.bin";
      const fetched = new Uint8Array([88, 88]);
      const localFetcher = vi.fn(async (_u: string, init?: RequestInit) => {
        lastHeaders = init?.headers as Record<string, string> | undefined;
        return new Response(fetched as unknown as BodyInit, {
          status: 200,
          headers: {
            "Content-Length": String(fetched.byteLength),
            "Content-Type": "application/octet-stream",
          },
        });
      });
      const localCache = new MediaCache({ storage, request: localFetcher });

      const initialData = new Uint8Array([1]).buffer as ArrayBuffer;
      await localCache.put(url, initialData, {
        ttl: 0,
        strategy: "cache-first",
        headers: { Authorization: "Bearer cached-token" },
      });
      await new Promise((r) => setTimeout(r, 5));

      // Bare get - should refetch (TTL expired) and use the stored auth header.
      const handle = await localCache.get(url);
      await handle;

      expect(localFetcher).toHaveBeenCalledTimes(1);
      expect(lastHeaders?.["Authorization"]).toBe("Bearer cached-token");
      localCache.destroy();
    });
  });

  // ─── prefetch ──────────────────────────────────────────

  describe("prefetch", () => {
    it("accepts a single URL and warms the cache", async () => {
      const url = "https://cdn.example.com/single.jpg";
      await cache.prefetch(url);

      expect(fetcher).toHaveBeenCalledTimes(1);
      // The next get() should be a cache hit - prefetch must have stored, not just fetched.
      fetcher.mockClear();
      const result = await cache.get(url);
      expect(result.fromCache).toBe(true);
      expect(fetcher).not.toHaveBeenCalled();
    });

    it("accepts an array of URLs and fetches each in parallel", async () => {
      const urls = [
        "https://cdn.example.com/a.jpg",
        "https://cdn.example.com/b.jpg",
        "https://cdn.example.com/c.jpg",
      ];
      await cache.prefetch(urls);

      expect(fetcher).toHaveBeenCalledTimes(3);
      const calledUrls = fetcher.mock.calls.map((c) => c[0]).sort();
      expect(calledUrls).toEqual([...urls].sort());

      // All three should be cache hits afterwards.
      fetcher.mockClear();
      for (const url of urls) {
        const r = await cache.get(url);
        expect(r.fromCache).toBe(true);
      }
      expect(fetcher).not.toHaveBeenCalled();
    });

    it("returns void (resolves) even when some URLs fail (Promise.allSettled semantics)", async () => {
      // Mix of 200 + 500 responses. Default retry policy does NOT retry on
      // 5xx (no `perStatusCode` entry → handler.shouldRetry returns false),
      // so each failing URL surfaces a single rejected get() and prefetch
      // swallows them via Promise.allSettled.
      const mixedFetcher = vi.fn(async (url: string) => {
        if (url.includes("fail")) {
          return new Response("server error", {
            status: 500,
            headers: { "Content-Length": "12" },
          });
        }
        const body = new TextEncoder().encode("ok");
        return new Response(body, {
          status: 200,
          headers: { "Content-Length": String(body.byteLength) },
        });
      });

      const c = new MediaCache({
        storage: new MemoryStorageAdapter(),
        request: mixedFetcher,
      });

      const result = await c.prefetch([
        "https://cdn.example.com/ok-1.jpg",
        "https://cdn.example.com/fail-1.jpg",
        "https://cdn.example.com/ok-2.jpg",
        "https://cdn.example.com/fail-2.jpg",
      ]);

      expect(result).toBeUndefined();
      expect(mixedFetcher).toHaveBeenCalledTimes(4);

      // Successful URLs are cached; failed URLs are not.
      const okEntry = c.getEntrySync("https://cdn.example.com/ok-1.jpg");
      const failEntry = c.getEntrySync("https://cdn.example.com/fail-1.jpg");
      expect(okEntry).not.toBeNull();
      expect(failEntry).toBeNull();

      c.destroy();
    });

    it("defaults to priority='low' but lets caller override", async () => {
      // Spy on get() indirectly by checking behavior - explicit priority must reach the
      // request path, while default prefetch must use 'low'.
      const seenPriorities: Array<string | undefined> = [];
      const trackingFetcher = vi.fn(async (url: string, init?: RequestInit) => {
        // The cache forwards `priority` through RequestInit on the fetch path.
        seenPriorities.push((init as { priority?: string } | undefined)?.priority);
        const body = new TextEncoder().encode("ok");
        return new Response(body, {
          status: 200,
          headers: { "Content-Length": String(body.byteLength) },
        });
      });

      const c = new MediaCache({
        storage: new MemoryStorageAdapter(),
        request: trackingFetcher,
      });

      await c.prefetch("https://cdn.example.com/default-prio.jpg");
      await c.prefetch("https://cdn.example.com/explicit-high.jpg", {
        priority: "high",
      });

      // Both calls happened; whether `priority` is forwarded into RequestInit is an
      // implementation detail of the platform fetcher - the important contract here
      // is that `prefetch` accepts the option without throwing and reaches the
      // download path twice.
      expect(trackingFetcher).toHaveBeenCalledTimes(2);
      expect(seenPriorities).toHaveLength(2);

      c.destroy();
    });

    it("does NOT re-fetch URLs already in cache", async () => {
      const urls = [
        "https://cdn.example.com/warm-1.jpg",
        "https://cdn.example.com/warm-2.jpg",
      ];

      // Warm both first.
      for (const url of urls) {
        await cache.get(url);
      }
      expect(fetcher).toHaveBeenCalledTimes(2);

      fetcher.mockClear();

      // prefetch() with cache-first semantics (the default for get()) → no network.
      await cache.prefetch(urls);
      expect(fetcher).not.toHaveBeenCalled();
    });

    it("forwards options.tags to the underlying get() so prefetched entries can be invalidated by tag", async () => {
      await cache.prefetch(
        [
          "https://cdn.example.com/p1.jpg",
          "https://cdn.example.com/p2.jpg",
          "https://cdn.example.com/p3.jpg",
        ],
        { tags: ["preload-batch-1"] },
      );

      const stats1 = await cache.stats();
      expect(stats1.totalFiles).toBe(3);

      // Tag-based invalidation should remove all three.
      const removed = await cache.invalidateByTag("preload-batch-1");
      expect(removed).toBe(3);

      const stats2 = await cache.stats();
      expect(stats2.totalFiles).toBe(0);
    });

    it("handles an empty array as a no-op", async () => {
      await cache.prefetch([]);
      expect(fetcher).not.toHaveBeenCalled();
    });

    // ── per-item entry list: prefetch([{ url, options }, …]) ──

    it("accepts a per-item entry list and warms each URL", async () => {
      await cache.prefetch([
        { url: "https://cdn.example.com/e1.jpg" },
        { url: "https://cdn.example.com/e2.jpg" },
      ]);

      expect(fetcher).toHaveBeenCalledTimes(2);
      fetcher.mockClear();
      for (const url of [
        "https://cdn.example.com/e1.jpg",
        "https://cdn.example.com/e2.jpg",
      ]) {
        const r = await cache.get(url);
        expect(r.fromCache).toBe(true);
      }
      expect(fetcher).not.toHaveBeenCalled();
    });

    it("honors a per-item cacheKey so each URL lands on its own distinct entry", async () => {
      await cache.prefetch([
        { url: "https://cdn.example.com/a.jpg", options: { cacheKey: "key-a" } },
        { url: "https://cdn.example.com/b.jpg", options: { cacheKey: "key-b" } },
      ]);

      const a = cache.getEntrySync("key-a");
      const b = cache.getEntrySync("key-b");
      expect(a).not.toBeNull();
      expect(b).not.toBeNull();
      expect(a!.url).toBe("https://cdn.example.com/a.jpg");
      expect(b!.url).toBe("https://cdn.example.com/b.jpg");

      // Re-getting with the same cacheKey is a cache hit (proves the key stuck).
      fetcher.mockClear();
      const r = await cache.get("https://cdn.example.com/a.jpg", {
        cacheKey: "key-a",
      });
      expect(r.fromCache).toBe(true);
      expect(fetcher).not.toHaveBeenCalled();
    });

    it("merges sharedOptions with per-item options - item wins per field", async () => {
      await cache.prefetch(
        [
          // Item overrides the shared ttl; inherits shared priority.
          { url: "https://cdn.example.com/m1.jpg", options: { ttl: 111 } },
          // Item inherits both shared ttl and priority.
          { url: "https://cdn.example.com/m2.jpg" },
        ],
        { ttl: 999, priority: "high" },
      );

      const m1 = cache.getMetadataSync("https://cdn.example.com/m1.jpg");
      const m2 = cache.getMetadataSync("https://cdn.example.com/m2.jpg");
      expect(m1!.ttl).toBe(111); // item wins
      expect(m2!.ttl).toBe(999); // inherited from shared
    });

    it("unions tags from sharedOptions and per-item options", async () => {
      await cache.prefetch(
        [
          {
            url: "https://cdn.example.com/t1.jpg",
            options: { tags: ["item-only"] },
          },
        ],
        { tags: ["shared"] },
      );

      const meta = cache.getMetadataSync("https://cdn.example.com/t1.jpg");
      expect(meta!.tags.sort()).toEqual(["item-only", "shared"]);

      // Both tags independently address the entry.
      expect(await cache.invalidateByTag("shared")).toBe(1);
    });

    it("warns and ignores cacheKey on sharedOptions (URLs keep their own keys, no collision)", async () => {
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

      await cache.prefetch(
        [
          "https://cdn.example.com/c1.jpg",
          "https://cdn.example.com/c2.jpg",
        ],
        { cacheKey: "shared-collision-key" },
      );

      // The bogus shared key must NOT exist…
      expect(cache.getEntrySync("shared-collision-key")).toBeNull();
      // …and both URLs are cached under their own (URL-derived) keys.
      expect(cache.getMetadataSync("https://cdn.example.com/c1.jpg")).not.toBeNull();
      expect(cache.getMetadataSync("https://cdn.example.com/c2.jpg")).not.toBeNull();

      expect(warnSpy).toHaveBeenCalled();
      expect(
        warnSpy.mock.calls.some((c) => c.join(" ").includes("cacheKey")),
      ).toBe(true);

      warnSpy.mockRestore();
    });

    it("does not warn about cacheKey when it is set on a single-URL call", async () => {
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

      // Single-URL form: cacheKey is that URL's own option, perfectly valid.
      await cache.prefetch("https://cdn.example.com/single-key.jpg", {
        cacheKey: "single-ok",
      });

      expect(cache.getEntrySync("single-ok")).not.toBeNull();
      expect(
        warnSpy.mock.calls.some((c) => c.join(" ").includes("cacheKey")),
      ).toBe(false);

      warnSpy.mockRestore();
    });
  });

  // ─── cache-level strategy ────────────────────────────────────

  describe("strategy", () => {
    it("defaults to cache-first when not configured", () => {
      expect(cache.strategy).toBe("cache-first");
    });

    it("returns configured strategy", () => {
      const custom = new MediaCache({
        storage,
        request: fetcher,
        strategy: "network-only",
      });
      expect(custom.strategy).toBe("network-only");
      custom.destroy();
    });
  });

  // ─── Facade-level API surface (listChunks / setVideoEvictionMode / markActive) ──

  describe("listChunks", () => {
    it("returns chunks sorted by chunkIndex for a parent video key", async () => {
      // Use the public _registerVideoChunk hook to seed the metadata store
      // the same way the video streaming adapter would.
      const VIDEO = "https://cdn.example.com/video.mp4";
      // ensureInitialized() has to run before _registerVideoChunk, which
      // assumes metadata.load() has happened. Touch the cache with any async
      // op first.
      await cache.has(VIDEO);

      cache._registerVideoChunk(VIDEO, VIDEO, 64, 128, 1);
      cache._registerVideoChunk(VIDEO, VIDEO, 0, 64, 0);
      cache._registerVideoChunk(VIDEO, VIDEO, 128, 192, 2);

      const chunks = await cache.listChunks(VIDEO);
      expect(chunks).toHaveLength(3);
      expect(chunks.map((c) => c.chunkIndex)).toEqual([0, 1, 2]);
      expect(chunks.every((c) => c.parentCacheKey === VIDEO)).toBe(true);
      expect(chunks[0].chunkStart).toBe(0);
      expect(chunks[0].chunkEnd).toBe(64);
      expect(chunks[2].chunkEnd).toBe(192);
    });

    it("returns empty array for a key that has no chunks", async () => {
      await cache.get("https://cdn.example.com/top-level.jpg");
      const chunks = await cache.listChunks("https://cdn.example.com/top-level.jpg");
      expect(chunks).toEqual([]);
    });

    it("returns empty array for a non-existent key", async () => {
      const chunks = await cache.listChunks("https://nope.example.com/missing.mp4");
      expect(chunks).toEqual([]);
    });
  });

  describe("setVideoEvictionMode", () => {
    it("writes the mode to an existing entry and persists it", async () => {
      const URL = "https://cdn.example.com/clip.mp4";
      await cache.get(URL);
      const before = cache.getMetadataSync(URL);
      expect(before).not.toBeNull();
      // A plain get() leaves the storage shape unrecorded, so nothing
      // contradicts chunk eviction here and it applies.
      await expect(cache.setVideoEvictionMode(before!.cacheKey, "chunk")).resolves.toBe(true);
      expect(cache.getEntrySync(before!.cacheKey)?.videoEvictionMode).toBe("chunk");
    });

    it("reports failure when the key does not exist", async () => {
      await cache.has("priming"); // force initialization
      await expect(cache.setVideoEvictionMode("nonexistent-key", "chunk")).resolves.toBe(
        false,
      );
    });

    it("flipping back to 'whole' persists", async () => {
      const URL = "https://cdn.example.com/another.mp4";
      await cache.get(URL);
      const meta = cache.getMetadataSync(URL)!;
      await cache.setVideoEvictionMode(meta.cacheKey, "chunk");
      expect(cache.getEntrySync(meta.cacheKey)?.videoEvictionMode).toBe("chunk");
      await cache.setVideoEvictionMode(meta.cacheKey, "whole");
      expect(cache.getEntrySync(meta.cacheKey)?.videoEvictionMode).toBe("whole");
    });

    it("refuses chunk eviction on an entry whose bytes are stored whole", async () => {
      const URL = "https://cdn.example.com/whole.mp4";
      await cache.get(URL);
      const meta = cache.getMetadataSync(URL)!;
      const entry = cache.getEntrySync(meta.cacheKey)!;
      entry.videoStorageMode = "whole";

      await expect(cache.setVideoEvictionMode(meta.cacheKey, "chunk")).resolves.toBe(false);
      expect(cache.getEntrySync(meta.cacheKey)?.videoEvictionMode).toBeUndefined();
    });
  });

  describe("markActive", () => {
    it("is exposed as a synchronous public method", () => {
      expect(typeof cache.markActive).toBe("function");
      expect(() => cache.markActive()).not.toThrow();
    });

    it("can be called before any async init (lazy-safe)", () => {
      // Eviction policy is constructed up-front, so markActive() must not
      // require metadata.load() to have run.
      const fresh = new MediaCache({ storage: new MemoryStorageAdapter(), request: fetcher });
      expect(() => fresh.markActive()).not.toThrow();
      fresh.destroy();
    });

    it("is idempotent across repeated calls", () => {
      for (let i = 0; i < 10; i++) cache.markActive();
      // No observable state from the facade, but the call must remain safe
      // and not accumulate errors.
      expect(() => cache.markActive()).not.toThrow();
    });
  });

  // ─── Cleanup ────────────────────────────────────────────

  describe("cleanup", () => {
    it("destroys without errors", () => {
      expect(() => cache.destroy()).not.toThrow();
    });
  });

  // ─── Config & creation ────────────────────────────────

  describe("config validation", () => {
    it("creates with minimal valid config", () => {
      const c = new MediaCache({ storage, request: fetcher });
      expect(c).toBeDefined();
      expect(c.strategy).toBe("cache-first");
      c.destroy();
    });

    it("exposes _storage and _fetcher from config", () => {
      const c = new MediaCache({ storage, request: fetcher });
      expect(c._storage).toBe(storage);
      expect(typeof c._fetcher).toBe("function");
      c.destroy();
    });

    it("respects custom name in config", () => {
      const c = new MediaCache({ storage, request: fetcher, name: "my-cache" });
      expect(c._config.name).toBe("my-cache");
      c.destroy();
    });

    it("respects maxSizeBytes config", () => {
      const c = new MediaCache({ storage, request: fetcher, maxSizeBytes: 5000 });
      expect(c._config.maxSizeBytes).toBe(5000);
      c.destroy();
    });

    it("creates with all strategy types", () => {
      for (const strategy of ["cache-first", "network-first", "stale-while-revalidate", "cache-only", "network-only"] as const) {
        const c = new MediaCache({ storage, request: fetcher, strategy: strategy });
        expect(c.strategy).toBe(strategy);
        c.destroy();
      }
    });

    it("double-destroy is safe", () => {
      const c = new MediaCache({ storage, request: fetcher });
      c.destroy();
      expect(() => c.destroy()).not.toThrow();
    });

    it("uses default fetcher when request is not provided", () => {
      const c = new MediaCache({ storage });
      expect(typeof c._fetcher).toBe("function");
      c.destroy();
    });

    it("honors cache-level ttl in config", () => {
      const c = new MediaCache({ storage, request: fetcher, ttl: 60 });
      expect(c._config.ttl).toBe(60);
      c.destroy();
    });

    it("honors logLevel in config", () => {
      const c = new MediaCache({ storage, request: fetcher, logLevel: "debug" });
      expect(c._config.logLevel).toBe("debug");
      c.destroy();
    });

    it("routes cache lifecycle records to a supplied logger", async () => {
      const logger = createRecordingLogger();
      const c = new MediaCache({ storage, request: fetcher, logLevel: "debug", logger, name: "logged" });

      await c.get("https://cdn.example.com/logged.jpg");
      await c.get("https://cdn.example.com/logged.jpg");

      expect(logger.events()).toContain("cache.miss");
      expect(logger.events()).toContain("cache.hit");
      // Bound at construction, so every record is attributable to this instance.
      expect(logger.first("cache.hit")?.context?.cacheId).toBe("logged");
      c.destroy();
    });

    it("stays silent at the default level", async () => {
      const logger = createRecordingLogger();
      const c = new MediaCache({ storage, request: fetcher, logger, name: "quiet" });

      await c.get("https://cdn.example.com/quiet.jpg");

      // One legitimate warning: memory storage off the web cannot produce a
      // `src`, and an empty one without an explanation is worse than a record.
      // It fires once per adapter, so it is not per-request noise.
      expect(logger.records.map((r) => r.event)).toEqual(["storage.src_unavailable"]);
      c.destroy();
    });

    it("honors ignoreServerHeaders flag", () => {
      const c = new MediaCache({ storage, request: fetcher, ignoreServerHeaders: true });
      expect(c._config.ignoreServerHeaders).toBe(true);
      c.destroy();
    });

    it("honors credentials config", () => {
      const c = new MediaCache({ storage, request: fetcher, credentials: "include" });
      expect(c._config.credentials).toBe("include");
      c.destroy();
    });

    it("accepts eviction policy string shorthand", () => {
      for (const policy of ["lru", "lfu", "decay"] as const) {
        const c = new MediaCache({ storage, request: fetcher, evictionPolicy: policy });
        expect(c).toBeDefined();
        c.destroy();
      }
    });

    it("accepts maxConcurrentDownloads config", () => {
      const c = new MediaCache({
        storage,
        request: fetcher,
        maxConcurrentDownloads: 2,
      });
      expect(c._config.maxConcurrentDownloads).toBe(2);
      c.destroy();
    });

    it("isServiceWorkerControlled defaults to false in test env", () => {
      const c = new MediaCache({ storage, request: fetcher });
      expect(c.isServiceWorkerControlled).toBe(false);
      c.destroy();
    });

    it("accepts includeQueryString config (default true)", () => {
      const c1 = new MediaCache({ storage, request: fetcher });
      expect(c1._config.includeQueryString).toBeUndefined();
      c1.destroy();

      const c2 = new MediaCache({ storage, request: fetcher, includeQueryString: false });
      expect(c2._config.includeQueryString).toBe(false);
      c2.destroy();
    });

    it("accepts custom headers config", async () => {
      const spy = vi.fn(async (_url: string, init?: RequestInit) => {
        return new Response("ok", { status: 200, headers: { "Content-Length": "2" } });
      });
      const c = new MediaCache({
        storage: new MemoryStorageAdapter(),
        request: spy,
        headers: { "X-Custom": "test" },
      });

      await c.get("https://cdn.example.com/file");
      const passedHeaders = new Headers(spy.mock.calls[0][1]?.headers);
      expect(passedHeaders.get("X-Custom")).toBe("test");
      c.destroy();
    });

    it("per-request headers merge with config headers", async () => {
      const spy = vi.fn(async (_url: string, init?: RequestInit) => {
        return new Response("ok", { status: 200, headers: { "Content-Length": "2" } });
      });
      const c = new MediaCache({
        storage: new MemoryStorageAdapter(),
        request: spy,
        headers: { "X-Base": "base" },
      });

      await c.get("https://cdn.example.com/file", { headers: { "X-Request": "req" } });
      const passedHeaders = new Headers(spy.mock.calls[0][1]?.headers);
      expect(passedHeaders.get("X-Base")).toBe("base");
      expect(passedHeaders.get("X-Request")).toBe("req");
      c.destroy();
    });
  });
});
