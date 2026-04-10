/**
 * Detox integration tests for media-cache React Native.
 *
 * Tests the full cache feature contract through the native bridge:
 * - get/has/invalidate/clear
 * - stats/metrics
 * - events
 * - list/getEntry
 * - strategy overrides
 *
 * Prerequisites:
 *   1. npm install -D detox jest @types/jest ts-jest
 *   2. Build the app: npx detox build -c <config>
 *   3. Run: npx detox test -c <config>
 *
 * The TestRunnerScreen exposes each operation as a button.
 * Each button writes JSON to testID="result".
 * Format: { ok: boolean, data?: any, error?: string }
 */
import { by, device, element } from "detox";
import * as assert from "assert";

async function tapAndWaitForResult(
  buttonId: string,
  timeoutMs = 10000,
): Promise<{ ok: boolean; data?: any; error?: string }> {
  await element(by.id(`btn-${buttonId}`)).tap();

  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const attrs = await element(by.id("result")).getAttributes();
      const text = (attrs as any).text?.trim();
      if (text && text.startsWith("{")) {
        return JSON.parse(text);
      }
    } catch {
      // Element not ready yet
    }
    await new Promise((r) => setTimeout(r, 300));
  }

  throw new Error(`Timeout waiting for result from btn-${buttonId}`);
}

describe("MediaCache Integration", () => {
  beforeAll(async () => {
    await device.launchApp({ newInstance: true });
  });

  beforeEach(async () => {
    await device.reloadReactNative();
    // Navigate to the Test tab if tabs exist
    try {
      await element(by.text("Test")).tap();
    } catch {
      // Test tab might not exist yet or already on it
    }
  });

  it("get (miss): fetches from network", async () => {
    const r = await tapAndWaitForResult("get-miss");
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    assert.strictEqual(r.data?.fromCache, false);
  });

  it("get (hit): serves from cache", async () => {
    const r = await tapAndWaitForResult("get-hit");
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    assert.strictEqual(r.data?.fromCache, true);
  });

  it("has: returns true for cached key", async () => {
    const r = await tapAndWaitForResult("has-true");
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    assert.strictEqual(r.data?.has, true);
  });

  it("has: returns false for unknown key", async () => {
    const r = await tapAndWaitForResult("has-false");
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    assert.strictEqual(r.data?.has, false);
  });

  it("invalidate: removes the entry", async () => {
    const r = await tapAndWaitForResult("invalidate");
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    assert.strictEqual(r.data?.entryAfter, null);
  });

  it("clear: removes all entries", async () => {
    const r = await tapAndWaitForResult("clear");
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    assert.strictEqual(r.data?.count, 0);
  });

  it("stats: reflect cached data", async () => {
    const r = await tapAndWaitForResult("stats");
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    assert.ok(r.data?.entryCount >= 1, `entryCount should be >= 1, got ${r.data?.entryCount}`);
  });

  it("metrics: track requests and hits", async () => {
    const r = await tapAndWaitForResult("metrics");
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    assert.ok(r.data?.totalRequests >= 2, `totalRequests should be >= 2, got ${r.data?.totalRequests}`);
    assert.ok(r.data?.cacheHits >= 1, `cacheHits should be >= 1, got ${r.data?.cacheHits}`);
  });

  it("events: fires downloadCompleted", async () => {
    const r = await tapAndWaitForResult("events");
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    assert.ok(r.data?.events?.includes("downloadCompleted"), `events should contain downloadCompleted, got ${JSON.stringify(r.data?.events)}`);
  });

  it("list: returns all cached entries", async () => {
    const r = await tapAndWaitForResult("list");
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    assert.strictEqual(r.data?.count, 2);
  });

  it("strategy: network-only bypasses cache", async () => {
    const r = await tapAndWaitForResult("network-only");
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    assert.strictEqual(r.data?.fromCache, false);
  });

  it("getEntry: returns entry details", async () => {
    const r = await tapAndWaitForResult("get-entry");
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    assert.strictEqual(r.data?.complete, true);
    assert.ok(r.data?.totalSize > 0, `totalSize should be > 0, got ${r.data?.totalSize}`);
  });

  it("eviction: cache size stays within maxSize after exceeding budget", async () => {
    const r = await tapAndWaitForResult("eviction", 30000);
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    assert.ok(
      r.data?.totalSize <= r.data?.maxSize,
      `totalSize (${r.data?.totalSize}) should be <= maxSize (${r.data?.maxSize})`,
    );
  });

  it("TTL: ttl=0 forces re-fetch", async () => {
    const r = await tapAndWaitForResult("ttl-expire");
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    assert.strictEqual(r.data?.fromCache, false);
  });

  it("strategy: network-first always hits network", async () => {
    const r = await tapAndWaitForResult("network-first");
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    assert.strictEqual(r.data?.hasEntry, true);
  });

  it("strategy: cache-only serves from cache", async () => {
    const r = await tapAndWaitForResult("cache-only");
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    assert.strictEqual(r.data?.fromCache, true);
  });

  it("strategy: stale-while-revalidate returns stale", async () => {
    const r = await tapAndWaitForResult("swr");
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    assert.strictEqual(r.data?.fromCache, true);
  });

  it("SWR: revalidation updates cache for subsequent hit", async () => {
    const r = await tapAndWaitForResult("swr-updates-cache", 20000);
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    assert.strictEqual(r.data?.swrFromCache, true);
    assert.strictEqual(r.data?.afterRevalidation, true);
    assert.ok(r.data?.afterSize > 0, `sizeBytes should be > 0 after revalidation, got: ${r.data?.afterSize}`);
    assert.strictEqual(r.data?.afterSize, r.data?.initialSize, "sizeBytes should be consistent after 304 revalidation");
  });

  it("invalidateByTag: removes tagged entries", async () => {
    const r = await tapAndWaitForResult("invalidate-by-tag");
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    assert.strictEqual(r.data?.remaining, 1);
  });

  it("sync: reconciles index with files", async () => {
    const r = await tapAndWaitForResult("sync");
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
  });

  it("pin/unpin: pin and unpin entries", async () => {
    const r = await tapAndWaitForResult("pin-unpin");
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    assert.strictEqual(r.data?.pinned, true);
    assert.strictEqual(r.data?.unpinned, false);
  });
});
