/**
 * `JsMediaCache` against the real `media-cache` engine and in-memory storage:
 * the facade a caller sees, not the arguments it passes on.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { MemoryStorageAdapter } from "media-cache";
import { CacheApiStorageAdapter, IndexedDBStorageAdapter } from "media-cache/web";

const h = vi.hoisted(() => ({ platform: "web" as string }));

vi.mock("@capacitor/core", () => ({
  Capacitor: {
    getPlatform: () => h.platform,
    isNativePlatform: () => h.platform !== "web",
  },
  registerPlugin: () => ({}),
}));

import { JsMediaCache } from "../js-media-cache";
import { CacheOnly, NetworkFirst } from "../strategies";
import { bytesToBase64 as toBase64 } from "../bytes";
import type { CacheEvent } from "../definitions";

const BODY = new TextEncoder().encode("capacitor-integration-payload");
const URL_A = "https://cdn.test/a.bin";
const URL_B = "https://cdn.test/b.bin";

let fetchSpy: ReturnType<typeof vi.fn>;

function okFetch() {
  return vi.fn(async (url: string | Request) =>
    String(typeof url === "string" ? url : url.url).includes("missing")
      ? new Response("nope", { status: 404 })
      : new Response(BODY, {
          status: 200,
          headers: {
            "Content-Length": String(BODY.byteLength),
            "Content-Type": "application/octet-stream",
          },
        }),
  );
}

/** Answers after 80 ms unless aborted first. */
function slowFetch() {
  return fetchSpy.mockImplementation(
    (_url: string | Request, init?: { signal?: AbortSignal }) =>
      new Promise<Response>((resolve, reject) => {
        const timer = setTimeout(() => resolve(new Response(BODY, { status: 200 })), 80);
        init?.signal?.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            reject(new DOMException("Aborted", "AbortError"));
          },
          { once: true },
        );
      }),
  );
}

