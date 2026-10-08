import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createBackendCacheStore } from "../backend-store.js";
import type {
  MediaCache,
  BackendCacheEvent,
  BackendCacheMetrics,
  BackendCacheStats,
  BackendCachedMedia,
  BackendEventType,
  BackendCacheEntry,
} from "../backend.js";
import type { CacheStore, CacheSnapshot } from "../../state-store.js";
import { fakeHandle } from "./handle-test-utils.js";
import { cachedMedia, unmockedMediaCache } from "./mock-media-cache.js";

// ─── Mock backend ─────────────────────────────────────────

type EventCb = (e: BackendCacheEvent) => void;

function createMockBackend(overrides?: Partial<{
  entries: BackendCacheEntry[];
  metrics: Partial<BackendCacheMetrics>;
  stats: Partial<BackendCacheStats>;
}>) {
  const listeners = new Map<BackendEventType, Set<EventCb>>();

  const defaultMetrics: BackendCacheMetrics = {
    totalRequests: 0,
    cacheHits: 0,
    cacheMisses: 0,
    hitRate: 0,
    totalBytesDownloaded: 0,
    totalBytesServedFromCache: 0,
    bandwidthSaved: 0,
    bandwidthSavedPercent: 0,
    avgCacheLatencyMs: 0,
    avgNetworkLatencyMs: 0,
    totalErrors: 0,
    totalRetries: 0,
    failedDownloads: 0,
    activeDownloads: 0,
    queuedDownloads: 0,
    completedDownloads: 0,
    suppressedRequests: 0,
    activeFailures: 0,
  };

  const defaultStats: BackendCacheStats = {
    totalSizeBytes: 0,
    maxSizeBytes: 500 * 1024 * 1024,
    entryCount: 0,
    usagePercent: 0,
    activeDownloads: 0,
    queuedDownloads: 0,
  };

  let mockEntries: BackendCacheEntry[] = overrides?.entries ?? [];
  let mockMetrics: BackendCacheMetrics = { ...defaultMetrics, ...overrides?.metrics };
  let mockStats: BackendCacheStats = { ...defaultStats, ...overrides?.stats };

  const backend: MediaCache & {
    _emit(event: BackendCacheEvent): void;
    _setEntries(entries: BackendCacheEntry[]): void;
    _setMetrics(metrics: Partial<BackendCacheMetrics>): void;
    _setStats(stats: Partial<BackendCacheStats>): void;
  } = {
    ...unmockedMediaCache(),
    get: vi.fn((url: string) =>
      fakeHandle(
        Promise.resolve({
          src: `/cache/${url.split("/").pop()}`,
          fromCache: false,
          cacheKey: url.split("/").pop() ?? url,
          sizeBytes: 100,
        } as BackendCachedMedia),
        { cacheKey: url.split("/").pop() ?? url, url },
      ),
    ),
    put: vi.fn(async (_url, _data, options) => options?.cacheKey ?? "key"),
    has: vi.fn(async () => false),
    invalidate: vi.fn(async () => {}),
    clear: vi.fn(async () => {}),
    stats: vi.fn(async () => ({ ...mockStats })),
    metrics: vi.fn(async () => ({ ...mockMetrics })),
    listAll: vi.fn(async () => [...mockEntries]),
    getEntry: vi.fn(async (cacheKey: string) => {
      return mockEntries.find(e => e.cacheKey === cacheKey) ?? null;
    }),
    getFailure: vi.fn(async () => null),
    clearFailure: vi.fn(async () => false),
    clearFailures: vi.fn(async () => 0),
    on: vi.fn((event: BackendEventType, cb: (e: BackendCacheEvent) => void) => {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event)!.add(cb);
      return () => { listeners.get(event)?.delete(cb); };
    }),
    once: vi.fn(async (): Promise<BackendCacheEvent> => new Promise(() => {})) as MediaCache["once"],
    destroy: vi.fn(),

    _emit(event: BackendCacheEvent) {
      const cbs = listeners.get(event.type);
      if (cbs) for (const cb of cbs) cb(event);
    },
    _setEntries(entries: BackendCacheEntry[]) {
      mockEntries = entries;
    },
    _setMetrics(partial: Partial<BackendCacheMetrics>) {
      mockMetrics = { ...mockMetrics, ...partial };
    },
    _setStats(partial: Partial<BackendCacheStats>) {
      mockStats = { ...mockStats, ...partial };
    },
  };

  return backend;
}

function makeEntry(cacheKey: string, size = 1024): BackendCacheEntry {
  const now = Date.now();
  return {
    cacheKey,
    url: `https://cdn.example.com/${cacheKey}`,
    totalSize: size,
    cachedBytes: size,
    complete: true,
    createdAt: now - 60_000,
    lastAccessedAt: now,
    expiresAt: now + 86_400_000,
    pinned: false,
    tags: [],
    requestDefaults: { refetchable: true },
  };
}

function flush(): Promise<void> {
  return new Promise((r) => setTimeout(r, 10));
}

function entryCount(snap: CacheSnapshot): number {
  return Object.keys(snap.entries).length;
}

// ─── Tests ────────────────────────────────────────────────

