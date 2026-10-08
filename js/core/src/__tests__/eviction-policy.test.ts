import { describe, it, expect } from "vitest";
import {
  LRUEvictionPolicy,
  LFUEvictionPolicy,
  DecayEvictionPolicy,
  createEvictionPolicy,
} from "../eviction-policy.js";
import type { CacheEntry } from "../types.js";

function createEntry(
  overrides: Partial<CacheEntry> = {}
): CacheEntry {
  return {
    cacheKey: "test",
    url: "https://example.com/test",
    filename: "test",
    size: 1000,
    contentType: null,
    etag: null,
    lastModified: null,
    createdAt: 1000,
    lastAccessedAt: 1000,
    expiresAt: null,
    ttl: null,
    strategy: "cache-first",
    tags: [],
    version: null,
    storedHash: null,
    headers: {},
    bytesReceived: 1000,
    totalBytes: 1000,
    complete: true,
    stale: false,
    signedUrlExpiresAt: null,
    swrExpiresAt: null,
    score: 0,
    accessCount: 0,
    pinned: false,
    ...overrides,
  };
}

// ─── createEvictionPolicy factory ────────────────────────────

describe("createEvictionPolicy", () => {
  it("creates LRU policy", () => {
    const policy = createEvictionPolicy("lru");
    expect(policy.type).toBe("lru");
  });

  it("creates LFU policy", () => {
    const policy = createEvictionPolicy("lfu");
    expect(policy.type).toBe("lfu");
  });

  it("creates Decay policy by default", () => {
    const policy = createEvictionPolicy();
    expect(policy.type).toBe("decay");
  });

  it("creates Decay policy with custom config", () => {
    const policy = createEvictionPolicy("decay", {
      decayHalfLifeMs: 86_400_000,
      sizeWeight: -0.01,
      ageWeight: 0.01,
    });
    expect(policy.type).toBe("decay");
  });
});

// ─── LRU Policy ──────────────────────────────────────────────

describe("LRUEvictionPolicy", () => {
  const policy = new LRUEvictionPolicy();

  it("updates lastAccessedAt and accessCount on access", () => {
    const entry = createEntry({ lastAccessedAt: 1000, accessCount: 0 });
    policy.onAccess(entry, 5000);
    expect(entry.lastAccessedAt).toBe(5000);
    expect(entry.accessCount).toBe(1);
  });

  it("sorts by lastAccessedAt ascending (least recent first)", () => {
    const entries = [
      createEntry({ cacheKey: "new", lastAccessedAt: 300 }),
      createEntry({ cacheKey: "old", lastAccessedAt: 100 }),
      createEntry({ cacheKey: "mid", lastAccessedAt: 200 }),
    ];
    const sorted = policy.getEvictionCandidates(entries);
    expect(sorted.map((e) => e.cacheKey)).toEqual(["old", "mid", "new"]);
  });

  it("does not mutate original array", () => {
    const entries = [
      createEntry({ cacheKey: "b", lastAccessedAt: 200 }),
      createEntry({ cacheKey: "a", lastAccessedAt: 100 }),
    ];
    policy.getEvictionCandidates(entries);
    expect(entries[0].cacheKey).toBe("b");
  });
});

// ─── LFU Policy ──────────────────────────────────────────────

describe("LFUEvictionPolicy", () => {
  const policy = new LFUEvictionPolicy();

  it("increments accessCount on access", () => {
    const entry = createEntry({ accessCount: 5 });
    policy.onAccess(entry, 2000);
    expect(entry.accessCount).toBe(6);
  });

  it("updates lastAccessedAt on access", () => {
    const entry = createEntry({ lastAccessedAt: 1000 });
    policy.onAccess(entry, 5000);
    expect(entry.lastAccessedAt).toBe(5000);
  });

  it("sorts by accessCount ascending (least accessed first)", () => {
    const entries = [
      createEntry({ cacheKey: "popular", accessCount: 100 }),
      createEntry({ cacheKey: "rare", accessCount: 1 }),
      createEntry({ cacheKey: "moderate", accessCount: 10 }),
    ];
    const sorted = policy.getEvictionCandidates(entries);
    expect(sorted.map((e) => e.cacheKey)).toEqual(["rare", "moderate", "popular"]);
  });
});

// ─── Decay Policy ────────────────────────────────────────────

