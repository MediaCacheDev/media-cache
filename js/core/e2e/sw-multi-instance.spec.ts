import { test, expect, type Page } from "@playwright/test";

/**
 * E2E tests for multi-instance Service Worker routing via __mc query string.
 *
 * Uses a dedicated SW (test-sw-multi-instance.ts) configured with:
 *   - top-level: cacheName "mc-default"
 *   - instances.images: cacheName "mc-images"
 *   - instances.video: cacheName "mc-video"
 *
 * Each MediaCache instance on the main thread writes to its matching
 * Cache API bucket. The SW routes __mc-tagged requests to the correct bucket.
 */

async function setupPage(page: Page) {
  await page.goto("/");
  await page.waitForFunction(() => (window as any).HARNESS_READY === true);
  await page.evaluate(async () => {
    await (window as any).registerSW("/test-sw-multi-instance.ts");
  });
  expect(
    await page.evaluate(() => (window as any).isServiceWorkerControlling()),
  ).toBe(true);
}

test.describe("Multi-instance SW routing (__mc)", () => {
  test.beforeEach(async ({ page }) => {
    await setupPage(page);
  });

  test("immediateUri includes __mc tag when name is set", async ({ page }) => {
    const uri = await page.evaluate(async () => {
      const cache = new (window as any).MediaCache({
        name: "images",
        storage: new (window as any).CacheApiStorageAdapter({
          cacheName: "mc-images",
        }),
        serviceWorkerControlled: true,
      });

      const url = `${location.origin}/cdn/mc-tag-${Date.now()}.bin`;
      const handle = cache.get(url, { strategy: "cache-first" });
      // Read the live Handle.src (not the awaited CachedMedia)
      const immediateUri = handle.src;
      await handle;
      return immediateUri;
    });

    expect(uri).toContain("__mc=images");
  });

  test("immediateUri has no __mc tag when name is not set", async ({
    page,
  }) => {
    const uri = await page.evaluate(async () => {
      // No `name`, which is the whole point: the tag exists to route between
      // named instances, so an unnamed cache must not emit one.
      const cache = new (window as any).MediaCache({
        serviceWorkerControlled: true,
      });

      const url = `${location.origin}/cdn/mc-notag-${Date.now()}.bin`;
      const handle = await cache.get(url, { strategy: "cache-first" });
      return handle.src;
    });

    expect(uri).not.toContain("__mc");
  });

  test("two named instances write and serve from separate cache buckets", async ({
    page,
  }) => {
    const results = await page.evaluate(async () => {
      const imgCache = new (window as any).MediaCache({
        name: "images",
        storage: new (window as any).CacheApiStorageAdapter({
          cacheName: "mc-images",
        }),
        serviceWorkerControlled: true,
      });

      const vidCache = new (window as any).MediaCache({
        name: "video",
        storage: new (window as any).CacheApiStorageAdapter({
          cacheName: "mc-video",
        }),
        serviceWorkerControlled: true,
      });

      const ts = Date.now();
      const imgUrl = `${location.origin}/cdn/img-${ts}.jpg`;
      const vidUrl = `${location.origin}/cdn/vid-${ts}.mp4`;

      // Seed both caches via cache-first (fetches from origin, stores in
      // their respective Cache API buckets)
      await imgCache.get(imgUrl, { strategy: "cache-first" });
      await vidCache.get(vidUrl, { strategy: "cache-first" });

      // Now fetch via SW using the __mc-tagged URIs.
      // The SW should route each to the correct bucket.
      const imgHandle = await imgCache.get(imgUrl, { strategy: "cache-first" });
      const vidHandle = await vidCache.get(vidUrl, { strategy: "cache-first" });

      // Verify both came from cache (SW served them)
      return {
        imgFromCache: imgHandle.fromCache,
        vidFromCache: vidHandle.fromCache,
      };
    });

    expect(results.imgFromCache).toBe(true);
    expect(results.vidFromCache).toBe(true);
  });

  test("no crosstalk: data in images bucket is not served for video requests", async ({
    page,
  }) => {
    const results = await page.evaluate(async () => {
      const imgCache = new (window as any).MediaCache({
        name: "images",
        storage: new (window as any).CacheApiStorageAdapter({
          cacheName: "mc-images",
        }),
        serviceWorkerControlled: true,
      });

      const vidCache = new (window as any).MediaCache({
        name: "video",
        storage: new (window as any).CacheApiStorageAdapter({
          cacheName: "mc-video",
        }),
        serviceWorkerControlled: true,
      });

      const ts = Date.now();
      const sharedPath = `/cdn/shared-${ts}.bin`;
      const url = `${location.origin}${sharedPath}`;

      // Only seed the images cache
      await imgCache.get(url, { strategy: "cache-first" });

      // Video cache should NOT find this in its bucket - it should
      // hit the origin (cache miss for "mc-video" bucket)
      const vidResult = await vidCache.get(url, { strategy: "cache-first" });
      return { vidFromCache: vidResult.fromCache };
    });

    // Video request hit origin because mc-video bucket was empty
    expect(results.vidFromCache).toBe(false);
  });

  test("SW serves __mc-tagged fetch() from correct bucket", async ({
    page,
  }) => {
    const text = await page.evaluate(async () => {
      // Write directly to the "mc-images" Cache API bucket
      const adapter = new (window as any).CacheApiStorageAdapter({
        cacheName: "mc-images",
      });
      const payload = "hello-from-images-bucket";
      await adapter.write(
        "/mc-direct-test.txt",
        new TextEncoder().encode(payload).buffer,
      );

      // Fetch with __mc=images - the SW should route to mc-images bucket
      const resp = await fetch("/mc-direct-test.txt?__mc=images");
      return resp.text();
    });

    expect(text).toBe("hello-from-images-bucket");
  });

  test("SW strips __mc before network fallback on cache miss", async ({
    page,
  }) => {
    await page.evaluate(() =>
      fetch("/__test-request-log?ns=mc-strip", { method: "DELETE" }),
    );

    await page.evaluate(async () => {
      // Fetch with __mc but nothing in cache → SW falls through to network
      // The origin should see the clean URL (without __mc)
      await fetch(`/cdn/mc-strip-${Date.now()}.bin?__mc=images`);
    });

    const log: { url: string }[] = await page.evaluate(async () => {
      const r = await fetch("/__test-request-log?ns=mc-strip");
      return r.json();
    });

    expect(log.length).toBe(1);
    expect(log[0].url).not.toContain("__mc");
  });

  test("browser-initiated <img> load with __mc is served by SW", async ({
    page,
  }) => {
    const loaded = await page.evaluate(async () => {
      // Pre-populate the mc-images bucket
      const adapter = new (window as any).CacheApiStorageAdapter({
        cacheName: "mc-images",
      });
      // 1x1 red PNG
      const pngBytes = Uint8Array.from(atob(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg=="
      ), c => c.charCodeAt(0));
      await adapter.write("/mc-img-test.png", pngBytes.buffer);

      // Create an <img> with __mc-tagged src - SW should intercept and serve
      return new Promise<boolean>((resolve) => {
        const img = document.createElement("img");
        img.onload = () => resolve(true);
        img.onerror = () => resolve(false);
        img.src = "/mc-img-test.png?__mc=images";
        document.body.appendChild(img);
      });
    });

    expect(loaded).toBe(true);
  });

  test("full roundtrip: MediaCache.get() → SW → cached response", async ({
    page,
  }) => {
    await page.evaluate(() =>
      fetch("/__test-request-log?ns=mc-roundtrip", { method: "DELETE" }),
    );

    const results = await page.evaluate(async () => {
      const cache = new (window as any).MediaCache({
        name: "images",
        storage: new (window as any).CacheApiStorageAdapter({
          cacheName: "mc-images",
        }),
        serviceWorkerControlled: true,
      });

      const ts = Date.now();
      const url = `${location.origin}/cdn/mc-rt-${ts}.bin`;

      // First get: cache miss → origin fetch → store in mc-images
      const r1 = await cache.get(url, { strategy: "cache-first" });

      // Second get: cache hit → SW serves from mc-images (no origin hit)
      const h2 = cache.get(url, { strategy: "cache-first" });
      const immediateUri = h2.src;
      const r2 = await h2;

      return {
        r1FromCache: r1.fromCache,
        r2FromCache: r2.fromCache,
        immediateUri: immediateUri as string,
      };
    });

    const log: { url: string }[] = await page.evaluate(async () => {
      const r = await fetch("/__test-request-log?ns=mc-roundtrip");
      return r.json();
    });

    expect(results.r1FromCache).toBe(false);
    expect(results.r2FromCache).toBe(true);
    expect(results.immediateUri).toContain("__mc=images");
    // Only 1 origin hit (the first get)
    expect(log.filter((e) => e.url.includes("/cdn/mc-rt-")).length).toBe(1);
  });
});
