import { test, expect, type Page } from "@playwright/test";

/**
 * End-to-end tests for video streaming - the **manifest-driven** serve-and-fill
 * model (Phase 2.4/2.5) - exercised across every storage adapter, mirroring the
 * demo site's adapter dropdown.
 *
 * Two playback paths:
 *  - **SW pull**: a Service Worker intercepts `<video>`/`fetch` Range requests
 *    and serves `206 Partial Content` from a `RangeStore`, filling misses from
 *    the network (serve-and-fill). Requires a *shared persistent* store (OPFS /
 *    IndexedDB / Cache API) - page and worker live in different threads.
 *  - **MSE feed**: no SW; the page warms/caches byte ranges into the adapter and
 *    feeds them to MediaSource. Works with every adapter including in-memory.
 *
 * Serving is manifest-driven: the SW only range-serves a key once the main
 * thread registered a manifest via `cache.stream()`. A bare `<video src>` that
 * was never streamed falls straight through to the network (uncached).
 *
 * Multi-adapter SW routing uses the `?__mc=<id>` tag → the SW routes to the
 * matching instance, each backed by its own store (`e2e-vs-<id>`), exactly as
 * the demo's multi-instance SW does.
 *
 * `/cdn/video/*?size=N` serves deterministic Range-aware content
 * (`byte[i] === i & 0xff`) and logs origin hits at `/__test-request-log`.
 *
 * The user reported transient OPFS "directory is not readable" / access errors
 * in the demo. Every test here asserts a clean console + no uncaught errors via
 * the global afterEach, so any adapter-level instability fails the suite.
 */

const VIDEO_SIZE = 131072; // 128 KB
const NS = "vidstream";

/** Adapters that can back the SW pull path (must be shareable across threads). */
const SW_ADAPTERS = ["opfs", "idb", "cacheapi"] as const;
/** Adapters that can back the MSE feed path (memory is page-local but valid). */
const MSE_ADAPTERS = ["opfs", "idb", "cacheapi", "memory"] as const;

// ---------------------------------------------------------------------------
// Error capture - fail any test that logs a console error or throws uncaught.
// This is what surfaces OPFS/IndexedDB access errors that previously only
// "appeared and eventually disappeared" in the demo.
// ---------------------------------------------------------------------------
const pageErrors = new WeakMap<Page, string[]>();

test.beforeEach(({ page }) => {
  const errs: string[] = [];
  pageErrors.set(page, errs);
  page.on("pageerror", (e) => errs.push(`pageerror: ${e.message}`));
  page.on("console", (m) => {
    if (m.type() === "error") errs.push(`console.error: ${m.text()}`);
  });
});

test.afterEach(({ page }) => {
  const errs = pageErrors.get(page) ?? [];
  expect(errs, `unexpected page errors:\n${errs.join("\n")}`).toEqual([]);
});

async function setupPage(page: Page, { withSW = true }: { withSW?: boolean } = {}) {
  await page.goto("/");
  await page.waitForFunction(() => (window as any).HARNESS_READY === true);
  if (withSW) {
    await page.evaluate(async () => {
      await (window as any).registerSW("/test-sw-video-stream.ts");
    });
    expect(
      await page.evaluate(() => (window as any).isServiceWorkerControlling()),
    ).toBe(true);
  }
}

/**
 * Create a page-side MediaCache backed by `adapterId` (store named
 * `e2e-<scope>-<adapterId>`, matching the SW for scope "vs"), register a
 * streaming manifest for `url`, and warm `prefetchBytes` of the head. The cache
 * + handle are stashed on `window.__vid` for later assertions.
 */
