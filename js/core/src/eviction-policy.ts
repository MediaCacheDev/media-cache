import type { CacheEntry, EvictionPolicyType, DecayPolicyConfig } from "./types.js";
import type { IndexQueryDescriptor } from "./index-storage.js";

/**
 * Eviction policy interface - determines eviction ordering and
 * maintains per-entry metrics on access.
 *
 * Implement this interface to create a custom eviction policy:
 *
 * ```ts
 * class FIFOEvictionPolicy implements EvictionPolicy {
 *   readonly type = "fifo";
 *   onAccess(entry: CacheEntry, now: number): void { entry.lastAccessedAt = now; }
 *   getEvictionCandidates(entries: CacheEntry[]): CacheEntry[] {
 *     return entries.slice().sort((a, b) => a.createdAt - b.createdAt);
 *   }
 * }
 * ```
 */
export interface EvictionPolicy {
  readonly type: string;

  /**
   * Called on every cache hit. Updates metadata fields
   * (score, accessCount, lastAccessedAt) in place.
   */
  onAccess(entry: CacheEntry, now: number): void;

  /**
   * Returns all non-expired entries sorted in eviction order
   * (first element = first to evict).
   */
  getEvictionCandidates(entries: CacheEntry[]): CacheEntry[];

  /**
   * Tier-3 query pushdown (index-storage.ts): describe this policy's eviction
   * ordering as a single-key backend sort, so a query-capable index adapter
   * can rank candidates with `WHERE … ORDER BY … LIMIT` instead of the core
   * materializing and sorting every entry in memory. Return `null` (the
   * default for custom policies) when the ordering cannot be expressed as one
   * sort key - the core then uses {@link getEvictionCandidates} as always.
   * Pushdown replaces only this ranking; {@link onAccess} bookkeeping is
   * unaffected.
   */
  queryDescriptor?(): IndexQueryDescriptor | null;
}

// ─── Constants ───────────────────────────────────────────────

const DEFAULT_HALF_LIFE_MS = 604_800_000; // 7 days
const LN2_OVER_DEFAULT_HALF_LIFE = Math.LN2 / DEFAULT_HALF_LIFE_MS;

// ─── LRU ─────────────────────────────────────────────────────

export class LRUEvictionPolicy implements EvictionPolicy {
  readonly type = "lru" as const;

  onAccess(entry: CacheEntry, now: number): void {
    const timeDelta = now - entry.lastAccessedAt;
    entry.score = entry.score * Math.exp(-LN2_OVER_DEFAULT_HALF_LIFE * timeDelta) + 1.0;
    entry.accessCount++;
    entry.lastAccessedAt = now;
  }

  getEvictionCandidates(entries: CacheEntry[]): CacheEntry[] {
    return entries.slice().sort((a, b) => a.lastAccessedAt - b.lastAccessedAt);
  }

  queryDescriptor(): IndexQueryDescriptor {
    return { orderBy: "lastAccessedAt", direction: "asc" };
  }
}

// ─── LFU ─────────────────────────────────────────────────────

export class LFUEvictionPolicy implements EvictionPolicy {
  readonly type = "lfu" as const;

  onAccess(entry: CacheEntry, now: number): void {
    const timeDelta = now - entry.lastAccessedAt;
    entry.score = entry.score * Math.exp(-LN2_OVER_DEFAULT_HALF_LIFE * timeDelta) + 1.0;
    entry.accessCount++;
    entry.lastAccessedAt = now;
  }

  getEvictionCandidates(entries: CacheEntry[]): CacheEntry[] {
    return entries.slice().sort((a, b) => a.accessCount - b.accessCount);
  }

  queryDescriptor(): IndexQueryDescriptor {
    return { orderBy: "accessCount", direction: "asc" };
  }
}

// ─── Decay ───────────────────────────────────────────────────

export class DecayEvictionPolicy implements EvictionPolicy {
  readonly type = "decay" as const;
  private lambda: number;
  private sizeWeight: number;
  private ageWeight: number;

  constructor(config: DecayPolicyConfig = {}) {
    const halfLife = config.decayHalfLifeMs ?? DEFAULT_HALF_LIFE_MS;
    this.lambda = Math.LN2 / halfLife;
    this.sizeWeight = config.sizeWeight ?? 0;
    this.ageWeight = config.ageWeight ?? 0;
  }

  onAccess(entry: CacheEntry, now: number): void {
    const timeDelta = now - entry.lastAccessedAt;
    const decayFactor = Math.exp(-this.lambda * timeDelta);
    entry.score = entry.score * decayFactor + 1.0;
    entry.accessCount++;
    entry.lastAccessedAt = now;
  }

  getEvictionCandidates(entries: CacheEntry[]): CacheEntry[] {
    const now = Date.now();
    return entries.slice().sort(
      (a, b) => this.effectiveScore(a, now) - this.effectiveScore(b, now)
    );
  }

  /**
   * Pushdownable iff the score is pure recency/frequency: ranking by
   * `effectiveScore = score · e^(−λ·(now − lastAccessedAt))` is
   * order-equivalent to ranking by `ln(score) + λ·lastAccessedAt` (the common
   * `e^(−λ·now)` factor cancels; `score <= 0` sorts first). The size/age
   * weight multipliers make the ordering multi-term, so those configs fall
   * back to in-memory ranking.
   */
  queryDescriptor(): IndexQueryDescriptor | null {
    if (this.sizeWeight !== 0 || this.ageWeight !== 0) return null;
    return {
      orderBy: "decayRank",
      direction: "asc",
      params: { lambda: this.lambda },
    };
  }

  private effectiveScore(entry: CacheEntry, now: number): number {
    const timeDelta = now - entry.lastAccessedAt;
    let score = entry.score * Math.exp(-this.lambda * timeDelta);

    if (this.sizeWeight !== 0) {
      const sizeMB = entry.size / (1024 * 1024);
      score *= Math.exp(this.sizeWeight * sizeMB);
    }

    if (this.ageWeight !== 0) {
      const ageDays = (now - entry.createdAt) / 86_400_000;
      score *= Math.exp(this.ageWeight * ageDays);
    }

    return score;
  }
}

// ─── Factory ─────────────────────────────────────────────────

export function createEvictionPolicy(
  type: EvictionPolicyType = "decay",
  decayConfig?: DecayPolicyConfig
): EvictionPolicy {
  switch (type) {
    case "lru":
      return new LRUEvictionPolicy();
    case "lfu":
      return new LFUEvictionPolicy();
    case "decay":
      return new DecayEvictionPolicy(decayConfig);
    default:
      return new DecayEvictionPolicy(decayConfig);
  }
}
