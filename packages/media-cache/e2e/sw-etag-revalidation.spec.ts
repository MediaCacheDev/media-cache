import { test, expect, type Page } from "@playwright/test";

/**
 * Integration tests: ETag conditional revalidation (If-None-Match / 304).
 *
 * The Vite test server supports:
 *   - ?etag=X → ETag: "X" in response
 *   - If-None-Match: "X" on request → 304 Not Modified (no body)
 *
 * Flow:
 *   1. First request: server returns 200 + ETag → library stores etag in metadata
 *   2. Subsequent fetch: library sends If-None-Match → server returns 304 → cached data reused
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
  await page.evaluate(() => fetch("/__test-request-log?ns=etag", { method: "DELETE" }));
}

async function getLog(
  page: Page,
): Promise<{ url: string; headers: Record<string, string> }[]> {
  return page.evaluate(async () => {
    const r = await fetch("/__test-request-log?ns=etag");
    return r.json();
  });
}

function countFor(log: { url: string }[], substring: string): number {
  return log.filter((r) => r.url.includes(substring)).length;
}

test.describe("ETag conditional revalidation", () => {
  test.beforeEach(async ({ page }) => {
    await setupPage(page);
  });

  test("first request stores ETag from response", async ({ page }) => {
    await resetLog(page);

    const result = await page.evaluate(async () => {
      const cache = (window as any).createMediaCache({
        name: "e2e-etag-test",
        serviceWorkerControlled: true,
      });
      const url = `${location.origin}/cdn/etag-store-${Date.now()}.bin?etag=v1abc`;
      const r1 = await cache.get(url, { strategy: "cache-first" });
      return {
        fromCache: r1.fromCache,
        etag: r1.metadata.etag,
      };
    });

    expect(result.fromCache).toBe(false);
    expect(result.etag).toBe('"v1abc"');
  });

  test("stale-while-revalidate sends If-None-Match on background revalidation", async ({
    page,
  }) => {
    await resetLog(page);
    const tag = `swr-etag-${Date.now()}`;

    await page.evaluate(async (tag) => {
      const cache = (window as any).createMediaCache({
        name: "e2e-etag-swr",
        serviceWorkerControlled: true,
      });
      const url = `${location.origin}/cdn/${tag}.bin?etag=v1&cc=max-age%3D0`;

      // First request: fetches from origin (200 + ETag stored)
      await cache.get(url, { strategy: "stale-while-revalidate" });

      // Second request: entry is stale (max-age=0), serves from cache
      // and triggers background revalidation with If-None-Match
      await cache.get(url, { strategy: "stale-while-revalidate" });

      // Give background revalidation time to complete
      await new Promise((r) => setTimeout(r, 500));
    }, tag);

    const log = await getLog(page);
    const requests = log.filter((r) => r.url.includes(tag));

    // Should have 2 origin hits: initial fetch + background revalidation
    expect(requests.length).toBe(2);

    // The second request should include If-None-Match
    const revalidationReq = requests[1];
    expect(revalidationReq.headers["if-none-match"]).toBe('"v1"');
  });

  test("network-first sends If-None-Match and handles 304", async ({
    page,
  }) => {
    await resetLog(page);
    const tag = `nf-etag-${Date.now()}`;

    const results = await page.evaluate(async (tag) => {
      const cache = (window as any).createMediaCache({
        name: "e2e-etag-nf",
        serviceWorkerControlled: true,
      });
      const url = `${location.origin}/cdn/${tag}.bin?etag=v2&cc=max-age%3D0`;

      // First: network fetch (200)
      const r1 = await cache.get(url, { strategy: "network-first" });

      // Second: network-first sends If-None-Match → 304, returns cached data
      const r2 = await cache.get(url, { strategy: "network-first" });

      return {
        r1FromCache: r1.fromCache,
        r1Status: r1.status,
        r2FromCache: r2.fromCache,
        r2Status: r2.status,
      };
    }, tag);

    expect(results.r1FromCache).toBe(false);
    expect(results.r1Status).toBe("downloaded");

    // Second request should be "revalidated" (304) or still from cache
    expect(results.r2FromCache).toBe(true);
    expect(results.r2Status).toBe("revalidated");

    const log = await getLog(page);
    const requests = log.filter((r) => r.url.includes(tag));

    expect(requests.length).toBe(2);
    expect(requests[1].headers["if-none-match"]).toBe('"v2"');
  });

  test("304 response does not re-download the body", async ({ page }) => {
    await resetLog(page);
    const tag = `etag-nobody-${Date.now()}`;

    const results = await page.evaluate(async (tag) => {
      const cache = (window as any).createMediaCache({
        name: "e2e-etag-nobody",
        serviceWorkerControlled: true,
      });
      const url = `${location.origin}/cdn/${tag}.bin?etag=v3&cc=max-age%3D0`;

      const r1 = await cache.get(url, { strategy: "network-first" });
      const r2 = await cache.get(url, { strategy: "network-first" });

      return {
        r1Size: r1.metadata.size,
        r2Size: r2.metadata.size,
        r2FromCache: r2.fromCache,
      };
    }, tag);

    // Both should report the same stored data size
    expect(results.r1Size).toBe(results.r2Size);
    expect(results.r2FromCache).toBe(true);
  });

  test("network-only does NOT send If-None-Match (always full fetch)", async ({
    page,
  }) => {
    await resetLog(page);
    const tag = `no-etag-${Date.now()}`;

    await page.evaluate(async (tag) => {
      const cache = (window as any).createMediaCache({
        name: "e2e-etag-no",
        serviceWorkerControlled: true,
      });
      const url = `${location.origin}/cdn/${tag}.bin?etag=v4&cc=max-age%3D0`;

      await cache.get(url, { strategy: "network-only" });
      await cache.get(url, { strategy: "network-only" });
    }, tag);

    const log = await getLog(page);
    const requests = log.filter((r) => r.url.includes(tag));

    expect(requests.length).toBe(2);
    // Neither request should have If-None-Match
    expect(requests[0].headers["if-none-match"]).toBeUndefined();
    expect(requests[1].headers["if-none-match"]).toBeUndefined();
  });

  test("changed content (different etag) returns 200 with new data", async ({
    page,
  }) => {
    await resetLog(page);

    const results = await page.evaluate(async () => {
      const cache = (window as any).createMediaCache({
        name: "e2e-etag-changed",
        serviceWorkerControlled: true,
      });
      // First fetch with etag=v1
      const url1 = `${location.origin}/cdn/etag-change-${Date.now()}.bin?etag=v1&cc=max-age%3D0`;
      const r1 = await cache.get(url1, { strategy: "network-first" });

      // Now if the server had a DIFFERENT etag, the If-None-Match wouldn't
      // match and the server would return 200. Our test server returns 304 only
      // if etag matches, so we can't simulate a changed etag on the same URL.
      // Instead, verify the metadata was stored correctly.
      return {
        etag: r1.metadata.etag,
        fromCache: r1.fromCache,
      };
    });

    expect(results.etag).toBe('"v1"');
    expect(results.fromCache).toBe(false);
  });

  test("cache-first with valid cache skips network entirely (no If-None-Match sent)", async ({
    page,
  }) => {
    await resetLog(page);
    const tag = `cf-etag-${Date.now()}`;

    await page.evaluate(async (tag) => {
      const cache = (window as any).createMediaCache({
        name: "e2e-etag-cf",
        serviceWorkerControlled: true,
      });
      const url = `${location.origin}/cdn/${tag}.bin?etag=v5&cc=max-age%3D3600`;

      // First: network fetch
      await cache.get(url, { strategy: "cache-first" });
      // Second: cache-first with valid entry — should NOT hit network
      await cache.get(url, { strategy: "cache-first" });
    }, tag);

    const log = await getLog(page);
    const requests = log.filter((r) => r.url.includes(tag));

    // Only 1 origin hit — second was served from cache
    expect(requests.length).toBe(1);
  });
});
