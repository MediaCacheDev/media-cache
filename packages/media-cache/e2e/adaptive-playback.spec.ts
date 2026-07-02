import { test, expect, type Page } from "@playwright/test";
import { execSync } from "child_process";
import * as fs from "fs";
import * as path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * V3 (HLS) / V4 (DASH) — component-level adaptive playback with REAL media
 * through `createAdaptiveStream` (media-cache/video), the exact helper the
 * RN-web `<StreamingVideo>` and Capacitor web player use.
 *
 * hls.js / dashjs are injected from the harness (`hlsLib` / `dashLib`) because
 * the helper's lazy bare-specifier import can't resolve in an unbundled page.
 *
 * Every manifest / playlist / segment / key request routes through the cache
 * (VideoMemberStore): one composite parent entry per video whose members are
 * asserted directly. Origin traffic is asserted via /__test-request-log.
 *
 * Fixtures (ffmpeg, scripts/generate_test_media.sh) at /cdn/media/:
 *   hls/master.m3u8       master + v480/v240 variants, 2 s TS segments
 *   hls-fmp4/media.m3u8   fMP4 segments + EXT-X-MAP init
 *   hls-enc/media.m3u8    AES-128 encrypted TS + enc.key
 *   dash/manifest.mpd     2 video reps + 1 audio rep, m4s segments
 */

const MEDIA_DIR = path.resolve(__dirname, "../../../test-server/media");
const NS = "adaptive";

if (!fs.existsSync(path.join(MEDIA_DIR, "manifest.json"))) {
  execSync(path.resolve(__dirname, "../../../scripts/generate_test_media.sh"), {
    stdio: "inherit",
  });
}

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

async function setupPage(page: Page) {
  await page.goto("/");
  await page.waitForFunction(() => (window as any).HARNESS_READY === true);
}

/**
 * Create an OPFS-backed cache and attach `createAdaptiveStream` to a real
 * muted `<video>`. Stashes state on `window.__ad`.
 */
async function playAdaptive(
  page: Page,
  manifestPath: string,
  opts: { dir: string; format?: "hls" | "dash" },
): Promise<void> {
  await page.evaluate(
    async ({ manifestPath, dir, format }) => {
      const w = window as any;
      const url = `${location.origin}${manifestPath}`;
      const cache = w.createMediaCache({
        name: `${dir}-cache`,
        storage: new w.OPFSStorageAdapter({ directoryName: dir }),
      });
      const handle = w.createAdaptiveStream({
        cache,
        url,
        format,
        hlsLib: w.HlsLib,
        dashLib: w.dashjsLib,
      });
      const video = document.createElement("video");
      video.muted = true;
      (video as any).playsInline = true;
      video.style.width = "320px";
      document.body.appendChild(video);
      w.__ad = { cache, handle, video, url };
      await handle.attach(video);
      await handle.play();
    },
    { manifestPath, dir: opts.dir, format: opts.format ?? null },
  );
}

async function waitForPlayback(page: Page, sec: number, timeout = 20_000) {
  await page.waitForFunction(
    (sec) => {
      const v = (window as any).__ad?.video as HTMLVideoElement | undefined;
      return !!v && !v.error && v.currentTime >= sec;
    },
    sec,
    { timeout },
  );
}

async function assertLiveness(page: Page) {
  await waitForPlayback(page, 2);
  const s = await page.evaluate(() => {
    const v = (window as any).__ad.video as HTMLVideoElement;
    return { videoWidth: v.videoWidth, error: v.error ? v.error.code : null };
  });
  expect(s.error).toBeNull();
  expect(s.videoWidth).toBeGreaterThan(0);
}

/**
 * Member ids of the composite parent entry (keyed by the manifest URL).
 * The manifest itself is the member with the literal id `"manifest"`; all
 * other members are identified by their absolute URL.
 */
async function memberUrls(page: Page): Promise<string[]> {
  const list = await page.evaluate(async () => {
    const w = window as any;
    return w.__ad.cache.composite(w.__ad.url).members().list();
  });
  return (list as Array<{ id: string }>).map((m) => m.id);
}

async function teardownPlayer(page: Page): Promise<void> {
  await page.evaluate(() => {
    const w = window as any;
    w.__ad.handle.cancel();
    w.__ad.video.remove();
    w.__ad = undefined;
  });
}

async function resetLog(page: Page): Promise<void> {
  await page.evaluate(
    (ns) => fetch(`/__test-request-log?ns=${ns}`, { method: "DELETE" }),
    NS,
  );
}