async function streamInPage(
  page: Page,
  url: string,
  opts: {
    adapterId: string;
    scope: string;
    prefetchBytes?: number;
    videoStorageMode?: string;
    chunkSizeBytes?: number;
  },
): Promise<{ serviceWorker: boolean; totalSize: number | null; storageMode: string }> {
  return page.evaluate(
    async ({ url, adapterId, scope, prefetchBytes, videoStorageMode, chunkSizeBytes }) => {
      const w = window as any;
      const makeAdapter = (id: string, sc: string) => {
        const name = `e2e-${sc}-${id}`;
        switch (id) {
          case "idb":
            return new w.IndexedDBStorageAdapter({ dbName: name, storeName: "media" });
          case "cacheapi":
            return new w.CacheApiStorageAdapter({ cacheName: name });
          case "memory":
            return new w.MemoryStorageAdapter();
          case "opfs":
          default:
            return new w.OPFSStorageAdapter({ directoryName: name });
        }
      };
      const cacheKey = new URL(url).pathname; // must match the SW's resolveKey
      const adapter = makeAdapter(adapterId, scope);
      const cacheName = `e2e-${scope}-${adapterId}-page`;
      const cache = new w.MediaCache({ name: cacheName, storage: adapter });
      const streamOpts: Record<string, unknown> = { cacheKey: cacheKey, prefetchBytes };
      if (videoStorageMode) streamOpts.videoStorageMode = videoStorageMode;
      if (chunkSizeBytes) streamOpts.chunkSizeBytes = chunkSizeBytes;
      const handle = cache.stream(url, streamOpts);
      await handle.ready;
      await handle.prefetched;
      w.__vid = { cache, handle, cacheKey, adapter, cacheName };
      return {
        serviceWorker: handle.serviceWorker,
        totalSize: handle.totalSize,
        storageMode: handle.videoStorageMode,
      };
    },
    {
      url,
      adapterId: opts.adapterId,
      scope: opts.scope,
      prefetchBytes: opts.prefetchBytes ?? 0,
      videoStorageMode: opts.videoStorageMode ?? null,
      chunkSizeBytes: opts.chunkSizeBytes ?? null,
    },
  );
}

/** Read the persisted RangeStore manifest mode via the stashed adapter. */
async function manifestMode(page: Page): Promise<string | undefined> {
  return page.evaluate(async () => {
    const w = window as any;
    // Range writes are namespaced with the cache name (`${ns}::`).
    const buf: ArrayBuffer | null = await w.__vid.adapter.read(
      `${w.__vid.cacheName}::${w.__vid.cacheKey}:rangemap`,
    );
    if (!buf) return undefined;
    return JSON.parse(new TextDecoder().decode(buf)).mode;
  });
}

/** Buffered ranges as seen by the page handle. */
async function bufferedRanges(page: Page): Promise<Array<{ fromBytes: number; toBytes: number }>> {
  return page.evaluate(async () => (window as any).__vid.handle.getBufferedRanges());
}

/** Read bytes [fromBytes, toBytes) back through the streaming session (page-side). */
async function readBack(page: Page, fromBytes: number, toBytes: number): Promise<number[] | null> {
  return page.evaluate(
    async ({ fromBytes, toBytes }) => {
      const buf = await (window as any).__vid.handle.session.readRange(fromBytes, toBytes);
      return buf ? Array.from(new Uint8Array(buf as ArrayBuffer)) : null;
    },
    { fromBytes, toBytes },
  );
}

/** Force the streaming session to cache [fromBytes, toBytes) (MSE feed path). */
async function requestRangeInPage(page: Page, fromBytes: number, toBytes: number): Promise<void> {
  await page.evaluate(
    async ({ fromBytes, toBytes }) => {
      await (window as any).__vid.handle.session.requestRange(fromBytes, toBytes);
    },
    { fromBytes, toBytes },
  );
}

/** Fetch a URL (optionally with a Range header) from the page context. */
async function fetchInPage(
  page: Page,
  url: string,
  rangeHeader?: string,
): Promise<{ status: number; headers: Record<string, string>; body: number[] }> {
  return page.evaluate(
    async ({ url, rangeHeader }) => {
      const init: RequestInit = {};
      if (rangeHeader) init.headers = { Range: rangeHeader };
      const resp = await fetch(url, init);
      const buf = await resp.arrayBuffer();
      const headers: Record<string, string> = {};
      resp.headers.forEach((v: string, k: string) => (headers[k] = v));
      return { status: resp.status, headers, body: Array.from(new Uint8Array(buf)) };
    },
    { url, rangeHeader },
  );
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
  return (log as Array<{ url: string }>).filter((e) => e.url.includes(urlPart)).length;
}

function videoUrl(origin: string, name: string): string {
  return `${origin}/cdn/video/${name}.mp4?size=${VIDEO_SIZE}`;
}

/** Append the multi-instance routing tag so the SW serves from `id`'s store. */
function withMc(url: string, id: string): string {
  return url + (url.includes("?") ? "&" : "?") + `__mc=${id}`;
}

