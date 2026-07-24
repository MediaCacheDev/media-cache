import { test, expect, type Page } from "@playwright/test";

/**
 * Browser-level integration tests for HLS + DASH caching.
 *
 * Exercises the public surfaces consumers actually use:
 *
 *   HLS
 *     parseHlsManifest, createHlsSession, createHlsCacheLoader
 *     (the hls.js-shaped Loader returned by createHlsCacheLoader is driven
 *      directly — we don't need to pull hls.js in; we just need the same
 *      context/callbacks shape it would invoke.)
 *
 *   DASH
 *     parseDashMpd, createDashSession, attachDashCacheInterceptor
 *     (the dash.js-shaped MediaPlayer is stubbed similarly.)
 *
 * CDN routes (/cdn/hls/*, /cdn/dash/*) are served by e2e/vite.config.ts
 * and logged to /__test-request-log?ns=hlsdash so we can assert cache
 * vs. network behaviour end-to-end.
 */

async function setupPage(page: Page) {
  await page.goto("/");
  await page.waitForFunction(() => (window as any).HARNESS_READY === true);
}

async function resetLog(page: Page) {
  await page.evaluate(() =>
    fetch("/__test-request-log?ns=hlsdash", { method: "DELETE" }),
  );
}

async function getLog(
  page: Page,
): Promise<{ url: string; headers: Record<string, string> }[]> {
  return page.evaluate(async () => {
    const r = await fetch("/__test-request-log?ns=hlsdash");
    return r.json();
  });
}

function countMatching(
  log: { url: string }[],
  matcher: RegExp | string,
): number {
  return log.filter((r) =>
    typeof matcher === "string" ? r.url.includes(matcher) : matcher.test(r.url),
  ).length;
}

