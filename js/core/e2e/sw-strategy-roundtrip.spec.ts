import { test, expect, type Page } from "@playwright/test";

/**
 * Integration tests: MediaCache strategies + Service Worker round-trip.
 *
 * Verify the full loop: cache.get() -> strategy -> fetch() -> SW intercept
 * -> origin server. The Vite plugin at /cdn/* counts requests and returns
 * configurable Cache-Control headers. The SW bypass handler adds
 * cache:'no-store' to skip the browser HTTP cache while preserving the
 * response headers for the library's own TTL logic.
 */

async function setupPage(page: Page) {
  await page.goto("/");
  await page.waitForFunction(() => (window as any).HARNESS_READY === true);
  await page.evaluate(async () => {
    await (window as any).registerSW("/test-sw.ts");
  });
  expect(
    await page.evaluate(() => (window as any).isServiceWorkerControlling()),
  ).toBe(true);
}

async function resetLog(page: Page) {
  await page.evaluate(() => fetch("/__test-request-log?ns=strategy", { method: "DELETE" }));
}

async function getLog(
  page: Page,
): Promise<{ url: string; headers: Record<string, string> }[]> {
  return page.evaluate(async () => {
    const r = await fetch("/__test-request-log?ns=strategy");
    return r.json();
  });
}

function countFor(log: { url: string }[], substring: string): number {
  return log.filter((r) => r.url.includes(substring)).length;
}

