import { test, expect, type Page } from "@playwright/test";

/**
 * E2E tests for resolveSignedUrl — per-request and config-level.
 *
 * The Vite CDN plugin at /cdn/signed/* simulates token-gated access:
 *   - token=expired  → 403
 *   - token=<valid>  → 200 with content
 *
 * Tests verify:
 *   1. Per-request resolveSignedUrl resolves a logical key to a signed URL
 *   2. Config-level resolveSignedUrl applies to all requests
 *   3. 403 triggers re-resolution with a fresh token and succeeds on retry
 *   4. Cache key is the logical key, not the signed URL
 *   5. Second request is a cache hit (same logical key, different signed URL)
 */

async function setupPage(page: Page) {
  await page.goto("/");
  await page.waitForFunction(() => (window as any).HARNESS_READY === true);
}

async function resetLog(page: Page, ns = "signed") {
  await page.evaluate(
    (ns) => fetch(`/__test-request-log?ns=${ns}`, { method: "DELETE" }),
    ns,
  );
}

async function getLog(
  page: Page,
  ns = "signed",
): Promise<{ url: string; headers: Record<string, string> }[]> {
  return page.evaluate(async (ns) => {
    const r = await fetch(`/__test-request-log?ns=${ns}`);
    return r.json();
  }, ns);
}

test.describe("resolveSignedUrl — per-request", () => {
  test.beforeEach(async ({ page }) => {
    await setupPage(page);
  });

  test("resolves logical key to signed URL and fetches successfully", async ({
    page,
  }) => {
    await resetLog(page);

    const result = await page.evaluate(async () => {
      const cache = (window as any).createMediaCache({
        name: `signed-pr-${Date.now()}`,
      });
      const r = await cache.get("my-asset-key", {
        cacheKey: "my-asset-key",
        resolveSignedUrl: async () => ({
          url: `${location.origin}/cdn/signed/asset.bin?token=valid-abc`,
          expiresAt: Date.now() + 600_000,
        }),
      });
      return {
        src: r.src,
        fromCache: r.fromCache,
        status: r.status,
      };
    });

    expect(result.src).toBeTruthy();
    expect(result.fromCache).toBe(false);

    const log = await getLog(page);
    expect(log.length).toBe(1);
    expect(log[0].url).toContain("token=valid-abc");
  });

  test("cache hit uses logical key, not signed URL", async ({ page }) => {
    await resetLog(page);

    const result = await page.evaluate(async () => {
      const cache = (window as any).createMediaCache({
        name: `signed-hit-${Date.now()}`,
      });

      let callCount = 0;
      const resolver = async () => {
        callCount++;
        return {
          url: `${location.origin}/cdn/signed/hit-test.bin?token=tok-${callCount}`,
          expiresAt: Date.now() + 600_000,
        };
      };

      const r1 = await cache.get("logical-key-1", {
        cacheKey: "logical-key-1",
        resolveSignedUrl: resolver,
      });
      const r2 = await cache.get("logical-key-1", {
        cacheKey: "logical-key-1",
        resolveSignedUrl: resolver,
      });
      return {
        r1FromCache: r1.fromCache,
        r2FromCache: r2.fromCache,
        resolverCalls: callCount,
      };
    });

    expect(result.r1FromCache).toBe(false);
    expect(result.r2FromCache).toBe(true);
    expect(result.resolverCalls).toBe(1);

    const log = await getLog(page);
    expect(log.length).toBe(1);
  });

  test("403 triggers re-resolution and succeeds with fresh token", async ({
    page,
  }) => {
    await resetLog(page);

    const result = await page.evaluate(async () => {
      const cache = (window as any).createMediaCache({
        name: `signed-403-${Date.now()}`,
        retry: { maxRetries: 3, backoff: "fixed", backoffDelay: 50 },
      });

      let callCount = 0;
      const resolver = async () => {
        callCount++;
        const token = callCount === 1 ? "expired" : "fresh-token";
        return {
          url: `${location.origin}/cdn/signed/retry-test.bin?token=${token}`,
          expiresAt: Date.now() + 600_000,
        };
      };

      const r = await cache.get("retry-asset", {
        cacheKey: "retry-asset",
        resolveSignedUrl: resolver,
      });
      return {
        src: r.src,
        resolverCalls: callCount,
      };
    });

    expect(result.src).toBeTruthy();
    expect(result.resolverCalls).toBe(2);

    const log = await getLog(page);
    const signedRequests = log.filter((e) => e.url.includes("/cdn/signed/"));
    expect(signedRequests.length).toBe(2);
    expect(signedRequests[0].url).toContain("token=expired");
    expect(signedRequests[1].url).toContain("token=fresh-token");
  });
});

