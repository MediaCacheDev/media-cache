import { describe, it, expect, vi, beforeEach } from "vitest";
import { createMediaCache } from "../media-cache.js";
import { MemoryStorageAdapter } from "../storage/memory-storage.js";
import { createCacheStore } from "../state-store.js";
import {
  createReduxBinding,
  createZustandSlice,
  createMobxBinding,
} from "../state-adapters.js";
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
    it("syncs state to Redux via dispatch", async () => {
      const dispatch = vi.fn();
      const binding = createReduxBinding(store);
      binding.syncToRedux(dispatch);

      await cache.get("https://cdn.example.com/redux.jpg");

      expect(dispatch).toHaveBeenCalled();
      const lastCall = dispatch.mock.calls[dispatch.mock.calls.length - 1][0];
      expect(lastCall.type).toBe("CACHE_STATE_CHANGED");
      expect(lastCall.payload).toBeDefined();
      expect(lastCall.payload.metrics).toBeDefined();
    });

    it("uses custom action type when specified", async () => {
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
  });

  // ─── Zustand adapter ──────────────────────────────────

  describe("createZustandSlice", () => {
    it("provides initial state via slice factory", () => {
      const slice = createZustandSlice(store);
      const set = vi.fn();
      const initial = slice(set);

      expect(initial.cacheState).toBeDefined();
      expect(initial.cacheState.metrics).toBeDefined();
      expect(initial.cacheState.downloads).toEqual({});
    });

    it("syncs state via set when events fire", async () => {
      const slice = createZustandSlice(store);
      const set = vi.fn();
      slice(set);

      await cache.get("https://cdn.example.com/zustand.jpg");

      expect(set).toHaveBeenCalled();
      const lastArg = set.mock.calls[set.mock.calls.length - 1][0];
      expect(lastArg.cacheState).toBeDefined();
      expect(lastArg.cacheState.metrics.totalRequests).toBeGreaterThanOrEqual(1);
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
