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

/**
 * Dispatches a test op by deep link (mctestrn://run/<op-id>) and waits
 * for a matching JSON result on testID="result".
 *
 * This bypasses UI scroll + label-match + tap, eliminating a class of
 * flakes (row-wrap on narrow screens, label-substring collisions,
 * WKWebView tap-didn't-land). App.tsx's Linking handler routes the
 * URL to testRegistry.run(opId) which invokes the op's fn directly
 * and writes the result (plus an `_opId` tag) back into the same
 * <Text testID="result"> element the UI uses.
 *
 * Scheme note: we use `mctestrn://` (not `mctest://`) so Android
 * doesn't show an intent-chooser when the Ionic test app (which
 * claims `mctest://`) is also installed on the emulator - otherwise
 * 'Always use' can silently route every Detox deep link to the
 * wrong app.
 *
 * Name preserved so all 46 call sites remain unchanged.
 */
async function tapAndWaitForResult(
  buttonId: string,
  timeoutMs = 30000,
): Promise<{ ok: boolean; data?: any; error?: string }> {
  await device.openURL({ url: `mctestrn://run/${encodeURIComponent(buttonId)}` });

  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const attrs = await element(by.id("result")).getAttributes();
      const text = (attrs as any).text?.trim();
      if (text && text.startsWith("{")) {
        const parsed = JSON.parse(text);
        // Ignore stale results from a previous op.
        if (parsed._opId === buttonId) return parsed;
      }
    } catch {
      // Element not ready yet or result is mid-update.
    }
    await new Promise((r) => setTimeout(r, 100));
  }

  throw new Error(`Timeout waiting for result from ${buttonId}`);
}

