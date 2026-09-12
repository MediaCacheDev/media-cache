import { test, expect, type Page } from "@playwright/test";
import { execSync } from "child_process";
import * as fs from "fs";
import * as path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * V1 — Progressive stream-while-cache with REAL media (video-e2e-test-plan.md).
 *
 * Unlike sw-video-stream.spec.ts (synthetic pattern bytes, no decoding), these
 * tests mount a real `<video>` element and prove actual decode + playback
 * through the cache:
 *
 *   - MSE feed path: `cache.stream(url, { mimeType }).attach(video)` —
 *     transmux MP4→fMP4, fMP4/WebM passthrough.
 *   - SW serve-and-fill: plain `<video src>` served 206s by the test SW.
 *
 * Fixtures are ffmpeg-generated (scripts/generate_test_media.sh) and served
 * Range-aware at /cdn/media/* by the shared media route. `manifest.json`
 * provides ground truth (bytes, durationSec, mimeCodec) for assertions.
 *
 * Liveness = duration within ±0.5 s of the fixture's, currentTime strictly
 * advancing past 2 s, videoWidth > 0, no element error — "it actually decodes".
 */

const MEDIA_DIR = path.resolve(__dirname, "../../../test-server/media");
const NS = "vidplay";

// Generate fixtures on demand so a fresh checkout can run this spec directly.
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
const SLOWSTART = "testvideo-slowstart.mp4";
const FRAG = "testvideo-frag.mp4";
const WEBM = "testvideo.webm";
const LONG = "testvideo-long.mp4";

// ---------------------------------------------------------------------------
// Failure guard: uncaught page exceptions fail the test. (Console errors are
// NOT asserted here — offline/abort tests legitimately log network failures.)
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

async function setupPage(page: Page, { withSW = false } = {}) {
  await page.goto("/");
  await page.waitForFunction(() => (window as any).HARNESS_READY === true);
  if (withSW) {
    await page.evaluate(async () => {
      await (window as any).registerSW("/test-sw-video-playback.ts");
    });
    expect(
      await page.evaluate(() => (window as any).isServiceWorkerControlling()),
    ).toBe(true);
  }
}

function fixtureUrl(name: string): string {
  return `/cdn/media/${name}`;
}

/**
 * Create an OPFS-backed cache + `cache.stream()` handle, mount a real muted
 * `<video>`, attach the MSE feed and start playback. State is stashed on
 * `window.__vp` for follow-up assertions.
 */
async function playViaMse(
  page: Page,
  fixture: string,
  opts: {
    dir: string;
    play?: boolean;
    streamOpts?: Record<string, unknown>;
    query?: string;
  },
): Promise<void> {
  const meta = FIXTURES[fixture];
  await page.evaluate(
    async ({ fixture, dir, mimeCodec, streamOpts, play, query }) => {
      const w = window as any;
      const url = `${location.origin}/cdn/media/${fixture}${query ?? ""}`;
      const cache = w.createMediaCache({
        name: `${dir}-cache`,
        storage: new w.OPFSStorageAdapter({ directoryName: dir }),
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
      video.style.width = "320px";
      document.body.appendChild(video);
      w.__vp = { cache, handle, video, events: [] };
      handle.on("complete", () => w.__vp.events.push("complete"));
      handle.on("error", (e: any) =>
        w.__vp.events.push(`error:${e?.error?.message ?? "?"}`),
      );
      await handle.attach(video);
      if (play !== false) await handle.play();
    },
    {
      fixture,
      dir: opts.dir,
      mimeCodec: meta.mimeCodec!,
      streamOpts: opts.streamOpts ?? {},
      play: opts.play,
      query: opts.query,
    },
  );
}

/** Wait until currentTime crosses `sec` with no element error. */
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

async function videoState(page: Page) {
  return page.evaluate(() => {
    const v = (window as any).__vp.video as HTMLVideoElement;
    return {
      currentTime: v.currentTime,
      duration: v.duration,
      videoWidth: v.videoWidth,
      readyState: v.readyState,
      error: v.error ? String(v.error.code) : null,
      paused: v.paused,
    };
  });
}

/** Liveness proof (§4.1): duration, progress, decoded frames, no error. */
async function assertLiveness(page: Page, fixture: string) {
  await waitForPlayback(page, 2);
  const s = await videoState(page);
  const expected = FIXTURES[fixture].durationSec!;
  expect(Math.abs(s.duration - expected)).toBeLessThanOrEqual(0.5);
  expect(s.videoWidth).toBeGreaterThan(0);
  expect(s.error).toBeNull();
}

/** Cache the whole file through the streaming session (for warm/offline runs). */
async function cacheFully(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const w = window as any;
    const session = w.__vp.handle.session;
    const total = session.totalSize;
    await session.requestRange(0, total);
  });
}

/** Tear down the current player but keep the persisted OPFS store. */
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