// ===========================================================================
// SW pull path - one matrix per shareable storage adapter
// ===========================================================================
for (const adapterId of SW_ADAPTERS) {
  test.describe(`SW serve-and-fill - ${adapterId}`, () => {
    test(`[${adapterId}] warmed range is served from cache with correct headers, zero network`, async ({ page }) => {
      await setupPage(page);
      const origin = await page.evaluate(() => location.origin);
      const url = videoUrl(origin, `${adapterId}-warmserve`);

      const { serviceWorker, totalSize } = await streamInPage(page, url, {
        adapterId,
        scope: "vs",
        prefetchBytes: 4096,
      });
      expect(serviceWorker).toBe(true);
      expect(totalSize).toBe(VIDEO_SIZE);

      await resetLog(page);
      const result = await fetchInPage(page, withMc(url, adapterId), "bytes=1000-2999");

      expect(result.status).toBe(206);
      expect(result.body.length).toBe(2000);
      expect(result.body[0]).toBe(1000 & 0xff);
      expect(result.headers["content-range"]).toBe(`bytes 1000-2999/${VIDEO_SIZE}`);
      expect(result.headers["content-length"]).toBe("2000");
      expect(result.headers["content-type"]).toBe("video/mp4");
      expect(result.headers["accept-ranges"]).toBe("bytes");
      expect(await originHits(page, `/cdn/video/${adapterId}-warmserve.mp4`)).toBe(0);
    });

    test(`[${adapterId}] serve-and-fill: an uncached range hits the network once, then is cached`, async ({ page }) => {
      await setupPage(page);
      const origin = await page.evaluate(() => location.origin);
      const url = videoUrl(origin, `${adapterId}-fill`);

      await streamInPage(page, url, { adapterId, scope: "vs", prefetchBytes: 0 });

      await resetLog(page);
      const miss = await fetchInPage(page, withMc(url, adapterId), "bytes=50000-50999");
      expect(miss.status).toBe(206);
      expect(miss.body.length).toBe(1000);
      expect(miss.body[0]).toBe(50000 & 0xff);
      expect(await originHits(page, `/cdn/video/${adapterId}-fill.mp4`)).toBe(1);

      await resetLog(page);
      const hit = await fetchInPage(page, withMc(url, adapterId), "bytes=50000-50999");
      expect(hit.status).toBe(206);
      expect(hit.body.length).toBe(1000);
      expect(await originHits(page, `/cdn/video/${adapterId}-fill.mp4`)).toBe(0);
    });

    test(`[${adapterId}] handle.getBufferedRanges reflects SW-filled ranges`, async ({ page }) => {
      await setupPage(page);
      const origin = await page.evaluate(() => location.origin);
      const url = videoUrl(origin, `${adapterId}-buffered`);

      await streamInPage(page, url, { adapterId, scope: "vs", prefetchBytes: 0 });

      await fetchInPage(page, withMc(url, adapterId), "bytes=0-999");
      await fetchInPage(page, withMc(url, adapterId), "bytes=5000-5999");
      await page.waitForTimeout(200);

      const ranges = await bufferedRanges(page);
      const covers = (fromBytes: number, toBytes: number) =>
        ranges.some((r) => r.fromBytes <= fromBytes && r.toBytes >= toBytes);
      expect(covers(0, 1000)).toBe(true);
      expect(covers(5000, 6000)).toBe(true);
    });

    test(`[${adapterId}] warmed range survives reload with zero network`, async ({ page }) => {
      await setupPage(page);
      const origin = await page.evaluate(() => location.origin);
      const url = videoUrl(origin, `${adapterId}-persist`);

      await streamInPage(page, url, { adapterId, scope: "vs", prefetchBytes: 4096 });

      await page.reload();
      await page.waitForFunction(() => (window as any).HARNESS_READY === true);
      expect(
        await page.evaluate(() => (window as any).isServiceWorkerControlling()),
      ).toBe(true);

      await resetLog(page);
      const result = await fetchInPage(page, withMc(url, adapterId), "bytes=0-1023");
      expect(result.status).toBe(206);
      expect(result.body.length).toBe(1024);
      expect(await originHits(page, `/cdn/video/${adapterId}-persist.mp4`)).toBe(0);
    });
  });
}