describe("DecayEvictionPolicy", () => {
  it("increases score on access", () => {
    const policy = new DecayEvictionPolicy();
    const entry = createEntry({ score: 0, lastAccessedAt: 1000 });
    policy.onAccess(entry, 2000);
    expect(entry.score).toBeGreaterThan(0);
    expect(entry.accessCount).toBe(1);
  });

  it("decays old scores before adding", () => {
    const policy = new DecayEvictionPolicy({ decayHalfLifeMs: 1000 });
    const entry = createEntry({ score: 10.0, lastAccessedAt: 0 });

    // After exactly one half-life, stored score decays to ~5, then +1 = ~6
    policy.onAccess(entry, 1000);
    expect(entry.score).toBeCloseTo(6.0, 0);
  });

  it("recently accessed entries have higher effective score", () => {
    const now = Date.now();
    const policy = new DecayEvictionPolicy({ decayHalfLifeMs: 60_000 });
    const recent = createEntry({
      cacheKey: "recent",
      score: 5.0,
      lastAccessedAt: now - 1_000,
      createdAt: now - 100_000,
    });
    const old = createEntry({
      cacheKey: "old",
      score: 5.0,
      lastAccessedAt: now - 600_000,
      createdAt: now - 600_000,
    });

    const candidates = policy.getEvictionCandidates([recent, old]);
    expect(candidates[0].cacheKey).toBe("old");
  });

  it("sizeWeight penalizes large files when negative", () => {
    const policy = new DecayEvictionPolicy({
      decayHalfLifeMs: 604_800_000,
      sizeWeight: -0.01,
    });
    const small = createEntry({
      cacheKey: "small",
      score: 5.0,
      size: 1_000_000,
      lastAccessedAt: Date.now(),
      createdAt: Date.now(),
    });
    const large = createEntry({
      cacheKey: "large",
      score: 5.0,
      size: 100_000_000,
      lastAccessedAt: Date.now(),
      createdAt: Date.now(),
    });

    const candidates = policy.getEvictionCandidates([small, large]);
    // Large file should be evicted first (lower effective score)
    expect(candidates[0].cacheKey).toBe("large");
  });

  it("ageWeight penalizes old items when negative", () => {
    const now = Date.now();
    const policy = new DecayEvictionPolicy({
      decayHalfLifeMs: 604_800_000,
      ageWeight: -0.1,
    });
    const fresh = createEntry({
      cacheKey: "fresh",
      score: 5.0,
      createdAt: now - 1_000,
      lastAccessedAt: now,
    });
    const stale = createEntry({
      cacheKey: "stale",
      score: 5.0,
      createdAt: now - 90 * 86_400_000,
      lastAccessedAt: now,
    });

    const candidates = policy.getEvictionCandidates([fresh, stale]);
    expect(candidates[0].cacheKey).toBe("stale");
  });

  it("neutral weights (0) have no effect", () => {
    const policy = new DecayEvictionPolicy({
      sizeWeight: 0,
      ageWeight: 0,
    });
    const now = Date.now();
    const a = createEntry({
      cacheKey: "a",
      score: 3.0,
      size: 100_000_000,
      createdAt: now - 365 * 86_400_000,
      lastAccessedAt: now,
    });
    const b = createEntry({
      cacheKey: "b",
      score: 5.0,
      size: 1_000,
      createdAt: now,
      lastAccessedAt: now,
    });

    const candidates = policy.getEvictionCandidates([a, b]);
    // a has lower score, should be evicted first
    expect(candidates[0].cacheKey).toBe("a");
  });

  it("accumulates score over multiple accesses", () => {
    const policy = new DecayEvictionPolicy({ decayHalfLifeMs: 604_800_000 });
    const entry = createEntry({ score: 0, lastAccessedAt: 1000 });

    policy.onAccess(entry, 1001);
    const afterOne = entry.score;
    policy.onAccess(entry, 1002);
    const afterTwo = entry.score;

    expect(afterTwo).toBeGreaterThan(afterOne);
    expect(entry.accessCount).toBe(2);
  });
});

// ─── Custom Policy ───────────────────────────────────────────

describe("Custom EvictionPolicy", () => {
  it("can implement a FIFO policy", () => {
    const fifo: import("../eviction-policy.js").EvictionPolicy = {
      type: "fifo",
      onAccess(entry, now) {
        entry.accessCount++;
        entry.lastAccessedAt = now;
      },
      getEvictionCandidates(entries) {
        return entries.slice().sort((a, b) => a.createdAt - b.createdAt);
      },
    };

    expect(fifo.type).toBe("fifo");

    const entry = createEntry({ accessCount: 0, lastAccessedAt: 1000 });
    fifo.onAccess(entry, 5000);
    expect(entry.accessCount).toBe(1);
    expect(entry.lastAccessedAt).toBe(5000);

    const entries = [
      createEntry({ cacheKey: "new", createdAt: 300 }),
      createEntry({ cacheKey: "old", createdAt: 100 }),
      createEntry({ cacheKey: "mid", createdAt: 200 }),
    ];
    const sorted = fifo.getEvictionCandidates(entries);
    expect(sorted.map((e) => e.cacheKey)).toEqual(["old", "mid", "new"]);
  });

  it("custom policy object can be used in MediaCacheConfig shape", () => {
    const randomPolicy: import("../eviction-policy.js").EvictionPolicy = {
      type: "random",
      onAccess(entry, now) {
        entry.lastAccessedAt = now;
      },
      getEvictionCandidates(entries) {
        return entries.slice();
      },
    };

    expect(randomPolicy.type).toBe("random");
    const entries = [
      createEntry({ cacheKey: "a" }),
      createEntry({ cacheKey: "b" }),
    ];
    const candidates = randomPolicy.getEvictionCandidates(entries);
    expect(candidates.length).toBe(2);
  });
});

// ─── All policies update score field ─────────────────────────

describe("Cross-policy metadata consistency", () => {
  it("all policies update score and accessCount on access", () => {
    const policies = [
      new LRUEvictionPolicy(),
      new LFUEvictionPolicy(),
      new DecayEvictionPolicy(),
    ];

    for (const policy of policies) {
      const entry = createEntry({ score: 0, accessCount: 0, lastAccessedAt: 1000 });
      policy.onAccess(entry, 2000);
      expect(entry.accessCount).toBeGreaterThan(0);
      expect(entry.lastAccessedAt).toBe(2000);
    }
  });
});