/** Entries (url + headers) for one fixture from the origin request log. */
async function mediaHits(
  page: Page,
  fixture: string,
): Promise<Array<{ url: string; range: string | null }>> {
  const log = await page.evaluate(
    (ns) => fetch(`/__test-request-log?ns=${ns}`).then((r) => r.json()),
    NS,
  );
  return (log as Array<{ url: string; headers: Record<string, string> }>)
    .filter((e) => e.url.includes(`/cdn/media/${fixture}`))
    .map((e) => ({ url: e.url, range: e.headers["range"] ?? null }));
}

// ===========================================================================
// MSE feed path (no SW)
// ===========================================================================
test.describe("V1 progressive playback — MSE feed", () => {
  test("V1.1 cold play (faststart MP4): decodes, ranges grow from 0", async ({ page }) => {
    await setupPage(page);
    await playViaMse(page, FASTSTART, { dir: `vp-cold-${Date.now()}` });
    await assertLiveness(page, FASTSTART);

    const ranges = await page.evaluate(() =>
      (window as any).__vp.handle.getBufferedRanges(),
    );
    expect(ranges.length).toBeGreaterThan(0);
    expect(ranges[0].fromBytes).toBe(0);
    expect(ranges[0].toBytes).toBeGreaterThan(0);

    const hits = await mediaHits(page, FASTSTART);
    expect(hits.length).toBeGreaterThan(0);
  });

  test("V1.2 warm replay same key: plays with ZERO media requests", async ({ page }) => {
    await setupPage(page);
    const dir = `vp-warm-${Date.now()}`;
    await playViaMse(page, FASTSTART, { dir });
    await waitForPlayback(page, 1);
    await cacheFully(page);
    await teardownPlayer(page);

    await resetLog(page);
    await playViaMse(page, FASTSTART, { dir });
    await assertLiveness(page, FASTSTART);
    expect(await mediaHits(page, FASTSTART)).toEqual([]);
  });

  test("V1.3 offline replay: fully-cached video plays with the network dead", async ({ page }) => {
    await setupPage(page);
    const dir = `vp-offline-${Date.now()}`;
    await playViaMse(page, FASTSTART, { dir });
    await waitForPlayback(page, 1);
    await cacheFully(page);
    await teardownPlayer(page);

    // Kill ALL media routes — any cache miss now fails loudly.
    await page.route("**/cdn/media/**", (route) => route.abort());
    await playViaMse(page, FASTSTART, { dir });
    await assertLiveness(page, FASTSTART);
    await page.unroute("**/cdn/media/**");
  });

  test("V1.4 non-faststart MP4 (moov last): probe fetches the tail, then plays", async ({ page }) => {
    await setupPage(page);
    await resetLog(page);
    await playViaMse(page, SLOWSTART, { dir: `vp-slow-${Date.now()}` });
    await assertLiveness(page, SLOWSTART);

    // Eager-moov: some request must target the file tail (moov after mdat).
    const { bytes } = FIXTURES[SLOWSTART];
    const hits = await mediaHits(page, SLOWSTART);
    const tailFetched = hits.some((h) => {
      const m = /bytes=(\d+)-/.exec(h.range ?? "");
      return m !== null && parseInt(m[1], 10) > bytes * 0.5;
    });
    expect(
      tailFetched,
      `expected a tail Range request; got: ${hits.map((h) => h.range).join(", ")}`,
    ).toBe(true);
  });

  test("V1.5 fragmented MP4: passthrough feed (no transmux) plays", async ({ page }) => {
    await setupPage(page);
    await playViaMse(page, FRAG, { dir: `vp-frag-${Date.now()}` });
    await assertLiveness(page, FRAG);
  });

  test("V1.6 WebM (VP9): passthrough feed plays", async ({ page }) => {
    await setupPage(page);
    await playViaMse(page, WEBM, { dir: `vp-webm-${Date.now()}` });
    await assertLiveness(page, WEBM);
  });

  test("V1.7 mid-file cold seek: playback resumes at the target, ranges jump", async ({ page }) => {
    test.setTimeout(45_000);
    await setupPage(page);
    await resetLog(page);
    // 30 s asset; seek to ~70% before anything past the head is buffered.
    await playViaMse(page, LONG, { dir: `vp-seek-${Date.now()}` });
    await page.evaluate(() => (window as any).__vp.handle.seek(21_000));
    await page.waitForFunction(
      () => {
        const v = (window as any).__vp.video as HTMLVideoElement;
        return !v.error && v.currentTime >= 22;
      },
      undefined,
      { timeout: 30_000 },
    );

    // The seek must have jumped the fetch position (no linear walk to 70%).
    const { bytes } = FIXTURES[LONG];
    const hits = await mediaHits(page, LONG);
    const jumped = hits.some((h) => {
      const m = /bytes=(\d+)-/.exec(h.range ?? "");
      return m !== null && parseInt(m[1], 10) > bytes * 0.5;
    });
    expect(jumped).toBe(true);
  });

  test("V1.8 downloadMode 'progressive' idles once the fetch-ahead window is full", async ({ page }) => {
    test.setTimeout(60_000);
    await setupPage(page);
    // Throttle so the window fill is observable; small fetch-ahead window.
    await playViaMse(page, LONG, {
      dir: `vp-prog-${Date.now()}`,
      query: "?__throttle_kbps=4000",
      streamOpts: { downloadMode: "progressive", fetchAheadSeconds: 4 },
    });
    await waitForPlayback(page, 1);
    await page.evaluate(() => (window as any).__vp.handle.pause());

    // Wait until the paused window is filled: no new requests for 2 s.
    await expect
      .poll(
        async () => {
          const before = (await mediaHits(page, LONG)).length;
          await page.waitForTimeout(2000);
          const after = (await mediaHits(page, LONG)).length;
          return after - before;
        },
        { timeout: 40_000, intervals: [1000] },
      )
      .toBe(0);

    // Paused + window full → idle. Resume → the window advances again.
    const idleCount = (await mediaHits(page, LONG)).length;
    await page.evaluate(() => (window as any).__vp.handle.play());
    await expect
      .poll(async () => (await mediaHits(page, LONG)).length, {
        timeout: 20_000,
      })
      .toBeGreaterThan(idleCount);
  });

  test("V1.9 downloadMode 'full' downloads to EOF while paused", async ({ page }) => {
    test.setTimeout(60_000);
    await setupPage(page);
    await resetLog(page);
    await playViaMse(page, LONG, {
      dir: `vp-full-${Date.now()}`,
      streamOpts: { downloadMode: "full" },
    });
    await waitForPlayback(page, 1);
    await page.evaluate(() => (window as any).__vp.handle.pause());

    // Full mode keeps walking to EOF regardless of the playhead.
    const { bytes } = FIXTURES[LONG];
    await expect
      .poll(
        async () => {
          const ranges: Array<{ fromBytes: number; toBytes: number }> =
            await page.evaluate(() =>
              (window as any).__vp.handle.getBufferedRanges(),
            );
          return ranges.reduce((a, r) => a + (r.toBytes - r.fromBytes), 0);
        },
        { timeout: 40_000 },
      )
      .toBeGreaterThanOrEqual(bytes);

    expect((await videoState(page)).paused).toBe(true);
    // And the request log actually reached the tail.
    const hits = await mediaHits(page, LONG);
    const reachedEof = hits.some((h) => {
      const m = /bytes=(\d+)-/.exec(h.range ?? "");
      return m !== null && parseInt(m[1], 10) > bytes * 0.9;
    });
    expect(reachedEof).toBe(true);
  });
});