test.describe("HLS integration", () => {
  test.beforeEach(async ({ page }) => {
    await setupPage(page);
    await resetLog(page);
  });

  test("parseHlsManifest round-trips a served media playlist", async ({
    page,
  }) => {
    const result = await page.evaluate(async () => {
      const url = `${location.origin}/cdn/hls/720p.m3u8`;
      const resp = await fetch(url);
      const text = await resp.text();
      const parsed = (window as any).parseHlsManifest(text, url) as {
        type: string;
        segments?: { uri: string }[];
      };
      return {
        type: parsed.type,
        segCount: parsed.segments?.length ?? 0,
        firstSegUri: parsed.segments?.[0].uri ?? null,
      };
    });

    expect(result.type).toBe("media");
    expect(result.segCount).toBe(3);
    expect(result.firstSegUri).toMatch(/\/cdn\/hls\/720p\/seg0\.ts$/);
  });

  test("createHlsSession(master) parses master + auto-selects first variant", async ({
    page,
  }) => {
    const result = await page.evaluate(async () => {
      const url = `${location.origin}/cdn/hls/master.m3u8`;
      const session = await (window as any).createHlsSession(
        url,
        (u: string, init?: RequestInit) => fetch(u, init),
      );
      const segments = await session.getSegments();
      return {
        variantCount: session.variants.length,
        firstVariantUri: session.variants[0].uri,
        mediaSegCount: segments.length,
        streamType: session.streamType,
      };
    });

    expect(result.variantCount).toBe(2);
    expect(result.firstVariantUri).toMatch(/720p\.m3u8$/);
    expect(result.mediaSegCount).toBe(3);
    expect(result.streamType).toBe("vod");
  });

  test("prefetchSegments caches segments; re-prefetch makes zero extra network hits", async ({
    page,
  }) => {
    const cacheName = `hls-prefetch-${Date.now()}`;

    await page.evaluate(async (name: string) => {
      const cache = (window as any).createMediaCache({ name });
      const session = await (window as any).createHlsSession(
        `${location.origin}/cdn/hls/master.m3u8`,
        (u: string, init?: RequestInit) => fetch(u, init),
      );
      await session.prefetchSegments(cache, 0, 3);
    }, cacheName);

    const firstLog = await getLog(page);
    const firstSegHits = countMatching(firstLog, /\/cdn\/hls\/720p\/seg\d\.ts/);
    expect(firstSegHits).toBe(3);

    await resetLog(page);

    await page.evaluate(async (name: string) => {
      const cache = (window as any).createMediaCache({ name });
      const session = await (window as any).createHlsSession(
        `${location.origin}/cdn/hls/master.m3u8`,
        (u: string, init?: RequestInit) => fetch(u, init),
      );
      await session.prefetchSegments(cache, 0, 3);
    }, cacheName);

    const secondLog = await getLog(page);
    expect(countMatching(secondLog, /\/cdn\/hls\/720p\/seg\d\.ts/)).toBe(0);
  });

  test("createHlsCacheLoader.load(manifest): round-trips text data; 2nd load hits cache", async ({
    page,
  }) => {
    const nonce = `loaderman${Date.now()}`;
    const result = await page.evaluate(async (n: string) => {
      const cache = (window as any).createMediaCache({ name: `hls-${n}` });
      const LoaderClass = (window as any).createHlsCacheLoader({ cache });

      const ctx = {
        url: `${location.origin}/cdn/hls/720p.m3u8?nonce=${n}`,
        responseType: "text",
        type: "level",
      };

      const runLoad = () =>
        new Promise<string>((resolve, reject) => {
          const loader = new LoaderClass();
          loader.load(
            ctx,
            { maxRetry: 0, retryDelay: 0, maxRetryDelay: 0, timeout: 5000 },
            {
              onSuccess: (resp: { data: string }) => resolve(resp.data),
              onError: (err: { text: string }) => reject(new Error(err.text)),
            },
          );
        });

      const firstData = await runLoad();
      const secondData = await runLoad();

      return {
        firstIsText: typeof firstData === "string",
        firstHasEXTM3U: firstData.startsWith("#EXTM3U"),
        secondMatchesFirst: firstData === secondData,
      };
    }, nonce);

    expect(result.firstIsText).toBe(true);
    expect(result.firstHasEXTM3U).toBe(true);
    expect(result.secondMatchesFirst).toBe(true);

    const log = await getLog(page);
    expect(countMatching(log, nonce)).toBe(1);
  });

  test("createHlsCacheLoader.load(segment): ArrayBuffer round-trip; 2nd load hits cache", async ({
    page,
  }) => {
    const nonce = `loaderseg${Date.now()}`;
    const result = await page.evaluate(async (n: string) => {
      const cache = (window as any).createMediaCache({ name: `hls-${n}` });
      const LoaderClass = (window as any).createHlsCacheLoader({ cache });

      const ctx = {
        url: `${location.origin}/cdn/hls/720p/seg0.ts?size=512&nonce=${n}`,
        responseType: "arraybuffer",
        type: "fragment",
      };

      const runLoad = () =>
        new Promise<ArrayBuffer>((resolve, reject) => {
          const loader = new LoaderClass();
          loader.load(
            ctx,
            { maxRetry: 0, retryDelay: 0, maxRetryDelay: 0, timeout: 5000 },
            {
              onSuccess: (resp: { data: ArrayBuffer }) => resolve(resp.data),
              onError: (err: { text: string }) => reject(new Error(err.text)),
            },
          );
        });

      const firstBuf = await runLoad();
      const secondBuf = await runLoad();

      const a = new Uint8Array(firstBuf);
      const b = new Uint8Array(secondBuf);
      let bytesMatch = a.byteLength === b.byteLength;
      if (bytesMatch) {
        for (let i = 0; i < a.length; i++) {
          if (a[i] !== b[i]) {
            bytesMatch = false;
            break;
          }
        }
      }
      return { size: a.byteLength, bytesMatch };
    }, nonce);

    expect(result.size).toBe(512);
    expect(result.bytesMatch).toBe(true);

    const log = await getLog(page);
    expect(countMatching(log, nonce)).toBe(1);
  });

  test("createHlsCacheLoader.load(key): cached with key TTL; subsequent load serves from cache", async ({
    page,
  }) => {
    const nonce = `loaderkey${Date.now()}`;
    const result = await page.evaluate(async (n: string) => {
      const cache = (window as any).createMediaCache({ name: `hls-${n}` });
      const LoaderClass = (window as any).createHlsCacheLoader({ cache });

      const ctx = {
        url: `${location.origin}/cdn/hls/key.bin?nonce=${n}`,
        responseType: "arraybuffer",
        type: "key",
      };

      const runLoad = () =>
        new Promise<number>((resolve, reject) => {
          const loader = new LoaderClass();
          loader.load(
            ctx,
            { maxRetry: 0, retryDelay: 0, maxRetryDelay: 0, timeout: 5000 },
            {
              onSuccess: (resp: { data: ArrayBuffer }) =>
                resolve(resp.data.byteLength),
              onError: (err: { text: string }) => reject(new Error(err.text)),
            },
          );
        });

      const first = await runLoad();
      const second = await runLoad();
      return { first, second };
    }, nonce);

    expect(result.first).toBe(16);
    expect(result.second).toBe(16);

    const log = await getLog(page);
    expect(countMatching(log, nonce)).toBe(1);
  });

  test("createHlsCacheLoader.abort(): silences onSuccess/onError callbacks", async ({
    page,
  }) => {
    // Contract: after abort(), onSuccess/onError are NOT invoked.
    // See hls-cache-loader.ts — both the .then and .catch blocks guard on
    // `this._destroyed || this.stats.aborted` and return silently.
    // Whether the underlying fetch beats abort to the disk is a timing
    // concern that the unit tests already cover; at the e2e layer we just
    // verify the public callback contract against a real AbortController.
    const nonce = `loaderabort${Date.now()}`;
    const result = await page.evaluate(async (n: string) => {
      const cache = (window as any).createMediaCache({ name: `hls-${n}` });
      const LoaderClass = (window as any).createHlsCacheLoader({ cache });

      const url = `${location.origin}/cdn/hls/720p/seg1.ts?size=1024&nonce=${n}`;
      const ctx = { url, responseType: "arraybuffer", type: "fragment" };
      const loader = new LoaderClass();

      let successFired = false;
      let errorFired = false;
      loader.load(
        ctx,
        { maxRetry: 0, retryDelay: 0, maxRetryDelay: 0, timeout: 5000 },
        {
          onSuccess: () => {
            successFired = true;
          },
          onError: () => {
            errorFired = true;
          },
        },
      );
      loader.abort();

      await new Promise((r) => setTimeout(r, 200));

      return {
        successFired,
        errorFired,
        aborted: loader.stats.aborted,
      };
    }, nonce);

    expect(result.aborted).toBe(true);
    expect(result.successFired).toBe(false);
    expect(result.errorFired).toBe(false);
  });
});