// ─── EvictionManager Sweep Tests ─────────────────────────────

import { EvictionManager } from "../eviction.js";
import type { StorageAdapter } from "../types.js";
import { MetadataStore } from "../metadata-store.js";
import { createNamespacedStorageAdapter } from "../namespaced-storage.js";
import { CacheEventEmitter } from "../event-emitter.js";
import { PluginRunner } from "../plugin-runner.js";

function createMockStorage(sizes: Record<string, number> = {}): StorageAdapter {
  const store = new Map<string, ArrayBuffer>();
  for (const [cacheKey, size] of Object.entries(sizes)) {
    store.set(cacheKey, new ArrayBuffer(size));
  }
  return {
    async read(cacheKey) {
      return store.get(cacheKey) ?? null;
    },
    async write(cacheKey, data) {
      store.set(cacheKey, data);
    },
    async delete(cacheKey) {
      store.delete(cacheKey);
    },
    async exists(cacheKey) {
      return store.has(cacheKey);
    },
    async getSize(cacheKey) {
      const d = store.get(cacheKey);
      return d ? d.byteLength : null;
    },
    async listCacheKeys() {
      return Array.from(store.keys());
    },
    async getTotalSize() {
      let total = 0;
      for (const v of store.values()) total += v.byteLength;
      return total;
    },
  };
}

function setupEvictionEnv(
  entries: Array<{
    cacheKey: string;
    size: number;
    lastAccessedAt?: number;
    accessCount?: number;
    score?: number;
  }>,
  maxSizeBytes: number,
) {
  const sizes: Record<string, number> = {};
  for (const e of entries) sizes[e.cacheKey] = e.size;
  const storage = createMockStorage(sizes);
  const metadata = new MetadataStore(storage);
  metadata.setEvictionPolicy(new LRUEvictionPolicy());
  const emitter = new CacheEventEmitter();
  const plugins = new PluginRunner([]);
  const now = Date.now();

  for (const e of entries) {
    metadata.set(e.cacheKey, createEntry({
      cacheKey: e.cacheKey,
      size: e.size,
      lastAccessedAt: e.lastAccessedAt ?? now,
      accessCount: e.accessCount ?? 0,
      score: e.score ?? 0,
    }));
  }

  return { storage, metadata, emitter, plugins, maxSizeBytes };
}

describe("EvictionManager.computeIdleBudget", () => {
  it("returns maxSizeBytes when just marked active", () => {
    const { storage, metadata, emitter, plugins } = setupEvictionEnv([], 10000);
    const mgr = new EvictionManager(
      storage, metadata, emitter, plugins, 10000, null, "lru",
      undefined,
      { enabled: true, halfLifeDays: 7, minBudgetBytes: 0, sweepIntervalHours: 12 },
    );
    mgr.markActive();
    expect(mgr.computeIdleBudget()).toBe(10000);
  });

  it("halves budget after one half-life of inactivity", () => {
    const { storage, metadata, emitter, plugins } = setupEvictionEnv([], 10000);
    const mgr = new EvictionManager(
      storage, metadata, emitter, plugins, 10000, null, "lru",
      undefined,
      { enabled: true, halfLifeDays: 7, minBudgetBytes: 0, sweepIntervalHours: 12 },
    );
    // Simulate 7 days idle by manipulating lastActiveAt via write+reload
    (mgr as any).lastActiveAt = Date.now() - 7 * 86_400_000;
    const budget = mgr.computeIdleBudget();
    expect(budget).toBeGreaterThan(4500);
    expect(budget).toBeLessThan(5500);
  });

  it("respects minBudgetBytes floor", () => {
    const { storage, metadata, emitter, plugins } = setupEvictionEnv([], 10000);
    const mgr = new EvictionManager(
      storage, metadata, emitter, plugins, 10000, null, "lru",
      undefined,
      { enabled: true, halfLifeDays: 1, minBudgetBytes: 3000, sweepIntervalHours: 12 },
    );
    (mgr as any).lastActiveAt = Date.now() - 30 * 86_400_000;
    expect(mgr.computeIdleBudget()).toBe(3000);
  });

  it("returns Infinity when idle decay is disabled", () => {
    const { storage, metadata, emitter, plugins } = setupEvictionEnv([], 10000);
    const mgr = new EvictionManager(
      storage, metadata, emitter, plugins, 10000, null, "lru",
      undefined,
      { enabled: false, halfLifeDays: 7, minBudgetBytes: 0, sweepIntervalHours: 12 },
    );
    expect(mgr.computeIdleBudget()).toBe(10000);
  });

  it("markActive resets budget to full", () => {
    const { storage, metadata, emitter, plugins } = setupEvictionEnv([], 10000);
    const mgr = new EvictionManager(
      storage, metadata, emitter, plugins, 10000, null, "lru",
      undefined,
      { enabled: true, halfLifeDays: 7, minBudgetBytes: 0, sweepIntervalHours: 12 },
    );
    (mgr as any).lastActiveAt = Date.now() - 7 * 86_400_000;
    expect(mgr.computeIdleBudget()).toBeLessThan(6000);
    mgr.markActive();
    expect(mgr.computeIdleBudget()).toBe(10000);
  });
});

