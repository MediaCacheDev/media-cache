import { test, expect, type Page } from "@playwright/test";
import { execSync } from "child_process";
import * as fs from "fs";
import * as path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * V3 (HLS) / V4 (DASH) - component-level adaptive playback with REAL media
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
  opts: {
    dir: string;
    format?: "hls" | "dash";
    bitrate?: string;
    cacheKey?: string;
  },
): Promise<void> {
  await page.evaluate(
    async ({ manifestPath, dir, format, bitrate, cacheKey }) => {
      const w = window as any;
      const url = `${location.origin}${manifestPath}`;
      const cache = new w.MediaCache({
        name: `${dir}-cache`,
        storage: new w.OPFSStorageAdapter({ directoryName: dir }),
      });
      const handle = w.createAdaptiveStream({
        cache,
        url,
        format,
        bitrate,
        cacheKey,
        hlsLib: w.HlsLib,
        dashLib: w.dashjsLib,
      });
      const video = document.createElement("video");
      video.muted = true;
      (video as any).playsInline = true;
      video.style.width = "320px";
      document.body.appendChild(video);
      // `parentCacheKey` is the composite identity: the explicit cacheKey when given,
      // otherwise the manifest URL (the store derives it from the URL).
      w.__ad = { cache, handle, video, url, parentCacheKey: cacheKey ?? url };
      await handle.attach(video);
      await handle.play();
    },
    {
      manifestPath,
      dir: opts.dir,
      format: opts.format ?? null,
      bitrate: opts.bitrate ?? null,
      cacheKey: opts.cacheKey ?? null,
    },
  );
}

/**
 * Drive playback through the **unified `cache.stream()` façade** (not the
 * `createAdaptiveStream` wrapper): an `.m3u8`/`.mpd` URL (or explicit `format`)
 * must route to the adaptive player wrapped as a `StreamHandle`. Stashes the
 * same `window.__ad` shape (`handle` is a StreamHandle here). When
 * `prefetchSeconds` is set the head is warmed BEFORE attach (the façade returns
 * a `prefetched` promise); attach/play only run when `attach` is true.
 */
async function streamViaFacade(
  page: Page,
  manifestPath: string,
  opts: {
    dir: string;
    format?: "hls" | "dash";
    bitrate?: string;
    prefetchSeconds?: number;
    attach?: boolean;
  },
): Promise<void> {
  await page.evaluate(
    async ({ manifestPath, dir, format, bitrate, prefetchSeconds, attach }) => {
      const w = window as any;
      const url = `${location.origin}${manifestPath}`;
      const cache = new w.MediaCache({
        name: `${dir}-cache`,
        storage: new w.OPFSStorageAdapter({ directoryName: dir }),
      });
      const handle = cache.stream(url, {
        format,
        bitrate,
        prefetchSeconds,
        hlsLib: w.HlsLib,
        dashLib: w.dashjsLib,
      });
      const video = document.createElement("video");
      video.muted = true;
      (video as any).playsInline = true;
      video.style.width = "320px";
      document.body.appendChild(video);
      // `parentCacheKey` is the composite identity the façade resolved for this
      // stream (`handle.cacheKey` === resolveCacheKey(url) - the manifest URL when
      // no explicit cacheKey is given). `memberUrls()` reads it.
      w.__ad = { cache, handle, video, url, parentCacheKey: handle.cacheKey ?? url };
      // Head warm (adaptive prefetch) completes before playback if requested.
      await handle.prefetched;
      if (attach) {
        await handle.attach(video);
        await handle.play();
      }
    },
    {
      manifestPath,
      dir: opts.dir,
      format: opts.format ?? null,
      bitrate: opts.bitrate ?? null,
      prefetchSeconds: opts.prefetchSeconds ?? null,
      attach: opts.attach ?? true,
    },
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
    return w.__ad.cache.composite(w.__ad.parentCacheKey).members().list();
  });
  return (list as Array<{ id: string }>).map((m) => m.id);
}