test.describe("DASH integration", () => {
  test.beforeEach(async ({ page }) => {
    await setupPage(page);
    await resetLog(page);
  });

  test("parseDashMpd round-trips a served MPD manifest", async ({ page }) => {
    const result = await page.evaluate(async () => {
      const url = `${location.origin}/cdn/dash/manifest.mpd`;
      const resp = await fetch(url);
      const text = await resp.text();
      const mpd = (window as any).parseDashMpd(text, url) as {
        type: string;
        mediaPresentationDuration: number | null;
        periods: { adaptationSets: { representations: { id: string }[] }[] }[];
      };
      const allRepIds: string[] = [];
      for (const p of mpd.periods) {
        for (const as of p.adaptationSets) {
          for (const rep of as.representations) allRepIds.push(rep.id);
        }
      }
      return {
        type: mpd.type,
        duration: mpd.mediaPresentationDuration,
        repIds: allRepIds,
      };
    });

    expect(result.type).toBe("static");
    expect(result.duration).toBe(20);
    expect(result.repIds).toEqual(["v720", "v480", "audio_en"]);
  });

  test("createDashSession exposes video reps sorted by bandwidth", async ({
    page,
  }) => {
    const result = await page.evaluate(async () => {
      const session = await (window as any).createDashSession(
        `${location.origin}/cdn/dash/manifest.mpd`,
        (u: string, init?: RequestInit) => fetch(u, init),
      );
      const video = session.getVideoRepresentations();
      const audio = session.getAudioRepresentations();
      return {
        videoIds: video.map((r: any) => r.id),
        videoBw: video.map((r: any) => r.bandwidth),
        audioIds: audio.map((r: any) => r.id),
      };
    });

    expect(result.videoIds).toEqual(["v480", "v720"]);
    expect(result.videoBw).toEqual([600000, 1500000]);
    expect(result.audioIds).toEqual(["audio_en"]);
  });

  test("DashSession.prefetchSegments caches segments; re-prefetch serves from cache", async ({
    page,
  }) => {
    const cacheName = `dash-prefetch-${Date.now()}`;

    await page.evaluate(async (name: string) => {
      const cache = (window as any).createMediaCache({ name });
      const session = await (window as any).createDashSession(
        `${location.origin}/cdn/dash/manifest.mpd`,
        (u: string, init?: RequestInit) => fetch(u, init),
      );
      await session.prefetchSegments(cache, "v720", 0, 3);
    }, cacheName);

    const log1 = await getLog(page);
    const segHits1 = countMatching(log1, /\/cdn\/dash\/video_v720_seg\d\.m4s/);
    expect(segHits1).toBe(3);

    await resetLog(page);

    await page.evaluate(async (name: string) => {
      const cache = (window as any).createMediaCache({ name });
      const session = await (window as any).createDashSession(
        `${location.origin}/cdn/dash/manifest.mpd`,
        (u: string, init?: RequestInit) => fetch(u, init),
      );
      await session.prefetchSegments(cache, "v720", 0, 3);
    }, cacheName);

    const log2 = await getLog(page);
    expect(countMatching(log2, /\/cdn\/dash\/video_v720_seg\d\.m4s/)).toBe(0);
  });

  test("attachDashCacheInterceptor: response interceptor writes to cache", async ({
    page,
  }) => {
    const result = await page.evaluate(async () => {
      const cache = (window as any).createMediaCache({
        name: `dash-intercept-resp-${Date.now()}`,
      });

      let reqFn: any = null;
      let respFn: any = null;
      const fakePlayer = {
        addRequestInterceptor: (fn: any) => {
          reqFn = fn;
        },
        addResponseInterceptor: (fn: any) => {
          respFn = fn;
        },
        removeRequestInterceptor: () => {
          reqFn = null;
        },
        removeResponseInterceptor: () => {
          respFn = null;
        },
      };

      const detach = (window as any).attachDashCacheInterceptor(
        fakePlayer,
        cache,
      );

      const url = `https://fake.example.com/v720/seg0.m4s?token=abc`;
      const buf = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]).buffer;
      const fakeResponse = {
        url,
        status: 200,
        statusText: "OK",
        headers: { "content-type": "video/iso.segment" },
        data: buf,
      };
      await respFn(fakeResponse);

      // The segment is now a member under the stream's composite parent (the
      // single-query-param URL normalises to itself, so parent === url here).
      const stored = await cache.composite(url).members().read(url);

      detach();

      return {
        stored: stored ? stored.byteLength : 0,
        firstByte: stored ? new Uint8Array(stored)[0] : -1,
        reqFnBeforeDetach: reqFn !== null,
      };
    });

    expect(result.stored).toBe(8);
    expect(result.firstByte).toBe(1);
  });

  test("attachDashCacheInterceptor: request interceptor rewrites cached URLs to blob URLs", async ({
    page,
  }) => {
    const result = await page.evaluate(async () => {
      const cache = (window as any).createMediaCache({
        name: `dash-intercept-req-${Date.now()}`,
      });

      let reqFn: any = null;
      let respFn: any = null;
      const fakePlayer = {
        addRequestInterceptor: (fn: any) => {
          reqFn = fn;
        },
        addResponseInterceptor: (fn: any) => {
          respFn = fn;
        },
        removeRequestInterceptor: () => {
          reqFn = null;
        },
        removeResponseInterceptor: () => {
          respFn = null;
        },
      };

      const detach = (window as any).attachDashCacheInterceptor(
        fakePlayer,
        cache,
      );

      const url = `https://fake.example.com/v720/seg1.m4s?token=xyz`;
      const buf = new Uint8Array([10, 20, 30, 40]).buffer;

      await respFn({
        url,
        status: 200,
        headers: { "content-type": "video/iso.segment" },
        data: buf,
      });

      const miss = await reqFn({ url: "https://fake.example.com/not-cached" });
      const hit = await reqFn({ url });

      let blobBytes: number[] = [];
      if (hit.url.startsWith("blob:")) {
        const r = await fetch(hit.url);
        const b = await r.arrayBuffer();
        blobBytes = Array.from(new Uint8Array(b));
      }

      detach();

      return {
        missUrl: miss.url,
        hitIsBlob: hit.url.startsWith("blob:"),
        blobBytes,
      };
    });

    expect(result.missUrl).toBe("https://fake.example.com/not-cached");
    expect(result.hitIsBlob).toBe(true);
    expect(result.blobBytes).toEqual([10, 20, 30, 40]);
  });

  test("attachDashCacheInterceptor.detach() removes both interceptors + revokes blob URLs", async ({
    page,
  }) => {
    const result = await page.evaluate(async () => {
      const cache = (window as any).createMediaCache({
        name: `dash-detach-${Date.now()}`,
      });

      let reqFn: any = null;
      let respFn: any = null;
      let reqRemoved = false;
      let respRemoved = false;
      const fakePlayer = {
        addRequestInterceptor: (fn: any) => {
          reqFn = fn;
        },
        addResponseInterceptor: (fn: any) => {
          respFn = fn;
        },
        removeRequestInterceptor: () => {
          reqFn = null;
          reqRemoved = true;
        },
        removeResponseInterceptor: () => {
          respFn = null;
          respRemoved = true;
        },
      };

      const detach = (window as any).attachDashCacheInterceptor(
        fakePlayer,
        cache,
      );

      const url = `https://fake.example.com/v720/seg2.m4s`;
      await respFn({
        url,
        status: 200,
        headers: { "content-type": "video/iso.segment" },
        data: new Uint8Array([9, 9, 9]).buffer,
      });
      const rewritten = await reqFn({ url });
      const blobUrl: string = rewritten.url;

      detach();

      // After detach, fetching the blob URL should fail (revoked).
      let blobStillLive = true;
      try {
        await fetch(blobUrl);
      } catch {
        blobStillLive = false;
      }

      return {
        reqRemoved,
        respRemoved,
        reqFnAfter: reqFn === null,
        blobStillLive,
        blobUrlRewrote: blobUrl.startsWith("blob:"),
      };
    });

    expect(result.reqRemoved).toBe(true);
    expect(result.respRemoved).toBe(true);
    expect(result.reqFnAfter).toBe(true);
    expect(result.blobUrlRewrote).toBe(true);
    expect(result.blobStillLive).toBe(false);
  });
});