describe("EvictionManager.runProactiveSweep", () => {
  it("evicts entries to reach target percentage", async () => {
    const { storage, metadata, emitter, plugins } = setupEvictionEnv(
      [
        { cacheKey: "a", size: 3000, lastAccessedAt: 100 },
        { cacheKey: "b", size: 4000, lastAccessedAt: 200 },
        { cacheKey: "c", size: 3000, lastAccessedAt: 300 },
      ],
      20000,
    );

    const mgr = new EvictionManager(
      storage, metadata, emitter, plugins, 20000, null, "lru",
      { enabled: true, targetPercent: 30, intervalHours: 24 },
    );

    const evicted = await mgr.runProactiveSweep();
    expect(evicted).toBeGreaterThanOrEqual(1);
    const total = await storage.getTotalSize();
    expect(total).toBeLessThanOrEqual(6000);
  });

  it("runs on demand even when disabled", async () => {
    // `enabled: false` gates only the automatic timer; a manual
    // runProactiveSweep() must still reclaim down to targetPercent.
    const { storage, metadata, emitter, plugins } = setupEvictionEnv(
      [{ cacheKey: "a", size: 8000 }],
      10000,
    );

    const mgr = new EvictionManager(
      storage, metadata, emitter, plugins, 10000, null, "lru",
      { enabled: false, targetPercent: 50, intervalHours: 24 },
    );

    const evicted = await mgr.runProactiveSweep();
    expect(evicted).toBeGreaterThanOrEqual(1);
    expect(await storage.getTotalSize()).toBeLessThanOrEqual(5000);
    expect(await storage.exists("a")).toBe(false);
  });

  it("runBackgroundSweep skips proactive when disabled", async () => {
    // The automatic aggregate path stays gated.
    const { storage, metadata, emitter, plugins } = setupEvictionEnv(
      [{ cacheKey: "a", size: 8000 }],
      10000,
    );

    const mgr = new EvictionManager(
      storage, metadata, emitter, plugins, 10000, null, "lru",
      { enabled: false, targetPercent: 50, intervalHours: 24 },
      { enabled: false },
    );

    const evicted = await mgr.runBackgroundSweep();
    expect(evicted).toBe(0);
    expect(await storage.exists("a")).toBe(true);
  });

  it("no-ops when already under target", async () => {
    const { storage, metadata, emitter, plugins } = setupEvictionEnv(
      [{ cacheKey: "a", size: 2000 }],
      10000,
    );

    const mgr = new EvictionManager(
      storage, metadata, emitter, plugins, 10000, null, "lru",
      { enabled: true, targetPercent: 50, intervalHours: 24 },
    );

    const evicted = await mgr.runProactiveSweep();
    expect(evicted).toBe(0);
    expect(await storage.exists("a")).toBe(true);
  });
});

describe("EvictionManager protected-key predicate", () => {
  it("never evicts a protected (in-flight) key under size pressure", async () => {
    // "active" is the LRU pick but is protected (simulating an in-flight
    // download), so eviction must reclaim "other" instead.
    const { storage, metadata, emitter, plugins } = setupEvictionEnv(
      [
        { cacheKey: "active", size: 6000, lastAccessedAt: 100 },
        { cacheKey: "other", size: 6000, lastAccessedAt: 200 },
      ],
      8000,
    );

    const mgr = new EvictionManager(
      storage, metadata, emitter, plugins, 8000, null, "lru",
    );
    mgr.setProtectedKeyPredicate((k) => k === "active");

    await mgr.enforceSizeLimit();

    expect(await storage.exists("active")).toBe(true);
    expect(await storage.exists("other")).toBe(false);
    expect(await storage.getTotalSize()).toBeLessThanOrEqual(8000);
  });

  it("evicts the key once it is no longer protected", async () => {
    const { storage, metadata, emitter, plugins } = setupEvictionEnv(
      [
        { cacheKey: "active", size: 6000, lastAccessedAt: 100 },
        { cacheKey: "other", size: 6000, lastAccessedAt: 200 },
      ],
      8000,
    );

    const mgr = new EvictionManager(
      storage, metadata, emitter, plugins, 8000, null, "lru",
    );
    mgr.setProtectedKeyPredicate(() => false); // nothing in flight

    await mgr.enforceSizeLimit();

    expect(await storage.exists("active")).toBe(false);
    expect(await storage.exists("other")).toBe(true);
  });
});

describe("EvictionManager.runIdleSweep", () => {
  it("evicts to reduced budget when idle", async () => {
    const { storage, metadata, emitter, plugins } = setupEvictionEnv(
      [
        { cacheKey: "a", size: 3000, lastAccessedAt: 100 },
        { cacheKey: "b", size: 4000, lastAccessedAt: 200 },
        { cacheKey: "c", size: 3000, lastAccessedAt: 300 },
      ],
      20000,
    );

    const mgr = new EvictionManager(
      storage, metadata, emitter, plugins, 20000, null, "lru",
      undefined,
      { enabled: true, halfLifeDays: 1, minBudgetBytes: 0, sweepIntervalHours: 12 },
    );

    // Simulate 3 days idle: budget = 20000 * 2^(-3) = 2500
    (mgr as any).lastActiveAt = Date.now() - 3 * 86_400_000;

    const evicted = await mgr.runIdleSweep();
    expect(evicted).toBeGreaterThanOrEqual(2);
    const total = await storage.getTotalSize();
    expect(total).toBeLessThanOrEqual(2500);
  });

  it("no-ops when disabled", async () => {
    const { storage, metadata, emitter, plugins } = setupEvictionEnv(
      [{ cacheKey: "a", size: 8000 }],
      10000,
    );

    const mgr = new EvictionManager(
      storage, metadata, emitter, plugins, 10000, null, "lru",
      undefined,
      { enabled: false, halfLifeDays: 7, minBudgetBytes: 0, sweepIntervalHours: 12 },
    );

    const evicted = await mgr.runIdleSweep();
    expect(evicted).toBe(0);
  });
});

