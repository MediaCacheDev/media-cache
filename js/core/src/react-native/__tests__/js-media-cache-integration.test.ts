/**
 * Real integration tests for JsMediaCache - the React Native web/JS backend.
 *
 * No mocks. Uses real MediaCache + MemoryStorageAdapter + controlled fetch.
 * Verifies the full MediaCache contract end-to-end.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { JsMediaCache } from "../js-media-cache.js";
import { MemoryStorageAdapter } from "../../storage/memory-storage.js";
import type { BackendCacheEvent, BackendEventType } from "../backend.js";

const BODY = new TextEncoder().encode("integration-test-payload");
const BODY_B = new TextEncoder().encode("second-file-content-longer");

function spyFetcher(body: Uint8Array = BODY) {
  return vi.fn(async (url: string) =>
    new Response(body as BodyInit, {
      status: 200,
      headers: {
        "Content-Length": String(body.byteLength),
        "Content-Type": "application/octet-stream",
      },
    }),
  );
}

const URL_A = "https://cdn.test/a.bin";
const URL_B = "https://cdn.test/b.bin";

describe("JsMediaCache - real integration", () => {
  let storage: MemoryStorageAdapter;
  let fetcher: ReturnType<typeof spyFetcher>;
  let backend: JsMediaCache;

  beforeEach(() => {
    storage = new MemoryStorageAdapter();
    fetcher = spyFetcher();
    backend = new JsMediaCache({ storage, request: fetcher });
  });

  afterEach(() => backend.destroy());

  // ── Lifecycle ──────────────────────────────────────────────

  describe("lifecycle", () => {
    it("the constructor returns a working JsMediaCache", async () => {
      const b = new JsMediaCache({ storage: new MemoryStorageAdapter(), request: fetcher });
      const result = await b.get(URL_A);
      // Memory storage off the web has no path and no blob: `src` is empty by
      // contract. `sizeBytes` is what says the get succeeded.
      expect(result.src).toBe("");
      expect(result.sizeBytes).toBe(BODY.byteLength);
      b.destroy();
    });

  });

  // ── get / has / invalidate / clear ────────────────────────

  describe("get / has / invalidate / clear", () => {
    it("first get: fetches from network, returns result", async () => {
      const result = await backend.get(URL_A);
      expect(result.fromCache).toBe(false);
      expect(result.sizeBytes).toBe(BODY.byteLength);
      expect(result.src).toBe("");
      expect(fetcher).toHaveBeenCalledTimes(1);
    });

    it("second get: serves from cache, no network call", async () => {
      await backend.get(URL_A);
      fetcher.mockClear();
      const result = await backend.get(URL_A);
      expect(result.fromCache).toBe(true);
      expect(fetcher).not.toHaveBeenCalled();
    });

    it("release is safe for any key and leaves the entry cached", async () => {
      await backend.get(URL_A);
      await backend.release(URL_A);
      await backend.release("never-fetched");
      expect(await backend.has(URL_A)).toBe(true);
    });

    it("has returns true after get, false before", async () => {
      const cacheKey = URL_A;
      expect(await backend.has(cacheKey)).toBe(false);
      await backend.get(URL_A);
      const entry = await backend.getEntry(cacheKey);
      expect(entry).not.toBeNull();
    });

    it("invalidate removes entry", async () => {
      await backend.get(URL_A);
      const entry = await backend.getEntry(URL_A);
      expect(entry).not.toBeNull();
      await backend.invalidate(URL_A);
      const after = await backend.getEntry(URL_A);
      expect(after).toBeNull();
    });

    it("clear removes all entries", async () => {
      await backend.get(URL_A);
      await backend.get(URL_B);
      const before = await backend.listAll();
      expect(before.length).toBe(2);
      await backend.clear();
      const after = await backend.listAll();
      expect(after.length).toBe(0);
    });
  });

  // ── Strategies ─────────────────────────────────────────────

  describe("strategies", () => {
    it("network-only fetches every time", async () => {
      await backend.get(URL_A, { strategy: "network-only" });
      await backend.get(URL_A, { strategy: "network-only" });
      expect(fetcher).toHaveBeenCalledTimes(2);
    });

    it("cache-only rejects for uncached entry", async () => {
      await expect(
        backend.get(URL_A, { strategy: "cache-only" }),
      ).rejects.toThrow();
    });
  });

  // ── Stats / Metrics ────────────────────────────────────────

  describe("stats and metrics", () => {
    it("stats reflect cached data", async () => {
      await backend.get(URL_A);
      const s = await backend.stats();
      expect(s.totalSizeBytes).toBeGreaterThan(0);
      expect(s.entryCount).toBe(1);
    });

    it("metrics track requests and hits", async () => {
      await backend.get(URL_A);
      await backend.get(URL_A);
      const m = await backend.metrics();
      expect(m.totalRequests).toBe(2);
      expect(m.cacheHits).toBe(1);
      expect(m.cacheMisses).toBe(1);
      expect(m.hitRate).toBeCloseTo(0.5);
    });
  });

  // ── Events ─────────────────────────────────────────────────

  describe("events", () => {
    it("emits downloadCompleted on successful fetch", async () => {
      const events: BackendCacheEvent[] = [];
      backend.on("downloadCompleted", (e) => events.push(e));
      await backend.get(URL_A);
      expect(events.length).toBe(1);
      expect(events[0].type).toBe("downloadCompleted");
    });

    it("emits cacheHit on second fetch", async () => {
      await backend.get(URL_A);
      const events: BackendCacheEvent[] = [];
      backend.on("cacheHit", (e) => events.push(e));
      await backend.get(URL_A);
      expect(events.length).toBe(1);
    });

    it("unsubscribe stops events", async () => {
      const events: BackendCacheEvent[] = [];
      const unsub = backend.on("downloadCompleted", (e) => events.push(e));
      unsub();
      await backend.get(URL_A);
      expect(events.length).toBe(0);
    });

    it("carries the negative-cache payload across the seam", async () => {
      // This seam used to narrow every event to six fields, so a suppression
      // arrived saying only that *something* was withheld - no status, no
      // retry time - while `MediaCache.on()` beside it carried all three.
      const notFound = vi.fn(async () => new Response("nope", { status: 404 }));
      const b = new JsMediaCache({
        storage: new MemoryStorageAdapter(),
        request: notFound,
        negativeCache: { enabled: true },
      });
      const events: BackendCacheEvent[] = [];
      b.on("failureRemembered", (e) => events.push(e));
      b.on("fetchSuppressed", (e) => events.push(e));

      await expect(b.get(URL_A)).rejects.toThrow();
      await expect(b.get(URL_A)).rejects.toThrow();

      const [remembered, suppressed] = events;
      expect(remembered).toMatchObject({
        type: "failureRemembered",
        cacheKey: URL_A,
        httpStatus: 404,
        consecutiveFailures: 1,
      });
      expect(remembered.suppressUntil).toBeGreaterThan(Date.now());
      expect(suppressed).toMatchObject({
        type: "fetchSuppressed",
        httpStatus: 404,
        consecutiveFailures: 1,
      });
      expect(suppressed.suppressUntil).toBeGreaterThan(Date.now());
      b.destroy();
    });

    it("leaves the negative-cache fields undefined on every other event", async () => {
      const events: BackendCacheEvent[] = [];
      backend.on("downloadCompleted", (e) => events.push(e));
      await backend.get(URL_A);
      expect(events[0].httpStatus).toBeUndefined();
      expect(events[0].consecutiveFailures).toBeUndefined();
      expect(events[0].suppressUntil).toBeUndefined();
    });
  });

  // ── list / getEntry ────────────────────────────────────────

  describe("list / getEntry", () => {
    it("list returns all cached entries", async () => {
      const fetcherMulti = vi.fn(async (url: string) => {
        const body = url.includes("a.bin") ? BODY : BODY_B;
        return new Response(body, {
          status: 200,
          headers: { "Content-Length": String(body.byteLength) },
        });
      });
      const b = new JsMediaCache({ storage: new MemoryStorageAdapter(), request: fetcherMulti });
      await b.get(URL_A);
      await b.get(URL_B);
      const entries = await b.listAll();
      expect(entries.length).toBe(2);
      const cacheKeys = entries.map((e) => e.cacheKey);
      expect(cacheKeys).toContain(URL_A);
      expect(cacheKeys).toContain(URL_B);
      b.destroy();
    });

    it("getEntry returns null for missing key", async () => {
      expect(await backend.getEntry("nonexistent")).toBeNull();
    });

    it("getEntry returns entry with correct fields", async () => {
      await backend.get(URL_A);
      const entry = await backend.getEntry(URL_A);
      expect(entry).not.toBeNull();
      expect(entry!.cacheKey).toBe(URL_A);
      expect(entry!.totalSize).toBe(BODY.byteLength);
      expect(entry!.complete).toBe(true);
    });
  });

  // ── Pin / Unpin ────────────────────────────────

  describe("pin / unpin", () => {
    it("pinned entry is reflected in getEntry", async () => {
      await backend.get(URL_A);
      await backend.pin(URL_A);
      const entry = await backend.getEntry(URL_A);
      expect(entry!.pinned).toBe(true);
    });

    it("unpin clears pinned flag", async () => {
      await backend.get(URL_A);
      await backend.pin(URL_A);
      await backend.unpin(URL_A);
      const entry = await backend.getEntry(URL_A);
      expect(entry!.pinned).toBe(false);
    });
  });

  // ── Eviction ───────────────────────────────────────────────

  describe("eviction", () => {
    it("entries are evicted when cache exceeds maxSizeBytes", async () => {
      const bigBody = new Uint8Array(600);
      const bigFetcher = vi.fn(async () =>
        new Response(bigBody, {
          status: 200,
          headers: { "Content-Length": String(bigBody.byteLength) },
        }),
      );
      const b = new JsMediaCache({
        storage: new MemoryStorageAdapter(),
        request: bigFetcher,
        maxSizeBytes: 1000,
      });

      await b.get("https://cdn.test/big1.bin");
      await b.get("https://cdn.test/big2.bin");

      const entries = await b.listAll();
      const totalSize = entries.reduce((sum, e) => sum + e.totalSize, 0);
      expect(totalSize).toBeLessThanOrEqual(1000);
      b.destroy();
    });
  });

  // ── onProgress ─────────────────────────────────────────────

  describe("onProgress", () => {
    it("accepts onProgress callback without error", async () => {
      const progress: Array<{ bytesReceived: number }> = [];
      const result = await backend.get(URL_A, {
        onProgress: (e) => progress.push(e),
      });
      expect(result.sizeBytes).toBe(BODY.byteLength);
    });
  });

  // ── src on a file-backed adapter ───────────────────────────

  describe("src with file-backed storage", () => {
    /**
     * What every real RN adapter (RNFS, Expo, blob-util) looks like to the
     * core: memory semantics plus a `getFilePath`. The JS backend used to hand
     * `result.src` straight through with no scheme applied, so it returned the
     * cache key while the docs claimed it returned a path - `toFileUri` lives
     * in the RN binding and only ever ran on the *native* path.
     */
    class FileBackedStorage extends MemoryStorageAdapter {
      getFilePath(cacheKey: string): string {
        return `/var/mobile/Containers/Data/cache/${encodeURIComponent(cacheKey)}`;
      }
    }

    it("returns a file:// URI, not the origin URL", async () => {
      const b = new JsMediaCache({ storage: new FileBackedStorage(), request: spyFetcher() });
      const result = await b.get(URL_A);
      expect(result.src.startsWith("file:///var/mobile/")).toBe(true);
      expect(result.src).not.toBe(URL_A);
      b.destroy();
    });
  });

  // ── createVideoSource ──────────────────────────────────────

  it("createVideoSource returns uri", async () => {
    const source = await backend.createVideoSource("key", URL_A);
    expect(source.uri).toBe(URL_A);
  });

  // ── The members the old backend interface lacked ───────────────────

  describe("body readers and subscribe options", () => {
    it("the result reads its body as bytes, text and JSON", async () => {
      const json = new TextEncoder().encode(JSON.stringify({ hello: "rn" }));
      const b = new JsMediaCache({ storage: new MemoryStorageAdapter(), request: spyFetcher(json) });
      try {
        const r = await b.get(URL_A);
        expect(new Uint8Array(await r.data())).toEqual(json);
        expect(await r.text()).toBe('{"hello":"rn"}');
        expect(await r.json<{ hello: string }>()).toEqual({ hello: "rn" });
      } finally {
        await b.destroy();
      }
    });

    it("on() hands its options to the core, so a keyless everyMs sets the cadence floor", async () => {
      const onSpy = vi.spyOn(backend._core, "on");
      const off = backend.on("downloadProgress", () => {}, { everyMs: 25, leading: false });
      expect(onSpy).toHaveBeenCalledWith("downloadProgress", expect.any(Function), {
        everyMs: 25,
        leading: false,
      });
      off();
    });
  });

  describe("handle.onChange", () => {
    it("fires immediately with the current state, then on each transition", async () => {
      const h = backend.get(URL_A);
      const seen: string[] = [];
      const off = h.onChange((s) => seen.push(s.status));
      expect(seen).toEqual(["loading"]);
      await h;
      off();
      expect(seen).toEqual(["loading", "cached"]);
    });
  });

  describe("cache-level cancel", () => {
    const hanging = () =>
      vi.fn(
        (_url: string, init?: RequestInit) =>
          new Promise<Response>((_, reject) => {
            init?.signal?.addEventListener(
              "abort",
              () => reject(new DOMException("Aborted", "AbortError")),
              { once: true },
            );
          }),
      );

    it("cancelDownload stops a download every caller shares", async () => {
      const request = hanging();
      const b = new JsMediaCache({ storage: new MemoryStorageAdapter(), request });
      try {
        const first = b.get(URL_A);
        const second = b.get(URL_A);
        await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(1));
        await b.cancelDownload(first.cacheKey);
        await expect(first).rejects.toMatchObject({ name: "AbortError" });
        await expect(second).rejects.toMatchObject({ name: "AbortError" });
        expect(first.status).toBe("cancelled");
        expect(second.status).toBe("cancelled");
      } finally {
        await b.destroy();
      }
    });

    it("handle.cancel() rejects a withdrawn caller, even when a sharer keeps the download", async () => {
      let respond!: () => void;
      const gate = new Promise<void>((r) => (respond = r));
      const request = vi.fn(async () => {
        await gate;
        return new Response(BODY as BodyInit, {
          status: 200,
          headers: { "Content-Length": String(BODY.byteLength) },
        });
      });
      const b = new JsMediaCache({ storage: new MemoryStorageAdapter(), request });
      try {
        const leaving = b.get(URL_A);
        const staying = b.get(URL_A);
        await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(1));
        leaving.cancel();
        respond();
        await expect(leaving).rejects.toMatchObject({ name: "AbortError" });
        expect(leaving.status).toBe("cancelled");
        await expect(staying).resolves.toMatchObject({ sizeBytes: BODY.byteLength });
      } finally {
        await b.destroy();
      }
    });

    it("cancelAllDownloads stops every running download", async () => {
      const request = hanging();
      const b = new JsMediaCache({ storage: new MemoryStorageAdapter(), request });
      try {
        const handles = [b.get(URL_A), b.get(URL_B)];
        await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2));
        await b.cancelAllDownloads();
        for (const h of handles) await expect(h).rejects.toMatchObject({ name: "AbortError" });
      } finally {
        await b.destroy();
      }
    });
  });

  describe("the rest of MediaCache", () => {
    it("create() resolves a working cache", async () => {
      const b = await JsMediaCache.create({ storage: new MemoryStorageAdapter(), request: fetcher });
      expect(b).toBeInstanceOf(JsMediaCache);
      await b.destroy();
    });

    it("pin / unpin flip the entry's pinned flag", async () => {
      await backend.get(URL_A);
      await backend.pin(URL_A);
      expect((await backend.getEntry(URL_A))?.pinned).toBe(true);
      await backend.unpin(URL_A);
      expect((await backend.getEntry(URL_A))?.pinned).toBe(false);
    });

    it("invalidateMany resolves how many of the keys had an entry", async () => {
      await backend.get(URL_A);
      await backend.get(URL_B);
      expect(await backend.invalidateMany([URL_A, URL_B, "https://cdn.test/absent"])).toBe(2);
      expect(await backend.has(URL_A)).toBe(false);
    });

    it("invalidateByTag removes what carries the tag", async () => {
      await backend.get(URL_A, { tags: ["feed"] });
      await backend.get(URL_B);
      expect(await backend.invalidateByTag("feed")).toBe(1);
      expect(await backend.has(URL_A)).toBe(false);
      expect(await backend.has(URL_B)).toBe(true);
    });

    it("getEntrySync / getMetadataSync answer in the facade shape", async () => {
      await backend.get(URL_A);
      const byCacheKey = backend.getEntrySync(URL_A);
      expect(byCacheKey).toMatchObject({ cacheKey: URL_A, cachedBytes: BODY.byteLength, complete: true });
      expect(byCacheKey).not.toHaveProperty("bytesReceived");
      expect(backend.getMetadataSync(URL_A)).toEqual(byCacheKey);
      expect(backend.getEntrySync("https://cdn.test/absent")).toBeNull();
    });

    it("listChunks is empty for an entry stored whole", async () => {
      await backend.get(URL_A);
      expect(await backend.listChunks(URL_A)).toEqual([]);
    });

    it("sync resolves counts, not the core's arrays", async () => {
      await backend.get(URL_A);
      const result = await backend.sync();
      expect(result).toEqual({
        orphanedEntries: expect.any(Number),
        orphanedFiles: expect.any(Number),
        removedFiles: expect.any(Number),
        repairedEntries: expect.any(Number),
      });
    });

    it("flushIndex and resetMetrics pass through", async () => {
      await backend.get(URL_A);
      await backend.flushIndex();
      expect((await backend.metrics()).totalRequests).toBeGreaterThan(0);
      await backend.resetMetrics();
      expect((await backend.metrics()).totalRequests).toBe(0);
    });

    it("getTotalSize: the entry's size, -1 with no entry", async () => {
      await backend.get(URL_A);
      expect(await backend.getTotalSize(URL_A)).toBe(BODY.byteLength);
      expect(await backend.getTotalSize("https://cdn.test/absent")).toBe(-1);
    });

    it("setVideoEvictionMode is false for a missing entry", async () => {
      expect(await backend.setVideoEvictionMode("https://cdn.test/absent", "whole")).toBe(false);
    });

    it("prefetchStream hands the core the portable stream fields over the request ones", async () => {
      const spy = vi.spyOn(backend._core, "prefetchStream").mockResolvedValue(undefined);
      await backend.prefetchStream(URL_A, {
        cacheKey: "clip",
        ttl: 60,
        prefetchSeconds: 5,
        downloadMode: "full",
        chunkSizeBytes: 1 << 20,
        bitrate: "lowest",
      });
      expect(spy).toHaveBeenCalledWith(
        URL_A,
        expect.objectContaining({
          cacheKey: "clip",
          ttl: 60,
          prefetchSeconds: 5,
          downloadMode: "full",
          chunkSizeBytes: 1 << 20,
          bitrate: "lowest",
        }),
      );
    });

    it("warmVideoSection hands the core the window over the request options", async () => {
      const result = { parentCacheKey: "p", format: "hls" as const, membersWarmed: 3, membersFailed: 0 };
      const spy = vi.spyOn(backend._core, "warmVideoSection").mockResolvedValue(result);
      await expect(
        backend.warmVideoSection("https://cdn.test/v.m3u8", {
          fromSeconds: 10,
          toSeconds: 20,
          bitrate: "highest",
          headers: { a: "b" },
        }),
      ).resolves.toEqual(result);
      expect(spy).toHaveBeenCalledWith(
        "https://cdn.test/v.m3u8",
        expect.objectContaining({ fromSeconds: 10, toSeconds: 20, bitrate: "highest", headers: { a: "b" } }),
      );
    });

    it("exposes the core it adapts as _core, and no native instance id", () => {
      expect(typeof backend._core.get).toBe("function");
      expect((backend as { _nativeInstanceId?: number })._nativeInstanceId).toBeUndefined();
    });
  });

  describe("stream", () => {
    afterEach(() => {
      delete (globalThis as { document?: unknown }).document;
    });

    it("is absent where there is no DOM to play into - a device", () => {
      expect(backend.stream).toBeUndefined();
    });

    it("is there on the web, and opens the core's stream with the portable options", async () => {
      (globalThis as { document?: unknown }).document = {
        addEventListener() {},
        removeEventListener() {},
      };
      const b = new JsMediaCache({ storage: new MemoryStorageAdapter(), request: fetcher });
      const handle = {
        cacheKey: "clip",
        getBufferedRanges: async () => [],
        getTotalSize: async () => 0,
        destroy: async () => {},
      };
      const spy = vi
        .spyOn(b._core, "stream")
        .mockReturnValue(Object.assign(Promise.resolve(handle), handle) as never);

      expect(typeof b.stream).toBe("function");
      await expect(b.stream!(URL_A, { cacheKey: "clip", fetchAheadSeconds: 30 })).resolves.toBe(handle);
      expect(spy).toHaveBeenCalledWith(
        URL_A,
        expect.objectContaining({ cacheKey: "clip", fetchAheadSeconds: 30 }),
      );
      await b.destroy();
    });
  });
});
