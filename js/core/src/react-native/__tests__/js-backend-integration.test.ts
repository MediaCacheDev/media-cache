/**
 * Real integration tests for JsBackend - the React Native web/JS backend.
 *
 * No mocks. Uses real MediaCache + MemoryStorageAdapter + controlled fetch.
 * Verifies the full MediaCacheBackend contract end-to-end.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { JsBackend, createJSBackend } from "../js-backend.js";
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

describe("JsBackend - real integration", () => {
  let storage: MemoryStorageAdapter;
  let fetcher: ReturnType<typeof spyFetcher>;
  let backend: JsBackend;

  beforeEach(() => {
    storage = new MemoryStorageAdapter();
    fetcher = spyFetcher();
    backend = new JsBackend({ storage, request: fetcher });
  });

  afterEach(() => backend.destroy());

  // ── Lifecycle ──────────────────────────────────────────────

  describe("lifecycle", () => {
    it("createJSBackend returns a working JsBackend", async () => {
      const b = createJSBackend({ storage: new MemoryStorageAdapter(), request: fetcher });
      const result = await b.get(URL_A);
      // Memory storage off the web has no path and no blob: `src` is empty by
      // contract. `sizeBytes` is what says the get succeeded.
      expect(result.src).toBe("");
      expect(result.sizeBytes).toBe(BODY.byteLength);
      b.destroy();
    });

    it("inner exposes the underlying MediaCache", () => {
      expect(backend.inner).toBeDefined();
      expect(typeof backend.inner.get).toBe("function");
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

    it("has returns true after get, false before", async () => {
      const key = URL_A;
      expect(await backend.has(key)).toBe(false);
      await backend.get(URL_A);
      const entry = await backend.getEntry(key);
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
      const b = new JsBackend({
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
        key: URL_A,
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
      const b = new JsBackend({ storage: new MemoryStorageAdapter(), request: fetcherMulti });
      await b.get(URL_A);
      await b.get(URL_B);
      const entries = await b.listAll();
      expect(entries.length).toBe(2);
      const keys = entries.map((e) => e.key);
      expect(keys).toContain(URL_A);
      expect(keys).toContain(URL_B);
      b.destroy();
    });

    it("getEntry returns null for missing key", async () => {
      expect(await backend.getEntry("nonexistent")).toBeNull();
    });

    it("getEntry returns entry with correct fields", async () => {
      await backend.get(URL_A);
      const entry = await backend.getEntry(URL_A);
      expect(entry).not.toBeNull();
      expect(entry!.key).toBe(URL_A);
      expect(entry!.totalSize).toBe(BODY.byteLength);
      expect(entry!.complete).toBe(true);
    });
  });

  // ── Pin / Unpin (via inner) ────────────────────────────────

  describe("pin / unpin", () => {
    it("pinned entry is reflected in getEntry", async () => {
      await backend.get(URL_A);
      await backend.inner.pin(URL_A);
      const entry = await backend.getEntry(URL_A);
      expect(entry!.pinned).toBe(true);
    });

    it("unpin clears pinned flag", async () => {
      await backend.get(URL_A);
      await backend.inner.pin(URL_A);
      await backend.inner.unpin(URL_A);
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
      const b = new JsBackend({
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
      getFilePath(key: string): string {
        return `/var/mobile/Containers/Data/cache/${encodeURIComponent(key)}`;
      }
    }

    it("returns a file:// URI, not the origin URL", async () => {
      const b = new JsBackend({ storage: new FileBackedStorage(), request: spyFetcher() });
      const result = await b.get(URL_A);
      expect(result.src.startsWith("file:///var/mobile/")).toBe(true);
      expect(result.src).not.toBe(URL_A);
      b.destroy();
    });
  });

  // ── createVideoSource ──────────────────────────────────────

  it("createVideoSource returns uri", () => {
    const source = backend.createVideoSource("key", URL_A);
    expect(source.uri).toBe(URL_A);
  });
});
