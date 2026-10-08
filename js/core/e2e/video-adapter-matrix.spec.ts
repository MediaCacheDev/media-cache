import { test, expect, type Page } from "@playwright/test";
import { execSync } from "child_process";
import * as fs from "fs";
import * as path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * V8 - Storage adapter matrix (video-e2e-test-plan.md, group V8, web side).
 *
 * The CORE video subset - { V1.1 cold play, V1.2 warm replay, V1.3 offline
 * replay, V1.7 cold seek, V6.1 range get byte-exact, V7.1 chunk eviction } -
 * parameterised over OPFS / IndexedDB / Cache API, on both playback paths:
 *
 *  - MSE feed (no SW): real `<video>` + `cache.stream({ mimeType }).attach()`,
 *    combined cold → hard reload (V8.6 index round-trip) → warm (0 requests)
 *    → offline; requested `videoStorageMode: "sparse"` everywhere - OPFS keeps
 *    it (V8.1), IDB / Cache API fall back to `chunked` (V8.2/V8.3) - with the
 *    persisted manifest mode asserted per adapter.
 *  - SW serve-and-fill (test-sw-video-adapters.ts): plain `<video src>` tagged
 *    `?__mc=<id>`, one SW instance per adapter over the shared store
 *    (`e2e-v8-<id>`), cold → warm (0 origin requests) → offline.
 *
 * V8.4 runs Memory on MSE only and proves the SW path falls through to the
 * network cleanly (played, but not served from cache). V8.7 plays the same
 * HLS playlist through OPFS and Cache API caches and asserts identical
 * composite member lists.
 *
 * Real fixtures (ffmpeg) come from /cdn/media/*; byte-exactness cases use the
 * deterministic /cdn/video/*?size=N route (`byte[i] === i & 0xff`). Origin
 * traffic is asserted via /__test-request-log.
 */

const MEDIA_DIR = path.resolve(__dirname, "../../../test-server/media");
const NS = "v8matrix";

if (!fs.existsSync(path.join(MEDIA_DIR, "manifest.json"))) {
  execSync(path.resolve(__dirname, "../../../scripts/generate_test_media.sh"), {
    stdio: "inherit",
  });
}
const FIXTURES: Record<
  string,
  { bytes: number; durationSec?: number; mimeCodec?: string }
> = JSON.parse(fs.readFileSync(path.join(MEDIA_DIR, "manifest.json"), "utf8"));

const FASTSTART = "testvideo-faststart.mp4";
const LONG = "testvideo-long.mp4";

const ADAPTERS = ["opfs", "idb", "cacheapi"] as const;
type AdapterId = (typeof ADAPTERS)[number] | "memory";

/** Adapters with random-access writeAt() - `sparse` survives; others fall back. */
const SPARSE_CAPABLE = new Set<AdapterId>(["opfs", "memory"]);