describe("JsMediaCache", () => {
  let storage: MemoryStorageAdapter;
  let cache: JsMediaCache;

  beforeEach(async () => {
    h.platform = "web";
    storage = new MemoryStorageAdapter();
    fetchSpy = okFetch();
    vi.stubGlobal("fetch", fetchSpy);
    cache = await JsMediaCache.create({ name: "test-cache", maxSizeBytes: 50_000, storage });
  });

  afterEach(async () => {
    await cache.destroy().catch(() => {});
    vi.unstubAllGlobals();
  });

  describe("default storage", () => {
    it("uses the Cache API when no storage is given", async () => {
      vi.stubGlobal("caches", { open: async () => ({}) });
      const c = await JsMediaCache.create({ name: "media" });
      expect((c.core as any).storage ?? (c.core as any)._storage).toBeInstanceOf(CacheApiStorageAdapter);
      await c.destroy().catch(() => {});
    });

    it("falls back to IndexedDB where the Cache API is unavailable", async () => {
      vi.stubGlobal("caches", undefined);
      const c = await JsMediaCache.create({ name: "media" });
      expect((c.core as any).storage ?? (c.core as any)._storage).toBeInstanceOf(IndexedDBStorageAdapter);
      await c.destroy().catch(() => {});
    });
  });

  describe("stream availability", () => {
    it("is absent without a document", () => {
      expect(cache.stream).toBeUndefined();
    });

    it("is present on web and Android, where the WebView has MediaSource", async () => {
      vi.stubGlobal("document", {});
      for (const platform of ["web", "android"]) {
        h.platform = platform;
        const c = await JsMediaCache.create({ storage: new MemoryStorageAdapter() });
        expect(typeof c.stream).toBe("function");
        await c.destroy();
      }
    });

    it("is absent on iOS, whose WebView has no MediaSource", async () => {
      vi.stubGlobal("document", {});
      h.platform = "ios";
      const c = await JsMediaCache.create({ storage: new MemoryStorageAdapter() });
      expect(c.stream).toBeUndefined();
      await c.destroy();
    });
  });

  describe("get / has", () => {
    it("first get fetches, second serves from cache", async () => {
      const first = await cache.get(URL_A);
      expect(first?.fromCache).toBe(false);
      expect(first?.sizeBytes).toBe(BODY.byteLength);
      fetchSpy.mockClear();
      const second = await cache.get(URL_A);
      expect(second?.fromCache).toBe(true);
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("the resolved entry reads its bytes back", async () => {
      const media = await cache.get(URL_A);
      expect(await media!.text()).toBe("capacitor-integration-payload");
    });

    it("has reflects the cache", async () => {
      await cache.get(URL_A);
      expect(await cache.has(URL_A)).toBe(true);
      expect(await cache.has("nonexistent")).toBe(false);
    });

    it("the handle reports cached state", async () => {
      const handle = cache.get(URL_A);
      expect(handle.status).toBe("loading");
      await handle;
      expect(handle.status).toBe("cached");
      expect(handle.cacheKey).toBe(URL_A);
    });

    it("cache-only rejects for an uncached entry without fetching", async () => {
      await expect(cache.get(URL_A, { strategy: "cache-only" })).rejects.toThrow(/is not cached/);
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("network-only fetches every time", async () => {
      await cache.get(URL_A, { strategy: "network-only" });
      await cache.get(URL_A, { strategy: "network-only" });
      expect(fetchSpy).toHaveBeenCalledTimes(2);
    });

    it("a strategy class runs with its options", async () => {
      await cache.get(URL_A);
      slowFetch();
      const media = await cache.get(URL_A, { strategy: new NetworkFirst({ fallbackAfterMs: 20 }) });
      expect(media?.fromCache).toBe(true);
      expect(fetchSpy).toHaveBeenCalledTimes(2);
    });

    it("a strategy class reads as its type", async () => {
      await expect(cache.get(URL_A, { strategy: new CacheOnly() })).rejects.toThrow(/is not cached/);
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("prefetch warms every URL", async () => {
      await cache.prefetch([URL_A, URL_B]);
      expect(await cache.has(URL_A)).toBe(true);
      expect(await cache.has(URL_B)).toBe(true);
    });
  });

  describe("release / blob URL lifecycle", () => {
    let revokeSpy: ReturnType<typeof vi.fn>;
    let counter = 0;

    beforeEach(() => {
      counter = 0;
      revokeSpy = vi.fn();
      vi.stubGlobal(
        "URL",
        Object.assign(Object.create(URL), URL, {
          createObjectURL: vi.fn(() => `blob:nodedata:cap-${++counter}`),
          revokeObjectURL: revokeSpy,
        }),
      );
      // The core mints blob URLs only on the web, and gates on `document`.
      vi.stubGlobal("document", {
        addEventListener: () => {},
        removeEventListener: () => {},
        visibilityState: "visible",
      });
    });

    it("get() resolves the blob src and release() revokes it", async () => {
      const result = await cache.get(URL_A);
      expect(result!.src).toMatch(/^blob:nodedata:cap-\d+$/);
      expect(revokeSpy.mock.calls.flat()).not.toContain(result!.src);

      await cache.release(result!.cacheKey);
      expect(revokeSpy.mock.calls.flat()).toContain(result!.src);
    });

    it("release() is idempotent and a no-op for unknown keys", async () => {
      const result = await cache.get(URL_A);
      await cache.release(result!.cacheKey);
      const after = revokeSpy.mock.calls.length;
      await cache.release(result!.cacheKey);
      await cache.release("nonexistent");
      expect(revokeSpy.mock.calls.length).toBe(after);
    });

    it("destroy() revokes every tracked blob URL", async () => {
      const a = await cache.get(URL_A);
      const b = await cache.get(URL_B);
      await cache.destroy();
      const revoked = revokeSpy.mock.calls.flat();
      expect(revoked).toContain(a!.src);
      expect(revoked).toContain(b!.src);
    });
  });

  describe("invalidate / clear / pin", () => {
    it("invalidate removes the entry", async () => {
      await cache.get(URL_A);
      await cache.invalidate(URL_A);
      expect(await cache.has(URL_A)).toBe(false);
    });

    it("clear removes every entry", async () => {
      await cache.get(URL_A);
      await cache.get(URL_B);
      await cache.clear();
      expect(await cache.listAll()).toHaveLength(0);
    });

    it("pin marks the entry", async () => {
      await cache.get(URL_A);
      await cache.pin(URL_A);
      expect((await cache.getEntry(URL_A))?.pinned).toBe(true);
      await cache.unpin(URL_A);
      expect((await cache.getEntry(URL_A))?.pinned).toBe(false);
    });
  });

  describe("version (re-render stamp)", () => {
    it("persists onto the entry without changing the key", async () => {
      const first = await cache.get(URL_A, { version: "v1" });
      fetchSpy.mockClear();
      const second = await cache.get(URL_A, { version: "v2" });
      expect(second!.cacheKey).toBe(first!.cacheKey);
      expect(fetchSpy).not.toHaveBeenCalled();
      expect((await cache.getEntry(second!.cacheKey))!.requestDefaults!.version).toBe("v2");
    });
  });

  describe("put", () => {
    it("base64 data round-trips and is addressable by url", async () => {
      const cacheKey = await cache.put(URL_A, toBase64(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8])));
      const entry = await cache.getEntry(cacheKey);
      expect(entry!.totalSize).toBe(8);
      expect(entry!.complete).toBe(true);
      expect(entry!.requestDefaults?.refetchable).toBe(true);
    });

    it("takes bytes directly", async () => {
      const cacheKey = await cache.put(URL_A, new Uint8Array([9, 9, 9]));
      expect((await cache.getEntry(cacheKey))!.totalSize).toBe(3);
    });

    it("url=null + cacheKey stores a non-refetchable entry, served cache-only", async () => {
      const bytes = new Uint8Array([99, 98, 97, 96, 95]);
      const cacheKey = await cache.put(null, bytes, { cacheKey: "put-then-get" });
      expect((await cache.getEntry(cacheKey))!.requestDefaults?.refetchable).toBe(false);
      fetchSpy.mockClear();
      const r = await cache.get("put-then-get", { strategy: "cache-only", cacheKey: "put-then-get" });
      expect(r!.fromCache).toBe(true);
      expect(r!.cacheKey).toBe(cacheKey);
      expect(r!.sizeBytes).toBe(bytes.length);
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("url=null without a cacheKey rejects", async () => {
      await expect(cache.put(null, new Uint8Array([0]))).rejects.toBeTruthy();
    });

    it("persists PutOptions onto the entry", async () => {
      const cacheKey = await cache.put(URL_A, new Uint8Array([1, 2, 3]), {
        strategy: "stale-while-revalidate",
        priority: "high",
        ignoreServerHeaders: true,
        headers: { "X-Test": "put" },
        credentials: "include",
      });
      const rd = (await cache.getEntry(cacheKey))!.requestDefaults!;
      expect(rd.strategy).toBe("stale-while-revalidate");
      expect(rd.priority).toBe("high");
      expect(rd.ignoreServerHeaders).toBe(true);
      expect(rd.credentials).toBe("include");
      expect(rd.headers?.["X-Test"]).toBe("put");
    });

    it("the { path } form is native-only", async () => {
      await expect(cache.put(URL_A, { path: "/tmp/source.bin", move: true })).rejects.toThrow(
        /native engine/,
      );
    });
  });

  describe("stats / metrics / sync", () => {
    it("stats reflects cached data", async () => {
      await cache.get(URL_A);
      const stats = await cache.stats();
      expect(stats.totalSizeBytes).toBeGreaterThan(0);
      expect(stats.entryCount).toBe(1);
    });

    it("metrics counts, and resetMetrics zeroes the counters", async () => {
      await cache.get(URL_A);
      await cache.get(URL_A);
      const m = await cache.metrics();
      expect(m.totalRequests).toBe(2);
      expect(m.cacheHits).toBe(1);
      expect(m.cacheMisses).toBe(1);
      await cache.resetMetrics();
      expect((await cache.metrics()).totalRequests).toBe(0);
    });

    it("sync leaves orphans alone by default and deletes when asked", async () => {
      await cache.get(URL_A);
      const orphan = "test-cache::orphan-blob";
      await storage.write(orphan, new Uint8Array([1, 2, 3]).buffer);
      expect((await cache.sync()).removedFiles).toBe(0);
      expect(await storage.exists(orphan)).toBe(true);
      expect((await cache.sync({ removeOrphans: true })).removedFiles).toBe(1);
      expect(await storage.exists(orphan)).toBe(false);
    });

    it("evicts past maxSizeBytes", async () => {
      const big = new Uint8Array(30_000);
      fetchSpy.mockImplementation(
        async () => new Response(big, { status: 200, headers: { "Content-Length": String(big.byteLength) } }),
      );
      await cache.get("https://cdn.test/big1.bin");
      await cache.get("https://cdn.test/big2.bin");
      await cache.get("https://cdn.test/big3.bin");
      expect((await cache.stats()).totalSizeBytes).toBeLessThanOrEqual(50_000);
    });
  });

  describe("cancellation", () => {
    it("handle.cancel() withdraws that caller and leaves the download to the other", async () => {
      slowFetch();
      const leaving = cache.get(URL_A);
      const staying = cache.get(URL_A);
      await vi.waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1));

      leaving.cancel();

      expect(await leaving).toBeNull();
      expect(leaving.status).toBe("cancelled");
      expect((await staying)?.sizeBytes).toBe(BODY.byteLength);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });

    it("cancelDownload(cacheKey) stops the download for every caller", async () => {
      slowFetch();
      const first = cache.get(URL_A);
      const second = cache.get(URL_A);
      await vi.waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1));

      await cache.cancelDownload(URL_A);

      expect(await first).toBeNull();
      expect(await second).toBeNull();
      expect(first.status).toBe("cancelled");
      expect(await cache.has(URL_A)).toBe(false);
    });

    it("cancelAllDownloads settles every handle cancelled", async () => {
      slowFetch();
      const handles = [URL_A, URL_B].map((url) => cache.get(url));
      await vi.waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(2));

      await cache.cancelAllDownloads();

      for (const handle of handles) {
        expect(await handle).toBeNull();
        expect(handle.status).toBe("cancelled");
      }
    });
  });

  describe("events", () => {
    it("every listener gets each event once", async () => {
      const seen = [0, 0, 0];
      const offs = seen.map((_, i) => cache.on("downloadCompleted", () => seen[i]++));
      await cache.get(URL_A);
      expect(seen).toEqual([1, 1, 1]);

      offs[0]();
      await cache.get(`${URL_A}?x=1`);
      expect(seen).toEqual([1, 2, 2]);
    });

    it("once resolves with the next event", async () => {
      const next = cache.once("downloadCompleted", { timeoutMs: 2000 });
      await cache.get(URL_A);
      expect((await next).cacheKey).toBe(URL_A);
    });

    it("handle.on filters to the handle's key", async () => {
      const cacheKeys: string[] = [];
      const handle = cache.get(URL_A);
      handle.on("downloadCompleted", (e) => cacheKeys.push(e.cacheKey));
      await Promise.all([handle, cache.get(URL_B)]);
      await vi.waitFor(() => expect(cacheKeys).toEqual([URL_A]));
    });

    it("carries the negative-cache fields on the failure events", async () => {
      await cache.destroy();
      cache = await JsMediaCache.create({
        name: "payload-cache",
        storage: new MemoryStorageAdapter(),
        negativeCache: { enabled: true },
      });
      const payloads: CacheEvent[] = [];
      cache.on("failureRemembered", (e) => payloads.push(e));
      cache.on("fetchSuppressed", (e) => payloads.push(e));

      await cache.get("https://cdn.test/missing.bin").then(null, () => {});
      await cache.get("https://cdn.test/missing.bin").then(null, () => {});

      const remembered = payloads.find((p) => p.type === "failureRemembered");
      const suppressed = payloads.find((p) => p.type === "fetchSuppressed");
      for (const p of [remembered, suppressed]) {
        expect(p).toMatchObject({ httpStatus: 404, consecutiveFailures: 1 });
        expect(p!.suppressUntil).toBeGreaterThan(Date.now());
      }
    });

    it("omits them elsewhere rather than sending zeros", async () => {
      let completed: CacheEvent | undefined;
      cache.on("downloadCompleted", (e) => (completed = e));
      await cache.get(URL_A);
      expect(completed).toMatchObject({ type: "downloadCompleted", cacheKey: URL_A, sizeBytes: BODY.byteLength });
      expect("httpStatus" in completed!).toBe(false);
      expect("consecutiveFailures" in completed!).toBe(false);
      expect("suppressUntil" in completed!).toBe(false);
    });
  });

  describe("progress cadence", () => {
    const emitter = () =>
      (cache.core as unknown as {
        _emitter: { minProgressInterval(type: string, cacheKey: string): number | null };
      })._emitter;

    it("a handle subscriber's everyMs retunes the producer for its key, and relaxes on leave", () => {
      slowFetch();
      const handle = cache.get(URL_A);
      const off = handle.on("downloadProgress", () => {}, { everyMs: 40 });
      expect(emitter().minProgressInterval("downloadProgress", URL_A)).toBe(40);
      expect(emitter().minProgressInterval("downloadProgress", URL_B)).toBeNull();
      off();
      expect(emitter().minProgressInterval("downloadProgress", URL_A)).toBeNull();
      handle.cancel();
    });

    it("a cache-level subscriber's everyMs sets a floor across keys", () => {
      const off = cache.on("downloadProgress", () => {}, { everyMs: 500 });
      expect(emitter().minProgressInterval("downloadProgress", "x")).toBe(500);
      off();
      expect(emitter().minProgressInterval("downloadProgress", "x")).toBeNull();
    });

    it("leaves other event types alone", () => {
      const handle = cache.get(URL_A);
      handle.on("downloadCompleted", () => {}, { everyMs: 40 });
      expect(emitter().minProgressInterval("downloadProgress", URL_A)).toBeNull();
    });
  });

  describe("composite", () => {
    it("members round-trip, list with their sizes, and evict", async () => {
      const entry = cache.composite("parent-1");
      await entry.write("m1", new Uint8Array([1, 2, 3]));
      await entry.write("m2", new Uint8Array([4, 5]));
      expect(await entry.has("m1")).toBe(true);
      expect(new Uint8Array((await entry.read("m1"))!)).toEqual(new Uint8Array([1, 2, 3]));
      const members = await entry.list();
      expect(members).toEqual(
        expect.arrayContaining([
          { id: "m1", offset: 0, length: 3, present: true },
          { id: "m2", offset: 0, length: 2, present: true },
        ]),
      );
      await entry.evict("m1");
      expect(await entry.has("m1")).toBe(false);
    });

    it("readRange reads a byte window of chunked bytes", async () => {
      const entry = cache.composite("ranged");
      await entry.writeChunk(0, new Uint8Array([10, 11, 12, 13, 14, 15]));
      const bytes = await cache.readRange("ranged", 2, 5);
      expect(new Uint8Array(bytes!)).toEqual(new Uint8Array([12, 13, 14]));
    });

    it("readRange rejects an empty or negative window", async () => {
      await expect(cache.readRange("ranged", 5, 5)).rejects.toThrow(/invalid range/);
      await expect(cache.readRange("ranged", -1, 5)).rejects.toThrow(/invalid range/);
    });
  });

  describe("resolveCacheKey", () => {
    it("honours the cache's includeQueryString, and a per-call override", async () => {
      await cache.destroy();
      cache = await JsMediaCache.create({ storage: new MemoryStorageAdapter(), includeQueryString: false });
      const url = "https://cdn.test/clip.mp4?token=abc";
      expect(await cache.resolveCacheKey(url)).not.toContain("token=abc");
      expect(await cache.resolveCacheKey(url, { includeQueryString: true })).toContain("token=abc");
      expect(await cache.resolveCacheKey(url, { cacheKey: "named" })).toBe("named");
    });
  });
});