test.describe("resolveSignedUrl — config-level", () => {
  test.beforeEach(async ({ page }) => {
    await setupPage(page);
  });

  test("config-level resolver applies to all requests", async ({ page }) => {
    await resetLog(page);

    const result = await page.evaluate(async () => {
      let callCount = 0;
      const cache = (window as any).createMediaCache({
        name: `signed-cfg-${Date.now()}`,
        resolveSignedUrl: async (key: string) => {
          callCount++;
          return {
            url: `${location.origin}/cdn/signed/${key}?token=config-token-${callCount}`,
            expiresAt: Date.now() + 600_000,
          };
        },
      });

      const r1 = await cache.get("asset-a.bin", { cacheKey: "asset-a.bin" });
      const r2 = await cache.get("asset-b.bin", { cacheKey: "asset-b.bin" });
      return {
        r1Ok: !!r1.src,
        r2Ok: !!r2.src,
        resolverCalls: callCount,
      };
    });

    expect(result.r1Ok).toBe(true);
    expect(result.r2Ok).toBe(true);
    expect(result.resolverCalls).toBe(2);

    const log = await getLog(page);
    const signedRequests = log.filter((e) => e.url.includes("/cdn/signed/"));
    expect(signedRequests.length).toBe(2);
  });

  test("per-request resolver overrides config-level", async ({ page }) => {
    await resetLog(page);

    const result = await page.evaluate(async () => {
      let configCalls = 0;
      let perRequestCalls = 0;

      const cache = (window as any).createMediaCache({
        name: `signed-override-${Date.now()}`,
        resolveSignedUrl: async (key: string) => {
          configCalls++;
          return {
            url: `${location.origin}/cdn/signed/${key}?token=config`,
            expiresAt: Date.now() + 600_000,
          };
        },
      });

      const r = await cache.get("override-asset.bin", {
        cacheKey: "override-asset.bin",
        resolveSignedUrl: async () => {
          perRequestCalls++;
          return {
            url: `${location.origin}/cdn/signed/override-asset.bin?token=per-request`,
            expiresAt: Date.now() + 600_000,
          };
        },
      });
      return {
        ok: !!r.src,
        configCalls,
        perRequestCalls,
      };
    });

    expect(result.ok).toBe(true);
    expect(result.configCalls).toBe(0);
    expect(result.perRequestCalls).toBe(1);

    const log = await getLog(page);
    const signedRequests = log.filter((e) => e.url.includes("/cdn/signed/"));
    expect(signedRequests.length).toBe(1);
    expect(signedRequests[0].url).toContain("token=per-request");
  });

  test("config-level 403 triggers re-resolution", async ({ page }) => {
    await resetLog(page);

    const result = await page.evaluate(async () => {
      let callCount = 0;
      const cache = (window as any).createMediaCache({
        name: `signed-cfg-403-${Date.now()}`,
        retry: { maxRetries: 3, backoff: "fixed", backoffDelay: 50 },
        resolveSignedUrl: async (key: string) => {
          callCount++;
          const token = callCount === 1 ? "expired" : "refreshed";
          return {
            url: `${location.origin}/cdn/signed/${key}?token=${token}`,
            expiresAt: Date.now() + 600_000,
          };
        },
      });

      const r = await cache.get("cfg-retry.bin", { cacheKey: "cfg-retry.bin" });
      return {
        ok: !!r.src,
        resolverCalls: callCount,
      };
    });

    expect(result.ok).toBe(true);
    expect(result.resolverCalls).toBe(2);

    const log = await getLog(page);
    const signedRequests = log.filter((e) => e.url.includes("/cdn/signed/"));
    expect(signedRequests.length).toBe(2);
    expect(signedRequests[0].url).toContain("token=expired");
    expect(signedRequests[1].url).toContain("token=refreshed");
  });

  test("data is accessible via .text() on signed URL result", async ({
    page,
  }) => {
    const result = await page.evaluate(async () => {
      const cache = (window as any).createMediaCache({
        name: `signed-text-${Date.now()}`,
        resolveSignedUrl: async (key: string) => ({
          url: `${location.origin}/cdn/signed/${key}?token=read-test`,
          expiresAt: Date.now() + 600_000,
        }),
      });

      const r = await cache.get("readable.bin", { cacheKey: "readable.bin" });
      const text = await r.text();
      return { text };
    });

    expect(result.text).toBe("signed-content-readable.bin");
  });
});
