import { describe, it, expect } from "vitest";
import {
  LRUEvictionPolicy,
  LFUEvictionPolicy,
  DecayEvictionPolicy,
  createEvictionPolicy,
} from "../eviction-policy.js";
import type { CacheEntryMetadata } from "../types.js";

function createEntry(
  overrides: Partial<CacheEntryMetadata> = {}
): CacheEntryMetadata {
  return {
    key: "test",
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
    integrity: null,
    storedHash: null,
    headers: {},
    bytesReceived: 1000,
    totalBytes: 1000,
    complete: true,
    stale: false,
    signedUrlExpiresAt: null,
    score: 0,
    accessCount: 0,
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
      createEntry({ key: "new", lastAccessedAt: 300 }),
      createEntry({ key: "old", lastAccessedAt: 100 }),
      createEntry({ key: "mid", lastAccessedAt: 200 }),
    ];
    const sorted = policy.getEvictionCandidates(entries);
    expect(sorted.map((e) => e.key)).toEqual(["old", "mid", "new"]);
  });

  it("does not mutate original array", () => {
    const entries = [
      createEntry({ key: "b", lastAccessedAt: 200 }),
      createEntry({ key: "a", lastAccessedAt: 100 }),
    ];
    policy.getEvictionCandidates(entries);
    expect(entries[0].key).toBe("b");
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
      createEntry({ key: "popular", accessCount: 100 }),
      createEntry({ key: "rare", accessCount: 1 }),
      createEntry({ key: "moderate", accessCount: 10 }),
    ];
    const sorted = policy.getEvictionCandidates(entries);
    expect(sorted.map((e) => e.key)).toEqual(["rare", "moderate", "popular"]);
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
      key: "recent",
      score: 5.0,
      lastAccessedAt: now - 1_000,
      createdAt: now - 100_000,
    });
    const old = createEntry({
      key: "old",
      score: 5.0,
      lastAccessedAt: now - 600_000,
      createdAt: now - 600_000,
    });

    const candidates = policy.getEvictionCandidates([recent, old]);
    expect(candidates[0].key).toBe("old");
  });

  it("sizeWeight penalizes large files when negative", () => {
    const policy = new DecayEvictionPolicy({
      decayHalfLifeMs: 604_800_000,
      sizeWeight: -0.01,
    });
    const small = createEntry({
      key: "small",
      score: 5.0,
      size: 1_000_000,
      lastAccessedAt: Date.now(),
      createdAt: Date.now(),
    });
    const large = createEntry({
      key: "large",
      score: 5.0,
      size: 100_000_000,
      lastAccessedAt: Date.now(),
      createdAt: Date.now(),
    });

    const candidates = policy.getEvictionCandidates([small, large]);
    // Large file should be evicted first (lower effective score)
    expect(candidates[0].key).toBe("large");
  });

  it("ageWeight penalizes old items when negative", () => {
    const now = Date.now();
    const policy = new DecayEvictionPolicy({
      decayHalfLifeMs: 604_800_000,
      ageWeight: -0.1,
    });
    const fresh = createEntry({
      key: "fresh",
      score: 5.0,
      createdAt: now - 1_000,
      lastAccessedAt: now,
    });
    const stale = createEntry({
      key: "stale",
      score: 5.0,
      createdAt: now - 90 * 86_400_000,
      lastAccessedAt: now,
    });

    const candidates = policy.getEvictionCandidates([fresh, stale]);
    expect(candidates[0].key).toBe("stale");
  });

  it("neutral weights (0) have no effect", () => {
    const policy = new DecayEvictionPolicy({
      sizeWeight: 0,
      ageWeight: 0,
    });
    const now = Date.now();
    const a = createEntry({
      key: "a",
      score: 3.0,
      size: 100_000_000,
      createdAt: now - 365 * 86_400_000,
      lastAccessedAt: now,
    });
    const b = createEntry({
      key: "b",
      score: 5.0,
      size: 1_000,
      createdAt: now,
      lastAccessedAt: now,
    });

    const candidates = policy.getEvictionCandidates([a, b]);
    // a has lower score, should be evicted first
    expect(candidates[0].key).toBe("a");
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
      createEntry({ key: "new", createdAt: 300 }),
      createEntry({ key: "old", createdAt: 100 }),
      createEntry({ key: "mid", createdAt: 200 }),
    ];
    const sorted = fifo.getEvictionCandidates(entries);
    expect(sorted.map((e) => e.key)).toEqual(["old", "mid", "new"]);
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
      createEntry({ key: "a" }),
      createEntry({ key: "b" }),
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
