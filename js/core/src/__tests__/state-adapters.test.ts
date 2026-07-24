import { describe, it, expect, vi, beforeEach } from "vitest";
import { createMediaCache } from "../media-cache.js";
import { MemoryStorageAdapter } from "../storage/memory-storage.js";
import { createCacheStore } from "../state-store.js";
import {
  createReduxBinding,
  createZustandSlice,
  createMobxBinding,
  mediaCacheReducer,
  REDUX_ACTION_TYPES,
} from "../state-adapters.js";
import type { ReduxAction } from "../state-adapters.js";
import type { CacheStore, CacheSnapshot } from "../state-store.js";
import type { MediaCache } from "../types.js";

function createMockFetcher(responseBody = "content") {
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

describe("state-adapters", () => {
  let cache: MediaCache;
  let store: CacheStore;

  beforeEach(() => {
    const storage = new MemoryStorageAdapter();
    const fetcher = createMockFetcher();
    cache = createMediaCache({ storage, request: fetcher });
    store = createCacheStore(cache);
  });

  // ─── Redux adapter ────────────────────────────────────

  describe("createReduxBinding", () => {
    it("dispatches granular action types based on cache events", async () => {
      const dispatch = vi.fn();
      const binding = createReduxBinding(store);
      binding.syncToRedux(dispatch);

      await cache.get("https://cdn.example.com/redux.jpg");

      expect(dispatch).toHaveBeenCalled();

      const actionTypes = dispatch.mock.calls.map(
        (call) => (call[0] as ReduxAction).type
      );
      expect(actionTypes).toContain(REDUX_ACTION_TYPES.DOWNLOAD_COMPLETED);
    });

    it("uses custom action type when specified (overrides granular)", async () => {
      const dispatch = vi.fn();
      const binding = createReduxBinding(store);
      binding.syncToRedux(dispatch, "MY_CUSTOM_ACTION");

      await cache.get("https://cdn.example.com/redux2.jpg");

      const lastCall = dispatch.mock.calls[dispatch.mock.calls.length - 1][0];
      expect(lastCall.type).toBe("MY_CUSTOM_ACTION");
    });

    it("returns unsubscribe function", () => {
      const dispatch = vi.fn();
      const binding = createReduxBinding(store);
      const unsub = binding.syncToRedux(dispatch);
      expect(typeof unsub).toBe("function");
      unsub();
    });

    it("stops dispatching after unsubscribe", async () => {
      const dispatch = vi.fn();
      const binding = createReduxBinding(store);
      const unsub = binding.syncToRedux(dispatch);
      unsub();

      await cache.get("https://cdn.example.com/redux3.jpg");

      expect(dispatch).not.toHaveBeenCalled();
    });

    it("payload always contains full snapshot for reducer", async () => {
      const dispatch = vi.fn();
      const binding = createReduxBinding(store);
      binding.syncToRedux(dispatch);

      await cache.get("https://cdn.example.com/redux4.jpg");

      for (const [action] of dispatch.mock.calls) {
        expect(action.payload).toBeDefined();
        expect(action.payload.metrics).toBeDefined();
        expect(action.payload.downloads).toBeDefined();
      }
    });
  });

  // ─── Redux reducer ─────────────────────────────────────

  describe("mediaCacheReducer", () => {
    it("returns initial state when state is undefined", () => {
      const state = mediaCacheReducer(undefined, {
        type: "@@INIT",
        payload: {} as CacheSnapshot,
      });
      expect(state.metrics).toBeDefined();
      expect(state.downloads).toEqual({});
    });

    it("ignores non-MEDIA_CACHE actions", () => {
      const initial = mediaCacheReducer(undefined, {
        type: "@@INIT",
        payload: {} as CacheSnapshot,
      });
      const next = mediaCacheReducer(initial, {
        type: "USER/LOGIN",
        payload: {} as CacheSnapshot,
      });
      expect(next).toBe(initial);
    });

    it("updates only downloads on progress events", () => {
      const initial = mediaCacheReducer(undefined, {
        type: "@@INIT",
        payload: {} as CacheSnapshot,
      });
      const newMetrics = { ...initial.metrics, totalRequests: 5 };
      const newDownloads = { "key1": { url: "x", key: "key1", status: "downloading" as const, bytesReceived: 50, totalBytes: 100, percent: 0.5, startedAt: 0 } };

      const next = mediaCacheReducer(initial, {
        type: REDUX_ACTION_TYPES.DOWNLOAD_PROGRESS,
        payload: {
          ...initial,
          metrics: newMetrics,
          downloads: newDownloads,
          activeCount: 1,
        },
      });

      expect(next.downloads).toBe(newDownloads);
      expect(next.activeCount).toBe(1);
      expect(next.entries).toBe(initial.entries);
    });
  });

  // ─── Zustand adapter ──────────────────────────────────

  describe("createZustandSlice", () => {
    it("provides initial state via slice factory", () => {
      const slice = createZustandSlice(store);
      const set = vi.fn();
      const initial = slice(set);

      expect(initial.cacheState).toBeDefined();
      expect(initial.cacheMetrics).toBeDefined();
      expect(initial.cacheDownloads).toEqual({});
    });

    it("shallow-merges only changed fields on events", async () => {
      const slice = createZustandSlice(store);
      const set = vi.fn();
      slice(set);

      await cache.get("https://cdn.example.com/zustand.jpg");

      expect(set).toHaveBeenCalled();

      for (const [patch] of set.mock.calls) {
        expect(typeof patch).toBe("object");
        expect(patch).not.toBeNull();
      }
    });
  });

  // ─── MobX adapter ─────────────────────────────────────

  describe("createMobxBinding", () => {
    it("syncs cache state into a target observable", async () => {
      const target = { cacheState: store.getSnapshot() };
      const runInAction = vi.fn((fn: () => void) => fn());

      const binding = createMobxBinding(store);
      binding.syncToObservable(target, runInAction);

      await cache.get("https://cdn.example.com/mobx.jpg");

      expect(runInAction).toHaveBeenCalled();
      expect(target.cacheState.metrics.totalRequests).toBeGreaterThanOrEqual(1);
    });

    it("updates granular properties when present on target", async () => {
      const target = {
        cacheState: store.getSnapshot(),
        cacheMetrics: store.getSnapshot().metrics,
        cacheDownloads: store.getSnapshot().downloads,
      };
      const runInAction = vi.fn((fn: () => void) => fn());

      const binding = createMobxBinding(store);
      binding.syncToObservable(target, runInAction);

      await cache.get("https://cdn.example.com/mobx-granular.jpg");

      expect(target.cacheDownloads).toBeDefined();
      expect(Object.keys(target.cacheDownloads).length).toBeGreaterThan(0);
    });

    it("returns unsubscribe function", () => {
      const target = { cacheState: store.getSnapshot() };
      const runInAction = vi.fn((fn: () => void) => fn());

      const binding = createMobxBinding(store);
      const unsub = binding.syncToObservable(target, runInAction);
      expect(typeof unsub).toBe("function");
    });

    it("stops syncing after unsubscribe", async () => {
      const target = { cacheState: store.getSnapshot() };
      const runInAction = vi.fn((fn: () => void) => fn());

      const binding = createMobxBinding(store);
      const unsub = binding.syncToObservable(target, runInAction);
      unsub();

      await cache.get("https://cdn.example.com/mobx2.jpg");

      expect(runInAction).not.toHaveBeenCalled();
    });
  });

  // ─── Structural sharing ─────────────────────────────────

  describe("structural sharing", () => {
    it("getLastEventType returns the most recent event type", async () => {
      expect(store.getLastEventType()).toBeNull();

      await cache.get("https://cdn.example.com/sharing.jpg");

      const lastType = store.getLastEventType();
      expect(lastType).toBeTruthy();
    });

    it("snapshot references differ only when values change", async () => {
      const snap1 = store.getSnapshot();

      await cache.get("https://cdn.example.com/sharing1.jpg");
      const snap2 = store.getSnapshot();

      expect(snap2.metrics).not.toBe(snap1.metrics);
      expect(snap2.lastEvent).not.toBe(snap1.lastEvent);
    });
  });

  // ─── All adapters respect destroy ──────────────────────

  describe("destroy", () => {
    it("all adapters stop when the store is destroyed", async () => {
      const dispatch = vi.fn();
      const set = vi.fn();
      const runInAction = vi.fn((fn: () => void) => fn());
      const target = { cacheState: store.getSnapshot() };

      createReduxBinding(store).syncToRedux(dispatch);
      createZustandSlice(store)(set);
      createMobxBinding(store).syncToObservable(target, runInAction);

      store.destroy();

      await cache.get("https://cdn.example.com/destroy.jpg");

      expect(dispatch).not.toHaveBeenCalled();
      expect(set).not.toHaveBeenCalled();
      expect(runInAction).not.toHaveBeenCalled();
    });
  });
});
