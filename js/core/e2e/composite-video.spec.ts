import { test, expect, type Page } from "@playwright/test";

/**
 * Phase 1.8 — browser e2e for the composite/member video model.
 *
 * Verifies the end-state contract over the real CDN fixtures (e2e/vite.config.ts):
 *  - an HLS / DASH stream warmed via `cache.get(manifest, { range })` lands as
 *    members under ONE composite parent entry;
 *  - a warmed section replays through the hls.js loader with zero network and
 *    survives a "reload" (fresh cache instance over the same storage) → offline;
 *  - a time-bounded `get({ range })` warms only the covering segments;
 *  - an arbitrary file `get({ range: { fromByte, toByte } })` returns the exact
 *    slice and serves a repeat request from cache.
 *
 * The hls.js Loader / dash.js interceptor are driven directly (same context /
 * callback shapes the real libs use) so no third-party player is pulled in.
 */

const NS = "composite";

async function setupPage(page: Page) {
  await page.goto("/");
  await page.waitForFunction(() => (window as any).HARNESS_READY === true);
}

async function resetLog(page: Page) {
  await page.evaluate(() => fetch("/__test-request-log?ns=composite", { method: "DELETE" }));
}

async function getLog(page: Page): Promise<{ url: string; headers: Record<string, string> }[]> {
  return page.evaluate(async () => {
    const r = await fetch("/__test-request-log?ns=composite");
    return r.json();
  });
}

function countMatching(log: { url: string }[], matcher: RegExp | string): number {
  return log.filter((r) =>
    typeof matcher === "string" ? r.url.includes(matcher) : matcher.test(r.url),
  ).length;
}

