import { test, expect, type Page } from "@playwright/test";

/**
 * Integration tests: authenticated caching through the full SW pipeline.
 *
 * The test server exposes:
 * - /cdn/auth/* — requires `Authorization: Bearer test-token-abc123` → 401 otherwise
 * - /cdn/cookie/* — requires `Cookie: sid=e2e-session-xyz` → 403 otherwise
 *
 * These tests verify that MediaCache correctly forwards custom headers and
 * credentials through all layers (strategy → fetch → SW bypass → origin).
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
  await page.evaluate(() => fetch("/__test-request-log?ns=auth", { method: "DELETE" }));
}

async function getLog(
  page: Page,
): Promise<{ url: string; headers: Record<string, string> }[]> {
  return page.evaluate(async () => {
    const r = await fetch("/__test-request-log?ns=auth");
    return r.json();
  });
}

test.describe("Bearer token authentication", () => {
  test.beforeEach(async ({ page }) => {
    await setupPage(page);
  });

  test("request with valid Bearer token succeeds and is cached", async ({
    page,
  }) => {
    await resetLog(page);

    const results = await page.evaluate(async () => {
      const cache = (window as any).createMediaCache({
        name: "e2e-auth-test",
        serviceWorkerControlled: true,
        headers: { Authorization: "Bearer test-token-abc123" },
      });
      const url = `${location.origin}/cdn/auth/secret-${Date.now()}.bin`;

      const r1 = await cache.get(url, { strategy: "cache-first" });
      const r2 = await cache.get(url, { strategy: "cache-first" });

      return {
        r1Status: r1.status,
        r1FromCache: r1.fromCache,
        r2Status: r2.status,
        r2FromCache: r2.fromCache,
      };
    });

    expect(results.r1Status).toBe("downloaded");
    expect(results.r1FromCache).toBe(false);
    expect(results.r2Status).toBe("cached");
    expect(results.r2FromCache).toBe(true);

    const log = await getLog(page);
    expect(log.length).toBe(1);
  });

  test("request without Bearer token fails with error", async ({ page }) => {
    await resetLog(page);

    const errorMessage = await page.evaluate(async () => {
      const cache = (window as any).createMediaCache({
        name: "e2e-auth-notoken",
        serviceWorkerControlled: true,
      });
      const url = `${location.origin}/cdn/auth/locked-${Date.now()}.bin`;

      try {
        await cache.get(url, { strategy: "cache-first" });
        return null;
      } catch (err: any) {
        return err.message ?? String(err);
      }
    });

    expect(errorMessage).toBeTruthy();
    expect(errorMessage).toContain("401");
  });

  test("per-request header overrides global config header", async ({
    page,
  }) => {
    await resetLog(page);

    const results = await page.evaluate(async () => {
      const cache = (window as any).createMediaCache({
        name: "e2e-auth-override",
        serviceWorkerControlled: true,
        headers: { Authorization: "Bearer wrong-token" },
      });
      const url = `${location.origin}/cdn/auth/override-${Date.now()}.bin`;

      const r1 = await cache.get(url, {
        strategy: "cache-first",
        headers: { Authorization: "Bearer test-token-abc123" },
      });

      return { status: r1.status, fromCache: r1.fromCache };
    });

    expect(results.status).toBe("downloaded");
    expect(results.fromCache).toBe(false);
  });

  test("Authorization header appears in request log", async ({ page }) => {
    await resetLog(page);

    await page.evaluate(async () => {
      const cache = (window as any).createMediaCache({
        name: "e2e-auth-log",
        serviceWorkerControlled: true,
        headers: { Authorization: "Bearer test-token-abc123" },
      });
      const url = `${location.origin}/cdn/auth/logged-${Date.now()}.bin`;
      await cache.get(url, { strategy: "cache-first" });
    });

    const log = await getLog(page);
    expect(log.length).toBe(1);
    expect(log[0].headers.authorization).toBe("Bearer test-token-abc123");
  });

  test("cached auth entry serves from cache without re-sending Authorization", async ({
    page,
  }) => {
    await resetLog(page);

    const results = await page.evaluate(async () => {
      const cache = (window as any).createMediaCache({
        name: "e2e-auth-cached",
        serviceWorkerControlled: true,
        headers: { Authorization: "Bearer test-token-abc123" },
      });
      const url = `${location.origin}/cdn/auth/cached-${Date.now()}.bin`;

      await cache.get(url, { strategy: "cache-first" });
      const r2 = await cache.get(url, { strategy: "cache-first" });
      return { fromCache: r2.fromCache };
    });

    expect(results.fromCache).toBe(true);
    const log = await getLog(page);
    expect(log.length).toBe(1);
  });
});

test.describe("Cookie-based authentication", () => {
  test.beforeEach(async ({ page }) => {
    await setupPage(page);
    // Set the session cookie that the /cdn/cookie/* routes require
    await page.evaluate(() => {
      document.cookie = "sid=e2e-session-xyz; path=/";
    });
  });

  test("request with valid session cookie succeeds", async ({ page }) => {
    await resetLog(page);

    const results = await page.evaluate(async () => {
      const cache = (window as any).createMediaCache({
        name: "e2e-cookie-test",
        serviceWorkerControlled: true,
        credentials: "include",
      });
      const url = `${location.origin}/cdn/cookie/secret-${Date.now()}.bin`;

      const r1 = await cache.get(url, { strategy: "cache-first" });
      return { status: r1.status, fromCache: r1.fromCache };
    });

    expect(results.status).toBe("downloaded");
    expect(results.fromCache).toBe(false);
  });

  test("request without session cookie gets 403", async ({ page }) => {
    // Clear cookie first
    await page.evaluate(() => {
      document.cookie = "sid=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/";
    });

    const errorMessage = await page.evaluate(async () => {
      const cache = (window as any).createMediaCache({
        name: "e2e-cookie-nocookie",
        serviceWorkerControlled: true,
        credentials: "include",
      });
      const url = `${location.origin}/cdn/cookie/locked-${Date.now()}.bin`;

      try {
        await cache.get(url, { strategy: "cache-first" });
        return null;
      } catch (err: any) {
        return err.message ?? String(err);
      }
    });

    expect(errorMessage).toBeTruthy();
    expect(errorMessage).toContain("403");
  });

  test("cookie-authed entry is cached and served without re-fetch", async ({
    page,
  }) => {
    await resetLog(page);

    const results = await page.evaluate(async () => {
      const cache = (window as any).createMediaCache({
        name: "e2e-cookie-cached",
        serviceWorkerControlled: true,
        credentials: "include",
      });
      const url = `${location.origin}/cdn/cookie/data-${Date.now()}.bin`;

      await cache.get(url, { strategy: "cache-first" });
      const r2 = await cache.get(url, { strategy: "cache-first" });
      return { fromCache: r2.fromCache };
    });

    expect(results.fromCache).toBe(true);
    const log = await getLog(page);
    expect(log.length).toBe(1);
  });
});

test.describe("Mixed auth scenarios", () => {
  test.beforeEach(async ({ page }) => {
    await setupPage(page);
  });

  test("network-only with auth header still hits origin every time", async ({
    page,
  }) => {
    await resetLog(page);

    const results = await page.evaluate(async () => {
      const cache = (window as any).createMediaCache({
        name: "e2e-auth-no",
        serviceWorkerControlled: true,
        headers: { Authorization: "Bearer test-token-abc123" },
      });
      const url = `${location.origin}/cdn/auth/no-cache-${Date.now()}.bin`;

      await cache.get(url, { strategy: "network-only" });
      await cache.get(url, { strategy: "network-only" });

      return {};
    });

    const log = await getLog(page);
    expect(log.filter((r) => r.url.includes("/cdn/auth/no-cache-")).length).toBe(2);
  });

  test("stale-while-revalidate with auth: first cached, background re-fetches", async ({
    page,
  }) => {
    await resetLog(page);

    const results = await page.evaluate(async () => {
      const cache = (window as any).createMediaCache({
        name: "e2e-auth-swr",
        serviceWorkerControlled: true,
        headers: { Authorization: "Bearer test-token-abc123" },
      });
      const url = `${location.origin}/cdn/auth/swr-${Date.now()}.bin?cc=max-age%3D0`;

      const r1 = await cache.get(url, { strategy: "cache-first" });
      const r2 = await cache.get(url, { strategy: "stale-while-revalidate" });

      // Small delay for SWR background fetch to complete
      await new Promise((r) => setTimeout(r, 200));

      return {
        r1FromCache: r1.fromCache,
        r2FromCache: r2.fromCache,
      };
    });

    expect(results.r1FromCache).toBe(false);
    expect(results.r2FromCache).toBe(true);

    const log = await getLog(page);
    // Initial fetch + SWR background revalidation
    expect(log.filter((r) => r.url.includes("/cdn/auth/swr-")).length).toBe(2);
  });
});
