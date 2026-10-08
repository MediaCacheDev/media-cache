/**
 * Tier-3 query pushdown (tier3-query-pushdown-design.md) - a query-capable
 * index adapter ranks eviction candidates with its own backend query instead
 * of the core materializing + sorting every entry in memory.
 *
 * Contract pinned here:
 * - pushdown replaces ONLY the ranking; onAccess bookkeeping is untouched
 * - dirty keys are flushed to the backend BEFORE each query (freshness §2.4)
 * - keys resolve against the authoritative in-memory map; raced deletes/pins
 *   and the non-pushable isProtected predicate are post-filtered (§2.5/§2.6)
 * - chunk-granularity parents / null descriptor / adapter throw → in-memory
 *   fallback (§6 fallback matrix)
 */
import { describe, it, expect, vi } from "vitest";
import { MetadataStore } from "../metadata-store.js";
import type {
  IndexAdapter,
  IndexCapabilities,
  IndexQueryDescriptor,
  IndexEvictionFilters,
} from "../index-storage.js";
import {
  LRUEvictionPolicy,
  LFUEvictionPolicy,
  DecayEvictionPolicy,
  type EvictionPolicy,
} from "../eviction-policy.js";
import { EvictionManager } from "../eviction.js";
import { CacheEventEmitter } from "../event-emitter.js";
import { PluginRunner } from "../plugin-runner.js";
import type { CacheEntry, StorageAdapter } from "../types.js";

// ─── Fakes ───────────────────────────────────────────────────

/**
 * Tier-1 + tier-3 index adapter over an in-process map - ranks like a real
 * SQL backend would: WHERE pinned = 0 ORDER BY <field> LIMIT <count>.
 */
class QueryIndexAdapter implements IndexAdapter {
  readonly capabilities: IndexCapabilities = {
    granularEntries: true,
    granularChunks: false,
    query: true,
    append: false,
    atomic: false,
  };
  blobs = new Map<string, string>();
  entries = new Map<string, CacheEntry>();
  /** Recorded (descriptor, count) per evictionCandidates call. */
  queryCalls: Array<{ descriptor: IndexQueryDescriptor; count: number }> = [];
  /** Keys prepended to every result (simulates raced/backend-stale rows). */
  injectCacheKeys: string[] = [];
  /** When true, skip the pinned filter (simulates a raced pin). */
  ignorePinnedFilter = false;
  /** When set, evictionCandidates throws. */
  failQueries = false;

  async getBlob(k: string) { return this.blobs.get(k) ?? null; }
  async setBlob(k: string, v: string) { this.blobs.set(k, v); }
  async deleteBlob(k: string) { this.blobs.delete(k); }
  async getEntry(k: string) { return this.entries.get(k) ?? null; }
  async putEntry(e: CacheEntry) { this.entries.set(e.cacheKey, structuredClone(e)); }
  async deleteEntry(k: string) { this.entries.delete(k); }
  async *iterate() { for (const e of this.entries.values()) yield structuredClone(e); }

  async evictionCandidates(
    _policy: EvictionPolicy,
    descriptor: IndexQueryDescriptor,
    count: number,
    filters: IndexEvictionFilters,
  ): Promise<string[]> {
    if (this.failQueries) throw new Error("backend query failed");
    this.queryCalls.push({ descriptor, count });

    const rows = [...this.entries.values()].filter(
      (e) => this.ignorePinnedFilter || !filters.excludePinned || !e.pinned,
    );
    const rank = (e: CacheEntry): number => {
      if (descriptor.orderBy === "decayRank") {
        const lambda = descriptor.params?.lambda ?? 0;
        return e.score <= 0
          ? -Number.MAX_VALUE
          : Math.log(e.score) + lambda * e.lastAccessedAt;
      }
      return e[descriptor.orderBy as keyof CacheEntry] as number;
    };
    rows.sort((a, b) =>
      descriptor.direction === "asc" ? rank(a) - rank(b) : rank(b) - rank(a),
    );
    return [...this.injectCacheKeys, ...rows.map((r) => r.cacheKey)].slice(0, count);
  }
}

