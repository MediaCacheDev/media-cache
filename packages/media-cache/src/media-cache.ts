import type {
  CacheEvent,
  CacheEventListener,
  CacheEventType,
  CacheEntry,
  CacheMetrics,
  CacheRequestOptions,
  CachedMedia,
  CacheStats,
  CacheStrategy,
  DownloadHandle,
  InvalidationMode,
  MediaCache,
  MediaCacheConfig,
  Priority,
  QueueState,
  SyncResult,
} from "./types.js";
import { CacheEventEmitter } from "./event-emitter.js";
import { MetadataStore } from "./metadata-store.js";
import { PluginRunner } from "./plugin-runner.js";
import { DownloadQueue } from "./queue.js";
import { EvictionManager } from "./eviction.js";
import { RangeStore } from "./range-store.js";
import { createEvictionPolicy, type EvictionPolicy } from "./eviction-policy.js";
import { resolveWithStrategy, applyRequestDefaultsToEntry } from "./strategies.js";
import { resolveCacheKey } from "./cache-key.js";
import { createLogger } from "./logger.js";
import { ConfigError } from "./errors.js";
import { SegmentTee, createTeeStorageAdapter } from "./segment-tee.js";
import { createDownloadHandle } from "./download-handle.js";

const MC_QS_PARAM = "__mc";

/**
 * Append `__mc={name}` to a URL for SW multi-instance routing.
 * Preserves existing query params and fragments.
 */
export function appendInstanceTag(url: string, name: string): string {
  const hashIdx = url.indexOf("#");
  const fragment = hashIdx >= 0 ? url.slice(hashIdx) : "";
  const base = hashIdx >= 0 ? url.slice(0, hashIdx) : url;
  const sep = base.includes("?") ? "&" : "?";
  return `${base}${sep}${MC_QS_PARAM}=${encodeURIComponent(name)}${fragment}`;
}

/**
 * Creates a MediaCache instance — the one cache engine to serve them all.
 */
