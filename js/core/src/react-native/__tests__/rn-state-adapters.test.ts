/**
 * React Native state-adapter tests.
 *
 * The Redux / Zustand / MobX adapters in `../../state-adapters.ts`
 * operate on the generic `CacheStore` interface. `createBackendCacheStore`
 * returns exactly that interface, so the same adapters work unchanged
 * with a native-backed store.
 *
 * These tests lock in that contract from the RN perspective: they emit
 * native `BackendCacheEvent`s through a mock backend and verify the
 * adapter receives the correctly mapped granular Redux actions / Zustand
 * patches / MobX observable updates.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createBackendCacheStore } from "../backend-store.js";
import {
  createReduxBinding,
  createZustandSlice,
  createMobxBinding,
  mediaCacheReducer,
  REDUX_ACTION_TYPES,
  type ReduxAction,
} from "../index.js";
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
import { unmockedMediaCache } from "./mock-media-cache.js";

// ─── Mock native backend ──────────────────────────────────

type EventCb = (e: BackendCacheEvent) => void;

function createMockBackend() {
  const listeners = new Map<BackendEventType, Set<EventCb>>();

  const metrics: BackendCacheMetrics = {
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

  const stats: BackendCacheStats = {
    totalSizeBytes: 0,
    maxSizeBytes: 100 * 1024 * 1024,
    entryCount: 0,
    usagePercent: 0,
    activeDownloads: 0,
    queuedDownloads: 0,
  };

  const entries = new Map<string, BackendCacheEntry>();

  const backend: MediaCache & {
    _emit(event: BackendCacheEvent): void;
    _setEntry(entry: BackendCacheEntry): void;
    _updateMetrics(patch: Partial<BackendCacheMetrics>): void;
  } = {
    ...unmockedMediaCache(),
    get: vi.fn((url: string) =>
      fakeHandle(
        Promise.resolve({
          src: `/cache/${url}`,
          fromCache: false,
          cacheKey: url,
          sizeBytes: 100,
        } as BackendCachedMedia),
        { cacheKey: url, url },
      ),
    ),
    put: vi.fn(async (_url, _data, options) => options?.cacheKey ?? "key"),
    has: vi.fn(async () => false),
    invalidate: vi.fn(async () => {}),
    clear: vi.fn(async () => {}),
    stats: vi.fn(async () => ({ ...stats })),
    metrics: vi.fn(async () => ({ ...metrics })),
    listAll: vi.fn(async () => Array.from(entries.values())),
    getEntry: vi.fn(async (cacheKey: string) => entries.get(cacheKey) ?? null),
    getFailure: vi.fn(async () => null),
    clearFailure: vi.fn(async () => false),
    clearFailures: vi.fn(async () => 0),
    on: vi.fn((event: BackendEventType, cb: EventCb) => {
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
    _setEntry(entry: BackendCacheEntry) {
      entries.set(entry.cacheKey, entry);
    },
    _updateMetrics(patch: Partial<BackendCacheMetrics>) {
      Object.assign(metrics, patch);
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

// ─── Tests ────────────────────────────────────────────────

describe("RN state-adapters - Redux/Zustand/MobX with createBackendCacheStore", () => {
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

  // ─── Redux binding ─────────────────────────────────────

  describe("createReduxBinding", () => {
    it("dispatches granular action types for native-emitted events", async () => {
      const dispatch = vi.fn();
      createReduxBinding(store).syncToRedux(dispatch);

      backend._emit({ type: "downloadStarted", cacheKey: "vid.mp4" });
      backend._emit({ type: "downloadProgress", cacheKey: "vid.mp4", sizeBytes: 500, percent: 0.5 });
      backend._setEntry(makeEntry("vid.mp4", 1000));
      backend._emit({ type: "downloadCompleted", cacheKey: "vid.mp4" });
      await flush();

      const types = dispatch.mock.calls.map((c) => (c[0] as ReduxAction).type);
      expect(types).toContain(REDUX_ACTION_TYPES.DOWNLOAD_STARTED);
      expect(types).toContain(REDUX_ACTION_TYPES.DOWNLOAD_PROGRESS);
      expect(types).toContain(REDUX_ACTION_TYPES.DOWNLOAD_COMPLETED);
    });

    it("maps cacheHit and cacheMiss to their granular action types", async () => {
      const dispatch = vi.fn();
      createReduxBinding(store).syncToRedux(dispatch);

      backend._emit({ type: "cacheHit", cacheKey: "hit.jpg" });
      backend._emit({ type: "cacheMiss", cacheKey: "miss.jpg" });
      await flush();

      const types = dispatch.mock.calls.map((c) => (c[0] as ReduxAction).type);
      expect(types).toContain(REDUX_ACTION_TYPES.CACHE_HIT);
      expect(types).toContain(REDUX_ACTION_TYPES.CACHE_MISS);
    });

    it("maps cacheEvicted and cacheCleared", () => {
      const dispatch = vi.fn();
      createReduxBinding(store).syncToRedux(dispatch);

      backend._emit({ type: "cacheEvicted", cacheKey: "old.jpg" });
      backend._emit({ type: "cacheCleared", cacheKey: "" });

      const types = dispatch.mock.calls.map((c) => (c[0] as ReduxAction).type);
      expect(types).toContain(REDUX_ACTION_TYPES.CACHE_EVICTED);
      expect(types).toContain(REDUX_ACTION_TYPES.CACHE_CLEARED);
    });

    it("uses custom action type when provided", () => {
      const dispatch = vi.fn();
      createReduxBinding(store).syncToRedux(dispatch, "APP/MEDIA_CACHE_UPDATED");

      backend._emit({ type: "cacheHit", cacheKey: "a" });

      const last = dispatch.mock.calls.at(-1)![0] as ReduxAction;
      expect(last.type).toBe("APP/MEDIA_CACHE_UPDATED");
    });

    it("returns an unsubscribe function that stops dispatching", () => {
      const dispatch = vi.fn();
      const unsub = createReduxBinding(store).syncToRedux(dispatch);
      unsub();
      dispatch.mockClear();

      backend._emit({ type: "cacheHit", cacheKey: "a" });
      expect(dispatch).not.toHaveBeenCalled();
    });

    it("payload carries the full CacheSnapshot with native-sourced data", async () => {
      const dispatch = vi.fn();
      createReduxBinding(store).syncToRedux(dispatch);

      backend._updateMetrics({
        totalRequests: 5,
        cacheHits: 3,
        totalBytesDownloaded: 12345,
      });
      backend._emit({ type: "cacheHit", cacheKey: "a" });
      await flush();

      const action = dispatch.mock.calls.at(-1)![0] as ReduxAction;
      expect(action.payload.metrics.totalRequests).toBe(5);
      expect(action.payload.metrics.cacheHits).toBe(3);
      expect(action.payload.metrics.totalBytesDownloaded).toBe(12345);
    });
  });

  // ─── mediaCacheReducer ─────────────────────────────────

  describe("mediaCacheReducer", () => {
    it("applies payload from a native DOWNLOAD_COMPLETED action", () => {
      const dispatch = vi.fn();
      createReduxBinding(store).syncToRedux(dispatch);

      backend._setEntry(makeEntry("reducer-key", 777));
      backend._emit({ type: "downloadCompleted", cacheKey: "reducer-key" });

      const action = dispatch.mock.calls.at(-1)![0] as ReduxAction;
      const nextState = mediaCacheReducer(undefined, action);
      expect(nextState.lastEvent?.type).toBe("downloadCompleted");
      expect(nextState.lastEvent?.cacheKey).toBe("reducer-key");
    });

    it("DOWNLOAD_PROGRESS only updates downloads/activeCount/lastEvent", () => {
      const initial: CacheSnapshot = {
        metrics: {
          totalRequests: 99, cacheHits: 10, cacheMisses: 5, hitRate: 0.67,
          totalBytesDownloaded: 123, totalBytesServedFromCache: 456,
          bandwidthSaved: 0, bandwidthSavedPercent: 0,
          avgCacheLatencyMs: 0, avgNetworkLatencyMs: 0,
          totalErrors: 0, totalRetries: 0, failedDownloads: 0,
          activeDownloads: 0, queuedDownloads: 0, completedDownloads: 0,
      suppressedRequests: 0, activeFailures: 0,
        } as CacheSnapshot["metrics"],
        queue: { active: 2, queued: 0, byPriority: { high: 0, normal: 2, low: 0, background: 0 } },
        downloads: {},
        entries: {},
        activeCount: 2,
        lastEvent: null,
      };

      const dispatch = vi.fn();
      createReduxBinding(store).syncToRedux(dispatch);
      backend._emit({ type: "downloadStarted", cacheKey: "p.mp4" });
      backend._emit({ type: "downloadProgress", cacheKey: "p.mp4", sizeBytes: 50, percent: 0.1 });

      const progressAction = dispatch.mock.calls
        .map((c) => c[0] as ReduxAction)
        .find((a) => a.type === REDUX_ACTION_TYPES.DOWNLOAD_PROGRESS)!;
      expect(progressAction).toBeDefined();

      const next = mediaCacheReducer(initial, progressAction);
      // Metrics must be preserved (not clobbered) on progress ticks
      expect(next.metrics).toBe(initial.metrics);
      expect(next.downloads).toBe(progressAction.payload.downloads);
      expect(next.lastEvent?.type).toBe("downloadProgress");
    });

    it("ignores non-MEDIA_CACHE action types", () => {
      const s: CacheSnapshot = {
        metrics: {} as CacheSnapshot["metrics"],
        queue: { active: 0, queued: 0, byPriority: { high: 0, normal: 0, low: 0, background: 0 } },
        downloads: {},
        entries: {},
        activeCount: 0,
        lastEvent: null,
      };
      const next = mediaCacheReducer(s, { type: "USER/LOGIN", payload: s as CacheSnapshot });
      expect(next).toBe(s);
    });
  });

  // ─── Zustand slice ─────────────────────────────────────

  describe("createZustandSlice", () => {
    it("initial slice exposes cache state fields", () => {
      const slice = createZustandSlice(store);
      const set = vi.fn();
      const initial = slice(set);

      expect(initial).toHaveProperty("cacheMetrics");
      expect(initial).toHaveProperty("cacheDownloads");
      expect(initial).toHaveProperty("cacheEntries");
      expect(initial).toHaveProperty("cacheActiveCount");
      expect(initial).toHaveProperty("cacheLastEvent");
    });

    it("downloadProgress patches only the downloads slot", async () => {
      const slice = createZustandSlice(store);
      const set = vi.fn();
      slice(set);

      backend._emit({ type: "downloadStarted", cacheKey: "z.mp4" });
      backend._emit({ type: "downloadProgress", cacheKey: "z.mp4", sizeBytes: 250, percent: 0.25 });
      await flush();

      const progressPatches = set.mock.calls
        .map((c) => c[0] as Record<string, unknown>)
        .filter((p) => p.cacheDownloads !== undefined);

      expect(progressPatches.length).toBeGreaterThan(0);
      const latest = progressPatches.at(-1)!;
      const downloads = latest.cacheDownloads as CacheSnapshot["downloads"];
      expect(downloads["z.mp4"]?.bytesReceived).toBe(250);
    });

    it("cacheHit patches lastEvent", () => {
      const slice = createZustandSlice(store);
      const set = vi.fn();
      slice(set);

      backend._emit({ type: "cacheHit", cacheKey: "hit" });

      const lastEventPatches = set.mock.calls
        .map((c) => c[0] as Record<string, unknown>)
        .filter((p) => p.cacheLastEvent !== undefined);

      expect(lastEventPatches.length).toBeGreaterThan(0);
      const evt = lastEventPatches.at(-1)!.cacheLastEvent as CacheSnapshot["lastEvent"];
      expect(evt?.type).toBe("cacheHit");
    });
  });

  // ─── MobX binding ──────────────────────────────────────

  describe("createMobxBinding", () => {
    it("updates target.cacheState on every native event", () => {
      const target: Parameters<
        ReturnType<typeof createMobxBinding>["syncToObservable"]
      >[0] = {
        cacheState: store.getSnapshot(),
      };
      const runInAction = vi.fn((fn: () => void) => fn());
      createMobxBinding(store).syncToObservable(target, runInAction);

      backend._emit({ type: "cacheHit", cacheKey: "mob" });

      expect(runInAction).toHaveBeenCalled();
      expect(target.cacheState.lastEvent?.type).toBe("cacheHit");
      expect(target.cacheState.lastEvent?.cacheKey).toBe("mob");
    });

    it("only touches cacheDownloads when downloads change", () => {
      const originalDownloads = store.getSnapshot().downloads;
      const target: Parameters<
        ReturnType<typeof createMobxBinding>["syncToObservable"]
      >[0] = {
        cacheState: store.getSnapshot(),
        cacheMetrics: store.getSnapshot().metrics,
        cacheDownloads: originalDownloads,
      };
      const runInAction = vi.fn((fn: () => void) => fn());
      createMobxBinding(store).syncToObservable(target, runInAction);

      backend._emit({ type: "downloadStarted", cacheKey: "only-dl" });
      backend._emit({ type: "downloadProgress", cacheKey: "only-dl", sizeBytes: 1, percent: 0.01 });

      expect(runInAction).toHaveBeenCalled();
      // cacheDownloads should have been replaced with a new reference reflecting the progress
      expect(target.cacheDownloads).not.toBe(originalDownloads);
      expect((target.cacheDownloads as CacheSnapshot["downloads"])["only-dl"]?.bytesReceived).toBe(1);
    });

    it("returns an unsubscribe that stops updates", () => {
      const target: Parameters<
        ReturnType<typeof createMobxBinding>["syncToObservable"]
      >[0] = { cacheState: store.getSnapshot() };
      const runInAction = vi.fn((fn: () => void) => fn());
      const unsub = createMobxBinding(store).syncToObservable(target, runInAction);
      unsub();

      runInAction.mockClear();
      backend._emit({ type: "cacheHit", cacheKey: "x" });
      expect(runInAction).not.toHaveBeenCalled();
    });
  });
});

// ─── JSI fast path (new architecture) ─────────────────────
//
// On the new RN architecture the native module installs
// `globalThis.__mc_index` - a synchronous, zero-bridge projection of the
// canonical C++ index (`js/react-native/cpp/JSIIndexInstaller.cpp`).
// `createBackendCacheStore` reads entry metadata straight from it, so the
// Redux / MobX adapters receive native-sourced snapshots WITHOUT any
// `list()` / `getEntry()` bridge round-trip. On the old paper arch (no JSI)
// the same adapters transparently fall back to the bridge mirror. These
// tests lock in both halves of that contract from the state-manager POV.

/** Mock `globalThis.__mc_index` mirroring the C++ host-object surface. */
function installMockIndex(
  byInstance: Map<number, BackendCacheEntry[]>,
): () => void {
  const prev = (globalThis as { __mc_index?: unknown }).__mc_index;
  (globalThis as { __mc_index?: unknown }).__mc_index = {
    size: (id: number) => (byInstance.get(id) ?? []).length,
    keys: (id: number) => (byInstance.get(id) ?? []).map((e) => e.cacheKey),
    get: (id: number, cacheKey: string) =>
      (byInstance.get(id) ?? []).find((e) => e.cacheKey === cacheKey) ?? null,
    entries: (id: number) =>
      (byInstance.get(id) ?? []).map(
        (e) => [e.cacheKey, e] as [string, BackendCacheEntry],
      ),
  };
  return () => {
    if (prev === undefined) {
      delete (globalThis as { __mc_index?: unknown }).__mc_index;
    } else {
      (globalThis as { __mc_index?: unknown }).__mc_index = prev;
    }
  };
}

