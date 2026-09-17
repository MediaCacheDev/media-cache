/**
 * Vue state-adapter integration tests - REAL Vuex 4 and Pinia.
 *
 * `vuex-pinia.test.ts` validates the adapters against fakes; these tests
 * validate the contract with the actual libraries: `createVuexPlugin` must
 * register a live module on a real `createStore()`, and the
 * `createPiniaCacheStore` definition must be accepted by a real
 * `defineStore()` with working state and getters.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { createStore } from "vuex";
import { createPinia, setActivePinia, defineStore } from "pinia";

import { createMediaCache } from "../../media-cache.js";
import { MemoryStorageAdapter } from "../../storage/memory-storage.js";
import { createVuexPlugin, createPiniaCacheStore } from "../state-adapters.js";
import type { CacheSnapshot } from "../../state-store.js";
import type { MediaCache } from "../../types.js";

function createMockFetcher(responseBody = "vue-integration-content") {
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

const URL_A = "https://cdn.example.com/vue-integration-a.jpg";

describe("vue state-adapters integration (real libraries)", () => {
  let cache: MediaCache;

  beforeEach(() => {
    cache = createMediaCache({
      storage: new MemoryStorageAdapter(),
      request: createMockFetcher(),
    });
  });

  // ─── Vuex 4 ─────────────────────────────────────────────────────────────

  describe("vuex", () => {
    it("registers a live namespaced mediaCache module on a real store", async () => {
      const store = createStore({
        plugins: [createVuexPlugin(cache)],
      });

      // Module registered with initial snapshot.
      const initial = (store.state as Record<string, CacheSnapshot>).mediaCache;
      expect(initial).toBeDefined();
      expect(initial.entries).toEqual({});

      await cache.get(URL_A);

      // The queue's completion event can land a tick after get() resolves.
      await vi.waitFor(() => {
        expect(
          (store.state as Record<string, CacheSnapshot>).mediaCache.activeCount,
        ).toBe(0);
      });

      const state = (store.state as Record<string, CacheSnapshot>).mediaCache;
      expect(Object.values(state.entries).map((e) => e.url)).toContain(URL_A);
      expect(state.metrics.totalRequests).toBeGreaterThan(0);
    });

    it("coexists with the app's own modules", async () => {
      const store = createStore({
        state: () => ({ ownField: 42 }),
        plugins: [createVuexPlugin(cache)],
      });

      await cache.get(URL_A);

      expect((store.state as unknown as { ownField: number }).ownField).toBe(42);
      const mc = (store.state as unknown as Record<string, CacheSnapshot>).mediaCache;
      expect(Object.keys(mc.entries).length).toBe(1);
    });
  });

  // ─── Pinia ──────────────────────────────────────────────────────────────

  describe("pinia", () => {
    beforeEach(() => {
      setActivePinia(createPinia());
    });

    it("definition is accepted by a real defineStore() with working getters", async () => {
      // The definition's internal CacheStore observes events from its own
      // creation onward; the Pinia state() factory then captures the current
      // snapshot at store INSTANTIATION time.
      const cacheStoreDef = createPiniaCacheStore(cache);
      await cache.get(URL_A);

      const useCacheStore = defineStore(cacheStoreDef.id, cacheStoreDef);
      const store = useCacheStore();

      expect(Object.values(store.entries).map((e) => e.url)).toContain(URL_A);
      expect(store.totalFiles).toBe(1);
      expect(store.hitRate).toBe(store.metrics.hitRate);
      await vi.waitFor(() => {
        expect(cacheStoreDef.getSnapshot().activeCount).toBe(0);
      });
    });

    it("stays live via sync() (documented pattern)", async () => {
      const cacheStoreDef = createPiniaCacheStore(cache);
      const useCacheStore = defineStore(cacheStoreDef.id, cacheStoreDef);
      const store = useCacheStore();
      expect(store.totalFiles).toBe(0);

      const stop = cacheStoreDef.sync(store);

      await cache.get(URL_A);

      await vi.waitFor(() => {
        expect(store.totalFiles).toBe(1);
      });
      expect(Object.values(store.entries).map((e) => e.url)).toContain(URL_A);
      expect(store.metrics.totalRequests).toBeGreaterThan(0);

      stop();
      await cache.get("https://cdn.example.com/vue-integration-b.jpg");
      expect(store.totalFiles).toBe(1); // no longer syncing
    });
  });
});
