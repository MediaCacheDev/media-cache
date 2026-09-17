import { test, expect, type Page } from "@playwright/test";
import { execSync } from "child_process";
import * as fs from "fs";
import * as path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * V5 - Prefetch & fetch-ahead windows (video-e2e-test-plan.md group V5).
 *
 * All cases run on `testvideo-long.mp4` (~30 s) so byte windows are clearly
 * distinguishable from "downloaded everything". Detached-warm cases drive the
 * imperative `cache.stream()` surface (`handle.prefetched`) with no `<video>`
 * mounted; window-tracking cases mount a real element on a throttled route so
 * the fetch-ahead window is observable at wall-clock speed.
 *
 * Byte expectations come from the session's own moov mapping
 * (`session.getByteOffsetForTime`) plus a coarse duration-proportional band,
 * so assertions hold even though the encode is not perfectly CBR. Keyframes
 * are 1 s apart (fixture pins `-g fps`), so seconds→bytes tolerances allow
 * one keyframe interval + one 128 KB fetch chunk.
 */

const MEDIA_DIR = path.resolve(__dirname, "../../../test-server/media");
const NS = "vprefetch";
const CHUNK = 128 * 1024;

if (!fs.existsSync(path.join(MEDIA_DIR, "manifest.json"))) {
  execSync(path.resolve(__dirname, "../../../scripts/generate_test_media.sh"), {
    stdio: "inherit",
  });
}
const FIXTURES: Record<
  string,
  { bytes: number; durationSec?: number; mimeCodec?: string }
> = JSON.parse(fs.readFileSync(path.join(MEDIA_DIR, "manifest.json"), "utf8"));

const LONG = "testvideo-long.mp4";
const LONG_BYTES = () => FIXTURES[LONG].bytes;
const AVG_BPS = () => FIXTURES[LONG].bytes / FIXTURES[LONG].durationSec!;

// ---------------------------------------------------------------------------
// Failure guard
// ---------------------------------------------------------------------------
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

async function setupPage(page: Page) {
  await page.goto("/");
  await page.waitForFunction(() => (window as any).HARNESS_READY === true);
}

async function resetLog(page: Page): Promise<void> {
  await page.evaluate(
    (ns) => fetch(`/__test-request-log?ns=${ns}`, { method: "DELETE" }),
    NS,
  );
}

/** Request-log entries for one fixture: full URL + parsed Range start/end. */
async function mediaHits(
  page: Page,
  fixture: string,
): Promise<Array<{ url: string; fromBytes: number | null; toBytes: number | null }>> {
  const log = await page.evaluate(
    (ns) => fetch(`/__test-request-log?ns=${ns}`).then((r) => r.json()),
    NS,
  );
  return (log as Array<{ url: string; headers: Record<string, string> }>)
    .filter((e) => e.url.includes(`/cdn/media/${fixture}`))
    .map((e) => {
      const m = /bytes=(\d+)-(\d*)/.exec(e.headers["range"] ?? "");
      return {
        url: e.url,
        fromBytes: m ? parseInt(m[1], 10) : null,
        toBytes: m && m[2] !== "" ? parseInt(m[2], 10) : null,
      };
    });
}

/** Assert the origin sees no new requests for this fixture over `settleMs`. */
async function assertRequestsSettled(
  page: Page,
  fixture: string,
  settleMs = 1500,
): Promise<void> {
  const before = (await mediaHits(page, fixture)).length;
  await page.waitForTimeout(settleMs);
  const after = (await mediaHits(page, fixture)).length;
  expect(after - before, "requests kept flowing after the target was met").toBe(0);
}

/**
 * Create an OPFS-backed cache + detached `cache.stream()` handle (no video
 * element, no attach) and wait for the head warm (`handle.prefetched`).
 */