const pageErrors = new WeakMap<Page, string[]>();
test.beforeEach(({ page }) => {
  const errs: string[] = [];
  pageErrors.set(page, errs);
  page.on("pageerror", (e) => errs.push(`pageerror: ${e.message}`));
});
test.afterEach(({ page }) => {
  const errs = pageErrors.get(page) ?? [];
  expect(errs, `uncaught page errors:\n${errs.join("\n")}`).toEqual([]);
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function setupPage(page: Page, { withSW = false } = {}) {
  await page.goto("/");
  await page.waitForFunction(() => (window as any).HARNESS_READY === true);
  if (withSW) {
    await page.evaluate(async () => {
      await (window as any).registerSW("/test-sw-video-adapters.ts");
    });
    expect(
      await page.evaluate(() => (window as any).isServiceWorkerControlling()),
    ).toBe(true);
  }
}

/**
 * Page-side adapter factory (mirrors the demo's adapter dropdown). `store` is
 * the physical bucket name (OPFS directory / IDB database / Cache bucket).
 */
const MAKE_ADAPTER = `(id, store) => {
  const w = window;
  switch (id) {
    case "idb":
      return new w.IndexedDBStorageAdapter({ dbName: store, storeName: "media" });
    case "cacheapi":
      return new w.CacheApiStorageAdapter({ cacheName: store });
    case "memory":
      return new w.MemoryStorageAdapter();
    case "opfs":
    default:
      return new w.OPFSStorageAdapter({ directoryName: store });
  }
}`;

/**
 * Mount a real muted `<video>` fed by `cache.stream(...).attach()` (MSE path)
 * over the given adapter. State lands on `window.__vp`.
 */
async function playViaMse(
  page: Page,
  fixture: string,
  opts: {
    adapterId: AdapterId;
    store: string;
    cacheName: string;
    streamOpts?: Record<string, unknown>;
  },
): Promise<void> {
  const meta = FIXTURES[fixture];
  await page.evaluate(
    async ({ fixture, adapterId, store, cacheName, mimeCodec, streamOpts, makeAdapterSrc }) => {
      const w = window as any;
      const makeAdapter = eval(makeAdapterSrc);
      const url = `${location.origin}/cdn/media/${fixture}`;
      const adapter = makeAdapter(adapterId, store);
      const cache = new w.MediaCache({ name: cacheName, storage: adapter });
      const handle = cache.stream(url, {
        cacheKey: `/cdn/media/${fixture}`,
        mimeType: mimeCodec,
        ...streamOpts,
      });
      await handle.ready;
      const video = document.createElement("video");
      video.muted = true;
      (video as any).playsInline = true;
      video.style.width = "320px";
      document.body.appendChild(video);
      w.__vp = { cache, handle, video, adapter, cacheName };
      await handle.attach(video);
      await handle.play();
    },
    {
      fixture,
      adapterId: opts.adapterId,
      store: opts.store,
      cacheName: opts.cacheName,
      mimeCodec: meta.mimeCodec!,
      streamOpts: opts.streamOpts ?? {},
      makeAdapterSrc: MAKE_ADAPTER,
    },
  );
}

async function waitForPlayback(page: Page, sec: number, timeout = 20_000) {
  await page.waitForFunction(
    (sec) => {
      const v = (window as any).__vp?.video as HTMLVideoElement | undefined;
      return !!v && !v.error && v.currentTime >= sec;
    },
    sec,
    { timeout },
  );
}

/** Liveness proof (§4.1): duration, progress past 2 s, decoded frames, no error. */
async function assertLiveness(page: Page, fixture: string) {
  await waitForPlayback(page, 2);
  const s = await page.evaluate(() => {
    const v = (window as any).__vp.video as HTMLVideoElement;
    return { duration: v.duration, videoWidth: v.videoWidth, error: v.error ? v.error.code : null };
  });
  expect(Math.abs(s.duration - FIXTURES[fixture].durationSec!)).toBeLessThanOrEqual(0.5);
  expect(s.videoWidth).toBeGreaterThan(0);
  expect(s.error).toBeNull();
}

async function cacheFully(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const session = (window as any).__vp.handle.session;
    await session.requestRange(0, session.totalSize);
  });
}

async function teardownPlayer(page: Page): Promise<void> {
  await page.evaluate(() => {
    const w = window as any;
    w.__vp.handle.cancel();
    w.__vp.video.remove();
    w.__vp = undefined;
  });
}

async function resetLog(page: Page): Promise<void> {
  await page.evaluate(
    (ns) => fetch(`/__test-request-log?ns=${ns}`, { method: "DELETE" }),
    NS,
  );
}

async function mediaHits(
  page: Page,
  urlPart: string,
): Promise<Array<{ url: string; range: string | null }>> {
  const log = await page.evaluate(
    (ns) => fetch(`/__test-request-log?ns=${ns}`).then((r) => r.json()),
    NS,
  );
  return (log as Array<{ url: string; headers: Record<string, string> }>)
    .filter((e) => e.url.includes(urlPart))
    .map((e) => ({ url: e.url, range: e.headers["range"] ?? null }));
}

/** Persisted RangeStore manifest mode (namespaced key) via a fresh adapter. */
async function manifestMode(
  page: Page,
  adapterId: AdapterId,
  store: string,
  cacheName: string,
  cacheKey: string,
): Promise<string | undefined> {
  return page.evaluate(
    async ({ adapterId, store, cacheName, cacheKey, makeAdapterSrc }) => {
      const makeAdapter = eval(makeAdapterSrc);
      const adapter = makeAdapter(adapterId, store);
      const buf: ArrayBuffer | null = await adapter.read(`${cacheName}::${cacheKey}:rangemap`);
      if (!buf) return undefined;
      return JSON.parse(new TextDecoder().decode(buf)).mode;
    },
    { adapterId, store, cacheName, cacheKey, makeAdapterSrc: MAKE_ADAPTER },
  );
}