function createMockStorage(sizes: Record<string, number> = {}): StorageAdapter {
  const store = new Map<string, ArrayBuffer>();
  for (const [cacheKey, size] of Object.entries(sizes)) {
    store.set(cacheKey, new ArrayBuffer(size));
  }
  return {
    async read(cacheKey) { return store.get(cacheKey) ?? null; },
    async write(cacheKey, data) { store.set(cacheKey, data); },
    async delete(cacheKey) { store.delete(cacheKey); },
    async exists(cacheKey) { return store.has(cacheKey); },
    async getSize(cacheKey) { return store.get(cacheKey)?.byteLength ?? null; },
    async listCacheKeys() { return Array.from(store.keys()); },
    async getTotalSize() {
      let total = 0;
      for (const v of store.values()) total += v.byteLength;
      return total;
    },
  };
}

function makeEntry(cacheKey: string, overrides: Partial<CacheEntry> = {}): CacheEntry {
  return {
    cacheKey,
    url: `https://cdn.test/${cacheKey}`,
    filename: cacheKey,
    size: 100,
    contentType: null,
    etag: null,
    lastModified: null,
    createdAt: Date.now(),
    lastAccessedAt: Date.now(),
    expiresAt: null,
    ttl: null,
    strategy: "cache-first",
    tags: [],
    version: null,
    storedHash: null,
    headers: {},
    bytesReceived: 100,
    totalBytes: null,
    complete: true,
    stale: false,
    signedUrlExpiresAt: null,
    swrExpiresAt: null,
    score: 1.0,
    accessCount: 1,
    pinned: false,
    ...overrides,
  };
}

/** Cache with N 100-byte entries, LRU-aged oldest-first (a < b < c …). */
function setup(
  cacheKeys: string[],
  opts: {
    adapter?: QueryIndexAdapter;
    policy?: EvictionPolicy;
    maxSizeBytes?: number;
    entryOverrides?: (cacheKey: string, i: number) => Partial<CacheEntry>;
  } = {},
) {
  const adapter = opts.adapter ?? new QueryIndexAdapter();
  const sizes: Record<string, number> = {};
  for (const k of cacheKeys) sizes[k] = 100;
  const storage = createMockStorage(sizes);
  const metadata = new MetadataStore(storage, adapter);
  metadata.setEvictionPolicy(opts.policy ?? new LRUEvictionPolicy());
  const base = Date.now() - 1_000_000;
  cacheKeys.forEach((k, i) => {
    metadata.set(k, makeEntry(k, {
      lastAccessedAt: base + i * 1000,
      accessCount: i + 1,
      ...(opts.entryOverrides?.(k, i) ?? {}),
    }));
  });
  const emitter = new CacheEventEmitter();
  const plugins = new PluginRunner([]);
  const manager = new EvictionManager(
    storage, metadata, emitter, plugins,
    opts.maxSizeBytes ?? 250, // 5×100B over a 250B budget → evict 3
    null, (opts.policy ?? new LRUEvictionPolicy()).type,
  );
  return { adapter, storage, metadata, emitter, plugins, manager };
}

// ─── The query path ──────────────────────────────────────────

describe("tier-3 pushdown - happy path", () => {
  it("eligible cache ranks via the backend, not the in-memory sort", async () => {
    const { adapter, metadata, manager } = setup(["a", "b", "c", "d", "e"]);
    const inMemory = vi.spyOn(metadata, "getEvictionCandidates");

    await manager.enforceSizeLimit();

    expect(adapter.queryCalls.length).toBeGreaterThan(0);
    expect(inMemory).not.toHaveBeenCalled();
  });

  it("evicts in backend order until the target is met", async () => {
    const { metadata, storage, manager } = setup(["a", "b", "c", "d", "e"]);

    await manager.enforceSizeLimit();

    // LRU: oldest three (a, b, c) evicted; d, e survive at 200B ≤ 250B.
    expect(metadata.has("a")).toBe(false);
    expect(metadata.has("b")).toBe(false);
    expect(metadata.has("c")).toBe(false);
    expect(metadata.has("d")).toBe(true);
    expect(metadata.has("e")).toBe(true);
    expect(await storage.getTotalSize()).toBe(200);
  });

  it("flushes dirty keys to the backend BEFORE querying (freshness §2.4)", async () => {
    const adapter = new QueryIndexAdapter();
    const order: string[] = [];
    const origPut = adapter.putEntry.bind(adapter);
    adapter.putEntry = async (e) => { order.push(`put:${e.cacheKey}`); await origPut(e); };
    const origQuery = adapter.evictionCandidates.bind(adapter);
    adapter.evictionCandidates = async (...args) => {
      order.push("query");
      return origQuery(...args);
    };

    const { metadata } = setup(["a", "b"], { adapter, maxSizeBytes: 1000 });
    // Entries were set() (dirty) and never flushed - the query must see them.
    const result = await metadata.getEvictionCandidatesViaQuery(2);

    expect(result?.map((e) => e.cacheKey)).toEqual(["a", "b"]);
    const queryIdx = order.indexOf("query");
    expect(order.slice(0, queryIdx)).toEqual(
      expect.arrayContaining(["put:a", "put:b"]),
    );
  });

  it("passes the policy's descriptor through to the adapter", async () => {
    const { adapter, metadata } = setup(["a", "b"], {
      policy: new LFUEvictionPolicy(),
      maxSizeBytes: 1000,
    });
    await metadata.getEvictionCandidatesViaQuery(1);
    expect(adapter.queryCalls[0].descriptor).toEqual({
      orderBy: "accessCount",
      direction: "asc",
    });
  });
});