export function createMediaCache(config: MediaCacheConfig): MediaCache {
  if (config.segmentTee) {
    const teeConfig = config.segmentTee === true ? {} : config.segmentTee;
    const segTee = new SegmentTee(teeConfig);
    config = { ...config, storage: createTeeStorageAdapter(config.storage, segTee) };
  }

  const cacheName = config.name;
  const emitter = new CacheEventEmitter();
  const metadata = new MetadataStore(config.storage, config.indexStorage, cacheName);
  const plugins = new PluginRunner(config.plugins ?? []);
  const queue = new DownloadQueue(config.maxConcurrentDownloads);

  const evictionPolicy: EvictionPolicy =
    typeof config.evictionPolicy === "object" && config.evictionPolicy !== null && config.evictionPolicy !== undefined
      ? config.evictionPolicy
      : createEvictionPolicy(config.evictionPolicy ?? "decay", config.decayPolicy);
  metadata.setEvictionPolicy(evictionPolicy);

  const evictionRangeStore = new RangeStore(config.storage);
  const eviction = new EvictionManager(
    config.storage,
    metadata,
    emitter,
    plugins,
    config.maxSizeBytes ?? null,
    config.cleanupIntervalMs ?? null,
    evictionPolicy.type,
    config.proactiveSweep,
    config.idleCacheDecay,
    cacheName,
    async (parentKey, chunkStart, chunkEnd) => {
      await evictionRangeStore.deleteRange(parentKey, chunkStart, chunkEnd);
    },
  );

  const baseFetcher = config.request ?? globalFetch();
  const logger = createLogger(config.debug ?? false);

  const swControlled: boolean =
    config.serviceWorkerControlled ??
    (typeof navigator !== "undefined" && !!navigator.serviceWorker?.controller);

  // When name is set and SW is controlling, tag returned URLs with __mc QS
  // so the SW can route requests to the correct cache instance.
  const instanceTag = config.name && swControlled ? config.name : null;

  // When a SW is active, tag internal fetches so the SW lets them through
  // to the network instead of serving from cache. This ensures strategies
  // like stale-while-revalidate, network-first, and network-only actually
  // reach the origin server.
  const fetcher: typeof baseFetcher = swControlled
    ? (input, init) => {
        const headers = new Headers(init?.headers);
        headers.set("X-MediaCache-Bypass", "1");
        return baseFetcher(input, { ...init, headers });
      }
    : baseFetcher;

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
  let _cacheLatencySum = 0;
  let _cacheLatencyCount = 0;
  let _networkLatencySum = 0;
  let _networkLatencyCount = 0;

  emitter.on("cacheHit", (event) => {
    metrics.cacheHits++;
    metrics.totalRequests++;
    const e = event as import("./types.js").CacheHitEvent;
    if (e.size > 0) {
      metrics.totalBytesServedFromCache += e.size;
    }
    if (e.latencyMs > 0) {
      _cacheLatencySum += e.latencyMs;
      _cacheLatencyCount++;
    }
    logger.hit(e.key, e.latencyMs, e.size);
  });
  emitter.on("cacheMiss", (event) => {
    metrics.cacheMisses++;
    metrics.totalRequests++;
    logger.miss(event.key);
  });
  emitter.on("downloadCompleted", (event) => {
    metrics.completedDownloads++;
    const e = event as import("./types.js").CacheDownloadCompletedEvent;
    if (e.size > 0) {
      metrics.totalBytesDownloaded += e.size;
    }
    if (e.latencyMs > 0) {
      _networkLatencySum += e.latencyMs;
      _networkLatencyCount++;
    }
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
    await eviction.start();
    initialized = true;
  }

  function touchActivity(): void {
    eviction.markActive();
  }

  // ─── Public API ──────────────────────────────────────────

  function resolveGetArgs(
    urlOrOptions: string | (CacheRequestOptions & { cacheKey: string; resolveSignedUrl: import("./types.js").SignedUrlResolver }),
    maybeOptions?: CacheRequestOptions,
  ): { url: string; options: CacheRequestOptions } {
    if (typeof urlOrOptions === "string") {
      return { url: urlOrOptions, options: maybeOptions ?? {} };
    }
    return { url: "", options: urlOrOptions };
  }

  function get(
    urlOrOptions: string | (CacheRequestOptions & { cacheKey: string; resolveSignedUrl: import("./types.js").SignedUrlResolver }),
    maybeOptions?: CacheRequestOptions
  ): DownloadHandle {
    const { url, options } = resolveGetArgs(urlOrOptions, maybeOptions);
    // Note: don't synthesize a default priority here — that would clobber a
    // stored entry.priority via applyRequestDefaultsToEntry on a bare get().
    // The strategy engine + queue resolve the effective priority via
    // resolveFetchContext (call > entry > "normal"). Forwarding stays explicit
    // when the caller passed one.
    const priority = options.priority;
    const key = resolveCacheKey(url, options, config);

    const revalidation: { promise?: Promise<import("./types.js").CachedMedia | null> } = {};

    // §P1.5g: `mediaRequested` is per-caller observability — emit here,
    // outside the in-flight-dedup path inside `fetchAndStore`. K concurrent
    // `get()` calls for the same key all record their `mediaRequested`.
    emitter.emit({
      type: "mediaRequested",
      timestamp: Date.now(),
      key,
      url,
    });

    // Outer cancel/priority controller — forwarded to the queue handle when
    // the strategy path decides to do a coalesced fetch. Every caller gets
    // its own outer AbortController so caller-level `cancel()` stays
    // subscriber-aware (see DownloadQueue.enqueue: dec subscribers, only
    // abort the leader when the last one cancels).
    let queueHandle: { cancel: () => void; setPriority: (p: Priority) => void } | null = null;
    const outerAbort = new AbortController();
    // When the caller aborts their `options.signal` directly (as opposed to
    // calling `handle.cancel()`), we must ALSO tell the queue this
    // subscriber is leaving — otherwise the queue's own internal signal
    // (which replaces `options.signal` inside the leader, see
    // `fetchAndStore` in strategies.ts) keeps the work alive and the
    // waiting promise never settles. Resolves a class of hangs where
    // aborting `cache.get({ signal })` while the engine is parked in
    // `waitForOnline` or a retry backoff left the leader running forever.
    const onCallerAbort = () => {
      queueHandle?.cancel();
      outerAbort.abort();
    };
    if (options.signal) {
      if (options.signal.aborted) onCallerAbort();
      else options.signal.addEventListener("abort", onCallerAbort, { once: true });
    }

    const promise: Promise<CachedMedia> = (async () => {
      await ensureInitialized();
      touchActivity();

      const optionsWithSignal: CacheRequestOptions = {
        ...options,
        signal: outerAbort.signal,
      };
      if (priority !== undefined) optionsWithSignal.priority = priority;

      // §Plugin-v2: fires once per get() call, before key-resolution /
      // cache lookup / network. Plugins wanting early-exit on a specific
      // request throw here and are caught by the handlerDidError recovery.
      await plugins.runRequestWillStart(url, key, optionsWithSignal);

      try {
        const outcome = await resolveWithStrategy(url, optionsWithSignal, {
          ...strategyCtx,
          queue,
          onQueueHandle: (h) => {
            queueHandle = h;
          },
        });

        revalidation.promise = outcome.revalidationPromise;
        const result = outcome.result;

        if (result == null) return null as any;

        if (optionsWithSignal.pinned) {
          const resultKey = result.metadata.key;
          const entry = metadata.get(resultKey);
          if (entry) {
            entry.pinned = true;
            metadata.set(resultKey, entry);
            result.metadata.pinned = true;
            await metadata.persist();
          }
        }

        await eviction.enforceSizeLimit();

        return result;
      } catch (error) {
        const err = error instanceof Error ? error : new Error(String(error));
        const fallback = await plugins.runHandlerDidError(url, key, options, err);
        if (fallback) return fallback;
        throw err;
      }
    })();

    return createDownloadHandle({
      promise,
      cancel: () => {
        queueHandle?.cancel();
        outerAbort.abort();
      },
      setPriority: (p) => {
        queueHandle?.setPriority(p);
      },
      immediateSrc: swControlled && url
        ? (instanceTag ? appendInstanceTag(url, instanceTag) : url)
        : null,
      storage: swControlled ? undefined : config.storage,
      revalidation,
    });
  }

  async function put(
    url: string | null,
    data: ArrayBuffer | Uint8Array,
    options: CacheRequestOptions = {}
  ): Promise<string> {
    if (url == null && !options.cacheKey) {
      throw new Error("put: cacheKey required when url is null");
    }

    await ensureInitialized();
    touchActivity();

    const key =
      options.cacheKey ?? resolveCacheKey(url as string, options, config);
    const storedUrl = url ?? "";
    const filename = options.filename ?? key;

    const buffer = data instanceof Uint8Array
      ? (data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer)
      : data;

    const ct = (options.headers?.["Content-Type"] ?? options.headers?.["content-type"]) as string | undefined;
    await config.storage.write(key, buffer, ct ? { contentType: ct } : undefined);

    const entry = metadata.createEntry(key, storedUrl, filename, {
      strategy: options.strategy,
      ttl: options.ttl,
      tags: options.tags,
      version: options.version,
      contentType: ct ?? null,
      size: buffer.byteLength,
      totalBytes: buffer.byteLength,
      headers: options.headers,
    });

    if (options.pinned) entry.pinned = true;
    applyRequestDefaultsToEntry(entry, options);

    metadata.set(key, entry);
    await metadata.persist();

    emitter.emit({
      type: "cacheStored",
      timestamp: Date.now(),
      key,
      url: storedUrl,
    });

    await eviction.enforceSizeLimit();
    return key;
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
    const key = resolveCacheKey(url, {}, config);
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

  async function invalidateByTag(tag: string): Promise<number> {
    await ensureInitialized();
    const entries = metadata.getByTag(tag);
    for (const entry of entries) {
      await eviction.evict(entry.key, "manual");
    }
    return entries.length;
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
    return metadata.getAllTopLevel();
  }

  async function listChunks(key: string) {
    await ensureInitialized();
    return metadata.getChunks(key);
  }

  async function stats(): Promise<CacheStats> {
    await ensureInitialized();
    return {
      totalFiles: metadata.getTopLevelCount(),
      totalSize: await config.storage.getTotalSize(),
      maxSize: config.maxSizeBytes ?? null,
    };
  }

  function getMetrics(): CacheMetrics {
    const totalRequests = metrics.totalRequests || 1;
    const totalBytes = metrics.totalBytesDownloaded + metrics.totalBytesServedFromCache;
    return {
      ...metrics,
      hitRate: metrics.cacheHits / totalRequests,
      bandwidthSaved: metrics.totalBytesServedFromCache,
      bandwidthSavedPercent: totalBytes > 0 ? metrics.totalBytesServedFromCache / totalBytes : 0,
      avgCacheLatencyMs: _cacheLatencyCount > 0 ? _cacheLatencySum / _cacheLatencyCount : 0,
      avgNetworkLatencyMs: _networkLatencyCount > 0 ? _networkLatencySum / _networkLatencyCount : 0,
      activeDownloads: queue.activeCount,
      queuedDownloads: queue.pendingCount,
    };
  }

  function getQueueState(): QueueState {
    return queue.getState();
  }

  async function has(url: string): Promise<boolean> {
    await ensureInitialized();
    const key = resolveCacheKey(url, {}, config);
    return metadata.has(key);
  }

  async function pin(key: string): Promise<void> {
    await ensureInitialized();
    const entry = metadata.get(key);
    if (entry) {
      entry.pinned = true;
      metadata.set(key, entry);
      await metadata.persist();
    }
  }

  async function unpin(key: string): Promise<void> {
    await ensureInitialized();
    const entry = metadata.get(key);
    if (entry) {
      entry.pinned = false;
      metadata.set(key, entry);
      await metadata.persist();
    }
  }

  async function setEvictionGranularity(key: string, granularity: string): Promise<void> {
    await ensureInitialized();
    const entry = metadata.get(key);
    if (entry) {
      entry.evictionGranularity = granularity;
      metadata.set(key, entry);
      await metadata.persist();
    }
  }

  function on<T extends CacheEvent = CacheEvent>(
    type: CacheEventType,
    listener: CacheEventListener<T>
  ): () => void {
    return emitter.on(type, listener);
  }

  function once<T extends CacheEvent = CacheEvent>(
    type: CacheEventType,
    options?: { timeoutMs?: number; signal?: AbortSignal }
  ): Promise<T> {
    return emitter.once<T>(type, options);
  }

  function destroy(): void {
    eviction.stop();
    emitter.removeAllListeners();
  }

  function hasSync(url: string): boolean {
    const key = resolveCacheKey(url, {}, config);
    return metadata.has(key);
  }

  function getMetadataSync(url: string): import("./types.js").CacheEntry | null {
    const key = resolveCacheKey(url, {}, config);
    return metadata.get(key);
  }

  function getEntrySync(key: string): import("./types.js").CacheEntry | null {
    return metadata.get(key);
  }

  const RANGEMAP_SUFFIX = ":rangemap";

  function isInternalKey(key: string): boolean {
    if (key === metadata.indexKey) return true;
    if (key === eviction.lastActiveKey) return true;
    // Also skip legacy unprefixed internal keys and any namespaced variants
    if (key === "__meta_index__" || key.endsWith("::__meta_index__")) return true;
    if (key === "__mediacache_lastActiveAt__" || key.endsWith("::__mediacache_lastActiveAt__")) return true;
    if (key.endsWith(RANGEMAP_SUFFIX)) return true;
    if (key.startsWith("__meta__:")) return true;
    return false;
  }

  async function sync(): Promise<SyncResult> {
    await ensureInitialized();

    const result: SyncResult = {
      orphanedEntries: [],
      orphanedFiles: [],
      removedOrphanedFiles: 0,
    };

    const syncConfig = config.sync ?? {};
    const removeOrphanedFiles = syncConfig.removeOrphanedFiles ?? false;

    const allEntries = metadata.getAll();
    for (const entry of allEntries) {
      const exists = await config.storage.exists(entry.key);
      if (!exists) {
        metadata.delete(entry.key);
        result.orphanedEntries.push(entry.key);
        emitter.emit({
          type: "cacheSyncOrphaned",
          timestamp: Date.now(),
          key: entry.key,
          url: entry.url,
        });
      }
    }

    const allKeys = await config.storage.listKeys();
    for (const key of allKeys) {
      if (isInternalKey(key)) continue;

      if (!metadata.has(key)) {
        result.orphanedFiles.push(key);
        if (removeOrphanedFiles) {
          await config.storage.delete(key);
          result.removedOrphanedFiles++;
        }
      }
    }

    if (result.orphanedEntries.length > 0) {
      await metadata.persist();
    }

    emitter.emit({
      type: "cacheSyncCompleted",
      timestamp: Date.now(),
      key: "*",
    });

    return result;
  }

  // Set up periodic sync if configured
  let syncTimer: ReturnType<typeof setInterval> | null = null;
  const syncConfig = config.sync ?? {};

  if (syncConfig.enabled !== false && syncConfig.periodic) {
    const intervalMs = syncConfig.intervalMs ?? 300_000;
    syncTimer = setInterval(() => {
      sync().catch(() => {});
    }, intervalMs);
  }

  // Wrap destroy to clear sync timer
  const originalDestroy = destroy;
  function destroyWithSync(): void {
    if (syncTimer) {
      clearInterval(syncTimer);
      syncTimer = null;
    }
    originalDestroy();
  }

  // Handle onStartup sync
  if (syncConfig.enabled !== false && syncConfig.onStartup) {
    ensureInitialized().then(() => sync()).catch(() => {});
  }

  const cache = {
    get,
    put,
    prefetch,
    invalidate,
    invalidateByPattern,
    invalidateByTag,
    delete: del,
    deleteMany,
    clear,
    list,
    listChunks,
    stats,
    getMetrics,
    getQueueState,
    has,
    pin,
    unpin,
    setEvictionGranularity,
    markActive: () => eviction.markActive(),
    on,
    once,
    destroy: destroyWithSync,
    hasSync,
    getMetadataSync,
    getEntrySync,
    sync,
    defaultStrategy: (config.defaultStrategy ?? "cache-first") as CacheStrategy,
    _storage: config.storage,
    _fetcher: fetcher,
    _config: config,
    isServiceWorkerControlled: swControlled,
    _registerVideoChunk(parentKey: string, url: string, start: number, end: number, chunkIndex: number): void {
      const RANGE_PREFIX = ":range:";
      const chunkKey = `${parentKey}${RANGE_PREFIX}${start}-${end}`;
      metadata.upsertStreamingEntry(parentKey, url, null, {
        evictionGranularity: "chunk",
        chunkType: "progressive",
      });
      const now = Date.now();
      const chunkEntry = metadata.createEntry(chunkKey, url, chunkKey, {
        size: end - start,
      });
      chunkEntry.parentKey = parentKey;
      chunkEntry.chunkIndex = chunkIndex;
      chunkEntry.chunkStart = start;
      chunkEntry.chunkEnd = end;
      chunkEntry.createdAt = now;
      chunkEntry.lastAccessedAt = now;
      metadata.set(chunkKey, chunkEntry);
    },
  } satisfies MediaCache;

  // Expose additional internals for streaming adapters (not part of public API)
  Object.defineProperties(cache, {
    _emitter: { value: emitter, enumerable: false },
    _metadata: { value: metadata, enumerable: false },
  });

  return cache;
}

// ─── Internal Helpers ────────────────────────────────────────

function globalFetch(): (url: string, init?: RequestInit) => Promise<Response> {
  if (typeof fetch !== "undefined") return fetch.bind(globalThis);
  throw new ConfigError(
    "No fetch function available. Pass a `request` function to createMediaCache()."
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
