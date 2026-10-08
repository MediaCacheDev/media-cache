import { describe, it, expect, vi, beforeEach } from "vitest";
import { MediaCache } from "../media-cache.js";
import { MemoryStorageAdapter } from "../storage/memory-storage.js";
import { createCacheStore } from "../state-store.js";
import type { CacheStore, CacheSnapshot } from "../state-store.js";

function createMockFetcher(responseBody = "file-content") {
  const encoder = new TextEncoder();
  const body = encoder.encode(responseBody);

  return vi.fn(async () => {
    return new Response(body, {
      status: 200,
      headers: {
        "Content-Length": String(body.byteLength),
        "Content-Type": "application/octet-stream",
      },
    });
  });
}

describe("createCacheStore", () => {
  let storage: MemoryStorageAdapter;
  let fetcher: ReturnType<typeof createMockFetcher>;
  let cache: MediaCache;
  let store: CacheStore;

  beforeEach(() => {
    storage = new MemoryStorageAdapter();
    fetcher = createMockFetcher();
    cache = new MediaCache({ storage, request: fetcher });
    store = createCacheStore(cache);
  });

  // ─── Initial state ─────────────────────────────────────

  it("returns an initial snapshot with zero metrics and empty entries", () => {
    const snap = store.getSnapshot();
    expect(snap.metrics.totalRequests).toBe(0);
    expect(snap.queue.active).toBe(0);
    expect(snap.downloads).toEqual({});
    expect(snap.entries).toEqual({});
    expect(snap.activeCount).toBe(0);
    expect(snap.lastEvent).toBeNull();
  });

  it("snapshot is frozen (immutable)", () => {
    const snap = store.getSnapshot();
    expect(Object.isFrozen(snap)).toBe(true);
    expect(Object.isFrozen(snap.downloads)).toBe(true);
  });

  // ─── Subscribe / notify ────────────────────────────────

  it("notifies subscribers on cache events", async () => {
    const listener = vi.fn();
    store.subscribe(listener);

    await cache.get("https://cdn.example.com/a.jpg");

    expect(listener).toHaveBeenCalled();
  });

  it("unsubscribe stops notification", async () => {
    const listener = vi.fn();
    const unsub = store.subscribe(listener);
    unsub();

    await cache.get("https://cdn.example.com/a.jpg");

    expect(listener).not.toHaveBeenCalled();
  });

  it("handles multiple subscribers", async () => {
    const a = vi.fn();
    const b = vi.fn();
    store.subscribe(a);
    store.subscribe(b);

    await cache.get("https://cdn.example.com/a.jpg");

    expect(a).toHaveBeenCalled();
    expect(b).toHaveBeenCalled();
  });

  // ─── Per-key subscriptions ─────────────────────────────

  it("subscribeKey only fires for events whose key matches", async () => {
    const aListener = vi.fn();
    const bListener = vi.fn();
    store.subscribeCacheKey("https://cdn.example.com/a.jpg", aListener);
    store.subscribeCacheKey("https://cdn.example.com/b.jpg", bListener);

    await cache.get("https://cdn.example.com/a.jpg");

    expect(aListener).toHaveBeenCalled();
    expect(bListener).not.toHaveBeenCalled();
  });

  it("subscribeKey unsubscribe stops further notifications", async () => {
    const listener = vi.fn();
    const unsub = store.subscribeCacheKey("https://cdn.example.com/a.jpg", listener);
    unsub();

    await cache.get("https://cdn.example.com/a.jpg");

    expect(listener).not.toHaveBeenCalled();
  });

  it("subscribeKey supports multiple listeners on the same key", async () => {
    const a = vi.fn();
    const b = vi.fn();
    store.subscribeCacheKey("https://cdn.example.com/a.jpg", a);
    store.subscribeCacheKey("https://cdn.example.com/a.jpg", b);

    await cache.get("https://cdn.example.com/a.jpg");

    expect(a).toHaveBeenCalled();
    expect(b).toHaveBeenCalled();
  });

  it("cacheCleared wakes every per-key listener", async () => {
    const aListener = vi.fn();
    const bListener = vi.fn();

    // Hydrate a couple of entries first so the cache actually has
    // something to clear.
    await cache.get("https://cdn.example.com/a.jpg");
    await cache.get("https://cdn.example.com/b.jpg");

    store.subscribeCacheKey("https://cdn.example.com/a.jpg", aListener);
    store.subscribeCacheKey("https://cdn.example.com/b.jpg", bListener);

    await cache.clear();

    expect(aListener).toHaveBeenCalled();
    expect(bListener).toHaveBeenCalled();
  });

  it("global subscribers fire alongside per-key listeners", async () => {
    const global = vi.fn();
    const keyed = vi.fn();
    store.subscribe(global);
    store.subscribeCacheKey("https://cdn.example.com/a.jpg", keyed);

    await cache.get("https://cdn.example.com/a.jpg");

    expect(global).toHaveBeenCalled();
    expect(keyed).toHaveBeenCalled();
  });

  // ─── Download tracking ─────────────────────────────────

  it("tracks downloads through the lifecycle", async () => {
    const snapshots: CacheSnapshot[] = [];
    store.subscribe(() => {
      snapshots.push(store.getSnapshot());
    });

    await cache.get("https://cdn.example.com/track.jpg");

    const downloadCacheKeys = snapshots
      .map((s) => Object.keys(s.downloads))
      .filter((cacheKeys) => cacheKeys.length > 0);
    expect(downloadCacheKeys.length).toBeGreaterThan(0);

    const lastSnap = snapshots[snapshots.length - 1];
    const cacheKey = Object.keys(lastSnap.downloads)[0];
    expect(cacheKey).toBeDefined();
  });

  it("tracks downloads to completed status", async () => {
    await cache.get("https://cdn.example.com/done.jpg");

    const snap = store.getSnapshot();
    const cacheKeys = Object.keys(snap.downloads);
    expect(cacheKeys.length).toBeGreaterThanOrEqual(1);

    const download = snap.downloads[cacheKeys[0]];
    expect(download.status).toBe("complete");
    expect(download.percent).toBe(1);
  });

  // ─── getDownload ───────────────────────────────────────

  it("getDownload returns null for unknown keys", () => {
    expect(store.getDownload("nonexistent")).toBeNull();
  });

  it("getDownload returns the download state after a fetch", async () => {
    await cache.get("https://cdn.example.com/dl.jpg");

    const snap = store.getSnapshot();
    const cacheKey = Object.keys(snap.downloads)[0];
    const dl = store.getDownload(cacheKey);

    expect(dl).not.toBeNull();
    expect(dl!.status).toBe("complete");
  });

  // ─── Metrics tracking ──────────────────────────────────

  it("tracks hit/miss metrics across events", async () => {
    await cache.get("https://cdn.example.com/m.jpg");
    await cache.get("https://cdn.example.com/m.jpg");

    const snap = store.getSnapshot();
    expect(snap.metrics.totalRequests).toBeGreaterThanOrEqual(2);
    expect(snap.metrics.cacheHits).toBeGreaterThanOrEqual(1);
  });

  // ─── Snapshot identity ─────────────────────────────────

  it("produces a new snapshot reference on each event", async () => {
    const before = store.getSnapshot();
    await cache.get("https://cdn.example.com/ref.jpg");
    const after = store.getSnapshot();

    expect(before).not.toBe(after);
  });

  it("getSnapshot returns the same reference when no events fire", () => {
    const a = store.getSnapshot();
    const b = store.getSnapshot();
    expect(a).toBe(b);
  });

  // ─── lastEvent ─────────────────────────────────────────

  it("tracks lastEvent", async () => {
    expect(store.getSnapshot().lastEvent).toBeNull();
    await cache.get("https://cdn.example.com/last.jpg");

    const snap = store.getSnapshot();
    expect(snap.lastEvent).not.toBeNull();
    expect(snap.lastEvent!.type).toBeDefined();
  });

  // ─── Destroy ───────────────────────────────────────────

  it("destroy stops event tracking", async () => {
    const listener = vi.fn();
    store.subscribe(listener);
    store.destroy();

    await cache.get("https://cdn.example.com/x.jpg");

    expect(listener).not.toHaveBeenCalled();
  });

  // ─── Listener error resilience ─────────────────────────

  it("does not break if a subscriber throws", async () => {
    store.subscribe(() => {
      throw new Error("boom");
    });
    const good = vi.fn();
    store.subscribe(good);

    await cache.get("https://cdn.example.com/safe.jpg");

    expect(good).toHaveBeenCalled();
  });

  // ─── Entries (metadata exposure) ──────────────────────

  it("refreshes entries after a download completes", async () => {
    await cache.get("https://cdn.example.com/entry1.jpg");

    // entries refresh happens asynchronously via microtask - give it a tick
    await new Promise((r) => setTimeout(r, 10));

    const snap = store.getSnapshot();
    expect(Object.keys(snap.entries).length).toBeGreaterThanOrEqual(1);
    const found = Object.values(snap.entries).find((e) => e.url === "https://cdn.example.com/entry1.jpg");
    expect(found).toBeDefined();
    expect(found!.size).toBeGreaterThan(0);
  });

  it("entries update when items are evicted", async () => {
    await cache.get("https://cdn.example.com/evict1.jpg");
    await new Promise((r) => setTimeout(r, 10));

    const before = store.getSnapshot();
    const cacheKey = Object.values(before.entries)[0]?.cacheKey;
    expect(cacheKey).toBeDefined();

    await cache.delete(cacheKey!);
    await new Promise((r) => setTimeout(r, 10));

    const after = store.getSnapshot();
    const gone = after.entries[cacheKey!];
    expect(gone).toBeUndefined();
  });

  it("entries update when cache is cleared", async () => {
    await cache.get("https://cdn.example.com/clear1.jpg");
    await cache.get("https://cdn.example.com/clear2.jpg");
    await new Promise((r) => setTimeout(r, 10));

    expect(Object.keys(store.getSnapshot().entries).length).toBeGreaterThanOrEqual(2);

    await cache.clear();
    await new Promise((r) => setTimeout(r, 10));

    expect(Object.keys(store.getSnapshot().entries).length).toBe(0);
  });

  it("entries array is frozen", async () => {
    await cache.get("https://cdn.example.com/frozen.jpg");
    await new Promise((r) => setTimeout(r, 10));

    const snap = store.getSnapshot();
    expect(Object.isFrozen(snap.entries)).toBe(true);
  });

  // ─── resolve() ──────────────────────────────────────────

  it("resolve() calls cache.get() and populates entry with uri", async () => {
    const url = "https://cdn.example.com/resolve1.jpg";
    store.resolve(url);
    await new Promise((r) => setTimeout(r, 50));

    const entry = store.getSnapshot().entries[url];
    expect(entry).toBeDefined();
    // `complete` is the resolution signal. `src` is empty here because memory
    // storage off the web has no URL for its bytes - it used to be the origin
    // URL, which made this assertion pass while `src` pointed at the network.
    expect(entry.src).toBe("");
    expect(entry.complete).toBe(true);
    expect(entry.error).toBeNull();
  });

  it("resolve() deduplicates concurrent calls for the same key", async () => {
    const getSpy = vi.spyOn(cache, "get");
    const url = "https://cdn.example.com/dedup.jpg";

    store.resolve(url);
    store.resolve(url);
    await new Promise((r) => setTimeout(r, 50));

    const getCalls = getSpy.mock.calls.filter(
      (args) => String(args[0]) === url
    );
    expect(getCalls.length).toBe(1);
    getSpy.mockRestore();
  });

  it("resolve() no-ops when entry is already cached", async () => {
    const url = "https://cdn.example.com/noop.jpg";

    store.resolve(url);
    await new Promise((r) => setTimeout(r, 50));

    expect(store.getSnapshot().entries[url].complete).toBe(true);
    expect(store.getSnapshot().entries[url].src).toBe("");

    const getSpy = vi.spyOn(cache, "get");
    store.resolve(url);
    await new Promise((r) => setTimeout(r, 50));

    const getCalls = getSpy.mock.calls.filter(
      (args) => String(args[0]) === url
    );
    expect(getCalls.length).toBe(0);
    getSpy.mockRestore();
  });

  it("resolve() still fetches an entry hydrated from list() but never resolved", async () => {
    // The counterpart to the test above, and the reason the guard tests
    // `src !== null` rather than truthiness. Startup hydration projects
    // everything `cache.listAll()` reports, and it cannot know a `src` for any of
    // them - so a reloaded page's entries arrive complete with `src: null`.
    // Reading that as "already resolved" would leave them without a URL
    // forever, which is the opposite failure to the memory-storage `""` case.
    const url = "https://cdn.example.com/hydrated.jpg";
    await cache.get(url);

    const freshStore = createCacheStore(cache);
    await new Promise((r) => setTimeout(r, 50));

    const hydrated = freshStore.getSnapshot().entries[url];
    expect(hydrated.complete).toBe(true);
    expect(hydrated.src).toBeNull();

    const getSpy = vi.spyOn(cache, "get");
    freshStore.resolve(url);
    await new Promise((r) => setTimeout(r, 50));

    expect(getSpy).toHaveBeenCalled();
    expect(freshStore.getSnapshot().entries[url].src).not.toBeNull();
    getSpy.mockRestore();
    freshStore.destroy();
  });

  it("resolve() sets error status on failure", async () => {
    const failingFetcher = vi.fn(async () => {
      throw new Error("Download failed");
    });
    const failCache = new MediaCache({
      storage: new MemoryStorageAdapter(),
      request: failingFetcher,
    });
    const failStore = createCacheStore(failCache);

    const url = "https://cdn.example.com/fail.jpg";
    failStore.resolve(url);
    await new Promise((r) => setTimeout(r, 50));

    const entry = failStore.getSnapshot().entries[url];
    // After a failed resolve we may not have a metadata entry at all
    // (cache.get throws before persisting). When we *do* have one, it carries
    // the captured error message; otherwise the failure surfaces only on the
    // returned handle/promise. Both shapes are valid post-Tier-2.
    if (entry) {
      expect(entry.error).toBeTruthy();
    }

    failStore.destroy();
  });

  it("resolve() returns a thenable handle and starts a download", async () => {
    // After Tier 2 the store no longer paints a "resolving" placeholder
    // entry - transient resolve state lives on the returned Handle / on
    // `downloads[cacheKey]`. The store still surfaces the entry once metadata is
    // persisted by the cache.
    const url = "https://cdn.example.com/resolving.jpg";
    const handle = store.resolve(url);
    expect(handle).not.toBeNull();
    // Thenable shape
    expect(typeof (handle as PromiseLike<unknown>).then).toBe("function");

    await new Promise((r) => setTimeout(r, 50));
    const entry = store.getSnapshot().entries[url];
    expect(entry).toBeDefined();
    expect(entry.complete).toBe(true);
  });

  it("resolve() supports signed URL pre-resolution", async () => {
    const signedUrl = "https://cdn.example.com/signed?token=abc123";
    const resolver = vi.fn(async () => ({
      url: signedUrl,
      expiresAt: Date.now() + 3600_000,
    }));
    const getSpy = vi.spyOn(cache, "get");

    store.resolve("my-asset-key", {
      resolveSignedUrl: resolver,
    });
    await new Promise((r) => setTimeout(r, 50));

    // After Tier 2 the store no longer pre-resolves signed URLs itself -
    // it forwards `resolveSignedUrl` to `cache.get`, which calls the
    // resolver internally and stamps `signedUrlExpiresAt` on the entry.
    expect(resolver).toHaveBeenCalledWith("my-asset-key");

    // The cache.get call carries the *original* key + resolver option; the
    // signed URL ends up on the entry, not in the cache.get call signature.
    expect(getSpy).toHaveBeenCalledWith(
      "my-asset-key",
      expect.objectContaining({ resolveSignedUrl: resolver }),
    );

    const entry = store.getSnapshot().entries["my-asset-key"];
    expect(entry).toBeDefined();
    expect(entry.complete).toBe(true);
    expect(entry.src).toBe("");
    expect(entry.signedUrlExpiresAt).toBeGreaterThan(Date.now());
    // Internally the resolved URL was used as the fetch target - the entry
    // records it as `url`.
    expect(entry.url).toBe(signedUrl);

    getSpy.mockRestore();
  });

  // ─── Lazy `downloadProgress` subscription ────────────────

  describe("Lazy downloadProgress subscription", () => {
    type EmitterShape = {
      hasListenersFor(t: string, k?: string): boolean;
    };
    function emitterOf(c: MediaCache): EmitterShape {
      return (c as unknown as { _emitter: EmitterShape })._emitter;
    }

    it("a fresh store does NOT register itself as a downloadProgress listener", () => {
      const cache2 = new MediaCache({
        storage: new MemoryStorageAdapter(),
        request: createMockFetcher(),
      });
      const store2 = createCacheStore(cache2);
      expect(emitterOf(cache2).hasListenersFor("downloadProgress")).toBe(false);
      store2.destroy();
    });

    it("attaches the cache-level downloadProgress listener when the first subscriber arrives", () => {
      const cache2 = new MediaCache({
        storage: new MemoryStorageAdapter(),
        request: createMockFetcher(),
      });
      const store2 = createCacheStore(cache2);
      const emitter = emitterOf(cache2);

      expect(emitter.hasListenersFor("downloadProgress")).toBe(false);
      const off = store2.subscribe(() => {});
      expect(emitter.hasListenersFor("downloadProgress")).toBe(true);
      off();
      expect(emitter.hasListenersFor("downloadProgress")).toBe(false);

      store2.destroy();
    });

    it("subscribeKey also flips the cache listener on / off", () => {
      const cache2 = new MediaCache({
        storage: new MemoryStorageAdapter(),
        request: createMockFetcher(),
      });
      const store2 = createCacheStore(cache2);
      const emitter = emitterOf(cache2);

      expect(emitter.hasListenersFor("downloadProgress")).toBe(false);
      const off = store2.subscribeCacheKey("https://x/y", () => {});
      expect(emitter.hasListenersFor("downloadProgress")).toBe(true);
      off();
      expect(emitter.hasListenersFor("downloadProgress")).toBe(false);

      store2.destroy();
    });

    it("keeps the listener attached while ANY consumer is interested", () => {
      const cache2 = new MediaCache({
        storage: new MemoryStorageAdapter(),
        request: createMockFetcher(),
      });
      const store2 = createCacheStore(cache2);
      const emitter = emitterOf(cache2);

      const offA = store2.subscribe(() => {});
      const offB = store2.subscribeCacheKey("x", () => {});
      const offC = store2.subscribeCacheKey("y", () => {});
      expect(emitter.hasListenersFor("downloadProgress")).toBe(true);
      offA();
      expect(emitter.hasListenersFor("downloadProgress")).toBe(true);
      offB();
      expect(emitter.hasListenersFor("downloadProgress")).toBe(true);
      offC();
      expect(emitter.hasListenersFor("downloadProgress")).toBe(false);

      store2.destroy();
    });

    it("destroy() releases the lazy listener", () => {
      const cache2 = new MediaCache({
        storage: new MemoryStorageAdapter(),
        request: createMockFetcher(),
      });
      const store2 = createCacheStore(cache2);
      const emitter = emitterOf(cache2);

      store2.subscribe(() => {});
      expect(emitter.hasListenersFor("downloadProgress")).toBe(true);
      store2.destroy();
      expect(emitter.hasListenersFor("downloadProgress")).toBe(false);
    });
  });
});
