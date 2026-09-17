/**
 * State-adapter integration tests - REAL libraries, real cache.
 *
 * The unit tests in `state-adapters.test.ts` exercise the adapters against
 * fakes (spy dispatch, hand-rolled `set`, plain objects). That validates our
 * logic but not the contract with the actual state libraries - an adapter
 * could drift from Redux/Zustand/MobX's real API and every test would stay
 * green. These tests close that gap: a real `MediaCache` drives real cache
 * operations, and we assert the state lands in a real
 * `@reduxjs/toolkit` store, a real `zustand` store, and a real MobX
 * observable - through the exact wiring our docs and the configurator
 * generate.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { configureStore } from "@reduxjs/toolkit";
import { create } from "zustand";
import { makeAutoObservable, runInAction, reaction, autorun } from "mobx";

import { createMediaCache } from "../media-cache.js";
import { MemoryStorageAdapter } from "../storage/memory-storage.js";
import { createCacheStore } from "../state-store.js";
import {
  createReduxBinding,
  createZustandSlice,
  createMobxBinding,
  mediaCacheReducer,
} from "../state-adapters.js";
import type { CacheStore, CacheSnapshot } from "../state-store.js";
import type { MediaCache } from "../types.js";

function createMockFetcher(responseBody = "integration-content") {
  const encoder = new TextEncoder();
  const body = encoder.encode(responseBody);
  return vi.fn(async () => {
    return new Response(body.slice(), {
      status: 200,
      headers: {
        "Content-Length": String(body.byteLength),
        "Content-Type": "application/octet-stream",
      },
    });
  });
}

const URL_A = "https://cdn.example.com/integration-a.jpg";
const URL_B = "https://cdn.example.com/integration-b.jpg";

describe("state-adapters integration (real libraries)", () => {
  let cache: MediaCache;
  let cacheStore: CacheStore;

  beforeEach(() => {
    cache = createMediaCache({
      storage: new MemoryStorageAdapter(),
      request: createMockFetcher(),
    });
    cacheStore = createCacheStore(cache);
  });

  // ─── Redux Toolkit ──────────────────────────────────────────────────────

  describe("@reduxjs/toolkit", () => {
    it("syncs cache activity into a real configureStore() slice", async () => {
      const reduxStore = configureStore({
        reducer: { mediaCache: mediaCacheReducer },
        // CacheSnapshot is plain data but frozen; skip RTK's dev-mode
        // immutability walk over potentially large snapshots.
        middleware: (getDefault) =>
          getDefault({ immutableCheck: false, serializableCheck: false }),
      });

      const unbind = createReduxBinding(cacheStore).syncToRedux(
        reduxStore.dispatch,
      );

      await cache.get(URL_A);

      // The queue's completion event can land a tick after get() resolves.
      await vi.waitFor(() => {
        expect(reduxStore.getState().mediaCache.activeCount).toBe(0);
      });

      const slice = reduxStore.getState().mediaCache;
      const entryKeys = Object.keys(slice.entries);
      expect(entryKeys.length).toBe(1);
      expect(slice.entries[entryKeys[0]].url).toBe(URL_A);
      expect(slice.metrics.totalRequests).toBeGreaterThan(0);

      unbind();
    });

    it("stops updating the real store after unbind", async () => {
      const reduxStore = configureStore({
        reducer: { mediaCache: mediaCacheReducer },
        middleware: (getDefault) =>
          getDefault({ immutableCheck: false, serializableCheck: false }),
      });
      const unbind = createReduxBinding(cacheStore).syncToRedux(
        reduxStore.dispatch,
      );

      await cache.get(URL_A);
      const before = reduxStore.getState().mediaCache;
      unbind();

      await cache.get(URL_B);
      expect(reduxStore.getState().mediaCache).toBe(before);
    });
  });

  // ─── Zustand ────────────────────────────────────────────────────────────

  describe("zustand", () => {
    // The exact shape from the docs: spread the slice into create().
    const makeStore = (store: CacheStore) =>
      create<Record<string, unknown>>((set) => ({
        ...createZustandSlice(store)(set),
        unrelated: "untouched",
      }));

    it("hydrates and live-updates a real zustand store", async () => {
      const useAppStore = makeStore(cacheStore);

      // Initial hydration from the slice creator.
      expect(useAppStore.getState().cacheEntries).toEqual({});

      const listener = vi.fn();
      useAppStore.subscribe(listener);

      await cache.get(URL_A);

      const state = useAppStore.getState();
      const entries = state.cacheEntries as CacheSnapshot["entries"];
      expect(Object.values(entries).map((e) => e.url)).toContain(URL_A);
      expect(listener).toHaveBeenCalled();
      // Zustand's shallow merge must not clobber other slices.
      expect(state.unrelated).toBe("untouched");
    });

    it("accumulates entries across downloads without clobbering other slices", async () => {
      const useAppStore = makeStore(cacheStore);

      await cache.get(URL_A);
      await cache.get(URL_B);

      await vi.waitFor(() => {
        const entries = useAppStore.getState()
          .cacheEntries as CacheSnapshot["entries"];
        const urls = Object.values(entries).map((e) => e.url);
        expect(urls).toContain(URL_A);
        expect(urls).toContain(URL_B);
      });
      // Many shallow merges later, foreign slice fields must survive.
      expect(useAppStore.getState().unrelated).toBe("untouched");
    });
  });

  // ─── MobX ───────────────────────────────────────────────────────────────

  describe("mobx", () => {
    class CacheState {
      cacheState: CacheSnapshot;
      cacheMetrics: CacheSnapshot["metrics"];
      cacheDownloads: CacheSnapshot["downloads"];
      cacheQueue: CacheSnapshot["queue"];
      cacheEntries: CacheSnapshot["entries"];

      constructor(store: CacheStore) {
        const snap = store.getSnapshot();
        this.cacheState = snap;
        this.cacheMetrics = snap.metrics;
        this.cacheDownloads = snap.downloads;
        this.cacheQueue = snap.queue;
        this.cacheEntries = snap.entries;
        makeAutoObservable(this);
      }
    }

    it("syncs into a real makeAutoObservable class and triggers reactions", async () => {
      const observed = new CacheState(cacheStore);
      const unbind = createMobxBinding(cacheStore).syncToObservable(
        observed,
        runInAction,
      );

      const entryUrls: string[][] = [];
      const dispose = reaction(
        () => Object.values(observed.cacheEntries).map((e) => e.url),
        (urls) => entryUrls.push(urls),
      );

      await cache.get(URL_A);

      expect(entryUrls.length).toBeGreaterThan(0);
      expect(entryUrls[entryUrls.length - 1]).toContain(URL_A);
      expect(observed.cacheMetrics.totalRequests).toBeGreaterThan(0);

      dispose();
      unbind();
    });

    it("stops writing to the observable after unbind", async () => {
      const observed = new CacheState(cacheStore);
      const unbind = createMobxBinding(cacheStore).syncToObservable(
        observed,
        runInAction,
      );

      await cache.get(URL_A);
      await vi.waitFor(() => {
        expect(Object.keys(observed.cacheEntries).length).toBe(1);
      });
      unbind();

      let runs = 0;
      const dispose = autorun(() => {
        void observed.cacheState;
        runs += 1;
      });
      expect(runs).toBe(1); // initial run only

      await cache.get(URL_B);
      expect(runs).toBe(1);
      expect(Object.keys(observed.cacheEntries).length).toBe(1);

      dispose();
    });
  });
});