describe("createBackendCacheStore", () => {
  let backend: ReturnType<typeof createMockBackend>;
  let store: CacheStore;

  beforeEach(async () => {
    backend = createMockBackend();
    store = createBackendCacheStore(backend);
    await flush();
  });

  afterEach(() => {
    store.destroy();
  });

  // ─── Initial state ─────────────────────────────────────

  it("returns an initial snapshot with zero metrics and empty entries", () => {
    const snap = store.getSnapshot();
    expect(snap.metrics.totalRequests).toBe(0);
    expect(snap.metrics.cacheHits).toBe(0);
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
    expect(Object.isFrozen(snap.entries)).toBe(true);
  });

  // ─── Subscription ─────────────────────────────────────

  it("subscribes to always-on backend event types eagerly", () => {
    // `downloadProgress` is intentionally absent here - it's lazily
    // attached only while at least one consumer (`subscribe()` /
    // `subscribeCacheKey()`) is interested. See the "Lazy
    // downloadProgress subscription" suite below for that contract.
    const expectedEvents: BackendEventType[] = [
      "mediaRequested",
      "downloadStarted", "downloadCompleted",
      "downloadFailed", "downloadCancelled",
      "cacheHit", "cacheMiss", "cacheStored",
      "cacheEvicted", "cacheCleared", "entryRevalidated", "error",
    ];
    for (const evt of expectedEvents) {
      expect(backend.on).toHaveBeenCalledWith(evt, expect.any(Function));
    }
    // And explicitly assert lazy event is NOT subscribed yet.
    expect(backend.on).not.toHaveBeenCalledWith(
      "downloadProgress",
      expect.any(Function),
    );
  });

  it("notifies subscribers when backend emits events", async () => {
    const listener = vi.fn();
    store.subscribe(listener);

    backend._emit({ type: "cacheHit", cacheKey: "a" });

    expect(listener).toHaveBeenCalled();
  });

  it("unsubscribe stops notification", () => {
    const listener = vi.fn();
    const unsub = store.subscribe(listener);
    unsub();

    backend._emit({ type: "cacheHit", cacheKey: "a" });
    expect(listener).not.toHaveBeenCalled();
  });

  it("handles multiple subscribers", () => {
    const a = vi.fn();
    const b = vi.fn();
    store.subscribe(a);
    store.subscribe(b);

    backend._emit({ type: "cacheHit", cacheKey: "x" });

    expect(a).toHaveBeenCalled();
    expect(b).toHaveBeenCalled();
  });

  // ─── Per-key subscriptions ─────────────────────────────

  it("subscribeKey only fires for events whose key matches", () => {
    const aListener = vi.fn();
    const bListener = vi.fn();
    store.subscribeCacheKey("a", aListener);
    store.subscribeCacheKey("b", bListener);

    backend._emit({ type: "cacheHit", cacheKey: "a" });

    expect(aListener).toHaveBeenCalled();
    expect(bListener).not.toHaveBeenCalled();
  });

  it("subscribeKey unsubscribe stops further notifications", () => {
    const listener = vi.fn();
    const unsub = store.subscribeCacheKey("a", listener);
    unsub();

    backend._emit({ type: "cacheHit", cacheKey: "a" });
    expect(listener).not.toHaveBeenCalled();
  });

  it("subscribeKey supports multiple listeners on the same key", () => {
    const a = vi.fn();
    const b = vi.fn();
    store.subscribeCacheKey("k", a);
    store.subscribeCacheKey("k", b);

    backend._emit({ type: "cacheHit", cacheKey: "k" });

    expect(a).toHaveBeenCalled();
    expect(b).toHaveBeenCalled();
  });

  it("cacheCleared wakes every per-key listener", () => {
    const aListener = vi.fn();
    const bListener = vi.fn();
    store.subscribeCacheKey("a", aListener);
    store.subscribeCacheKey("b", bListener);

    backend._emit({ type: "cacheCleared", cacheKey: "" });

    expect(aListener).toHaveBeenCalled();
    expect(bListener).toHaveBeenCalled();
  });

  it("global subscribers fire alongside per-key listeners", () => {
    const global = vi.fn();
    const keyed = vi.fn();
    store.subscribe(global);
    store.subscribeCacheKey("a", keyed);

    backend._emit({ type: "cacheHit", cacheKey: "a" });

    expect(global).toHaveBeenCalled();
    expect(keyed).toHaveBeenCalled();
  });

  // ─── Download tracking ────────────────────────────────

  it("tracks downloadStarted → downloading state", () => {
    backend._emit({ type: "downloadStarted", cacheKey: "file.mp4" });

    const dl = store.getDownload("file.mp4");
    expect(dl).not.toBeNull();
    expect(dl!.status).toBe("downloading");
    expect(dl!.bytesReceived).toBe(0);
  });

  it("tracks downloadProgress → updates bytes and percent", () => {
    // Lazy progress: subscribe first so the store actually attaches its
    // `downloadProgress` listener on the backend.
    store.subscribe(() => {});
    backend._emit({ type: "downloadStarted", cacheKey: "file.mp4" });
    backend._emit({ type: "downloadProgress", cacheKey: "file.mp4", sizeBytes: 500, percent: 0.5 });

    const dl = store.getDownload("file.mp4");
    expect(dl!.bytesReceived).toBe(500);
    expect(dl!.percent).toBe(0.5);
  });

  it("tracks downloadCompleted → complete state with percent = 1", () => {
    backend._emit({ type: "downloadStarted", cacheKey: "file.mp4" });
    backend._emit({ type: "downloadCompleted", cacheKey: "file.mp4" });

    const dl = store.getDownload("file.mp4");
    expect(dl!.status).toBe("complete");
    expect(dl!.percent).toBe(1);
  });

  it("tracks downloadFailed → failed state", () => {
    backend._emit({ type: "downloadStarted", cacheKey: "file.mp4" });
    backend._emit({ type: "downloadFailed", cacheKey: "file.mp4", error: "network error" });

    const dl = store.getDownload("file.mp4");
    expect(dl!.status).toBe("failed");
  });

  it("ignores events with no key for download tracking", () => {
    backend._emit({ type: "cacheCleared", cacheKey: "" });
    expect(store.getDownload("")).toBeNull();
  });

  // ─── getDownload / getLastEventType ───────────────────

  it("getDownload returns null for unknown keys", () => {
    expect(store.getDownload("nonexistent")).toBeNull();
  });

  it("getLastEventType returns the most recent event type", () => {
    expect(store.getLastEventType()).toBeNull();

    backend._emit({ type: "cacheHit", cacheKey: "a" });
    expect(store.getLastEventType()).toBe("cacheHit");

    backend._emit({ type: "cacheMiss", cacheKey: "b" });
    expect(store.getLastEventType()).toBe("cacheMiss");
  });

  // ─── Event type mapping ───────────────────────────────

  it("maps backend event types to CacheStore event types", () => {
    backend._emit({ type: "downloadCompleted", cacheKey: "k" });
    const snap = store.getSnapshot();
    expect(snap.lastEvent).not.toBeNull();
    expect(snap.lastEvent!.type).toBe("downloadCompleted");
    expect(snap.lastEvent!.cacheKey).toBe("k");
  });

  // ─── Metrics refresh from backend ─────────────────────

  it("pulls metrics from backend.metrics() after events", async () => {
    backend._setMetrics({
      totalRequests: 42,
      cacheHits: 30,
      cacheMisses: 12,
      hitRate: 0.714,
      totalBytesDownloaded: 5000,
      completedDownloads: 10,
    });

    backend._emit({ type: "cacheHit", cacheKey: "m" });
    await flush();

    const snap = store.getSnapshot();
    expect(snap.metrics.totalRequests).toBe(42);
    expect(snap.metrics.cacheHits).toBe(30);
    expect(snap.metrics.cacheMisses).toBe(12);
    expect(snap.metrics.completedDownloads).toBe(10);
  });

  it("pulls stats from backend.stats() for queue state", async () => {
    backend._setStats({ activeDownloads: 3, queuedDownloads: 7 });

    backend._emit({ type: "downloadStarted", cacheKey: "q" });
    await flush();

    const snap = store.getSnapshot();
    expect(snap.queue.active).toBe(3);
    expect(snap.queue.queued).toBe(7);
    expect(snap.activeCount).toBe(3);
  });

  // ─── Incremental entry updates via getEntry() ─────────

  it("uses getEntry() for downloadCompleted instead of listAll()", async () => {
    backend._setEntries([makeEntry("vid.mp4", 2048)]);
    vi.mocked(backend.listAll).mockClear();

    backend._emit({ type: "downloadCompleted", cacheKey: "vid.mp4" });
    await flush();

    const snap = store.getSnapshot();
    expect(snap.entries["vid.mp4"]).toBeDefined();
    expect(snap.entries["vid.mp4"].size).toBe(2048);
    expect(backend.getEntry).toHaveBeenCalledWith("vid.mp4");
  });

  it("refreshes the entry on cacheStored (robust to downloadCompleted arriving before the index is finalized)", async () => {
    // Reproduces the iOS ordering where downloadCompleted lands before the
    // C++ index is finalized: the refresh keyed off downloadCompleted sees
    // a partial entry (0 bytes, incomplete), and only cacheStored - emitted
    // right after index.put - carries the final state. The store must
    // refresh on cacheStored too, or the entry stays stuck at 0/incomplete.
    backend._setEntries([
      { ...makeEntry("late.mp4", 4096), cachedBytes: 0, complete: false },
    ]);

    backend._emit({ type: "downloadCompleted", cacheKey: "late.mp4" });
    await flush();
    // Partial view captured from the early downloadCompleted refresh.
    expect(store.getSnapshot().entries["late.mp4"]?.complete).toBe(false);

    // Index is now finalized; cacheStored fires.
    backend._setEntries([makeEntry("late.mp4", 4096)]);
    backend._emit({ type: "cacheStored", cacheKey: "late.mp4", sizeBytes: 4096 });
    await flush();

    const entry = store.getSnapshot().entries["late.mp4"];
    expect(entry?.size).toBe(4096);
    expect(entry?.complete).toBe(true);
  });

  it("removes entry locally on cacheEvicted", async () => {
    backend._setEntries([makeEntry("a"), makeEntry("b")]);
    store = createBackendCacheStore(backend);
    await flush();
    expect(entryCount(store.getSnapshot())).toBe(2);

    backend._emit({ type: "cacheEvicted", cacheKey: "a" });
    await flush();
    expect(store.getSnapshot().entries["a"]).toBeUndefined();
    expect(store.getSnapshot().entries["b"]).toBeDefined();
  });

  it("drops an entry on cacheInvalidated (refresh sees it gone from the index)", async () => {
    backend._setEntries([makeEntry("inv.jpg")]);
    store = createBackendCacheStore(backend);
    await flush();
    expect(store.getSnapshot().entries["inv.jpg"]).toBeDefined();

    // Native invalidation: the entry is gone from the index and the event
    // fires. Parity with state-store - the store must re-read and drop it.
    backend._setEntries([]);
    backend._emit({ type: "cacheInvalidated", cacheKey: "inv.jpg" });
    await flush();
    expect(store.getSnapshot().entries["inv.jpg"]).toBeUndefined();
  });

  it("refreshes an entry's metadata on cacheExpired", async () => {
    backend._setEntries([makeEntry("exp.jpg", 1024)]);
    store = createBackendCacheStore(backend);
    await flush();
    expect(store.getSnapshot().entries["exp.jpg"]?.size).toBe(1024);
    (backend.getEntry as ReturnType<typeof vi.fn>).mockClear();

    // Native marks it expired; the on-disk entry is still present but its
    // metadata changed under us. The store must re-read rather than serve a
    // stale row - mirror that with a fresh lastAccessedAt.
    const bumped = { ...makeEntry("exp.jpg", 1024), lastAccessedAt: Date.now() + 5_000 };
    backend._setEntries([bumped]);
    backend._emit({ type: "cacheExpired", cacheKey: "exp.jpg" });
    await flush();

    expect(backend.getEntry).toHaveBeenCalledWith("exp.jpg");
    expect(store.getSnapshot().entries["exp.jpg"]?.lastAccessedAt).toBe(bumped.lastAccessedAt);
  });

  it("clears all entries locally on cacheCleared", async () => {
    backend._setEntries([makeEntry("a")]);
    store = createBackendCacheStore(backend);
    await flush();
    expect(entryCount(store.getSnapshot())).toBe(1);

    backend._emit({ type: "cacheCleared", cacheKey: "" });
    await flush();
    expect(entryCount(store.getSnapshot())).toBe(0);
  });

  it("entries record is frozen", async () => {
    backend._setEntries([makeEntry("frozen")]);
    store = createBackendCacheStore(backend);
    await flush();

    expect(Object.isFrozen(store.getSnapshot().entries)).toBe(true);
  });

  // ─── Keyed entries ─────────────────────────────────────

  it("entries are keyed by cache key", async () => {
    backend._setEntries([makeEntry("alpha"), makeEntry("beta")]);
    store = createBackendCacheStore(backend);
    await flush();

    const entries = store.getSnapshot().entries;
    expect(entries["alpha"]).toBeDefined();
    expect(entries["beta"]).toBeDefined();
    expect(entries["alpha"].cacheKey).toBe("alpha");
    expect(entries["beta"].cacheKey).toBe("beta");
  });

  it("entries have StoreEntry shape with src + error decoration", async () => {
    backend._setEntries([makeEntry("shaped.mp4")]);
    store = createBackendCacheStore(backend);
    await flush();

    const entry = store.getSnapshot().entries["shaped.mp4"];
    // CacheEntry fields flow through unchanged
    expect(entry.cacheKey).toBe("shaped.mp4");
    expect(entry.complete).toBe(true);
    // Store-only decoration: src is set once `store.resolve()` lands a
    // BackendCachedMedia. Pre-resolve it stays null.
    expect(entry.src).toBeNull();
    expect(entry.error).toBeNull();
    // Tier-2 fields are gone - assert by `in`-check rather than reading.
    expect("resolveStatus" in entry).toBe(false);
    expect("progress" in entry).toBe(false);
  });

  // ─── Snapshot identity / referential stability ────────

  it("produces a new snapshot reference on each event", () => {
    const before = store.getSnapshot();
    backend._emit({ type: "cacheHit", cacheKey: "ref" });
    const after = store.getSnapshot();

    expect(before).not.toBe(after);
  });

  it("returns the same snapshot reference when no events fire", () => {
    const a = store.getSnapshot();
    const b = store.getSnapshot();
    expect(a).toBe(b);
  });

  it("reuses metrics object when values are unchanged", async () => {
    backend._emit({ type: "cacheHit", cacheKey: "a" });
    await flush();
    const snap1 = store.getSnapshot();

    backend._emit({ type: "cacheHit", cacheKey: "b" });
    await flush();
    const snap2 = store.getSnapshot();

    expect(snap1.metrics).toBe(snap2.metrics);
  });

  // ─── Debouncing ───────────────────────────────────────

  it("debounces multiple events into a single refresh", async () => {
    vi.mocked(backend.metrics).mockClear();

    backend._emit({ type: "cacheHit", cacheKey: "a" });
    backend._emit({ type: "cacheHit", cacheKey: "b" });
    backend._emit({ type: "cacheMiss", cacheKey: "c" });

    await flush();

    expect(backend.metrics).toHaveBeenCalledTimes(1);
  });

  // ─── Eager load on creation ───────────────────────────

  it("eagerly loads entries and metrics on creation", async () => {
    const freshBackend = createMockBackend({
      entries: [makeEntry("eager.mp4")],
      metrics: { totalRequests: 5, cacheHits: 3 },
    });

    const freshStore = createBackendCacheStore(freshBackend);
    await flush();

    const snap = freshStore.getSnapshot();
    expect(entryCount(snap)).toBe(1);
    expect(snap.entries["eager.mp4"]).toBeDefined();
    expect(snap.metrics.totalRequests).toBe(5);

    freshStore.destroy();
  });

  // ─── Destroy ──────────────────────────────────────────

  it("destroy stops event tracking", () => {
    const listener = vi.fn();
    store.subscribe(listener);
    store.destroy();

    backend._emit({ type: "cacheHit", cacheKey: "post-destroy" });
    expect(listener).not.toHaveBeenCalled();
  });

  it("destroy clears downloads", () => {
    backend._emit({ type: "downloadStarted", cacheKey: "d" });
    expect(store.getDownload("d")).not.toBeNull();

    store.destroy();
    expect(store.getDownload("d")).toBeNull();
  });

  // ─── Error resilience ─────────────────────────────────

  it("does not break if a subscriber throws", () => {
    store.subscribe(() => { throw new Error("boom"); });
    const good = vi.fn();
    store.subscribe(good);

    backend._emit({ type: "cacheHit", cacheKey: "safe" });
    expect(good).toHaveBeenCalled();
  });

  it("does not break if backend.metrics() rejects", async () => {
    vi.mocked(backend.metrics).mockRejectedValueOnce(new Error("bridge down"));

    backend._emit({ type: "cacheHit", cacheKey: "err" });
    await flush();

    const snap = store.getSnapshot();
    expect(snap.lastEvent).not.toBeNull();
  });

  it("does not break if backend.getEntry() rejects", async () => {
    vi.mocked(backend.getEntry).mockRejectedValueOnce(new Error("bridge down"));

    backend._emit({ type: "downloadCompleted", cacheKey: "err" });
    await flush();

    expect(store.getSnapshot().lastEvent!.type).toBe("downloadCompleted");
  });

  it("does not break if backend.stats() rejects", async () => {
    vi.mocked(backend.stats).mockRejectedValueOnce(new Error("bridge down"));

    backend._emit({ type: "cacheHit", cacheKey: "s" });
    await flush();

    expect(store.getSnapshot().lastEvent!.type).toBe("cacheHit");
  });

  // ─── Full 18-field metrics parity ─────────────────────

  it("maps all 18 BackendCacheMetrics fields to CacheMetrics", async () => {
    const full: BackendCacheMetrics = {
      totalRequests: 100,
      cacheHits: 70,
      cacheMisses: 30,
      hitRate: 0.7,
      totalBytesDownloaded: 50_000_000,
      totalBytesServedFromCache: 120_000_000,
      bandwidthSaved: 120_000_000,
      bandwidthSavedPercent: 70.6,
      avgCacheLatencyMs: 2.5,
      avgNetworkLatencyMs: 150,
      totalErrors: 3,
      totalRetries: 5,
      failedDownloads: 2,
      activeDownloads: 1,
      queuedDownloads: 4,
      completedDownloads: 60,
      suppressedRequests: 8,
      activeFailures: 2,
    };

    backend._setMetrics(full);
    backend._emit({ type: "cacheHit", cacheKey: "parity" });
    await flush();

    const m = store.getSnapshot().metrics;
    expect(m.totalRequests).toBe(100);
    expect(m.cacheHits).toBe(70);
    expect(m.cacheMisses).toBe(30);
    expect(m.hitRate).toBe(0.7);
    expect(m.totalBytesDownloaded).toBe(50_000_000);
    expect(m.totalBytesServedFromCache).toBe(120_000_000);
    expect(m.bandwidthSaved).toBe(120_000_000);
    expect(m.bandwidthSavedPercent).toBe(70.6);
    expect(m.avgCacheLatencyMs).toBe(2.5);
    expect(m.avgNetworkLatencyMs).toBe(150);
    expect(m.totalErrors).toBe(3);
    expect(m.totalRetries).toBe(5);
    expect(m.failedDownloads).toBe(2);
    expect(m.activeDownloads).toBe(1);
    expect(m.queuedDownloads).toBe(4);
    expect(m.completedDownloads).toBe(60);
    expect(m.suppressedRequests).toBe(8);
    expect(m.activeFailures).toBe(2);
  });

  // ─── Entry mapping ────────────────────────────────────

  it("maps BackendCacheEntry fields to StoreEntry", async () => {
    const now = Date.now();
    backend._setEntries([{
      cacheKey: "test.mp4",
      url: "https://cdn.example.com/test.mp4",
      totalSize: 5000,
      cachedBytes: 3000,
      complete: false,
      createdAt: now - 10_000,
      lastAccessedAt: now - 1_000,
      expiresAt: now + 86_400_000,
      pinned: false,
      tags: [],
      requestDefaults: { refetchable: true },
    }]);

    store = createBackendCacheStore(backend);
    await flush();

    const entry = store.getSnapshot().entries["test.mp4"];
    expect(entry.cacheKey).toBe("test.mp4");
    expect(entry.url).toBe("https://cdn.example.com/test.mp4");
    expect(entry.size).toBe(3000);
    expect(entry.totalBytes).toBe(5000);
    expect(entry.bytesReceived).toBe(3000);
    expect(entry.complete).toBe(false);
    expect(entry.createdAt).toBe(now - 10_000);
    expect(entry.lastAccessedAt).toBe(now - 1_000);
    expect(entry.expiresAt).toBe(now + 86_400_000);
    expect(entry.strategy).toBe("cache-first");
    expect(entry.tags).toEqual([]);
  });

  // ─── resolve() ────────────────────────────────────────

  it("resolve() calls backend.get() and updates entry with uri", async () => {
    vi.mocked(backend.get).mockResolvedValueOnce(cachedMedia({
      src: "/cache/photo.jpg",
      fromCache: true,
      cacheKey: "photo.jpg",
      sizeBytes: 50000,
    }));
    backend._setEntries([makeEntry("photo.jpg", 50000)]);

    store.resolve("https://cdn.example.com/photo.jpg", { cacheKey: "photo.jpg" });
    await flush();

    const entry = store.getSnapshot().entries["photo.jpg"];
    expect(entry).toBeDefined();
    expect(entry.src).toBe("/cache/photo.jpg");
    expect(entry.complete).toBe(true);
    expect(entry.error).toBeNull();
    expect(backend.get).toHaveBeenCalledWith(
      "https://cdn.example.com/photo.jpg",
      expect.objectContaining({ cacheKey: "photo.jpg" }),
    );
  });

  it("resolve() forwards every ResolveOptions field to backend.get()", async () => {
    // `resolve` hand-copies fields rather than spreading (`onProgress` and
    // friends must not cross), and that allowlist has silently dropped
    // additions before. Assert the whole set, so the next field added to
    // ResolveOptions without a matching copy line fails here.
    vi.mocked(backend.get).mockClear();
    vi.mocked(backend.get).mockResolvedValueOnce(cachedMedia({
      src: "/cache/authed.jpg",
      fromCache: false,
      cacheKey: "authed.jpg",
      sizeBytes: 10,
    }));

    const resolveSignedUrl = vi.fn();
    const retry = { http: { enabled: true, maxRetries: 4 } };
    store.resolve("https://cdn.example.com/authed.jpg", {
      cacheKey: "authed.jpg",
      strategy: "network-first",
      priority: "high",
      ttl: 60,
      tags: ["authed"],
      pinned: true,
      headers: { Authorization: "Bearer t0ken" },
      retry,
      resolveSignedUrl,
    });
    await flush();

    expect(backend.get).toHaveBeenCalledWith("https://cdn.example.com/authed.jpg", {
      cacheKey: "authed.jpg",
      strategy: "network-first",
      priority: "high",
      ttl: 60,
      tags: ["authed"],
      pinned: true,
      headers: { Authorization: "Bearer t0ken" },
      retry,
      resolveSignedUrl,
    });
  });

  it("resolve() hands a strategy with options to the backend whole", async () => {
    vi.mocked(backend.get).mockClear();
    vi.mocked(backend.get).mockResolvedValueOnce(cachedMedia({
      src: "/cache/nf.jpg",
      fromCache: false,
      cacheKey: "nf.jpg",
      sizeBytes: 10,
    }));

    const strategy = { type: "network-first", fallbackAfterMs: 300 };
    store.resolve("https://cdn.example.com/nf.jpg", { strategy });
    await flush();

    expect(vi.mocked(backend.get).mock.calls[0][1]?.strategy).toBe(strategy);
  });

  it("resolve() deduplicates concurrent calls for same key", async () => {
    vi.mocked(backend.get).mockClear();
    vi.mocked(backend.get).mockResolvedValue(cachedMedia({
      src: "/cache/dup.jpg",
      fromCache: false,
      cacheKey: "dup.jpg",
      sizeBytes: 100,
    }));

    store.resolve("https://cdn/dup.jpg", { cacheKey: "dup.jpg" });
    store.resolve("https://cdn/dup.jpg", { cacheKey: "dup.jpg" });
    await flush();

    expect(backend.get).toHaveBeenCalledTimes(1);
  });

  it("resolve() no-ops when entry already has uri and is cached", async () => {
    vi.mocked(backend.get).mockResolvedValueOnce(cachedMedia({
      src: "/cache/already.jpg",
      fromCache: true,
      cacheKey: "already.jpg",
      sizeBytes: 100,
    }));
    backend._setEntries([makeEntry("already.jpg")]);

    store.resolve("https://cdn/already.jpg", { cacheKey: "already.jpg" });
    await flush();

    vi.mocked(backend.get).mockClear();
    store.resolve("https://cdn/already.jpg", { cacheKey: "already.jpg" });
    await flush();

    expect(backend.get).not.toHaveBeenCalled();
  });

  it("resolve() sets error on failure when an entry exists", async () => {
    // Seed an entry first (so the store has a row to write `error` onto)
    backend._setEntries([makeEntry("fail.jpg")]);
    store = createBackendCacheStore(backend);
    await flush();

    vi.mocked(backend.get).mockRejectedValueOnce(new Error("Network error"));

    store.resolve("https://cdn/fail.jpg", { cacheKey: "fail.jpg" });
    await flush();

    const entry = store.getSnapshot().entries["fail.jpg"];
    expect(entry).toBeDefined();
    expect(entry.error).toBe("Network error");
  });

  it("resolve() forwards resolveSignedUrl to backend.get unchanged", async () => {
    // After Tier 2 the store no longer pre-resolves signed URLs itself -
    // it forwards `resolveSignedUrl` to `backend.get` and trusts the
    // backend (native impl or JS adapter) to invoke the resolver. Here
    // we only assert that the option flows through.
    const mockResolver = vi.fn(async () => ({
      url: "https://s3.example.com/signed?token=abc",
      expiresAt: Date.now() + 3600_000,
    }));

    vi.mocked(backend.get).mockResolvedValueOnce(cachedMedia({
      src: "/cache/signed.jpg",
      fromCache: false,
      cacheKey: "signed.jpg",
      sizeBytes: 200,
    }));
    backend._setEntries([makeEntry("signed.jpg")]);

    store.resolve("signed.jpg", {
      cacheKey: "signed.jpg",
      resolveSignedUrl: mockResolver,
    });
    await flush();

    expect(backend.get).toHaveBeenCalledWith(
      "signed.jpg",
      expect.objectContaining({
        cacheKey: "signed.jpg",
        resolveSignedUrl: mockResolver,
      }),
    );

    const entry = store.getSnapshot().entries["signed.jpg"];
    expect(entry.src).toBe("/cache/signed.jpg");
  });

  it("resolve() returns a thenable handle that observers can await", async () => {
    // After Tier 2 the store no longer paints a "resolving" placeholder
    // on the entry. Transient resolve state lives on the returned handle
    // and on `downloads[cacheKey]`. The store still surfaces metadata once
    // the backend lands an entry.
    vi.mocked(backend.get).mockResolvedValueOnce(cachedMedia({
      src: "/cache/pending.jpg",
      fromCache: false,
      cacheKey: "pending.jpg",
      sizeBytes: 1,
    }));
    backend._setEntries([makeEntry("pending.jpg", 1)]);

    const handle = store.resolve("https://cdn/pending.jpg", { cacheKey: "pending.jpg" });
    expect(handle).not.toBeNull();
    expect(typeof (handle as PromiseLike<unknown>).then).toBe("function");

    await flush();
    const entry = store.getSnapshot().entries["pending.jpg"];
    expect(entry).toBeDefined();
    expect(entry.src).toBe("/cache/pending.jpg");
  });

  // ─── Network-only results ───────────────────────────────

  describe("network-only results (no index entry behind the get)", () => {
    const KEY = "live.json";
    const URL = "https://cdn/live.json";

    function heldMedia(src = "blob:live?offset=0&size=4"): BackendCachedMedia {
      return {
        src,
        fromCache: false,
        cacheKey: KEY,
        sizeBytes: 4,
        data: async () => new TextEncoder().encode("live").buffer as ArrayBuffer,
        text: async () => "live",
        json: async <T,>() => "live" as T,
      };
    }

    async function resolveHeld(media = heldMedia()): Promise<BackendCachedMedia> {
      vi.mocked(backend.get).mockResolvedValueOnce(media);
      store.resolve(URL, { cacheKey: KEY });
      await flush();
      return media;
    }

    it("shows the row as complete and keeps the result's body", async () => {
      const media = await resolveHeld();
      const entry = store.getSnapshot().entries[KEY];
      expect(entry).toMatchObject({
        src: media.src,
        complete: true,
        size: 4,
        strategy: "network-only",
      });
      expect(store.inMemoryBody?.(KEY)).toBe(media);
    });

    it("survives the index refresh a cacheMiss triggers", async () => {
      await resolveHeld();
      backend._emit({ type: "cacheMiss", cacheKey: KEY });
      await flush();
      expect(store.getSnapshot().entries[KEY]?.complete).toBe(true);
      expect(store.inMemoryBody?.(KEY)).not.toBeNull();
    });

    it("goes back to the network on the next resolve", async () => {
      await resolveHeld();
      const next = await resolveHeld(heldMedia("blob:next?offset=0&size=4"));
      expect(backend.get).toHaveBeenCalledTimes(2);
      expect(store.getSnapshot().entries[KEY]?.src).toBe(next.src);
      expect(store.inMemoryBody?.(KEY)).toBe(next);
    });

    it("drops the row once its last key subscriber leaves", async () => {
      const unsub = store.subscribeCacheKey(KEY, () => {});
      await resolveHeld();
      unsub();
      await flush();
      expect(store.getSnapshot().entries[KEY]).toBeUndefined();
      expect(store.inMemoryBody?.(KEY)).toBeNull();
    });

    it("keeps the row across a same-tick resubscribe", async () => {
      const unsub = store.subscribeCacheKey(KEY, () => {});
      await resolveHeld();
      unsub();
      store.subscribeCacheKey(KEY, () => {});
      await flush();
      expect(store.inMemoryBody?.(KEY)).not.toBeNull();
    });

    it("forgets the result when the key is invalidated", async () => {
      await resolveHeld();
      backend._emit({ type: "cacheInvalidated", cacheKey: KEY });
      await flush();
      expect(store.getSnapshot().entries[KEY]).toBeUndefined();
      expect(store.inMemoryBody?.(KEY)).toBeNull();
    });

    it("forgets every result when the cache is cleared", async () => {
      await resolveHeld();
      backend._emit({ type: "cacheCleared", cacheKey: "" });
      expect(store.inMemoryBody?.(KEY)).toBeNull();
    });

    it("a stored entry replaces the result and clears its src", async () => {
      await resolveHeld();
      backend._setEntries([makeEntry(KEY, 4)]);
      backend._emit({ type: "cacheStored", cacheKey: KEY });
      await flush();
      expect(store.inMemoryBody?.(KEY)).toBeNull();
      expect(store.getSnapshot().entries[KEY]?.src).toBeNull();
    });
  });

  // ─── Lazy `downloadProgress` subscription ────────────────

  describe("Lazy downloadProgress subscription", () => {
    /**
     * Behavioural probe: emit a `downloadProgress` event and check
     * whether the store reacted (by mutating `downloads[cacheKey]`). If the
     * store hasn't subscribed to `downloadProgress` on the backend
     * yet, the mock backend's `_emit` won't reach `handleEvent` and
     * `getDownload(cacheKey)` stays `null`.
     */
    function storeObservesProgress(
      b: ReturnType<typeof createMockBackend>,
      s: CacheStore,
    ): boolean {
      const probeKey = `__probe_${Math.random().toString(36).slice(2, 8)}__`;
      // Seed the store with a started download so the
      // `downloadProgress` branch in updateDownloads has something to
      // mutate; otherwise the branch would still observe the event
      // but produce a defaulted entry.
      b._emit({ type: "downloadStarted", cacheKey: probeKey });
      const before = s.getDownload(probeKey);
      b._emit({ type: "downloadProgress", cacheKey: probeKey, sizeBytes: 42 });
      const after = s.getDownload(probeKey);
      return (
        !!after &&
        after.bytesReceived === 42 &&
        (before?.bytesReceived ?? 0) !== after.bytesReceived
      );
    }

    it("does NOT process downloadProgress events on a freshly-built store with no consumers", () => {
      const backend2 = createMockBackend();
      const store2 = createBackendCacheStore(backend2);

      expect(storeObservesProgress(backend2, store2)).toBe(false);

      store2.destroy();
    });

    it("subscribe() flips the lazy backend listener on; unsubscribe flips it off", () => {
      const backend2 = createMockBackend();
      const store2 = createBackendCacheStore(backend2);

      expect(storeObservesProgress(backend2, store2)).toBe(false);

      const off = store2.subscribe(() => {});
      expect(storeObservesProgress(backend2, store2)).toBe(true);

      off();
      expect(storeObservesProgress(backend2, store2)).toBe(false);

      store2.destroy();
    });

    it("subscribeKey() also flips the lazy backend listener", () => {
      const backend2 = createMockBackend();
      const store2 = createBackendCacheStore(backend2);

      expect(storeObservesProgress(backend2, store2)).toBe(false);

      const off = store2.subscribeCacheKey("photo.jpg", () => {});
      expect(storeObservesProgress(backend2, store2)).toBe(true);

      off();
      expect(storeObservesProgress(backend2, store2)).toBe(false);

      store2.destroy();
    });

    it("destroy() releases the lazy listener", () => {
      const backend2 = createMockBackend();
      const store2 = createBackendCacheStore(backend2);

      store2.subscribe(() => {});
      expect(storeObservesProgress(backend2, store2)).toBe(true);

      store2.destroy();

      // After destroy, future emits don't blow up and listeners are gone.
      const probeKey = "post-destroy";
      backend2._emit({ type: "downloadProgress", cacheKey: probeKey, sizeBytes: 1 });
      expect(store2.getDownload(probeKey)).toBeNull();
    });
  });
});