describe("EvictionManager.runBackgroundSweep", () => {
  it("runs both proactive and idle sweeps", async () => {
    const { storage, metadata, emitter, plugins } = setupEvictionEnv(
      [
        { cacheKey: "a", size: 3000, lastAccessedAt: 100 },
        { cacheKey: "b", size: 4000, lastAccessedAt: 200 },
        { cacheKey: "c", size: 3000, lastAccessedAt: 300 },
      ],
      20000,
    );

    const mgr = new EvictionManager(
      storage, metadata, emitter, plugins, 20000, null, "lru",
      { enabled: true, targetPercent: 30, intervalHours: 24 },
      { enabled: true, halfLifeDays: 1, minBudgetBytes: 0, sweepIntervalHours: 12 },
    );

    (mgr as any).lastActiveAt = Date.now() - 2 * 86_400_000;

    const evicted = await mgr.runBackgroundSweep();
    expect(evicted).toBeGreaterThanOrEqual(1);
  });
});

// ─── Pinned Entry Tests ─────────────────────────────────────

describe("Pinned entries", () => {
  it("pinned entry survives size-based eviction", async () => {
    const { storage, metadata, emitter, plugins } = setupEvictionEnv(
      [
        { cacheKey: "pinned_item", size: 5000, lastAccessedAt: 100 },
        { cacheKey: "normal_item", size: 5000, lastAccessedAt: 200 },
      ],
      6000,
    );

    const entry = metadata.get("pinned_item");
    if (entry) { entry.pinned = true; metadata.set("pinned_item", entry); }

    const mgr = new EvictionManager(
      storage, metadata, emitter, plugins, 6000, null, "lru",
    );

    await mgr.runCleanup();
    expect(metadata.has("pinned_item")).toBe(true);
    expect(metadata.has("normal_item")).toBe(false);
  });

  it("pinned entry survives proactive sweep", async () => {
    const { storage, metadata, emitter, plugins } = setupEvictionEnv(
      [
        { cacheKey: "pinned_item", size: 5000, lastAccessedAt: 100 },
        { cacheKey: "normal_item", size: 5000, lastAccessedAt: 200 },
      ],
      20000,
    );

    const entry = metadata.get("pinned_item");
    if (entry) { entry.pinned = true; metadata.set("pinned_item", entry); }

    const mgr = new EvictionManager(
      storage, metadata, emitter, plugins, 20000, null, "lru",
      { enabled: true, targetPercent: 30, intervalHours: 24 },
    );

    await mgr.runProactiveSweep();
    expect(metadata.has("pinned_item")).toBe(true);
    expect(metadata.has("normal_item")).toBe(false);
  });

  it("pinned entry still removed by TTL expiry", async () => {
    const now = Date.now();
    const { storage, metadata, emitter, plugins } = setupEvictionEnv(
      [{ cacheKey: "pinned_expired", size: 1000, lastAccessedAt: 100 }],
      100000,
    );

    const entry = metadata.get("pinned_expired");
    if (entry) {
      entry.pinned = true;
      entry.expiresAt = now - 5000;
      metadata.set("pinned_expired", entry);
    }

    const mgr = new EvictionManager(
      storage, metadata, emitter, plugins, 100000, null, "lru",
    );

    await mgr.runCleanup();
    expect(metadata.has("pinned_expired")).toBe(false);
  });

  it("unpin allows subsequent eviction", async () => {
    const { storage, metadata, emitter, plugins } = setupEvictionEnv(
      [
        { cacheKey: "was_pinned", size: 5000, lastAccessedAt: 100 },
        { cacheKey: "normal", size: 5000, lastAccessedAt: 200 },
      ],
      6000,
    );

    const entry = metadata.get("was_pinned");
    if (entry) { entry.pinned = true; metadata.set("was_pinned", entry); }

    const mgr = new EvictionManager(
      storage, metadata, emitter, plugins, 6000, null, "lru",
    );

    await mgr.runCleanup();
    expect(metadata.has("was_pinned")).toBe(true);

    // Unpin and add a new entry to push over budget again
    const e2 = metadata.get("was_pinned");
    if (e2) { e2.pinned = false; metadata.set("was_pinned", e2); }
    await storage.write("new_item", new ArrayBuffer(5000));
    metadata.set("new_item", createEntry({ cacheKey: "new_item", size: 5000, lastAccessedAt: 300 }));

    await mgr.runCleanup();
    expect(metadata.has("was_pinned")).toBe(false);
    expect(metadata.has("new_item")).toBe(true);
  });

  it("all-pinned prevents eviction even when over budget", async () => {
    const { storage, metadata, emitter, plugins } = setupEvictionEnv(
      [
        { cacheKey: "a", size: 5000, lastAccessedAt: 100 },
        { cacheKey: "b", size: 5000, lastAccessedAt: 200 },
      ],
      4000,
    );

    for (const k of ["a", "b"]) {
      const e = metadata.get(k);
      if (e) { e.pinned = true; metadata.set(k, e); }
    }

    const mgr = new EvictionManager(
      storage, metadata, emitter, plugins, 4000, null, "lru",
    );

    await mgr.runCleanup();
    expect(metadata.has("a")).toBe(true);
    expect(metadata.has("b")).toBe(true);
  });
});