// ===========================================================================
// V8.1–V8.3 + V8.6 - CORE × {OPFS, IndexedDB, CacheAPI}
// ===========================================================================
for (const adapterId of ADAPTERS) {
  const expectedMode = SPARSE_CAPABLE.has(adapterId) ? "sparse" : "chunked";

  test.describe(`V8 CORE - ${adapterId}`, () => {
    test(`[${adapterId}] MSE: cold play → reload → warm (0 requests) → offline; sparse → ${expectedMode}`, async ({ page }) => {
      test.setTimeout(60_000);
      const store = `v8-${adapterId}-core-${Date.now()}`;
      const cacheName = `${store}-cache`;
      const mseOpts = {
        adapterId,
        store,
        cacheName,
        streamOpts: { videoStorageMode: "sparse" },
      };

      // V1.1 cold play: decodes, ranges grow from 0, origin was hit.
      await setupPage(page);
      await resetLog(page);
      await playViaMse(page, FASTSTART, mseOpts);
      await assertLiveness(page, FASTSTART);
      const ranges = await page.evaluate(() =>
        (window as any).__vp.handle.getBufferedRanges(),
      );
      expect(ranges.length).toBeGreaterThan(0);
      expect(ranges[0].fromBytes).toBe(0);
      expect((await mediaHits(page, `/cdn/media/${FASTSTART}`)).length).toBeGreaterThan(0);

      // The default "whole" shape resolves per adapter capability (V8.1 vs
      // V8.2/V8.3): it survives only where the adapter can write at an offset.
      // The handle reports the shape; the manifest records the physical layout
      // that shape resolved to.
      expect(
        await page.evaluate(() => (window as any).__vp.handle.videoStorageMode),
      ).toBe(expectedMode === "sparse" ? "whole" : "chunk");
      expect(
        await manifestMode(page, adapterId, store, cacheName, `/cdn/media/${FASTSTART}`),
      ).toBe(expectedMode);

      await cacheFully(page);
      await teardownPlayer(page);

      // V8.6: hard reload - index + manifests must round-trip from the adapter.
      await page.reload();
      await page.waitForFunction(() => (window as any).HARNESS_READY === true);

      // V1.2 warm replay: plays with ZERO media requests.
      await resetLog(page);
      await playViaMse(page, FASTSTART, mseOpts);
      await assertLiveness(page, FASTSTART);
      expect(await mediaHits(page, `/cdn/media/${FASTSTART}`)).toEqual([]);
      await teardownPlayer(page);

      // V1.3 offline replay: network dead, fully-cached video still plays.
      await page.route("**/cdn/media/**", (route) => route.abort());
      await playViaMse(page, FASTSTART, mseOpts);
      await assertLiveness(page, FASTSTART);
      await page.unroute("**/cdn/media/**");
    });

    test(`[${adapterId}] MSE V1.7: mid-file cold seek jumps the fetch position`, async ({ page }) => {
      test.setTimeout(45_000);
      const store = `v8-${adapterId}-seek-${Date.now()}`;
      await setupPage(page);
      await resetLog(page);
      // 30 s asset; seek to ~70% before anything past the head is buffered.
      await playViaMse(page, LONG, { adapterId, store, cacheName: `${store}-cache` });
      await page.evaluate(() => (window as any).__vp.handle.seek(21_000));
      await page.waitForFunction(
        () => {
          const v = (window as any).__vp.video as HTMLVideoElement;
          return !v.error && v.currentTime >= 22;
        },
        undefined,
        { timeout: 30_000 },
      );

      const { bytes } = FIXTURES[LONG];
      const hits = await mediaHits(page, `/cdn/media/${LONG}`);
      const jumped = hits.some((h) => {
        const m = /bytes=(\d+)-/.exec(h.range ?? "");
        return m !== null && parseInt(m[1], 10) > bytes * 0.5;
      });
      expect(jumped).toBe(true);
    });

    test(`[${adapterId}] V6.1: ranged get is byte-exact and re-served from cache`, async ({ page }) => {
      const store = `v8-${adapterId}-rget-${Date.now()}`;
      await setupPage(page);
      await resetLog(page);

      const SIZE = 131072;
      const FROM = 100_000;
      const TO = 101_000;
      const res = await page.evaluate(
        async ({ adapterId, store, SIZE, FROM, TO, makeAdapterSrc }) => {
          const w = window as any;
          const makeAdapter = eval(makeAdapterSrc);
          const cache = new w.MediaCache({
            name: `${store}-cache`,
            storage: makeAdapter(adapterId, store),
          });
          const url = `${location.origin}/cdn/video/${store}.mp4?size=${SIZE}`;
          const first = await cache.get(url, { range: { fromBytes: FROM, toBytes: TO } });
          const bytes = Array.from(new Uint8Array(await first.data()));
          const second = await cache.get(url, { range: { fromBytes: FROM, toBytes: TO } });
          const out = {
            len: bytes.length,
            head: bytes[0],
            tail: bytes[bytes.length - 1],
            everyByteExact: bytes.every((b, i) => b === ((FROM + i) & 0xff)),
            secondFromCache: second.fromCache,
          };
          cache.destroy();
          return out;
        },
        { adapterId, store, SIZE, FROM, TO, makeAdapterSrc: MAKE_ADAPTER },
      );

      expect(res.len).toBe(TO - FROM);
      expect(res.head).toBe(FROM & 0xff);
      expect(res.tail).toBe((TO - 1) & 0xff);
      expect(res.everyByteExact).toBe(true);
      expect(res.secondFromCache).toBe(true);

      // Exactly one ranged origin fetch - the warm repeat added none.
      const hits = await mediaHits(page, `/cdn/video/${store}.mp4`);
      expect(hits.filter((h) => h.range !== null).length).toBe(1);
    });

    test(`[${adapterId}] V7.1: chunk eviction under maxSizeBytes reclaims cold chunks; evicted span refetches byte-exact`, async ({ page }) => {
      test.setTimeout(45_000);
      const store = `v8-${adapterId}-evict-${Date.now()}`;
      await setupPage(page);
      await resetLog(page);

      const SIZE = 256 * 1024;
      const BUDGET = 128 * 1024;
      const SLICE = 32 * 1024;

      const res = await page.evaluate(
        async ({ adapterId, store, SIZE, BUDGET, SLICE, makeAdapterSrc }) => {
          const w = window as any;
          const makeAdapter = eval(makeAdapterSrc);
          const adapter = makeAdapter(adapterId, store);
          const cache = new w.MediaCache({
            name: `${store}-cache`,
            storage: adapter,
            maxSizeBytes: BUDGET,
            cleanupIntervalMs: 400,
          });
          const url = `${location.origin}/cdn/video/${store}.mp4?size=${SIZE}`;
          const handle = cache.stream(url, { cacheKey: new URL(url).pathname });
          await handle.ready;
          // Fill in slices so eviction has several independent chunks to pick from.
          for (let off = 0; off < SIZE; off += SLICE) {
            await handle.session.requestRange(off, Math.min(off + SLICE, SIZE));
          }
          const fullRanges = await handle.getBufferedRanges();

          // Wait for a cleanup cycle to enforce the budget.
          const deadline = Date.now() + 15_000;
          let total = Infinity;
          while (Date.now() < deadline) {
            total = (await cache.stats()).totalSizeBytes;
            if (total <= BUDGET) break;
            await new Promise((r) => setTimeout(r, 300));
          }
          const ranges: Array<{ fromBytes: number; toBytes: number }> =
            await handle.getBufferedRanges();
          const covered = ranges.reduce((a, r) => a + (r.toBytes - r.fromBytes), 0);

          // Any surviving cached span must read back byte-exact.
          let survivorExact: boolean | null = null;
          if (ranges.length > 0) {
            const r = ranges[0];
            const end = Math.min(r.fromBytes + 4096, r.toBytes);
            const buf = await handle.session.readRange(r.fromBytes, end);
            const bytes = buf ? new Uint8Array(buf) : null;
            survivorExact =
              !!bytes &&
              bytes.every((b: number, i: number) => b === ((r.fromBytes + i) & 0xff));
          }

          // Seek-back into an evicted span: refetches from the origin, byte-exact.
          let gapStart = -1;
          let cursor = 0;
          for (const r of ranges.sort((a, b) => a.fromBytes - b.fromBytes)) {
            if (r.fromBytes > cursor) { gapStart = cursor; break; }
            cursor = Math.max(cursor, r.toBytes);
          }
          if (gapStart < 0 && cursor < SIZE) gapStart = cursor;
          let refetchExact: boolean | null = null;
          if (gapStart >= 0) {
            await handle.session.requestRange(gapStart, gapStart + 4096);
            const buf = await handle.session.readRange(gapStart, gapStart + 4096);
            const bytes = buf ? new Uint8Array(buf) : null;
            refetchExact =
              !!bytes &&
              bytes.every((b: number, i: number) => b === ((gapStart + i) & 0xff));
          }

          const out = {
            fullCovered: fullRanges.reduce(
              (a: number, r: { fromBytes: number; toBytes: number }) => a + (r.toBytes - r.fromBytes),
              0,
            ),
            total,
            covered,
            gapStart,
            survivorExact,
            refetchExact,
          };
          handle.cancel();
          cache.destroy();
          return out;
        },
        { adapterId, store, SIZE, BUDGET, SLICE, makeAdapterSrc: MAKE_ADAPTER },
      );

      // Everything was cached before eviction…
      expect(res.fullCovered).toBe(SIZE);
      // …then the budget was enforced: bytes reclaimed down to the limit.
      expect(res.total).toBeLessThanOrEqual(BUDGET);
      expect(res.covered).toBeLessThan(SIZE);
      // Whatever survived is intact, and an evicted span refetches byte-exact.
      if (res.survivorExact !== null) expect(res.survivorExact).toBe(true);
      expect(res.gapStart).toBeGreaterThanOrEqual(0);
      expect(res.refetchExact).toBe(true);
      const refetches = await mediaHits(page, `/cdn/video/${store}.mp4`);
      expect(refetches.length).toBeGreaterThan(0);
    });

    test(`[${adapterId}] SW serve-and-fill: cold decode → warm replay 0 requests → offline`, async ({ page, context }) => {
      test.setTimeout(60_000);
      await setupPage(page, { withSW: true });

      // Store + instance names are FIXED (e2e-v8-<id>) - they must match the
      // worker-side adapters in test-sw-video-adapters.ts.
      const playViaSw = async () => {
        await page.evaluate(
          async ({ adapterId, fixture, makeAdapterSrc }) => {
            const w = window as any;
            const makeAdapter = eval(makeAdapterSrc);
            const url = `${location.origin}/cdn/media/${fixture}`;
            const cache = new w.MediaCache({
              name: `e2e-v8-${adapterId}-page`,
              storage: makeAdapter(adapterId, `e2e-v8-${adapterId}`),
            });
            // No mimeType → native <video src>; the __mc tag routes the SW to
            // this adapter's instance/store.
            const handle = cache.stream(url, { cacheKey: new URL(url).pathname });
            await handle.ready;
            const video = document.createElement("video");
            video.muted = true;
            (video as any).playsInline = true;
            document.body.appendChild(video);
            w.__vp = { cache, handle, video };
            video.src = `${url}?__mc=${adapterId}`;
            await video.play().catch(() => {});
          },
          { adapterId, fixture: FASTSTART, makeAdapterSrc: MAKE_ADAPTER },
        );
      };
      const teardownSw = async () => {
        await page.evaluate(() => {
          const w = window as any;
          w.__vp.handle.cancel();
          w.__vp.video.remove();
          w.__vp.cache.destroy();
          w.__vp = undefined;
        });
      };

      // Cold: SW serve-and-fill, real decode.
      await playViaSw();
      await assertLiveness(page, FASTSTART);
      await cacheFully(page);
      await teardownSw();

      // Warm: zero origin requests.
      await resetLog(page);
      await playViaSw();
      await assertLiveness(page, FASTSTART);
      expect(await mediaHits(page, `/cdn/media/${FASTSTART}`)).toEqual([]);
      await teardownSw();

      // Offline: SW-originated fetches killed too (page.route can't reach them).
      await context.setOffline(true);
      await playViaSw();
      await waitForPlayback(page, 2);
      const s = await page.evaluate(() => {
        const v = (window as any).__vp.video as HTMLVideoElement;
        return { error: v.error ? v.error.code : null, videoWidth: v.videoWidth };
      });
      expect(s.error).toBeNull();
      expect(s.videoWidth).toBeGreaterThan(0);
      await context.setOffline(false);
    });
  });
}