async function warmDetached(
  page: Page,
  fixture: string,
  opts: {
    dir: string;
    streamOpts?: Record<string, unknown>;
    cacheConfig?: Record<string, unknown>;
  },
): Promise<void> {
  await page.evaluate(
    async ({ fixture, dir, streamOpts, cacheConfig }) => {
      const w = window as any;
      const url = `${location.origin}/cdn/media/${fixture}`;
      const cache = w.createMediaCache({
        name: `${dir}-cache`,
        storage: new w.OPFSStorageAdapter({ directoryName: dir }),
        ...cacheConfig,
      });
      const handle = cache.stream(url, {
        cacheKey: `/cdn/media/${fixture}`,
        ...streamOpts,
      });
      w.__vp = { cache, handle };
      await handle.prefetched;
    },
    {
      fixture,
      dir: opts.dir,
      streamOpts: opts.streamOpts ?? {},
      cacheConfig: opts.cacheConfig ?? {},
    },
  );
}

/** Buffered ranges + cached-byte sum from the live handle. */
async function buffered(
  page: Page,
): Promise<{ ranges: Array<{ fromBytes: number; toBytes: number }>; cachedBytes: number }> {
  return page.evaluate(async () => {
    const ranges = await (window as any).__vp.handle.getBufferedRanges();
    return {
      ranges,
      cachedBytes: ranges.reduce(
        (a: number, r: { fromBytes: number; toBytes: number }) => a + (r.toBytes - r.fromBytes),
        0,
      ),
    };
  });
}

/** Byte offset the session's moov mapping assigns to `sec` seconds. */
async function byteOffsetForTime(page: Page, sec: number): Promise<number> {
  const off = await page.evaluate(
    (ms) => (window as any).__vp.handle.session.getByteOffsetForTime(ms),
    sec * 1000,
  );
  expect(off, `no byte offset for t=${sec}s (moov not parsed?)`).not.toBeNull();
  return off as number;
}

