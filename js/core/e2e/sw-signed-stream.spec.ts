import { test, expect, type Page } from "@playwright/test";

/**
 * E2E for **custom cache keys + signed-URL resolvers on the streaming path**
 * (RangeManifest), across both playback paths and every resolver tier.
 *
 * Page (MSE) path - resolvers run on the main thread:
 *   - item-level resolver (`cache.stream({ resolveSignedUrl })`)
 *   - cache-level resolver (`new MediaCache({ resolveSignedUrl })`)
 *   - custom cache key (`cache.stream(url, { cacheKey })`) tags `handle.src`
 *   - 403 → re-resolve → recover
 *
 * SW (serve-and-fill) path - resolvers run in the worker / via the page bridge:
 *   - custom cache key routed through the SW (`__mck`)
 *   - URL-less signed stream served from the page-persisted manifest URL
 *   - Tier 1: SW per-key static map (`resolveSignedUrlByCacheKey`)
 *   - Tier 3a: SW cache-level resolver, dynamic key (`resolveSignedUrl`)
 *   - Tier 2: client round-trip (postMessage), item-scoped page resolver
 *   - Tier 3b: client round-trip (postMessage), cache-level page resolver
 *
 * `/cdn/svideo/<name>.mp4?size=N&token=X` is range-aware (byte[i] === i & 0xff)
 * but 403s without a valid token; the token in the request log identifies which
 * resolver tier minted the URL. SW resolver tiers are exercised with a *seeded*
 * manifest (totalSize, no bytes) so every served range is a network fill forced
 * through the resolver chain.
 */

const VIDEO_SIZE = 131072; // 128 KB
const NS = "sstream";

// ── Error capture - surface OPFS/IDB access errors as test failures. ────────
const pageErrors = new WeakMap<Page, string[]>();
test.beforeEach(({ page }) => {
  const errs: string[] = [];
  pageErrors.set(page, errs);
  page.on("pageerror", (e) => errs.push(`pageerror: ${e.message}`));
  page.on("console", (m) => {
    if (m.type() !== "error") return;
    const text = m.text();
    // Intentional 403s (expired signatures) surface as browser-level
    // "Failed to load resource" noise - they are part of the flow under test,
    // not app errors. We still catch OPFS/IDB access errors (different message).
    if (text.includes("Failed to load resource")) return;
    errs.push(`console.error: ${text}`);
  });
});
test.afterEach(({ page }) => {
  const errs = pageErrors.get(page) ?? [];
  expect(errs, `unexpected page errors:\n${errs.join("\n")}`).toEqual([]);
});

// ── Shared helpers ──────────────────────────────────────────────────────────
async function gotoHarness(page: Page): Promise<void> {
  await page.goto("/");
  await page.waitForFunction(() => (window as any).HARNESS_READY === true);
}

async function registerSignedSW(page: Page): Promise<void> {
  await page.evaluate(async () => {
    await (window as any).registerSW("/test-sw-signed-stream.ts");
  });
  expect(
    await page.evaluate(() => (window as any).isServiceWorkerControlling()),
  ).toBe(true);
}

async function resetLog(page: Page): Promise<void> {
  await page.evaluate(
    (ns) => fetch(`/__test-request-log?ns=${ns}`, { method: "DELETE" }),
    NS,
  );
}

async function originHits(page: Page, urlPart: string): Promise<number> {
  const log = await page.evaluate(
    (ns) => fetch(`/__test-request-log?ns=${ns}`).then((r) => r.json()),
    NS,
  );
  return (log as Array<{ url: string }>).filter((e) => e.url.includes(urlPart))
    .length;
}

