/**
 * Index storage — the metadata index's own adapter, separate from the binary
 * data `StorageAdapter` (design §9.4).
 *
 * Backends differ wildly in how cheaply they persist the index: a blob store
 * (Cache API / any KV) can only replace a whole value, while a record store
 * (IndexedDB / SQLite / Redis) can touch one entry/chunk in place. Rather than
 * forcing one shape, the adapter declares its `capabilities` and the core picks
 * the right persistence strategy (whole-blob coalesced write-back vs per-record
 * write-through). Custom adapters implement only the mandatory tier-0 blob
 * methods and work everywhere; declaring higher tiers unlocks granular paths.
 */
import type { CacheEntry, ChunkMeta } from "./types.js";
import type { EvictionPolicy } from "./eviction-policy.js";

/**
 * Declared, explicit capability flags (no duck-typing). The core reads these to
 * choose a persistence/eviction strategy; every flag defaults to the safe,
 * blob-tier-only behaviour when false.
 */
export interface IndexCapabilities {
  /** Tier 1: per-entry get/put/delete + iterate (one record per cache key). */
  granularEntries: boolean;
  /** Tier 2: per-chunk put/delete keyed by `[parentKey, chunkId]`. */
  granularChunks: boolean;
  /** Tier 3: eviction candidates computed by the backend (query pushdown). */
  query: boolean;
  /** Random-access / append (OPFS / file) for delta logs. */
  append: boolean;
  /** Native atomic counters (Redis HINCRBY, SQLite `x=x+1`) for shared stats. */
  atomic: boolean;
}

/** All-false capabilities — the default for a pure blob/KV backend. */
export const BLOB_ONLY_CAPABILITIES: IndexCapabilities = {
  granularEntries: false,
  granularChunks: false,
  query: false,
  append: false,
  atomic: false,
};

/**
 * How a policy wants the backend to rank eviction candidates when (and only
 * when) `capabilities.query` is set. `null` (or an absent descriptor) forces the
 * in-memory policy path. Used by the optional tier-3 pushdown (design §9.4).
 */
export interface IndexQueryDescriptor {
  /**
   * Entry field the backend should order by (e.g. `lastAccessedAt`,
   * `accessCount`), or a **derived** name the adapter computes from entry
   * fields. The one contracted derived name is `decayRank` =
   * `ln(score) + lambda * lastAccessedAt` (ascending) — the log-domain
   * equivalent of the decay policy's effective score (entries with
   * `score <= 0` sort first). Adapters that don't recognise an `orderBy`
   * must return an empty list so the core falls back to in-memory ranking.
   */
  orderBy: keyof CacheEntry | string;
  /** Ascending puts the least-valuable (first-to-evict) entries first. */
  direction: "asc" | "desc";
  /** Numeric inputs a derived `orderBy` needs (e.g. `decayRank`'s `lambda`). */
  params?: Record<string, number>;
}

/** Filters every eviction query must honour. */
export interface IndexEvictionFilters {
  excludePinned: boolean;
  notExpired: boolean;
  granularity?: string;
}

/**
 * The index adapter: a narrow mandatory base (tier 0) plus optional capability
 * tiers. The core never assumes more than tier 0, so a K:V store and a
 * record/file store both "just work", each getting the right shape.
 */
export interface IndexAdapter {
  /** Explicit source of truth for which tiers are implemented. */
  readonly capabilities: IndexCapabilities;

  // ── Tier 0 — MANDATORY (blob). LCD: Cache API / any KV satisfies it. ──
  getBlob(key: string): Promise<string | null>;
  setBlob(key: string, value: string): Promise<void>;
  deleteBlob(key: string): Promise<void>;

  // ── Tier 1 — iff capabilities.granularEntries ──
  getEntry?(key: string): Promise<CacheEntry | null>;
  putEntry?(entry: CacheEntry): Promise<void>;
  deleteEntry?(key: string): Promise<void>;
  iterate?(): AsyncIterable<CacheEntry>;

  // ── Tier 2 — iff capabilities.granularChunks ──
  putChunk?(parentKey: string, chunkId: string, meta: ChunkMeta): Promise<void>;
  deleteChunk?(parentKey: string, chunkId: string): Promise<void>;
  getChunks?(parentKey: string): Promise<Record<string, ChunkMeta>>;

  // ── Tier 3 — iff capabilities.query ──
  evictionCandidates?(
    policy: EvictionPolicy,
    descriptor: IndexQueryDescriptor,
    count: number,
    filters: IndexEvictionFilters,
  ): Promise<string[]>;
}