/** MSE playback variant for the window-tracking cases (V5.5/V5.6/V5.8). */
async function playViaMse(
  page: Page,
  fixture: string,
  opts: {
    dir: string;
    streamOpts?: Record<string, unknown>;
    cacheConfig?: Record<string, unknown>;
    query?: string;
  },
): Promise<void> {
  const meta = FIXTURES[fixture];
  await page.evaluate(
    async ({ fixture, dir, mimeCodec, streamOpts, cacheConfig, query }) => {
      const w = window as any;
      const url = `${location.origin}/cdn/media/${fixture}${query ?? ""}`;
      const cache = w.createMediaCache({
        name: `${dir}-cache`,
        storage: new w.OPFSStorageAdapter({ directoryName: dir }),
        ...cacheConfig,
      });
      const handle = cache.stream(url, {
        cacheKey: `/cdn/media/${fixture}`,
        mimeType: mimeCodec,
        ...streamOpts,
      });
      await handle.ready;
      const video = document.createElement("video");
      video.muted = true;
      (video as any).playsInline = true;
      document.body.appendChild(video);
      w.__vp = { cache, handle, video };
      await handle.attach(video);
      await handle.play();
    },
    {
      fixture,
      dir: opts.dir,
      mimeCodec: meta.mimeCodec!,
      streamOpts: opts.streamOpts ?? {},
      cacheConfig: opts.cacheConfig ?? {},
      query: opts.query,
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

/** Poll until no new requests arrive for 2 s (paused window filled). */
async function waitForIdle(page: Page, fixture: string, timeout = 40_000) {
  await expect
    .poll(
      async () => {
        const before = (await mediaHits(page, fixture)).length;
        await page.waitForTimeout(2000);
        const after = (await mediaHits(page, fixture)).length;
        return after - before;
      },
      { timeout, intervals: [1000] },
    )
    .toBe(0);
}

// ===========================================================================
// Detached warm - imperative stream() with no playback
// ===========================================================================
test.describe("V5 prefetch - detached warm", () => {
  test("V5.1 prefetchBytes: buffered == [0, ~256 KB]; requests stop after the head", async ({ page }) => {
    const TARGET = 256 * 1024;
    await setupPage(page);
    await resetLog(page);
    await warmDetached(page, LONG, {
      dir: `vpf-bytes-${Date.now()}`,
      streamOpts: { prefetchBytes: TARGET },
    });

    const { ranges, cachedBytes } = await buffered(page);
    expect(ranges[0].fromBytes).toBe(0);
    expect(ranges[0].toBytes).toBeGreaterThanOrEqual(TARGET);
    // One head range - the probe (32 KB @ 0) is a subset of the prefetch.
    // Allow one fetch-chunk of overshoot.
    expect(cachedBytes).toBeLessThanOrEqual(TARGET + CHUNK);

    // No request ever targeted bytes past the prefetch window.
    const hits = await mediaHits(page, LONG);
    expect(hits.length).toBeGreaterThan(0);
    for (const h of hits) {
      expect(h.fromBytes ?? 0).toBeLessThanOrEqual(TARGET);
    }
    await assertRequestsSettled(page, LONG);
  });

  test("V5.2 prefetchSeconds resolves via moov to ≈ bytes(N)", async ({ page }) => {
    const SECONDS = 5;
    await setupPage(page);
    await resetLog(page);
    await warmDetached(page, LONG, {
      dir: `vpf-secs-${Date.now()}`,
      streamOpts: { prefetchSeconds: SECONDS },
    });

    // The session's own moov mapping is the ground truth for where N seconds
    // lands in bytes (the encode is front-loaded, so a naive
    // duration-proportional estimate is only a sanity band, not an oracle).
    const expected = await byteOffsetForTime(page, SECONDS);
    expect(expected).toBeGreaterThan(AVG_BPS() * 1); // more than 1 s worth
    expect(expected).toBeLessThan(AVG_BPS() * 15); // far less than 15 s worth

    const { ranges } = await buffered(page);
    expect(ranges[0].fromBytes).toBe(0);
    const end = ranges[ranges.length - 1].toBytes;
    // computeSeekRange fetches to the keyframe AFTER the window plus a fixed
    // 1 MB pad (keyframes are 1 s apart in the fixture), so the upper bound is
    // offset(5 s) + ~2 keyframe intervals + 1 MB + a fetch chunk. It must
    // reach at least the 5 s offset and stay well clear of EOF.
    expect(end).toBeGreaterThanOrEqual(expected - CHUNK);
    expect(end).toBeLessThanOrEqual(
      expected + AVG_BPS() * 2 + 1024 * 1024 + CHUNK,
    );
    expect(end).toBeLessThan(LONG_BYTES() * 0.5);
    await assertRequestsSettled(page, LONG);
  });

  test("V5.3 cache-level videoPrefetch defaults apply when the session omits them", async ({ page }) => {
    const TARGET = 256 * 1024;
    await setupPage(page);
    await resetLog(page);
    await warmDetached(page, LONG, {
      dir: `vpf-cfg-${Date.now()}`,
      cacheConfig: { videoPrefetch: { prefetchBytes: TARGET } },
      // no per-session prefetch options on purpose
    });

    const { ranges, cachedBytes } = await buffered(page);
    expect(ranges[0].fromBytes).toBe(0);
    expect(ranges[0].toBytes).toBeGreaterThanOrEqual(TARGET);
    expect(cachedBytes).toBeLessThanOrEqual(TARGET + CHUNK);
    await assertRequestsSettled(page, LONG);
  });

  test("V5.4 detached warm then cancel: entry + warmed head persist, no request leak", async ({ page }) => {
    const TARGET = 512 * 1024;
    const dir = `vpf-detach-${Date.now()}`;
    await setupPage(page);
    await resetLog(page);
    await warmDetached(page, LONG, {
      dir,
      streamOpts: { prefetchBytes: TARGET },
    });

    // Entry is registered as a first-class cache entry, then release the
    // session. Nothing may keep fetching afterwards.
    const registered = await page.evaluate(async () => {
      const w = window as any;
      const has = await w.__vp.cache.has(`/cdn/media/testvideo-long.mp4`);
      w.__vp.handle.cancel();
      w.__vp.cache.destroy();
      return has;
    });
    expect(registered).toBe(true);
    await assertRequestsSettled(page, LONG);

    // The warmed head survives the release: a fresh cache over the same OPFS
    // directory sees [0, ~512 KB] without a single new media request.
    await resetLog(page);
    await warmDetached(page, LONG, { dir });
    const { ranges } = await buffered(page);
    expect(ranges[0].fromBytes).toBe(0);
    expect(ranges[0].toBytes).toBeGreaterThanOrEqual(TARGET);
    expect(await mediaHits(page, LONG)).toEqual([]);
  });

  test("V5.6 prefetch-then-play: playback consumes the warmed head with zero re-fetch", async ({ page }) => {
    const TARGET = 1024 * 1024;
    const dir = `vpf-interop-${Date.now()}`;
    await setupPage(page);
    await warmDetached(page, LONG, {
      dir,
      streamOpts: { prefetchBytes: TARGET },
    });
    await page.evaluate(() => {
      const w = window as any;
      w.__vp.handle.cancel();
      w.__vp.cache.destroy();
      w.__vp = undefined;
    });

    await resetLog(page);
    await playViaMse(page, LONG, { dir });
    await waitForPlayback(page, 2);

    // Every media request during playback starts at/after the warmed head -
    // the prefetched [0, 1 MB) is never re-fetched (chunk-boundary slack).
    const hits = await mediaHits(page, LONG);
    for (const h of hits) {
      expect(
        h.fromBytes ?? 0,
        `re-fetched warmed bytes: ${h.url} range start ${h.fromBytes}`,
      ).toBeGreaterThanOrEqual(TARGET - CHUNK);
    }
  });
});

// ===========================================================================
// Fetch-ahead window during playback (throttled so the window is observable)
// ===========================================================================
test.describe("V5 fetch-ahead - playback windows", () => {
  test("V5.5 fetchAheadSeconds bounds requests to playhead + window", async ({ page }) => {
    test.setTimeout(90_000);
    const WINDOW_SEC = 4;
    await setupPage(page);
    await resetLog(page);
    await playViaMse(page, LONG, {
      dir: `vpf-window-${Date.now()}`,
      query: "?__throttle_kbps=3000",
      streamOpts: { fetchAheadSeconds: WINDOW_SEC },
    });

    // Buffered-end tracks the playhead while playing.
    await waitForPlayback(page, 1.5);
    const early = (await buffered(page)).ranges.at(-1)!.toBytes;
    await waitForPlayback(page, 4);
    const later = (await buffered(page)).ranges.at(-1)!.toBytes;
    expect(later).toBeGreaterThan(early);

    // Pause and let the window fill to its bound.
    await page.evaluate(() => (window as any).__vp.handle.pause());
    await waitForIdle(page, LONG);

    const pausedAt: number = await page.evaluate(
      () => ((window as any).__vp.video as HTMLVideoElement).currentTime,
    );
    const windowByte = await byteOffsetForTime(page, pausedAt + WINDOW_SEC);
    const end = (await buffered(page)).ranges.at(-1)!.toBytes;

    // Window filled at least to the playhead, bounded by playhead + window
    // (+ one keyframe interval + fetch chunks of slack), and nowhere near EOF.
    expect(end).toBeGreaterThanOrEqual(await byteOffsetForTime(page, pausedAt));
    expect(end).toBeLessThanOrEqual(windowByte + AVG_BPS() * 1.5 + 2 * CHUNK);
    expect(end).toBeLessThan(LONG_BYTES() * 0.85);

    // The request log agrees: nothing was ever fetched beyond the bound.
    const hits = await mediaHits(page, LONG);
    const maxStart = Math.max(...hits.map((h) => h.fromBytes ?? 0));
    expect(maxStart).toBeLessThanOrEqual(windowByte + AVG_BPS() * 1.5 + 2 * CHUNK);
  });

  test("V5.8 downloadMode × window: progressive respects the bound, full ignores it to EOF byte-identically", async ({ page }) => {
    test.setTimeout(120_000);
    const WINDOW_SEC = 3;
    await setupPage(page);

    // ── progressive (per-session): stops at the window bound ──
    await resetLog(page);
    await playViaMse(page, LONG, {
      dir: `vpf-mode-prog-${Date.now()}`,
      query: "?__throttle_kbps=3000",
      streamOpts: { downloadMode: "progressive", fetchAheadSeconds: WINDOW_SEC },
    });
    await waitForPlayback(page, 2);
    await page.evaluate(() => (window as any).__vp.handle.pause());
    await waitForIdle(page, LONG);
    const progEnd = (await buffered(page)).ranges.at(-1)!.toBytes;
    expect(progEnd).toBeLessThan(LONG_BYTES() * 0.6);
    await page.evaluate(() => {
      const w = window as any;
      w.__vp.handle.cancel();
      w.__vp.video.remove();
      w.__vp.cache.destroy();
      w.__vp = undefined;
    });

    // ── full (cache-level videoPrefetch.downloadMode): same window config,
    //    bound intentionally violated - downloads to EOF while paused ──
    await resetLog(page);
    await playViaMse(page, LONG, {
      dir: `vpf-mode-full-${Date.now()}`,
      cacheConfig: { videoPrefetch: { downloadMode: "full" } },
      streamOpts: { fetchAheadSeconds: WINDOW_SEC },
    });
    await waitForPlayback(page, 2);
    await page.evaluate(() => (window as any).__vp.handle.pause());
    await expect
      .poll(async () => (await buffered(page)).cachedBytes, { timeout: 60_000 })
      .toBeGreaterThanOrEqual(LONG_BYTES());

    // Byte-identity: cached bytes equal the origin's at head / middle / tail.
    const SAMPLE = 64 * 1024;
    const total = LONG_BYTES();
    for (const start of [0, Math.floor(total / 2), total - SAMPLE]) {
      const identical = await page.evaluate(
        async ({ start, end, fixture }) => {
          const w = window as any;
          const cached: ArrayBuffer | null =
            await w.__vp.handle.session.readRange(start, end);
          if (!cached) return `no cached bytes at ${start}`;
          const resp = await fetch(`/cdn/media/${fixture}`, {
            headers: { Range: `bytes=${start}-${end - 1}` },
          });
          const origin = new Uint8Array(await resp.arrayBuffer());
          const got = new Uint8Array(cached);
          if (got.byteLength !== origin.byteLength)
            return `length ${got.byteLength} != ${origin.byteLength} at ${start}`;
          for (let i = 0; i < got.byteLength; i++) {
            if (got[i] !== origin[i]) return `byte mismatch at ${start + i}`;
          }
          return true;
        },
        { start, toBytes: start + SAMPLE, fixture: LONG },
      );
      expect(identical).toBe(true);
    }
  });
});

// ===========================================================================
// V5.7 - seconds-window warm on HLS fetches only the covering segments
// ===========================================================================
test.describe("V5 prefetch - HLS segment window", () => {
  test("V5.7 { fromSeconds: 0, toSeconds: 4 } warms manifest + covering segments only", async ({ page }) => {
    await setupPage(page);
    await resetLog(page);

    await page.evaluate(async () => {
      const w = window as any;
      const cache = w.createMediaCache({ name: `vpf-hls-${Date.now()}` });
      await cache.get(`${location.origin}/cdn/media/hls/master.m3u8`, {
        range: { fromSeconds: 0, toSeconds: 4 },
      });
    });

    const log: Array<{ url: string }> = await page.evaluate(
      (ns) => fetch(`/__test-request-log?ns=${ns}`).then((r) => r.json()),
      NS,
    );
    const urls = log.map((e) => e.url);
    // Highest variant selected by default; the low variant untouched.
    expect(urls.some((u) => u.includes("hls/v480.m3u8"))).toBe(true);
    expect(urls.some((u) => u.includes("hls/v240"))).toBe(false);
    // 2 s segments: [0,4) needs segments 0+1 (boundary slack allows one more),
    // and definitely not the whole 10 s rendition (5 segments).
    const segments = urls.filter((u) => /hls\/v480_\d+\.ts/.test(u));
    expect(segments.length).toBeGreaterThanOrEqual(2);
    expect(segments.length).toBeLessThanOrEqual(3);
  });
});
