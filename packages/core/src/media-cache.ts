import type {
  CacheEvent,
  CacheEventListener,
  CacheEventType,
  CacheMetrics,
  CacheRequestOptions,
  CacheResult,
  CacheStats,
  DownloadHandle,
  InvalidationMode,
  MediaCache,
  MediaCacheConfig,
  QueueState,
} from "./types.js";
import { CacheEventEmitter } from "./event-emitter.js";
import { MetadataStore } from "./metadata-store.js";
import { PluginRunner } from "./plugin-runner.js";
import { DownloadQueue } from "./queue.js";
import { EvictionManager } from "./eviction.js";
import { resolveWithStrategy } from "./strategies.js";
import { resolveCacheKey } from "./cache-key.js";
import { createLogger } from "./logger.js";

/**
 * Creates a MediaCache instance — the one cache engine to serve them all.
 */
export function createMediaCache(config: MediaCacheConfig): MediaCache {
  const emitter = new CacheEventEmitter();
  const metadata = new MetadataStore(config.storage);
  const plugins = new PluginRunner(config.plugins ?? []);
  const queue = new DownloadQueue(config.concurrency?.maxConcurrent ?? 6);
  const eviction = new EvictionManager(
    config.storage,
    metadata,
    emitter,
    plugins,
    config.maxCacheSize ?? null,
    config.cleanupInterval ?? null
  );

  const fetcher = config.request ?? globalFetch();
  const logger = createLogger(config.debug ?? false);

  const strategyCtx = {
    storage: config.storage,
    metadata,
    emitter,
    plugins,
    config,
    fetcher,
  };

  // Metrics counters
  const metrics = createMetricsCounter();

  // Track events for metrics + debug logging
  emitter.on("cacheHit", (event) => {
    metrics.cacheHits++;
    metrics.totalRequests++;
    const e = event as import("./types.js").CacheHitEvent;
    logger.hit(e.key, e.latencyMs, e.size);
  });
  emitter.on("cacheMiss", (event) => {
    metrics.cacheMisses++;
    metrics.totalRequests++;
    logger.miss(event.key);
  });
  emitter.on("downloadCompleted", () => {
    metrics.completedDownloads++;
  });
  emitter.on("downloadFailed", () => {
    metrics.failedDownloads++;
    metrics.totalErrors++;
  });
  emitter.on("cacheStored", (event) => {
    const entry = metadata.get(event.key);
    logger.store(event.key, entry?.size ?? 0);
  });
  emitter.on("cacheEvicted", (event) => {
    const e = event as import("./types.js").CacheEvictedEvent;
    logger.evict(e.key, e.reason, e.freedBytes);
  });

  let initialized = false;

  async function ensureInitialized(): Promise<void> {
    if (initialized) return;
    await metadata.load();
    eviction.start();
    initialized = true;
  }

  // ─── Public API ──────────────────────────────────────────

  function get(url: string, options: CacheRequestOptions = {}): DownloadHandle {
    const priority = options.priority ?? "normal";

    const { promise, cancel, setPriority } = queue.enqueue(
      resolveCacheKey(url, options, config.debug),
      priority,
      async (signal) => {
        await ensureInitialized();

        const optionsWithSignal = { ...options, signal };
        emitter.emit({
          type: "mediaRequested",
          timestamp: Date.now(),
          key: resolveCacheKey(url, options, config.debug),
          url,
        });

        try {
          const result = await resolveWithStrategy(
            url,
            optionsWithSignal,
            strategyCtx
          );

          // Enforce size limit after writes
          await eviction.enforceSizeLimit();

          return result;
        } catch (error) {
          const err = error instanceof Error ? error : new Error(String(error));
          const fallback = await plugins.runHandlerDidError(
            url,
            resolveCacheKey(url, options, config.debug),
            options,
            err
          );
          if (fallback) return fallback;
          throw err;
        }
      }
    );

    const handle = promise as DownloadHandle;
    handle.cancel = cancel;
    handle.setPriority = setPriority;
    return handle;
  }

  async function prefetch(
    urls: string | string[],
    options: CacheRequestOptions = {}
  ): Promise<void> {
    const urlList = Array.isArray(urls) ? urls : [urls];
    const prefetchOptions = {
      ...options,
      priority: options.priority ?? ("low" as const),
    };

    await Promise.allSettled(
      urlList.map((url) => get(url, prefetchOptions))
    );
  }

  async function invalidate(
    url: string,
    options: { mode?: InvalidationMode } = {}
  ): Promise<void> {
    await ensureInitialized();
    const key = resolveCacheKey(url, {}, config.debug);
    const mode = options.mode ?? "hard";

    if (mode === "soft") {
      metadata.markStale(key);
      await metadata.persist();
    } else {
      await eviction.evict(key, "manual");
    }

    emitter.emit({
      type: "cacheInvalidated",
      timestamp: Date.now(),
      key,
      url,
      mode,
    });
  }

  async function invalidateByPattern(pattern: string | RegExp): Promise<void> {
    await ensureInitialized();
    const entries = metadata.getByPattern(pattern);
    for (const entry of entries) {
      await eviction.evict(entry.key, "manual");
    }
  }

  async function invalidateByTag(tag: string): Promise<void> {
    await ensureInitialized();
    const entries = metadata.getByTag(tag);
    for (const entry of entries) {
      await eviction.evict(entry.key, "manual");
    }
  }

  async function del(key: string): Promise<void> {
    await ensureInitialized();
    await eviction.evict(key, "manual");
  }

  async function deleteMany(keys: string[]): Promise<void> {
    await ensureInitialized();
    for (const key of keys) {
      await eviction.evict(key, "manual");
    }
  }

  async function clear(): Promise<void> {
    await ensureInitialized();
    const allKeys = await config.storage.listKeys();
    for (const key of allKeys) {
      await config.storage.delete(key);
    }
    metadata.clear();
    await metadata.persist();
    emitter.emit({
      type: "cacheCleared",
      timestamp: Date.now(),
      key: "*",
    });
  }

  async function list() {
    await ensureInitialized();
    return metadata.getAll();
  }

  async function stats(): Promise<CacheStats> {
    await ensureInitialized();
    return {
      totalFiles: metadata.size,
      totalSize: await config.storage.getTotalSize(),
      maxSize: config.maxCacheSize ?? null,
    };
  }

  function getMetrics(): CacheMetrics {
    const totalRequests = metrics.totalRequests || 1;
    return {
      ...metrics,
      hitRate: metrics.cacheHits / totalRequests,
      bandwidthSavedPercent:
        metrics.totalBytesServedFromCache /
        (metrics.totalBytesDownloaded + metrics.totalBytesServedFromCache || 1),
      activeDownloads: queue.activeCount,
      queuedDownloads: queue.pendingCount,
    };
  }

  function getQueueState(): QueueState {
    return queue.getState();
  }

  async function has(url: string): Promise<boolean> {
    await ensureInitialized();
    const key = resolveCacheKey(url, {}, config.debug);
    return metadata.has(key);
  }

  function on<T extends CacheEvent = CacheEvent>(
    type: CacheEventType,
    listener: CacheEventListener<T>
  ): () => void {
    return emitter.on(type, listener);
  }

  function destroy(): void {
    eviction.stop();
    emitter.removeAllListeners();
  }

  const cache: MediaCache = {
    get,
    prefetch,
    invalidate,
    invalidateByPattern,
    invalidateByTag,
    delete: del,
    deleteMany,
    clear,
    list,
    stats,
    getMetrics,
    getQueueState,
    has,
    on,
    destroy,
  };

  // Expose internals for streaming adapters (not part of public API)
  Object.defineProperties(cache, {
    _emitter: { value: emitter, enumerable: false },
    _storage: { value: config.storage, enumerable: false },
    _fetcher: { value: fetcher, enumerable: false },
  });

  return cache;
}

// ─── Internal Helpers ────────────────────────────────────────

function globalFetch(): (url: string, init?: RequestInit) => Promise<Response> {
  if (typeof fetch !== "undefined") return fetch;
  throw new Error(
    "[MediaCache] No fetch function available. " +
      "Pass a `request` function to createMediaCache()."
  );
}

function createMetricsCounter(): CacheMetrics {
  return {
    totalRequests: 0,
    cacheHits: 0,
    cacheMisses: 0,
    hitRate: 0,
    totalBytesDownloaded: 0,
    totalBytesServedFromCache: 0,
    bandwidthSaved: 0,
    bandwidthSavedPercent: 0,
    avgCacheLatencyMs: 0,
    avgNetworkLatencyMs: 0,
    totalErrors: 0,
    totalRetries: 0,
    failedDownloads: 0,
    activeDownloads: 0,
    queuedDownloads: 0,
    completedDownloads: 0,
  };
}