/** Origin hits whose URL contains `part`. */
async function originHits(page: Page, part: string): Promise<string[]> {
  const log = await page.evaluate(
    (ns) => fetch(`/__test-request-log?ns=${ns}`).then((r) => r.json()),
    NS,
  );
  return (log as Array<{ url: string }>)
    .map((e) => e.url)
    .filter((u) => u.includes(part));
}

// ===========================================================================
// V3 — HLS via hls.js + cache loader
// ===========================================================================
test.describe("V3 HLS adaptive playback", () => {
  test("V3.1 cold play (TS segments): decodes; composite members = manifest + playlist + segments", async ({ page }) => {
    await setupPage(page);
    await playAdaptive(page, "/cdn/media/hls/master.m3u8", {
      dir: `ad-hls-${Date.now()}`,
    });
    await assertLiveness(page);

    const members = await memberUrls(page);
    expect(members).toContain("manifest");
    expect(members.some((u) => /v(480|240)\.m3u8/.test(u))).toBe(true);
    expect(members.filter((u) => u.endsWith(".ts")).length).toBeGreaterThan(0);
  });

  test("V3.2 warm replay: zero segment fetches from the origin", async ({ page }) => {
    test.setTimeout(45_000);
    await setupPage(page);
    const dir = `ad-hlswarm-${Date.now()}`;
    await playAdaptive(page, "/cdn/media/hls/master.m3u8", { dir });
    // Play far enough that the head segments are cached members.
    await waitForPlayback(page, 3);
    await teardownPlayer(page);

    await resetLog(page);
    await playAdaptive(page, "/cdn/media/hls/master.m3u8", { dir });
    await waitForPlayback(page, 2);
    // Playlists may revalidate per TTL policy; SEGMENTS must not re-fetch.
    const segmentHits = (await originHits(page, "/cdn/media/hls/")).filter(
      (u) => u.endsWith(".ts"),
    );
    expect(segmentHits).toEqual([]);
  });

  test("V3.4 fMP4 segments + EXT-X-MAP: plays; init segment is a member", async ({ page }) => {
    await setupPage(page);
    await playAdaptive(page, "/cdn/media/hls-fmp4/media.m3u8", {
      dir: `ad-fmp4-${Date.now()}`,
    });
    await assertLiveness(page);

    const members = await memberUrls(page);
    expect(members.some((u) => u.includes("init.mp4"))).toBe(true);
    expect(members.filter((u) => u.endsWith(".m4s")).length).toBeGreaterThan(0);
  });

  test("V3.5 AES-128 encrypted variant: decrypts + plays; key is a cached member", async ({ page }) => {
    await setupPage(page);
    await playAdaptive(page, "/cdn/media/hls-enc/media.m3u8", {
      dir: `ad-enc-${Date.now()}`,
    });
    await assertLiveness(page);

    const members = await memberUrls(page);
    expect(members.some((u) => u.includes("enc.key"))).toBe(true);
  });
});

// ===========================================================================
// V4 — DASH via dash.js + cache interceptor
// ===========================================================================
test.describe("V4 DASH adaptive playback", () => {
  test("V4.1 cold play: decodes; members = MPD + init + media segments (video & audio)", async ({ page }) => {
    await setupPage(page);
    await playAdaptive(page, "/cdn/media/dash/manifest.mpd", {
      dir: `ad-dash-${Date.now()}`,
    });
    await assertLiveness(page);

    const members = await memberUrls(page);
    expect(members).toContain("manifest");
    expect(members.some((u) => /init_\d+\.m4s/.test(u))).toBe(true);
    expect(members.some((u) => /seg_\d+_\d+\.m4s/.test(u))).toBe(true);
  });

  test("V4.2 warm replay: zero segment fetches from the origin", async ({ page }) => {
    test.setTimeout(45_000);
    await setupPage(page);
    const dir = `ad-dashwarm-${Date.now()}`;
    await playAdaptive(page, "/cdn/media/dash/manifest.mpd", { dir });
    await waitForPlayback(page, 3);
    await teardownPlayer(page);

    await resetLog(page);
    await playAdaptive(page, "/cdn/media/dash/manifest.mpd", { dir });
    await waitForPlayback(page, 2);
    const segmentHits = (await originHits(page, "/cdn/media/dash/")).filter(
      (u) => u.includes("seg_") || u.includes("init_"),
    );
    expect(segmentHits).toEqual([]);
  });
});
