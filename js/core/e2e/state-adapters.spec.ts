import { test, expect, type Page } from "@playwright/test";

/**
 * E2E: state-management bindings against REAL libraries in a real browser.
 *
 * The vitest integration tests (`state-adapters.integration.test.ts`,
 * `vuex-pinia.integration.test.ts`) already prove the adapter ↔ library
 * contracts under jsdom/node with a mocked fetcher. This spec closes the
 * final gap: a real Chromium page, real network fetches through the Vite
 * CDN endpoint, Cache API storage, and the actual `@reduxjs/toolkit` /
 * `zustand` / `mobx` / `vuex` / `pinia` packages - all five bindings fed by
 * one live `CacheStore` (see `harness.ts` → `window.stateHarness`).
 */

const NS = "state-adapters";

async function setupPage(page: Page) {
  await page.goto("/");
  await page.waitForFunction(() => (window as any).HARNESS_READY === true);
}

function benchUrl(tag: string, opts: { size?: number; delay?: number } = {}): string {
  const params = new URLSearchParams();
  if (opts.size !== undefined) params.set("size", String(opts.size));
  if (opts.delay !== undefined) params.set("delay", String(opts.delay));
  params.set("t", `${Date.now()}-${Math.random().toString(36).slice(2)}`);
  return `/cdn/bench/${tag}?${params.toString()}`;
}