async function fetchRange(
  page: Page,
  url: string,
  rangeHeader: string,
): Promise<{ status: number; headers: Record<string, string>; body: number[] }> {
  return page.evaluate(
    async ({ url, rangeHeader }) => {
      const resp = await fetch(url, { headers: { Range: rangeHeader } });
      const buf = await resp.arrayBuffer();
      const headers: Record<string, string> = {};
      resp.headers.forEach((v: string, k: string) => (headers[k] = v));
      return { status: resp.status, headers, body: Array.from(new Uint8Array(buf)) };
    },
    { url, rangeHeader },
  );
}

/** Append the multi-instance routing tag so the SW serves from `id`'s store. */
function withMc(url: string, id: string): string {
  return url + (url.includes("?") ? "&" : "?") + `__mc=${id}`;
}

// ===========================================================================
// MSE (page) path - resolvers run on the main thread
// ===========================================================================
test.describe("Streaming signed URLs - MSE path", () => {
  test.beforeEach(async ({ page }) => {
    await gotoHarness(page);
    // No SW: cache.stream auto-selects the page/MSE feed path.
    expect(
      await page.evaluate(() => (window as any).isServiceWorkerControlling()),
    ).toBe(false);
  });

  test("item-level resolver: URL-less stream resolves once, persists scope=item", async ({
    page,
  }) => {
    await resetLog(page);
    const res = await page.evaluate(async (size) => {
      const w = window as any;
      const storage = new w.MemoryStorageAdapter();
      const cacheName = `ss-mse-item-${Date.now()}`;
      const cache = new w.MediaCache({ name: cacheName, storage });
      let calls = 0;
      const handle = cache.stream({
        cacheKey: "vid:mse-item",
        prefetchBytes: 8192,
        resolveSignedUrl: async () => {
          calls++;
          return {
            url: `${location.origin}/cdn/svideo/mse-item.mp4?size=${size}&token=valid-mseitem`,
            expiresAt: Date.now() + 3_600_000,
          };
        },
      });
      await handle.ready;
      await handle.prefetched;
      const buf = await storage.read(`${cacheName}::vid:mse-item:rangemap`);
      const manifest = buf ? JSON.parse(new TextDecoder().decode(buf)) : null;
      const head = await handle.session.readRange(0, 4);
      const out = {
        src: handle.src,
        serviceWorker: handle.serviceWorker,
        calls,
        signedUrl: manifest?.signedUrl as string | undefined,
        scope: manifest?.resolverScope as string | undefined,
        head: head ? Array.from(new Uint8Array(head as ArrayBuffer)) : null,
      };
      cache.destroy();
      return out;
    }, VIDEO_SIZE);

    expect(res.serviceWorker).toBe(false);
    expect(res.src).toBe("/__mc-stream?__mck=vid%3Amse-item");
    expect(res.calls).toBe(1); // resolved once, reused for probe + prefetch
    expect(res.signedUrl).toContain("token=valid-mseitem");
    expect(res.scope).toBe("item");
    expect(res.head?.[0]).toBe(0);
    expect(res.head?.[3]).toBe(3);

    const hits = await originHits(page, "token=valid-mseitem");
    expect(hits).toBeGreaterThanOrEqual(1);
    // Every signed request used the item token (no other tier fired).
    expect(await originHits(page, "/cdn/svideo/")).toBe(hits);
  });

  test("cache-level resolver: URL-less stream persists scope=cache", async ({ page }) => {
    await resetLog(page);
    const res = await page.evaluate(async (size) => {
      const w = window as any;
      const storage = new w.MemoryStorageAdapter();
      let calls = 0;
      const cacheName = `ss-mse-cfg-${Date.now()}`;
      const cache = new w.MediaCache({
        name: cacheName,
        storage,
        resolveSignedUrl: async (cacheKey: string) => {
          calls++;
          const name = cacheKey.split(":").pop();
          return {
            url: `${location.origin}/cdn/svideo/${name}.mp4?size=${size}&token=valid-msecfg`,
            expiresAt: Date.now() + 3_600_000,
          };
        },
      });
      const handle = cache.stream({ cacheKey: "vid:msecfg", prefetchBytes: 4096 });
      await handle.ready;
      await handle.prefetched;
      const buf = await storage.read(`${cacheName}::vid:msecfg:rangemap`);
      const manifest = buf ? JSON.parse(new TextDecoder().decode(buf)) : null;
      const out = {
        calls,
        signedUrl: manifest?.signedUrl as string | undefined,
        scope: manifest?.resolverScope as string | undefined,
      };
      cache.destroy();
      return out;
    }, VIDEO_SIZE);

    expect(res.calls).toBe(1);
    expect(res.signedUrl).toContain("token=valid-msecfg");
    expect(res.scope).toBe("cache");
    expect(await originHits(page, "token=valid-msecfg")).toBeGreaterThanOrEqual(1);
  });

  test("custom cache key (plain URL) tags handle.src and stores under the key", async ({
    page,
  }) => {
    const res = await page.evaluate(async (size) => {
      const w = window as any;
      const storage = new w.MemoryStorageAdapter();
      const cacheName = `ss-mse-key-${Date.now()}`;
      const cache = new w.MediaCache({ name: cacheName, storage });
      const url = `${location.origin}/cdn/video/mse-custom.mp4?size=${size}`;
      const handle = cache.stream(url, { cacheKey: "vid:mse-custom", prefetchBytes: 4096 });
      await handle.ready;
      await handle.prefetched;
      const buf = await storage.read(`${cacheName}::vid:mse-custom:rangemap`);
      const manifest = buf ? JSON.parse(new TextDecoder().decode(buf)) : null;
      const head = await handle.session.readRange(0, 4);
      const out = {
        cacheKey: handle.cacheKey,
        src: handle.src,
        totalSize: manifest?.totalSize as number | undefined,
        head: head ? Array.from(new Uint8Array(head as ArrayBuffer)) : null,
      };
      cache.destroy();
      return out;
    }, VIDEO_SIZE);

    expect(res.cacheKey).toBe("vid:mse-custom");
    expect(res.src).toContain("/cdn/video/mse-custom.mp4");
    expect(res.src).toContain("__mck=vid%3Amse-custom");
    expect(res.totalSize).toBe(VIDEO_SIZE);
    expect(res.head?.[0]).toBe(0);
  });

  test("403 (expired signature) triggers re-resolution and recovers", async ({ page }) => {
    await resetLog(page);
    const res = await page.evaluate(async (size) => {
      const w = window as any;
      const storage = new w.MemoryStorageAdapter();
      const cache = new w.MediaCache({ name: `ss-mse-403-${Date.now()}`, storage });
      let calls = 0;
      const handle = cache.stream({
        cacheKey: "vid:mse-403",
        prefetchBytes: 4096,
        resolveSignedUrl: async () => {
          calls++;
          const token = calls === 1 ? "expired" : "valid-fresh";
          return {
            url: `${location.origin}/cdn/svideo/mse-403.mp4?size=${size}&token=${token}`,
            expiresAt: Date.now() + 3_600_000,
          };
        },
      });
      await handle.ready;
      const head = await handle.session.readRange(0, 2);
      const out = {
        calls,
        head: head ? Array.from(new Uint8Array(head as ArrayBuffer)) : null,
      };
      cache.destroy();
      return out;
    }, VIDEO_SIZE);

    expect(res.calls).toBe(2); // first mint 403s, second recovers
    expect(res.head?.[0]).toBe(0);
    expect(await originHits(page, "token=expired")).toBeGreaterThanOrEqual(1);
    expect(await originHits(page, "token=valid-fresh")).toBeGreaterThanOrEqual(1);
  });
});

