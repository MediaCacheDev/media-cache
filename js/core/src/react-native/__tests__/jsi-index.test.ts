import { describe, it, expect, afterEach } from "vitest";
import { getBoundIndex, isJSIIndexInstalled } from "../jsi-index.js";
import type { BackendCacheEntry, BackendCacheStats, BackendCacheMetrics } from "../backend.js";

function makeStats(): BackendCacheStats {
  return {
    totalSizeBytes: 2048, maxSizeBytes: 500 * 1024 * 1024, entryCount: 2,
    usagePercent: 0.0004, activeDownloads: 1, queuedDownloads: 3,
  };
}

function makeMetrics(): BackendCacheMetrics {
  return {
    totalRequests: 10, cacheHits: 7, cacheMisses: 3, hitRate: 0.7,
    totalBytesDownloaded: 4096, totalBytesServedFromCache: 8192,
    bandwidthSaved: 8192, bandwidthSavedPercent: 66.6,
    avgCacheLatencyMs: 1.2, avgNetworkLatencyMs: 42,
    totalErrors: 0, totalRetries: 1, failedDownloads: 0,
    activeDownloads: 1, queuedDownloads: 3, completedDownloads: 5,
    suppressedRequests: 0, activeFailures: 0,
  };
}

function makeEntry(cacheKey: string, size = 1024): BackendCacheEntry {
  const now = Date.now();
  return {
    cacheKey,
    url: `https://cdn.example.com/${cacheKey}`,
    totalSize: size,
    cachedBytes: size,
    complete: true,
    createdAt: now,
    lastAccessedAt: now,
    expiresAt: 0,
    pinned: false,
    tags: [],
    requestDefaults: { refetchable: true },
  };
}

function setIndex(value: unknown): void {
  (globalThis as { __mc_index?: unknown }).__mc_index = value;
}

describe("jsi-index helper", () => {
  afterEach(() => {
    delete (globalThis as { __mc_index?: unknown }).__mc_index;
  });

  it("returns null when no host object is installed", () => {
    expect(isJSIIndexInstalled()).toBe(false);
    expect(getBoundIndex(1)).toBeNull();
  });

  it("returns null for an undefined instanceId even when installed", () => {
    setIndex({ size: () => 0, keys: () => [], get: () => null, entries: () => [] });
    expect(isJSIIndexInstalled()).toBe(true);
    expect(getBoundIndex(undefined)).toBeNull();
  });

  it("binds instanceId and forwards reads to the host object", () => {
    const a = makeEntry("a.jpg");
    setIndex({
      size: (id: number) => (id === 5 ? 1 : 0),
      keys: (id: number) => (id === 5 ? ["a.jpg"] : []),
      get: (id: number, cacheKey: string) => (id === 5 && cacheKey === "a.jpg" ? a : null),
      entries: (id: number) => (id === 5 ? [["a.jpg", a]] : []),
    });

    const idx = getBoundIndex(5);
    expect(idx).not.toBeNull();
    expect(idx!.size).toBe(1);
    expect(idx!.keys()).toEqual(["a.jpg"]);
    expect(idx!.get("a.jpg")).toEqual(a);
    expect(idx!.get("missing.jpg")).toBeNull();
    expect(idx!.entries()).toEqual([["a.jpg", a]]);
  });

  it("swallows host-object throws and degrades to empty results", () => {
    setIndex({
      size: () => { throw new Error("boom"); },
      keys: () => { throw new Error("boom"); },
      get: () => { throw new Error("boom"); },
      entries: () => { throw new Error("boom"); },
      stats: () => { throw new Error("boom"); },
      metrics: () => { throw new Error("boom"); },
    });

    const idx = getBoundIndex(1);
    expect(idx).not.toBeNull();
    expect(idx!.size).toBe(0);
    expect(idx!.keys()).toEqual([]);
    expect(idx!.get("x")).toBeNull();
    expect(idx!.entries()).toEqual([]);
    expect(idx!.stats()).toBeNull();
    expect(idx!.metrics()).toBeNull();
  });

  it("forwards stats() and metrics() with the bound instanceId", () => {
    const s = makeStats();
    const m = makeMetrics();
    setIndex({
      size: () => 0, keys: () => [], get: () => null, entries: () => [],
      stats: (id: number) => (id === 9 ? s : null),
      metrics: (id: number) => (id === 9 ? m : null),
    });

    const idx = getBoundIndex(9);
    expect(idx!.stats()).toEqual(s);
    expect(idx!.metrics()).toEqual(m);
  });

  it("returns null for stats()/metrics() on an older host object lacking those fns", () => {
    // Index-only host object (pre stats/metrics binding).
    setIndex({ size: () => 0, keys: () => [], get: () => null, entries: () => [] });

    const idx = getBoundIndex(1);
    expect(idx).not.toBeNull();
    expect(idx!.stats()).toBeNull();
    expect(idx!.metrics()).toBeNull();
  });
});
