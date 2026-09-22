// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from "vitest";
import { MediaCache, MemoryStorageAdapter } from "../index.js";
import type { CacheMetrics } from "../types.js";

function createFetcher(body: string, headers?: Record<string, string>) {
  const encoder = new TextEncoder();
  const data = encoder.encode(body);
  return vi.fn(async () =>
    new Response(data, {
      status: 200,
      headers: {
        "Content-Length": String(data.byteLength),
        "Content-Type": "application/octet-stream",
        ...headers,
      },
    })
  );
}

describe("metrics()", () => {
  let storage: MemoryStorageAdapter;
  let fetcher: ReturnType<typeof createFetcher>;
  let cache: MediaCache;

  beforeEach(() => {
    storage = new MemoryStorageAdapter();
    fetcher = createFetcher("hello-world");
    cache = new MediaCache({ storage, request: fetcher });
  });

  it("starts with all counters at zero", async () => {
    const m = await cache.metrics();
    expect(m.totalRequests).toBe(0);
    expect(m.cacheHits).toBe(0);
    expect(m.cacheMisses).toBe(0);
    expect(m.hitRate).toBe(0);
    expect(m.totalBytesDownloaded).toBe(0);
    expect(m.totalBytesServedFromCache).toBe(0);
    expect(m.bandwidthSaved).toBe(0);
    expect(m.bandwidthSavedPercent).toBe(0);
    expect(m.avgCacheLatencyMs).toBe(0);
    expect(m.avgNetworkLatencyMs).toBe(0);
    expect(m.completedDownloads).toBe(0);
    expect(m.failedDownloads).toBe(0);
    expect(m.totalErrors).toBe(0);
  });

  it("tracks a download: totalBytesDownloaded, avgNetworkLatencyMs", async () => {
    const handle = cache.get("https://cdn.example.com/file.bin");
    await handle;

    const m = await cache.metrics();
    expect(m.totalRequests).toBe(1);
    expect(m.cacheMisses).toBe(1);
    expect(m.completedDownloads).toBe(1);
    expect(m.totalBytesDownloaded).toBe(new TextEncoder().encode("hello-world").byteLength);
    expect(m.avgNetworkLatencyMs).toBeGreaterThanOrEqual(0);
  });

  it("tracks a cache hit: totalBytesServedFromCache, avgCacheLatencyMs", async () => {
    await cache.get("https://cdn.example.com/file.bin");

    // Second request - should be a cache hit
    await cache.get("https://cdn.example.com/file.bin");

    const m = await cache.metrics();
    expect(m.totalRequests).toBe(2);
    expect(m.cacheHits).toBe(1);
    expect(m.cacheMisses).toBe(1);
    expect(m.totalBytesServedFromCache).toBeGreaterThan(0);
    expect(m.avgCacheLatencyMs).toBeGreaterThanOrEqual(0);
  });

  it("computes hitRate correctly", async () => {
    await cache.get("https://cdn.example.com/a.bin");
    await cache.get("https://cdn.example.com/a.bin"); // hit

    const m = await cache.metrics();
    expect(m.hitRate).toBe(0.5);
  });

  it("computes bandwidthSavedPercent correctly", async () => {
    const bodySize = new TextEncoder().encode("hello-world").byteLength;
    await cache.get("https://cdn.example.com/a.bin");
    await cache.get("https://cdn.example.com/a.bin"); // hit

    const m = await cache.metrics();
    const expectedPercent = bodySize / (bodySize + bodySize);
    expect(m.bandwidthSavedPercent).toBeCloseTo(expectedPercent, 2);
    expect(m.bandwidthSaved).toBe(bodySize);
  });

  it("accumulates across multiple downloads", async () => {
    const fetcher2 = createFetcher("longer-body-data-here");
    const cache2 = new MediaCache({ storage: new MemoryStorageAdapter(), request: fetcher2 });

    await cache2.get("https://cdn.example.com/a.bin");
    await cache2.get("https://cdn.example.com/b.bin");
    await cache2.get("https://cdn.example.com/c.bin");

    const m = await cache2.metrics();
    expect(m.completedDownloads).toBe(3);
    expect(m.cacheMisses).toBe(3);
    expect(m.totalBytesDownloaded).toBe(
      new TextEncoder().encode("longer-body-data-here").byteLength * 3
    );
    expect(m.avgNetworkLatencyMs).toBeGreaterThanOrEqual(0);
  });

  it("tracks multiple cache hits for running average", async () => {
    await cache.get("https://cdn.example.com/a.bin");
    await cache.get("https://cdn.example.com/a.bin");
    await cache.get("https://cdn.example.com/a.bin");
    await cache.get("https://cdn.example.com/a.bin");

    const m = await cache.metrics();
    expect(m.cacheHits).toBe(3);
    expect(m.avgCacheLatencyMs).toBeGreaterThanOrEqual(0);
  });

  it("tracks download failures", async () => {
    const failFetcher = vi.fn(async () => {
      throw new Error("Network failure");
    });
    const failCache = new MediaCache({
      storage: new MemoryStorageAdapter(),
      request: failFetcher,
    });

    try {
      await failCache.get("https://cdn.example.com/fail.bin");
    } catch {
      // expected
    }

    const m = await failCache.metrics();
    expect(m.failedDownloads).toBeGreaterThanOrEqual(1);
    expect(m.totalErrors).toBeGreaterThanOrEqual(1);
    expect(m.totalBytesDownloaded).toBe(0);
    expect(m.avgNetworkLatencyMs).toBe(0);
  });

  it("network-only still tracks download size + latency", async () => {
    await cache.get("https://cdn.example.com/a.bin", { strategy: "network-only" });

    const m = await cache.metrics();
    expect(m.totalBytesDownloaded).toBeGreaterThan(0);
    expect(m.avgNetworkLatencyMs).toBeGreaterThanOrEqual(0);
    expect(m.completedDownloads).toBe(1);
  });

  it("activeDownloads and queuedDownloads reflect live queue", async () => {
    const m = await cache.metrics();
    expect(m.activeDownloads).toBe(0);
    expect(m.queuedDownloads).toBe(0);
  });

  it("bandwidthSavedPercent is 0 when no bytes transferred", async () => {
    const m = await cache.metrics();
    expect(m.bandwidthSavedPercent).toBe(0);
  });

  it("stale-while-revalidate emits cache hit metrics on cache read", async () => {
    await cache.get("https://cdn.example.com/swr.bin");
    await cache.get("https://cdn.example.com/swr.bin", {
      strategy: "stale-while-revalidate",
    });

    const m = await cache.metrics();
    expect(m.cacheHits).toBe(1);
    expect(m.totalBytesServedFromCache).toBeGreaterThan(0);
  });
});