// ===========================================================================
// SW serve-and-fill path — plain <video src>, SW answers Range requests
// ===========================================================================
test.describe("V1 progressive playback — SW serve-and-fill", () => {
  /** Register the manifest + mount `<video src>` (no MSE — the SW serves 206s). */
  async function playViaSw(page: Page, fixture: string): Promise<void> {
    await page.evaluate(async (fixture) => {
      const w = window as any;
      const url = `${location.origin}/cdn/media/${fixture}`;
      const cache = w.createMediaCache({
        name: "e2e-vp-sw-page",
        storage: new w.OPFSStorageAdapter({ directoryName: "e2e-vp-sw" }),
      });
      // No mimeType → attach() binds handle.src natively (SW path).
      const handle = cache.stream(url, { cacheKey: new URL(url).pathname });
      await handle.ready;
      const video = document.createElement("video");
      video.muted = true;
      (video as any).playsInline = true;
      document.body.appendChild(video);
      w.__vp = { cache, handle, video, events: [] };
      await handle.attach(video);
      await handle.play();
    }, fixture);
  }

  test("cold play through the SW: 206s from serve-and-fill, real decode", async ({ page }) => {
    await setupPage(page, { withSW: true });
    await playViaSw(page, FASTSTART);
    await assertLiveness(page, FASTSTART);
  });

  test("warm replay through the SW: zero origin requests", async ({ page }) => {
    await setupPage(page, { withSW: true });
    await playViaSw(page, FASTSTART);
    await waitForPlayback(page, 1);
    await cacheFully(page);
    await teardownPlayer(page);

    await resetLog(page);
    await playViaSw(page, FASTSTART);
    await assertLiveness(page, FASTSTART);
    expect(await mediaHits(page, FASTSTART)).toEqual([]);
  });

  test("offline replay through the SW: fully-cached video plays offline", async ({ page, context }) => {
    await setupPage(page, { withSW: true });
    await playViaSw(page, FASTSTART);
    await waitForPlayback(page, 1);
    await cacheFully(page);
    await teardownPlayer(page);

    // setOffline reaches SW-originated fetches too (page.route does not).
    await context.setOffline(true);
    await playViaSw(page, FASTSTART);
    await waitForPlayback(page, 2);
    const s = await videoState(page);
    expect(s.error).toBeNull();
    expect(s.videoWidth).toBeGreaterThan(0);
    await context.setOffline(false);
  });
});