// ─── ETag Revalidation + Eviction ───────────────────────────

describe("ETag-aware eviction", () => {
  it("removeExpired preserves expired entries with ETag", async () => {
    const now = Date.now();
    const { storage, metadata, emitter, plugins } = setupEvictionEnv(
      [{ cacheKey: "etag_item", size: 1000, lastAccessedAt: 100 }],
      100000,
    );

    const entry = metadata.get("etag_item");
    if (entry) {
      entry.expiresAt = now - 5000;
      entry.etag = '"abc123"';
      metadata.set("etag_item", entry);
    }

    const mgr = new EvictionManager(
      storage, metadata, emitter, plugins, 100000, null, "lru",
    );

    await mgr.removeExpired();
    expect(metadata.has("etag_item")).toBe(true);
  });

  it("removeExpired preserves expired entries with lastModified", async () => {
    const now = Date.now();
    const { storage, metadata, emitter, plugins } = setupEvictionEnv(
      [{ cacheKey: "lm_item", size: 1000, lastAccessedAt: 100 }],
      100000,
    );

    const entry = metadata.get("lm_item");
    if (entry) {
      entry.expiresAt = now - 5000;
      entry.lastModified = "Thu, 01 Jan 2026 00:00:00 GMT";
      metadata.set("lm_item", entry);
    }

    const mgr = new EvictionManager(
      storage, metadata, emitter, plugins, 100000, null, "lru",
    );

    await mgr.removeExpired();
    expect(metadata.has("lm_item")).toBe(true);
  });

  it("removeExpired still deletes expired entries without revalidation tokens", async () => {
    const now = Date.now();
    const { storage, metadata, emitter, plugins } = setupEvictionEnv(
      [{ cacheKey: "no_etag", size: 1000, lastAccessedAt: 100 }],
      100000,
    );

    const entry = metadata.get("no_etag");
    if (entry) {
      entry.expiresAt = now - 5000;
      metadata.set("no_etag", entry);
    }

    const mgr = new EvictionManager(
      storage, metadata, emitter, plugins, 100000, null, "lru",
    );

    await mgr.removeExpired();
    expect(metadata.has("no_etag")).toBe(false);
  });

  it("enforceSizeLimit evicts entries with ETags when over budget", async () => {
    const { storage, metadata, emitter, plugins } = setupEvictionEnv(
      [
        { cacheKey: "etag_big", size: 8000, lastAccessedAt: 100 },
      ],
      5000,
    );

    const entry = metadata.get("etag_big");
    if (entry) {
      entry.etag = '"big-etag"';
      metadata.set("etag_big", entry);
    }

    const mgr = new EvictionManager(
      storage, metadata, emitter, plugins, 5000, null, "lru",
    );

    await mgr.enforceSizeLimit();
    expect(metadata.has("etag_big")).toBe(false);
  });

  it("isValid returns false but does not evict expired entry with ETag", () => {
    const now = Date.now();
    const sizes: Record<string, number> = { "revalidatable": 1000 };
    const storage = createMockStorage(sizes);
    const metadata = new MetadataStore(storage);
    metadata.setEvictionPolicy(new LRUEvictionPolicy());
    const emitter = new CacheEventEmitter();
    const plugins = new PluginRunner([]);

    metadata.set("revalidatable", createEntry({
      cacheKey: "revalidatable",
      expiresAt: now - 1000,
      etag: '"keep-me"',
    }));

    const mgr = new EvictionManager(
      storage, metadata, emitter, plugins, 100000, null, "lru",
    );

    const valid = mgr.isValid("revalidatable");
    expect(valid).toBe(false);
    // Entry should still exist for revalidation
    expect(metadata.has("revalidatable")).toBe(true);
  });

  it("isValid evicts expired entry without revalidation tokens", async () => {
    const now = Date.now();
    const sizes: Record<string, number> = { "plain_expired": 1000 };
    const storage = createMockStorage(sizes);
    const metadata = new MetadataStore(storage);
    metadata.setEvictionPolicy(new LRUEvictionPolicy());
    const emitter = new CacheEventEmitter();
    const plugins = new PluginRunner([]);

    metadata.set("plain_expired", createEntry({
      cacheKey: "plain_expired",
      expiresAt: now - 1000,
    }));

    const mgr = new EvictionManager(
      storage, metadata, emitter, plugins, 100000, null, "lru",
    );

    const valid = mgr.isValid("plain_expired");
    expect(valid).toBe(false);
    // evict() is async fire-and-forget; wait for it to flush
    await new Promise((r) => setTimeout(r, 10));
    expect(metadata.has("plain_expired")).toBe(false);
  });

  it("runCleanup: expired+ETag entries survive TTL sweep but fall to size policy", async () => {
    const now = Date.now();
    const { storage, metadata, emitter, plugins } = setupEvictionEnv(
      [
        { cacheKey: "etag_expired", size: 8000, lastAccessedAt: 100 },
      ],
      5000,
    );

    const entry = metadata.get("etag_expired");
    if (entry) {
      entry.expiresAt = now - 5000;
      entry.etag = '"survives-ttl-not-size"';
      metadata.set("etag_expired", entry);
    }

    const mgr = new EvictionManager(
      storage, metadata, emitter, plugins, 5000, null, "lru",
    );

    await mgr.runCleanup();
    // Should be evicted by size policy, not by TTL sweep
    expect(metadata.has("etag_expired")).toBe(false);
  });
});

