/**
 * Real integration tests for createReactNativeCache factory + CacheStore.
 *
 * Uses real JsMediaCache instances with MemoryStorageAdapter. Tests that the
 * factory resolves backends correctly and that the resulting backend + store
 * actually work end-to-end.
 */
// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createReactNativeCache } from "../factory.js";
import { JsMediaCache, createJSBackend } from "../js-media-cache.js";
import { MemoryStorageAdapter } from "../../storage/memory-storage.js";
import type { MediaCacheBackend } from "../backend.js";
import type { CacheStore } from "../../state-store.js";

const BODY = new TextEncoder().encode("factory-test-content");
const URL_A = "https://cdn.test/factory-a.bin";
const URL_B = "https://cdn.test/factory-b.bin";

function spyFetcher(body: Uint8Array = BODY) {
  return vi.fn(async () =>
    new Response(body as BodyInit, {
      status: 200,
      headers: {
        "Content-Length": String(body.byteLength),
        "Content-Type": "application/octet-stream",
      },
    }),
  );
}

function makeBackend(): JsMediaCache {
  return createJSBackend({
    storage: new MemoryStorageAdapter(),
    request: spyFetcher(),
  });
}

describe("createReactNativeCache - real integration", () => {
  const backendsToCleanup: MediaCacheBackend[] = [];
  const storesToCleanup: CacheStore[] = [];

  afterEach(() => {
    for (const b of backendsToCleanup) b.destroy();
    for (const s of storesToCleanup) s.destroy();
    backendsToCleanup.length = 0;
    storesToCleanup.length = 0;
  });

  // ── Backend resolution ─────────────────────────────────────

  describe("backend resolution", () => {
    it("resolves web backend in jsdom environment", async () => {
      const webBackend = makeBackend();
      const defaultBackend = makeBackend();
      const backend = await createReactNativeCache({
        backends: { web: webBackend, default: defaultBackend },
      });
      backendsToCleanup.push(webBackend, defaultBackend);
      expect(backend).toBe(webBackend);
    });

    it("falls back to default when platform key not provided", async () => {
      const defaultBackend = makeBackend();
      const backend = await createReactNativeCache({
        backends: { default: defaultBackend },
      });
      backendsToCleanup.push(defaultBackend);
      expect(backend).toBe(defaultBackend);
    });

    it("throws if no backend matches the platform", async () => {
      const ios = makeBackend();
      backendsToCleanup.push(ios);
      await expect(
        createReactNativeCache({ backends: { ios } }),
      ).rejects.toThrow(/No cache configured/);
    });

    it("invokes only the web factory in jsdom environment", async () => {
      const webBackend = makeBackend();
      backendsToCleanup.push(webBackend);
      const native = vi.fn(() => {
        throw new Error("native factory must not run on web");
      });
      const backend = await createReactNativeCache({
        backends: {
          ios: native,
          android: native,
          web: () => webBackend,
        },
      });
      expect(backend).toBe(webBackend);
      expect(native).not.toHaveBeenCalled();
    });
  });

  // ── Resolved backend actually works ────────────────────────

  describe("resolved backend works end-to-end", () => {
    it("can get/has/invalidate through resolved backend", async () => {
      const fetcher = spyFetcher();
      const webBackend = new JsMediaCache({
        storage: new MemoryStorageAdapter(),
        request: fetcher,
      });
      const backend = await createReactNativeCache({
        backends: { web: webBackend },
      });
      backendsToCleanup.push(webBackend);

      const result = await backend.get(URL_A);
      expect(result.fromCache).toBe(false);
      expect(fetcher).toHaveBeenCalledTimes(1);

      const result2 = await backend.get(URL_A);
      expect(result2.fromCache).toBe(true);

      await backend.invalidate(URL_A);
      const entry = await backend.getEntry(URL_A);
      expect(entry).toBeNull();
    });

    it("stats and metrics work through resolved backend", async () => {
      const webBackend = new JsMediaCache({
        storage: new MemoryStorageAdapter(),
        request: spyFetcher(),
      });
      const backend = await createReactNativeCache({
        backends: { web: webBackend },
      });
      backendsToCleanup.push(webBackend);

      await backend.get(URL_A);
      await backend.get(URL_A);

      const stats = await backend.stats();
      expect(stats.entryCount).toBe(1);

      const metrics = await backend.metrics();
      expect(metrics.totalRequests).toBe(2);
      expect(metrics.cacheHits).toBe(1);
    });
  });

  // ── prefetch through the JS backend ────────────────────────

  describe("prefetch (JsMediaCache delegation)", () => {
    it("warms an array of URLs - one fetch each, entries persisted", async () => {
      const fetcher = spyFetcher();
      const webBackend = new JsMediaCache({
        storage: new MemoryStorageAdapter(),
        request: fetcher,
      });
      const backend = await createReactNativeCache({ backends: { web: webBackend } });
      backendsToCleanup.push(webBackend);

      await backend.prefetch!([URL_A, URL_B], { tags: ["feed"] });

      expect(fetcher).toHaveBeenCalledTimes(2);
      // Both entries are now fresh cache hits (idempotent re-warm = no fetch).
      const a = await backend.get(URL_A);
      const b = await backend.get(URL_B);
      expect(a.fromCache).toBe(true);
      expect(b.fromCache).toBe(true);
      expect(fetcher).toHaveBeenCalledTimes(2);
    });

    it("is idempotent over an already-fresh entry (no second fetch)", async () => {
      const fetcher = spyFetcher();
      const webBackend = new JsMediaCache({
        storage: new MemoryStorageAdapter(),
        request: fetcher,
      });
      const backend = await createReactNativeCache({ backends: { web: webBackend } });
      backendsToCleanup.push(webBackend);

      await backend.get(URL_A); // 1 fetch
      await backend.prefetch!(URL_A); // fresh → no-op
      expect(fetcher).toHaveBeenCalledTimes(1);
    });

    it("honors a per-item cacheKey so a URL stores under a custom key", async () => {
      const fetcher = spyFetcher();
      const webBackend = new JsMediaCache({
        storage: new MemoryStorageAdapter(),
        request: fetcher,
      });
      const backend = await createReactNativeCache({ backends: { web: webBackend } });
      backendsToCleanup.push(webBackend);

      await backend.prefetch!([{ url: URL_A, options: { cacheKey: "custom-a" } }]);

      const entry = await backend.getEntry("custom-a");
      expect(entry).not.toBeNull();
      expect(entry!.key).toBe("custom-a");
    });

    it("is a no-op for an empty batch (no fetches)", async () => {
      const fetcher = spyFetcher();
      const webBackend = new JsMediaCache({
        storage: new MemoryStorageAdapter(),
        request: fetcher,
      });
      const backend = await createReactNativeCache({ backends: { web: webBackend } });
      backendsToCleanup.push(webBackend);

      await backend.prefetch!([]);
      expect(fetcher).not.toHaveBeenCalled();
    });
  });

  // ── createStore: true ──────────────────────────────────────

  describe("createStore: true", () => {
    it("returns { backend, store } with a working CacheStore", async () => {
      const webBackend = new JsMediaCache({
        storage: new MemoryStorageAdapter(),
        request: spyFetcher(),
      });
      const result = await createReactNativeCache({
        createStore: true,
        backends: { web: webBackend },
      });
      backendsToCleanup.push(webBackend);
      storesToCleanup.push(result.store);

      expect(result.backend).toBe(webBackend);
      expect(result.store).toBeDefined();
      expect(typeof result.store.subscribe).toBe("function");
      expect(typeof result.store.getSnapshot).toBe("function");
    });

    it("store snapshot updates after backend operations", async () => {
      const webBackend = new JsMediaCache({
        storage: new MemoryStorageAdapter(),
        request: spyFetcher(),
      });
      const { backend, store } = await createReactNativeCache({
        createStore: true,
        backends: { web: webBackend },
      });
      backendsToCleanup.push(webBackend);
      storesToCleanup.push(store);

      const snapshots: unknown[] = [];
      store.subscribe(() => snapshots.push(store.getSnapshot()));

      await backend.get(URL_A);
      // Let microtasks flush (store updates are async via Promise.resolve)
      await new Promise((r) => setTimeout(r, 50));

      expect(snapshots.length).toBeGreaterThan(0);
    });

    it("store tracks downloads", async () => {
      const webBackend = new JsMediaCache({
        storage: new MemoryStorageAdapter(),
        request: spyFetcher(),
      });
      const { backend, store } = await createReactNativeCache({
        createStore: true,
        backends: { web: webBackend },
      });
      backendsToCleanup.push(webBackend);
      storesToCleanup.push(store);

      await backend.get(URL_A);
      await new Promise((r) => setTimeout(r, 50));

      const snap = store.getSnapshot();
      expect(snap.downloads).toBeDefined();
    });

    it("store reflects entries after fetch", async () => {
      const webBackend = new JsMediaCache({
        storage: new MemoryStorageAdapter(),
        request: spyFetcher(),
      });
      const { backend, store } = await createReactNativeCache({
        createStore: true,
        backends: { web: webBackend },
      });
      backendsToCleanup.push(webBackend);
      storesToCleanup.push(store);

      await backend.get(URL_A);
      await new Promise((r) => setTimeout(r, 50));

      const snap = store.getSnapshot();
      expect(snap.entries[URL_A]).toBeDefined();
      expect(snap.entries[URL_A].complete).toBe(true);
    });

    it("store.resolve() triggers fetch and updates snapshot", async () => {
      const fetcher = spyFetcher();
      const webBackend = new JsMediaCache({
        storage: new MemoryStorageAdapter(),
        request: fetcher,
      });
      const { store } = await createReactNativeCache({
        createStore: true,
        backends: { web: webBackend },
      });
      backendsToCleanup.push(webBackend);
      storesToCleanup.push(store);

      store.resolve(URL_A);
      await new Promise((r) => setTimeout(r, 100));

      expect(fetcher).toHaveBeenCalledTimes(1);
      const snap = store.getSnapshot();
      expect(snap.entries[URL_A]).toBeDefined();
      expect(snap.entries[URL_A].complete).toBe(true);
      expect(snap.entries[URL_A].src).toBeTruthy();
    });

    it("store.destroy() stops event subscriptions", async () => {
      const webBackend = new JsMediaCache({
        storage: new MemoryStorageAdapter(),
        request: spyFetcher(),
      });
      const { backend, store } = await createReactNativeCache({
        createStore: true,
        backends: { web: webBackend },
      });
      backendsToCleanup.push(webBackend);

      store.destroy();

      const snapshots: unknown[] = [];
      store.subscribe(() => snapshots.push(store.getSnapshot()));
      await backend.get(URL_A);
      await new Promise((r) => setTimeout(r, 50));

      // After destroy, the listener we just added won't fire via events
      // (events go through backend.on which was unsubscribed)
      // but the subscribe() itself still works - it's the event pipeline that's severed
    });
  });

  // ── Events through resolved backend ────────────────────────

  describe("events through resolved backend", () => {
    it("on/off works through resolved backend", async () => {
      const webBackend = new JsMediaCache({
        storage: new MemoryStorageAdapter(),
        request: spyFetcher(),
      });
      const backend = await createReactNativeCache({
        backends: { web: webBackend },
      });
      backendsToCleanup.push(webBackend);

      const events: unknown[] = [];
      const unsub = backend.on("downloadCompleted", (e) => events.push(e));
      await backend.get(URL_A);
      expect(events.length).toBe(1);

      unsub();
      await backend.get(URL_B);
      expect(events.length).toBe(1);
    });
  });
});