/** Member ids of the composite parent addressed by an explicit key. */
async function memberUrlsForKey(page: Page, cacheKey: string): Promise<string[]> {
  const list = await page.evaluate(async (k) => {
    const w = window as any;
    return w.__ad.cache.composite(k).members().list();
  }, cacheKey);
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
// V3 - HLS via hls.js + cache loader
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

  test("V3.11 custom cacheKey: members land under the key, not the URL", async ({ page }) => {
    await setupPage(page);
    const cacheKey = `logical-hls-${Date.now()}`;
    await playAdaptive(page, "/cdn/media/hls/master.m3u8", {
      dir: `ad-hlskey-${Date.now()}`,
      cacheKey: cacheKey,
    });
    await assertLiveness(page);

    // Composite members live under the explicit cacheKey…
    const members = await memberUrlsForKey(page, cacheKey);
    expect(members).toContain("manifest");
    expect(members.filter((u) => u.endsWith(".ts")).length).toBeGreaterThan(0);
    // …and NOT under the manifest URL (which would be the legacy identity).
    const byUrl = await page.evaluate(async () => {
      const w = window as any;
      return w.__ad.cache.composite(w.__ad.url).members().list();
    });
    expect(byUrl).toEqual([]);
  });

  test("V3.12 custom cacheKey: two different manifest URLs share one entry (warm 0 segment fetches)", async ({ page }) => {
    test.setTimeout(45_000);
    await setupPage(page);
    const dir = `ad-hlskeywarm-${Date.now()}`;
    const cacheKey = `shared-hls-${Date.now()}`;

    // Cold play manifest URL A (a signed-style query variant).
    await playAdaptive(page, "/cdn/media/hls/master.m3u8?sig=a", { dir, cacheKey: cacheKey });
    await waitForPlayback(page, 3);
    await teardownPlayer(page);

    // Warm play a DIFFERENT manifest URL B sharing the same cacheKey: relative
    // segments resolve to identical URLs, so the shared entry serves them.
    await resetLog(page);
    await playAdaptive(page, "/cdn/media/hls/master.m3u8?sig=b", { dir, cacheKey: cacheKey });
    await waitForPlayback(page, 2);

    const segmentHits = (await originHits(page, "/cdn/media/hls/")).filter((u) =>
      u.endsWith(".ts"),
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
// V3 leftovers - variant switch, live playlist, signed HLS, invalidate
// ===========================================================================
test.describe("V3 HLS adaptive - variants, live, signed, invalidate", () => {
  /**
   * Direct hls.js + createHlsCacheLoader mount (bypasses createAdaptiveStream)
   * for cases that need hls.js knobs the handle doesn't expose (level pinning,
   * buffer limits, per-video signed resolvers).
   */
  async function playHlsDirect(
    page: Page,
    manifestPath: string,
    opts: {
      dir: string;
      hlsConfig?: Record<string, unknown>;
      loaderConfig?: Record<string, unknown>;
      /** Token appended by a resolveSignedUrl resolver (stable per phase). */
      signToken?: string;
    },
  ): Promise<void> {
    await page.evaluate(
      async ({ manifestPath, dir, hlsConfig, loaderConfig, signToken }) => {
        const w = window as any;
        const url = `${location.origin}${manifestPath}`;
        const cache = new w.MediaCache({
          name: `${dir}-cache`,
          storage: new w.OPFSStorageAdapter({ directoryName: dir }),
        });
        const cacheOptions = signToken
          ? {
              resolveSignedUrl: (memberUrl: string) => ({
                url: `${memberUrl}${memberUrl.includes("?") ? "&" : "?"}token=${signToken}`,
                expiresAt: Date.now() + 3_600_000,
              }),
            }
          : undefined;
        const Loader = w.createHlsCacheLoader({ cache, ...loaderConfig, cacheOptions });
        const hls = new w.HlsLib({ loader: Loader, ...hlsConfig });
        const video = document.createElement("video");
        video.muted = true;
        (video as any).playsInline = true;
        document.body.appendChild(video);
        // No explicit cacheKey here, so the composite parent identity is the
        // manifest URL (what `memberUrls()` reads via `parentCacheKey`).
        w.__ad = { cache, hls, video, url, parentCacheKey: url };
        hls.loadSource(url);
        hls.attachMedia(video);
        await video.play().catch(() => {});
      },
      {
        manifestPath,
        dir: opts.dir,
        hlsConfig: opts.hlsConfig ?? {},
        loaderConfig: opts.loaderConfig ?? {},
        signToken: opts.signToken ?? null,
      },
    );
  }

  async function teardownDirect(page: Page): Promise<void> {
    await page.evaluate(() => {
      const w = window as any;
      w.__ad.hls.destroy();
      w.__ad.video.remove();
      w.__ad = undefined;
    });
  }

  test("V3.6 variant switch: members from both variants land under one parent", async ({ page }) => {
    test.setTimeout(45_000);
    await setupPage(page);
    await playHlsDirect(page, "/cdn/media/hls/master.m3u8", {
      dir: `ad-switch-${Date.now()}`,
    });
    // Pin the first variant (v480 - listed first in master.m3u8), play a bit,
    // then force-switch: the setter disables ABR and flushes forward buffer.
    await page.evaluate(() => ((window as any).__ad.hls.currentLevel = 0));
    await waitForPlayback(page, 2);
    await page.evaluate(() => ((window as any).__ad.hls.currentLevel = 1));
    await waitForPlayback(page, 4, 30_000);

    const members = await memberUrls(page);
    expect(members).toContain("manifest");
    expect(members.some((u) => u.includes("v480.m3u8"))).toBe(true);
    expect(members.some((u) => u.includes("v240.m3u8"))).toBe(true);
    expect(members.some((u) => /v480_\d+\.ts/.test(u))).toBe(true);
    expect(members.some((u) => /v240_\d+\.ts/.test(u))).toBe(true);
  });

  test("V3.9 live playlist: refreshes re-fetch the playlist and playback continues", async ({ page }) => {
    test.setTimeout(60_000);
    await setupPage(page);
    await resetLog(page);
    const tag = `live-${Date.now()}`;
    // manifestTtl 1 s: a live playlist must revalidate on (2 s) reload ticks -
    // the default 10 s TTL would serve the stale playlist and never see the
    // appended segments.
    await playHlsDirect(page, `/cdn/live/${tag}.m3u8`, {
      dir: `ad-live-${tag}`,
      loaderConfig: { manifestTtl: 1 },
    });

    // The origin reveals one more 2 s segment per poll (5 total, then
    // ENDLIST): reaching 6 s of playback REQUIRES ≥2 successful refreshes.
    await waitForPlayback(page, 6, 45_000);

    const playlistHits = await originHits(page, `/cdn/live/${tag}.m3u8`);
    expect(playlistHits.length).toBeGreaterThanOrEqual(3);
    // Segments revealed only by later refreshes were fetched and played.
    expect((await originHits(page, "v240_003.ts")).length).toBeGreaterThan(0);
  });

  test("V3.10 signed HLS: 403 on a stale persisted token → exactly one re-resolve, playback continues", async ({ page }) => {
    test.setTimeout(60_000);
    await setupPage(page);
    const stem = `hls403-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const dir = `ad-signed-${stem}`;
    const SEG = "/cdn/media/hls/v480_001.ts";

    // Phase 1 - seed: play the v480 media playlist with token p1; every
    // member fetch carries it and succeeds. The loader persists the signed
    // URLs (sidecar) alongside the OPFS entry.
    await playHlsDirect(page, "/cdn/media/hls/v480.m3u8", {
      dir,
      signToken: `${stem}-p1`,
    });
    await waitForPlayback(page, 2);
    await teardownDirect(page);

    // Revoke p1 server-side: the persisted signed URLs are now stale even
    // though their local expiry still looks valid.
    await page.evaluate(
      (t) => fetch(`/__signed-revoke?token=${t}`, { method: "POST" }),
      `${stem}-p1`,
    );

    // Evict one cached segment member (via a throwaway cache over the same
    // OPFS dir, BEFORE the player starts) so phase-2 playback must refetch
    // it: the loader reuses the persisted p1 URL, gets the 403, re-resolves
    // once (p2) and succeeds. Everything else replays from cache.
    await page.evaluate(
      async ({ dir, seg }) => {
        const w = window as any;
        // Same `name` as the playback cache - the namespace prefix is part
        // of every storage key, so a different name would miss the entry.
        const cache = new w.MediaCache({
          name: `${dir}-cache`,
          storage: new w.OPFSStorageAdapter({ directoryName: dir }),
        });
        await cache
          .composite(`${location.origin}/cdn/media/hls/v480.m3u8`)
          .members()
          .evict(`${location.origin}${seg}`);
        cache.destroy();
      },
      { dir, seg: SEG },
    );

    await resetLog(page);
    await playHlsDirect(page, "/cdn/media/hls/v480.m3u8", {
      dir,
      signToken: `${stem}-p2`,
    });
    await waitForPlayback(page, 4, 30_000);

    const segHits = await originHits(page, SEG);
    // Exactly two fetches of the evicted segment: stale p1 (403) → fresh p2 (200).
    expect(
      segHits,
      `expected [p1, p2] fetches of ${SEG}; got: ${segHits.join(", ")}`,
    ).toHaveLength(2);
    expect(segHits[0]).toContain(`token=${stem}-p1`);
    expect(segHits[1]).toContain(`token=${stem}-p2`);
  });

  test("V3.11 invalidate(parentKey): all members gone, bytes reclaimed", async ({ page }) => {
    test.setTimeout(45_000);
    await setupPage(page);
    await playAdaptive(page, "/cdn/media/hls/master.m3u8", {
      dir: `ad-inval-${Date.now()}`,
    });
    await waitForPlayback(page, 2);

    const before = await page.evaluate(async () => {
      const w = window as any;
      w.__ad.handle.cancel();
      const members = await w.__ad.cache.composite(w.__ad.url).members().list();
      const stats = await w.__ad.cache.stats();
      return { members, totalSize: stats.totalSizeBytes };
    });
    expect(before.members.length).toBeGreaterThan(2);
    expect(before.members.every((m: { present: boolean }) => m.present)).toBe(true);
    expect(before.totalSize).toBeGreaterThan(0);

    const after = await page.evaluate(async () => {
      const w = window as any;
      await w.__ad.cache.invalidate(w.__ad.url);
      const members = await w.__ad.cache.composite(w.__ad.url).members().list();
      const stats = await w.__ad.cache.stats();
      return { members, totalSize: stats.totalSizeBytes };
    });
    // Every member's bytes are gone (presence derives from Layer-1 coverage).
    expect(after.members.every((m: { present: boolean }) => !m.present)).toBe(true);
    expect(after.totalSize).toBeLessThan(before.totalSize);
  });
});

// ===========================================================================
// V3.12–V3.15 - bitrate cap (NEW) + unified cache.stream() façade (NEW)
// ===========================================================================
// These exercise capabilities that did not exist before the `bitrate` knob and
// the format-aware `cache.stream()` façade landed. Fixture variants:
//   v480 → BANDWIDTH=900000 (segments v480_NNN.ts)
//   v240 → BANDWIDTH=380000 (segments v240_NNN.ts)
// so a cap strictly between them (e.g. "500k") must pin the LOW rendition, and
// the segment-name split gives an unambiguous which-rendition-played assertion.
test.describe("V3 HLS adaptive - bitrate cap + unified stream() façade", () => {
  test('V3.12 bitrate:"lowest" pins the low rendition: only v240 segments, zero v480', async ({ page }) => {
    test.setTimeout(45_000);
    await setupPage(page);
    await resetLog(page);
    await playAdaptive(page, "/cdn/media/hls/master.m3u8", {
      dir: `ad-cap-low-${Date.now()}`,
      bitrate: "lowest",
    });
    await assertLiveness(page);
    await waitForPlayback(page, 4, 30_000);

    // Members: low-rendition segments present, high-rendition segments absent.
    const members = await memberUrls(page);
    expect(members.filter((u) => /v240_\d+\.ts/.test(u)).length).toBeGreaterThan(0);
    expect(members.some((u) => /v480_\d+\.ts/.test(u))).toBe(false);

    // Origin: the player never even requested a high-rendition segment.
    const v480Hits = (await originHits(page, "/cdn/media/hls/")).filter((u) =>
      /v480_\d+\.ts/.test(u),
    );
    expect(v480Hits, `expected no v480 segment fetches; got: ${v480Hits.join(", ")}`).toEqual([]);
  });

  test('V3.12b numeric bitrate cap ("500k") selects the highest rendition ≤ cap (v240)', async ({ page }) => {
    test.setTimeout(45_000);
    await setupPage(page);
    await resetLog(page);
    // 380k (v240) < 500k < 900k (v480) → the cap admits only v240.
    await playAdaptive(page, "/cdn/media/hls/master.m3u8", {
      dir: `ad-cap-num-${Date.now()}`,
      bitrate: "500k",
    });
    await assertLiveness(page);
    await waitForPlayback(page, 4, 30_000);

    const v480Hits = (await originHits(page, "/cdn/media/hls/")).filter((u) =>
      /v480_\d+\.ts/.test(u),
    );
    expect(v480Hits, `numeric cap must exclude v480; got: ${v480Hits.join(", ")}`).toEqual([]);
    const v240Hits = (await originHits(page, "/cdn/media/hls/")).filter((u) =>
      /v240_\d+\.ts/.test(u),
    );
    expect(v240Hits.length).toBeGreaterThan(0);
  });

  test("V3.13 cache.stream() façade routes an .m3u8 to the adaptive player and decodes", async ({ page }) => {
    test.setTimeout(45_000);
    await setupPage(page);
    await streamViaFacade(page, "/cdn/media/hls/master.m3u8", {
      dir: `ad-facade-hls-${Date.now()}`,
    });
    await assertLiveness(page);

    // Adaptive handles expose the composite parent + report serviceWorker=false,
    // and `session` is deliberately unavailable (hls.js owns the MSE buffer).
    const members = await memberUrls(page);
    expect(members).toContain("manifest");
    expect(members.filter((u) => u.endsWith(".ts")).length).toBeGreaterThan(0);

    const shape = await page.evaluate(() => {
      const w = window as any;
      let sessionThrew = false;
      try {
        void w.__ad.handle.session;
      } catch {
        sessionThrew = true;
      }
      return { serviceWorker: w.__ad.handle.serviceWorker, sessionThrew };
    });
    expect(shape.serviceWorker).toBe(false);
    expect(shape.sessionThrew).toBe(true);
  });

  test("V3.14 façade adaptive prefetchSeconds warms the selected rendition head; play refetches 0 of it", async ({ page }) => {
    test.setTimeout(60_000);
    await setupPage(page);
    await resetLog(page);
    // Warm the first ~6 s (3× 2 s segments) of the LOW rendition, no attach yet.
    await streamViaFacade(page, "/cdn/media/hls/master.m3u8", {
      dir: `ad-facade-pf-${Date.now()}`,
      bitrate: "lowest",
      prefetchSeconds: 6,
      attach: false,
    });

    // Head warmed = low-rendition segments only, before any playback.
    const warmed = await memberUrls(page);
    expect(warmed.filter((u) => /v240_\d+\.ts/.test(u)).length).toBeGreaterThan(0);
    expect(warmed.some((u) => /v480_\d+\.ts/.test(u))).toBe(false);
    const warmV240Hits = (await originHits(page, "/cdn/media/hls/")).filter((u) =>
      /v240_\d+\.ts/.test(u),
    );
    expect(warmV240Hits.length).toBeGreaterThan(0);

    // Now attach + play; the warmed head must replay from cache (0 re-fetch).
    await resetLog(page);
    await page.evaluate(async () => {
      const w = window as any;
      await w.__ad.handle.attach(w.__ad.video);
      await w.__ad.handle.play();
    });
    await waitForPlayback(page, 4, 30_000);

    const refetchHead = (await originHits(page, "/cdn/media/hls/")).filter(
      (u) => /v240_000\.ts/.test(u) || /v240_001\.ts/.test(u),
    );
    expect(
      refetchHead,
      `warmed head segments must not re-fetch; got: ${refetchHead.join(", ")}`,
    ).toEqual([]);
  });
});

// ===========================================================================
// V4 - DASH via dash.js + cache interceptor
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

  test("V4.4 custom cacheKey: members land under the key; two manifest URLs share one entry (warm 0 fetches)", async ({ page }) => {
    test.setTimeout(45_000);
    await setupPage(page);
    const dir = `ad-dashkeywarm-${Date.now()}`;
    const cacheKey = `shared-dash-${Date.now()}`;

    // Cold play manifest URL A; assert members land under the explicit key.
    await playAdaptive(page, "/cdn/media/dash/manifest.mpd?sig=a", {
      dir,
      cacheKey: cacheKey,
    });
    await waitForPlayback(page, 3);
    const members = await memberUrlsForKey(page, cacheKey);
    expect(members).toContain("manifest");
    expect(members.filter((u) => u.includes("seg_")).length).toBeGreaterThan(0);
    const byUrl = await page.evaluate(async () => {
      const w = window as any;
      return w.__ad.cache.composite(w.__ad.url).members().list();
    });
    expect(byUrl).toEqual([]);
    await teardownPlayer(page);

    // Warm play a DIFFERENT manifest URL B sharing the same cacheKey.
    await resetLog(page);
    await playAdaptive(page, "/cdn/media/dash/manifest.mpd?sig=b", {
      dir,
      cacheKey: cacheKey,
    });
    await waitForPlayback(page, 2);
    const segmentHits = (await originHits(page, "/cdn/media/dash/")).filter(
      (u) => u.includes("seg_") || u.includes("init_"),
    );
    expect(segmentHits).toEqual([]);
  });

  test("V4.3 cache.stream() façade routes an .mpd to dash.js and decodes", async ({ page }) => {
    test.setTimeout(45_000);
    await setupPage(page);
    await streamViaFacade(page, "/cdn/media/dash/manifest.mpd", {
      dir: `ad-facade-dash-${Date.now()}`,
    });
    await assertLiveness(page);

    const members = await memberUrls(page);
    expect(members).toContain("manifest");
    expect(members.some((u) => /init_\d+\.m4s/.test(u))).toBe(true);
    expect(members.some((u) => /seg_\d+_\d+\.m4s/.test(u))).toBe(true);

    const shape = await page.evaluate(() => {
      const w = window as any;
      return { serviceWorker: w.__ad.handle.serviceWorker };
    });
    expect(shape.serviceWorker).toBe(false);
  });
});