// ─── Post-filtering (non-pushable state) ─────────────────────

describe("tier-3 pushdown - host-side re-checks", () => {
  it("skips keys the backend returned that no longer exist (raced delete)", async () => {
    const adapter = new QueryIndexAdapter();
    adapter.injectCacheKeys = ["ghost-key"];
    const { metadata } = setup(["a", "b"], { adapter, maxSizeBytes: 1000 });

    const result = await metadata.getEvictionCandidatesViaQuery(2);
    expect(result?.map((e) => e.cacheKey)).toEqual(["a", "b"]);
  });

  it("re-checks pinned even when the backend fails to filter it (raced pin)", async () => {
    const adapter = new QueryIndexAdapter();
    adapter.ignorePinnedFilter = true;
    const { metadata } = setup(["a", "b", "c"], {
      adapter,
      maxSizeBytes: 1000,
      entryOverrides: (k) => (k === "a" ? { pinned: true } : {}),
    });

    const result = await metadata.getEvictionCandidatesViaQuery(3);
    expect(result?.map((e) => e.cacheKey)).toEqual(["b", "c"]);
  });

  it("filters isProtected keys; a fully-protected page falls back for the round", async () => {
    const { adapter, metadata, manager } = setup(["a", "b"], { maxSizeBytes: 0 });
    manager.setProtectedKeyPredicate(() => true); // everything in flight
    const inMemory = vi.spyOn(metadata, "getEvictionCandidates");

    await manager.enforceSizeLimit();

    // Query ran, produced nothing usable → in-memory fallback consulted →
    // it too returns nothing (all protected) → nothing evicted, no hang.
    expect(adapter.queryCalls.length).toBeGreaterThan(0);
    expect(inMemory).toHaveBeenCalled();
    expect(metadata.has("a")).toBe(true);
    expect(metadata.has("b")).toBe(true);
  });
});

// ─── Fallback matrix ─────────────────────────────────────────

