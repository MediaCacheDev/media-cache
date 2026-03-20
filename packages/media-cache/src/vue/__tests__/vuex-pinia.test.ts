import { describe, it, expect, vi, beforeEach } from "vitest";
import { createVuexPlugin, createPiniaCacheStore, VUEX_MUTATION_TYPES } from "../index.js";
import { MemoryStorageAdapter } from "../../storage/memory-storage.js";
import { createMediaCache } from "../../media-cache.js";
import type { MediaCache } from "../../types.js";

function createTestCache(): MediaCache {
  return createMediaCache({
    storage: new MemoryStorageAdapter(),
  });
}

describe("Vuex plugin", () => {
  let cache: MediaCache;

  beforeEach(() => {
    cache = createTestCache();
  });

  it("registers a mediaCache module on the store", () => {
    const plugin = createVuexPlugin(cache);
    const registerModule = vi.fn();
    const commit = vi.fn();
    const fakeStore = { registerModule, commit };

    plugin(fakeStore);

    expect(registerModule).toHaveBeenCalledWith(
      "mediaCache",
      expect.objectContaining({
        namespaced: true,
        state: expect.any(Function),
        mutations: expect.any(Object),
      })
    );
  });

  it("initial state includes metrics and downloads", () => {
    const plugin = createVuexPlugin(cache);
    let registeredModule: any = null;
    const fakeStore = {
      registerModule: (_name: string, mod: any) => { registeredModule = mod; },
      commit: vi.fn(),
    };

    plugin(fakeStore);
    const state = registeredModule.state();

    expect(state).toHaveProperty("metrics");
    expect(state).toHaveProperty("downloads");
    expect(state).toHaveProperty("queue");
    expect(state).toHaveProperty("entries");
    expect(state.metrics).toHaveProperty("hitRate");
  });

  it("commits SET_SNAPSHOT on state changes", async () => {
    const plugin = createVuexPlugin(cache);
    const commit = vi.fn();
    const fakeStore = { registerModule: vi.fn(), commit };

    plugin(fakeStore);

    await cache.get("test-url", { strategy: "network-only" }).catch(() => {});

    await new Promise((r) => setTimeout(r, 50));

    const snapshotCommits = commit.mock.calls.filter(
      (c) => c[0] === `mediaCache/${VUEX_MUTATION_TYPES.SET_SNAPSHOT}`
    );
    expect(snapshotCommits.length).toBeGreaterThan(0);
  });
});

describe("Pinia cache store", () => {
  let cache: MediaCache;

  beforeEach(() => {
    cache = createTestCache();
  });

  it("creates a store definition with correct id", () => {
    const storeDef = createPiniaCacheStore(cache);
    expect(storeDef.id).toBe("mediaCache");
  });

  it("state() returns current cache snapshot shape", () => {
    const storeDef = createPiniaCacheStore(cache);
    const state = storeDef.state();

    expect(state).toHaveProperty("metrics");
    expect(state).toHaveProperty("queue");
    expect(state).toHaveProperty("downloads");
    expect(state).toHaveProperty("entries");
    expect(state).toHaveProperty("activeCount");
  });

  it("getters compute derived values", () => {
    const storeDef = createPiniaCacheStore(cache);
    const state = storeDef.state();

    expect(storeDef.getters.hitRate(state)).toBe(0);
    expect(storeDef.getters.totalFiles(state)).toBe(0);
    expect(storeDef.getters.activeDownloads(state)).toBe(0);
  });

  it("subscribe fires on cache state changes", async () => {
    const storeDef = createPiniaCacheStore(cache);
    const listener = vi.fn();

    const unsub = storeDef.subscribe(listener);

    await cache.get("test-url", { strategy: "network-only" }).catch(() => {});
    await new Promise((r) => setTimeout(r, 50));

    expect(listener).toHaveBeenCalled();
    unsub();
  });

  it("getSnapshot returns fresh data", () => {
    const storeDef = createPiniaCacheStore(cache);
    const snap1 = storeDef.getSnapshot();
    expect(snap1).toHaveProperty("metrics");
    expect(snap1).toHaveProperty("downloads");
  });
});