test.describe("state adapters e2e (real libraries, real downloads)", () => {
  test.beforeEach(async ({ page }) => {
    await setupPage(page);
  });

  test("redux toolkit: granular actions land in a real store", async ({ page }) => {
    const url = benchUrl(`${NS}-redux`, { size: 32_768 });
    const result = await page.evaluate(async (u) => {
      const w = window as any;
      const h = w.stateHarness;
      const cache = w.createMediaCache({ name: `${Date.now()}-redux` });
      const cacheStore = h.createCacheStore(cache);

      const seenTypes: string[] = [];
      const reduxStore = h.configureStore({
        reducer: { mediaCache: h.mediaCacheReducer },
        middleware: (getDefault: any) =>
          getDefault({ immutableCheck: false, serializableCheck: false }),
      });
      const unbind = h.createReduxBinding(cacheStore).syncToRedux((action: any) => {
        seenTypes.push(action.type);
        reduxStore.dispatch(action);
      });

      await cache.get(u);
      await new Promise((r) => setTimeout(r, 100)); // queue reconcile tick

      const slice = reduxStore.getState().mediaCache;
      unbind();
      return {
        seenTypes,
        entryUrls: Object.values(slice.entries).map((e: any) => e.url),
        totalRequests: slice.metrics.totalRequests,
        activeCount: slice.activeCount,
      };
    }, url);

    expect(result.seenTypes).toContain("MEDIA_CACHE/DOWNLOAD_COMPLETED");
    expect(result.seenTypes).toContain("MEDIA_CACHE/CACHE_STORED");
    expect(result.entryUrls.some((u: string) => u.includes(`${NS}-redux`))).toBe(true);
    expect(result.totalRequests).toBeGreaterThan(0);
    expect(result.activeCount).toBe(0);
  });

  test("zustand: slice hydrates, live-updates, and preserves foreign slices", async ({
    page,
  }) => {
    const urlA = benchUrl(`${NS}-zustand-a`, { size: 16_384 });
    const urlB = benchUrl(`${NS}-zustand-b`, { size: 16_384 });
    const result = await page.evaluate(
      async ({ a, b }) => {
        const w = window as any;
        const h = w.stateHarness;
        const cache = w.createMediaCache({ name: `${Date.now()}-zustand` });
        const cacheStore = h.createCacheStore(cache);

        const useAppStore = h.zustandCreate((set: any) => ({
          ...h.createZustandSlice(cacheStore)(set),
          unrelated: "untouched",
        }));

        let notifications = 0;
        useAppStore.subscribe(() => { notifications++; });

        await cache.get(a);
        await cache.get(b);
        await new Promise((r) => setTimeout(r, 100));

        const state = useAppStore.getState();
        return {
          notifications,
          entryUrls: Object.values(state.cacheEntries).map((e: any) => e.url),
          unrelated: state.unrelated,
          activeCount: state.cacheActiveCount,
        };
      },
      { a: urlA, b: urlB },
    );

    expect(result.notifications).toBeGreaterThan(0);
    expect(result.entryUrls.some((u: string) => u.includes("zustand-a"))).toBe(true);
    expect(result.entryUrls.some((u: string) => u.includes("zustand-b"))).toBe(true);
    expect(result.unrelated).toBe("untouched");
    expect(result.activeCount).toBe(0);
  });

  test("mobx: observable class syncs and reactions fire", async ({ page }) => {
    const url = benchUrl(`${NS}-mobx`, { size: 16_384 });
    const result = await page.evaluate(async (u) => {
      const w = window as any;
      const h = w.stateHarness;
      const cache = w.createMediaCache({ name: `${Date.now()}-mobx` });
      const cacheStore = h.createCacheStore(cache);

      const snap = cacheStore.getSnapshot();
      const observed = {
        cacheState: snap,
        cacheMetrics: snap.metrics,
        cacheDownloads: snap.downloads,
        cacheEntries: snap.entries,
        cacheQueue: snap.queue,
      };
      h.makeAutoObservable(observed);
      const unbind = h.createMobxBinding(cacheStore).syncToObservable(
        observed,
        h.runInAction,
      );

      const entrySnapshots: string[][] = [];
      const dispose = h.reaction(
        () => Object.values(observed.cacheEntries).map((e: any) => e.url),
        (urls: string[]) => entrySnapshots.push(urls),
      );

      await cache.get(u);
      await new Promise((r) => setTimeout(r, 100));

      dispose();
      unbind();
      return {
        reactions: entrySnapshots.length,
        finalUrls: entrySnapshots[entrySnapshots.length - 1] ?? [],
        totalRequests: observed.cacheMetrics.totalRequests,
      };
    }, url);

    expect(result.reactions).toBeGreaterThan(0);
    expect(result.finalUrls.some((u: string) => u.includes(`${NS}-mobx`))).toBe(true);
    expect(result.totalRequests).toBeGreaterThan(0);
  });

  test("vuex: plugin registers a live mediaCache module on a real store", async ({
    page,
  }) => {
    const url = benchUrl(`${NS}-vuex`, { size: 16_384 });
    const result = await page.evaluate(async (u) => {
      const w = window as any;
      const h = w.stateHarness;
      const cache = w.createMediaCache({ name: `${Date.now()}-vuex` });

      const store = h.vuexCreateStore({
        state: () => ({ ownField: 42 }),
        plugins: [h.createVuexPlugin(cache)],
      });
      const initialEntries = Object.keys(store.state.mediaCache.entries).length;

      await cache.get(u);
      await new Promise((r) => setTimeout(r, 100));

      return {
        initialEntries,
        entryUrls: Object.values(store.state.mediaCache.entries).map((e: any) => e.url),
        totalRequests: store.state.mediaCache.metrics.totalRequests,
        activeCount: store.state.mediaCache.activeCount,
        ownField: store.state.ownField,
      };
    }, url);

    expect(result.initialEntries).toBe(0);
    expect(result.entryUrls.some((u: string) => u.includes(`${NS}-vuex`))).toBe(true);
    expect(result.totalRequests).toBeGreaterThan(0);
    expect(result.activeCount).toBe(0);
    expect(result.ownField).toBe(42);
  });

  test("pinia: defineStore accepts the definition and sync() keeps it live", async ({
    page,
  }) => {
    const url = benchUrl(`${NS}-pinia`, { size: 16_384 });
    const result = await page.evaluate(async (u) => {
      const w = window as any;
      const h = w.stateHarness;
      const cache = w.createMediaCache({ name: `${Date.now()}-pinia` });

      h.setActivePinia(h.createPinia());
      const cacheStoreDef = h.createPiniaCacheStore(cache);
      const useCacheStore = h.defineStore(cacheStoreDef.id, cacheStoreDef);
      const store = useCacheStore();
      const initialTotal = store.totalFiles;

      const stop = cacheStoreDef.sync(store);

      await cache.get(u);
      await new Promise((r) => setTimeout(r, 100));

      const synced = {
        totalFiles: store.totalFiles,
        entryUrls: Object.values(store.entries).map((e: any) => e.url),
        hitRateGetter: store.hitRate === store.metrics.hitRate,
      };

      stop();
      return { initialTotal, ...synced };
    }, url);

    expect(result.initialTotal).toBe(0);
    expect(result.totalFiles).toBe(1);
    expect(result.entryUrls.some((u: string) => u.includes(`${NS}-pinia`))).toBe(true);
    expect(result.hitRateGetter).toBe(true);
  });
});