/**
 * The engine had no reset until now, which is why both hybrid shims called one
 * behind a `typeof` guard that was always false. The native SDKs have had it
 * all along.
 */
describe("resetMetrics()", () => {
  let storage: MemoryStorageAdapter;
  let cache: MediaCache;

  beforeEach(() => {
    storage = new MemoryStorageAdapter();
    cache = new MediaCache({ storage, request: createFetcher("hello-world") });
  });

  it("zeroes the accumulated counters", async () => {
    await cache.get("https://cdn.example.com/r.bin");
    await cache.get("https://cdn.example.com/r.bin");
    expect((await cache.metrics()).totalRequests).toBe(2);

    cache.resetMetrics();

    const m = await cache.metrics();
    expect(m.totalRequests).toBe(0);
    expect(m.cacheHits).toBe(0);
    expect(m.cacheMisses).toBe(0);
    expect(m.totalBytesDownloaded).toBe(0);
    expect(m.totalBytesServedFromCache).toBe(0);
    expect(m.completedDownloads).toBe(0);
  });

  it("clears the latency averages rather than leaving a stale mean", async () => {
    await cache.get("https://cdn.example.com/r.bin");
    await cache.get("https://cdn.example.com/r.bin");

    cache.resetMetrics();

    // Both are sum/count ratios, so a reset that cleared only the counters
    // would divide the old sum by zero or keep reporting the old mean.
    expect((await cache.metrics()).avgCacheLatencyMs).toBe(0);
    expect((await cache.metrics()).avgNetworkLatencyMs).toBe(0);
  });

  it("counts only what happened after the reset", async () => {
    await cache.get("https://cdn.example.com/r.bin");
    cache.resetMetrics();
    await cache.get("https://cdn.example.com/r.bin");

    const m = await cache.metrics();
    expect(m.totalRequests).toBe(1);
    expect(m.cacheHits).toBe(1);
    expect(m.cacheMisses).toBe(0);
  });

  it("derived values recompute from the cleared counters", async () => {
    await cache.get("https://cdn.example.com/r.bin");
    await cache.get("https://cdn.example.com/r.bin");
    expect((await cache.metrics()).hitRate).toBeGreaterThan(0);

    cache.resetMetrics();

    const m = await cache.metrics();
    expect(m.hitRate).toBe(0);
    expect(m.bandwidthSaved).toBe(0);
    expect(m.bandwidthSavedPercent).toBe(0);
  });

  it("leaves the live gauges to the queue and the index", async () => {
    await cache.get("https://cdn.example.com/r.bin");
    cache.resetMetrics();

    // These three are read at `metrics()` time rather than counted, so a
    // reset has nothing to clear - and must not report an in-flight download
    // or a live failure record as absent.
    const m = await cache.metrics();
    expect(m.activeDownloads).toBe(0);
    expect(m.queuedDownloads).toBe(0);
    expect(m.activeFailures).toBe(0);
  });

  it("is safe to call before anything has happened", async () => {
    expect(() => cache.resetMetrics()).not.toThrow();
    expect((await cache.metrics()).totalRequests).toBe(0);
  });
});
