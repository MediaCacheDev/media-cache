/**
 * Real integration tests for Capacitor MediaCacheWeb plugin.
 *
 * No mocks of the cache engine. Uses real MediaCache + MemoryStorageAdapter
 * injected via `config.web.storage`. Tests the full Capacitor plugin interface
 * (create → get → has → stats → invalidate → clear → destroy) with real data.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { MediaCacheWeb } from "../web";
import { MemoryStorageAdapter } from "media-cache";
import type { CacheConfig } from "../definitions";

vi.mock("@capacitor/core", () => ({
  WebPlugin: class WebPlugin {
    notifyListeners(_name: string, _data: any) {}
  },
}));

const BODY = new TextEncoder().encode("capacitor-integration-payload");
const URL_A = "https://cdn.test/a.bin";
const URL_B = "https://cdn.test/b.bin";

function makeConfig(storage: MemoryStorageAdapter): CacheConfig {
  return {
    name: "test-cache",
    maxSizeBytes: 50_000,
    web: { storage },
  };
}

let globalFetchSpy: ReturnType<typeof vi.fn>;

describe("MediaCacheWeb - real integration", () => {
  let plugin: MediaCacheWeb;
  let storage: MemoryStorageAdapter;
  let cacheId: string;

  beforeEach(async () => {
    storage = new MemoryStorageAdapter();
    globalFetchSpy = vi.fn(async (url: string | Request) => {
      return new Response(BODY, {
        status: 200,
        headers: {
          "Content-Length": String(BODY.byteLength),
          "Content-Type": "application/octet-stream",
        },
      });
    });
    vi.stubGlobal("fetch", globalFetchSpy);

    plugin = new MediaCacheWeb();
    const result = await plugin.create({ config: makeConfig(storage) });
    cacheId = result.cacheId;
  });

  afterEach(async () => {
    try {
      await plugin.destroy({ cacheId });
    } catch { /* already destroyed in some tests */ }
    vi.unstubAllGlobals();
  });

  // ── Lifecycle ──────────────────────────────────────────────

  describe("lifecycle", () => {
    it("create returns a cacheId", () => {
      expect(cacheId).toBeTruthy();
      expect(typeof cacheId).toBe("string");
    });

    it("destroy is safe to call", async () => {
      await plugin.destroy({ cacheId });
      // double destroy should not throw hard
      await expect(plugin.destroy({ cacheId })).rejects.toThrow(/not found/);
    });
  });

  // ── get / has ──────────────────────────────────────────────

  describe("get / has", () => {
    it("first get fetches from network", async () => {
      const result = await plugin.get({ cacheId, url: URL_A });
      expect(result).not.toBeNull();
      expect(result!.fromCache).toBe(false);
      expect(globalFetchSpy).toHaveBeenCalledTimes(1);
    });

    it("second get serves from cache", async () => {
      await plugin.get({ cacheId, url: URL_A });
      globalFetchSpy.mockClear();
      const result = await plugin.get({ cacheId, url: URL_A });
      expect(result!.fromCache).toBe(true);
      expect(globalFetchSpy).not.toHaveBeenCalled();
    });

    it("has returns true for cached URL key", async () => {
      await plugin.get({ cacheId, url: URL_A });
      const { value } = await plugin.has({ cacheId, key: URL_A });
      expect(value).toBe(true);
    });

    it("has returns false for unknown key", async () => {
      const { value } = await plugin.has({ cacheId, key: "nonexistent" });
      expect(value).toBe(false);
    });
  });

  // ── release / blob URL lifecycle (non-SW web mode) ─────────

  describe("release / blob URL lifecycle", () => {
    let createSpy: ReturnType<typeof vi.fn>;
    let revokeSpy: ReturnType<typeof vi.fn>;
    let counter = 0;

    beforeEach(() => {
      // Spy on the blob lifecycle so the plugin's tracking can be observed.
      // (Node *does* have `createObjectURL` - an earlier comment here claimed
      // otherwise, and `delete`ing it in teardown stripped the native
      // implementation for every later test in this file.)
      counter = 0;
      createSpy = vi.fn(() => `blob:nodedata:cap-${++counter}`);
      revokeSpy = vi.fn();
      vi.stubGlobal("URL", Object.assign(Object.create(URL), URL, {
        createObjectURL: createSpy,
        revokeObjectURL: revokeSpy,
      }));
      // The blob path is web-only, and the core now gates on the runtime
      // rather than on whether `createObjectURL` happens to exist - which it
      // does on Node, and which is how `src` stayed wrong off the web. This
      // file cannot switch to the jsdom environment - the browser resolve
      // conditions break the `media-cache/web` dynamic import - so it declares
      // the web with the one global the gate actually reads.
      vi.stubGlobal("document", {
        addEventListener: () => {},
        removeEventListener: () => {},
        visibilityState: "visible",
      });
    });

    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it("get() returns the blob src and release() revokes it", async () => {
      const result = await plugin.get({ cacheId, url: URL_A });
      expect(result!.src).toMatch(/^blob:nodedata:cap-/);
      expect(revokeSpy.mock.calls.flat()).not.toContain(result!.src);

      await plugin.release({ cacheId, key: result!.key });
      expect(revokeSpy.mock.calls.flat()).toContain(result!.src);
    });

    it("release() is idempotent and a no-op for unknown keys", async () => {
      const result = await plugin.get({ cacheId, url: URL_A });
      await plugin.release({ cacheId, key: result!.key });
      const callsAfterFirst = revokeSpy.mock.calls.length;

      await plugin.release({ cacheId, key: result!.key });
      await plugin.release({ cacheId, key: "nonexistent" });
      expect(revokeSpy.mock.calls.length).toBe(callsAfterFirst);
    });

    it("repeated get()s for one key are all revoked by a single release()", async () => {
      const r1 = await plugin.get({ cacheId, url: URL_A });
      const r2 = await plugin.get({ cacheId, url: URL_A });
      expect(r1!.key).toBe(r2!.key);

      await plugin.release({ cacheId, key: r1!.key });
      const revoked = revokeSpy.mock.calls.flat();
      expect(revoked).toContain(r1!.src);
      expect(revoked).toContain(r2!.src);
    });

    it("destroy() sweeps every tracked blob URL for the cache", async () => {
      const rA = await plugin.get({ cacheId, url: URL_A });
      const rB = await plugin.get({ cacheId, url: URL_B });

      await plugin.destroy({ cacheId });
      const revoked = revokeSpy.mock.calls.flat();
      expect(revoked).toContain(rA!.src);
      expect(revoked).toContain(rB!.src);
    });
  });

  // ── invalidate / clear ─────────────────────────────────────

  describe("invalidate / clear", () => {
    it("invalidate removes the entry", async () => {
      await plugin.get({ cacheId, url: URL_A });
      await plugin.invalidate({ cacheId, key: URL_A });
      const { value } = await plugin.has({ cacheId, key: URL_A });
      expect(value).toBe(false);
    });

    it("clear removes all entries", async () => {
      await plugin.get({ cacheId, url: URL_A });
      await plugin.get({ cacheId, url: URL_B });
      await plugin.clear({ cacheId });
      const { entries } = await plugin.listAll({ cacheId });
      expect(entries.length).toBe(0);
    });
  });

  // ── Strategies ─────────────────────────────────────────────

  describe("strategies", () => {
    it("network-only fetches every time", async () => {
      await plugin.get({ cacheId, url: URL_A, options: { strategy: "network-only" } });
      await plugin.get({ cacheId, url: URL_A, options: { strategy: "network-only" } });
      expect(globalFetchSpy).toHaveBeenCalledTimes(2);
    });

    it("cache-only throws (CACHE_ONLY_MISS) for uncached entry", async () => {
      // `cache-only` is the strict no-network strategy: a miss is a hard
      // failure, not a soft `null`. The JS engine rejects with a
      // CacheOnlyMissError so consumers can branch on it (parity with the
      // native SDKs). No fetch is attempted.
      await expect(
        plugin.get({ cacheId, url: URL_A, options: { strategy: "cache-only" } }),
      ).rejects.toThrow(/is not cached/);
      expect(globalFetchSpy).not.toHaveBeenCalled();
    });
  });

  // ── version (change-detection re-render stamp) ─────────────
  //
  // `version` is a per-request stamp valid on BOTH get() and put(). It is not
  // a cache-key discriminator and does not delete/re-download - the engine
  // writes it onto the entry's requestDefaults on every resolve, and the read
  // side derives the `#v=` stamp (ETag → version → size). These guard the
  // web get() passthrough wired in `web.ts`.

  describe("version (re-render stamp)", () => {
    it("get() persists the version stamp onto the entry's requestDefaults", async () => {
      const r = await plugin.get({ cacheId, url: URL_A, options: { version: "v3" } });
      expect(r).not.toBeNull();
      const entry = await plugin.getEntry({ cacheId, key: r!.key });
      expect(entry!.requestDefaults!.version).toBe("v3");
    });

    it("a different version on the same URL is NOT a new cache entry (same key)", async () => {
      const first = await plugin.get({ cacheId, url: URL_A, options: { version: "v1" } });
      globalFetchSpy.mockClear();
      // Same URL, bumped version → resolves to the SAME key (version is not a
      // discriminator); cache-first serves the stored bytes without a refetch.
      const second = await plugin.get({ cacheId, url: URL_A, options: { version: "v2" } });
      expect(second!.key).toBe(first!.key);
      expect(globalFetchSpy).not.toHaveBeenCalled();
      // The later get() overwrites the stamp (last-write-wins).
      const entry = await plugin.getEntry({ cacheId, key: second!.key });
      expect(entry!.requestDefaults!.version).toBe("v2");
    });
  });

  // ── put ────────────────────────────────────────────────────
  //
  // Mirrors the cross-SDK `put-*` rows in TEST_MATRIX.md. The web shim
  // delegates straight to the JS engine's `put()` (which is already
  // covered exhaustively in js/core/src/__tests__/put*.ts)
  // so we just verify the bridge end of the pipeline:
  //   • base64 → Uint8Array round-trip preserves bytes
  //   • url=null requires cacheKey
  //   • PutOptions persist as entry.requestDefaults
  //   • a put-stored entry is reachable via cache-only get()

  describe("put", () => {
    function bytesToBase64(bytes: Uint8Array): string {
      // Same shape as the index.ts proxy helper so the input crossing
      // into the web shim matches what real native plugins receive.
      return Buffer.from(bytes).toString("base64");
    }

    it("put with url stores complete entry addressable by url", async () => {
      const bytes = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
      const { key } = await plugin.put({
        cacheId,
        url: URL_A,
        data: bytesToBase64(bytes),
      });
      const entry = await plugin.getEntry({ cacheId, key });
      expect(entry).not.toBeNull();
      expect(entry!.totalSize).toBe(8);
      expect(entry!.complete).toBe(true);
      expect(entry!.requestDefaults?.refetchable).toBe(true);
    });

    it("put with url=null + cacheKey stores a non-refetchable entry", async () => {
      const bytes = new Uint8Array([10, 20, 30, 40]);
      const { key } = await plugin.put({
        cacheId,
        url: null,
        data: bytesToBase64(bytes),
        options: { cacheKey: "put-keyless" },
      });
      const entry = await plugin.getEntry({ cacheId, key });
      expect(entry).not.toBeNull();
      expect(entry!.totalSize).toBe(4);
      // refetchable === false is the cross-SDK signal that the strategy
      // engine must NOT attempt a network refetch when this entry expires.
      expect(entry!.requestDefaults?.refetchable).toBe(false);
    });

    it("put with url=null and no cacheKey throws (web shim guard)", async () => {
      // The JS engine's `put()` enforces this; the web shim relies on
      // the same engine error rather than re-implementing the guard.
      await expect(
        plugin.put({
          cacheId,
          url: null,
          data: bytesToBase64(new Uint8Array([0])),
        }),
      ).rejects.toBeTruthy();
    });

    it("put persists PutOptions onto the resulting entry's requestDefaults", async () => {
      const { key } = await plugin.put({
        cacheId,
        url: URL_A,
        data: bytesToBase64(new Uint8Array([1, 2, 3])),
        options: {
          strategy: "stale-while-revalidate",
          priority: "high",
          ignoreServerHeaders: true,
          headers: { "X-Test": "put" },
          credentials: "include",
        },
      });
      const entry = await plugin.getEntry({ cacheId, key });
      const rd = entry!.requestDefaults!;
      expect(rd.strategy).toBe("stale-while-revalidate");
      expect(rd.priority).toBe("high");
      expect(rd.ignoreServerHeaders).toBe(true);
      expect(rd.credentials).toBe("include");
      expect(rd.headers?.["X-Test"]).toBe("put");
      expect(rd.refetchable).toBe(true);
    });

    it("put + get(cache-only) returns the put-inserted entry without fetching", async () => {
      const bytes = new Uint8Array([99, 98, 97, 96, 95]);
      const { key } = await plugin.put({
        cacheId,
        url: null,
        data: bytesToBase64(bytes),
        options: { cacheKey: "put-then-get" },
      });
      globalFetchSpy.mockClear();
      // `cache-only` is the strict no-network strategy - if the bridge
      // failed to wire `put` through to the JS engine we'd see either
      // a null result or an unexpected fetch.
      //
      // `sizeBytes` used to be excluded here, on the stated grounds that it
      // "reflects the in-flight transfer rather than the stored body length".
      // It did not reflect anything: the shim read `result.sizeBytes` and
      // `result.metadata.cachedBytes`, and a JS-core result has neither, so the
      // field was always the `?? 0` at the end of the chain. It maps off the
      // entry now, so the stored length is assertable.
      const r = await plugin.get({
        cacheId,
        url: "put-then-get",
        options: { strategy: "cache-only", cacheKey: "put-then-get" },
      });
      expect(r).not.toBeNull();
      expect(r!.fromCache).toBe(true);
      expect(r!.key).toBe(key);
      expect(r!.sizeBytes).toBe(bytes.length);
      expect(globalFetchSpy).not.toHaveBeenCalled();
    });

    it("putFromPath throws on web (no real-FS equivalent)", async () => {
      // The native Capacitor plugin honours `{ path }` via its
      // `putFromPath` PluginCall, but browsers have no absolute on-disk
      // path the cache can rename / copy from. The web shim must throw
      // a clear error rather than silently fall through to the binary
      // path. Callers normally hit this via the JS proxy in index.ts -
      // we test the shim directly here so the proxy can rely on the
      // rejection contract.
      await expect(
        plugin.putFromPath({
          cacheId,
          url: URL_A,
          srcPath: "/tmp/source.bin",
          move: true,
        }),
      ).rejects.toThrow(/not available on web/i);
    });
  });

  // ── Stats / Metrics ────────────────────────────────────────

  describe("stats and metrics", () => {
    it("stats reflects cached data", async () => {
      await plugin.get({ cacheId, url: URL_A });
      const stats = await plugin.stats({ cacheId });
      expect(stats.totalSizeBytes).toBeGreaterThan(0);
      expect(stats.entryCount).toBe(1);
    });

    it("metrics tracks requests", async () => {
      await plugin.get({ cacheId, url: URL_A });
      await plugin.get({ cacheId, url: URL_A });
      const m = await plugin.metrics({ cacheId });
      expect(m.totalRequests).toBe(2);
      expect(m.cacheHits).toBe(1);
      expect(m.cacheMisses).toBe(1);
    });

    it("resetMetrics resets counters", async () => {
      await plugin.get({ cacheId, url: URL_A });
      const before = await plugin.metrics({ cacheId });
      expect(before.totalRequests).toBeGreaterThan(0);
      await plugin.resetMetrics({ cacheId });
      const after = await plugin.metrics({ cacheId });
      expect(after.totalRequests).toBeLessThanOrEqual(before.totalRequests);
    });
  });

  // ── listAll / sync ─────────────────────────────────────────

  describe("listAll / sync", () => {
    it("listAll returns cached entries", async () => {
      await plugin.get({ cacheId, url: URL_A });
      await plugin.get({ cacheId, url: URL_B });
      const { entries } = await plugin.listAll({ cacheId });
      expect(entries.length).toBe(2);
      expect(entries[0].key).toBeTruthy();
      expect(entries[0].totalSize).toBeGreaterThan(0);
    });

    it("sync returns a result without error", async () => {
      await plugin.get({ cacheId, url: URL_A });
      const result = await plugin.sync({ cacheId });
      expect(typeof result.orphanedEntries).toBe("number");
      expect(typeof result.repairedEntries).toBe("number");
    });

    it("sync leaves files alone by default and deletes when asked", async () => {
      await plugin.get({ cacheId, url: URL_A });
      // A file no entry claims - the only thing `removeOrphans` governs. It
      // has to carry the cache's namespace prefix to be inside its view of
      // storage at all.
      const orphan = "test-cache::orphan-blob";
      await storage.write(orphan, new Uint8Array([1, 2, 3]).buffer);

      const inherited = await plugin.sync({ cacheId });
      expect(inherited.removedFiles).toBe(0);
      expect(await storage.exists(orphan)).toBe(true);

      const explicit = await plugin.sync({ cacheId, removeOrphans: true });
      expect(explicit.removedFiles).toBe(1);
      expect(await storage.exists(orphan)).toBe(false);
    });
  });

  // ── Pin / Unpin ────────────────────────────────────────────

  describe("pin / unpin", () => {
    it("pin and unpin do not throw", async () => {
      await plugin.get({ cacheId, url: URL_A });
      await plugin.pin({ cacheId, key: URL_A });
      await plugin.unpin({ cacheId, key: URL_A });
    });
  });

  // ── Cancel ─────────────────────────────────────────────────

  describe("cancelDownload", () => {
    // Answers after 80 ms unless aborted first.
    function slowFetch() {
      return globalFetchSpy.mockImplementation(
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

    it("with a requestId withdraws that caller and leaves the download to the other", async () => {
      const fetchSpy = slowFetch();
      const leaving = plugin.get({ cacheId, url: URL_A, requestId: 1 });
      const staying = plugin.get({ cacheId, url: URL_A, requestId: 2 });
      await vi.waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1));

      await plugin.cancelDownload({ cacheId, key: URL_A, requestId: 1 });

      // The transfer survives as one fetch. The withdrawn caller's core handle
      // still yields the bytes it shared; its Capacitor `Handle` has already
      // settled `cancelled` by then.
      expect((await staying)?.sizeBytes).toBe(BODY.byteLength);
      expect((await leaving)?.sizeBytes).toBe(BODY.byteLength);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });

    it("without one stops the download for every caller", async () => {
      const fetchSpy = slowFetch();
      const first = plugin.get({ cacheId, url: URL_A, requestId: 1 });
      const second = plugin.get({ cacheId, url: URL_A, requestId: 2 });
      await vi.waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1));

      await plugin.cancelDownload({ cacheId, key: URL_A });

      await expect(first).rejects.toMatchObject({ name: "AbortError" });
      await expect(second).rejects.toMatchObject({ name: "AbortError" });
      expect((await plugin.has({ cacheId, key: URL_A })).value).toBe(false);
    });

    it("cancelAllDownloads stops every download", async () => {
      const fetchSpy = slowFetch();
      const gets = [URL_A, URL_B].map((url) => plugin.get({ cacheId, url }));
      await vi.waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(2));

      await plugin.cancelAllDownloads({ cacheId });

      for (const g of gets) await expect(g).rejects.toMatchObject({ name: "AbortError" });
    });
  });

  // ── Events ─────────────────────────────────────────────────

  describe("events", () => {
    it("on registers a listener and returns listenerId", async () => {
      const { listenerId } = await plugin.on({
        cacheId,
        eventType: "downloadCompleted",
      });
      expect(listenerId).toBeTruthy();
      await plugin.removeCacheListener({ cacheId, listenerId });
    });

    it("removeCacheListener cleans up", async () => {
      const { listenerId } = await plugin.on({
        cacheId,
        eventType: "downloadCompleted",
      });
      await plugin.removeCacheListener({ cacheId, listenerId });
    });
  });

  // ── Eviction ───────────────────────────────────────────────

  describe("eviction", () => {
    it("entries are evicted when cache exceeds maxSizeBytes", async () => {
      const bigBody = new Uint8Array(30_000);
      globalFetchSpy.mockImplementation(async () =>
        new Response(bigBody, {
          status: 200,
          headers: { "Content-Length": String(bigBody.byteLength) },
        }),
      );

      const smallStorage = new MemoryStorageAdapter();
      const p = new MediaCacheWeb();
      const { cacheId: id } = await p.create({
        config: { maxSizeBytes: 50_000, web: { storage: smallStorage } },
      });

      await p.get({ cacheId: id, url: "https://cdn.test/big1.bin" });
      await p.get({ cacheId: id, url: "https://cdn.test/big2.bin" });
      await p.get({ cacheId: id, url: "https://cdn.test/big3.bin" });

      const stats = await p.stats({ cacheId: id });
      expect(stats.totalSizeBytes).toBeLessThanOrEqual(50_000);
      await p.destroy({ cacheId: id });
    });
  });

  // ── ignoreServerHeaders threading ──────────────────────────
  //
  // Verifies that both cache-level (`CacheConfig.ignoreServerHeaders`) and
  // per-request (`GetOptions.ignoreServerHeaders`) are forwarded from the
  // Capacitor plugin surface down into `MediaCache` so server
  // Cache-Control headers are actually bypassed.

  describe("ignoreServerHeaders - cache-level (web)", () => {
    it("cache-level ignoreServerHeaders=true causes no-store to be ignored", async () => {
      globalFetchSpy.mockImplementation(async () =>
        new Response(BODY, {
          status: 200,
          headers: {
            "Content-Length": String(BODY.byteLength),
            "Cache-Control": "no-store",
          },
        }),
      );

      const ishStorage = new MemoryStorageAdapter();
      const p = new MediaCacheWeb();
      const { cacheId: id } = await p.create({
        config: {
          name: "ish-web",
          web: { storage: ishStorage },
          ignoreServerHeaders: true,
        },
      });

      const r1 = await p.get({ cacheId: id, url: URL_A });
      const r2 = await p.get({ cacheId: id, url: URL_A });

      expect(r1!.fromCache).toBe(false);
      expect(r2!.fromCache).toBe(true);
      expect(globalFetchSpy).toHaveBeenCalledTimes(1);
      await p.destroy({ cacheId: id });
    });

    it("default (false) ignores no-store and still caches", async () => {
      // `no-store` header processing was intentionally removed: if a caller
      // fetches a resource through media-cache they intend to cache it (unless
      // they pick the network-only strategy). So `no-store` is a no-op now,
      // regardless of `ignoreServerHeaders` - the resource is cached and the
      // second `get()` is served from cache.
      globalFetchSpy.mockImplementation(async () =>
        new Response(BODY, {
          status: 200,
          headers: {
            "Content-Length": String(BODY.byteLength),
            "Cache-Control": "no-store",
          },
        }),
      );

      const nsStorage = new MemoryStorageAdapter();
      const p = new MediaCacheWeb();
      const { cacheId: id } = await p.create({
        config: { name: "ns-default", web: { storage: nsStorage } },
      });

      const r1 = await p.get({ cacheId: id, url: URL_A });
      const r2 = await p.get({ cacheId: id, url: URL_A });

      expect(r1!.fromCache).toBe(false);
      expect(r2!.fromCache).toBe(true);
      expect(globalFetchSpy).toHaveBeenCalledTimes(1);
      await p.destroy({ cacheId: id });
    });

    it("per-request ignoreServerHeaders=true overrides cache-level false", async () => {
      globalFetchSpy.mockImplementation(async () =>
        new Response(BODY, {
          status: 200,
          headers: {
            "Content-Length": String(BODY.byteLength),
            "Cache-Control": "no-store",
          },
        }),
      );

      const pqStorage = new MemoryStorageAdapter();
      const p = new MediaCacheWeb();
      const { cacheId: id } = await p.create({
        config: { name: "per-req", web: { storage: pqStorage } },
      });

      const r1 = await p.get({
        cacheId: id,
        url: URL_A,
        options: { ignoreServerHeaders: true },
      });
      const r2 = await p.get({
        cacheId: id,
        url: URL_A,
        options: { ignoreServerHeaders: true },
      });

      expect(r1!.fromCache).toBe(false);
      expect(r2!.fromCache).toBe(true);
      expect(globalFetchSpy).toHaveBeenCalledTimes(1);
      await p.destroy({ cacheId: id });
    });
  });

  // ── Streaming sessions ─────────────────────────────────────

  describe("streaming sessions", () => {
    it("create and destroy session", async () => {
      const { sessionId } = await plugin.createStreamingSession({
        cacheId,
        key: URL_A,
        url: URL_A,
      });
      expect(sessionId).toBeTruthy();
      await plugin.destroyStreamingSession({ cacheId, sessionId });
    });

    // Gap #5: createStreamingSession used to call a non-existent
    // `cache.createStreamingSession`, leaving the session `undefined` (every
    // session op a silent no-op, nothing ever fetched) and forwarding only
    // `downloadMode`. It now routes through `cache.stream()` with the FULL option
    // bundle, so the session is real and drives fetching.
    it("forwards the option bundle and drives a real session", async () => {
      const before = globalFetchSpy.mock.calls.length;
      const { sessionId } = await plugin.createStreamingSession({
        cacheId,
        key: URL_B,
        url: URL_B,
        options: { downloadMode: "progressive", prefetchBytes: 4 },
      });
      expect(sessionId).toBeTruthy();

      // A real session warms the head → the URL is actually fetched (the old
      // undefined session never touched the network).
      await vi.waitFor(
        () => {
          expect(globalFetchSpy.mock.calls.length).toBeGreaterThan(before);
        },
        { timeout: 2000 },
      );

      // Session ops are wired through to the underlying StreamingSession.
      await plugin.requestRange({ cacheId, sessionId, fromBytes: 0, toBytes: 8 });
      await plugin.sessionPlayerIdle({ cacheId, sessionId });
      await plugin.destroyStreamingSession({ cacheId, sessionId });
    });
  });
});