test.describe("Strategy + SW round-trip integration", () => {
  test.beforeEach(async ({ page }) => {
    await setupPage(page);
  });

  test("cache-first: miss hits origin, hit serves from cache", async ({
    page,
  }) => {
    await resetLog(page);

    const results = await page.evaluate(async () => {
      const cache = (window as any).createMediaCache({
        name: "e2e-sw-test",
        serviceWorkerControlled: true,
      });
      const url = `${location.origin}/cdn/cf-${Date.now()}.bin`;

      const r1 = await cache.get(url, { strategy: "cache-first" });
      const r2 = await cache.get(url, { strategy: "cache-first" });

      return { r1FromCache: r1.fromCache, r2FromCache: r2.fromCache };
    });

    const log = await getLog(page);

    expect(results.r1FromCache).toBe(false);
    expect(results.r2FromCache).toBe(true);
    expect(log.length).toBe(1);
    // Bypass header must be stripped before reaching origin
    expect(log[0].headers["x-mediacache-bypass"]).toBeUndefined();
  });

  test("network-first: always hits origin", async ({ page }) => {
    await resetLog(page);

    const results = await page.evaluate(async () => {
      const cache = (window as any).createMediaCache({
        name: "e2e-sw-test",
        serviceWorkerControlled: true,
      });
      const url = `${location.origin}/cdn/nf-${Date.now()}.bin`;

      const r1 = await cache.get(url, { strategy: "network-first" });
      const r2 = await cache.get(url, { strategy: "network-first" });

      return { r1FromCache: r1.fromCache, r2FromCache: r2.fromCache };
    });

    const log = await getLog(page);

    expect(log.length).toBe(2);
    expect(results.r1FromCache).toBe(false);
    expect(results.r2FromCache).toBe(false);
  });

  test("network-only: always hits origin", async ({ page }) => {
    await resetLog(page);

    await page.evaluate(async () => {
      const cache = (window as any).createMediaCache({
        name: "e2e-sw-test",
        serviceWorkerControlled: true,
      });
      const url = `${location.origin}/cdn/no-${Date.now()}.bin`;

      await cache.get(url, { strategy: "network-only" });
      await cache.get(url, { strategy: "network-only" });
    });

    const log = await getLog(page);
    expect(log.length).toBe(2);
  });

  test("cache-only: never hits origin", async ({ page }) => {
    await resetLog(page);

    const results = await page.evaluate(async () => {
      const cache = (window as any).createMediaCache({
        name: "e2e-sw-test",
        serviceWorkerControlled: true,
      });
      const url = `${location.origin}/cdn/co-${Date.now()}.bin`;

      // Seed via cache-first
      await cache.get(url, { strategy: "cache-first" });
      const r = await cache.get(url, { strategy: "cache-only" });
      return { fromCache: r.fromCache };
    });

    const log = await getLog(page);

    expect(countFor(log, "/cdn/co-")).toBe(1);
    expect(results.fromCache).toBe(true);
  });

  test("stale-while-revalidate: returns cached then revalidates in background", async ({
    page,
  }) => {
    await resetLog(page);

    const results = await page.evaluate(async () => {
      const cache = (window as any).createMediaCache({
        name: "e2e-sw-test",
        serviceWorkerControlled: true,
      });
      const url = `${location.origin}/cdn/swr-${Date.now()}.bin?cc=max-age%3D0`;

      // Seed the cache (max-age=0 makes the entry immediately stale for SWR)
      await cache.get(url, { strategy: "cache-first" });
      // SWR returns cached immediately AND fires background revalidation
      const r = await cache.get(url, { strategy: "stale-while-revalidate" });

      // Wait for background revalidation to complete
      await new Promise((resolve) => setTimeout(resolve, 1000));
      return { fromCache: r.fromCache };
    });

    const log = await getLog(page);

    expect(results.fromCache).toBe(true);
    // Seed (1) + SWR background revalidation (1) = 2
    expect(countFor(log, "/cdn/swr-")).toBe(2);
  });

  test("stale-while-revalidate: fresh entry skips background revalidation", async ({
    page,
  }) => {
    await resetLog(page);

    const results = await page.evaluate(async () => {
      const cache = (window as any).createMediaCache({
        name: "e2e-sw-test",
        serviceWorkerControlled: true,
      });
      const url = `${location.origin}/cdn/swr-fresh-${Date.now()}.bin?cc=${encodeURIComponent("max-age=3600, stale-while-revalidate=600")}`;

      await cache.get(url, { strategy: "cache-first" });
      const r = await cache.get(url, { strategy: "stale-while-revalidate" });

      await new Promise((resolve) => setTimeout(resolve, 500));
      return { fromCache: r.fromCache };
    });

    const log = await getLog(page);

    expect(results.fromCache).toBe(true);
    // Only the seed request — no bg revalidation for a fresh entry
    expect(countFor(log, "/cdn/swr-fresh-")).toBe(1);
  });

  test("stale-while-revalidate: too-stale entry triggers blocking fetch", async ({
    page,
  }) => {
    await resetLog(page);

    const results = await page.evaluate(async () => {
      const cache = (window as any).createMediaCache({
        name: "e2e-sw-test",
        serviceWorkerControlled: true,
      });
      const url = `${location.origin}/cdn/swr-toostale-${Date.now()}.bin?cc=${encodeURIComponent("max-age=0, stale-while-revalidate=0")}`;

      await cache.get(url, { strategy: "cache-first" });
      // max-age=0 + swr=0 → entry is immediately past the SWR window → blocking fetch
      const r = await cache.get(url, { strategy: "stale-while-revalidate" });

      return { fromCache: r.fromCache };
    });

    const log = await getLog(page);

    // Too stale → blocking fetch, not served from cache
    expect(results.fromCache).toBe(false);
    // Seed (1) + blocking re-fetch (1) = 2
    expect(countFor(log, "/cdn/swr-toostale-")).toBe(2);
  });

  test("stale-while-revalidate: no swr header uses unlimited window (backward compat)", async ({
    page,
  }) => {
    await resetLog(page);

    const results = await page.evaluate(async () => {
      const cache = (window as any).createMediaCache({
        name: "e2e-sw-test",
        serviceWorkerControlled: true,
      });
      const url = `${location.origin}/cdn/swr-noswr-${Date.now()}.bin?cc=max-age%3D0`;

      await cache.get(url, { strategy: "cache-first" });
      // max-age=0 with no swr directive → stale with unlimited window → bg revalidation
      const r = await cache.get(url, { strategy: "stale-while-revalidate" });

      await new Promise((resolve) => setTimeout(resolve, 1000));
      return { fromCache: r.fromCache };
    });

    const log = await getLog(page);

    expect(results.fromCache).toBe(true);
    // Seed (1) + bg revalidation (1) = 2 (unlimited window treats stale as in-window)
    expect(countFor(log, "/cdn/swr-noswr-")).toBe(2);
  });

  test("bypass header is stripped before reaching origin", async ({
    page,
  }) => {
    await resetLog(page);

    await page.evaluate(async () => {
      const cache = (window as any).createMediaCache({
        name: "e2e-sw-test",
        serviceWorkerControlled: true,
      });
      await cache.get(`${location.origin}/cdn/bypass-${Date.now()}.bin`);
    });

    const log = await getLog(page);
    expect(log.length).toBe(1);
    expect(log[0].headers["x-mediacache-bypass"]).toBeUndefined();
  });

  test("network-first still reaches origin even after cache-first populated cache", async ({
    page,
  }) => {
    await resetLog(page);

    await page.evaluate(async () => {
      const cache = (window as any).createMediaCache({
        name: "e2e-sw-test",
        serviceWorkerControlled: true,
      });
      const url = `${location.origin}/cdn/nfv-${Date.now()}.bin`;

      // Populate cache
      await cache.get(url, { strategy: "cache-first" });
      // network-first must bypass both SW cache and browser HTTP cache
      await cache.get(url, { strategy: "network-first" });
    });

    const log = await getLog(page);
    expect(countFor(log, "/cdn/nfv-")).toBe(2);
  });
});