describe("RN state-adapters over the JSI fast path (new arch)", () => {
  let restore: (() => void) | null = null;

  afterEach(() => {
    restore?.();
    restore = null;
  });

  function backendWithInstance(id: number) {
    const b = createMockBackend();
    (b as { _nativeInstanceId?: number })._nativeInstanceId = id;
    return b;
  }

  it("Redux: hydrates + refreshes entries from the shared native index, no bridge copies", async () => {
    const id = 21;
    const byInstance = new Map<number, BackendCacheEntry[]>([
      [id, [makeEntry("hero.jpg", 4096)]],
    ]);
    restore = installMockIndex(byInstance);

    const backend = backendWithInstance(id);
    const store = createBackendCacheStore(backend);
    await flush();

    const dispatch = vi.fn();
    createReduxBinding(store).syncToRedux(dispatch);

    // Native stores a second entry: it lands in the index and a cacheStored
    // event fires. No bridge list()/getEntry() should be involved.
    byInstance.set(id, [makeEntry("hero.jpg", 4096), makeEntry("banner.jpg", 8192)]);
    backend._emit({ type: "cacheStored", cacheKey: "banner.jpg", sizeBytes: 8192 });
    await flush();

    const action = dispatch.mock.calls.at(-1)![0] as ReduxAction;
    expect(action.payload.entries["hero.jpg"]?.size).toBe(4096);
    expect(action.payload.entries["banner.jpg"]?.size).toBe(8192);
    // The whole point of the fast path: entries are sourced from the shared
    // native index, never mirrored over the bridge.
    expect(backend.listAll).not.toHaveBeenCalled();
    expect(backend.getEntry).not.toHaveBeenCalled();

    store.destroy();
  });

  it("MobX: target.cacheEntries reflects the native index without getEntry()", async () => {
    const id = 22;
    const byInstance = new Map<number, BackendCacheEntry[]>([[id, []]]);
    restore = installMockIndex(byInstance);

    const backend = backendWithInstance(id);
    const store = createBackendCacheStore(backend);
    await flush();

    const target: Parameters<
      ReturnType<typeof createMobxBinding>["syncToObservable"]
    >[0] = {
      cacheState: store.getSnapshot(),
      cacheEntries: store.getSnapshot().entries,
    };
    const runInAction = vi.fn((fn: () => void) => fn());
    createMobxBinding(store).syncToObservable(target, runInAction);

    byInstance.set(id, [makeEntry("clip.mp4", 2048)]);
    backend._emit({ type: "downloadCompleted", cacheKey: "clip.mp4", sizeBytes: 2048 });
    await flush();

    const entries = target.cacheEntries as CacheSnapshot["entries"];
    expect(entries["clip.mp4"]?.size).toBe(2048);
    expect(backend.getEntry).not.toHaveBeenCalled();

    store.destroy();
  });

  it("old arch (no __mc_index): adapters fall back to bridge copies", async () => {
    // No installMockIndex() → simulates the old paper arch without JSI.
    const backend = backendWithInstance(23);
    backend._setEntry(makeEntry("legacy.jpg", 512));
    const store = createBackendCacheStore(backend);
    await flush();

    const dispatch = vi.fn();
    createReduxBinding(store).syncToRedux(dispatch);
    backend._emit({ type: "cacheHit", cacheKey: "legacy.jpg" });
    await flush();

    // Old arch: the store MUST use the bridge to source entries.
    expect(backend.listAll).toHaveBeenCalled();
    const action = dispatch.mock.calls.at(-1)![0] as ReduxAction;
    expect(action.payload.entries["legacy.jpg"]?.size).toBe(512);

    store.destroy();
  });
});