// ===========================================================================
// V8.4 - Memory adapter: MSE-only; SW path falls through cleanly
// ===========================================================================
test.describe("V8.4 memory adapter", () => {
  test("MSE cold play decodes over the in-memory adapter", async ({ page }) => {
    const store = `v8-memory-${Date.now()}`;
    await setupPage(page);
    await playViaMse(page, FASTSTART, {
      adapterId: "memory",
      store,
      cacheName: `${store}-cache`,
    });
    await assertLiveness(page, FASTSTART);
  });

  test("SW path with a memory-backed cache falls through to the network and still plays", async ({ page }) => {
    await setupPage(page, { withSW: true });
    await resetLog(page);

    await page.evaluate(async (fixture) => {
      const w = window as any;
      const url = `${location.origin}/cdn/media/${fixture}`;
      // Memory is page-local: the SW can never see this store, so its
      // serve-and-fill finds no manifest and must fall through to the network.
      const cache = new w.MediaCache({
        name: `v8-mem-sw-${Date.now()}`,
        storage: new w.MemoryStorageAdapter(),
      });
      const handle = cache.stream(url, { cacheKey: new URL(url).pathname });
      await handle.ready;
      const video = document.createElement("video");
      video.muted = true;
      (video as any).playsInline = true;
      document.body.appendChild(video);
      w.__vp = { cache, handle, video };
      video.src = `${url}?__mc=memory`; // no such SW instance → top-level → miss
      await video.play().catch(() => {});
    }, FASTSTART);

    // Playback works (network-served), and the origin WAS hit - the SW
    // correctly did not pretend to serve from a store it can't read.
    await assertLiveness(page, FASTSTART);
    expect((await mediaHits(page, `/cdn/media/${FASTSTART}`)).length).toBeGreaterThan(0);
  });
});