/**
 * In-memory index adapter — default, non-persistent. Suitable for testing or
 * ephemeral caches. Blob-tier only; the core keeps its own authoritative `Map`.
 */
export class MemoryIndexAdapter implements IndexAdapter {
  readonly capabilities = BLOB_ONLY_CAPABILITIES;
  private store = new Map<string, string>();

  async getBlob(key: string): Promise<string | null> {
    return this.store.get(key) ?? null;
  }

  async setBlob(key: string, value: string): Promise<void> {
    this.store.set(key, value);
  }

  async deleteBlob(key: string): Promise<void> {
    this.store.delete(key);
  }
}

/**
 * Granular in-memory index adapter — what {@link MemoryStorageAdapter} hands
 * back from `createIndexAdapter()`, and therefore the default index wherever no
 * persistent backend is configured (Node, tests, any runtime without the Cache
 * API).
 *
 * Distinct from {@link MemoryIndexAdapter}, which is blob-tier: that one is
 * still the right choice when you *want* to exercise the blob path. The point
 * of this one is that a blob-tier index over memory storage re-serialises the
 * entire index to a JSON string on every flush — an O(entries) cost per touched
 * entry, paid to produce a string that no one will ever read back, because a
 * memory cache has no next process to load it.
 */
export class GranularMemoryIndexAdapter implements IndexAdapter {
  readonly capabilities: IndexCapabilities = {
    granularEntries: true,
    granularChunks: true,
    query: false,
    append: false,
    atomic: false,
  };

  private blobs = new Map<string, string>();
  private entries = new Map<string, CacheEntry>();
  private chunks = new Map<string, Map<string, ChunkMeta>>();

  async getBlob(key: string): Promise<string | null> {
    return this.blobs.get(key) ?? null;
  }

  async setBlob(key: string, value: string): Promise<void> {
    this.blobs.set(key, value);
  }

  async deleteBlob(key: string): Promise<void> {
    this.blobs.delete(key);
  }

  async getEntry(key: string): Promise<CacheEntry | null> {
    const entry = this.entries.get(key);
    // Copy on the way out: the core mutates entries in place, and a shared
    // reference would let it edit "persisted" state without a write.
    return entry ? { ...entry } : null;
  }

  async putEntry(entry: CacheEntry): Promise<void> {
    this.entries.set(entry.key, { ...entry });
  }

  async deleteEntry(key: string): Promise<void> {
    this.entries.delete(key);
  }

  async *iterate(): AsyncIterable<CacheEntry> {
    for (const entry of [...this.entries.values()]) yield { ...entry };
  }

  async putChunk(parentKey: string, chunkId: string, meta: ChunkMeta): Promise<void> {
    let table = this.chunks.get(parentKey);
    if (!table) {
      table = new Map();
      this.chunks.set(parentKey, table);
    }
    table.set(chunkId, { ...meta });
  }

  async deleteChunk(parentKey: string, chunkId: string): Promise<void> {
    const table = this.chunks.get(parentKey);
    if (!table) return;
    table.delete(chunkId);
    if (table.size === 0) this.chunks.delete(parentKey);
  }

  async getChunks(parentKey: string): Promise<Record<string, ChunkMeta>> {
    const table = this.chunks.get(parentKey);
    if (!table) return {};
    return Object.fromEntries([...table].map(([id, meta]) => [id, { ...meta }]));
  }
}

/** Minimal binary surface the blob-tier wrapper needs from a StorageAdapter. */
interface BlobBackingStore {
  read(key: string): Promise<ArrayBuffer | null>;
  write(key: string, data: ArrayBuffer): Promise<void>;
  delete(key: string): Promise<void>;
}

/**
 * Wraps a binary StorageAdapter to serve as a blob-tier IndexAdapter — the
 * default when no `indexStorage` is configured, so today's data adapters back a
 * blob-tier index for free (design §9.4).
 */
export class StorageBackedIndexAdapter implements IndexAdapter {
  readonly capabilities = BLOB_ONLY_CAPABILITIES;

  constructor(private storage: BlobBackingStore) {}

  async getBlob(key: string): Promise<string | null> {
    const data = await this.storage.read(key);
    if (!data) return null;
    return new TextDecoder().decode(data);
  }

  async setBlob(key: string, value: string): Promise<void> {
    const data = new TextEncoder().encode(value).buffer as ArrayBuffer;
    await this.storage.write(key, data);
  }

  async deleteBlob(key: string): Promise<void> {
    await this.storage.delete(key);
  }
}