// ─── Chunk-Level Video Eviction ─────────────────────────────

describe("Chunk-level eviction (packed table, §9)", () => {
  const stubStorage = (): import("../types.js").StorageAdapter => ({
    async read() { return null; },
    async write() {},
    async delete() {},
    async exists() { return false; },
    async getSize() { return null; },
    async listCacheKeys() { return []; },
    async getTotalSize() { return 0; },
  });

  it("chunk metadata persists in the parent's packed table", async () => {
    const { MetadataStore } = await import("../metadata-store.js");
    const store = new MetadataStore(stubStorage());

    store.set("video.mp4", createEntry({
      cacheKey: "video.mp4",
      videoEvictionMode: "chunk",
      chunkType: "progressive",
      size: 0,
    }));
    store.upsertChunkMeta("video.mp4", 0, 2 * 1024 * 1024);

    const table = store.get("video.mp4")!.chunks!;
    expect(table["0-2097152"]).toBeDefined();
    expect(table["0-2097152"].offset).toBe(0);
    expect(table["0-2097152"].length).toBe(2 * 1024 * 1024);
    // Chunks are NOT separate index entries.
    expect(store.size).toBe(1);
  });

  it("getAllTopLevel sees one entry per video (chunks are not entries)", async () => {
    const { MetadataStore } = await import("../metadata-store.js");
    const store = new MetadataStore(stubStorage());

    store.set("video.mp4", createEntry({
      cacheKey: "video.mp4",
      videoEvictionMode: "chunk",
      chunkType: "progressive",
    }));
    for (let i = 0; i < 5; i++) {
      store.upsertChunkMeta("video.mp4", i * 200_000, (i + 1) * 200_000);
    }
    store.set("image.jpg", createEntry({ cacheKey: "image.jpg", size: 50_000 }));

    const topLevel = store.getAllTopLevel();
    expect(topLevel.length).toBe(2);  // video.mp4 + image.jpg
    expect(store.getTopLevelCount()).toBe(2);
  });

  it("getChunks synthesizes rows sorted by byte offset", async () => {
    const { MetadataStore } = await import("../metadata-store.js");
    const store = new MetadataStore(stubStorage());

    store.set("video.mp4", createEntry({
      cacheKey: "video.mp4",
      videoEvictionMode: "chunk",
    }));
    // Add in reverse order
    for (let i = 4; i >= 0; i--) {
      store.upsertChunkMeta("video.mp4", i * 100, (i + 1) * 100);
    }

    const chunks = store.getChunks("video.mp4");
    expect(chunks.length).toBe(5);
    for (let i = 0; i < 5; i++) {
      expect(chunks[i].chunkStart).toBe(i * 100);
      expect(chunks[i].parentCacheKey).toBe("video.mp4");
    }
  });

  it("chunk-mode eviction candidates are packed-table rows, not parents", async () => {
    const { MetadataStore } = await import("../metadata-store.js");
    const store = new MetadataStore(stubStorage());
    store.setEvictionPolicy(new LRUEvictionPolicy());

    store.set("video.mp4", createEntry({
      cacheKey: "video.mp4",
      videoEvictionMode: "chunk",
      size: 0,
      lastAccessedAt: 5000,
    }));
    for (let i = 0; i < 3; i++) {
      store.upsertChunkMeta(
        "video.mp4", i * 200_000, (i + 1) * 200_000, 1000 + i * 100,
      );
    }

    const candidates = store.getEvictionCandidates(10);
    // Should only contain chunks, not the parent
    expect(candidates.every(c => c.parentCacheKey === "video.mp4")).toBe(true);
    expect(candidates.length).toBe(3);
    // Oldest chunk first (LRU order)
    expect(candidates[0].cacheKey).toBe("video.mp4:range:0-200000");
  });

  it("pinned parent protects chunks from eviction", async () => {
    const { MetadataStore } = await import("../metadata-store.js");
    const store = new MetadataStore(stubStorage());
    store.setEvictionPolicy(new LRUEvictionPolicy());

    store.set("video.mp4", createEntry({
      cacheKey: "video.mp4",
      videoEvictionMode: "chunk",
      pinned: true,
      size: 0,
    }));
    for (let i = 0; i < 3; i++) {
      store.upsertChunkMeta("video.mp4", i * 200_000, (i + 1) * 200_000);
    }

    const candidates = store.getEvictionCandidates(10);
    // All candidates empty because parent is pinned, protecting chunks
    expect(candidates.length).toBe(0);
  });

  it("chunk writes refresh recency, visible through aggregateParent", async () => {
    const { MetadataStore } = await import("../metadata-store.js");
    const store = new MetadataStore(stubStorage());
    store.setEvictionPolicy(new LRUEvictionPolicy());

    store.set("video.mp4", createEntry({
      cacheKey: "video.mp4",
      videoEvictionMode: "chunk",
      lastAccessedAt: 1000,
    }));
    store.upsertChunkMeta("video.mp4", 0, 100, 2000);

    const agg = store.aggregateParent("video.mp4")!;
    expect(agg.lastAccessedAt).toBe(2000);
    expect(store.get("video.mp4")!.chunks!["0-100"].lastAccessedAt).toBe(2000);
  });

  it("aggregateParent computes stats from the packed table", async () => {
    const { MetadataStore } = await import("../metadata-store.js");
    const store = new MetadataStore(stubStorage());

    const parent = createEntry({
      cacheKey: "video.mp4",
      videoEvictionMode: "chunk",
      totalBytes: 10 * 1024 * 1024,
      size: 0,
    });
    parent.chunks = {};
    for (let i = 0; i < 3; i++) {
      parent.chunks[`${i}-${i + 1}`] = {
        offset: i * 2 * 1024 * 1024,
        length: 2 * 1024 * 1024,
        lastAccessedAt: 2000 + i * 1000,
        accessCount: 10 + i,
        score: 1 + i,
        createdAt: 1000,
      };
    }
    store.set("video.mp4", parent);

    const agg = store.aggregateParent("video.mp4");
    expect(agg).not.toBeNull();
    expect(agg!.size).toBe(6 * 1024 * 1024);
    expect(agg!.lastAccessedAt).toBe(4000);
    expect(agg!.accessCount).toBe(33);
    expect(agg!.score).toBeCloseTo(6.0, 1);
    expect(agg!.complete).toBe(false); // 6MB < 10MB
  });

  it("removeChunks drops the whole packed table", async () => {
    const { MetadataStore } = await import("../metadata-store.js");
    const store = new MetadataStore(stubStorage());

    store.set("video.mp4", createEntry({ cacheKey: "video.mp4", videoEvictionMode: "chunk" }));
    for (let i = 0; i < 5; i++) {
      store.upsertChunkMeta("video.mp4", i * 100, (i + 1) * 100);
    }

    expect(store.getChunks("video.mp4").length).toBe(5);
    store.removeChunks("video.mp4");
    expect(store.getChunks("video.mp4")).toEqual([]);
    expect(store.has("video.mp4")).toBe(true);
    expect(store.get("video.mp4")!.chunks).toBeUndefined();
  });
});