// ─── JSI zero-copy index fast path (Tier 3) ──────────────────

/**
 * A mock `globalThis.__mc_index` host object backed by an in-memory map
 * keyed by `instanceId`. Mirrors the C++ `IndexHostObject` surface:
 * synchronous `size` / `keys` / `get` / `entries`, each taking the
 * instanceId as the first arg.
 */
function installMockIndex(
  byInstance: Map<number, BackendCacheEntry[]>,
  aggregates?: { stats?: BackendCacheStats; metrics?: BackendCacheMetrics },
): () => void {
  const prev = (globalThis as { __mc_index?: unknown }).__mc_index;
  (globalThis as { __mc_index?: unknown }).__mc_index = {
    size: (id: number) => (byInstance.get(id) ?? []).length,
    keys: (id: number) => (byInstance.get(id) ?? []).map((e) => e.cacheKey),
    get: (id: number, cacheKey: string) =>
      (byInstance.get(id) ?? []).find((e) => e.cacheKey === cacheKey) ?? null,
    entries: (id: number) =>
      (byInstance.get(id) ?? []).map((e) => [e.cacheKey, e] as [string, BackendCacheEntry]),
    // Only present when the test opts in - mirrors older natives that ship
    // the index binding without stats/metrics.
    ...(aggregates?.stats ? { stats: () => aggregates.stats! } : {}),
    ...(aggregates?.metrics ? { metrics: () => aggregates.metrics! } : {}),
  };
  return () => {
    if (prev === undefined) delete (globalThis as { __mc_index?: unknown }).__mc_index;
    else (globalThis as { __mc_index?: unknown }).__mc_index = prev;
  };
}