describe("tier-3 pushdown - fallbacks", () => {
  it("chunk-granularity parent present → adapter never queried", async () => {
    const { adapter, metadata, manager } = setup(["a", "b", "c"], {
      entryOverrides: (k) =>
        k === "c" ? { videoEvictionMode: "chunk", chunks: {} } : {},
    });

    await manager.enforceSizeLimit();
    expect(adapter.queryCalls.length).toBe(0);
  });

  it("policy without queryDescriptor → adapter never queried", async () => {
    const custom: EvictionPolicy = {
      type: "fifo",
      onAccess(entry, now) { entry.lastAccessedAt = now; },
      getEvictionCandidates(entries) {
        return entries.slice().sort((a, b) => a.createdAt - b.createdAt);
      },
    };
    const { adapter, manager, metadata } = setup(["a", "b", "c", "d", "e"], {
      policy: custom,
    });

    await manager.enforceSizeLimit();
    expect(adapter.queryCalls.length).toBe(0);
    // …but eviction itself still worked through the in-memory path.
    expect(metadata.getAll().length).toBeLessThan(5);
  });

  it("decay with size/age weights → null descriptor → in-memory path", async () => {
    expect(new DecayEvictionPolicy({ sizeWeight: 0.5 }).queryDescriptor()).toBeNull();
    expect(new DecayEvictionPolicy({ ageWeight: 0.1 }).queryDescriptor()).toBeNull();
    const plain = new DecayEvictionPolicy().queryDescriptor();
    expect(plain?.orderBy).toBe("decayRank");
    expect(plain?.params?.lambda).toBeGreaterThan(0);
  });

  it("adapter throw disables pushdown for the store (fail-safe latch)", async () => {
    const adapter = new QueryIndexAdapter();
    adapter.failQueries = true;
    const { metadata, manager } = setup(["a", "b", "c", "d", "e"], { adapter });
    const inMemory = vi.spyOn(metadata, "getEvictionCandidates");

    await manager.enforceSizeLimit();

    // Fallback evicted down to budget despite the broken backend…
    expect(inMemory).toHaveBeenCalled();
    expect(metadata.getAll().length).toBe(2);

    // …and the latch prevents any further query attempts.
    adapter.failQueries = false;
    const again = await metadata.getEvictionCandidatesViaQuery(1);
    expect(again).toBeNull();
    expect(adapter.queryCalls.length).toBe(0);
  });

  it("blob-tier adapter (query: false) is never queried", async () => {
    const adapter = new QueryIndexAdapter();
    (adapter.capabilities as IndexCapabilities).query = false;
    const { metadata } = setup(["a"], { adapter, maxSizeBytes: 1000 });

    expect(await metadata.getEvictionCandidatesViaQuery(1)).toBeNull();
    expect(adapter.queryCalls.length).toBe(0);
  });
});

// ─── Built-in descriptors ────────────────────────────────────

describe("queryDescriptor shapes", () => {
  it("LRU orders by lastAccessedAt ascending", () => {
    expect(new LRUEvictionPolicy().queryDescriptor()).toEqual({
      orderBy: "lastAccessedAt",
      direction: "asc",
    });
  });

  it("LFU orders by accessCount ascending", () => {
    expect(new LFUEvictionPolicy().queryDescriptor()).toEqual({
      orderBy: "accessCount",
      direction: "asc",
    });
  });
});

// ─── Decay-rank equivalence (the log-domain identity) ────────

describe("decayRank ≡ effectiveScore ordering", () => {
  it("ln(score) + λ·lastAccessedAt ranks identically to the in-memory decay sort", () => {
    const halfLife = 604_800_000;
    const lambda = Math.LN2 / halfLife;
    const policy = new DecayEvictionPolicy({ decayHalfLifeMs: halfLife });
    const now = Date.now();

    // Deterministic pseudo-random spread, including score-0 seeds.
    let seed = 42;
    const rand = () => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed / 2147483648;
    };
    const entries: CacheEntry[] = Array.from({ length: 200 }, (_, i) =>
      makeEntry(`e${i}`, {
        score: i % 17 === 0 ? 0 : rand() * 50,
        lastAccessedAt: now - Math.floor(rand() * 90 * 86_400_000),
      }),
    );

    const inMemoryOrder = policy
      .getEvictionCandidates(entries)
      .map((e) => e.cacheKey);

    const rankOrder = entries
      .slice()
      .sort((a, b) => {
        const rank = (e: CacheEntry) =>
          e.score <= 0
            ? -Number.MAX_VALUE
            : Math.log(e.score) + lambda * e.lastAccessedAt;
        return rank(a) - rank(b);
      })
      .map((e) => e.cacheKey);

    // Zero-score entries are mutually tied in both orderings; compare the
    // rank sequences as sets per position group instead of raw arrays.
    const zeroCacheKeys = new Set(
      entries.filter((e) => e.score <= 0).map((e) => e.cacheKey),
    );
    const nonZeroInMemory = inMemoryOrder.filter((k) => !zeroCacheKeys.has(k));
    const nonZeroRank = rankOrder.filter((k) => !zeroCacheKeys.has(k));
    expect(nonZeroRank).toEqual(nonZeroInMemory);
    // And every zero-score entry precedes every non-zero entry in both.
    const firstNonZero = inMemoryOrder.findIndex((k) => !zeroCacheKeys.has(k));
    expect(
      inMemoryOrder.slice(0, firstNonZero).every((k) => zeroCacheKeys.has(k)),
    ).toBe(true);
    expect(firstNonZero).toBe(zeroCacheKeys.size);
  });
});