describe("MediaCache Integration", () => {
  beforeAll(async () => {
    await device.launchApp({ newInstance: true });
  });

  it("get (miss): fetches from network", async () => {
    const r = await tapAndWaitForResult("get-miss");
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    assert.strictEqual(r.data?.fromCache, false);
  });

  // Regression guard for a cached image rendering blank. `src` used to be the
  // bare filesystem path the C++ core reports, which React Native resolves as
  // the name of a bundled drawable - `Uri.EMPTY`, a warning in logcat, and a
  // transparent bitmap. Every byte-level test passed throughout, because the
  // bytes were never the problem.
  it("image: the returned src loads through RN's own image loader", async () => {
    const r = await tapAndWaitForResult("image-src-loads");
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    assert.ok(
      r.data?.src?.startsWith("file://"),
      `src needs a scheme RN can parse, got: ${r.data?.src}`,
    );
    assert.strictEqual(r.data?.width, 8);
    assert.strictEqual(r.data?.height, 8);
  });

  it("image: the #v= cache-bust fragment survives the load", async () => {
    const r = await tapAndWaitForResult("image-src-loads-with-version-fragment");
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    assert.strictEqual(r.data?.width, 8);
    assert.strictEqual(r.data?.height, 8);
  });

  it("get (hit): serves from cache", async () => {
    const r = await tapAndWaitForResult("get-hit");
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    assert.strictEqual(r.data?.fromCache, true);
  });

  // A native-only app installs `media-cache-react-native` alone and drives
  // the cache directly - no `<CacheProvider>`, no hooks, no JS engine. That
  // the package *installs* that way is checked by `make verify-rn-standalone`;
  // this checks the surface behaves on a device.
  it("native-only: MediaCache.create serves a miss then a hit with no provider", async () => {
    const r = await tapAndWaitForResult("native-only-standalone");
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    assert.strictEqual(r.data?.missFromCache, false);
    assert.strictEqual(r.data?.hitFromCache, true);
    assert.strictEqual(r.data?.has, true);
    assert.ok((r.data?.byteLength ?? 0) > 0, `expected bytes, got: ${JSON.stringify(r)}`);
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

  it("prefetch: batch warms every URL to a cache hit", async () => {
    const r = await tapAndWaitForResult("prefetch-batch");
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    assert.ok(
      Array.isArray(r.data?.has) && r.data.has.every(Boolean),
      `every URL should be cached, got: ${JSON.stringify(r.data?.has)}`,
    );
    assert.strictEqual(r.data?.fromCache, true);
  });

  it("prefetch: idempotent over an already-fresh entry", async () => {
    const r = await tapAndWaitForResult("prefetch-idempotent");
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    assert.strictEqual(r.data?.fromCache, true);
  });

  it("prefetch: per-item cacheKey stores under the custom key", async () => {
    const r = await tapAndWaitForResult("prefetch-item-cachekey");
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    assert.strictEqual(r.data?.underKey, true);
    assert.strictEqual(r.data?.underUrl, false);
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

  it("network-only: body is read from memory, src is native, release frees it", async () => {
    const r = await tapAndWaitForResult("network-only-body");
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    assert.strictEqual(r.data?.scheme, device.getPlatform() === "ios" ? "blob" : "content");
    assert.strictEqual(r.data?.readAfterRelease, "rejected");
  });

  it("getEntry: returns entry details", async () => {
    const r = await tapAndWaitForResult("get-entry");
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    assert.strictEqual(r.data?.complete, true);
    assert.ok(r.data?.totalSize > 0, `totalSize should be > 0, got ${r.data?.totalSize}`);
  });

  it("native sync reads: getEntrySync answers on the JSI index and on the blocking fallback", async () => {
    const r = await tapAndWaitForResult("native-sync-reads");
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    // `create()` attempts the install itself, so the fast path is live by the
    // time the first sync read runs - on every architecture and engine.
    assert.strictEqual(r.data?.indexInstalled, true, `__mc_index should be installed after create(), got: ${JSON.stringify(r)}`);
  });

  it("shared MediaCache surface: every contract member answers on the native engine", async () => {
    const r = await tapAndWaitForResult("shared-cache-surface");
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    assert.strictEqual(r.data?.engine, "native", `expected the factory to pick NativeMediaCache, got: ${JSON.stringify(r.data)}`);
  });

  it("MediaCache.create: both packages' copies build the native engine, and only the factory for this platform runs", async () => {
    const r = await tapAndWaitForResult("media-cache-create-picks-engine");
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    assert.strictEqual(r.data?.bindingEngine, "native", `binding copy: ${JSON.stringify(r.data)}`);
    assert.strictEqual(r.data?.coreEngine, "native", `core copy: ${JSON.stringify(r.data)}`);
  });

  it("tier3 jsi index: zero-copy index is installed and matches the bridge", async () => {
    const r = await tapAndWaitForResult("tier3-jsi-index");
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    // The build variant is chosen by RN_ARCH / RN_JS_ENGINE (see .detoxrc.js),
    // and this is the spec that proves the index on each, so it first checks
    // the app is on the runtime it was asked for.
    const expectedArch = process.env.RN_ARCH === "old" ? "old" : "new";
    const expectedEngine = process.env.RN_JS_ENGINE === "jsc" ? "jsc" : "hermes";
    assert.strictEqual(r.data?.runtime?.arch, expectedArch, `expected ${expectedArch} arch, got: ${JSON.stringify(r.data?.runtime)}`);
    assert.strictEqual(r.data?.runtime?.engine, expectedEngine, `expected ${expectedEngine}, got: ${JSON.stringify(r.data?.runtime)}`);
    // Every native runtime must have the JSI host object installed.
    assert.strictEqual(r.data?.installed, true, `__mc_index should be installed on native, got: ${JSON.stringify(r)}`);
    assert.strictEqual(r.data?.keyPresent, true, `key should be present in idx.keys(), got: ${JSON.stringify(r)}`);
    assert.ok(r.data?.size >= 1, `idx.size() should be >= 1, got ${r.data?.size}`);
    assert.strictEqual(
      r.data?.indexBytes,
      r.data?.bridgeBytes,
      `index cachedBytes (${r.data?.indexBytes}) should match bridge (${r.data?.bridgeBytes})`,
    );
    // Aggregated stats/metrics also served zero-copy and must match the bridge.
    assert.strictEqual(r.data?.statsMatch, true, `index stats should match bridge, got: ${JSON.stringify(r)}`);
    assert.strictEqual(r.data?.metricsMatch, true, `index metrics should match bridge, got: ${JSON.stringify(r)}`);
  });

  it("js native download: routes through downloadToStorage (no payload write)", async () => {
    const r = await tapAndWaitForResult("js-native-download");
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    assert.strictEqual(r.data?.downloadCount, 1, `native download should run once, got: ${JSON.stringify(r)}`);
    assert.strictEqual(r.data?.payloadWrites, 0, `payload must not cross write(), got: ${JSON.stringify(r)}`);
    assert.ok(r.data?.progressSeen >= 1, `expected native progress, got: ${JSON.stringify(r)}`);
    assert.ok(r.data?.storedBytes > 0, `expected bytes on disk, got: ${JSON.stringify(r)}`);
    assert.strictEqual(
      r.data?.storedBytes,
      r.data?.sizeBytes,
      `stored bytes (${r.data?.storedBytes}) should equal entry size (${r.data?.sizeBytes})`,
    );
  });

  it("js native download: falls back to write() when a custom fetcher is set", async () => {
    const r = await tapAndWaitForResult("js-native-download-fallback-fetcher");
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    assert.strictEqual(r.data?.downloadCount, 0, `native path must be skipped, got: ${JSON.stringify(r)}`);
    assert.ok(r.data?.fetcherCalls >= 1, `custom fetcher should be used, got: ${JSON.stringify(r)}`);
    assert.strictEqual(r.data?.payloadWrites, 1, `payload should go via write(), got: ${JSON.stringify(r)}`);
  });

  it("js native download: falls back to write() when a cacheWillWrite plugin is set", async () => {
    const r = await tapAndWaitForResult("js-native-download-fallback-plugin");
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    assert.strictEqual(r.data?.downloadCount, 0, `native path must be skipped, got: ${JSON.stringify(r)}`);
    assert.ok(r.data?.transformCalls >= 1, `plugin transform should run, got: ${JSON.stringify(r)}`);
    assert.strictEqual(r.data?.payloadWrites, 1, `payload should go via write(), got: ${JSON.stringify(r)}`);
  });

  it("js native download: non-2xx cleans up the file and rejects", async () => {
    const r = await tapAndWaitForResult("js-native-download-non2xx");
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    assert.strictEqual(r.data?.threw, true, `get() should reject on 404, got: ${JSON.stringify(r)}`);
    assert.strictEqual(r.data?.orphan, false, `partial file must be deleted, got: ${JSON.stringify(r)}`);
  });

  it("expo native download: real downloadAsync streams bytes to disk", async () => {
    const r = await tapAndWaitForResult("expo-native-download");
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    assert.strictEqual(r.data?.exists, true, `downloaded file should exist on disk, got: ${JSON.stringify(r)}`);
    assert.ok(r.data?.fileSize > 0, `on-disk file should be non-empty, got: ${JSON.stringify(r)}`);
    assert.strictEqual(
      r.data?.fileSize,
      r.data?.sizeBytes,
      `on-disk size (${r.data?.fileSize}) should equal entry size (${r.data?.sizeBytes})`,
    );
    assert.strictEqual(
      r.data?.readBytes,
      r.data?.sizeBytes,
      `bytes read back (${r.data?.readBytes}) should equal entry size (${r.data?.sizeBytes})`,
    );
  });

  it("blob-util native download: real fetch-to-disk streams bytes", async () => {
    const r = await tapAndWaitForResult("blobutil-native-download");
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    assert.strictEqual(r.data?.exists, true, `downloaded file should exist on disk, got: ${JSON.stringify(r)}`);
    assert.ok(r.data?.fileSize > 0, `on-disk file should be non-empty, got: ${JSON.stringify(r)}`);
    assert.strictEqual(
      r.data?.fileSize,
      r.data?.sizeBytes,
      `on-disk size (${r.data?.fileSize}) should equal entry size (${r.data?.sizeBytes})`,
    );
    assert.strictEqual(
      r.data?.readBytes,
      r.data?.sizeBytes,
      `bytes read back (${r.data?.readBytes}) should equal entry size (${r.data?.sizeBytes})`,
    );
  });

  it("rnfs native download: real downloadFile streams bytes", async () => {
    const r = await tapAndWaitForResult("rnfs-native-download");
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    assert.strictEqual(r.data?.exists, true, `downloaded file should exist on disk, got: ${JSON.stringify(r)}`);
    assert.ok(r.data?.fileSize > 0, `on-disk file should be non-empty, got: ${JSON.stringify(r)}`);
    assert.strictEqual(
      r.data?.fileSize,
      r.data?.sizeBytes,
      `on-disk size (${r.data?.fileSize}) should equal entry size (${r.data?.sizeBytes})`,
    );
    assert.strictEqual(
      r.data?.readBytes,
      r.data?.sizeBytes,
      `bytes read back (${r.data?.readBytes}) should equal entry size (${r.data?.sizeBytes})`,
    );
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

  it("strategy: NetworkFirst({ fallbackAfterMs }) answers from cache when the network is slow", async () => {
    const r = await tapAndWaitForResult("network-first-fallback-after");
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    assert.strictEqual(r.data?.fromCache, true);
  });

  it("strategy: cache-only serves from cache", async () => {
    const r = await tapAndWaitForResult("cache-only");
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    assert.strictEqual(r.data?.fromCache, true);
  });

  it("strategy: stale-while-revalidate returns stale from cache", async () => {
    const r = await tapAndWaitForResult("swr");
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    assert.strictEqual(r.data?.secondFromCache, true);
  });

  it("SWR: fresh entry - no background revalidation", async () => {
    const r = await tapAndWaitForResult("swr-fresh-no-network");
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
  });

  it("SWR: stale-in-window, 304 refreshes TTL", async () => {
    const r = await tapAndWaitForResult("swr-stale-revalidate-304", 20000);
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
  });

  it("SWR: stale-in-window, 200 updates data", async () => {
    const r = await tapAndWaitForResult("swr-stale-revalidate-200", 20000);
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
  });

  // Past the stale window the entry is too old to serve at all, so SWR stops
  // being stale-then-revalidate and both gets block on the network. The op
  // ran on web only until now (rn-web-e2e-findings §10.2).
  it("SWR: past the stale window, both gets block on the network", async () => {
    const r = await tapAndWaitForResult("swr-too-stale", 20000);
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    assert.strictEqual(r.data?.r1Cache, false, "first get should be network");
    assert.strictEqual(r.data?.r2Cache, false, "too-stale must not serve from cache");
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

  it("cacheKey: two URLs sharing a logical key hit the same entry", async () => {
    const r = await tapAndWaitForResult("cache-key");
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    assert.strictEqual(r.data?.r2FromCache, true, "second URL with same cacheKey should be a cache hit");
    assert.strictEqual(r.data?.hasByKey, true, "has() should return true for the custom key");
    assert.strictEqual(r.data?.hasByUrlA, false, "has() should not match the URL when a cacheKey is set");
    assert.strictEqual(r.data?.entryCount, 1, "only one entry should exist for the shared cacheKey");
  });

  it("strategy: network-first at cache-creation applies to bare gets", async () => {
    const r = await tapAndWaitForResult("default-strategy");
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    assert.strictEqual(r.data?.r1FromCache, false);
    assert.strictEqual(r.data?.r2FromCache, false, "network-first should always hit network");
    assert.strictEqual(r.data?.hasEntry, true, "network-first should still write to cache");
  });

  it("layout: flat + naming: uuid at cache-creation shape the on-disk path", async () => {
    const r = await tapAndWaitForResult("cache-layout-naming");
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    assert.strictEqual(r.data?.uuidNamed, true, `filename should be a UUID: ${r.data?.path}`);
    assert.strictEqual(r.data?.flat, true, `entry should sit at the cache root: ${r.data?.path}`);
  });

  it("events: multiple types fire across get/hit/clear", async () => {
    const r = await tapAndWaitForResult("event-types");
    assert.strictEqual(r.ok, true, `expected all required events, got: ${JSON.stringify(r)}`);
    for (const t of ["cacheMiss", "downloadStarted", "downloadCompleted", "cacheHit", "cacheCleared"]) {
      assert.ok(r.data?.seen?.includes(t), `event ${t} should fire, got ${JSON.stringify(r.data?.seen)}`);
    }
  });

  it("events: cacheSyncCompleted fires on sync()", async () => {
    const r = await tapAndWaitForResult("sync-events", 15000);
    assert.strictEqual(r.ok, true, `expected sync event to fire, got: ${JSON.stringify(r)}`);
    assert.ok(r.data?.syncEvents >= 1, `syncEvents should be >= 1, got ${r.data?.syncEvents}`);
  });

  it("events: burst of N concurrent gets - no drops, per-key ordering preserved", async () => {
    const r = await tapAndWaitForResult("event-burst", 30000);
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    assert.strictEqual(
      r.data?.completedCount,
      r.data?.expectedN,
      `downloadCompleted count should equal expectedN (${r.data?.expectedN}), got ${r.data?.completedCount}`,
    );
    assert.strictEqual(
      r.data?.listCount,
      r.data?.expectedN,
      `final list length should equal expectedN, got ${r.data?.listCount}`,
    );
    assert.strictEqual(
      r.data?.orderingViolations,
      0,
      `no per-key ordering violations expected, got ${r.data?.orderingViolations}`,
    );
  });

  it("§P1.5g: K parallel gets on SAME cold URL → 1 fetch/download/store, K mediaRequested+cacheMiss", async () => {
    // End-to-end verification of the "deduplicate work, not observability"
    // contract across the JS ↔ RN bridge ↔ native C++ stack. The native
    // test `test_concurrent_gets.cpp` covers this at the engine layer with
    // a blocking HTTP mock; this test pins the same contract across the
    // bridge by using the test-server's request counter and a __delay_ms
    // query param to hold the leader's HTTP fetch.
    const r = await tapAndWaitForResult("event-cold-fanin", 30000);
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    assert.strictEqual(r.data?.mediaRequested, r.data?.K, "mediaRequested must fire once per caller");
    assert.strictEqual(r.data?.cacheMiss, r.data?.K, "cacheMiss must fire once per caller");
    assert.strictEqual(r.data?.cacheHit, 0, "no cacheHit expected - all K callers race on cold key");
    assert.strictEqual(r.data?.downloadStarted, 1, "exactly 1 downloadStarted (work is deduped)");
    assert.strictEqual(r.data?.downloadCompleted, 1, "exactly 1 downloadCompleted (work is deduped)");
    assert.strictEqual(r.data?.cacheStored, 1, "exactly 1 cacheStored (work is deduped)");
    assert.strictEqual(r.data?.httpRequests, 1, "exactly 1 HTTP request reached the server");
    assert.strictEqual(r.data?.allSameSize, true, "all K callers should receive identical bytes");
  });

  // ── Signed URL tests (require test-server /signed/* endpoint) ──
  it("Signed URL: resolve and fetch via per-request resolver", async () => {
    const r = await tapAndWaitForResult("signed-url-resolve", 15000);
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    assert.strictEqual(r.data?.fromCache, false, "first signed URL fetch should be from network");
  });

  it("Signed URL: second request is a cache hit by logical key", async () => {
    const r = await tapAndWaitForResult("signed-url-cache-hit", 15000);
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    assert.strictEqual(r.data?.fromCache, true, "second request should be cache hit");
  });

  it("Signed URL: 403 triggers re-resolution with fresh token", async () => {
    const r = await tapAndWaitForResult("signed-url-403-retry", 15000);
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    assert.strictEqual(r.data?.resolverCalls, 2, "resolver should be called twice (expired + fresh)");
  });

  it("Signed URL: config-level resolver applies to bare gets", async () => {
    const r = await tapAndWaitForResult("signed-url-config", 15000);
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    assert.strictEqual(r.data?.configCalls, 1, "config-level resolver should be called exactly once");
    assert.strictEqual(r.data?.fromCache, false, "first get should not be from cache");
  });

  it("Signed URL: per-request resolver overrides config-level resolver", async () => {
    const r = await tapAndWaitForResult("signed-url-config-override", 15000);
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    assert.strictEqual(r.data?.configCalls, 0, "config-level resolver should NOT be called when per-request is supplied");
    assert.strictEqual(r.data?.perReqCalls, 1, "per-request resolver should be called exactly once");
  });

  it("Signed URL: config-level 403 triggers re-resolution", async () => {
    const r = await tapAndWaitForResult("signed-url-config-403", 15000);
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    assert.strictEqual(r.data?.configCalls, 2, "config-level resolver should retry after 403 (expired + fresh)");
  });

  // ── Cookie session tests (require test-server /auth/* endpoints) ──
  //
  // Cross-stack, and deliberately so: the login is issued by RN's `fetch` and
  // the protected read by the native cache, so these fail if the two ever stop
  // sharing a cookie jar - the WebView CookieManager on Android,
  // HTTPCookieStorage.shared on iOS.
  it("Cookies: a fetch login is presented on a native cache get", async () => {
    const r = await tapAndWaitForResult("cookie-session-shared", 20000);
    assert.strictEqual(
      r.ok,
      true,
      `login session did not reach the native HTTP client: ${JSON.stringify(r)}`,
    );
    assert.strictEqual(r.data?.fromCache, false, "gated asset should come from the network");
    assert.strictEqual(r.data?.sizeBytes, 8192, "should have received the full gated body");
    assert.strictEqual(
      r.data?.fetchSideSession,
      r.data?.session,
      "fetch and the server should agree on which session was issued",
    );
  });

  it("Cookies: a cache with cookies disabled is refused", async () => {
    const r = await tapAndWaitForResult("cookie-session-off", 20000);
    assert.strictEqual(r.ok, true, `expected the gated get to fail, got: ${JSON.stringify(r)}`);
    assert.strictEqual(r.data?.failed, true, "cookies:false must not pick up the ambient session");
  });

  it("Cookies: an explicit Cookie header works with the store off", async () => {
    const r = await tapAndWaitForResult("cookie-session-explicit-header", 20000);
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    assert.strictEqual(r.data?.sizeBytes, 8192, "caller-supplied cookie should satisfy the gate");
  });

  // ── Retry tests (RN bridge round-trip - see ops definition for
  //    rationale; native engine semantics are exhaustively covered by
  //    MediaCacheKitTests/RetryInstrumentedTest). ───────────
  it("Retry: cache-level maxRetries=2 recovers after 503×2", async () => {
    const r = await tapAndWaitForResult("retry-http-recovers", 15000);
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    assert.strictEqual(r.data?.fromCache, false, "first fetch should be network");
    assert.ok((r.data?.sizeBytes ?? 0) > 0, `recovered body should be non-empty, got ${r.data?.sizeBytes}`);
  });

  it("Retry: default policy does NOT retry on 503", async () => {
    const r = await tapAndWaitForResult("retry-default-no-retry", 15000);
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    assert.strictEqual(r.data?.recovered, false, "default maxRetries=0 must not recover the 503");
  });

  it("Retry: per-request retry overrides cache-level", async () => {
    const r = await tapAndWaitForResult("retry-per-request-override", 15000);
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    assert.strictEqual(r.data?.fromCache, false, "first fetch should be network");
    assert.ok((r.data?.sizeBytes ?? 0) > 0, `per-request retry should have recovered, got sizeBytes=${r.data?.sizeBytes}`);
  });

  it("Retry: maxRetries=1 exhausted on /retry/always-fail", async () => {
    const r = await tapAndWaitForResult("retry-exhausted", 15000);
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    assert.strictEqual(r.data?.recovered, false, "always-503 must not yield a cached body even with retries");
  });

  // ── Negative cache (the same ops the web runtime spec runs, here over the
  //    native bridge: `negativeCache` is marshalled as a JSON string on the
  //    get path, so the JS-core pass proves nothing about this one).
  //    Every assertion is the origin's request counter - a remembered
  //    failure is only observable as the request that did not happen. ──────
  it("negativeCache: opt-in - both callers reach origin", async () => {
    const r = await tapAndWaitForResult("negative-cache-off-by-default", 20000);
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    assert.strictEqual(r.data?.hits, 2, "default policy must not suppress anything");
  });

  it("negativeCache: a remembered 404 suppresses the next fetch", async () => {
    const r = await tapAndWaitForResult("negative-cache-suppresses-404", 20000);
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    assert.strictEqual(r.data?.afterFirst, 1, "first get should reach origin");
    assert.strictEqual(r.data?.afterSecond, 1, "second get should be suppressed, not refetched");
  });

  it("negativeCache: the events carry status, count and retry time", async () => {
    // The one op here that reads the event rather than the request counter.
    // It goes through `MediaCache.create`, whose event seam used to keep
    // four fields and drop the rest, so the payload the plugin sends arrived
    // as a bare "something was suppressed".
    const r = await tapAndWaitForResult("negative-cache-event-payload", 20000);
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    assert.strictEqual(r.data?.suppressed?.httpStatus, 404, "the status the origin gave");
    assert.strictEqual(r.data?.suppressed?.consecutiveFailures, 1, "one failure so far");
  });

  it("negativeCache: consult:false records without suppressing", async () => {
    const r = await tapAndWaitForResult("negative-cache-consult-false", 20000);
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    assert.strictEqual(r.data?.hits, 2, "consult:false must let both gets through");
  });

  it("negativeCache: clearFailure lets the next caller through", async () => {
    const r = await tapAndWaitForResult("negative-cache-clear-failure", 20000);
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    assert.strictEqual(r.data?.suppressed, 1, "second get should have been suppressed");
    assert.strictEqual(r.data?.cleared, true, "clearFailure should report a record was removed");
    assert.strictEqual(r.data?.afterClear, 2, "the get after clearFailure should reach origin");
  });

  it("negativeCache: a 401 is never remembered", async () => {
    const r = await tapAndWaitForResult("negative-cache-401-never-remembered", 20000);
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    assert.strictEqual(r.data?.hits, 2, "an auth failure describes the caller, not the asset");
  });

  it("negativeCache: remember:false leaves nothing to suppress", async () => {
    const r = await tapAndWaitForResult("negative-cache-remember-false", 20000);
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    assert.strictEqual(r.data?.hits, 2, "nothing was recorded, so nothing can be suppressed");
  });

  // ── TTL tests (require test-server on port 4567) ────────
  it("TTL: max-age caches correctly", async () => {
    const r = await tapAndWaitForResult("ttl-max-age", 15000);
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    assert.strictEqual(r.data?.r1Cache, false, "first fetch should be network");
    assert.strictEqual(r.data?.r2Cache, true, "second fetch should be cached (max-age=3600)");
  });

  it("TTL: no-store is ignored (content still cached)", async () => {
    const r = await tapAndWaitForResult("ttl-no-store", 15000);
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    assert.strictEqual(r.data?.fromCache, true, "no-store is ignored; content is cached");
  });

  it("TTL: immutable caches forever", async () => {
    const r = await tapAndWaitForResult("ttl-immutable", 15000);
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    assert.strictEqual(r.data?.r1Cache, false, "first fetch should be network");
    assert.strictEqual(r.data?.r2Cache, true, "immutable should cache permanently");
  });

  it("TTL: client ttl=0 overrides server max-age", async () => {
    const r = await tapAndWaitForResult("ttl-override", 15000);
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    assert.strictEqual(r.data?.fromCache, false, "ttl=0 should override max-age=3600");
  });

  // ── ETag tests (require test-server on port 4567) ───────
  it("ETag: stored from server response", async () => {
    const r = await tapAndWaitForResult("etag-stored", 15000);
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    assert.strictEqual(r.data?.fromCache, false, "first fetch should be network");
    assert.strictEqual(r.data?.hasEntry, true, "entry should exist with ETag metadata");
  });

  it("ETag: SWR 304 refreshes TTL without changing data", async () => {
    const r = await tapAndWaitForResult("etag-304", 20000);
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    assert.strictEqual(r.data?.r1Cache, false, "initial fetch should be network");
    assert.strictEqual(r.data?.r2Cache, true, "SWR should return stale");
    assert.strictEqual(r.data?.r3Cache, true, "after 304 revalidation, cache-first should hit");
    assert.strictEqual(r.data?.finalSize, r.data?.initialSize, "304 should not change data size");
  });

  it("ETag: SWR 200 updates cached data", async () => {
    const r = await tapAndWaitForResult("etag-update", 20000);
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    assert.strictEqual(r.data?.r1Cache, false, "initial fetch should be network");
    assert.strictEqual(r.data?.r2Cache, true, "SWR should return stale");
    assert.strictEqual(r.data?.r3Cache, true, "after 200 revalidation, cache-first should hit");
    assert.notStrictEqual(r.data?.finalSize, r.data?.initialSize, "200 revalidation should change data size");
    assert.ok(r.data?.finalSize > r.data?.initialSize, `new data should be larger: ${r.data?.finalSize} > ${r.data?.initialSize}`);
  });

  // ── Explicit revalidation (require test-server on port 4567) ───────
  it("revalidate: a 304 keeps the cached bytes", async () => {
    const r = await tapAndWaitForResult("revalidate-304", 20000);
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    assert.strictEqual(r.data?.status, "not-modified");
  });

  it("revalidate: a 200 replaces the cached bytes", async () => {
    const r = await tapAndWaitForResult("revalidate-200", 20000);
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    assert.strictEqual(r.data?.status, "updated");
    assert.notStrictEqual(r.data?.finalSize, r.data?.initialSize, "the new body should be stored");
  });

  it("revalidate: force downloads again without validators", async () => {
    const r = await tapAndWaitForResult("revalidate-force", 20000);
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    assert.strictEqual(r.data?.status, "updated");
  });

  it("revalidate: an unknown key fails with ENTRY_NOT_FOUND", async () => {
    const r = await tapAndWaitForResult("revalidate-unknown", 15000);
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    assert.strictEqual(r.data?.errorCode, "ENTRY_NOT_FOUND");
  });

  it("revalidate: reachable from a handle", async () => {
    const r = await tapAndWaitForResult("revalidate-handle", 20000);
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
  });

  it("invalidate: soft keeps the entry, hard drops it", async () => {
    const r = await tapAndWaitForResult("invalidate-soft", 15000);
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    assert.strictEqual(r.data?.afterSoft, true);
    assert.strictEqual(r.data?.afterHard, false);
  });

  // ── RN state-sync pipeline (native events → BackendCacheStore → real state libs) ──
  //
  // These ops mount REAL library stores (Redux Toolkit configureStore, zustand
  // vanilla createStore, MobX makeAutoObservable + runInAction + reaction) -
  // not spy fakes - so adapter/library contract drift fails on-device.
  it("State sync: native cache events land in a real Redux Toolkit store", async () => {
    const r = await tapAndWaitForResult("state-sync-redux", 15000);
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    assert.ok(
      r.data?.actionCount >= 2,
      `expected at least 2 dispatched actions, got ${r.data?.actionCount}`,
    );
    assert.ok(
      Array.isArray(r.data?.types) &&
        r.data.types.includes("MEDIA_CACHE/DOWNLOAD_COMPLETED"),
      `expected DOWNLOAD_COMPLETED action type, got ${JSON.stringify(r.data?.types)}`,
    );
    assert.ok(
      r.data.types.includes("MEDIA_CACHE/CACHE_HIT"),
      `expected CACHE_HIT action type, got ${JSON.stringify(r.data?.types)}`,
    );
    assert.ok(
      r.data?.entryCount >= 1,
      `mounted slice should have at least 1 entry, got ${r.data?.entryCount}`,
    );
    assert.ok(
      r.data?.totalRequests >= 2,
      `metrics should show >= 2 requests, got ${r.data?.totalRequests}`,
    );
    assert.strictEqual(
      r.data?.sliceStableAfterUnbind,
      true,
      "mounted slice must stop updating after unbind",
    );
  });

  it("State sync: real zustand store hydrates entries and preserves foreign slices", async () => {
    const r = await tapAndWaitForResult("state-sync-zustand", 15000);
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    assert.ok(
      Array.isArray(r.data?.entryUrls) && r.data.entryUrls.length >= 2,
      `expected both test URLs in cacheEntries, got ${JSON.stringify(r.data?.entryUrls)}`,
    );
    assert.ok(
      r.data?.notifications > 0,
      `real store subscribers should be notified, got ${r.data?.notifications}`,
    );
    assert.strictEqual(
      r.data?.unrelatedSurvived,
      true,
      "zustand shallow merge must not clobber foreign slice fields",
    );
  });

  it("State sync: native cache events trigger a real MobX reaction", async () => {
    const r = await tapAndWaitForResult("state-sync-mobx", 15000);
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    assert.ok(
      r.data?.reactionFires > 0,
      `expected the MobX reaction on cacheEntries to fire, got ${r.data?.reactionFires}`,
    );
    assert.strictEqual(
      r.data?.stateRefChanged,
      true,
      "target.cacheState reference should have changed after native events",
    );
    assert.strictEqual(
      r.data?.entriesRefChanged,
      true,
      "target.cacheEntries reference should have changed after download completes",
    );
    assert.ok(
      r.data?.entryCount >= 1,
      `target.cacheEntries should hold >= 1 entry, got ${r.data?.entryCount}`,
    );
    assert.ok(
      r.data?.totalRequests >= 2,
      `target.cacheMetrics.totalRequests should be >= 2, got ${r.data?.totalRequests}`,
    );
    assert.ok(
      r.data?.lastEventType === "cacheHit" ||
        r.data?.lastEventType === "downloadCompleted",
      `expected last native event cacheHit or downloadCompleted, got ${r.data?.lastEventType}`,
    );
  });

  // RN analogue of the web CacheStore activeCount-staleness bug (terminal
  // events firing before the queue decrements its counter). The backend
  // store derives activeCount from native stats() refreshes - a separate
  // implementation from the web fix - so it gets its own on-device proof.
  it("State sync: activeCount settles back to 0 after downloads complete", async () => {
    const r = await tapAndWaitForResult("state-sync-active-count-settles", 20000);
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    assert.strictEqual(
      r.data?.activeCount,
      0,
      `activeCount must settle to 0, got ${r.data?.activeCount}`,
    );
    assert.strictEqual(
      r.data?.queued,
      0,
      `queue.queued must settle to 0, got ${r.data?.queued}`,
    );
  });

  // Transport visibility: reports whether the JSI index fast path
  // (globalThis.__mc_index) is installed after a body read, and asserts the
  // store hydrates regardless. jsiInstalled is logged, not asserted - old
  // arch legitimately runs on the bridge.
  it("State sync: store hydrates and reports JSI/bridge transport", async () => {
    const r = await tapAndWaitForResult("state-sync-jsi-transport", 15000);
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    assert.ok(
      r.data?.entryCount >= 1,
      `store must hydrate entries on either transport, got ${r.data?.entryCount}`,
    );
    // eslint-disable-next-line no-console
    console.log(
      `[state-sync-jsi-transport] platform=${r.data?.platform} jsiInstalled=${r.data?.jsiInstalled}`,
    );
  });

  it("State sync: entries snapshot populated from native getEntry", async () => {
    const r = await tapAndWaitForResult("state-sync-entries", 15000);
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    assert.strictEqual(r.data?.complete, true, "entry should be marked complete");
    assert.ok(
      r.data?.firstSize > 0,
      `entry size should be > 0, got ${r.data?.firstSize}`,
    );
  });

  // Closes TEST_MATRIX §P1.5 gap: "JS snapshot matches C++ index after burst of
  // events". 120 ops (30 keys × 4 gets) in parallel, then verify every layer
  // (event stream, BackendCacheStore, native list/metrics) agrees.
  it("Event stress: store snapshot matches native index after mixed burst", async () => {
    const r = await tapAndWaitForResult("event-stress-consistency", 45000);
    assert.strictEqual(
      r.ok,
      true,
      `expected ok, got: ${JSON.stringify(r.data)} err=${r.error}`,
    );
    assert.strictEqual(r.data?.phase1Hits, 0, "phase 1 (downloads) must all miss");
    assert.strictEqual(r.data?.phase2Misses, 0, "phase 2 (hits) must all hit");
    // No-drops: each distinct URL must appear in every event stream.
    assert.strictEqual(r.data?.missingStarted, 0, "every URL must fire downloadStarted");
    assert.strictEqual(r.data?.missingCompleted, 0, "every URL must fire downloadCompleted");
    assert.strictEqual(r.data?.missingHit, 0, "every URL must fire cacheHit");
    // Exact-count assertions guard against the native-bridge fan-out
    // regression (§P1.5f): one C++ event must produce exactly one JS call
    // per subscribed handler, regardless of how many other listeners are
    // attached to the same event type.
    assert.strictEqual(
      r.data?.downloadStartedCount,
      r.data?.distinctCacheKeys,
      `expected exactly ${r.data?.distinctCacheKeys} downloadStarted, got ${r.data?.downloadStartedCount} (native-bridge fan-out regression?)`,
    );
    assert.strictEqual(
      r.data?.downloadCompletedCount,
      r.data?.distinctCacheKeys,
      `expected exactly ${r.data?.distinctCacheKeys} downloadCompleted, got ${r.data?.downloadCompletedCount} (native-bridge fan-out regression?)`,
    );
    assert.strictEqual(
      r.data?.cacheHitCount,
      r.data?.distinctCacheKeys * (r.data?.opsPerKey - 1),
      `expected exactly ${r.data?.distinctCacheKeys * (r.data?.opsPerKey - 1)} cacheHit, got ${r.data?.cacheHitCount} (native-bridge fan-out regression?)`,
    );
    assert.strictEqual(
      r.data?.orderingViolations,
      0,
      `per-key ordering violations: ${JSON.stringify(r.data?.orderingSample)}`,
    );
    assert.strictEqual(
      r.data?.entriesMatch,
      true,
      `JS entry count (${r.data?.jsEntryCount}) must match native (${r.data?.nativeEntryCount})`,
    );
    assert.strictEqual(
      r.data?.metricsMatch,
      true,
      `JS totalRequests (${r.data?.jsTotalRequests}) must match native (${r.data?.nativeTotalRequests})`,
    );
    assert.strictEqual(r.data?.allJsCacheKeysInNative, true, "every JS-tracked key must be in native index");
    assert.strictEqual(r.data?.allNativeCacheKeysInJs, true, "every native-index key must be in JS snapshot");
  });

  // Closes the C13 audit gap (PRE_RELEASE_AUDIT). Native SDKs ship a
  // `bind(url)` convenience that wraps SWR + auto-update on top of the
  // `entryRevalidated` event. Hybrid SDKs (RN/Flutter/Capacitor) deliberately
  // *don't* ship `bind()` - they expose the underlying `entryRevalidated`
  // event so the user can compose the same workflow themselves. This test
  // proves the compose-it-yourself recipe works through the real RN bridge:
  //
  //   1. SWR get warms the cache,
  //   2. a second SWR get returns the stale entry + triggers revalidation,
  //   3. the `entryRevalidated` event fires for the cached key,
  //   4. a follow-up `cache-only` get returns the freshly revalidated bytes.
  //
  // bind() parity for RN ≡ steps 1–4 succeeding without touching `bind()`.
  it("bind() parity: SWR get → entryRevalidated → cache-only get returns fresh bytes", async () => {
    const r = await tapAndWaitForResult("bind-equivalence-via-events", 15000);
    assert.strictEqual(
      r.ok,
      true,
      `expected ok, got: ${JSON.stringify(r.data)} err=${r.error}`,
    );
    assert.ok(
      typeof r.data?.eventCount === "number" && r.data.eventCount >= 1,
      `entryRevalidated must fire at least once, got ${r.data?.eventCount}`,
    );
    assert.notStrictEqual(
      r.data?.v1Size,
      r.data?.v2Size,
      `bytes must change after revalidation, got v1=${r.data?.v1Size} v2=${r.data?.v2Size}`,
    );
  });

  // Closes the C14 audit gap (PRE_RELEASE_AUDIT §K). The previous case
  // proves the *raw* `entryRevalidated` event reaches JS via the bridge.
  // This case proves the *higher-level* reactive surface that
  // `useCachedEntry` consumes - `createBackendCacheStore` - actually
  // re-notifies subscribers and re-pulls metadata when SWR background
  // revalidation overwrites the cached bytes. Pre-fix: store ignored
  // entryRevalidated, snapshot kept showing v1's size forever. Post-fix:
  // store calls refreshEntry on the event, snapshot reflects v2.
  it("Reactive SWR (C14): backend store snapshot updates after entryRevalidated", async () => {
    // Generous cap: the op polls (no fixed sleeps) so it normally returns in
    // ~2-3s; the larger budget only matters on a cold first run.
    const r = await tapAndWaitForResult("swr-store-revalidation", 20000);
    assert.strictEqual(
      r.ok,
      true,
      `expected ok, got: ${JSON.stringify(r.data)} err=${r.error}`,
    );
    assert.ok(
      typeof r.data?.afterNotify === "number" &&
        typeof r.data?.beforeNotify === "number" &&
        r.data.afterNotify > r.data.beforeNotify,
      `store must re-notify after revalidation, got before=${r.data?.beforeNotify} after=${r.data?.afterNotify}`,
    );
    assert.notStrictEqual(
      r.data?.v1Size,
      r.data?.v2Size,
      `store entry size must change after revalidation, got v1=${r.data?.v1Size} v2=${r.data?.v2Size}`,
    );
  });

  // Pairs with the case above: proves the user-visible (src, version) pair
  // that useCachedMedia returns actually flips after SWR revalidation, so
  // <Image source={{uri: src}} /> will invalidate RCTImageLoader's cache and
  // re-decode the new bytes. Hook unit tests live in use-cached-media.test.tsx
  // (10 cases); this Detox case asserts the C++ → bridge → store → derived
  // stamp integration path.
  it("useCachedMedia (C14): src + version flip after SWR background revalidation", async () => {
    const r = await tapAndWaitForResult("usecachedmedia-revalidation", 20000);
    assert.strictEqual(
      r.ok,
      true,
      `expected ok, got: ${JSON.stringify(r.data)} err=${r.error}`,
    );
    const v1 = r.data?.v1;
    const v2 = r.data?.v2;
    assert.ok(
      v1?.src && v2?.src && typeof v1.src === "string" && typeof v2.src === "string",
      `both phases must produce a stamped src, got v1=${v1?.src} v2=${v2?.src}`,
    );
    assert.notStrictEqual(
      v1.src,
      v2.src,
      `src must change after revalidation: v1=${v1?.src} v2=${v2?.src}`,
    );
    assert.notStrictEqual(
      v1.version,
      v2.version,
      `version must change after revalidation: v1=${v1?.version} v2=${v2?.version}`,
    );
    assert.ok(
      v2.src.includes("#v="),
      `post-revalidation src must carry #v= fragment, got ${v2.src}`,
    );
  });

  // Closes the C3 audit gap (PRE_RELEASE_AUDIT). Two `NativeMediaCache.create`
  // calls must produce fully isolated cache instances: distinct
  // `cacheInstanceId`, isolated storage, isolated event streams, and
  // independent `destroy()`.
  it("Multi-instance: 2 NativeBackends - distinct ids, isolated storage, isolated event streams", async () => {
    const r = await tapAndWaitForResult("multi-instance-isolation", 30000);
    assert.strictEqual(
      r.ok,
      true,
      `expected ok, got: ${JSON.stringify(r.data)} err=${r.error}`,
    );
    assert.notStrictEqual(
      r.data?.instanceIdA,
      r.data?.instanceIdB,
      `cacheInstanceIds must differ, got A=${r.data?.instanceIdA} B=${r.data?.instanceIdB}`,
    );
    assert.strictEqual(
      r.data?.eventsAfromB,
      false,
      "instance A must NOT receive any events fired by instance B",
    );
    assert.strictEqual(
      r.data?.eventsBfromOwn,
      true,
      "instance B must receive its own downloadCompleted event",
    );
    assert.strictEqual(
      r.data?.bUsableAfterAdestroy,
      true,
      "instance B must remain usable after instance A is destroyed",
    );
  });

  // ── Plugin e2e: drives the four demo C++ `CachePlugin` factories from
  // `tester-plugins/demo_plugins.cpp`, compiled into the test app via
  // DemoPlugins.podspec (iOS) + app/src/main/cpp/CMakeLists.txt (Android).
  // Parallels test-app-ios/Tests/DemoPluginsE2ETests and
  // test-app-android/app/src/androidTest PluginE2ETest.kt so the exact
  // same four scenarios run bit-identically on every platform.

  it("plugin: library loaded + 4 factories registered", async () => {
    const r = await tapAndWaitForResult("plugin-loaded");
    assert.strictEqual(r.ok, true, `expected DemoPluginCounters.pluginsLoaded() === true, got: ${JSON.stringify(r)}`);
  });

  it("plugin: size-guard caches a body within maxBytes, rejects one over it", async () => {
    const r = await tapAndWaitForResult("plugin-size-guard");
    assert.strictEqual(r.ok, true, `size-guard failed: ${JSON.stringify(r)}`);
    const { accepted, rejected } = r.data ?? {};
    assert.strictEqual(accepted?.r1Cache, false, "first get should be a miss");
    assert.strictEqual(accepted?.r2Cache, true, "second get should be a hit");
    assert.strictEqual(accepted?.bytesMatch, true, "the hit should return the bytes the miss fetched");
    assert.strictEqual(accepted?.writes, 1, `expected exactly 1 cacheWillWrite firing, got ${accepted?.writes}`);
    assert.strictEqual(accepted?.reads, 1, `expected exactly 1 cacheWillRead firing on hit, got ${accepted?.reads}`);
    assert.strictEqual(rejected?.failures, 2, "both gets over maxBytes should fail");
    assert.strictEqual(rejected?.cached, false, "a rejected download must not be cached");
    assert.strictEqual(rejected?.writes, 2, "each rejected get downloads again, so cacheWillWrite fires twice");
  });

  it("plugin: key-prefix rewrites cache key via cacheKeyWillResolve", async () => {
    const r = await tapAndWaitForResult("plugin-key-prefix");
    assert.strictEqual(r.ok, true, `key-prefix plugin failed: ${JSON.stringify(r)}`);
    assert.ok(
      typeof r.data?.cacheKey === 'string' && r.data.cacheKey.startsWith('demo/'),
      `expected rewritten key to start with 'demo/', got: ${r.data?.cacheKey}`,
    );
    assert.strictEqual(r.data?.hasByResolvedKey, true, "cache should report has() for rewritten key");
  });

  it("plugin: evict-veto protects 'pinned/' keys via cacheWillEvict", async () => {
    const r = await tapAndWaitForResult("plugin-evict-veto");
    assert.strictEqual(r.ok, true, `evict-veto plugin failed: ${JSON.stringify(r)}`);
    assert.strictEqual(r.data?.hasPinnedA, true, "pinned/a must survive eviction");
    assert.strictEqual(r.data?.hasPinnedB, true, "pinned/b must survive eviction");
    assert.ok(
      !(r.data?.hasFreeC && r.data?.hasFreeD),
      "at least one 'free/' key must have been evicted after the 4th get()",
    );
    assert.ok(
      (r.data?.evictCalls ?? 0) >= 1,
      `expected cacheWillEvict counter >= 1, got ${r.data?.evictCalls}`,
    );
  });

  // ── Custom strategy e2e: drives the demo C++ `ICacheStrategy` factory from
  // `tester-plugins/demo_strategies.cpp`, compiled into the same
  // tester-plugins target as the plugins and policies.

  it("strategy: demo library loaded", async () => {
    const r = await tapAndWaitForResult("strategy-custom-loaded");
    assert.strictEqual(r.ok, true, `expected DemoPluginCounters.strategiesLoaded() === true, got: ${JSON.stringify(r)}`);
  });

  it("strategy: a custom type resolves per request and from the stored entry", async () => {
    const r = await tapAndWaitForResult("strategy-custom-by-type");
    assert.strictEqual(r.ok, true, `custom strategy by type failed: ${JSON.stringify(r)}`);
    assert.strictEqual(r.data?.r1Cache, false, "first get should fetch");
    assert.strictEqual(r.data?.r2Cache, true, "second get should hit through the stored type");
    assert.strictEqual(r.data?.created, 1, `expected 1 instance (the configured one), got ${r.data?.created}`);
    assert.strictEqual(r.data?.handled, 2, `expected both gets handled by the strategy, got ${r.data?.handled}`);
  });

  it("strategy: a configured instance's options reach a bare-type request", async () => {
    const r = await tapAndWaitForResult("strategy-custom-configured");
    assert.strictEqual(r.ok, true, `configured custom strategy failed: ${JSON.stringify(r)}`);
    assert.strictEqual(r.data?.refused, true, "allowNetwork:false should refuse an uncached URL");
    assert.strictEqual(r.data?.handled, 1, "the refusal must come from the strategy, not a lookup failure");
  });

  it("strategy: per-request options build a one-off instance", async () => {
    const r = await tapAndWaitForResult("strategy-custom-request-options");
    assert.strictEqual(r.ok, true, `per-request strategy options failed: ${JSON.stringify(r)}`);
    assert.strictEqual(r.data?.refused, true, "the per-request allowNetwork:false should refuse");
    assert.strictEqual(r.data?.r2Cache, false, "the registered instance should still fetch afterwards");
    assert.strictEqual(r.data?.created, 2, `expected configured + one-off instance, got ${r.data?.created}`);
  });

  // ── Custom eviction policy e2e: drives the three demo C++ `IEvictionPolicy`
  // factories from `tester-plugins/demo_eviction_policies.cpp`, compiled
  // alongside the plugin factories into the same tester-plugins target.
  // Parallels test-app-ios/Tests/DemoPluginsE2ETests/DemoEvictionPoliciesE2ETests
  // and test-app-android/app/src/androidTest EvictionPolicyE2ETest.kt.

  it("policy: library loaded + 3 factories registered", async () => {
    const r = await tapAndWaitForResult("policy-loaded");
    assert.strictEqual(
      r.ok,
      true,
      `expected DemoPluginCounters.policiesLoaded() === true, got: ${JSON.stringify(r)}`,
    );
  });

  it("policy: priority-prefix protects 'pinned/' keys on forced eviction", async () => {
    const r = await tapAndWaitForResult("policy-priority-prefix");
    assert.strictEqual(
      r.ok,
      true,
      `priority-prefix policy failed: ${JSON.stringify(r)}`,
    );
    assert.strictEqual(r.data?.hasPinnedA, true, "pinned/a must survive eviction");
    assert.strictEqual(r.data?.hasPinnedB, true, "pinned/b must survive eviction");
    assert.ok(
      !(r.data?.hasFreeC && r.data?.hasFreeD),
      "at least one 'free/' key must have been evicted after the 4th get()",
    );
    assert.ok(
      (r.data?.created ?? 0) >= 1,
      `expected priority-prefix factory createdCount >= 1, got ${r.data?.created}`,
    );
    assert.ok(
      (r.data?.candidates ?? 0) >= 1,
      `expected priority-prefix to have returned a non-empty candidate list at least once, got ${r.data?.candidates}`,
    );
  });

  // ── Custom C++ storage/index backend e2e: drives the EXAMPLE SQLite
  // adapters from tester-plugins/sqlite_adapters_example.cpp, compiled into
  // the app via DemoPlugins.podspec (iOS) + app/src/main/cpp/CMakeLists.txt
  // (Android) + a fetched amalgamation. Proves the RN app can run on a
  // host-authored native backend selected by `indexAdapterType` /
  // `storageAdapterType`. Parallels test-app-ios SqliteAdapterE2ETests and
  // test-app-android SqliteAdapterE2ETest.kt.

  it("sqlite: example linked + 'sqlite' factories registered", async () => {
    const r = await tapAndWaitForResult("sqlite-loaded");
    assert.strictEqual(
      r.ok,
      true,
      `expected DemoPluginCounters.sqliteLoaded() === true (run scripts/fetch_sqlite.sh + rebuild), got: ${JSON.stringify(r)}`,
    );
  });

  it("sqlite: index round-trips + persists across reopen via the C++ adapter", async () => {
    const r = await tapAndWaitForResult("sqlite-index");
    assert.strictEqual(r.ok, true, `sqlite index backend failed: ${JSON.stringify(r)}`);
    assert.strictEqual(r.data?.r1Cache, false, "first get should be a miss");
    assert.strictEqual(
      r.data?.persisted,
      true,
      "entry must rehydrate from index.sqlite after a cold reopen",
    );
    assert.ok(
      (r.data?.indexCreated ?? 0) >= 1,
      `expected the example SQLite index factory to be invoked, got ${r.data?.indexCreated}`,
    );
  });

  it("sqlite: bytes round-trip through the C++ storage adapter", async () => {
    const r = await tapAndWaitForResult("sqlite-storage");
    assert.strictEqual(r.ok, true, `sqlite storage backend failed: ${JSON.stringify(r)}`);
    assert.strictEqual(r.data?.r1Cache, false, "first get should be a miss");
    assert.strictEqual(r.data?.r2Cache, true, "second get should be a hit served from SQLite");
    assert.ok(
      (r.data?.storageCreated ?? 0) >= 1,
      `expected the example SQLite storage factory to be invoked, got ${r.data?.storageCreated}`,
    );
    assert.strictEqual(r.data?.sameBytes, true, "data() must read the hit's body through the cache");
    assert.match(
      String(r.data?.hitSrc),
      /^(blob|content):/,
      "a body with no file still gets a loadable src",
    );
  });

  it("sqlite: both surfaces (index + storage) via C++ adapters", async () => {
    const r = await tapAndWaitForResult("sqlite-both");
    assert.strictEqual(r.ok, true, `sqlite dual-surface backend failed: ${JSON.stringify(r)}`);
    assert.ok((r.data?.indexCreated ?? 0) >= 1, "index factory must run");
    assert.ok((r.data?.storageCreated ?? 0) >= 1, "storage factory must run");
  });

  // The EXAMPLE encrypting storage adapter from
  // tester-plugins/xor_fs_adapter_example.cpp. Parallels test-app-ios
  // XorFsAdapterE2ETests and test-app-android XorFsAdapterE2ETest.kt, which
  // also check the files on disk hold no plaintext.
  it("xor-fs: sealed bytes read back plain through the C++ storage adapter", async () => {
    const r = await tapAndWaitForResult("xor-fs-storage");
    assert.strictEqual(r.ok, true, `xor-fs storage backend failed: ${JSON.stringify(r)}`);
    assert.strictEqual(r.data?.loaded, true, "xor_fs_adapter_example.cpp must be compiled in");
    assert.strictEqual(r.data?.r1Cache, false, "first get should be a miss");
    assert.strictEqual(r.data?.r2Cache, true, "second get should be a hit");
    assert.ok(
      (r.data?.created ?? 0) >= 1,
      `expected the example "xor-fs" factory to be invoked, got ${r.data?.created}`,
    );
    assert.strictEqual(r.data?.sameBytes, true, "data() must decrypt the hit's body");
    assert.match(
      String(r.data?.hitSrc),
      /^(blob|content):/,
      "a sealed body still gets a loadable src",
    );
  });

  // ── Index persistence & coherence ────────────────────────────────
  // New config groups (indexPersistence / indexCoherence) + flushIndex()
  // through the RN module into the C++ core. Two instances on one basePath
  // share the per-entry filesystem index as a common backend.

  it("index: through-mode + flushIndex makes records durable pre-shutdown", async () => {
    const r = await tapAndWaitForResult("index-flush-through");
    assert.strictEqual(r.ok, true, `index flush/through failed: ${JSON.stringify(r)}`);
    assert.strictEqual(r.data?.miss, true, "first get should be a network miss");
    assert.strictEqual(
      r.data?.visible,
      true,
      "a second instance loading the same basePath must see the entry without the writer being destroyed",
    );
  });

  it("index: readThrough observes cross-realm create and delete", async () => {
    const r = await tapAndWaitForResult("index-coherence-readthrough");
    assert.strictEqual(r.ok, true, `index read-through failed: ${JSON.stringify(r)}`);
    assert.strictEqual(r.data?.before, false, "reader must not see the key before the write");
    assert.strictEqual(
      r.data?.afterCreate,
      true,
      "read-through must surface the cross-realm create after the writer flushes",
    );
    assert.strictEqual(
      r.data?.afterDelete,
      false,
      "read-through must surface the cross-realm delete after the writer flushes",
    );
  });

  // ── GetOptions.pinned + GetOptions.priority ─────────────────────────
  // Cross-SDK parity check landed in Bucket B5 (priority added to all
  // native bindings; pinned added to Flutter). These two cases are the
  // RN-side anchor - Swift / Kotlin / Flutter / Capacitor have parallel
  // tests in their respective harnesses.

  it("GetOptions.pinned: fetch-time pinned entry survives forced eviction", async () => {
    const r = await tapAndWaitForResult("getoptions-pinned-survives-eviction");
    assert.strictEqual(
      r.ok,
      true,
      `GetOptions.pinned eviction-resistance failed: ${JSON.stringify(r)}`,
    );
    assert.strictEqual(
      r.data?.hasPinnedA,
      true,
      "pinned/a (fetched with pinned: true) must still be cached after eviction",
    );
    assert.strictEqual(
      r.data?.pinnedFlag,
      true,
      "getEntry('pinned/a').pinned must round-trip true",
    );
    assert.ok(
      r.data?.someFreeEvicted,
      `at least one free/* must have been evicted to prove eviction ran, got hasFreeB=${r.data?.hasFreeB} hasFreeC=${r.data?.hasFreeC} hasFreeD=${r.data?.hasFreeD}`,
    );
  });

  it("GetOptions.priority: high → normal → low completion order under maxConcurrentDownloads=1", async () => {
    const r = await tapAndWaitForResult("getoptions-priority-ordering");
    assert.strictEqual(
      r.ok,
      true,
      `priority ordering failed: ${JSON.stringify(r)}`,
    );
    assert.deepStrictEqual(
      r.data?.order,
      ["high", "normal", "low"],
      `expected completion order ['high','normal','low'], got ${JSON.stringify(r.data?.order)}`,
    );
  });

  it("policy: evict-none preserves every entry past cache budget", async () => {
    const r = await tapAndWaitForResult("policy-evict-none");
    assert.strictEqual(
      r.ok,
      true,
      `evict-none policy failed: ${JSON.stringify(r)}`,
    );
    assert.strictEqual(r.data?.hasA, true, "key 'a' should survive");
    assert.strictEqual(r.data?.hasB, true, "key 'b' should survive");
    assert.strictEqual(r.data?.hasC, true, "key 'c' should survive");
    assert.strictEqual(r.data?.hasD, true, "key 'd' should survive");
    assert.ok(
      (r.data?.created ?? 0) >= 1,
      `expected evict-none factory createdCount >= 1, got ${r.data?.created}`,
    );
    assert.strictEqual(
      r.data?.candidates,
      0,
      "evict-none must never return a non-empty candidate list",
    );
  });

  // ── CachedMedia body methods (Stage 6 / JSI fast path) ──────────────
  //
  // These are the only e2e cases that exercise the new body-reader API
  // (`cached.data() / .text() / .json()`) through the real RN bridge.
  // On new arch + Hermes the `globalThis.__mc_readBytes` JSI host fn
  // services the read; on old arch / non-Hermes runtimes the JS layer
  // transparently falls back to `fetch(src)` against the file:// URL.
  // Both paths must produce identical results - that's exactly what
  // these tests assert. The `body-jsi-installed` op additionally
  // surfaces *which* path the device took in the test log.

  it("body.data(): returns 20 KB ArrayBuffer of binary fixture bytes", async () => {
    const r = await tapAndWaitForResult("body-data");
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    assert.strictEqual(r.data?.isArrayBuffer, true, "data() must return an ArrayBuffer");
    assert.strictEqual(r.data?.byteLength, 20 * 1024, `byteLength mismatch: ${r.data?.byteLength}`);
    assert.strictEqual(r.data?.firstByte, 0xaa, `first byte should be 0xAA, got ${r.data?.firstByte}`);
    assert.strictEqual(r.data?.lastByte, 0xaa, `last byte should be 0xAA, got ${r.data?.lastByte}`);
  });

  it("body.text(): decodes UTF-8 including multibyte chars", async () => {
    const r = await tapAndWaitForResult("body-text");
    assert.strictEqual(r.ok, true, `expected ok (bytes must round-trip): ${JSON.stringify(r)}`);
    assert.ok(
      typeof r.data?.sample === "string" && r.data.sample.includes("世界"),
      `sample should contain multibyte chars, got ${JSON.stringify(r.data?.sample)}`,
    );
  });

  it("body.json<T>(): parses JSON payload into typed object", async () => {
    const r = await tapAndWaitForResult("body-json");
    assert.strictEqual(r.ok, true, `expected parsed JSON to match fixture: ${JSON.stringify(r)}`);
    assert.strictEqual(r.data?.ok, true);
    assert.strictEqual(r.data?.n, 42);
    assert.strictEqual(r.data?.msg, "hello, 世界");
    assert.deepStrictEqual(r.data?.items, ["a", "b", "c"]);
  });

  it("body methods: bytes are byte-identical across cache miss + cache hit", async () => {
    const r = await tapAndWaitForResult("body-cache-hit-bytes-match");
    assert.strictEqual(r.ok, true, `expected ok: ${JSON.stringify(r)}`);
    assert.strictEqual(r.data?.missFromCache, false, "first get must be a miss");
    assert.strictEqual(r.data?.hitFromCache, true, "second get must be a hit");
    assert.strictEqual(r.data?.len1, r.data?.len2, "miss and hit byte lengths must match");
  });

  it("body methods: JSI host fn is installed on globalThis", async () => {
    // Test app runs Hermes + new arch on both Android and iOS - install
    // MUST succeed. If this fails, the JSI fast path is broken on the
    // device (native install threw, runtime ptr null, wrong thread, …).
    const r = await tapAndWaitForResult("body-jsi-installed");
    assert.strictEqual(
      r.ok,
      true,
      `JSI install failed: ${JSON.stringify(r)} - expected globalThis.__mc_readBytes to be a function`,
    );
    assert.strictEqual(r.data?.jsiInstalled, true, "JSI host fn must be installed");
  });

  it("body methods: native bridge fallback path also returns correct bytes", async () => {
    // Mirror of `body-jsi-proves-path`: yanks `globalThis.__mc_readBytes`
    // out from under the JS dispatcher so `readCachedBytes()` is forced
    // down tier 2 (the native bridge `nm.readBytes()` returning base64),
    // and trips a fetch wire so any fall-through to tier 3 fails loudly.
    //
    // This is what RN consumers on JSC, future arch transitions, or any
    // runtime where the JSI install fails will rely on - so we need
    // positive proof it works, not just "JSI was nice when we tried it".
    //
    // RN's `fetch('file://…')` doesn't actually resolve on Android (it
    // returns "Network request failed"), which is exactly *why* we
    // added the bridge fallback in the first place. The fetch trip-wire
    // ensures we'd notice if a future regression accidentally re-enabled
    // that broken path on a device test.
    const r = await tapAndWaitForResult("body-bridge-fallback-proves-path");
    assert.strictEqual(r.ok, true, `bridge fallback proof failed: ${JSON.stringify(r)}`);
    assert.strictEqual(
      r.data?.fetchCalls,
      0,
      `fetch fallback was hit ${r.data?.fetchCalls} time(s) - bridge dispatch is broken`,
    );
    assert.strictEqual(
      r.data?.jsiSeenMidTest,
      false,
      "JSI host fn must remain absent for the duration of the bridge-fallback test",
    );
    assert.strictEqual(r.data?.dataLen, 20 * 1024, "data() byte length mismatch via bridge");
    assert.strictEqual(r.data?.textOk, true, "text() round-trip mismatch via bridge");
    assert.strictEqual(r.data?.jsonOk, true, "json() round-trip mismatch via bridge");
  });

  it("body methods: actually dispatch through JSI (not fetch fallback)", async () => {
    // The smoking-gun test: spies on `globalThis.__mc_readBytes` and
    // replaces `globalThis.fetch` with a throwing stub, then runs all
    // three body methods. If any method silently fell back to fetch
    // (e.g. install regressed, or `readCachedBytes()` dispatch logic
    // broke), every read would throw and this op would fail.
    //
    // Asserts the spy counter is exactly 3 and the fetch trip-wire
    // never fired - this is the only test in the suite that proves
    // the JSI path is the path being exercised end-to-end.
    const r = await tapAndWaitForResult("body-jsi-proves-path");
    assert.strictEqual(r.ok, true, `JSI dispatch proof failed: ${JSON.stringify(r)}`);
    assert.strictEqual(
      r.data?.jsiCalls,
      3,
      `expected 3 JSI host fn calls (one per data/text/json), got ${r.data?.jsiCalls}`,
    );
    assert.strictEqual(
      r.data?.fetchCalls,
      0,
      `fetch fallback was hit ${r.data?.fetchCalls} time(s) - JSI dispatch is broken`,
    );
    assert.strictEqual(r.data?.dataLen, 20 * 1024, "data() byte length mismatch via JSI");
    assert.strictEqual(r.data?.textOk, true, "text() round-trip mismatch via JSI");
    assert.strictEqual(r.data?.jsonOk, true, "json() round-trip mismatch via JSI");
  });

  // ── put() - url / cacheKey argument handling ─────────────────────────────
  // The Android put coverage was the file-install group below plus the JSI
  // fast path, which between them never exercise the url/cacheKey arguments
  // (rn-web-e2e-findings §10.2). These three did run on web, where the JS
  // core answers; here the same contract goes through the bridge to C++.

  it("put(url): stores an entry against the url", async () => {
    const r = await tapAndWaitForResult("put-with-url");
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    assert.strictEqual(r.data?.totalSize, 8, "the 8 bytes should survive the base64 bridge");
    assert.strictEqual(r.data?.complete, true, "a put entry is complete by definition");
  });

  it("put(null) with no cacheKey rejects", async () => {
    // Nothing would identify the entry, so this has to fail rather than
    // invent a key.
    const r = await tapAndWaitForResult("put-missing-cache-key-rejects");
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    assert.strictEqual(r.data?.threw, true, "put must reject without a url or a cacheKey");
  });

  it("put(null, { cacheKey }) + get(cache-only): serves the stored bytes", async () => {
    const r = await tapAndWaitForResult("put-then-get-cache-only");
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    assert.strictEqual(r.data?.fromCache, true, "cache-only must not reach the network");
    assert.strictEqual(r.data?.sizeBytes, 5, "stored byte count mismatch");
  });

  // ── put({ path }) - file-install (zero-copy on same FS) ─────────────────
  // Each op writes a real on-disk source via expo-file-system, then asks the
  // bridge to install it. We assert the source's post-state (preserved on
  // copy, unlinked on move) and the resulting cache entry's size + filename
  // - the same matrix exercised by the C++/Swift/Kotlin unit suites, but
  // through the full JS → bridge → C++ pipeline on a real device.

  it("put({ path }, copy): leaves source in place, registers entry", async () => {
    const r = await tapAndWaitForResult("put-from-file-copy");
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    assert.strictEqual(r.data?.srcExists, true, "copy must NOT unlink the source file");
    assert.strictEqual(r.data?.totalSize, 15);
  });

  it("put({ path, move: true }): unlinks source after install", async () => {
    const r = await tapAndWaitForResult("put-from-file-move");
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    assert.strictEqual(r.data?.srcExists, false, "move must unlink the source file");
    assert.strictEqual(r.data?.totalSize, 7);
  });

  it("put({ path }) + get(cache-only): serves the installed bytes", async () => {
    const r = await tapAndWaitForResult("put-from-file-then-cache-only-get");
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    assert.strictEqual(r.data?.fromCache, true);
    assert.strictEqual(r.data?.sizeBytes, 11);
  });

  // ── put binary fast path - JSI write host fn ───────────────────────────
  // Verifies on a real device that the synchronous JSI host fn
  // `globalThis.__mc_writeBytes` (installed by the native module's
  // `installJSI()` and registered against `mediacache::rn::InstanceRegistry`
  // from `create()`) is reachable from JS, AND that bytes round-trip
  // byte-exact through it. If the install regresses, the dispatcher's
  // bridge fallback keeps `put` working but `writeBytesInstalled` flips
  // false and this test fires the canary.
  it("put binary: JSI fast path installed, bytes round-trip exactly", async () => {
    const r = await tapAndWaitForResult("put-binary-jsi-fast-path");
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    assert.strictEqual(
      r.data?.writeBytesInstalled,
      true,
      "globalThis.__mc_writeBytes was not installed by installJSI()"
    );
    assert.strictEqual(
      r.data?.bytesMatch,
      true,
      "JSI fast path round-trip mismatch: bytes read back differ from bytes put in"
    );
    assert.strictEqual(r.data?.sizeBytes, 4096);
  });

  // ── Handle (cache.get → awaitable + observable) ─────────────────────────
  //
  // Cross-platform parity for the unified Handle surface introduced
  // 2026-05-05 (PRE_RELEASE_AUDIT §P). Each op is also exercised on
  // iOS Swift (`HandleTests.swift`), Android Kotlin (`HandleE2ETest.kt`),
  // and Capacitor (`web-runtime.spec.ts` + Maestro). The same ops run on
  // RN web through `web-runtime.spec.ts`, against the JS core's handle.
  it("handle: await resolves to CachedMedia, .key matches at create time", async () => {
    const r = await tapAndWaitForResult("handle-await");
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    assert.strictEqual(typeof (r.data as any)?.keyAtCreate, "string");
    assert.strictEqual((r.data as any)?.resolvedCacheKey, (r.data as any)?.keyAtCreate);
    assert.strictEqual((r.data as any)?.hasSrc, true);
    assert.strictEqual((r.data as any)?.status, "cached");
  });

  it("handle.on(downloadProgress): per-key, payload carries bytes", async () => {
    const r = await tapAndWaitForResult("handle-on-progress");
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    // Zero events are tolerated on impossibly-fast platforms; what we
    // care about is "every event we DID get matches this key", which
    // the op already encodes into `ok`. We additionally pin the
    // `bytesReceived` wire field - a regression here would mean
    // `MediaCacheModule` lost the field on iOS or Android.
    assert.strictEqual((r.data as any)?.allCacheKeysMatch, true);
  });

  it("handle.once(downloadCompleted): resolves on terminal event", async () => {
    const r = await tapAndWaitForResult("handle-once-completed");
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    assert.strictEqual((r.data as any)?.completedType, "downloadCompleted");
    assert.strictEqual(
      (r.data as any)?.completedKey,
      (r.data as any)?.entryKey,
      "once() must resolve with an event whose key matches the awaited entry",
    );
  });

  it("handle.cancel(): non-blocking, flips status", async () => {
    const r = await tapAndWaitForResult("handle-cancel-flips-state");
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    assert.strictEqual((r.data as any)?.initialStatus, "loading");
    // After cancel(): either `cancelled` (race won) or `cached` (download
    // beat the cancel call on a fast loopback). Both are valid - what
    // we're asserting is that cancel() is non-blocking and updates
    // synchronous state.
    assert.ok(
      ["cancelled", "cached"].includes((r.data as any)?.afterStatus),
      `unexpected afterStatus: ${(r.data as any)?.afterStatus}`,
    );
  });

  it("handle.setPriority: accepts every priority literal without throwing", async () => {
    const r = await tapAndWaitForResult("handle-set-priority");
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
  });

  // ── Blocking-call lanes (refcounted-cancellation-design §4.3) ──
  // A native `get()` occupies a thread until its download ends, so both RN
  // modules run them on bounded lanes rather than on an unbounded pool. These
  // three pin what the ceiling must not break. They can only be checked from
  // here: the ceiling is a property of the native module, and no JS-level unit
  // test can see whether a queued call was admitted or a thread was spent.
  it("lane: more concurrent gets than the ceiling all still resolve", async () => {
    const r = await tapAndWaitForResult("lane-over-ceiling-concurrency", 60000);
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    const data = r.data as any;
    // The point: 48 callers against a ceiling of at most 32 means work waits
    // its turn, and waiting must not mean lost. A promise that never settles
    // shows up as the tap timeout above; a promise that settles empty shows up
    // here.
    assert.strictEqual(data?.resolved, data?.N, "every caller must settle");
    assert.strictEqual(
      data?.distinctCacheKeys,
      data?.N,
      "each distinct URL should land as its own entry",
    );
    assert.ok(
      data?.smallestSizeBytes > 0,
      `every caller should receive bytes, smallest was ${data?.smallestSizeBytes}`,
    );
  });

  it("lane: cancelling callers does not take the download from the last one", async () => {
    const r = await tapAndWaitForResult("lane-cancel-leaves-survivor", 30000);
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    const data = r.data as any;
    // Before subscriber-aware cancel, the first of the six cancels aborted the
    // shared download and the survivor failed or refetched. Exactly one HTTP
    // request plus a survivor holding bytes is the whole contract.
    assert.strictEqual(data?.survivorError, null, "the survivor must not fail");
    assert.ok(
      data?.survivorSize > 0,
      `the survivor should receive bytes, got ${data?.survivorSize}`,
    );
    assert.strictEqual(
      data?.httpRequests,
      1,
      `the transfer should survive the cancels as one fetch, saw ${data?.httpRequests}`,
    );
    // Keeps the case honest: had the 1500 ms transfer finished inside the 250 ms
    // before the cancels, everything above would hold trivially.
    assert.ok(
      data?.elapsedMs > 1200,
      `the cancels must land mid-download, took ${data?.elapsedMs}ms`,
    );
  });

  it("cancelDownload(key) stops a download for every caller sharing it", async () => {
    const r = await tapAndWaitForResult("cache-cancel-download-stops-sharers", 30000);
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    const data = r.data as any;
    // The engine's abort reaches each handle as a failed get unless the cache
    // settles its handles itself, so `failed` here means that step went missing.
    assert.deepStrictEqual(data?.statuses, ["cancelled", "cancelled", "cancelled"]);
    assert.strictEqual(data?.cached, false, "a cancelled download must leave no entry");
  });

  it("cancelAllDownloads() stops every download in flight", async () => {
    const r = await tapAndWaitForResult("cache-cancel-all-downloads", 30000);
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
  });

  it("lane: a cheap call answers while the lane is full of parked gets", async () => {
    const r = await tapAndWaitForResult("lane-split-keeps-cheap-calls-live", 30000);
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    // `stats()` is deliberately not on the fetch lane. If someone routes it
    // there, it queues behind ten three-second downloads and this inverts.
    assert.strictEqual(
      (r.data as any)?.statsAnsweredFirst,
      true,
      `stats() queued behind the parked fetches: ${JSON.stringify((r.data as any)?.completionOrder)}`,
    );
  });

  it("handle.on throttle: every:200 ms is respected between deliveries", async () => {
    const r = await tapAndWaitForResult("handle-throttle-every");
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    assert.strictEqual((r.data as any)?.allGapsRespectThrottle, true);
  });

  it("handle.onChange: fires for loading → cached transitions", async () => {
    const r = await tapAndWaitForResult("handle-onchange-fires");
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    assert.strictEqual((r.data as any)?.sawLoading, true);
    assert.strictEqual((r.data as any)?.sawCached, true);
  });

  it("handle.on cadence: fine everyMs retunes the native producer for a raw sibling", async () => {
    const r = await tapAndWaitForResult("handle-cadence-retune");
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    const d = r.data as any;
    // A raw sibling sees strictly MORE producer ticks when a fine subscriber
    // is present (retune), and fewer again once it leaves (relax) - proving
    // the everyMs request drove the source, not just this listener's view.
    assert.ok(
      d.retuned > d.baseline,
      `retuned(${d.retuned}) must exceed coarse baseline(${d.baseline})`,
    );
    assert.ok(
      d.relaxed < d.retuned,
      `relaxed(${d.relaxed}) must drop back below retuned(${d.retuned})`,
    );
  });
});

/**
 * Video playback e2e (video-e2e-test-plan Group V1/V2). These ops mount a REAL
 * <StreamingVideo>/<CachedVideo> and prove liveness ("it actually decodes") via
 * currentTime advancing - no screenshots. They need ~2× the timeout of cache
 * ops (real ExoPlayer/AVPlayer decode + throttled fetch + prime steps), so each
 * uses a generous per-op deadline.
 */
describe("MediaCache Video Playback", () => {
  const VIDEO_TIMEOUT = 120000;

  // Formats AVFoundation cannot handle are skipped on iOS outright (not run and
  // watched to fail): WebM/VP9 has no iOS decoder, and AVPlayer has no DASH
  // demuxer (DASH is Android + web only). They still run on Android.
  const isIOS = device.getPlatform() === "ios";

  // Video ops keep the app perpetually "non-idle" - a throttled/looping media
  // download is an in-flight NSURLSession request and the in-app progress/poll
  // loops enqueue short JS timers. On iOS, DetoxSync idles on BOTH of those, so
  // every `element(...).getAttributes()` in `tapAndWaitForResult` blocks until
  // the idle timeout (the repeated "The app is busy with the following tasks"
  // logs - 10 s each). Android's IdlingResource model doesn't gate on those, so
  // there's no wait there. These ops decide completion IN-APP (they write the
  // result JSON themselves) and the poll loop provides its own liveness, so we
  // don't need Detox's synchronization here at all - turn it off for the whole
  // block. This is the standard Detox pattern for media-playback tests and is
  // what removes the multi-minute iOS waits (it does NOT affect what the ops
  // assert). Re-enabled afterwards so later suites keep full sync.
  beforeAll(async () => {
    await device.disableSynchronization();
  });
  afterAll(async () => {
    await device.enableSynchronization();
  });

  it("V1.1 cold progressive stream decodes; ranges grow from 0", async () => {
    const r = await tapAndWaitForResult("video-stream-cold", VIDEO_TIMEOUT);
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    assert.ok((r.data as any)?.maxTime >= 2, `playhead should advance: ${JSON.stringify(r.data)}`);
    assert.ok((r.data as any)?.rangeCount > 0, "buffered ranges should exist");
    assert.strictEqual((r.data as any)?.firstStart, 0, "first cached range starts at byte 0");
  }, VIDEO_TIMEOUT + 10000);

  it("V1.2 warm replay serves from cache with 0 media requests", async () => {
    const r = await tapAndWaitForResult("video-stream-warm", VIDEO_TIMEOUT);
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    assert.strictEqual((r.data as any)?.mediaRequests, 0, "warm replay must not hit the origin");
  }, VIDEO_TIMEOUT + 10000);

  // V7.7 - dual-core parity: the C++ core (this native run) must satisfy the
  // exact same cacheProgress push invariants that the RN-web run asserts against
  // the JS core (see test-app-rn/e2e/web-runtime.spec.ts). Guards the original
  // RN-Android regression (key mismatch → onCacheProgress never fired).
  it("V7.7 cacheProgress push parity (native C++ core)", async () => {
    const r = await tapAndWaitForResult("video-cache-progress-parity", VIDEO_TIMEOUT);
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    const d = r.data as any;
    assert.ok(d?.pushCount > 0, `expected pushed cacheProgress events, got: ${JSON.stringify(d)}`);
    assert.strictEqual(d?.monotonic, true, "cachedBytes must be monotonic across pushes");
    assert.strictEqual(d?.percentInRange, true, "percent must stay within [0,100]");
    assert.strictEqual(d?.firstStart, 0, "first cached range starts at byte 0");
  }, VIDEO_TIMEOUT + 10000);

  it("V1.3 offline replay of cached span (blackholed network)", async () => {
    const r = await tapAndWaitForResult("video-stream-offline", VIDEO_TIMEOUT);
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    assert.ok((r.data as any)?.maxTime >= 2, "cached span should play offline");
  }, VIDEO_TIMEOUT + 10000);

  it("V1.4 non-faststart (moov-last) MP4 decodes", async () => {
    const r = await tapAndWaitForResult("video-stream-slowstart", VIDEO_TIMEOUT);
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    assert.ok((r.data as any)?.maxTime >= 2);
  }, VIDEO_TIMEOUT + 10000);

  (isIOS ? it.skip : it)("V1.6 WebM (VP9): decodes on Android/web (skipped on iOS - no AVFoundation VP9)", async () => {
    const r = await tapAndWaitForResult("video-stream-webm", VIDEO_TIMEOUT);
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    assert.strictEqual((r.data as any)?.decoded, true, "Android/web must decode WebM");
  }, VIDEO_TIMEOUT + 10000);

  it("V1.7 mid-file cold seek jumps ranges (no linear walk)", async () => {
    const r = await tapAndWaitForResult("video-stream-cold-seek", VIDEO_TIMEOUT);
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    assert.ok(
      (r.data as any)?.maxTime >= (r.data as any)?.seekTarget,
      `playhead should reach seek target: ${JSON.stringify(r.data)}`,
    );
  }, VIDEO_TIMEOUT + 10000);

  it("V2.1 download-then-play: full entry before play, 0 reqs during play", async () => {
    const r = await tapAndWaitForResult("video-download-then-play", VIDEO_TIMEOUT);
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    assert.strictEqual((r.data as any)?.has, true, "entry present before playback");
    assert.strictEqual((r.data as any)?.reqsDuringPlay, 0, "plays off the local file");
  }, VIDEO_TIMEOUT + 10000);

  it("V1.10 two concurrent videos play with no cross-talk in ranges", async () => {
    const r = await tapAndWaitForResult("video-multi-concurrent", VIDEO_TIMEOUT);
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    const d = r.data as any;
    assert.ok(d?.maxTimeA >= 2 && d?.maxTimeB >= 2, `both must play: ${JSON.stringify(d)}`);
    // Distinct fixtures → distinct totalSize per key; a crossed subscription
    // would report the wrong size on a key.
    assert.strictEqual(d?.totalSizeA, d?.fileBytesA, "key A sees its own file size");
    assert.strictEqual(d?.totalSizeB, d?.fileBytesB, "key B sees its own file size");
    assert.strictEqual(d?.firstStartA, 0, "key A cached range starts at byte 0");
    assert.strictEqual(d?.firstStartB, 0, "key B cached range starts at byte 0");
  }, VIDEO_TIMEOUT + 10000);

  it("V1.11 teardown mid-download: no crash, partial persists, re-runs clean", async () => {
    const r = await tapAndWaitForResult("video-teardown-mid-download", VIDEO_TIMEOUT);
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    const d = r.data as any;
    assert.ok(d?.partialAtTeardown > 0, "a partial span buffered before teardown");
    assert.ok(
      d?.persistedBytes > 0 && d?.persistedBytes < d?.totalBytes,
      `partial ranges must persist (strictly partial): ${JSON.stringify(d)}`,
    );
    assert.strictEqual(d?.reran, true, "op re-runs cleanly after teardown");
  }, VIDEO_TIMEOUT + 10000);

  it("V5.1 prefetchBytes warms a bounded head with no play, requests settle", async () => {
    const r = await tapAndWaitForResult("video-prefetch-bytes", VIDEO_TIMEOUT);
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    const d = r.data as any;
    assert.strictEqual(d?.firstStart, 0, "warmed head starts at byte 0");
    assert.ok(d?.cached >= d?.target, `head warmed to >= target: ${JSON.stringify(d)}`);
    assert.ok(d?.cached < d?.fileBytes, "did not warm the whole file");
    assert.strictEqual(d?.settled, true, "prefetch download settled (no runaway)");
  }, VIDEO_TIMEOUT + 10000);

  it("V5.2 prefetchSeconds warms a duration-proportional head", async () => {
    const r = await tapAndWaitForResult("video-prefetch-seconds", VIDEO_TIMEOUT);
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    const d = r.data as any;
    assert.strictEqual(d?.firstStart, 0, "warmed head starts at byte 0");
    assert.ok(d?.cached >= d?.minExpected, `>= proportional min: ${JSON.stringify(d)}`);
    assert.ok(d?.cached < d?.fileBytes * 0.75, "bounded well under the full file");
  }, VIDEO_TIMEOUT + 10000);

  it("V5.3 cache-level videoPrefetch defaults warm the head when opts omitted", async () => {
    const r = await tapAndWaitForResult("video-prefetch-config-default", VIDEO_TIMEOUT);
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    const d = r.data as any;
    assert.strictEqual(d?.firstStart, 0, "warmed head starts at byte 0");
    assert.ok(d?.cached >= d?.target, `head warmed to cache default: ${JSON.stringify(d)}`);
    assert.ok(d?.cached < d?.fileBytes, "did not warm the whole file");
    assert.strictEqual(d?.settled, true, "prefetch download settled");
  }, VIDEO_TIMEOUT + 10000);

  it("one reader stopping leaves another reader of the file its bytes", async () => {
    const r = await tapAndWaitForResult("video-shared-reader-stop", VIDEO_TIMEOUT);
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    const d = r.data as any;
    assert.strictEqual(d?.headArrived, true, `the head still arrived: ${JSON.stringify(d)}`);
    assert.notStrictEqual(d?.laterArrived, false, "the later range still arrived");
  }, VIDEO_TIMEOUT + 10000);

  it("V5.6 prefetch-then-play consumes the warmed head with 0 re-fetch", async () => {
    const r = await tapAndWaitForResult("video-prefetch-then-play", VIDEO_TIMEOUT);
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    const d = r.data as any;
    assert.ok(d?.maxTime >= 2, `playhead advanced: ${JSON.stringify(d)}`);
    // Every request issued during play begins at/after the warmed head (minus a
    // chunk of alignment slack) → the warmed [0, head] was not re-fetched.
    assert.ok(
      d?.minStart === -1 || d?.minStart >= d?.head - 128 * 1024,
      `no head re-fetch during play: ${JSON.stringify(d)}`,
    );
  }, VIDEO_TIMEOUT + 10000);

  it("V3.1 cold HLS play caches playlist + TS segments as composite members", async () => {
    const r = await tapAndWaitForResult("video-hls-cold-members", VIDEO_TIMEOUT);
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    const d = r.data as any;
    assert.strictEqual(d?.hasPlaylist, true, `playlist member present: ${JSON.stringify(d)}`);
    assert.strictEqual(d?.hasSegment, true, `TS segment members present: ${JSON.stringify(d)}`);
  }, VIDEO_TIMEOUT + 10000);

  it("V3.2 warm HLS replay re-fetches zero TS segments", async () => {
    const r = await tapAndWaitForResult("video-hls-warm-replay", VIDEO_TIMEOUT);
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    const d = r.data as any;
    assert.ok(d?.cachedSegs >= 5, `whole variant cached cold: ${JSON.stringify(d)}`);
    assert.strictEqual(
      d?.tsFetchesDuringWarm,
      0,
      `warm replay must not re-fetch a TS segment: ${JSON.stringify(d)}`,
    );
  }, VIDEO_TIMEOUT * 2 + 10000);

  it("V3.11 custom cacheKey: HLS members land under the key, not the URL", async () => {
    const r = await tapAndWaitForResult("video-hls-custom-cachekey", VIDEO_TIMEOUT);
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    const d = r.data as any;
    assert.strictEqual(d?.hasPlaylist, true, `playlist under key: ${JSON.stringify(d)}`);
    assert.strictEqual(d?.hasSegment, true, `segments under key: ${JSON.stringify(d)}`);
    assert.strictEqual(d?.underUrlCount, 0, `no members under URL: ${JSON.stringify(d)}`);
  }, VIDEO_TIMEOUT + 10000);

  it("V3.12 custom cacheKey: two manifest URLs share one entry (warm 0 TS)", async () => {
    const r = await tapAndWaitForResult("video-hls-custom-cachekey-shared", VIDEO_TIMEOUT);
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    const d = r.data as any;
    assert.ok(d?.cachedSegs >= 5, `whole variant cached cold: ${JSON.stringify(d)}`);
    assert.strictEqual(
      d?.tsFetchesDuringWarm,
      0,
      `warm replay via a different URL must not re-fetch a TS segment: ${JSON.stringify(d)}`,
    );
  }, VIDEO_TIMEOUT * 2 + 10000);

  (isIOS ? it.skip : it)("V4.1/4.2 cold DASH play caches .m4s members, warm replay re-fetches zero", async () => {
    const r = await tapAndWaitForResult("video-dash-cold-warm", VIDEO_TIMEOUT);
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    const d = r.data as any;
    assert.strictEqual(d?.coldHasM4s, true, `.m4s members present cold: ${JSON.stringify(d)}`);
    assert.ok(d?.coldSegs >= 5, `enough media segments cached cold: ${JSON.stringify(d)}`);
    assert.strictEqual(
      d?.m4sFetchesDuringWarm,
      0,
      `warm replay must not re-fetch an .m4s segment: ${JSON.stringify(d)}`,
    );
  }, VIDEO_TIMEOUT * 2 + 10000);

  // NOTE: ExoPlayer's HLS ABR probes ONE high-rendition segment at startup
  // before the maxVideoBitrate cap settles it on the low rendition, so the
  // invariant is "low fully cached, high never sustained (≤1 probe segment)",
  // not "zero high segments" (that only holds for DASH's single manifest).
  it("V3.13 bitrate:'lowest' pins the low HLS rendition (v240 played, v480 not sustained)", async () => {
    const r = await tapAndWaitForResult("video-hls-bitrate-lowest", VIDEO_TIMEOUT);
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    const d = r.data as any;
    assert.ok(d?.lowSegs >= 3, `low-rendition (v240) segments cached: ${JSON.stringify(d)}`);
    assert.ok(d?.highSegs <= 1, `high rendition (v480) must not be sustained: ${JSON.stringify(d)}`);
  }, VIDEO_TIMEOUT + 10000);

  it("V3.14 numeric bitrate cap ('500k') pins the low HLS rendition (v480 not sustained)", async () => {
    const r = await tapAndWaitForResult("video-hls-bitrate-numeric", VIDEO_TIMEOUT);
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    const d = r.data as any;
    assert.ok(d?.lowSegs >= 3, `low-rendition (v240) segments cached: ${JSON.stringify(d)}`);
    assert.ok(d?.highSegs <= 1, `high rendition (v480) must not be sustained: ${JSON.stringify(d)}`);
  }, VIDEO_TIMEOUT + 10000);

  (isIOS ? it.skip : it)("V4.3 bitrate:'lowest' pins the low DASH rep (rep-1 played, rep-0 not sustained)", async () => {
    const r = await tapAndWaitForResult("video-dash-bitrate-lowest", VIDEO_TIMEOUT);
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    const d = r.data as any;
    assert.ok(d?.lowSegs >= 3, `rep-1 (seg_1_) segments cached: ${JSON.stringify(d)}`);
    assert.ok(d?.highSegs <= 1, `rep-0 (seg_0_) must not be sustained: ${JSON.stringify(d)}`);
  }, VIDEO_TIMEOUT + 10000);

  (isIOS ? it.skip : it)("V4.4 numeric bitrate cap ('500k') pins the low DASH rep (rep-0 not sustained)", async () => {
    const r = await tapAndWaitForResult("video-dash-bitrate-numeric", VIDEO_TIMEOUT);
    assert.strictEqual(r.ok, true, `expected ok, got: ${JSON.stringify(r)}`);
    const d = r.data as any;
    assert.ok(d?.lowSegs >= 3, `rep-1 (seg_1_) segments cached: ${JSON.stringify(d)}`);
    assert.ok(d?.highSegs <= 1, `rep-0 (seg_0_) must not be sustained: ${JSON.stringify(d)}`);
  }, VIDEO_TIMEOUT + 10000);
});

// alpha-video and alpha-video-gpu on the Alpha tab, reading through the cache's
// range-source data source. Playback keeps the app busy, so no Detox sync here.
describe("Alpha tab", () => {
  const ALPHA_TIMEOUT = 60000;

  // The status names the load it's from, so a reload can't pass on the last one's.
  async function waitForLoad(id: string, load: number): Promise<void> {
    const start = Date.now();
    let last = "";
    while (Date.now() - start < ALPHA_TIMEOUT) {
      try {
        last = ((await element(by.id(id)).getAttributes()) as any).text ?? "";
        if (last.startsWith(`Load ${load}:`) && last.includes("frames")) return;
        if (last.startsWith("Error")) break;
      } catch {
        // Not on screen yet.
      }
      await new Promise((r) => setTimeout(r, 250));
    }
    throw new Error(`${id}: expected load ${load} to play, got "${last}"`);
  }

  async function bothLoad(load: number): Promise<void> {
    await waitForLoad("alpha-webm-status", load);
    await waitForLoad("alpha-ktx2-status", load);
  }

  beforeAll(async () => {
    await device.launchApp({ newInstance: false });
    await device.disableSynchronization();
  });
  afterAll(async () => {
    await device.enableSynchronization();
  });

  it("both players play through the cache, then again after clear and reload", async () => {
    await element(by.text("Alpha")).tap();
    await bothLoad(1);
    await element(by.id("alpha-clear-reload")).tap();
    await bothLoad(2);
    await element(by.id("alpha-reload")).tap();
    await bothLoad(3);
  }, 3 * ALPHA_TIMEOUT + 10000);
});
