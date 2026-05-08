import { test, expect, type Page } from "@playwright/test";

/**
 * Playwright e2e tests for Solid.js bindings.
 *
 * These tests run actual Solid components in a real browser, verifying that
 * createCachedMedia, createCachedSrc, createCachedVideo, createCacheState,
 * and the CachedImage component all work correctly with client-side reactivity
 * (not SSR passthrough mode).
 */

async function setup(page: Page) {
  await page.goto("/solid.html");
  await page.waitForFunction(() => (window as any).SOLID_READY === true, null, {
    timeout: 10_000,
  });
}

function cdnUrl(page: Page, path: string) {
  return `${page.url().replace(/\/solid\.html$/, "")}/cdn/${path}`;
}

test.describe("Solid bindings — browser e2e", () => {
  test.beforeEach(async ({ page }) => {
    await setup(page);
  });

  // ── createCachedMedia ─────────────────────────────────────────────

  test.describe("createCachedMedia", () => {
    test("starts with idle status when URL is null", async ({ page }) => {
      const status = await page.textContent("#cm-status");
      expect(status).toBe("idle");
    });

    test("resolves URL and transitions to cached status", async ({ page }) => {
      const ts = Date.now();
      await page.evaluate(
        (url) => (window as any).setTestUrl(url),
        cdnUrl(page, `image-${ts}.bin`),
      );

      await page.waitForFunction(
        () => document.getElementById("cm-status")?.textContent === "cached",
        null,
        { timeout: 5000 },
      );

      const status = await page.textContent("#cm-status");
      const uri = await page.textContent("#cm-uri");
      const loading = await page.textContent("#cm-loading");

      expect(status).toBe("cached");
      expect(uri).toBeTruthy();
      expect(loading).toBe("false");
    });

    test("uri changes when URL is changed (reactivity)", async ({ page }) => {
      const ts = Date.now();

      await page.evaluate(
        (url) => (window as any).setTestUrl(url),
        cdnUrl(page, `react-a-${ts}.bin`),
      );
      await page.waitForFunction(
        () => document.getElementById("cm-status")?.textContent === "cached",
        null,
        { timeout: 5000 },
      );
      const uri1 = await page.textContent("#cm-uri");

      await page.evaluate(
        (url) => (window as any).setTestUrl(url),
        cdnUrl(page, `react-b-${ts}.bin`),
      );
      await page.waitForFunction(
        (prev) => {
          const el = document.getElementById("cm-uri");
          return el?.textContent && el.textContent !== prev;
        },
        uri1,
        { timeout: 5000 },
      );
      const uri2 = await page.textContent("#cm-uri");

      expect(uri1).toBeTruthy();
      expect(uri2).toBeTruthy();
      expect(uri2).not.toBe(uri1);
    });

    test("resets to idle when URL is set to null", async ({ page }) => {
      const ts = Date.now();
      await page.evaluate(
        (url) => (window as any).setTestUrl(url),
        cdnUrl(page, `null-test-${ts}.bin`),
      );
      await page.waitForFunction(
        () => document.getElementById("cm-status")?.textContent === "cached",
        null,
        { timeout: 5000 },
      );

      await page.evaluate(() => (window as any).setTestUrl(null));
      await page.waitForFunction(
        () => document.getElementById("cm-status")?.textContent === "idle",
        null,
        { timeout: 5000 },
      );

      expect(await page.textContent("#cm-status")).toBe("idle");
      expect(await page.textContent("#cm-uri")).toBe("");
    });

    test("second request is a cache hit", async ({ page }) => {
      const ts = Date.now();
      const url = cdnUrl(page, `hit-test-${ts}.bin`);

      const result = await page.evaluate(async (url) => {
        const cache = (window as any).testCache;
        const r1 = await cache.get(url);
        const r2 = await cache.get(url);
        return { r1FromCache: r1.fromCache, r2FromCache: r2.fromCache };
      }, url);

      expect(result.r1FromCache).toBe(false);
      expect(result.r2FromCache).toBe(true);
    });
  });

  // ── createCachedSrc ───────────────────────────────────────────────

  test.describe("createCachedSrc", () => {
    test("returns empty for null URL", async ({ page }) => {
      const value = await page.textContent("#cu-value");
      expect(value).toBe("");
    });

    test("resolves to a URI string", async ({ page }) => {
      const ts = Date.now();
      await page.evaluate(
        (url) => (window as any).setUriTestUrl(url),
        cdnUrl(page, `uri-${ts}.bin`),
      );
      await page.waitForFunction(
        () => {
          const el = document.getElementById("cu-value");
          return el?.textContent && el.textContent.length > 0;
        },
        null,
        { timeout: 5000 },
      );

      const value = await page.textContent("#cu-value");
      expect(value).toBeTruthy();
    });
  });

  // ── createCachedVideo ─────────────────────────────────────────────

  test.describe("createCachedVideo", () => {
    test("starts with null streamUri", async ({ page }) => {
      expect(await page.textContent("#cv-stream-uri")).toBe("");
      expect(await page.textContent("#cv-loading")).toBe("false");
    });

    test("resolves URL and returns streamUri", async ({ page }) => {
      const ts = Date.now();
      await page.evaluate(
        (url) => (window as any).setVideoTestUrl(url),
        cdnUrl(page, `video-${ts}.bin`),
      );

      await page.waitForFunction(
        () => {
          const el = document.getElementById("cv-stream-uri");
          return el?.textContent && el.textContent.length > 0;
        },
        null,
        { timeout: 5000 },
      );

      expect(await page.textContent("#cv-stream-uri")).toBeTruthy();
      expect(await page.textContent("#cv-loading")).toBe("false");
      expect(await page.textContent("#cv-error")).toBe("");
    });
  });

  // ── createCacheState ──────────────────────────────────────────────

  test.describe("createCacheState", () => {
    test("renders initial metrics", async ({ page }) => {
      const hits = await page.textContent("#cs-hits");
      const misses = await page.textContent("#cs-misses");
      const total = await page.textContent("#cs-total");

      expect(Number(hits)).toBeGreaterThanOrEqual(0);
      expect(Number(misses)).toBeGreaterThanOrEqual(0);
      expect(Number(total)).toBeGreaterThanOrEqual(0);
    });

    test("metrics update after a cache operation", async ({ page }) => {
      const totalBefore = Number(await page.textContent("#cs-total"));

      await page.evaluate(async () => {
        const url = `${location.origin}/cdn/metrics-${Date.now()}.bin`;
        await (window as any).testCache.get(url);
      });

      await page.waitForFunction(
        (before) => {
          const el = document.getElementById("cs-total");
          return el && Number(el.textContent) > before;
        },
        totalBefore,
        { timeout: 5000 },
      );

      const totalAfter = Number(await page.textContent("#cs-total"));
      expect(totalAfter).toBeGreaterThan(totalBefore);
    });
  });

  // ── CachedImage component ─────────────────────────────────────────

  test.describe("CachedImage component", () => {
    test("renders fallback initially, then <img> after resolution", async ({
      page,
    }) => {
      const ts = Date.now();
      await page.evaluate(
        (url) => (window as any).setImageUrl(url),
        cdnUrl(page, `img-${ts}.bin`),
      );

      await page.waitForSelector("#cached-img, #img-fallback", {
        timeout: 5000,
      });

      await page.waitForSelector("#cached-img", { timeout: 5000 });
      const img = page.locator("#cached-img");
      await expect(img).toBeVisible();
      const src = await img.getAttribute("src");
      expect(src).toBeTruthy();
    });
  });
});