// ===========================================================================
// MSE feed path - one matrix per storage adapter (incl. in-memory)
// ===========================================================================
for (const adapterId of MSE_ADAPTERS) {
  test.describe(`MSE warm & cache - ${adapterId}`, () => {
    test(`[${adapterId}] no SW → MSE path; warm caches the head with correct bytes`, async ({ page }) => {
      // No SW registered: cache.stream auto-selects the MSE feed path.
      await setupPage(page, { withSW: false });
      const origin = await page.evaluate(() => location.origin);
      const url = videoUrl(origin, `${adapterId}-mse-head`);

      const { serviceWorker, totalSize } = await streamInPage(page, url, {
        adapterId,
        scope: "mse",
        prefetchBytes: 4096,
      });
      expect(serviceWorker).toBe(false);
      expect(totalSize).toBe(VIDEO_SIZE);

      const ranges = await bufferedRanges(page);
      expect(ranges.some((r) => r.fromBytes <= 0 && r.toBytes >= 4096)).toBe(true);

      const bytes = await readBack(page, 0, 256);
      expect(bytes).not.toBeNull();
      expect(bytes!.length).toBe(256);
      expect(bytes![0]).toBe(0);
      expect(bytes![255]).toBe(255);
    });

    test(`[${adapterId}] requestRange caches an arbitrary region (data integrity)`, async ({ page }) => {
      await setupPage(page, { withSW: false });
      const origin = await page.evaluate(() => location.origin);
      const url = videoUrl(origin, `${adapterId}-mse-seek`);

      await streamInPage(page, url, { adapterId, scope: "mse", prefetchBytes: 0 });

      // Simulate a seek into the middle of the file.
      await requestRangeInPage(page, 60000, 61000);

      const ranges = await bufferedRanges(page);
      expect(ranges.some((r) => r.fromBytes <= 60000 && r.toBytes >= 61000)).toBe(true);

      const bytes = await readBack(page, 60000, 60010);
      expect(bytes).not.toBeNull();
      expect(bytes!.length).toBe(10);
      expect(bytes![0]).toBe(60000 & 0xff);
      expect(bytes![9]).toBe(60009 & 0xff);
    });
  });
}

// ===========================================================================
// Storage-shape matrix - whole / chunk across adapters
//
// Callers ask for a *shape* - one whole video or a chunked one - and the store
// picks the physical layout that shape needs from what the adapter can do:
//
//   whole + random access (OPFS, Memory) → sparse    (one growable file)
//   chunk + random access                → segmented (fixed-size blobs)
//   either, without random access        → chunked   (a blob per written range)
//
// So "whole" is the only request that can be refused, and it degrades rather
// than throwing. We assert the shape the handle reports, the physical mode the
// manifest records, and byte-level integrity for each combination.
// ===========================================================================
const STORAGE_SHAPES = ["whole", "chunk"] as const;
/** Adapters with random-access writeAt() - "whole" survives only on these. */
const RANDOM_ACCESS = new Set(["opfs", "memory"]);

for (const adapterId of MSE_ADAPTERS) {
  for (const requested of STORAGE_SHAPES) {
    const randomAccess = RANDOM_ACCESS.has(adapterId);
    const expectedShape = requested === "whole" && !randomAccess ? "chunk" : requested;
    const expectedPhysical = !randomAccess
      ? "chunked"
      : requested === "whole"
        ? "sparse"
        : "segmented";
    const fellBack = expectedShape !== requested;

    test.describe(`storage shape ${requested} - ${adapterId}`, () => {
      test(`[${adapterId}] ${requested} → effective ${expectedShape} (${expectedPhysical})${
        fellBack ? " (fallback)" : ""
      }, data integrity holds`, async ({ page }) => {
        await setupPage(page, { withSW: false });
        const origin = await page.evaluate(() => location.origin);
        const url = videoUrl(origin, `${adapterId}-${requested}`);

        const { storageMode, totalSize } = await streamInPage(page, url, {
          adapterId,
          scope: `mode-${requested}`,
          videoStorageMode: requested,
          // Small chunks so a 128 KB file spans several segmented blobs.
          chunkSizeBytes: 16 * 1024,
          prefetchBytes: 40 * 1024,
        });

        // The handle reports the *resolved* shape.
        expect(storageMode).toBe(expectedShape);
        expect(totalSize).toBe(VIDEO_SIZE);
        // The persisted manifest is self-describing and records the physical
        // layout that shape resolved to.
        expect(await manifestMode(page)).toBe(expectedPhysical);

        // Bytes round-trip regardless of physical shape.
        const head = await readBack(page, 0, 256);
        expect(head).not.toBeNull();
        expect(head![0]).toBe(0);
        expect(head![255]).toBe(255);

        // A range straddling a segment boundary (16 KB units) reads correctly.
        await requestRangeInPage(page, 16000, 16500);
        const cross = await readBack(page, 16380, 16390);
        expect(cross).not.toBeNull();
        expect(cross![0]).toBe(16380 & 0xff);
        expect(cross![9]).toBe(16389 & 0xff);
      });
    });
  }
}