test.describe("composite video model", () => {
  test.beforeEach(async ({ page }) => {
    await setupPage(page);
    await resetLog(page);
  });

  test("HLS warm: every part is a member under one composite parent", async ({ page }) => {
    const result = await page.evaluate(async () => {
      const cache = (window as any).createMediaCache({ name: `hls-one-${Date.now()}` });
      const master = `${location.origin}/cdn/hls/master.m3u8`;
      await cache.get(master, { range: { fromSec: 0, toSec: 60 } });

      const list = await cache.composite(master).members().list();
      return {
        origin: location.origin,
        ids: list.map((m: any) => m.id),
        allPresent: list.every((m: any) => m.present),
      };
    });

    expect(result.allPresent).toBe(true);
    expect(result.ids).toContain("manifest");
    expect(result.ids).toContain(`${result.origin}/cdn/hls/720p.m3u8`);
    for (let i = 0; i < 3; i++) {
      expect(result.ids).toContain(`${result.origin}/cdn/hls/720p/seg${i}.ts`);
    }
    // Highest variant only — the 480p playlist is never warmed.
    expect(result.ids.some((id: string) => id.includes("480p"))).toBe(false);
  });

  test("DASH warm: init + covering segments are members under one MPD parent", async ({ page }) => {
    const result = await page.evaluate(async () => {
      const cache = (window as any).createMediaCache({ name: `dash-one-${Date.now()}` });
      const mpd = `${location.origin}/cdn/dash/manifest.mpd`;
      await cache.get(mpd, { range: { fromSec: 0, toSec: 6 } });

      const list = await cache.composite(mpd).members().list();
      return {
        origin: location.origin,
        ids: list.map((m: any) => m.id),
        allPresent: list.every((m: any) => m.present),
      };
    });

    expect(result.allPresent).toBe(true);
    expect(result.ids).toContain("manifest");
    expect(result.ids).toContain(`${result.origin}/cdn/dash/video_v720_init.mp4`);
    expect(result.ids.some((id: string) => /video_v720_seg\d+\.m4s$/.test(id))).toBe(true);
    // Highest video rep only (v720) — never the v480 rep.
    expect(result.ids.some((id: string) => id.includes("v480"))).toBe(false);
  });

  test("warmed HLS section replays through the loader offline after reload", async ({ page }) => {
    const name = `hls-offline-${Date.now()}`;

    // Phase A — warm the whole window into a cache instance.
    await page.evaluate(async (n: string) => {
      const cache = (window as any).createMediaCache({ name: n });
      await cache.get(`${location.origin}/cdn/hls/master.m3u8`, { range: { fromSec: 0, toSec: 60 } });
    }, name);

    await resetLog(page);

    // Phase B — fresh cache over the same storage (reload), cache-only loader.
    const replay = await page.evaluate(async (n: string) => {
      const cache = (window as any).createMediaCache({ name: n });
      const Loader = (window as any).createHlsCacheLoader({ cache, strategy: "cache-only" });

      const run = (url: string, type: string, responseType: string) =>
        new Promise<boolean>((resolve) => {
          new Loader().load(
            { url, type, responseType },
            { maxRetry: 0, retryDelay: 0, maxRetryDelay: 0, timeout: 5000 },
            { onSuccess: () => resolve(true), onError: () => resolve(false) },
          );
        });

      const origin = location.origin;
      const ok: boolean[] = [];
      ok.push(await run(`${origin}/cdn/hls/master.m3u8`, "manifest", "text"));
      ok.push(await run(`${origin}/cdn/hls/720p.m3u8`, "level", "text"));
      for (let i = 0; i < 3; i++) {
        ok.push(await run(`${origin}/cdn/hls/720p/seg${i}.ts`, "fragment", "arraybuffer"));
      }
      return ok;
    }, name);

    expect(replay.every(Boolean)).toBe(true);

    // Nothing hit the network during offline replay.
    const log = await getLog(page);
    expect(countMatching(log, /\/cdn\/hls\//)).toBe(0);
  });

  test("section get({ range }) warms only the covering segments", async ({ page }) => {
    await page.evaluate(async () => {
      const cache = (window as any).createMediaCache({ name: `hls-section-${Date.now()}` });
      // Each segment is 9.009s; [0,5) overlaps only seg0.
      await cache.get(`${location.origin}/cdn/hls/master.m3u8`, { range: { fromSec: 0, toSec: 5 } });
    });

    const log = await getLog(page);
    expect(countMatching(log, /\/cdn\/hls\/720p\/seg0\.ts/)).toBe(1);
    expect(countMatching(log, /\/cdn\/hls\/720p\/seg1\.ts/)).toBe(0);
    expect(countMatching(log, /\/cdn\/hls\/720p\/seg2\.ts/)).toBe(0);
    // The manifest and the selected media playlist were still fetched.
    expect(countMatching(log, /\/cdn\/hls\/master\.m3u8/)).toBe(1);
    expect(countMatching(log, /\/cdn\/hls\/720p\.m3u8/)).toBe(1);
  });

  test("arbitrary-file byte-range get returns the exact slice and caches it", async ({ page }) => {
    const nonce = `clip${Date.now()}`;

    const first = await page.evaluate(async (n: string) => {
      const cache = (window as any).createMediaCache({ name: `byterange-${n}` });
      const url = `${location.origin}/cdn/video/${n}.bin?size=10000`;
      const media = await cache.get(url, { range: { fromByte: 100, toByte: 200 } });
      const bytes = new Uint8Array(await media.data());
      return { len: bytes.byteLength, first: bytes[0], last: bytes[bytes.length - 1] };
    }, nonce);

    // toByte is exclusive → 100 bytes; byte at absolute index i is (i & 0xff).
    expect(first.len).toBe(100);
    expect(first.first).toBe(100 & 0xff);
    expect(first.last).toBe(199 & 0xff);

    await resetLog(page);

    const second = await page.evaluate(async (n: string) => {
      const cache = (window as any).createMediaCache({ name: `byterange-${n}` });
      const url = `${location.origin}/cdn/video/${n}.bin?size=10000`;
      const media = await cache.get(url, { range: { fromByte: 100, toByte: 200 } });
      const bytes = new Uint8Array(await media.data());
      return { len: bytes.byteLength, fromCache: media.fromCache };
    }, nonce);

    expect(second.len).toBe(100);
    expect(second.fromCache).toBe(true);

    // The repeat request served entirely from cache — no new network for the file.
    const log = await getLog(page);
    expect(countMatching(log, `${nonce}.bin`)).toBe(0);
  });
});