// ===========================================================================
// SW path - custom key + URL-less signed stream
// ===========================================================================
test.describe("Streaming signed URLs - SW serve-and-fill", () => {
  test.beforeEach(async ({ page }) => {
    await gotoHarness(page);
    await registerSignedSW(page);
  });

  test("custom cache key routes through the SW (__mck), warmed range served with zero network", async ({
    page,
  }) => {
    const origin = await page.evaluate(() => location.origin);
    const url = `${origin}/cdn/video/sw-custom.mp4?size=${VIDEO_SIZE}`;

    const src = await page.evaluate(async (url) => {
      const w = window as any;
      const cache = new w.MediaCache({
        name: "e2e-ss-persist-page",
        storage: new w.OPFSStorageAdapter({ directoryName: "e2e-ss-persist" }),
      });
      const handle = cache.stream(url, { cacheKey: "vid:sw-custom", prefetchBytes: 4096 });
      await handle.ready;
      await handle.prefetched;
      return handle.src as string;
    }, url);

    expect(src).toContain("__mck=vid%3Asw-custom");

    await resetLog(page);
    const r = await fetchRange(page, withMc(src, "persist"), "bytes=1000-1999");
    expect(r.status).toBe(206);
    expect(r.body.length).toBe(1000);
    expect(r.body[0]).toBe(1000 & 0xff);
    expect(r.headers["content-range"]).toBe(`bytes 1000-1999/${VIDEO_SIZE}`);
    // Warmed by the page → SW serves from cache, never the origin.
    expect(await originHits(page, "/cdn/video/sw-custom.mp4")).toBe(0);
  });

  test("URL-less signed stream: SW serves an uncached range from the page-persisted URL", async ({
    page,
  }) => {
    const src = await page.evaluate(async (size) => {
      const w = window as any;
      const cache = new w.MediaCache({
        name: "e2e-ss-persist-page2",
        storage: new w.OPFSStorageAdapter({ directoryName: "e2e-ss-persist" }),
      });
      const handle = cache.stream({
        cacheKey: "vid:persist",
        prefetchBytes: 4096,
        resolveSignedUrl: async () => ({
          url: `${location.origin}/cdn/svideo/persist.mp4?size=${size}&token=valid-pageprobe`,
          expiresAt: Date.now() + 3_600_000,
        }),
      });
      await handle.ready;
      await handle.prefetched;
      return handle.src as string;
    }, VIDEO_SIZE);

    expect(src).toBe("/__mc-stream?__mck=vid%3Apersist");

    // An uncached range (beyond the 4 KB head) → SW fills it via the persisted URL.
    await resetLog(page);
    const miss = await fetchRange(page, withMc(src, "persist"), "bytes=50000-50999");
    expect(miss.status).toBe(206);
    expect(miss.body[0]).toBe(50000 & 0xff);
    expect(await originHits(page, "token=valid-pageprobe")).toBe(1);

    // Re-request → served from cache, no further origin hit.
    await resetLog(page);
    const hit = await fetchRange(page, withMc(src, "persist"), "bytes=50000-50999");
    expect(hit.status).toBe(206);
    expect(await originHits(page, "/cdn/svideo/persist.mp4")).toBe(0);
  });
});

