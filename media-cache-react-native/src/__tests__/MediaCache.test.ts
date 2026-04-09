/**
 * Tests for serializeConfig and MediaCache TS wrapper.
 *
 * react-native is aliased to __mocks__/react-native.ts via vitest.config.ts
 * to avoid Flow syntax parsing issues.
 */
import { describe, it, expect } from "vitest";
import { serializeConfig } from "../MediaCache";

describe("serializeConfig", () => {
  it("applies all defaults from config", () => {
    const result = serializeConfig({ name: "test" });
    expect(result.name).toBe("test");
    expect(result.location).toBe("cache");
    expect(result.maxSizeBytes).toBe(500 * 1024 * 1024);
    expect(result.defaultStrategy).toBe(0);
    expect(result.defaultTTL).toBe(-1);
    expect(result.maxConcurrentDownloads).toBe(6);
    expect(result.debug).toBe(false);
    expect(result.retryEnabled).toBe(false);
    expect(result.retryBackoff).toBe(1);
    expect(result.evictionPolicy).toBe("decay");
    expect(result.proactiveSweepEnabled).toBe(false);
    expect(result.idleDecayEnabled).toBe(false);
    expect(result.videoChunkingEnabled).toBe(false);
  });

  it("maps strategy strings to numbers", () => {
    expect(serializeConfig({ name: "t", defaultStrategy: "network-first" }).defaultStrategy).toBe(1);
    expect(serializeConfig({ name: "t", defaultStrategy: "stale-while-revalidate" }).defaultStrategy).toBe(2);
    expect(serializeConfig({ name: "t", defaultStrategy: "cache-only" }).defaultStrategy).toBe(3);
    expect(serializeConfig({ name: "t", defaultStrategy: "network-only" }).defaultStrategy).toBe(4);
  });

  it("serializes retry backoff types", () => {
    expect(serializeConfig({ name: "t", retryBackoff: "fixed" }).retryBackoff).toBe(0);
    expect(serializeConfig({ name: "t", retryBackoff: "linear" }).retryBackoff).toBe(2);
  });

  it("serializes proactive sweep config", () => {
    const result = serializeConfig({
      name: "t",
      proactiveSweep: { enabled: true, targetPercent: 80, intervalHours: 6 },
    });
    expect(result.proactiveSweepEnabled).toBe(true);
    expect(result.proactiveSweepTargetPct).toBe(80);
    expect(result.proactiveSweepIntervalHours).toBe(6);
  });

  it("serializes idle cache decay config", () => {
    const result = serializeConfig({
      name: "t",
      idleCacheDecay: { enabled: true, halfLifeDays: 14, minBudgetBytes: 1000, sweepIntervalHours: 12 },
    });
    expect(result.idleDecayEnabled).toBe(true);
    expect(result.idleDecayHalfLifeDays).toBe(14);
    expect(result.idleDecayMinBudgetBytes).toBe(1000);
    expect(result.idleDecaySweepIntervalHours).toBe(12);
  });

  it("serializes video chunking config", () => {
    const result = serializeConfig({
      name: "t",
      videoChunking: { enabled: true, chunkSizeBytes: 4 * 1024 * 1024, defaultEvictionGranularity: "chunk" },
    });
    expect(result.videoChunkingEnabled).toBe(true);
    expect(result.videoChunkSizeBytes).toBe(4 * 1024 * 1024);
    expect(result.videoChunkDefaultEvictionGranularity).toBe("chunk");
  });

  it("serializes all boolean/string options", () => {
    const result = serializeConfig({
      name: "t",
      location: "files",
      basePath: "/custom/path",
      debug: true,
      retryEnabled: true,
      retryMaxRetries: 5,
      retryOnReconnect: true,
      evictionPolicy: "lru",
      ignoreServerHeaders: true,
    });
    expect(result.location).toBe("files");
    expect(result.basePath).toBe("/custom/path");
    expect(result.debug).toBe(true);
    expect(result.retryEnabled).toBe(true);
    expect(result.retryMaxRetries).toBe(5);
    expect(result.retryOnReconnect).toBe(true);
    expect(result.evictionPolicy).toBe("lru");
    expect(result.ignoreServerHeaders).toBe(true);
  });
});

// Mock-based MediaCache tests removed — these are covered by Detox device
// integration tests which exercise the real native bridge.
// Only serializeConfig tests (above) are kept as they test pure function logic.
