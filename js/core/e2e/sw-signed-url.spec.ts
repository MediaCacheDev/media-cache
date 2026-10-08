import { test, expect, type Page } from "@playwright/test";

/**
 * E2E tests for resolveSignedUrl - per-request and config-level.
 *
 * The Vite CDN plugin at /cdn/signed/* simulates token-gated access:
 *   - token=expired            → 403
 *   - token revoked at runtime → 403 (POST /__signed-revoke?token=X)
 *   - token=<valid>            → 200 with content
 *
 * Tests verify:
 *   1. Per-request resolveSignedUrl resolves a logical key to a signed URL
 *   2. Config-level resolveSignedUrl applies to all requests
 *   3. A 403 on a REUSED (stored) signed URL earns one free re-resolution
 *      with a fresh token and succeeds - a 403 on a freshly-minted URL is a
 *      real auth failure and is NOT re-resolved (see
 *      signed-url-403-handling.md; unit scenarios C/E/G/H in
 *      media-cache.test.ts cover the full matrix)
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

test.describe("resolveSignedUrl - per-request", () => {
  test.beforeEach(async ({ page }) => {
    await setupPage(page);
  });

  test("resolves logical key to signed URL and fetches successfully", async ({
    page,
  }) => {
    await resetLog(page);

    const result = await page.evaluate(async () => {
      const cache = new (window as any).MediaCache({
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
      const cache = new (window as any).MediaCache({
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

  test("403 on a reused signed URL triggers re-resolution and succeeds with fresh token", async ({
    page,
  }) => {
    await resetLog(page);

    // Unique token stem so parallel workers never revoke each other's tokens
    // (the server-side revocation set is shared across tests).
    const stem = `pr403-${Date.now()}-${Math.random().toString(36).slice(2)}`;

    const result = await page.evaluate(async (stem) => {
      const cache = new (window as any).MediaCache({
        name: `signed-403-${stem}`,
      });

      let callCount = 0;
      const resolver = async () => {
        callCount++;
        return {
          url: `${location.origin}/cdn/signed/retry-test.bin?token=${stem}-${callCount}`,
          expiresAt: Date.now() + 600_000,
        };
      };

      // Seed: mints token 1 (200) and stores the signed URL with a
      // far-future expiry alongside the entry.
      await cache.get("retry-asset", {
        cacheKey: "retry-asset",
        resolveSignedUrl: resolver,
      });

      // Revoke token 1 server-side: the stored URL is now stale even though
      // its local expiresAt still looks valid - exactly the situation the
      // one free re-resolution exists for.
      await fetch(`/__signed-revoke?token=${stem}-1`, { method: "POST" });

      // network-first reuses the stored token-1 URL, hits the 403, gets one
      // free re-resolve (token 2), and succeeds.
      const r = await cache.get("retry-asset", {
        cacheKey: "retry-asset",
        strategy: "network-first",
        resolveSignedUrl: resolver,
      });
      return {
        src: r.src,
        resolverCalls: callCount,
      };
    }, stem);

    expect(result.src).toBeTruthy();
    expect(result.resolverCalls).toBe(2);

    const log = await getLog(page);
    const signedRequests = log.filter((e) => e.url.includes("/cdn/signed/"));
    // Seed (token 1, 200) → reused URL (token 1, 403) → re-resolved (token 2, 200)
    expect(signedRequests.length).toBe(3);
    expect(signedRequests[0].url).toContain(`token=${stem}-1`);
    expect(signedRequests[1].url).toContain(`token=${stem}-1`);
    expect(signedRequests[2].url).toContain(`token=${stem}-2`);
  });
});

test.describe("resolveSignedUrl - config-level", () => {
  test.beforeEach(async ({ page }) => {
    await setupPage(page);
  });

  test("config-level resolver applies to all requests", async ({ page }) => {
    await resetLog(page);

    const result = await page.evaluate(async () => {
      let callCount = 0;
      const cache = new (window as any).MediaCache({
        name: `signed-cfg-${Date.now()}`,
        resolveSignedUrl: async (cacheKey: string) => {
          callCount++;
          return {
            url: `${location.origin}/cdn/signed/${cacheKey}?token=config-token-${callCount}`,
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

      const cache = new (window as any).MediaCache({
        name: `signed-override-${Date.now()}`,
        resolveSignedUrl: async (cacheKey: string) => {
          configCalls++;
          return {
            url: `${location.origin}/cdn/signed/${cacheKey}?token=config`,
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

  test("config-level 403 on a reused signed URL triggers re-resolution", async ({
    page,
  }) => {
    await resetLog(page);

    const stem = `cfg403-${Date.now()}-${Math.random().toString(36).slice(2)}`;

    const result = await page.evaluate(async (stem) => {
      let callCount = 0;
      const cache = new (window as any).MediaCache({
        name: `signed-cfg-403-${stem}`,
        resolveSignedUrl: async (cacheKey: string) => {
          callCount++;
          return {
            url: `${location.origin}/cdn/signed/${cacheKey}?token=${stem}-${callCount}`,
            expiresAt: Date.now() + 600_000,
          };
        },
      });

      // Seed with token 1, then revoke it server-side (see the per-request
      // variant above for the semantics being exercised).
      await cache.get("cfg-retry.bin", { cacheKey: "cfg-retry.bin" });
      await fetch(`/__signed-revoke?token=${stem}-1`, { method: "POST" });

      const r = await cache.get("cfg-retry.bin", {
        cacheKey: "cfg-retry.bin",
        strategy: "network-first",
      });
      return {
        ok: !!r.src,
        resolverCalls: callCount,
      };
    }, stem);

    expect(result.ok).toBe(true);
    expect(result.resolverCalls).toBe(2);

    const log = await getLog(page);
    const signedRequests = log.filter((e) => e.url.includes("/cdn/signed/"));
    expect(signedRequests.length).toBe(3);
    expect(signedRequests[0].url).toContain(`token=${stem}-1`);
    expect(signedRequests[1].url).toContain(`token=${stem}-1`);
    expect(signedRequests[2].url).toContain(`token=${stem}-2`);
  });

  test("data is accessible via .text() on signed URL result", async ({
    page,
  }) => {
    const result = await page.evaluate(async () => {
      const cache = new (window as any).MediaCache({
        name: `signed-text-${Date.now()}`,
        resolveSignedUrl: async (cacheKey: string) => ({
          url: `${location.origin}/cdn/signed/${cacheKey}?token=read-test`,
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