// ===========================================================================
// SW resolver tiers (seeded manifest → every served range is a forced fill)
// ===========================================================================
test.describe("Streaming signed URLs - SW resolver tiers", () => {
  test.beforeEach(async ({ page }) => {
    await gotoHarness(page);
    await registerSignedSW(page);
  });

  test("Tier 1 - SW per-key static map (resolveSignedUrlByKey)", async ({ page }) => {
    await page.evaluate(
      (size) => (window as any).seedRangeManifest("e2e-ss-bykey", "vid:bykey", { totalSize: size }),
      VIDEO_SIZE,
    );

    await resetLog(page);
    const r = await fetchRange(page, "/__mc-stream?__mck=vid%3Abykey&__mc=bykey", "bytes=0-999");
    expect(r.status).toBe(206);
    expect(r.body[0]).toBe(0);
    expect(await originHits(page, "token=valid-bykey")).toBe(1);

    await resetLog(page);
    const r2 = await fetchRange(page, "/__mc-stream?__mck=vid%3Abykey&__mc=bykey", "bytes=0-999");
    expect(r2.status).toBe(206);
    expect(await originHits(page, "/cdn/svideo/bykey.mp4")).toBe(0);
  });

  test("Tier 3a - SW cache-level resolver, dynamic key (resolveSignedUrl)", async ({ page }) => {
    await page.evaluate(
      (size) =>
        (window as any).seedRangeManifest("e2e-ss-swcfg", "vid:swcfg", {
          totalSize: size,
          resolverScope: "cache",
        }),
      VIDEO_SIZE,
    );

    await resetLog(page);
    const r = await fetchRange(page, "/__mc-stream?__mck=vid%3Aswcfg&__mc=swcfg", "bytes=0-999");
    expect(r.status).toBe(206);
    expect(r.body[0]).toBe(0);
    expect(await originHits(page, "/cdn/svideo/swcfg.mp4?")).toBe(1);
    expect(await originHits(page, "token=valid-swcfg")).toBe(1);
  });

  test("Tier 2 - client round-trip (postMessage), item-scoped page resolver", async ({ page }) => {
    await page.evaluate((size) => {
      const w = window as any;
      const cache = new w.MediaCache({
        name: "e2e-ss-pm-item",
        storage: new w.OPFSStorageAdapter({ directoryName: "e2e-ss-pm" }),
      });
      w.__pmCalls = 0;
      cache._registerSignedUrlResolver("vid:pmitem", async () => {
        w.__pmCalls++;
        return {
          url: `${location.origin}/cdn/svideo/pmitem.mp4?size=${size}&token=valid-pageitem`,
          expiresAt: Date.now() + 3_600_000,
        };
      });
      w.connectSignedUrlBridge(cache);
      w.__cache = cache;
    }, VIDEO_SIZE);

    await page.evaluate(
      (size) =>
        (window as any).seedRangeManifest("e2e-ss-pm", "vid:pmitem", {
          totalSize: size,
          resolverScope: "item",
        }),
      VIDEO_SIZE,
    );

    await resetLog(page);
    const r = await fetchRange(page, "/__mc-stream?__mck=vid%3Apmitem&__mc=pm", "bytes=0-999");
    expect(r.status).toBe(206);
    expect(r.body[0]).toBe(0);
    expect(await originHits(page, "token=valid-pageitem")).toBe(1);
    expect(await page.evaluate(() => (window as any).__pmCalls)).toBeGreaterThanOrEqual(1);
  });

  test("Tier 3b - client round-trip (postMessage), cache-level page resolver", async ({ page }) => {
    await page.evaluate((size) => {
      const w = window as any;
      w.__pmCalls = 0;
      const cache = new w.MediaCache({
        name: "e2e-ss-pm-cache",
        storage: new w.OPFSStorageAdapter({ directoryName: "e2e-ss-pm" }),
        resolveSignedUrl: async (cacheKey: string) => {
          w.__pmCalls++;
          const name = cacheKey.split(":").pop();
          return {
            url: `${location.origin}/cdn/svideo/${name}.mp4?size=${size}&token=valid-pagecache`,
            expiresAt: Date.now() + 3_600_000,
          };
        },
      });
      w.connectSignedUrlBridge(cache);
      w.__cache = cache;
    }, VIDEO_SIZE);

    await page.evaluate(
      (size) =>
        (window as any).seedRangeManifest("e2e-ss-pm", "vid:pmcache", {
          totalSize: size,
          resolverScope: "cache",
        }),
      VIDEO_SIZE,
    );

    await resetLog(page);
    const r = await fetchRange(page, "/__mc-stream?__mck=vid%3Apmcache&__mc=pm", "bytes=0-999");
    expect(r.status).toBe(206);
    expect(r.body[0]).toBe(0);
    expect(await originHits(page, "token=valid-pagecache")).toBe(1);
    expect(await page.evaluate(() => (window as any).__pmCalls)).toBeGreaterThanOrEqual(1);
  });
});