// ===========================================================================
// V8.7 - HLS composite parity: OPFS vs Cache API
// ===========================================================================
test.describe("V8.7 HLS composite across adapters", () => {
  /**
   * Play the v240 media playlist (variant-pinned by construction - no ABR
   * ambiguity) through createHlsCacheLoader over the given adapter and return
   * the composite member ids once all 5 segments are cached.
   */
  async function hlsMembers(page: Page, adapterId: AdapterId, store: string): Promise<string[]> {
    await page.evaluate(
      async ({ adapterId, store, makeAdapterSrc }) => {
        const w = window as any;
        const makeAdapter = eval(makeAdapterSrc);
        const url = `${location.origin}/cdn/media/hls/v240.m3u8`;
        const cache = new w.MediaCache({
          name: `${store}-cache`,
          storage: makeAdapter(adapterId, store),
        });
        const Loader = w.createHlsCacheLoader({ cache });
        const hls = new w.HlsLib({ loader: Loader });
        const video = document.createElement("video");
        video.muted = true;
        (video as any).playsInline = true;
        document.body.appendChild(video);
        w.__hls = { cache, hls, video, url };
        hls.loadSource(url);
        hls.attachMedia(video);
        await video.play().catch(() => {});
      },
      { adapterId, store, makeAdapterSrc: MAKE_ADAPTER },
    );

    // All 5 TS segments (10 s / 2 s) become members as hls.js buffers ahead.
    // Poll and return the SAME snapshot that satisfied the condition - a
    // separate follow-up read can race a concurrent member-map write and see
    // an older state.
    const members = await page.evaluate(async () => {
      const w = window as any;
      const deadline = Date.now() + 20_000;
      let ids: string[] = [];
      while (Date.now() < deadline) {
        const list = await w.__hls.cache.composite(w.__hls.url).members().list();
        ids = list.map((m: { id: string }) => m.id);
        if (ids.filter((id) => id.endsWith(".ts")).length >= 5) break;
        await new Promise((r) => setTimeout(r, 250));
      }
      w.__hls.hls.destroy();
      w.__hls.video.remove();
      w.__hls.cache.destroy();
      w.__hls = undefined;
      return ids;
    });
    // Strip the origin so lists compare across runs.
    return (members as string[])
      .map((id) => id.replace(/^https?:\/\/[^/]+/, ""))
      .sort();
  }

  test("same playlist yields identical member lists on OPFS and Cache API", async ({ page }) => {
    test.setTimeout(60_000);
    await setupPage(page);
    const stamp = Date.now();

    const opfsMembers = await hlsMembers(page, "opfs", `v8-hls-opfs-${stamp}`);
    const cacheApiMembers = await hlsMembers(page, "cacheapi", `v8-hls-capi-${stamp}`);

    expect(opfsMembers.length).toBeGreaterThanOrEqual(6); // manifest + 5 segments
    expect(opfsMembers).toContain("manifest");
    expect(cacheApiMembers).toEqual(opfsMembers);
  });
});
