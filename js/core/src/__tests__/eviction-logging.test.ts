/**
 * Eviction has two failure modes that used to be invisible: a pass that throws
 * (the timers discarded the promise) and a pass that finishes with the cache
 * still over budget because everything left is protected. Both leave a cache
 * quietly ignoring its own size limit.
 */
import { describe, expect, it, vi } from "vitest";
import { CacheEventEmitter } from "../event-emitter.js";
import { EvictionManager } from "../eviction.js";
import { createLog, createRecordingLogger } from "../logging/index.js";
import { MetadataStore } from "../metadata-store.js";
import { PluginRunner } from "../plugin-runner.js";
import { MemoryStorageAdapter } from "../storage/memory-storage.js";
import type { CacheEntry, StorageAdapter } from "../types.js";

function entry(key: string, size: number): CacheEntry {
  const now = Date.now();
  return {
    key,
    url: `https://e.test/${key}`,
    size,
    createdAt: now,
    lastAccessedAt: now,
    accessCount: 1,
    complete: true,
    bytesReceived: size,
    totalBytes: size,
  } as CacheEntry;
}

function setup(options: {
  totalSize: number;
  maxSizeBytes: number;
  entries?: CacheEntry[];
  storage?: Partial<StorageAdapter>;
  plugins?: PluginRunner;
}) {
  const base = new MemoryStorageAdapter();
  const storage: StorageAdapter = {
    ...base,
    read: (k) => base.read(k),
    write: (k, d) => base.write(k, d),
    delete: (k) => base.delete(k),
    exists: (k) => base.exists(k),
    getSize: (k) => base.getSize(k),
    listKeys: (p) => base.listKeys(p),
    getTotalSize: async () => options.totalSize,
    ...options.storage,
  };
  const metadata = new MetadataStore(storage);
  for (const e of options.entries ?? []) metadata.set(e.key, e);

  const logger = createRecordingLogger();
  const manager = new EvictionManager(
    storage,
    metadata,
    new CacheEventEmitter(),
    options.plugins ?? new PluginRunner([]),
    options.maxSizeBytes,
    null,
    "lru",
    undefined,
    undefined,
    undefined,
    undefined,
    createLog({ sink: logger, level: "debug" }),
  );
  return { manager, logger, metadata };
}

describe("eviction logging", () => {
  it("reports a cache left above its budget with nothing left to evict", async () => {
    const { manager, logger } = setup({ totalSize: 5000, maxSizeBytes: 1000 });

    await manager.enforceSizeLimit();

    const blocked = logger.records.find((r) => r.event === "eviction.blocked");
    expect(blocked).toMatchObject({
      level: "warn",
      context: { reason: "no-candidates", totalBytes: 5000, maxSizeBytes: 1000 },
    });
  });

  it("names the plugin veto when that is what stopped the pass", async () => {
    const plugins = new PluginRunner([
      { name: "keeper", cacheWillEvict: () => false },
    ]);
    const { manager, logger } = setup({
      totalSize: 5000,
      maxSizeBytes: 1000,
      entries: [entry("a", 2000), entry("b", 2000)],
      plugins,
    });

    await manager.enforceSizeLimit();

    expect(logger.records.find((r) => r.event === "eviction.vetoed")).toMatchObject({
      level: "debug",
      context: { plugin: "cacheWillEvict" },
    });
    expect(logger.records.find((r) => r.event === "eviction.blocked")?.context).toMatchObject({
      reason: "plugin-veto",
    });
  });

  it("says nothing when the cache is within budget", async () => {
    const { manager, logger } = setup({ totalSize: 500, maxSizeBytes: 1000 });

    await manager.enforceSizeLimit();

    expect(logger.records).toEqual([]);
  });

  it("summarises a pass that actually freed something", async () => {
    const { manager, logger } = setup({
      totalSize: 500,
      maxSizeBytes: 10_000,
      entries: [{ ...entry("stale", 300), expiresAt: Date.now() - 1000 } as CacheEntry],
    });

    await manager.runCleanup();

    const run = logger.records.find((r) => r.event === "eviction.run");
    expect(run).toMatchObject({ level: "debug", context: { entriesEvicted: 1, freedBytes: 300 } });
    expect(run?.context?.durationMs).toBeTypeOf("number");
  });

  it("reports a throwing scheduled pass instead of dropping the rejection", async () => {
    vi.useFakeTimers();
    try {
      const boom = new Error("disk gone");
      const { manager, logger } = setup({
        totalSize: 5000,
        maxSizeBytes: 1000,
        storage: {
          getTotalSize: async () => {
            throw boom;
          },
        },
      });

      // A 1ms interval is enough to get one scheduled pass under fake timers.
      (manager as unknown as { cleanupIntervalMs: number }).cleanupIntervalMs = 1;
      await manager.start();
      await vi.advanceTimersByTimeAsync(5);

      expect(logger.records.find((r) => r.event === "eviction.failed")).toMatchObject({
        level: "error",
        context: { reason: "scheduled-cleanup", error: boom },
      });
      manager.stop();
    } finally {
      vi.useRealTimers();
    }
  });
});
