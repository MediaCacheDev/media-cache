import { test, expect, type Page } from "@playwright/test";

/**
 * E2E tests for CachedMedia body methods: .data(), .text(), .json().
 *
 * Verifies that cached data can be read lazily through the fetch()-like
 * body API, both with and without a controlling Service Worker.
 */

async function setupPage(page: Page) {
  await page.goto("/");
  await page.waitForFunction(() => (window as any).HARNESS_READY === true);
}

async function setupWithSW(page: Page) {
  await setupPage(page);
  await page.evaluate(async () => {
    await (window as any).registerSW("/test-sw.ts");
  });
  expect(
    await page.evaluate(() => (window as any).isServiceWorkerControlling()),
  ).toBe(true);
}

// ── Without Service Worker ──────────────────────────────────────────────

test.describe("CachedMedia body methods - no SW", () => {
  test.beforeEach(async ({ page }) => {
    await setupPage(page);
  });

  test(".json() parses JSON response", async ({ page }) => {
    const result = await page.evaluate(async () => {
      const cache = (window as any).createMediaCache({
        name: `body-json-${Date.now()}`,
      });
      const url = `${location.origin}/cdn/json/config-${Date.now()}.json?body=${encodeURIComponent('{"version":2,"enabled":true}')}`;
      const r = await cache.get(url);
      const parsed = await r.json();
      return { parsed, contentType: r.metadata.contentType };
    });

    expect(result.parsed).toEqual({ version: 2, enabled: true });
    expect(result.contentType).toBe("application/json");
  });

  test(".text() reads plain text response", async ({ page }) => {
    const result = await page.evaluate(async () => {
      const cache = (window as any).createMediaCache({
        name: `body-text-${Date.now()}`,
      });
      const url = `${location.origin}/cdn/text/readme-${Date.now()}.txt?body=${encodeURIComponent("Hello, world!")}`;
      const r = await cache.get(url);
      const text = await r.text();
      return { text, contentType: r.metadata.contentType };
    });

    expect(result.text).toBe("Hello, world!");
    expect(result.contentType).toBe("text/plain; charset=utf-8");
  });

  test(".data() returns raw ArrayBuffer with correct bytes", async ({ page }) => {
    const result = await page.evaluate(async () => {
      const cache = (window as any).createMediaCache({
        name: `body-data-${Date.now()}`,
      });
      const expected = '{"version":1,"feature":"test"}';
      const url = `${location.origin}/cdn/json/raw-${Date.now()}.json?body=${encodeURIComponent(expected)}`;
      const r = await cache.get(url);
      const buf = await r.data();
      const decoded = new TextDecoder().decode(buf);
      return { decoded, expected, byteLength: buf.byteLength };
    });

    expect(result.decoded).toBe(result.expected);
    expect(result.byteLength).toBe(result.expected.length);
  });

  test(".json() works on cache hit (second request)", async ({ page }) => {
    const result = await page.evaluate(async () => {
      const cache = (window as any).createMediaCache({
        name: `body-hit-${Date.now()}`,
      });
      const body = encodeURIComponent('{"cached":true}');
      const url = `${location.origin}/cdn/json/hit-${Date.now()}.json?body=${body}`;

      await cache.get(url);
      const r2 = await cache.get(url);
      const parsed = await r2.json();
      return { parsed, fromCache: r2.fromCache };
    });

    expect(result.fromCache).toBe(true);
    expect(result.parsed).toEqual({ cached: true });
  });

  test("repeated .text() calls return same value (cached promise)", async ({ page }) => {
    const result = await page.evaluate(async () => {
      const cache = (window as any).createMediaCache({
        name: `body-repeat-${Date.now()}`,
      });
      const url = `${location.origin}/cdn/text/repeat-${Date.now()}.txt?body=same`;
      const r = await cache.get(url);
      const t1 = await r.text();
      const t2 = await r.text();
      return { t1, t2, match: t1 === t2 };
    });

    expect(result.match).toBe(true);
    expect(result.t1).toBe("same");
  });

  test("network-only .json() works without storage", async ({ page }) => {
    const result = await page.evaluate(async () => {
      const cache = (window as any).createMediaCache({
        name: `body-no-${Date.now()}`,
      });
      const body = encodeURIComponent('{"net":"only"}');
      const url = `${location.origin}/cdn/json/netonly-${Date.now()}.json?body=${body}`;
      const r = await cache.get(url, { strategy: "network-only" });
      const parsed = await r.json();
      return { parsed, status: r.status };
    });

    expect(result.status).toBe("downloaded");
    expect(result.parsed).toEqual({ net: "only" });
  });
});

// ── With Service Worker ─────────────────────────────────────────────────

test.describe("CachedMedia body methods - with SW", () => {
  test.beforeEach(async ({ page }) => {
    await setupWithSW(page);
  });

  test(".json() parses JSON through SW-controlled cache", async ({ page }) => {
    const result = await page.evaluate(async () => {
      const cache = (window as any).createMediaCache({
        name: `sw-body-json-${Date.now()}`,
        serviceWorkerControlled: true,
      });
      const body = encodeURIComponent('{"sw":true,"count":42}');
      const url = `${location.origin}/cdn/json/sw-${Date.now()}.json?body=${body}`;
      const r = await cache.get(url);
      const parsed = await r.json();
      return { parsed, contentType: r.metadata.contentType };
    });

    expect(result.parsed).toEqual({ sw: true, count: 42 });
    expect(result.contentType).toBe("application/json");
  });

  test(".text() reads text through SW-controlled cache", async ({ page }) => {
    const result = await page.evaluate(async () => {
      const cache = (window as any).createMediaCache({
        name: `sw-body-text-${Date.now()}`,
        serviceWorkerControlled: true,
      });
      const url = `${location.origin}/cdn/text/sw-${Date.now()}.txt?body=${encodeURIComponent("SW text")}`;
      const r = await cache.get(url);
      return await r.text();
    });

    expect(result).toBe("SW text");
  });

  test(".json() on cache hit with SW", async ({ page }) => {
    const result = await page.evaluate(async () => {
      const cache = (window as any).createMediaCache({
        name: `sw-body-hit-${Date.now()}`,
        serviceWorkerControlled: true,
      });
      const body = encodeURIComponent('{"hit":true}');
      const url = `${location.origin}/cdn/json/sw-hit-${Date.now()}.json?body=${body}`;

      await cache.get(url);
      const r2 = await cache.get(url);
      const parsed = await r2.json();
      return { parsed, fromCache: r2.fromCache };
    });

    expect(result.fromCache).toBe(true);
    expect(result.parsed).toEqual({ hit: true });
  });

  test(".data() returns ArrayBuffer with correct bytes through SW", async ({ page }) => {
    const result = await page.evaluate(async () => {
      const cache = (window as any).createMediaCache({
        name: `sw-body-data-${Date.now()}`,
        serviceWorkerControlled: true,
      });
      const expected = '{"sw_data":"verified"}';
      const url = `${location.origin}/cdn/json/sw-data-${Date.now()}.json?body=${encodeURIComponent(expected)}`;
      const r = await cache.get(url);
      const buf = await r.data();
      const decoded = new TextDecoder().decode(buf);
      return { decoded, expected, byteLength: buf.byteLength };
    });

    expect(result.decoded).toBe(result.expected);
    expect(result.byteLength).toBe(result.expected.length);
  });
});