describe("createBackendCacheStore - JSI index fast path", () => {
  let restore: (() => void) | null = null;

  afterEach(() => {
    restore?.();
    restore = null;
  });

  function mockBackendWithInstance(id: number) {
    const backend = createMockBackend();
    (backend as { _nativeInstanceId?: number })._nativeInstanceId = id;
    return backend;
  }

  it("hydrates entries from the index without calling backend.listAll()", async () => {
    const id = 7;
    const indexEntries = [makeEntry("a.jpg"), makeEntry("b.jpg")];
    restore = installMockIndex(new Map([[id, indexEntries]]));

    const backend = mockBackendWithInstance(id);
    const store = createBackendCacheStore(backend);
    await flush();

    const snap = store.getSnapshot();
    expect(entryCount(snap)).toBe(2);
    expect(snap.entries["a.jpg"]).toBeTruthy();
    expect(snap.entries["b.jpg"]).toBeTruthy();
    // The whole point: no bridge rehydration round-trip.
    expect(backend.listAll).not.toHaveBeenCalled();

    store.destroy();
  });

  it("refreshes a completed entry from the index, not backend.getEntry()", async () => {
    const id = 9;
    const byInstance = new Map<number, BackendCacheEntry[]>([[id, []]]);
    restore = installMockIndex(byInstance);

    const backend = mockBackendWithInstance(id);
    const store = createBackendCacheStore(backend);
    await flush();
    (backend.getEntry as ReturnType<typeof vi.fn>).mockClear();

    // Simulate native completing a download: the entry now exists in the
    // (mock) native index, and the bridge emits downloadCompleted.
    byInstance.set(id, [makeEntry("new.jpg", 2048)]);
    backend._emit({ type: "downloadCompleted", cacheKey: "new.jpg", sizeBytes: 2048 });
    await flush();

    const snap = store.getSnapshot();
    expect(snap.entries["new.jpg"]?.size).toBe(2048);
    expect(backend.getEntry).not.toHaveBeenCalled();

    store.destroy();
  });

  it("falls back to backend.listAll() when no index is installed", async () => {
    // No installMockIndex() call → globalThis.__mc_index is absent.
    const backend = mockBackendWithInstance(11);
    backend._setEntries([makeEntry("c.jpg")]);
    const store = createBackendCacheStore(backend);
    await flush();

    expect(backend.listAll).toHaveBeenCalled();
    expect(entryCount(store.getSnapshot())).toBe(1);

    store.destroy();
  });

  it("falls back to backend.listAll() when the backend has no _nativeInstanceId", async () => {
    restore = installMockIndex(new Map([[0, [makeEntry("ignored.jpg")]]]));
    // Plain backend - _nativeInstanceId is undefined, so no index binding.
    const backend = createMockBackend();
    backend._setEntries([makeEntry("d.jpg")]);
    const store = createBackendCacheStore(backend);
    await flush();

    expect(backend.listAll).toHaveBeenCalled();
    expect(store.getSnapshot().entries["d.jpg"]).toBeTruthy();

    store.destroy();
  });

  it("reads stats/metrics from the index on initial load, not the bridge", async () => {
    const id = 21;
    const stats: BackendCacheStats = {
      totalSizeBytes: 4096, maxSizeBytes: 500 * 1024 * 1024, entryCount: 1, usagePercent: 0,
      activeDownloads: 2, queuedDownloads: 5,
    };
    const metrics: BackendCacheMetrics = {
      totalRequests: 33, cacheHits: 30, cacheMisses: 3, hitRate: 0.9,
      totalBytesDownloaded: 1, totalBytesServedFromCache: 2,
      bandwidthSaved: 3, bandwidthSavedPercent: 4,
      avgCacheLatencyMs: 5, avgNetworkLatencyMs: 6,
      totalErrors: 0, totalRetries: 0, failedDownloads: 0,
      activeDownloads: 2, queuedDownloads: 5, completedDownloads: 7,
      suppressedRequests: 0, activeFailures: 0,
    };
    restore = installMockIndex(new Map([[id, [makeEntry("a.jpg")]]]), { stats, metrics });

    const backend = mockBackendWithInstance(id);
    const store = createBackendCacheStore(backend);
    await flush();

    const snap = store.getSnapshot();
    expect(snap.metrics.totalRequests).toBe(33);
    expect(snap.metrics.cacheHits).toBe(30);
    expect(snap.queue.active).toBe(2);
    expect(snap.queue.queued).toBe(5);
    // The whole point: no bridge round-trips for aggregates.
    expect(backend.metrics).not.toHaveBeenCalled();
    expect(backend.stats).not.toHaveBeenCalled();

    store.destroy();
  });

  it("refreshes stats/metrics from the index on events, not the bridge", async () => {
    const id = 22;
    const stats: BackendCacheStats = {
      totalSizeBytes: 0, maxSizeBytes: 500 * 1024 * 1024, entryCount: 0, usagePercent: 0,
      activeDownloads: 0, queuedDownloads: 0,
    };
    const metrics: BackendCacheMetrics = {
      totalRequests: 0, cacheHits: 0, cacheMisses: 0, hitRate: 0,
      totalBytesDownloaded: 0, totalBytesServedFromCache: 0,
      bandwidthSaved: 0, bandwidthSavedPercent: 0,
      avgCacheLatencyMs: 0, avgNetworkLatencyMs: 0,
      totalErrors: 0, totalRetries: 0, failedDownloads: 0,
      activeDownloads: 0, queuedDownloads: 0, completedDownloads: 0,
      suppressedRequests: 0, activeFailures: 0,
    };
    restore = installMockIndex(new Map([[id, []]]), { stats, metrics });

    const backend = mockBackendWithInstance(id);
    const store = createBackendCacheStore(backend);
    await flush();
    (backend.metrics as ReturnType<typeof vi.fn>).mockClear();
    (backend.stats as ReturnType<typeof vi.fn>).mockClear();

    // Native counters advance; an event triggers the metrics refresh.
    metrics.totalRequests = 5;
    metrics.cacheHits = 4;
    stats.activeDownloads = 1;
    backend._emit({ type: "cacheHit", cacheKey: "a.jpg" });
    await flush();

    const snap = store.getSnapshot();
    expect(snap.metrics.totalRequests).toBe(5);
    expect(snap.metrics.cacheHits).toBe(4);
    expect(snap.queue.active).toBe(1);
    expect(backend.metrics).not.toHaveBeenCalled();
    expect(backend.stats).not.toHaveBeenCalled();

    store.destroy();
  });

  it("falls back to bridge stats/metrics when host object lacks those fns", async () => {
    const id = 23;
    // Index entries present, but NO stats/metrics fns (older native).
    restore = installMockIndex(new Map([[id, [makeEntry("a.jpg")]]]));

    const backend = mockBackendWithInstance(id);
    backend._setMetrics({ totalRequests: 99 });
    backend._setStats({ activeDownloads: 4 });
    const store = createBackendCacheStore(backend);
    await flush();

    expect(backend.metrics).toHaveBeenCalled();
    expect(backend.stats).toHaveBeenCalled();
    expect(store.getSnapshot().metrics.totalRequests).toBe(99);

    store.destroy();
  });
});