// ─── Multi-instance namespace isolation ─────────────────────────

describe("MetadataStore: namespace isolation", () => {
  function makeStorage() {
    const data = new Map<string, ArrayBuffer>();
    return {
      _data: data,
      async read(cacheKey: string) { return data.get(cacheKey) ?? null; },
      async write(cacheKey: string, d: ArrayBuffer) { data.set(cacheKey, d); },
      async delete(cacheKey: string) { data.delete(cacheKey); },
      async exists(cacheKey: string) { return data.has(cacheKey); },
      async getSize() { return null; },
      async listCacheKeys() { return [...data.keys()]; },
      async getTotalSize() { return 0; },
    };
  }

  it("two namespaced storage adapters isolate index data on one backend", async () => {
    const storage = makeStorage();

    // Isolation now comes from wrapping the storage with a `${ns}::` prefix
    // (design §9.2); MetadataStore itself uses the plain logical index key.
    const storeA = new MetadataStore(createNamespacedStorageAdapter(storage, "images"));
    const storeB = new MetadataStore(createNamespacedStorageAdapter(storage, "videos"));

    storeA.set("img.jpg", createEntry({ cacheKey: "img.jpg" }));
    await storeA.persist();

    storeB.set("vid.mp4", createEntry({ cacheKey: "vid.mp4" }));
    await storeB.persist();

    expect(storeA.indexKey).toBe("__meta_index__");
    expect(storeB.indexKey).toBe("__meta_index__");

    // Reload each store and confirm isolation
    const storeA2 = new MetadataStore(createNamespacedStorageAdapter(storage, "images"));
    await storeA2.load();
    expect(storeA2.has("img.jpg")).toBe(true);
    expect(storeA2.has("vid.mp4")).toBe(false);

    const storeB2 = new MetadataStore(createNamespacedStorageAdapter(storage, "videos"));
    await storeB2.load();
    expect(storeB2.has("vid.mp4")).toBe(true);
    expect(storeB2.has("img.jpg")).toBe(false);

    // Each lands at a distinct prefixed key under the shared backend.
    expect(storage._data.has("images::__meta_index__")).toBe(true);
    expect(storage._data.has("videos::__meta_index__")).toBe(true);
  });

  it("unnamed store uses the default index key", async () => {
    const storage = makeStorage();
    const store = new MetadataStore(storage);
    expect(store.indexKey).toBe("__meta_index__");

    store.set("file.txt", createEntry({ cacheKey: "file.txt" }));
    await store.persist();

    // The unprefixed key should exist in storage
    expect(storage._data.has("__meta_index__")).toBe(true);
    expect(storage._data.has("undefined::__meta_index__")).toBe(false);
  });
});
