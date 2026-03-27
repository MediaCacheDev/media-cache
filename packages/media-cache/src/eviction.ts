import type { StorageAdapter, EvictionPolicyType } from "./types.js";
import type { MetadataStore } from "./metadata-store.js";
import type { CacheEventEmitter } from "./event-emitter.js";
import type { PluginRunner } from "./plugin-runner.js";
import { createNamespacedLogger } from "./log.js";

const log = createNamespacedLogger("eviction");

/**
 * Eviction manager — handles policy-based eviction, TTL expiry, and size-based cleanup.
 * The Great Forgetting is not chaos; it is governed by policy.
 */
export class EvictionManager {
  private cleanupTimer: ReturnType<typeof setInterval> | null = null;
  private policyType: EvictionPolicyType;

  constructor(
    private storage: StorageAdapter,
    private metadata: MetadataStore,
    private emitter: CacheEventEmitter,
    private plugins: PluginRunner,
    private maxCacheSize: number | null,
    private cleanupInterval: number | null,
    policyType: EvictionPolicyType = "decay"
  ) {
    this.policyType = policyType;
  }

  start(): void {
    if (this.cleanupInterval && this.cleanupInterval > 0) {
      this.cleanupTimer = setInterval(
        () => void this.runCleanup(),
        this.cleanupInterval * 1000
      );
    }
  }

  stop(): void {
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = null;
    }
  }

  /**
   * Run a full cleanup cycle: remove expired entries, then enforce size limit.
   */
  async runCleanup(): Promise<void> {
    await this.removeExpired();
    await this.enforceSizeLimit();
  }

  /**
   * Remove all entries past their TTL.
   */
  async removeExpired(): Promise<void> {
    const now = Date.now();
    const expired = this.metadata.getExpired(now);

    for (const entry of expired) {
      await this.evict(entry.key, "ttl");
    }
  }

  /**
   * Enforce the maximum cache size by evicting entries per the configured policy.
   */
  async enforceSizeLimit(): Promise<void> {
    if (this.maxCacheSize === null) return;

    let totalSize = await this.storage.getTotalSize();

    while (totalSize > this.maxCacheSize) {
      const candidates = this.metadata.getEvictionCandidates(1);
      if (candidates.length === 0) break;

      const entry = candidates[0];
      const entrySize = entry.size;

      const allowed = await this.plugins.runCacheWillEvict(
        entry.url,
        entry.key,
        {}
      );
      if (!allowed) break;

      await this.evict(entry.key, this.policyType);
      totalSize -= entrySize;
    }
  }

  /**
   * Evict a single entry by key.
   */
  async evict(
    key: string,
    reason: "lru" | "lfu" | "decay" | "ttl" | "size" | "manual"
  ): Promise<void> {
    const entry = this.metadata.get(key);
    const freedBytes = entry?.size ?? 0;

    await this.storage.delete(key);
    this.metadata.delete(key);
    await this.metadata.persist();

    await this.plugins.runCacheDidEvict("", key, {});

    this.emitter.emit({
      type: "cacheEvicted",
      timestamp: Date.now(),
      key,
      reason,
      freedBytes,
    });
  }

  /**
   * Check a single entry on access — evict if expired.
   * Returns true if the entry is still valid.
   */
  isValid(key: string): boolean {
    const entry = this.metadata.get(key);
    if (!entry) return false;
    if (entry.expiresAt !== null && Date.now() >= entry.expiresAt) {
      // Lazy eviction on access
      void this.evict(key, "ttl");
      return false;
    }
    return !entry.stale;
  }
}