// ===========================================================================
// Shared behaviors (top-level OPFS, no __mc routing)
// ===========================================================================
test.describe("Video streaming - shared behaviors", () => {
  test("cold <video src> with no manifest falls through to network and is NOT cached", async ({ page }) => {
    await setupPage(page);
    const origin = await page.evaluate(() => location.origin);
    // Note: cache.stream() is intentionally NOT called for this key.
    const url = videoUrl(origin, "uncached-cold");

    await resetLog(page);
    const first = await fetchInPage(page, url, "bytes=0-1023");
    expect(first.status).toBe(206);
    expect(first.body.length).toBe(1024);
    expect(await originHits(page, "/cdn/video/uncached-cold.mp4")).toBe(1);

    await resetLog(page);
    const second = await fetchInPage(page, url, "bytes=0-1023");
    expect(second.status).toBe(206);
    expect(await originHits(page, "/cdn/video/uncached-cold.mp4")).toBe(1);
  });

  test("two streamed videos (different adapters) do not interfere", async ({ page }) => {
    await setupPage(page);
    const origin = await page.evaluate(() => location.origin);
    const url1 = `${origin}/cdn/video/multi1.mp4?size=8192`;
    const url2 = `${origin}/cdn/video/multi2.mp4?size=4096`;

    await page.evaluate(
      async ({ url1, url2 }) => {
        const w = window as any;
        const c1 = new w.MediaCache({
          name: "e2e-vs-opfs-multi1",
          storage: new w.OPFSStorageAdapter({ directoryName: "e2e-vs-opfs" }),
        });
        const c2 = new w.MediaCache({
          name: "e2e-vs-idb-multi2",
          storage: new w.IndexedDBStorageAdapter({ dbName: "e2e-vs-idb", storeName: "media" }),
        });
        const h1 = c1.stream(url1, { cacheKey: new URL(url1).pathname, prefetchBytes: 2048 });
        const h2 = c2.stream(url2, { cacheKey: new URL(url2).pathname, prefetchBytes: 2048 });
        await Promise.all([h1.ready, h2.ready, h1.prefetched, h2.prefetched]);
      },
      { url1, url2 },
    );

    await resetLog(page);
    const r1 = await fetchInPage(page, withMc(url1, "opfs"), "bytes=0-1023");
    const r2 = await fetchInPage(page, withMc(url2, "idb"), "bytes=0-511");
    expect(r1.status).toBe(206);
    expect(r1.body[0]).toBe(0);
    expect(r2.status).toBe(206);
    expect(r2.body[0]).toBe(0);
    expect(await originHits(page, "/cdn/video/multi1.mp4")).toBe(0);
    expect(await originHits(page, "/cdn/video/multi2.mp4")).toBe(0);
  });
});

// ===========================================================================
// MSE vs SW auto-select
// ===========================================================================
test.describe("Video streaming - MSE vs SW auto-select", () => {
  test("with no SW, cache.stream auto-selects the MSE path (serviceWorker=false)", async ({ page }) => {
    await setupPage(page, { withSW: false });
    expect(
      await page.evaluate(() => (window as any).isServiceWorkerControlling()),
    ).toBe(false);

    const origin = await page.evaluate(() => location.origin);
    const { serviceWorker } = await streamInPage(page, videoUrl(origin, "noSW"), {
      adapterId: "opfs",
      scope: "vs",
    });
    expect(serviceWorker).toBe(false);
  });

  test("with a SW, the same call auto-selects the SW pull path (serviceWorker=true)", async ({ page }) => {
    await setupPage(page);
    const origin = await page.evaluate(() => location.origin);
    const { serviceWorker } = await streamInPage(page, videoUrl(origin, "withSW"), {
      adapterId: "opfs",
      scope: "vs",
    });
    expect(serviceWorker).toBe(true);
  });
});
