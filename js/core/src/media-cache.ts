import type {
  ByteRange,
  CacheEvent,
  CacheEventListener,
  CacheEventMap,
  CacheEventType,
  CacheEntry,
  CacheMetrics,
  CacheRequestOptions,
  PrefetchItem,
  CachedMedia,
  CacheStats,
  CacheStrategy,
  CompositeEntry,
  CompositeOptions,
  FailureRecord,
  Fetcher,
  Handle,
  HandleSubscribeOptions,
  InvalidationMode,
  MediaCacheConfig,
  Priority,
  PutData,
  PutFilePath,
  QueueState,
  RangeRequest,
  RevalidateOptions,
  RevalidateResult,
  TimeRange,
  StorageAdapter,
  AwaitableStreamHandle,
  StreamHandle,
  StreamOptions,
  VideoShape,
  WarmVideoSectionOptions,
  WarmVideoSectionResult,
  SignedUrlResolver,
  SignedUrlResult,
  SyncResult,
} from "./types.js";
import { isPutFilePath } from "./types.js";
import { createStream } from "./video/stream.js";
import { createStreamingSession } from "./video/streaming-cache.js";
import { streamsIntoMemory } from "./video/memory-range-store.js";
import { detectAdaptiveFormat } from "./video/adaptive-format.js";
import { resolveRetryOptions } from "./retry.js";
import { withTransportTimeouts } from "./transport-timeouts.js";
import { normalizeResolverResult } from "./signed-url.js";
import { CacheEventEmitter } from "./event-emitter.js";
import { MetadataStore } from "./metadata-store.js";
import { PluginRunner } from "./plugin-runner.js";
import { DownloadQueue } from "./queue.js";
import { EvictionManager } from "./eviction.js";
import { RangeStore } from "./range-store.js";
import { createCompositeManager, resolveCompositeShape } from "./composite.js";
import { warnIfEvictionDowngraded } from "./video-shape.js";
import { createEvictionPolicy, type EvictionPolicy } from "./eviction-policy.js";
import { resolveWithStrategy, applyRequestDefaultsToEntry, refetchEntry } from "./strategies.js";
import { replayedRequest, revalidateFailure, revalidateUnsupportedReason } from "./revalidate.js";
import {
  StrategyRegistry,
  streamingBehaviourOf,
  streamingFlags,
  strategyTypeOf,
  type Strategy,
  type StrategyOption,
  type StreamingFlags,
} from "./strategy.js";
import { ttlIsSet } from "./ttl.js";
import { resolveCacheKey } from "./cache-key.js";
import { base64ToArrayBuffer } from "./base64.js";
import { attachLog, createLog, logBusEvents, LOG_LEVELS, type Log, type LogLevel } from "./logging/index.js";
import { asError, ConfigError, createAbortError, isCancellation, MediaCacheError } from "./errors.js";
import { isFailureOnlyEntry } from "./negative-cache.js";
import { MemoryReadCache, createMemoryReadCacheAdapter } from "./memory-read-cache.js";
import { blobSrcForWindow } from "./src-resolution.js";
import {
  createNamespacedStorageAdapter,
  createNamespacedIndexAdapter,
  registerCacheNamespace,
  DEFAULT_CACHE_NAME,
} from "./namespaced-storage.js";
import { fetchRange } from "./range-fetch.js";
import { createHandle, makeThrottled } from "./handle.js";
import { parseHlsManifest } from "./hls/manifest-parser.js";
import { parseDashMpd } from "./dash/mpd-parser.js";
import {
  detectManifestKind,
  hlsVariantInfos,
  parseBitrate,
  selectVariantIndex,
  planHlsMediaMembers,
  collectDashVideoReps,
  dashVariantInfo,
  planDashMembers,
  type ManifestKind,
  type MemberPlan,
} from "./video/manifest-plan.js";
import { MemoryStorageAdapter } from "./storage/memory-storage.js";
import { isReactNativeRuntime } from "./platform-tag.js";
import { CacheApiStorageAdapter } from "./web/storage/cache-api-storage.js";

/**
 * Pick a sensible default `StorageAdapter` for the current runtime.
 *
 *   - Browser / Service Worker → {@link CacheApiStorageAdapter}.
 *   - Anywhere else            → {@link MemoryStorageAdapter} (volatile).
 *
 * Falling back to memory means nothing survives a reload, which off the web is
 * almost always a mistake rather than a choice - so each cache that lands here
 * reports it (see `config.option_downgraded` in the factory below).
 */
function hasCacheApi(): boolean {
  const c = (globalThis as { caches?: { open?: unknown } }).caches;
  return !!c && typeof c.open === "function";
}

function resolveDefaultStorage(): StorageAdapter {
  return hasCacheApi() ? new CacheApiStorageAdapter() : new MemoryStorageAdapter();
}

/**
 * Default soft cap on total cached bytes when the user does not pass one.
 *
 * Aligned with every native binding (Swift / Kotlin / Capacitor /
 * Flutter / React Native), which all default to 500 MiB.
 */
export const DEFAULT_MAX_CACHE_SIZE_BYTES = 500 * 1024 * 1024;

/**
 * Default cadence for the eviction manager's maintenance pass - one hour.
 * Aligned with every native binding (Swift / Kotlin / Capacitor / Flutter
 * / React Native).
 */
export const DEFAULT_CLEANUP_INTERVAL_MS = 3_600_000;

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

/** Discriminate a {@link RangeRequest} as a time window. */
function isTimeRange(range: RangeRequest): range is TimeRange {
  return (range as TimeRange).fromSeconds !== undefined;
}

/**
 * Sub-ranges of `[fromBytes, toBytes)` not covered by `coverage`. `coverage`
 * need not be sorted.
 */
function computeGaps(
  coverage: ByteRange[],
  fromBytes: number,
  toBytes: number,
): ByteRange[] {
  const overlapping = coverage
    .filter((r) => r.toBytes > fromBytes && r.fromBytes < toBytes)
    .sort((a, b) => a.fromBytes - b.fromBytes);
  const gaps: ByteRange[] = [];
  let cursor = fromBytes;
  for (const r of overlapping) {
    if (r.fromBytes > cursor) gaps.push({ fromBytes: cursor, toBytes: Math.min(r.fromBytes, toBytes) });
    cursor = Math.max(cursor, r.toBytes);
    if (cursor >= toBytes) break;
  }
  if (cursor < toBytes) gaps.push({ fromBytes: cursor, toBytes });
  return gaps;
}

/**
 * End of the contiguous coverage that starts at-or-before `fromBytes`, clamped so
 * a window beyond EOF resolves to what the server could actually serve.
 * Returns `fromBytes` when nothing covers it.
 */
function contiguousFrom(coverage: ByteRange[], fromBytes: number): number {
  let reach = fromBytes;
  let advanced = true;
  while (advanced) {
    advanced = false;
    for (const r of coverage) {
      if (r.fromBytes <= reach && r.toBytes > reach) {
        reach = r.toBytes;
        advanced = true;
      }
    }
  }
  return reach;
}

/**
 * Builds the engine behind a {@link MediaCache}: one closure per verb, all
 * sharing the state declared here. The class below is the only caller.
 */
function buildCache(configIn: MediaCacheConfig = {}): MediaCache {
  const storageInitial: StorageAdapter = configIn.storage ?? resolveDefaultStorage();
  let config: MediaCacheConfig & { storage: StorageAdapter } = { ...configIn, storage: storageInitial };

  const createdAt = Date.now();
  /** Set by the first `destroy()`; later calls return it rather than re-running. */
  let destroyPromise: Promise<void> | null = null;
  /** The un-awaited startup reconciliation pass, if one was scheduled. */
  let startupSync: Promise<void> | null = null;
  const log = createLog({
    sink: config.logger,
    level: config.logLevel,
    redactUrls: config.redactUrls,
    defaults: config.name ? { cacheId: config.name } : undefined,
  });

  // Adapters are built by the app, so they cannot ask us for a log - we hand
  // them one, and their records then carry this cache's id and level.
  attachLog(storageInitial, log);

  // Reported per instance rather than once per process: a second cache with its
  // own logger would otherwise never hear about it.
  if (configIn.storage === undefined && !hasCacheApi()) {
    log.warn("config.option_downgraded", {
      field: "storage",
      reason: "no-adapter-and-no-cache-api",
      message:
        "no `storage` adapter was passed and the Cache API is unavailable here, so caching is in memory only and will not survive a reload - pass an explicit adapter for persistence",
    });
  }

  if (config.memoryReadCache) {
    const memCacheConfig = config.memoryReadCache === true ? {} : config.memoryReadCache;
    const memCache = new MemoryReadCache(memCacheConfig, log);
    config = { ...config, storage: createMemoryReadCacheAdapter(config.storage, memCache) };
  }

  // Multi-cache namespacing (design §9.2): resolve `name ?? 'default'` and wrap
  // BOTH surfaces with a `${ns}::` prefix once, here, so every downstream
  // component (data writes, RangeStore manifests, composite sidecars, eviction,
  // the index) is isolated automatically. Uniqueness is enforced per backend so
  // two caches sharing one adapter can't collide.
  const cacheName = config.name ?? DEFAULT_CACHE_NAME;
  const unregisterNamespace = registerCacheNamespace(storageInitial, cacheName);
  config = { ...config, storage: createNamespacedStorageAdapter(config.storage, cacheName) };
  // Index resolution (storage-vs-index design §8 Phase 2):
  //   explicit `indexStorage` → the data adapter's companion granular index
  //   (`createIndexAdapter()`, same backend family at its max tier, separate
  //   bucket/db/dir) → blob-tier wrapper over the data storage (inside
  //   MetadataStore). Derived from the ORIGINAL adapter (pre-namespace/tee
  //   wrapping) and then namespaced, so multiple caches sharing one backend
  //   stay isolated.
  const resolvedIndexStorage =
    config.indexStorage ?? storageInitial.createIndexAdapter?.();
  attachLog(resolvedIndexStorage, log);
  const namespacedIndexStorage = resolvedIndexStorage
    ? createNamespacedIndexAdapter(resolvedIndexStorage, cacheName)
    : undefined;

  // One log per cache instance, carrying the level from config. Subsystems take
  // a `child()` of this rather than reaching for module-level state.
  const emitter = new CacheEventEmitter(log);
  const metadata = new MetadataStore(
    config.storage,
    namespacedIndexStorage,
    config.indexPersistence,
    config.indexCoherence,
    log,
  );
  // Cross-realm `shared` rule (index-persistence design §5.7): local periodic
  // sweeps default OFF - one designated holder owns eviction. Explicit config
  // still wins.
  const sharedIndex = config.indexCoherence?.shared === true;
  const plugins = new PluginRunner(config.plugins ?? [], log);
  const queue = new DownloadQueue(config.maxConcurrentDownloads, (cacheKey) => {
    // Parity with the C++ core: a real abort surfaces as a bus event so
    // subscribers observe cancellation identically across cores.
    emitter.emit({ type: "downloadCancelled", timestamp: Date.now(), cacheKey });
  });

  // Per-key signed-URL resolvers registered by `cache.stream({ resolveSignedUrl })`
  // (item scope). Used by the SW→page client round-trip bridge to refresh an
  // item-scoped signed URL the SW can't mint itself. See `connectSignedUrlBridge`.
  const signedUrlResolvers = new Map<string, SignedUrlResolver>();

  const evictionPolicy: EvictionPolicy =
    typeof config.evictionPolicy === "object" && config.evictionPolicy !== null && config.evictionPolicy !== undefined
      ? config.evictionPolicy
      : createEvictionPolicy(config.evictionPolicy ?? "decay", config.decayPolicy);
  metadata.setEvictionPolicy(evictionPolicy);

  const evictionRangeStore = new RangeStore(config.storage, undefined, {}, log);
  const eviction = new EvictionManager(
    config.storage,
    metadata,
    emitter,
    plugins,
    config.maxSizeBytes ?? DEFAULT_MAX_CACHE_SIZE_BYTES,
    config.cleanupIntervalMs ?? (sharedIndex ? null : DEFAULT_CLEANUP_INTERVAL_MS),
    evictionPolicy.type,
    sharedIndex ? { enabled: false, ...config.proactiveSweep } : config.proactiveSweep,
    sharedIndex ? { enabled: false, ...config.idleCacheDecay } : config.idleCacheDecay,
    undefined,
    async (parentCacheKey, chunkStart, chunkEnd) => {
      await evictionRangeStore.deleteRange(parentCacheKey, chunkStart, chunkEnd);
    },
    log,
  );

  // In-flight protection for eviction. Streamed writes trigger size enforcement
  // (see `_registerVideoChunk`), and `get`/`put` already do - but eviction must
  // never delete a resource whose bytes are still being written. `get`/`put`
  // downloads live in `queue`; video streams bypass it, so we additionally
  // treat a key as protected for a short window after its last streamed write.
  // The timestamp map self-expires, so an abandoned stream can't pin a key
  // forever (unlike tracking stream-handle lifetime).
  const recentStreamWrites = new Map<string, number>();
  const STREAM_WRITE_PROTECT_MS = 5_000;
  const isRecentlyStreamed = (cacheKey: string): boolean => {
    const at = recentStreamWrites.get(cacheKey);
    if (at === undefined) return false;
    if (Date.now() - at > STREAM_WRITE_PROTECT_MS) {
      recentStreamWrites.delete(cacheKey);
      return false;
    }
    return true;
  };
  /**
   * Is something writing these bytes right now? Eviction must not reclaim such a
   * key, and neither must sync: between a row being registered and its bytes
   * landing, a live entry is indistinguishable from a dead one.
   */
  const isLiveKey = (cacheKey: string): boolean =>
    queue.isInFlight(cacheKey) || isRecentlyStreamed(cacheKey);
  eviction.setProtectedKeyPredicate(isLiveKey);

  // Coalesce streamed-write size enforcement to once per ~chunk of new bytes
  // (the write callback fires per range) instead of scanning storage on every
  // write. Mirrors the native core's byte-accumulator throttle.
  const STREAM_ENFORCE_BYTES = 2 * 1024 * 1024;
  let streamBytesSinceEnforce = 0;

  // Composite/member primitive (cache.composite). Reuses the same storage,
  // RangeStore machinery, and metadata-backed parent/chunk eviction as
  // streaming entries - members are just id-addressed chunks under one parent.
  const compositeManager = createCompositeManager({
    storage: config.storage,
    log,
    videoShapeDefaults: config,
    onParent(parentCacheKey, options) {
      const shape = resolveCompositeShape(options, config);
      warnIfEvictionDowngraded(shape, log);
      const chunkType = options.composite?.format ?? options.format ?? "composite";
      metadata.upsertStreamingEntry(
        parentCacheKey,
        parentCacheKey,
        options.totalSize ?? null,
        { videoEvictionMode: shape.eviction, chunkType },
      );
      const entry = metadata.get(parentCacheKey);
      if (!entry) return;
      // Apply the full per-request option set so the parent obeys the same
      // TTL / tags / pinned / strategy rules as a get()/stream() entry, while
      // inheriting cache-level config defaults when a field is omitted
      // (per-call value overrides; otherwise fall back to the cache default).
      entry.strategy =
        strategyTypeOf(options.strategy ?? config.strategy) ?? entry.strategy;
      if (options.tags) entry.tags = options.tags;
      if (options.version != null) entry.version = options.version;
      if (options.priority) entry.priority = options.priority;
      if (options.pinned != null) entry.pinned = options.pinned;
      const credentials = options.credentials ?? config.credentials;
      if (credentials) entry.credentials = credentials;
      if (options.retry) entry.retry = options.retry;
      const headers = { ...config.headers, ...entry.headers, ...options.headers };
      if (Object.keys(headers).length > 0) entry.headers = headers;
      entry.videoEvictionMode = shape.eviction;
      entry.videoStorageMode = shape.storage;
      const ttlSec = options.ttl ?? config.ttl;
      if (ttlIsSet(ttlSec)) {
        entry.ttl = ttlSec;
        // Not `ttlSec > 0 ? … : null`: a TTL of 0 is a freshness window of zero
        // ("expire immediately"), and mapping it to a null expiry said the
        // opposite - never expires - so a cache built to revalidate on every
        // read would pin its videos forever. Absent is already ruled out by
        // ttlIsSet, which is what createEntry() relies on too.
        entry.expiresAt = Date.now() + ttlSec * 1000;
      }
      metadata.set(parentCacheKey, entry);
    },
    onChunkWritten(parentCacheKey, fromBytes, toBytes, ttlSec) {
      // Packed chunk table on the parent (design §6, §9): one record per cached
      // chunk keyed by byte-window, carrying full eviction stats - the SINGLE
      // source of truth for chunk metadata (no per-chunk child rows). Eviction
      // candidates and listChunks() are synthesized from it; tier-2 index
      // adapters persist each record O(1) via putChunk.
      metadata.upsertChunkMeta(parentCacheKey, fromBytes, toBytes, Date.now(), ttlSec);
      metadata.schedulePersist();
    },
    onChunkEvicted(parentCacheKey, fromBytes, toBytes) {
      metadata.removeChunkMeta(parentCacheKey, fromBytes, toBytes);
      metadata.schedulePersist();
    },
  });

  const baseFetcher = config.request ?? globalFetch();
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
  const fetcher: typeof baseFetcher = withTransportTimeouts(
    swControlled
      ? (input, init) => {
          const headers = new Headers(init?.headers);
          headers.set("X-MediaCache-Bypass", "1");
          return baseFetcher(input, { ...init, headers });
        }
      : baseFetcher,
    config.timeouts,
  );

  const strategies = new StrategyRegistry(config.strategy, config.strategies, log);
  /** The strategy a range, member or streaming path runs under: request, else cache. */
  const strategyFor = (requested: StrategyOption | undefined): Strategy =>
    requested === undefined ? strategies.cacheLevel : strategies.forRequest(requested);
  const streamingFlagsFor = (requested: StrategyOption | undefined): StreamingFlags =>
    streamingFlags(streamingBehaviourOf(strategyFor(requested)));

  const strategyCtx = {
    storage: config.storage,
    metadata,
    emitter,
    plugins,
    config,
    fetcher,
    strategies,
    log,
    // `totalRetries` was declared on `CacheMetrics` from the start and never
    // written, so it read 0 on every JS-core surface while the C++ core counted
    // it properly. Counted here rather than off the bus - see
    // `StrategyContext.onRetryScheduled` for why the event won't do.
    onRetryScheduled: () => {
      counters.totalRetries++;
    },
  };

  // Metrics counters
  const counters = createMetricsCounter();

  // Track events for metrics + debug logging
  let _cacheLatencySum = 0;
  let _cacheLatencyCount = 0;
  let _networkLatencySum = 0;
  let _networkLatencyCount = 0;

  emitter.on("cacheHit", (event) => {
    counters.cacheHits++;
    counters.totalRequests++;
    const e = event as import("./types.js").CacheHitEvent;
    if (e.size > 0) {
      counters.totalBytesServedFromCache += e.size;
    }
    if (e.latencyMs > 0) {
      _cacheLatencySum += e.latencyMs;
      _cacheLatencyCount++;
    }
  });
  emitter.on("cacheMiss", (event) => {
    counters.cacheMisses++;
    counters.totalRequests++;
    // A streaming session that opens on a partly-cached video is a miss - it
    // still needs the network - but the bytes already on disk are served
    // locally and would otherwise vanish from `bandwidthSaved`.
    const e = event as import("./types.js").CacheMissEvent;
    if (e.bytesFromCache && e.bytesFromCache > 0) {
      counters.totalBytesServedFromCache += e.bytesFromCache;
    }
  });
  emitter.on("downloadCompleted", (event) => {
    counters.completedDownloads++;
    const e = event as import("./types.js").CacheDownloadCompletedEvent;
    if (e.size > 0) {
      counters.totalBytesDownloaded += e.size;
    }
    if (e.latencyMs > 0) {
      _networkLatencySum += e.latencyMs;
      _networkLatencyCount++;
    }
  });
  emitter.on("downloadFailed", (event) => {
    // The bus event is per-attempt by design (see `CacheDownloadFailedEvent`),
    // so counting every one of them counted retries as failures. Only the
    // terminal emission is a request that actually gave up.
    const e = event as import("./types.js").CacheDownloadFailedEvent;
    if (!e.terminal) return;
    counters.failedDownloads++;
    counters.totalErrors++;
  });
  emitter.on("fetchSuppressed", () => {
    // Not a `totalError`: nothing went wrong here, a known failure was replayed.
    // Counted separately because it is the number that says what the feature is
    // worth - origin requests that did not happen.
    counters.suppressedRequests++;
  });

  // Lifecycle records come off the bus rather than from each producer, so they
  // are emitted once and in one auditable place. Attaches only the listeners the
  // configured level would actually use - see logging/bus-log.ts.
  // Keys currently being traced above the cache's level, by `logLevel` on a
  // single call. Ref-counted, because two concurrent gets for one key may ask
  // for different levels and the more verbose one should win while it lasts.
  const tracedCacheKeys = new Map<string, { level: LogLevel; claims: number }>();
  const busLog = logBusEvents(emitter, log, {
    sizeOf: (cacheKey) => metadata.get(cacheKey)?.size,
    levelFor: (cacheKey) => tracedCacheKeys.get(cacheKey)?.level,
  });

  /**
   * Trace one key above the cache's level for the life of one request. Returns
   * the release, which must run whatever the request's outcome - a leaked claim
   * would leave the cache permanently verbose for that key.
   */
  function traceKey(cacheKey: string, level: LogLevel): () => void {
    const releaseVerbose = busLog.retainVerbose();
    const existing = tracedCacheKeys.get(cacheKey);
    if (existing === undefined) {
      tracedCacheKeys.set(cacheKey, { level, claims: 1 });
    } else {
      existing.claims += 1;
      if (LOG_LEVELS[level] < LOG_LEVELS[existing.level]) existing.level = level;
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      releaseVerbose();
      const entry = tracedCacheKeys.get(cacheKey);
      if (entry !== undefined && --entry.claims === 0) tracedCacheKeys.delete(cacheKey);
    };
  }

  let initialized = false;
  /**
   * The first init, while it is still running.
   *
   * `initialized` alone cannot gate this: it only becomes true after both
   * awaits, so every caller arriving inside that window saw `false` and
   * started its own `metadata.load()`. That window is wide open at startup -
   * the un-awaited reconciliation pass below opens it during construction -
   * so a default cold start read the whole index twice, and
   * `Promise.all([get(a), get(b), get(c)])` read it three times.
   *
   * The waste was the smaller half. `load()` re-`set`s every key from disk, so
   * a load finishing late overwrites entries an earlier one already handed to
   * a caller, discarding whatever that caller had since recorded on them
   * (`accessCount`, `lastAccessed`) if the coalesced write-back had not yet
   * persisted it. Silently, and only under concurrency.
   */
  let initPromise: Promise<void> | null = null;

  function ensureInitialized(): Promise<void> {
    if (initialized) return Promise.resolve();
    initPromise ??= (async () => {
      await metadata.load();
      await eviction.start();
      initialized = true;
    })().catch((err: unknown) => {
      // A failed init must not be remembered as the answer for every later
      // call - drop it so the next one can try again, which is what the
      // un-memoized version did by leaving `initialized` false.
      initPromise = null;
      throw err;
    });
    return initPromise;
  }

  function touchActivity(): void {
    eviction.markActive();
  }

  // ─── Public API ──────────────────────────────────────────

  function resolveGetArgs(
    urlOrOptions: string | (CacheRequestOptions & { cacheKey: string }),
    maybeOptions?: CacheRequestOptions,
  ): { url: string; options: CacheRequestOptions } {
    if (typeof urlOrOptions === "string") {
      return { url: urlOrOptions, options: maybeOptions ?? {} };
    }
    return { url: "", options: urlOrOptions };
  }

  /**
   * The log a single request should use: the cache's, unless the call asked for
   * a different level.
   */
  function requestLog(options: { logLevel?: LogLevel }): Log {
    return options.logLevel === undefined ? log : log.at(options.logLevel);
  }

  function get(
    urlOrOptions: string | (CacheRequestOptions & { cacheKey: string }),
    maybeOptions?: CacheRequestOptions
  ): Handle {
    const { url, options } = resolveGetArgs(urlOrOptions, maybeOptions);
    // One request's level, when the caller asked to trace just this URL. The
    // cache's own log is used unchanged otherwise, so the common path allocates
    // nothing.
    const log = requestLog(options);
    // Dead-argument guard: when a resolver is active it mints the fetch URL
    // from the (cacheKey-derived) key, so a URL passed alongside an explicit
    // cacheKey is used by nobody - not for the key (cacheKey wins) and not for
    // the fetch (the resolver overrides it). Flag the redundant call.
    if (url && options.cacheKey && (options.resolveSignedUrl ?? config.resolveSignedUrl)) {
      log.warn("api.misuse", {
        method: "get",
        reason: "url-ignored-by-resolver",
        cacheKey: options.cacheKey,
        url,
        message:
          "a signed-URL resolver is active, so the URL argument is ignored - the resolver mints " +
          "the fetch URL from the cacheKey. Use get({ cacheKey }) for key-addressed requests, " +
          "or drop the cacheKey to fetch this URL.",
      });
    }
    // Note: don't synthesize a default priority here - that would clobber a
    // stored entry.priority via applyRequestDefaultsToEntry on a bare get().
    // The strategy engine + queue resolve the effective priority via
    // resolveFetchContext (call > entry > "normal"). Forwarding stays explicit
    // when the caller passed one.
    const priority = options.priority;
    const cacheKey = resolveCacheKey(url, options, config, log);

    const revalidation: { promise?: Promise<import("./types.js").CachedMedia | null> } = {};

    // §P1.5g: `mediaRequested` is per-caller observability - emit here,
    // outside the in-flight-dedup path inside `fetchAndStore`. K concurrent
    // `get()` calls for the same key all record their `mediaRequested`.
    emitter.emit({
      type: "mediaRequested",
      timestamp: Date.now(),
      cacheKey,
      url,
    });

    // §Manifest: an HLS/DASH manifest URL (by extension/format override, or an
    // explicit `composite` block) routes into the member path - bare manifest =
    // text-only; `variant`/`range` warm the covering segments. Branches above
    // the generic byte-range path because here `range` means *seconds → segments*.
    const manifestKind: ManifestKind | null =
      options.composite?.format ?? detectManifestKind(url);
    if (manifestKind && url) {
      return getManifest(url, cacheKey, manifestKind, options);
    }

    // §Range: a `range` window routes `get()` into the composite offset path -
    // resolve to exactly the requested bytes (cache-first, gap-fill from the
    // network) instead of the whole-asset strategy engine.
    if (options.range) {
      return getRange(url, cacheKey, options);
    }

    // Outer cancel/priority controller - forwarded to the queue handle when
    // the strategy path decides to do a coalesced fetch. Every caller gets
    // its own outer AbortController so caller-level `cancel()` stays
    // subscriber-aware (see DownloadQueue.enqueue: dec subscribers, only
    // abort the leader when the last one cancels).
    let queueHandle: { cancel: () => void; setPriority: (p: Priority) => void } | null = null;
    const outerAbort = new AbortController();
    // When the caller aborts their `options.signal` directly (as opposed to
    // calling `handle.cancel()`), we must ALSO tell the queue this
    // subscriber is leaving - otherwise the queue's own internal signal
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

    // The claim covers the whole lifecycle, including the bus events the
    // strategy emits, and is released on settle whatever the outcome.
    const releaseTrace = options.logLevel === undefined ? null : traceKey(cacheKey, options.logLevel);

    const promise: Promise<CachedMedia> = (async () => {
      await ensureInitialized();
      touchActivity();
      // Cross-realm coherence (§9.6): re-read this key from the backing index
      // before the strategy consults the local copy. No-op unless
      // indexCoherence.readThrough is enabled.
      await metadata.refreshFromBackend(cacheKey);

      const optionsWithSignal: CacheRequestOptions = {
        ...options,
        signal: outerAbort.signal,
      };
      if (priority !== undefined) optionsWithSignal.priority = priority;

      // §Plugin-v2: fires once per get() call, before key-resolution /
      // cache lookup / network. Plugins wanting early-exit on a specific
      // request throw here and are caught by the handlerDidError recovery.
      await plugins.runRequestWillStart(url, cacheKey, optionsWithSignal);

      // `cancel()` is synchronous and usually comes straight after `get()`, before
      // any of the awaits above have let the download reach the queue - so there
      // was no queue handle to withdraw, and the transfer would run anyway.
      if (outerAbort.signal.aborted) throw createAbortError("Download cancelled");

      try {
        const outcome = await resolveWithStrategy(url, optionsWithSignal, {
          ...strategyCtx,
          log,
          queue,
          onQueueHandle: (h) => {
            queueHandle = h;
            if (outerAbort.signal.aborted) h.cancel();
          },
        });

        revalidation.promise = outcome.revalidationPromise;
        const result = outcome.result;

        if (optionsWithSignal.pinned) {
          const resultKey = result.metadata.cacheKey;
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
        const fallback = await plugins.runHandlerDidError(url, cacheKey, options, err);
        if (fallback) return fallback;
        throw err;
      } finally {
        releaseTrace?.();
      }
    })();

    return createHandle({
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
      cacheKey,
      log,
      emitter,
      revalidate: (opts) => revalidateWithMedia(cacheKey, opts),
    });
  }

  /**
   * Ranged `get()` - resolve a single asset to exactly the requested byte
   * window, served from (and persisted into) the composite offset store under
   * the same parent `cacheKey` a whole-asset `get()`/`stream()` would use.
   *
   * - **`{ fromBytes, toBytes }`** - exact. Cache-first: serve cached coverage,
   *   gap-fill the missing sub-ranges with `Range` requests, write them back,
   *   then resolve the contiguous window from `fromBytes` (clamped to what the
   *   server could serve, so a window past EOF degrades gracefully).
   * - **`{ fromSeconds, toSeconds }`** - a generic asset is not time-addressable here
   *   (HLS/DASH seconds land in the manifest path, Phase 1.5), so this is a
   *   **soft reject**: `warn` + `handle.error`, no network, no throw.
   *
   * Strategy gating mirrors the engine: `cache-only` never hits the network;
   * `network-only` fetches the window into memory, reading and writing no
   * cache, and returns it as a blob `src`;
   * `network-first`/SWR fetch only the missing sub-ranges (revalidating
   * arbitrary byte windows isn't meaningful).
   */
  /**
   * Resolve a `{ fromSeconds, toSeconds }` window to a `[fromBytes, toBytes)` byte range
   * for a progressive (single-file) MP4, using the asset's moov via a transient
   * {@link createStreamingSession} - keyframe-aligned where the sample table is
   * present, proportional (duration↔size) otherwise. This is the same offset
   * machinery `stream()`/prefetch use, so a section warmed by `get({ range })`
   * lines up with what the player reads back.
   *
   * Returns `null` (→ caller soft-misses) when the asset isn't time-addressable:
   * no reachable moov (non-MP4 / fragmented-without-index), no range support, a
   * `cache-only` miss, or no URL/resolver to fetch the moov. The transient
   * session reads/writes the *same* `config.storage` under `cacheKey` as the
   * composite entry, so a moov region it fetches is reused (default storage
   * mode; a `segmented`-mode entry may refetch the moov region once - harmless).
   */
  async function resolveSecondsWindow(
    url: string,
    cacheKey: string,
    range: TimeRange,
    ctx: {
      strategy: Strategy;
      headers?: Record<string, string>;
      credentials?: RequestCredentials;
      retry?: CacheRequestOptions["retry"];
      timeouts?: CacheRequestOptions["timeouts"];
      resolveSignedUrl?: CacheRequestOptions["resolveSignedUrl"];
      signal: AbortSignal;
    },
  ): Promise<{ fromBytes: number; toBytes: number } | null> {
    const resolveSignedUrl = ctx.resolveSignedUrl ?? config.resolveSignedUrl;
    // Need a byte source: either a real URL or a resolver that mints one.
    if (!url && !resolveSignedUrl) return null;

    const sessionRangeStore = new RangeStore(config.storage, undefined, {}, log);
    const session = createStreamingSession(
      cacheKey,
      url,
      sessionRangeStore,
      fetcher,
      emitter,
      {
        log,
        strategy: ctx.strategy,
        headers: ctx.headers,
        credentials: ctx.credentials,
        resolveSignedUrl,
        retryOptions: resolveRetryOptions(ctx.retry, config.retry) ?? undefined,
        timeouts: ctx.timeouts,
        signal: ctx.signal,
      },
    );

    try {
      const fromMs = Math.max(0, (range.fromSeconds ?? 0) * 1000);
      const toMs = Math.max(0, (range.toSeconds ?? 0) * 1000);
      const fromBytes = await session.getByteOffsetForTime(fromMs);
      if (fromBytes == null) return null;
      let toBytes = await session.getByteOffsetForTime(toMs);
      if (toBytes == null) return null;
      // toSeconds at/after the end resolves to the last keyframe or `totalSize`;
      // widen a collapsed/short window to EOF so the requested span is covered.
      if (toBytes <= fromBytes) {
        const total = session.totalSize;
        if (total && total > fromBytes) toBytes = total;
        else return null;
      }
      return { fromBytes, toBytes };
    } catch (err) {
      // Returning null makes the caller skip the section entirely, so a request
      // in seconds quietly warms nothing at all.
      log.warn("video.probe_resolved", {
        cacheKey: cacheKey,
        reason: "seconds-window-failed",
        url,
        error: asError(err),
      });
      return null;
    } finally {
      session.abort();
    }
  }

  /** The result of a ranged `get()`: the window's bytes, already in hand. */
  function windowMedia(
    bytes: ArrayBuffer,
    entry: CacheEntry,
    src: string,
    fromCache: boolean,
  ): CachedMedia {
    return {
      src,
      status: fromCache ? "cached" : "downloaded",
      metadata: entry,
      fromCache,
      async data() {
        return bytes;
      },
      async text() {
        return new TextDecoder().decode(bytes);
      },
      async json<T = unknown>() {
        return JSON.parse(new TextDecoder().decode(bytes)) as T;
      },
      // A window already has a blob URL as its `src`; hand back that one
      // rather than minting a second over the same bytes.
      objectUrl: async () => src,
    };
  }

  function getRange(
    url: string,
    cacheKey: string,
    options: CacheRequestOptions,
  ): Handle {
    const log = requestLog(options);
    const range = options.range!;
    // Network-only fetches the window and keeps it in memory only. Known before
    // the request runs so the synchronous `src` agrees; an unknown strategy is
    // reported by the request itself.
    let unstored = false;
    try {
      unstored = streamsIntoMemory(strategyFor(options.strategy));
    } catch {
      /* rejected below */
    }
    const outerAbort = new AbortController();
    const onCallerAbort = () => outerAbort.abort();
    if (options.signal) {
      if (options.signal.aborted) onCallerAbort();
      else options.signal.addEventListener("abort", onCallerAbort, { once: true });
    }

    const promise: Promise<CachedMedia> = (async () => {
      const strategy = strategyFor(options.strategy);
      const flags = streamingFlags(streamingBehaviourOf(strategy));
      const preferCache = flags.readCache;
      const allowNetwork = flags.network;

      await ensureInitialized();
      touchActivity();

      // Resolve the byte window. An exact `{ fromBytes, toBytes }` passes straight
      // through; a `{ fromSeconds, toSeconds }` window is resolved against the asset's
      // moov (keyframe-aligned, with a proportional fallback) via a transient
      // streaming session - the same machinery stream()/prefetch use. When the
      // asset isn't time-addressable (no reachable moov / not range-capable, or
      // a cache-only miss), it's a soft miss: warn + null, no throw, no fetch.
      let fromBytes: number;
      let toBytes: number;
      if (isTimeRange(range)) {
        const resolved = await resolveSecondsWindow(url, cacheKey, range, {
          strategy,
          headers: options.headers,
          credentials: options.credentials,
          retry: options.retry,
          timeouts: options.timeouts,
          resolveSignedUrl: options.resolveSignedUrl,
          signal: outerAbort.signal,
        });
        if (!resolved) {
          log.warn("api.misuse", {
            method: "get",
            reason: "time-range-unresolvable",
            cacheKey: cacheKey,
            url,
            fromBytes: range.fromSeconds,
            message:
              `range { fromSeconds: ${range.fromSeconds}, toSeconds: ${range.toSeconds} } is not resolvable - ` +
              "needs a time-addressable asset (an indexed MP4 with a reachable moov, or an " +
              "HLS/DASH manifest). No bytes fetched.",
          });
          emitter.emit({ type: "cacheMiss", timestamp: Date.now(), cacheKey, url });
          return null as unknown as CachedMedia;
        }
        fromBytes = resolved.fromBytes;
        toBytes = resolved.toBytes;
      } else {
        fromBytes = range.fromBytes;
        toBytes = range.toBytes;
      }

      if (toBytes <= fromBytes) {
        throw new ConfigError(
          `range { fromBytes: ${fromBytes}, toBytes: ${toBytes} } is empty - toBytes must exceed fromBytes`,
        );
      }

      const startedAt = Date.now();
      const fetchHeaders = { ...config.headers, ...options.headers };
      const fetchCredentials = options.credentials ?? config.credentials;

      async function resolveFetchUrl(): Promise<string> {
        let fetchUrl = url;
        const resolver = options.resolveSignedUrl ?? config.resolveSignedUrl;
        if (resolver) fetchUrl = normalizeResolverResult(await resolver(cacheKey)).url;
        if (!fetchUrl) {
          throw new ConfigError(
            `get({ range }) for "${cacheKey}" needs a URL or a resolveSignedUrl resolver`,
          );
        }
        return fetchUrl;
      }

      // Network-only holds the window in memory: no composite, no entry.
      if (unstored) {
        const result = await fetchRange(await resolveFetchUrl(), fromBytes, toBytes, fetcher, {
          headers: fetchHeaders,
          credentials: fetchCredentials,
          signal: outerAbort.signal,
          timeouts: options.timeouts,
        });
        // A server that ignored Range sent the whole file from 0.
        const end = Math.min(toBytes, result.fromBytes + result.data.byteLength);
        if (result.fromBytes > fromBytes || end <= fromBytes) {
          emitter.emit({ type: "cacheMiss", timestamp: Date.now(), cacheKey, url });
          return null as unknown as CachedMedia;
        }
        const bytes = result.data.slice(fromBytes - result.fromBytes, end - result.fromBytes);
        emitter.emit({
          type: "downloadCompleted",
          timestamp: Date.now(),
          cacheKey,
          url,
          size: bytes.byteLength,
          latencyMs: Date.now() - startedAt,
        });
        const contentType = result.contentType ?? "application/octet-stream";
        return windowMedia(
          bytes,
          { cacheKey, url, contentType, size: bytes.byteLength, totalBytes: result.totalSize } as CacheEntry,
          blobSrcForWindow(bytes, contentType, "a ranged read"),
          false,
        );
      }

      const requested = toBytes - fromBytes;
      const entryHandle = compositeManager.composite(cacheKey, options);

      // 1. Cache-first read of the exact window.
      let fromCacheHit = false;
      let data: ArrayBuffer | null =
        preferCache
          ? await entryHandle.readChunk(fromBytes, requested)
          : null;
      if (data) fromCacheHit = true;

      // 2. Miss → gap-fill from the network (unless cache-only).
      if (!data) {
        if (!allowNetwork) {
          emitter.emit({ type: "cacheMiss", timestamp: Date.now(), cacheKey, url });
          return null as unknown as CachedMedia;
        }

        const fetchUrl = await resolveFetchUrl();
        const coverage = await entryHandle.ranges();
        const gaps = computeGaps(coverage, fromBytes, toBytes);
        for (const gap of gaps) {
          if (outerAbort.signal.aborted) throw createAbortError();
          const result = await fetchRange(fetchUrl, gap.fromBytes, gap.toBytes, fetcher, {
            headers: fetchHeaders,
            credentials: fetchCredentials,
            signal: outerAbort.signal,
            timeouts: options.timeouts,
          });
          // Server ignored Range (200) → it returned the whole file from 0.
          await entryHandle.writeChunk(result.fromBytes, result.data);
          if (!result.supportsRanges) break;
        }

        // Resolve the contiguous window from `fromBytes`, clamped to what the
        // server could actually serve (handles a window that runs past EOF).
        const cov = await entryHandle.ranges();
        const effEnd = Math.min(toBytes, contiguousFrom(cov, fromBytes));
        if (effEnd <= fromBytes) {
          emitter.emit({ type: "cacheMiss", timestamp: Date.now(), cacheKey, url });
          return null as unknown as CachedMedia;
        }
        data = await entryHandle.readChunk(fromBytes, effEnd - fromBytes);
        if (!data) {
          emitter.emit({ type: "cacheMiss", timestamp: Date.now(), cacheKey, url });
          return null as unknown as CachedMedia;
        }
        emitter.emit({
          type: "downloadCompleted",
          timestamp: Date.now(),
          cacheKey,
          url,
          size: data.byteLength,
          latencyMs: Date.now() - startedAt,
        });
      } else {
        emitter.emit({
          type: "cacheHit",
          timestamp: Date.now(),
          cacheKey,
          url,
          size: data.byteLength,
          latencyMs: Date.now() - startedAt,
        });
      }

      await eviction.enforceSizeLimit();

      const bytes = data;
      // Aggregated, not the raw row: a ranged read's bytes live in the packed
      // chunk table, so the row itself reports 0. `listAll()` and `getEntry()`
      // already aggregate for exactly this reason and say they must not
      // disagree about the same entry - this path was the one that did, which
      // is why a window that did arrive was reported as zero bytes by every
      // facade mapping a size off the returned entry.
      const entry =
        getEntrySync(cacheKey) ??
        metadata.createEntry(cacheKey, url || cacheKey, cacheKey, { size: bytes.byteLength });
      const contentType = entry.contentType ?? "application/octet-stream";

      // Without a SW the consumer-visible `src` is a blob over the requested
      // window (a fixed byte slice); with a SW it's the original URL (the SW
      // serves the 206 from the same composite store).
      let src: string;
      if (swControlled && url) {
        src = instanceTag ? appendInstanceTag(url, instanceTag) : url;
      } else {
        src = blobSrcForWindow(bytes, contentType, "a ranged read");
      }
      return windowMedia(bytes, entry, src, fromCacheHit);
    })();

    return createHandle({
      promise,
      cancel: onCallerAbort,
      setPriority: () => {},
      immediateSrc: swControlled && url && !unstored
        ? (instanceTag ? appendInstanceTag(url, instanceTag) : url)
        : null,
      // Bytes come from the CachedMedia's pre-built blob/url, not a whole-asset
      // storage read keyed by `cacheKey` (range bytes live as composite fragments).
      storage: undefined,
      cacheKey,
      emitter,
      log,
      revalidate: (opts) => revalidateWithMedia(cacheKey, opts),
    });
  }

  /**
   * Fetch a single member into the composite, honouring the strategy's
   * streaming behaviour + per-class TTL, and return its bytes. Cache-first
   * reads a present member; `cache-only` never hits the network (throws on a
   * miss so the caller can surface it); network-first falls back to a cached
   * member when the fetch fails; network-only never writes.
   */
  async function warmMember(
    entry: CompositeEntry,
    plan: { id: string; url: string; kind: MemberPlan["kind"]; byteRange?: { offset: number; length: number } },
    ctx: {
      flags: StreamingFlags;
      ttl?: number;
      headers?: Record<string, string>;
      credentials?: RequestCredentials;
      signal: AbortSignal;
    },
  ): Promise<{ data: ArrayBuffer; fetched: boolean }> {
    const members = entry.members();
    const { flags } = ctx;

    if (flags.readCache && (await members.has(plan.id))) {
      const cached = await members.read(plan.id);
      if (cached) return { data: cached, fetched: false };
    }
    if (!flags.network) {
      throw new Error(`cache-only: member "${plan.id}" not cached`);
    }

    if (ctx.signal.aborted) throw createAbortError();

    let data: ArrayBuffer;
    try {
      data = await fetchMember(plan, ctx);
    } catch (err) {
      if (!flags.fallbackToCacheOnError || isCancellation(err)) throw err;
      const cached = (await members.has(plan.id)) ? await members.read(plan.id) : null;
      if (!cached) throw err;
      // The caller receives bytes and cannot tell they are the cached ones,
      // so this is the only sign the network leg failed.
      log.warn("video.member_failed", {
        memberId: plan.id,
        url: plan.url,
        reason: "network-first-fell-back-to-cache",
        error: asError(err),
      });
      return { data: cached, fetched: false };
    }

    if (flags.writeCache) {
      await members.write(plan.id, data, ctx.ttl != null ? { ttl: ctx.ttl } : undefined);
    }
    return { data, fetched: true };
  }

  async function fetchMember(
    plan: { id: string; url: string; byteRange?: { offset: number; length: number } },
    ctx: { headers?: Record<string, string>; credentials?: RequestCredentials; signal: AbortSignal },
  ): Promise<ArrayBuffer> {
    let data: ArrayBuffer;
    if (plan.byteRange) {
      const r = await fetchRange(
        plan.url,
        plan.byteRange.offset,
        plan.byteRange.offset + plan.byteRange.length,
        fetcher,
        { headers: ctx.headers, credentials: ctx.credentials, signal: ctx.signal },
      );
      data = r.data;
    } else {
      const resp = await fetcher(plan.url, {
        headers: ctx.headers,
        credentials: ctx.credentials,
        signal: ctx.signal,
      });
      if (!resp.ok) {
        throw new Error(`Failed to fetch member "${plan.id}" - HTTP ${resp.status}`);
      }
      data = await resp.arrayBuffer();
    }
    return data;
  }

  /**
   * Manifest-aware `get()` - HLS/DASH. A **bare** manifest get caches just the
   * manifest text (one member, classified `manifest`) and never downloads video.
   * When `variant` and/or `range` is given it parses the manifest, selects a
   * variant (highest-bitrate default), windows the covering segments, and warms
   * them - plus init/map + (HLS) AES keys - into the member store of the parent
   * `cacheKey`. Resolves to a {@link CachedMedia} over the manifest text; the parent
   * key is what the player/adapter reads from.
   */
  function getManifest(
    url: string,
    cacheKey: string,
    kind: ManifestKind,
    options: CacheRequestOptions,
    // When present, member warms are tolerant (per-member try/catch) and the
    // warmed/failed tallies are written here. Used by `warmVideoSection`, which
    // returns a `WarmVideoSectionResult`; a plain `get()` leaves this undefined
    // and keeps its fail-fast behavior.
    warm?: { warmed: number; failed: number },
  ): Handle {
    const log = requestLog(options);
    const outerAbort = new AbortController();
    const onCallerAbort = () => outerAbort.abort();
    if (options.signal) {
      if (options.signal.aborted) onCallerAbort();
      else options.signal.addEventListener("abort", onCallerAbort, { once: true });
    }

    const co = options.composite;
    const wantsSegments = options.range !== undefined || co?.bitrate !== undefined;
    const manifestTtl = co?.manifestTtl;
    const segmentTtl = co?.segmentTtl;
    const keyTtl = co?.keyTtl;

    const promise: Promise<CachedMedia> = (async () => {
      const flags = streamingFlagsFor(options.strategy);
      await ensureInitialized();
      touchActivity();

      let manifestUrl = url;
      const resolver = options.resolveSignedUrl ?? config.resolveSignedUrl;
      if (resolver) {
        const resolved = normalizeResolverResult(await resolver(cacheKey));
        if (resolved.url) manifestUrl = resolved.url;
      }

      const entry = compositeManager.composite(cacheKey, {
        ...options,
        composite: { ...co, format: kind },
      });
      const startedAt = Date.now();
      const baseCtx = {
        flags,
        // Cache-level credentials count here too. Every member of a composite
        // goes to the same origin as the `get()` that would have fetched it
        // whole, so an `Authorization` set once on the cache has to reach the
        // manifest and segments as well - otherwise auth appears to work until
        // the asset happens to be HLS.
        headers: { ...config.headers, ...options.headers },
        credentials: options.credentials ?? config.credentials,
        signal: outerAbort.signal,
      };

      // 1. Manifest text member (always) - classified for a short TTL.
      const manifest = await warmMember(
        entry,
        { id: "manifest", url: manifestUrl, kind: "manifest" },
        { ...baseCtx, ttl: manifestTtl },
      );
      const manifestBytes = manifest.data;
      const manifestText = new TextDecoder().decode(manifestBytes);
      let downloaded = manifest.fetched;
      if (warm) warm.warmed++;

      // 2. Warm segments only when variant/range asks for them.
      if (wantsSegments) {
        const plans = await planManifestMembers(
          kind,
          manifestText,
          manifestUrl,
          entry,
          options,
          baseCtx,
        );
        for (const p of plans) {
          const ttl =
            p.kind === "key"
              ? keyTtl
              : p.kind === "manifest" || p.kind === "playlist"
                ? manifestTtl
                : segmentTtl;
          if (warm) {
            // Tolerant warm: a single unreachable segment shouldn't sink the
            // whole section - tally it and keep warming the rest.
            try {
              const res = await warmMember(entry, p, { ...baseCtx, ttl });
              if (res.fetched) downloaded = true;
              warm.warmed++;
            } catch (err) {
              // The caller receives a count of failures; only this record says
              // which member failed and why.
              log.warn("video.member_failed", {
                memberId: p.id,
                url: p.url,
                cacheKey: cacheKey,
                reason: "warm-section",
                error: asError(err),
              });
              warm.failed++;
            }
          } else {
            const res = await warmMember(entry, p, { ...baseCtx, ttl });
            if (res.fetched) downloaded = true;
          }
        }
      }

      await eviction.enforceSizeLimit();

      // Aggregated for the same reason as the ranged path above: an adaptive
      // parent holds every segment in the chunk table and nothing on the row.
      const parentEntry =
        getEntrySync(cacheKey) ??
        metadata.createEntry(cacheKey, url, cacheKey, { size: manifestBytes.byteLength });
      const contentType =
        kind === "hls" ? "application/vnd.apple.mpegurl" : "application/dash+xml";

      // Player/adapter reads from the parent (manifest) URL; without a SW the
      // consumer can still read the manifest text off the blob.
      let src: string;
      if (swControlled && url) {
        src = instanceTag ? appendInstanceTag(url, instanceTag) : url;
      } else {
        // A manifest is a member: an (offset, len) window into the parent's
        // synthetic space, not a standalone file. Same shape as a ranged read.
        src = blobSrcForWindow(manifestBytes, contentType, "a manifest");
      }

      emitter.emit({
        type: downloaded ? "downloadCompleted" : "cacheHit",
        timestamp: Date.now(),
        cacheKey,
        url,
        size: manifestBytes.byteLength,
        latencyMs: Date.now() - startedAt,
      } as CacheEvent);

      const media: CachedMedia = {
        src,
        status: downloaded ? "downloaded" : "cached",
        metadata: parentEntry,
        fromCache: !downloaded,
        async data() {
          return manifestBytes;
        },
        async text() {
          return manifestText;
        },
        async json<T = unknown>() {
          return JSON.parse(manifestText) as T;
        },
        // Already a blob URL over the manifest window (see `src` above).
        objectUrl: async () => src,
      };
      return media;
    })();

    return createHandle({
      promise,
      cancel: onCallerAbort,
      setPriority: () => {},
      immediateSrc: swControlled && url
        ? (instanceTag ? appendInstanceTag(url, instanceTag) : url)
        : null,
      storage: undefined,
      cacheKey,
      emitter,
      log,
      revalidate: (opts) => revalidateWithMedia(cacheKey, opts),
    });
  }

  /**
   * Parse a manifest + select a variant + window segments into a member fetch
   * plan. HLS masters need a second fetch (the chosen media playlist, itself
   * cached as a `playlist` member) before segments are known; DASH resolves
   * from the single MPD.
   */
  async function planManifestMembers(
    kind: ManifestKind,
    manifestText: string,
    manifestUrl: string,
    entry: CompositeEntry,
    options: CacheRequestOptions,
    baseCtx: {
      flags: StreamingFlags;
      headers?: Record<string, string>;
      credentials?: RequestCredentials;
      signal: AbortSignal;
    },
  ): Promise<MemberPlan[]> {
    const bitratePref = parseBitrate(options.composite?.bitrate);
    const range =
      options.range && "fromSeconds" in options.range ? options.range : undefined;

    if (kind === "hls") {
      const playlist = parseHlsManifest(manifestText, manifestUrl);
      if (playlist.type === "media") {
        return planHlsMediaMembers(playlist, range);
      }
      // Master: pick a variant, fetch + cache its media playlist, then window it.
      const infos = hlsVariantInfos(playlist);
      const idx = selectVariantIndex(infos, bitratePref);
      if (idx < 0) return [];
      const variantUrl = playlist.variants[idx].uri;
      const playlist2 = await warmMember(
        entry,
        { id: variantUrl, url: variantUrl, kind: "playlist" },
        { ...baseCtx, ttl: options.composite?.manifestTtl },
      );
      const media = parseHlsManifest(new TextDecoder().decode(playlist2.data), variantUrl);
      if (media.type !== "media") return [];
      return planHlsMediaMembers(media, range);
    }

    // DASH - single MPD carries everything.
    const mpd = parseDashMpd(manifestText, manifestUrl);
    const reps = collectDashVideoReps(mpd);
    if (reps.length === 0) return [];
    const idx = selectVariantIndex(reps.map(dashVariantInfo), bitratePref);
    const rep = reps[idx < 0 ? 0 : idx];
    return planDashMembers(rep, range);
  }

  async function put(
    url: string | null,
    data: PutData,
    options: CacheRequestOptions = {}
  ): Promise<string> {
    if (url == null && !options.cacheKey) {
      throw new Error("put: cacheKey required when url is null");
    }

    await ensureInitialized();
    touchActivity();

    const cacheKey =
      options.cacheKey ?? resolveCacheKey(url as string, options, config, log);
    const storedUrl = url ?? "";
    const ct = (options.headers?.["Content-Type"] ?? options.headers?.["content-type"]) as string | undefined;

    let storedBytes: number;
    let resolvedFilename: string;

    if (isPutFilePath(data)) {
      const installed = await installFromPath(cacheKey, data, ct);
      storedBytes = installed.size;
      resolvedFilename = options.filename ?? installed.basename ?? cacheKey;
    } else {
      const buffer = toArrayBuffer(data);
      await config.storage.write(cacheKey, buffer, ct ? { contentType: ct } : undefined);
      storedBytes = buffer.byteLength;
      resolvedFilename = options.filename ?? cacheKey;
    }

    const entry = metadata.createEntry(cacheKey, storedUrl, resolvedFilename, {
      strategy: strategyTypeOf(options.strategy),
      // Same inheritance as a fetched entry, and as the C++ core's put(): there
      // are no response headers to fall back on here, so an omitted ttl means
      // the cache default and nothing else.
      ttl: options.ttl ?? config.ttl,
      tags: options.tags,
      version: options.version,
      contentType: ct ?? null,
      size: storedBytes,
      totalBytes: storedBytes,
      headers: options.headers,
    });

    if (options.pinned) entry.pinned = true;
    applyRequestDefaultsToEntry(entry, options);

    metadata.set(cacheKey, entry);
    await metadata.persist();

    emitter.emit({
      type: "cacheStored",
      timestamp: Date.now(),
      cacheKey,
      url: storedUrl,
    });

    await eviction.enforceSizeLimit();
    return cacheKey;
  }

  // --- put() helpers -------------------------------------------------------

  /** Normalise binary / base64 input to a clean ArrayBuffer slice. */
  function toArrayBuffer(data: Exclude<PutData, PutFilePath>): ArrayBuffer {
    if (typeof data === "string") {
      // Base64 - `string` is unambiguously base64 at put-time (file paths
      // go through the `{ path }` shape).
      return decodeBase64(data);
    }
    if (data instanceof Uint8Array) {
      return data.buffer.slice(
        data.byteOffset,
        data.byteOffset + data.byteLength,
      ) as ArrayBuffer;
    }
    return data;
  }

  /**
   * Adopt a file from disk into storage. Uses the storage adapter's optional
   * `writeFromPath` for zero-copy when available (Node FS), otherwise falls
   * back to `fs.readFile` + `write`. Throws a clear error when no Node fs is
   * reachable (browser / service worker) - the file-path variant has no
   * web equivalent.
   */
  async function installFromPath(
    cacheKey: string,
    spec: PutFilePath,
    contentType?: string,
  ): Promise<{ size: number; basename: string }> {
    if (!spec.path) {
      throw new Error("put: PutFilePath.path must be a non-empty string");
    }
    // Normalise common URI prefixes (e.g. `file:///abs/path` from
    // `expo-file-system` / Capacitor `Filesystem.getUri()`) so storage
    // adapters and `fs.readFile` get a plain absolute path.
    const srcPath = stripFileUriScheme(spec.path);
    const basename = pathBasename(srcPath);
    const writeOpts = contentType ? { contentType } : undefined;

    if (typeof config.storage.writeFromPath === "function") {
      const size = await config.storage.writeFromPath(cacheKey, srcPath, {
        ...writeOpts,
        move: spec.move === true,
      });
      return { size, basename };
    }

    // Fallback: best-effort `fs.readFile` + `write` (Node only).
    const fs = await loadNodeFs();
    if (!fs) {
      throw new Error(
        "put: file-path input ({ path }) is not supported on this " +
          "platform - pass an ArrayBuffer / Uint8Array / base64 string " +
          "instead. (Browsers and service workers have no real-FS path " +
          "the cache can rename or copy from.)",
      );
    }
    const buf = await fs.readFile(srcPath);
    const ab = buf.buffer.slice(
      buf.byteOffset,
      buf.byteOffset + buf.byteLength,
    ) as ArrayBuffer;
    await config.storage.write(cacheKey, ab, writeOpts);
    if (spec.move === true) {
      try {
        await fs.unlink(srcPath);
      } catch (err) {
        // The bytes are already committed; this only leaves the source file
        // behind, occupying space nothing will reclaim.
        log.debug("storage.delete_failed", {
          reason: "import-source",
          path: srcPath,
          error: asError(err),
        });
      }
    }
    return { size: ab.byteLength, basename };
  }

  /**
   * Merge a batch's `sharedOptions` with one item's `options`: shallow,
   * item-wins per field - except `tags`, which are UNIONED (deduped) so a
   * shared batch tag survives alongside per-item tags. `priority` defaults to
   * `"low"` when neither layer set it.
   */
  function mergePrefetchOptions(
    shared: CacheRequestOptions,
    item: CacheRequestOptions = {}
  ): CacheRequestOptions {
    const merged: CacheRequestOptions = { ...shared, ...item };
    if (shared.tags || item.tags) {
      merged.tags = Array.from(
        new Set([...(shared.tags ?? []), ...(item.tags ?? [])])
      );
    }
    merged.priority = merged.priority ?? "low";
    return merged;
  }

  async function prefetch(
    input: string | string[] | PrefetchItem[],
    sharedOptions: CacheRequestOptions = {}
  ): Promise<void> {
    // Normalize the three call forms to one per-URL entry list.
    let items: PrefetchItem[];
    let shared = sharedOptions;
    if (typeof input === "string") {
      // Single URL: `sharedOptions` are *this URL's* options (cacheKey allowed).
      items = [{ url: input, options: sharedOptions }];
      shared = {};
    } else if (input.length === 0) {
      return; // nothing to warm
    } else if (typeof input[0] === "string") {
      items = (input as string[]).map((url) => ({ url }));
    } else {
      items = input as PrefetchItem[];
    }

    // `cacheKey` can't be shared across a batch - every URL would collide onto
    // the same key. Strip it from the shared layer (dev-mode warn); per-item
    // `cacheKey` is honored below.
    if (shared.cacheKey !== undefined) {
      log.warn("api.misuse", {
        method: "prefetch",
        reason: "shared-cache-key",
        cacheKey: shared.cacheKey,
        message:
          "'cacheKey' cannot be set on shared options - it would collide across URLs. Ignoring " +
          "it. Set a per-item cacheKey via prefetch([{ url, options: { cacheKey } }]).",
      });
      const { cacheKey: _ignored, ...rest } = shared;
      shared = rest;
    }

    // Fire-and-forget: never reject per URL; resolve once all are settled.
    await Promise.allSettled(
      items.map((item) => get(item.url, mergePrefetchOptions(shared, item.options)))
    );
  }

  async function invalidate(
    url: string,
    options: { mode?: InvalidationMode } = {}
  ): Promise<void> {
    await ensureInitialized();
    const cacheKey = resolveCacheKey(url, {}, config);
    const mode = options.mode ?? "hard";

    await invalidateKey(cacheKey, mode);
    if (mode === "soft") await metadata.persist();

    emitter.emit({
      type: "cacheInvalidated",
      timestamp: Date.now(),
      cacheKey,
      url,
      mode,
    });
  }

  /** Soft-invalidated rows are left for the caller to persist, once per batch. */
  async function invalidateKey(cacheKey: string, mode: InvalidationMode): Promise<void> {
    if (mode === "hard") {
      await eviction.evict(cacheKey, "manual");
      return;
    }
    metadata.markStale(cacheKey);
    // Forget any remembered failure too. A soft invalidation says "check this
    // again next time", and an active suppression window would answer that
    // request from the record instead - the caller would have asked for a
    // refresh and got silence. (A hard invalidation drops the whole row, so
    // the record goes with it.)
    metadata.clearFailure(cacheKey);
  }

  async function invalidateByTag(
    tag: string,
    options: { mode?: InvalidationMode } = {},
  ): Promise<number> {
    await ensureInitialized();
    const mode = options.mode ?? "hard";
    const entries = metadata.getByTag(tag);
    for (const entry of entries) {
      await invalidateKey(entry.cacheKey, mode);
    }
    if (mode === "soft") await metadata.persist();
    return entries.length;
  }

  async function del(cacheKey: string): Promise<void> {
    await ensureInitialized();
    await eviction.evict(cacheKey, "manual");
  }

  async function invalidateMany(
    cacheKeys: string[],
    options: { mode?: InvalidationMode } = {},
  ): Promise<number> {
    await ensureInitialized();
    const mode = options.mode ?? "hard";
    let found = 0;
    for (const cacheKey of cacheKeys) {
      if (metadata.get(cacheKey) !== null) found++;
      await invalidateKey(cacheKey, mode);
    }
    if (mode === "soft") await metadata.persist();
    return found;
  }

  async function revalidate(
    cacheKey: string,
    options: RevalidateOptions = {},
  ): Promise<RevalidateResult> {
    return (await revalidateWithMedia(cacheKey, options)).result;
  }

  /**
   * {@link revalidate} with the refetched result alongside, which a handle
   * needs to move its `src` onto the new bytes.
   */
  async function revalidateWithMedia(
    cacheKey: string,
    options: RevalidateOptions = {},
  ): Promise<{ result: RevalidateResult; media: CachedMedia | null }> {
    await ensureInitialized();
    touchActivity();
    await metadata.refreshFromBackend(cacheKey);
    const failed = (error: Error) => ({ result: revalidateFailure(cacheKey, error), media: null });

    const entry = metadata.get(cacheKey);
    if (!entry || isFailureOnlyEntry(entry)) {
      return failed(new MediaCacheError("ENTRY_NOT_FOUND", `no cached entry for "${cacheKey}"`));
    }
    if (!entry.url) {
      return failed(
        new MediaCacheError("NO_SOURCE_URL", `"${cacheKey}" has no URL to revalidate from`),
      );
    }
    const reason = revalidateUnsupportedReason(entry);
    if (reason) {
      log.debug("revalidate.unsupported", { cacheKey, reason });
      return { result: { status: "unsupported", cacheKey, reason }, media: null };
    }

    const { signal } = options;
    let queueHandle: { cancel: () => void } | null = null;
    const onAbort = () => queueHandle?.cancel();
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const media = await refetchEntry(
        entry.url,
        cacheKey,
        replayedRequest(entry, signal),
        {
          ...strategyCtx,
          queue,
          onQueueHandle: (h) => {
            queueHandle = h;
            if (signal?.aborted) h.cancel();
          },
        },
        !options.force,
      );
      await eviction.enforceSizeLimit();
      const stored = getEntrySync(cacheKey) ?? media.metadata;
      // A 304 announces itself from inside the store path; a 200 is only a
      // revalidation from here.
      if (media.status === "revalidated") {
        return { result: { status: "not-modified", cacheKey, entry: stored }, media };
      }
      emitter.emit({ type: "entryRevalidated", timestamp: Date.now(), cacheKey, url: entry.url });
      return { result: { status: "updated", cacheKey, entry: stored }, media };
    } catch (err) {
      return failed(asError(err));
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }
  }

  async function deleteMany(cacheKeys: string[]): Promise<void> {
    await invalidateMany(cacheKeys);
  }

  async function clear(): Promise<void> {
    await ensureInitialized();
    const allCacheKeys = await config.storage.listCacheKeys();
    for (const cacheKey of allCacheKeys) {
      await config.storage.delete(cacheKey);
    }
    metadata.clear();
    await metadata.persist();
    log.info("cache.cleared", { count: allCacheKeys.length });
    emitter.emit({
      type: "cacheCleared",
      timestamp: Date.now(),
      cacheKey: "*",
    });
  }

  async function listAll() {
    await ensureInitialized();
    return metadata.getAllTopLevel();
  }

  async function listChunks(cacheKey: string) {
    await ensureInitialized();
    return metadata.getChunks(cacheKey);
  }

  async function stats(): Promise<CacheStats> {
    await ensureInitialized();
    return {
      totalFiles: metadata.getTopLevelCount(),
      totalSizeBytes: await config.storage.getTotalSize(),
      maxSizeBytes: config.maxSizeBytes ?? DEFAULT_MAX_CACHE_SIZE_BYTES,
    };
  }

  async function metrics(): Promise<CacheMetrics> {
    await ensureInitialized();
    return metricsSync();
  }

  function metricsSync(): CacheMetrics {
    const totalRequests = counters.totalRequests || 1;
    const totalBytes = counters.totalBytesDownloaded + counters.totalBytesServedFromCache;
    return {
      ...counters,
      hitRate: counters.cacheHits / totalRequests,
      bandwidthSaved: counters.totalBytesServedFromCache,
      bandwidthSavedPercent: totalBytes > 0 ? counters.totalBytesServedFromCache / totalBytes : 0,
      avgCacheLatencyMs: _cacheLatencyCount > 0 ? _cacheLatencySum / _cacheLatencyCount : 0,
      avgNetworkLatencyMs: _networkLatencyCount > 0 ? _networkLatencySum / _networkLatencyCount : 0,
      activeDownloads: queue.activeCount,
      queuedDownloads: queue.pendingCount,
      // Derived rather than counted: records come and go by several routes
      // (recovery, sweep, the `maxEntries` bound, `invalidate`), and a counter
      // maintained at each of them would drift. The index is the truth.
      activeFailures: metadata.getFailures().length,
    };
  }

  async function resetMetrics(): Promise<void> {
    // Only the accumulated counters are cleared. The three gauges `metrics()`
    // derives from live sources - `activeDownloads`, `queuedDownloads` and
    // `activeFailures` - are overwritten on every read, so a reset cannot and
    // must not claim a busy queue is empty.
    Object.assign(counters, createMetricsCounter());
    _cacheLatencySum = 0;
    _cacheLatencyCount = 0;
    _networkLatencySum = 0;
    _networkLatencyCount = 0;
  }

  function getQueueState(): QueueState {
    return queue.getState();
  }

  async function cancelDownload(cacheKey: string): Promise<void> {
    queue.cancelKey(cacheKey);
  }

  async function cancelAllDownloads(): Promise<void> {
    queue.cancelAll();
  }

  async function has(urlOrCacheKey: string): Promise<boolean> {
    await ensureInitialized();
    // Either form is accepted. The argument is tried as a key first - for a
    // default-derived key it *is* the normalized URL, so that single read
    // answers the common case - and only a miss pays for resolving it as a URL.
    // A custom cacheKey is stored verbatim and would not survive normalization,
    // which is why the raw lookup comes first rather than second.
    //
    // Coherent read (§9.6): reflects a cross-realm create/delete.
    //
    // A row holding nothing but a failure record is a note about an asset, not
    // the asset - answering `true` here would make a permanently broken URL
    // read as cached.
    const present = (entry: import("./types.js").CacheEntry | null): boolean =>
      entry !== null && !isFailureOnlyEntry(entry);
    if (present(await metadata.getCoherent(urlOrCacheKey))) return true;
    const cacheKey = resolveCacheKey(urlOrCacheKey, {}, config);
    if (cacheKey === urlOrCacheKey) return false;
    return present(await metadata.getCoherent(cacheKey));
  }

  async function pin(cacheKey: string): Promise<void> {
    await ensureInitialized();
    // Read-modify-write on the freshest copy so a cross-realm update isn't
    // silently clobbered by a stale local entry.
    const entry = await metadata.getCoherent(cacheKey);
    if (entry) {
      entry.pinned = true;
      metadata.set(cacheKey, entry);
      await metadata.persist();
    }
  }

  async function unpin(cacheKey: string): Promise<void> {
    await ensureInitialized();
    const entry = await metadata.getCoherent(cacheKey);
    if (entry) {
      entry.pinned = false;
      metadata.set(cacheKey, entry);
      await metadata.persist();
    }
  }

  async function setVideoEvictionMode(cacheKey: string, mode: VideoShape): Promise<boolean> {
    await ensureInitialized();
    const entry = await metadata.getCoherent(cacheKey);
    if (!entry) return false;
    // Chunk eviction over bytes stored as one file would reclaim nothing while
    // making the entry look reclaimable, so refuse rather than mislead. The
    // storage shape was frozen at the first write and cannot be changed here.
    if (mode === "chunk" && entry.videoStorageMode === "whole") return false;
    entry.videoEvictionMode = mode;
    metadata.set(cacheKey, entry);
    await metadata.persist();
    return true;
  }

  /**
   * Flush any coalesced index changes to the backing store NOW. The explicit
   * lifecycle hook (persistence doc §5.6): web also flushes automatically on
   * pagehide/visibilitychange:hidden when `flushOnHidden` is on; native apps
   * call this from their own lifecycle callbacks.
   */
  async function flushIndex(): Promise<void> {
    await ensureInitialized();
    await metadata.persist();
  }

  function on<T extends CacheEvent = CacheEvent>(
    type: CacheEventType,
    listener: CacheEventListener<T>,
    opts?: HandleSubscribeOptions,
  ): () => void {
    // Same throttle semantics as `handle.on(...)` - coalesce high-frequency
    // streams (downloadProgress / cacheProgress) at the cache level too, so a
    // long-lived cache-wide observer can rate-limit without hand-rolling a
    // debounce. No opts → the raw listener is registered unchanged.
    const wrapped = (opts ? makeThrottled<T>(listener, opts) : listener) as CacheEventListener<T>;
    const off = emitter.on(type, wrapped);
    // A keyless cache-level progress subscriber contributes a *global* cadence
    // floor - it retunes the source producer for every key (progress events
    // only; no-op otherwise). See §10.3/§10.8-A.
    const offCadence = emitter.registerProgressCadence(type, null, opts?.everyMs);
    return () => {
      off();
      offCadence();
    };
  }

  function once<T extends CacheEvent = CacheEvent>(
    type: CacheEventType,
    options?: { timeoutMs?: number; signal?: AbortSignal }
  ): Promise<T> {
    return emitter.once<T>(type, options);
  }

  /**
   * Tear down the cache. Detachment is synchronous - timers are cancelled and
   * listeners dropped before this returns, so nothing fires afterwards - while
   * the returned promise settles once the final writes have landed.
   *
   * Awaiting is optional and old fire-and-forget calls keep working, so the
   * promise never rejects: a failed flush is logged rather than thrown, since
   * an unhandled rejection from an un-awaited `destroy()` would be a worse
   * outcome than the flush already being lost. Await it when what happens next
   * touches the same storage - removing the cache directory, most obviously,
   * which otherwise races the last write.
   */
  function destroy(): Promise<void> {
    if (destroyPromise) return destroyPromise;

    eviction.stop();
    busLog.detach();
    emitter.removeAllListeners();
    unregisterNamespace();

    destroyPromise = (async () => {
      try {
        // Startup reconciliation and sweeps first: either can still be writing,
        // and flushing before they settle would persist a state that is already
        // stale - or worse, let a delete land after the final flush.
        await startupSync;
        await eviction.drain();
        // Lifecycle flush (design §9.6): write back any coalesced index changes.
        await metadata.dispose();
      } catch (err) {
        log.error("storage.write_failed", {
          reason: "destroy-flush",
          error: asError(err),
          message: "the final index flush failed; recent metadata changes are lost",
        });
      }
      log.info("lifecycle.destroyed", { durationMs: Date.now() - createdAt });
    })();

    return destroyPromise;
  }

  function getMetadataSync(url: string): import("./types.js").CacheEntry | null {
    const cacheKey = resolveCacheKey(url, {}, config);
    return metadata.get(cacheKey);
  }

  function getEntrySync(cacheKey: string): import("./types.js").CacheEntry | null {
    const entry = metadata.get(cacheKey);
    // A streamed parent keeps its bytes in the packed chunk table rather than
    // on the row, so the raw row reports a fully cached video as 0 B. Matches
    // what `listAll()` reports - the two must not disagree about the same entry.
    if (entry?.chunks) return metadata.aggregateParent(cacheKey) ?? entry;
    return entry;
  }

  // The async name is the one the framework bindings expose, so it is the one
  // most code should reach for; `getEntrySync` stays for callers that cannot
  // await. The `await` buys initialization - the lookup itself is a map read.
  async function getEntry(cacheKey: string): Promise<import("./types.js").CacheEntry | null> {
    await ensureInitialized();
    return getEntrySync(cacheKey);
  }

  // Coverage for a streamed/composite entry, read straight off the range
  // manifest - the same source `measureCoverage` totals for `sync()` and the
  // stream handle's own `getBufferedRanges()` reports. Having it here as well
  // is what lets a caller ask about a video it is not currently playing:
  // after `prefetchStream()`, or on the next page load, there is no handle to
  // ask, and the bindings' `getBufferedRanges(cacheKey)` had nothing to delegate to.
  // On native the by-key form is the primitive and the handle accessor wraps
  // it, so this also closes that shape difference.
  //
  // Deliberately a one-shot read and not the buffer-bar mechanism: ranges ride
  // the coalesced `cacheProgress` event, behind the `includeRanges` gate. See
  // the interface docs before reaching for this in a render loop.
  //
  // A key with no manifest reads as `[]` rather than throwing, which is the
  // honest answer - nothing of it is cached.
  // The size the native facade has always reported by key. Reads the entry
  // rather than the range map: a partially cached video knows its total from
  // the first `Content-Range`, and coverage is what `getBufferedRanges` is for.
  async function getTotalSize(cacheKey: string): Promise<number> {
    await ensureInitialized();
    const entry = getEntrySync(cacheKey);
    // `-1` for "no such entry" and `0` for "an entry that does not know its
    // size yet" are different answers, and `mc_get_total_size` has always
    // drawn that line. `totalBytes` is the advertised length, known from the
    // first `Content-Range` while most of the file is still missing; `size`
    // is what is on disk, which is all of it once the entry is complete.
    if (!entry) return -1;
    return entry.totalBytes ?? entry.size ?? 0;
  }

  async function getBufferedRanges(cacheKey: string): Promise<ByteRange[]> {
    await ensureInitialized();
    const map = await evictionRangeStore.getRangeMap(cacheKey);
    return map.getAll();
  }

  function getFailureSync(url: string): import("./types.js").FailureRecord | null {
    // Either form, like `has()`: the raw argument is tried as a key first so a
    // custom `cacheKey` works, then as a URL to normalize.
    return (
      metadata.get(url)?.failure ??
      metadata.get(resolveCacheKey(url, {}, config))?.failure ??
      null
    );
  }

  // Async is the portable name - every other binding reads this across a
  // bridge - and the `await` buys initialization, exactly as on `getEntry`.
  // `getFailureSync` stays for a render-time check that cannot await.
  async function getFailure(
    url: string,
  ): Promise<import("./types.js").FailureRecord | null> {
    await ensureInitialized();
    return getFailureSync(url);
  }

  async function clearFailure(url: string): Promise<boolean> {
    await ensureInitialized();
    const cacheKey = metadata.get(url)?.failure
      ? url
      : resolveCacheKey(url, {}, config);
    const record = metadata.clearFailure(cacheKey);
    if (!record) return false;
    emitter.emit({
      type: "failureCleared",
      timestamp: Date.now(),
      cacheKey,
      suppressedHits: record.suppressedHits,
    } as import("./types.js").CacheFailureClearedEvent);
    log.info("negative.cleared", {
      cacheKey: cacheKey,
      httpStatus: record.status,
      consecutive: record.consecutive,
      count: record.suppressedHits,
      reason: "manual",
    });
    await metadata.persist();
    return true;
  }

  async function clearFailures(): Promise<number> {
    await ensureInitialized();
    const cacheKeys = metadata.getFailures().map((entry) => entry.cacheKey);
    for (const cacheKey of cacheKeys) metadata.clearFailure(cacheKey);
    if (cacheKeys.length > 0) await metadata.persist();
    return cacheKeys.length;
  }

  const RANGEMAP_SUFFIX = ":rangemap";
  // Owned by a parent entry - these hold the actual video/range bytes and
  // sidecars, NOT independent files. Orphan GC must treat them as internal so it
  // never deletes a valid HLS/DASH/range entry's data (design §9.7 gap #1/#2).
  const RANGE_BLOB_RE = /:range:\d+-\d+$/;
  const SEG_BLOB_RE = /:seg:\d+$/;
  const MEMBERS_SUFFIX = ":members";
  const SIGNED_URLS_SUFFIX = ":signed-urls";

  function isInternalKey(cacheKey: string): boolean {
    if (cacheKey === metadata.indexKey) return true;
    if (cacheKey === eviction.lastActiveKey) return true;
    // Also skip legacy unprefixed internal keys and any namespaced variants
    if (cacheKey === "__meta_index__" || cacheKey.endsWith("::__meta_index__")) return true;
    if (cacheKey === "__mediacache_lastActiveAt__" || cacheKey.endsWith("::__mediacache_lastActiveAt__")) return true;
    if (cacheKey.endsWith(RANGEMAP_SUFFIX)) return true;
    // Composite/range byte blobs + sidecars are owned by a parent entry.
    if (cacheKey.endsWith(MEMBERS_SUFFIX)) return true;
    if (cacheKey.endsWith(SIGNED_URLS_SUFFIX)) return true;
    if (RANGE_BLOB_RE.test(cacheKey)) return true;
    if (SEG_BLOB_RE.test(cacheKey)) return true;
    if (cacheKey.startsWith("__meta__:")) return true;
    return false;
  }

  /**
   * How many bytes a chunked/composite parent actually holds - measured from
   * RangeStore coverage / the packed chunk table rather than a blob at
   * `entry.cacheKey` (whose bytes live under `:range:*` / `:seg:*` / `:members`).
   * This is what makes `sync()` composite/range-aware (design §9.7).
   *
   * Returns null when the coverage cannot be read, which the caller must not
   * confuse with zero: see below.
   */
  async function measureCoverage(cacheKey: string): Promise<number | null> {
    try {
      const map = await evictionRangeStore.getRangeMap(cacheKey);
      return map.getTotalBytes();
    } catch (err) {
      // Null rather than 0, because sync reads a zero as "the payload is gone"
      // and drops the index record - so an unreadable range map would cost a
      // re-download of a video that is in fact still on disk.
      log.warn("storage.read_failed", {
        reason: "coverage-probe",
        cacheKey: cacheKey,
        error: asError(err),
        message: "left alone, so sync neither repairs nor drops the record",
      });
      return null;
    }
  }

  /**
   * A composite/streamed entry stores its bytes as coverage, not a single blob.
   * Detect those so `sync()` validates them by coverage instead of `exists()`.
   */
  function isCoverageEntry(entry: import("./types.js").CacheEntry): boolean {
    if (entry.chunks && Object.keys(entry.chunks).length > 0) return true;
    if (entry.videoEvictionMode) return true;
    const t = entry.chunkType;
    return t === "hls" || t === "dash" || t === "progressive" || t === "composite";
  }

  /**
   * @param automatic Set for the passes the cache schedules itself. Those run
   *   while the app is doing its own work, so they leave this session's own
   *   records alone (see below). An explicit `sync()` judges everything, because
   *   the caller has chosen the moment.
   */
  async function sync(
    options?: { removeOrphans?: boolean },
    automatic = false,
  ): Promise<SyncResult> {
    await ensureInitialized();

    const result: SyncResult = {
      orphanedEntries: [],
      orphanedFiles: [],
      removedOrphanedFiles: 0,
      repairedEntries: 0,
    };

    const syncConfig = config.sync ?? {};
    // Absent means "use my config", not "false" - an app that asked for deletion
    // should still get it from a bare sync().
    const removeOrphanedFiles =
      options?.removeOrphans ?? syncConfig.removeOrphanedFiles ?? false;
    const syncStartedAt = Date.now();

    const allEntries = metadata.getAll();
    for (const entry of allEntries) {
      // Child chunk rows are owned by their parent (their bytes are parent
      // coverage, never a blob at the child key) - never orphan-check them
      // directly; they're reclaimed with the parent.
      if (entry.parentCacheKey) continue;

      // Never judge a key something is writing right now - between a row being
      // registered and its bytes landing it is indistinguishable from a dead
      // one. Same predicate eviction uses, for the same reason.
      if (automatic && isLiveKey(entry.cacheKey)) continue;

      // Composite/streamed entries store bytes as RangeStore coverage / a packed
      // chunk table, not a blob at entry.key. Judging them by exists(entry.key)
      // wrongly deletes valid videos (design §9.7 gap #1). Check coverage.
      //
      // Measure rather than merely probe: the byte count is what lets us repair
      // an entry whose accounting has drifted, and it costs nothing extra - the
      // range map is fetched either way, and getSize sits next to the exists()
      // call it replaces.
      let measured: number;
      if (isCoverageEntry(entry)) {
        const covered = await measureCoverage(entry.cacheKey);
        // Unreadable is not the same as absent. A transient storage error must
        // not become a dropped record and a re-download, so leave the entry
        // exactly as it is and let the next pass judge it.
        if (covered === null) continue;
        measured = covered;
      } else {
        // getSize is null when there is nothing at the key, which for a plain
        // blob is the same statement as zero coverage.
        measured = (await config.storage.getSize(entry.cacheKey)) ?? 0;
      }

      if (measured === 0) {
        // An automatic pass repairs; it deletes only if the app asked it to.
        // Dropping a row is not free - the next request re-downloads - and no
        // guard can fully distinguish "the bytes are gone" from "the bytes have
        // not arrived yet" while the app is running. An entry whose payload is
        // genuinely missing is caught and refetched on its next read anyway, so
        // there is little to win here and a live video to lose.
        if (automatic && !removeOrphanedFiles) continue;

        metadata.delete(entry.cacheKey);
        result.orphanedEntries.push(entry.cacheKey);
        emitter.emit({
          type: "cacheSyncOrphaned",
          timestamp: Date.now(),
          cacheKey: entry.cacheKey,
          url: entry.url,
        });
        continue;
      }

      // `size` is what eviction budgets against, so this is the drift that makes
      // a cache believe it is fuller (or emptier) than it is.
      if (measured !== entry.size) {
        // In place, not a replacement object. `getAll()` hands back live records,
        // and there is an await between reading one and writing it back - long
        // enough for a member write to have added a packed chunk to the very
        // record we would be overwriting with our older copy of it.
        entry.size = measured;
        // bytesReceived counts the same bytes from the download's side. Left
        // above the measured size it would keep a truncated entry looking whole.
        if (entry.bytesReceived > measured) entry.bytesReceived = measured;
        if (entry.totalBytes !== null && entry.totalBytes > 0) {
          entry.complete = measured >= entry.totalBytes;
        }
        metadata.set(entry.cacheKey, entry);
        result.repairedEntries++;
      }
    }

    const allCacheKeys = await config.storage.listCacheKeys();
    for (const cacheKey of allCacheKeys) {
      if (isInternalKey(cacheKey)) continue;

      if (!metadata.has(cacheKey)) {
        result.orphanedFiles.push(cacheKey);
        if (removeOrphanedFiles) {
          await config.storage.delete(cacheKey);
          result.removedOrphanedFiles++;
        }
      }
    }

    if (result.orphanedEntries.length > 0 || result.repairedEntries > 0) {
      await metadata.persist();
    }

    // Worth `info`: a sync that quietly drops many records is something an app
    // author wants to see without having turned on debug logging first.
    log.info("index.sync_completed", {
      durationMs: Date.now() - syncStartedAt,
      entryCount: allEntries.length,
      orphansRemoved: result.orphanedEntries.length + result.removedOrphanedFiles,
      repairedEntries: result.repairedEntries,
    });

    emitter.emit({
      type: "cacheSyncCompleted",
      timestamp: Date.now(),
      cacheKey: "*",
    });

    return result;
  }

  // Set up periodic sync if configured
  let syncTimer: ReturnType<typeof setInterval> | null = null;
  const syncConfig = config.sync ?? {};

  if (syncConfig.periodic) {
    const intervalMs = syncConfig.intervalMs ?? 3_600_000;
    syncTimer = setInterval(() => {
      sync(undefined, true).catch((err: unknown) => {
        log.warn("index.sync_failed", { reason: "periodic", error: asError(err) });
      });
    }, intervalMs);
  }

  // Wrap destroy to clear sync timer
  const originalDestroy = destroy;
  function destroyWithSync(): Promise<void> {
    if (syncTimer) {
      clearInterval(syncTimer);
      syncTimer = null;
    }
    return originalDestroy();
  }

  // Reconcile once per launch unless told not to. Deliberately not awaited:
  // create() must not wait on a pass whose size is the host's index, and nothing
  // a caller does next depends on it having finished.
  if (syncConfig.onStartup !== false) {
    // Held so `destroy()` can wait for it: a pass still running writes to the
    // index and may delete orphans, which is the last thing that should be
    // happening while a caller believes the cache is torn down.
    startupSync = ensureInitialized()
      .then(() => sync(undefined, true))
      .then(() => {})
      .catch((err: unknown) => {
        log.warn("index.sync_failed", { reason: "on-startup", error: asError(err) });
      });
  }

  // The two settings that explain most later behaviour: how big the cache may
  // get, and which strategy requests default to.
  log.info("lifecycle.created", {
    ...(config.maxSizeBytes === undefined ? {} : { maxSizeBytes: config.maxSizeBytes }),
    strategy: strategies.cacheLevel.type,
  });

  const cache = {
    get,
    put,
    prefetch,
    invalidate,
    invalidateByTag,
    invalidateMany,
    revalidate,
    delete: del,
    deleteMany,
    clear,
    listAll,
    listChunks,
    stats,
    metrics,
    _metricsSync: metricsSync,
    resetMetrics,
    getQueueState,
    cancelDownload,
    cancelAllDownloads,
    has,
    pin,
    unpin,
    setVideoEvictionMode,
    flushIndex,
    markActive: () => eviction.markActive(),
    runProactiveSweep: () => eviction.runProactiveSweep(),
    on,
    once,
    destroy: destroyWithSync,
    getMetadataSync,
    getEntry,
    getEntrySync,
    getBufferedRanges,
    getTotalSize,
    getFailure,
    getFailureSync,
    clearFailure,
    clearFailures,
    // Wrapped rather than passed through, so the internal `automatic` flag stays
    // internal - a caller reaching it would be asking sync to skip their own
    // session's records without any way to know that is what they did.
    sync: (options?: { removeOrphans?: boolean }) => sync(options),
    strategy: strategies.cacheLevel.type,
    _resolveStrategy: strategyFor,
    // Expose the raw user-supplied adapter (pre namespacing/tee wrapping) so
    // callers see what they passed; internal components use the wrapped one.
    _storage: storageInitial,
    _indexStorage: metadata.index,
    _fetcher: fetcher,
    _config: config,
    _log: log,
    isServiceWorkerControlled: swControlled,
    _registerVideoChunk(parentCacheKey: string, url: string, fromBytes: number, toBytes: number, _chunkIndex: number, totalSize?: number | null): void {
      // Packed table only (§9): the progressive/MSE path now records chunks the
      // same way the composite path does - previously it materialised child
      // rows and never populated the packed table, leaving the two video paths
      // inconsistent.
      // No eviction mode here: the packed table records what is cached, which
      // is worth knowing (listChunks, coverage) whatever the entry evicts as.
      // Whether those records become eviction candidates is the entry's
      // resolved `videoEvictionMode`, set once when the stream registered.
      // Record the resource size once the probe knows it. Without it the entry
      // can never report `complete`, since completeness is cached-vs-total and
      // the total was simply missing.
      metadata.upsertStreamingEntry(parentCacheKey, url, totalSize ?? null, {
        chunkType: "progressive",
      });
      metadata.upsertChunkMeta(parentCacheKey, fromBytes, toBytes);
      metadata.schedulePersist();

      // Streamed writes never reach the inline enforceSizeLimit() that get()/
      // put() run after storing, so a long stream could balloon past the budget
      // until the next get/put or background sweep. Enforce here too, coalesced
      // to once per ~chunk of new bytes. `parentCacheKey` is protected from eviction
      // for a short window (recentStreamWrites) so we never delete mid-write.
      recentStreamWrites.set(parentCacheKey, Date.now());
      streamBytesSinceEnforce += Math.max(0, toBytes - fromBytes);
      if (streamBytesSinceEnforce >= STREAM_ENFORCE_BYTES) {
        streamBytesSinceEnforce = 0;
        void eviction.enforceSizeLimit();
      }
    },
    stream(
      urlOrOptions: string | StreamOptions,
      options?: StreamOptions,
    ): AwaitableStreamHandle {
      // Overload 1 - regular video: stream(url, options?).
      if (typeof urlOrOptions === "string") {
        return createStream(cache, urlOrOptions, options);
      }
      // Overload 2 - URL-less (signed) video: stream({ cacheKey, resolveSignedUrl }).
      // Mirrors get()'s overload 2; the real URL is obtained from the resolver.
      const opts = urlOrOptions;
      if (!opts.cacheKey) {
        throw new ConfigError(
          "cache.stream() without a URL requires options.cacheKey.",
        );
      }
      if (!opts.resolveSignedUrl && !config.resolveSignedUrl) {
        throw new ConfigError(
          "cache.stream() without a URL requires a resolveSignedUrl resolver " +
            "(per-call, or MediaCacheConfig.resolveSignedUrl).",
        );
      }
      return createStream(cache, null, opts);
    },
    composite(parentCacheKey, options) {
      return compositeManager.composite(parentCacheKey, options ?? {});
    },
    async prefetchStream(
      url: string,
      options?: StreamOptions,
    ): Promise<void> {
      // Canonical everyday video-prefetch verb (parity with the native SDKs and
      // the file `prefetch`): register the entry + warm the head, then release
      // the session. A later `stream()` for the same key resumes from the warmed
      // head. On web this is `stream()` without `attach()`. Fire-and-forget -
      // never throws (mirrors `prefetch`'s `allSettled` contract).
      // A progressive network-only video keeps nothing a later stream() could
      // resume from, so there is nothing to warm.
      const adaptive = options?.format ?? detectAdaptiveFormat(url);
      if (!adaptive && streamsIntoMemory(strategyFor(options?.strategy))) return;
      const handle = cache.stream(url, options);
      try {
        await handle.ready;
        await handle.prefetched;
      } catch (err) {
        // Fire-and-forget by contract, so the caller is never told. Without this
        // record, a prefetch that warmed nothing is indistinguishable from one
        // that worked.
        log.warn("video.prefetch_failed", {
          url,
          reason: "warm-head",
          error: asError(err),
        });
      } finally {
        handle.cancel();
      }
    },
    async warmVideoSection(
      url: string,
      options: WarmVideoSectionOptions = {},
    ): Promise<WarmVideoSectionResult> {
      // Canonical explicit-window adaptive warm: sugar over
      // `get(url, { composite: { bitrate }, range: { fromSeconds, toSeconds } })`, with
      // the member store implicit (the composite entry owns its members). The
      // low-level `get({ composite })` primitive stays valid.
      const {
        fromSeconds,
        toSeconds,
        bitrate = "highest",
        format,
        manifestTtl,
        segmentTtl,
        keyTtl,
        // `store` exists only on the native SDKs (explicit member store). On
        // web the composite entry is the store, so it's accepted-and-ignored
        // for cross-platform source compatibility.
        store: _ignoredStore,
        ...request
      } = options as WarmVideoSectionOptions & { store?: unknown };

      const kind: ManifestKind | null = format ?? detectManifestKind(url);
      if (!kind) {
        throw new ConfigError(
          "cache.warmVideoSection() expects an HLS/DASH manifest URL " +
            "(.m3u8 / .mpd) or an explicit options.format. For a progressive " +
            "(single-file) video use cache.prefetchStream().",
        );
      }

      const cacheKey = resolveCacheKey(url, request, config, log);
      const range =
        fromSeconds !== undefined || toSeconds !== undefined
          ? { fromSeconds: fromSeconds ?? 0, toSeconds: toSeconds ?? Number.POSITIVE_INFINITY }
          : undefined;

      const warm = { warmed: 0, failed: 0 };
      const handle = getManifest(
        url,
        cacheKey,
        kind,
        {
          ...request,
          composite: { bitrate, format: kind, manifestTtl, segmentTtl, keyTtl },
          range,
        },
        warm,
      );
      try {
        await handle;
      } catch (err) {
        // Reported to the caller only as a failure count, which cannot say that
        // the manifest itself was the thing that failed.
        log.warn("video.member_failed", {
          memberId: "manifest",
          cacheKey: cacheKey,
          url,
          reason: "warm-section-manifest",
          error: asError(err),
        });
        // A hard failure (e.g. the manifest itself is unreachable) - surface it
        // as a failed member rather than throwing; per-segment failures are
        // already tallied inside getManifest.
        if (warm.warmed === 0 && warm.failed === 0) warm.failed++;
      }
      return {
        parentCacheKey: cacheKey,
        format: kind,
        membersWarmed: warm.warmed,
        membersFailed: warm.failed,
      };
    },
    _registerStream(
      cacheKey: string,
      url: string,
      options: StreamOptions & { videoEvictionMode: VideoShape; videoStorageMode: VideoShape },
    ): void {
      metadata.upsertStreamingEntry(cacheKey, url, null, {
        videoEvictionMode: options.videoEvictionMode,
        chunkType: "progressive",
      });
      const entry = metadata.get(cacheKey);
      if (!entry) return;

      // Apply the full per-request option set so a streamed entry obeys the
      // same TTL / tags / pinned / strategy rules as a get() entry.
      if (options.strategy) entry.strategy = strategyTypeOf(options.strategy);
      if (options.tags) entry.tags = options.tags;
      if (options.version != null) entry.version = options.version;
      if (options.priority) entry.priority = options.priority;
      if (options.pinned != null) entry.pinned = options.pinned;
      if (options.credentials) entry.credentials = options.credentials;
      if (options.retry) entry.retry = options.retry;
      if (options.headers) entry.headers = { ...entry.headers, ...options.headers };
      // Always reflect the resolved shape (upsert only sets it when empty).
      entry.videoEvictionMode = options.videoEvictionMode;
      entry.videoStorageMode = options.videoStorageMode;

      const ttlSec = options.ttl ?? config.ttl;
      if (ttlIsSet(ttlSec)) {
        entry.ttl = ttlSec;
        // 0 means "expire immediately", as it does for get() - see onParent.
        entry.expiresAt = Date.now() + ttlSec * 1000;
      }

      metadata.set(cacheKey, entry);
    },
    _registerSignedUrlResolver(cacheKey: string, resolver: SignedUrlResolver): void {
      signedUrlResolvers.set(cacheKey, resolver);
    },
    async _resolveSignedUrlForCacheKey(
      cacheKey: string,
      scope?: "item" | "cache",
    ): Promise<SignedUrlResult | null> {
      // `item` scope must use the per-key resolver only - falling back to the
      // cache-level one would mint the wrong URL for that item. `cache` scope
      // (or unspecified) uses the per-key resolver if present, else config.
      const resolver =
        scope === "item"
          ? signedUrlResolvers.get(cacheKey)
          : signedUrlResolvers.get(cacheKey) ?? config.resolveSignedUrl;
      if (!resolver) return null;
      return normalizeResolverResult(await resolver(cacheKey));
    },
  } satisfies MediaCache;

  // Expose additional internals for streaming adapters (not part of public API)
  Object.defineProperties(cache, {
    _emitter: { value: emitter, enumerable: false },
    _metadata: { value: metadata, enumerable: false },
    _eviction: { value: eviction, enumerable: false },
  });

  return cache;
}

/**
 * The public interface of MediaCache - the contract the cache keeps with the world.
 *
 * Declared beside the class so the two merge into one name. It stays a
 * separate interface because other packages implement it without importing
 * this engine: React Native's native backend is the same contract over the
 * C++ core, and a class carrying private state could not be implemented that
 * way at all.
 */
export interface MediaCache {
  /**
   * Fetch a resource, returning it from cache or network based on strategy.
   *
   * Overload 1: URL + optional options (classic). The URL is fetched; the
   *   cache key is derived from it unless `options.cacheKey` overrides it.
   * Overload 2: Options-only, key-addressed - requires `cacheKey`. No URL is
   *   passed; the fetch URL is minted by `resolveSignedUrl` (per-call, or the
   *   cache-level `MediaCacheConfig.resolveSignedUrl`). Throws at call time if
   *   no resolver is available on either level.
   *
   * Note: when a resolver is active, passing BOTH a URL and `options.cacheKey`
   * is redundant - the URL is ignored (the resolver mints it from the key).
   * Prefer the options-only overload for key-addressed requests.
   */
  get(url: string, options?: CacheRequestOptions): Handle;
  get(options: CacheRequestOptions & { cacheKey: string }): Handle;

  /**
   * Store data directly into the cache with full metadata/eviction tracking.
   * Use for pre-fetched blobs (DASH/Shaka segments, etc.) that bypass `get()`.
   *
   * `data` accepts three shapes (see {@link PutData}):
   *   - `ArrayBuffer` / `Uint8Array` - raw bytes.
   *   - `string` - base64-encoded bytes (plain strings are NOT treated as
   *     filesystem paths to avoid the "is this base64 or a path?" ambiguity).
   *   - `{ path, move? }` - adopt an existing on-disk file; Node only.
   *     Throws on web / service-worker (no filesystem).
   *
   * `url` may be `null` for "URL-less" puts where the blob has no canonical
   * source. In that case `options.cacheKey` is REQUIRED - the call throws
   * synchronously otherwise. URL-less entries with no usable URL at refetch
   * time emit `cacheMiss` and never trigger a network request; pass
   * `options.strategy: "cache-only"` if you want strict "never even try"
   * semantics across all later get() shapes.
   *
   * `options` is the same `CacheRequestOptions` accepted by `get()`. The
   * persistable subset (`strategy`, `priority`, `headers`, `credentials`,
   * `retry`, `ignoreServerHeaders`, `cacheKey`, `includeQueryString`,
   * `naming`, `filename`, `tags`, `pinned`, `version`, `ttl`) is stored on
   * the entry as request defaults and replayed on every later refetch via
   * the 3-tier resolver (call > entry > cache config). Fetch-time-only
   * fields (`method`, `body`, `resolveSignedUrl`) are silently
   * ignored at put-time. Note: `resolveSignedUrl` is a function reference
   * and never persists - set it once on `MediaCacheConfig.resolveSignedUrl`
   * for refetches that need fresh signed URLs to survive app restarts.
   *
   * Returns the resolved cache key.
   */
  put(
    url: string | null,
    data: PutData,
    options?: CacheRequestOptions
  ): Promise<string>;
  /**
   * Warm the cache with one or more URLs, low priority, fire-and-forget.
   *
   * Each URL is fetched exactly like {@link MediaCache.get} (cache-first by
   * default → **idempotent**: a no-op for already-fresh entries) at
   * `priority: "low"` unless overridden. Resolves when the batch has been
   * *enqueued*, never rejects per URL (internally `Promise.allSettled`), and
   * always returns `void`.
   *
   * Three call forms (all lower to one per-URL list):
   * - `prefetch(url, options?)` - a single URL; `options` are that URL's options
   *   (a per-URL `cacheKey` is allowed here).
   * - `prefetch(urls, sharedOptions?)` - a `string[]`; `sharedOptions` apply to
   *   every URL. **`cacheKey` on `sharedOptions` is ignored** (with a dev-mode
   *   warning) - it can't be shared across URLs without colliding.
   * - `prefetch(items, sharedOptions?)` - a {@link PrefetchItem}[]; each item's
   *   `options` override `sharedOptions` (item wins per field; `tags` are
   *   unioned). The only form that can set a per-URL `cacheKey`.
   *
   * Note: passing an HLS/DASH **manifest** URL here caches only the manifest
   * *text* (it's a plain `get()`), not the media - use `stream()` to warm video.
   */
  prefetch(url: string, options?: CacheRequestOptions): Promise<void>;
  prefetch(urls: string[], sharedOptions?: CacheRequestOptions): Promise<void>;
  prefetch(
    items: PrefetchItem[],
    sharedOptions?: CacheRequestOptions
  ): Promise<void>;
  /**
   * Stream a video - the unified streaming verb. Registers a range manifest
   * for the key, warms the head (probe + moov/init + the requested
   * prefetch window) into the cache, and returns a {@link StreamHandle}.
   *
   * SW-vs-MSE is just what you do with the handle: bind `handle.src` to a
   * plain `<video src>` when a Service Worker controls the page (it serves
   * `Range` requests from the cache), or call `handle.attach(videoEl)` to feed
   * MSE without one. `handle.serviceWorker` reports which path is active.
   *
   * Unlike `get`/`prefetch` (blob caching - whole file → one entry), `stream`
   * is range-aware and **prefetch-only on its own**: it warms the head and
   * stops. The full fetch starts on `attach()`/play or the first `Range:`
   * request. Use it for feeds - warm many heads cheaply, `cancel()` the ones
   * the user scrolls past.
   *
   * Two call shapes, mirroring {@link MediaCache.get}:
   * - **Overload 1 - regular video:** `stream(url, options?)`. The cache key
   *   derives from the URL (or `options.cacheKey`).
   * - **Overload 2 - URL-less (signed) video:** `stream({ cacheKey,
   *   resolveSignedUrl })`. No stable URL is needed - the real (signed) fetch
   *   URL is resolved on demand and never enters the DOM; `handle.src` is a
   *   synthetic, key-bearing, same-origin URL the controlling Service Worker
   *   routes by cache key. `resolveSignedUrl` may instead come from
   *   `MediaCacheConfig.resolveSignedUrl`.
   */
  stream(url: string, options?: StreamOptions): AwaitableStreamHandle;
  stream(
    options: StreamOptions & {
      cacheKey: string;
      resolveSignedUrl?: SignedUrlResolver;
    },
  ): AwaitableStreamHandle;
  /**
   * Open a composite cache entry - one parent key whose bytes are addressed by
   * **offset** (Layer 1: `writeChunk`/`readChunk`/`ranges`/`evictChunk`) and,
   * via `.members()`, by **id** (Layer 2). The general "one entry, many parts"
   * primitive underpinning HLS/DASH (segments as members) and byte-range `get`.
   * Built on the existing RangeStore, so any `StorageAdapter` works (only the
   * physical mode availability differs).
   *
   * `options` is the flat {@link CompositeOptions} (base request options +
   * composite knobs) - in this context the streaming knobs are first-class, so
   * no nesting. `get(manifestUrl, { composite })` is sugar that forwards here.
   */
  composite(parentCacheKey: string, options?: CompositeOptions): CompositeEntry;
  /**
   * Warm a video head into the cache and release the session - the canonical
   * everyday video-prefetch verb (the video counterpart of {@link prefetch},
   * and the same verb name on every native/hybrid SDK). Registers a first-class
   * cache entry, warms `[0 … prefetchBytes/prefetchSeconds]` (or a cheap head
   * probe when neither is set), then tears the session down. A later
   * {@link stream} for the same key resumes from the warmed head instantly.
   *
   * On web this is `stream(url, options)` **without** `attach()`. Fire-and-forget:
   * resolves once the head is warmed (or immediately on failure) and **never
   * rejects** per URL - same contract as {@link prefetch}. Routes adaptive
   * (`.m3u8` / `.mpd`) URLs through the adaptive warm (`bitrate` picks the
   * rendition, `prefetchSeconds` the window); progressive URLs warm bytes.
   */
  prefetchStream(url: string, options?: StreamOptions): Promise<void>;
  /**
   * Warm an explicit `[fromSeconds, toSeconds)` window of an adaptive (HLS/DASH) video
   * into one composite entry - the advanced sibling of {@link prefetchStream}.
   * Parses the manifest, selects the `bitrate` rendition, and warms init/map +
   * the covering segments (+ HLS AES keys). Omit `fromSeconds`/`toSeconds` to warm the
   * whole video. The member store is implicit (the composite entry owns it).
   *
   * Canonical sugar over `get(url, { composite: { bitrate }, range: { fromSeconds,
   * toSeconds } })`, which stays valid as the low-level primitive. Tolerant: a
   * single unreachable segment is tallied in `membersFailed`, not thrown.
   */
  warmVideoSection(
    url: string,
    options?: WarmVideoSectionOptions,
  ): Promise<WarmVideoSectionResult>;
  invalidate(url: string, options?: { mode?: InvalidationMode }): Promise<void>;
  /** Invalidate all entries matching a tag. Returns the number of entries invalidated. */
  invalidateByTag(tag: string, options?: { mode?: InvalidationMode }): Promise<number>;
  /**
   * Invalidate known keys in one call. Returns how many of them had an entry,
   * so a caller working from stale state learns what was actually there.
   */
  invalidateMany(cacheKeys: string[], options?: { mode?: InvalidationMode }): Promise<number>;
  /**
   * Fetch the latest version of a cached entry now, whatever its strategy or
   * TTL - the eager counterpart of a soft {@link invalidate}.
   *
   * Sends a conditional request when the entry has an `ETag` or
   * `Last-Modified` (a 304 renews its freshness, a 200 replaces the bytes),
   * and downloads it again otherwise or with `force`. A call for a key that is
   * already downloading joins that download. Emits `entryRevalidated` on
   * `updated` and `not-modified`.
   *
   * Never rejects: a failure before the new body arrives leaves the cached
   * copy in place and resolves `failed`. Entries that aren't one whole file -
   * video, composite, member and partial entries - resolve `unsupported`
   * without a request.
   */
  revalidate(cacheKey: string, options?: RevalidateOptions): Promise<RevalidateResult>;
  delete(cacheKey: string): Promise<void>;
  /** Alias of {@link invalidateMany} that discards the count. */
  deleteMany(cacheKeys: string[]): Promise<void>;
  pin(cacheKey: string): Promise<void>;
  unpin(cacheKey: string): Promise<void>;
  /**
   * Change what eviction reclaims for an existing video entry.
   *
   * Returns false when the entry is missing, or when `"chunk"` is asked for on
   * an entry whose bytes are stored whole - the storage shape is settled at
   * the first write, so accepting that would leave an entry that advertises
   * chunk-level reclaim while every chunk eviction frees nothing.
   */
  setVideoEvictionMode(cacheKey: string, mode: VideoShape): Promise<boolean>;
  /**
   * Flush coalesced index changes to the backing store now - the explicit
   * lifecycle durability point. Web also flushes automatically on
   * pagehide/hidden when `indexPersistence.flushOnHidden` is on.
   */
  flushIndex(): Promise<void>;
  clear(): Promise<void>;
  listAll(): Promise<CacheEntry[]>;
  /** Returns chunk detail entries for a specific video. */
  listChunks(cacheKey: string): Promise<CacheEntry[]>;
  stats(): Promise<CacheStats>;
  metrics(): Promise<CacheMetrics>;
  /**
   * Zero the accumulated counters, so a subsequent {@link metrics} describes
   * only what happened after this call.
   *
   * The live gauges (`activeDownloads`, `queuedDownloads`, `activeFailures`)
   * are unaffected: they are read from the queue and the index rather than
   * counted, and a reset that reported an in-flight download as absent would
   * be a lie rather than a fresh start.
   */
  resetMetrics(): Promise<void>;
  getQueueState(): QueueState;
  /**
   * Stop the download for `cacheKey`, whoever is waiting on it. The transfer is
   * aborted, its partial bytes are discarded, and every `get()` sharing it
   * rejects with an `AbortError`, queued or running. `handle.cancel()` is the
   * form that withdraws one caller and leaves the download to the others.
   * A key with nothing in flight is a no-op.
   */
  cancelDownload(cacheKey: string): Promise<void>;
  /** {@link MediaCache.cancelDownload} for every download running or queued. */
  cancelAllDownloads(): Promise<void>;
  /**
   * Is there an entry for this URL or cache key? Accepts either - the argument
   * is tried as a key first, then resolved as a URL.
   *
   * Existence only: an expired entry answers `true`, and so does a video with
   * a single byte range cached. For "can I play this offline?" inspect the
   * entry's coverage instead.
   */
  has(urlOrCacheKey: string): Promise<boolean>;
  /**
   * The entry for a cache key, or `null`.
   *
   * Async purely so it can initialize the cache for you - the lookup itself is
   * an in-memory map read, and {@link MediaCache.getEntrySync} is the same
   * answer without the `await` if you already know initialization has
   * happened. This is the name the framework bindings expose, so prefer it
   * unless you are somewhere synchronous.
   *
   * Takes a key, not a URL - {@link MediaCache.getMetadataSync} is the
   * URL-shaped question, and {@link MediaCache.has} accepts either.
   */
  getEntry(cacheKey: string): Promise<CacheEntry | null>;
  /**
   * Which byte ranges of a streamed entry are cached, in order.
   *
   * A **one-shot** query, read from the entry's range manifest, so it answers
   * for an entry nobody is playing: after a `prefetchStream()`, before
   * playback starts, or on a later page load. The native SDKs expose the same
   * thing by key (`bufferedRanges(cacheKey)`), and their `StreamHandle` accessor is
   * built on it.
   *
   * **Not the way to drive a buffer bar.** Do not poll this. The
   * `cacheProgress` event already carries the merged `ranges` as bytes land -
   * per-key, coalesced (~100ms, tunable with `everyMs`), and gated so the
   * array is not even built unless a subscriber asked for it via
   * `includeRanges`. Subscribe instead:
   * `handle.on("cacheProgress", cb, { includeRanges: true })`, or
   * `<StreamingVideo onCacheProgress>`, and feed `e.ranges` to
   * `mapBytesToTimeline()`. That path costs nothing per frame and needs no
   * round-trip.
   *
   * `[]` for a key with no coverage, which covers both "never streamed" and
   * "stored whole" - a single-blob entry records no ranges. Pair it with
   * {@link MediaCache.getEntry} if you need to tell those apart.
   */
  getBufferedRanges(cacheKey: string): Promise<ByteRange[]>;
  /**
   * Total size in bytes of the entry under `cacheKey`: `-1` when there is no such
   * entry, `0` when there is one that does not know its size yet. Matches
   * `mc_get_total_size` on the native cores. How much of it is *cached* is
   * {@link getBufferedRanges}.
   */
  getTotalSize(cacheKey: string): Promise<number>;
  /**
   * Subscribe to a cache-level event. Pass `opts` to throttle high-frequency
   * streams (`downloadProgress` / `cacheProgress`) at the cache level - same
   * {@link HandleSubscribeOptions} semantics as `handle.on(...)`.
   */
  on<K extends CacheEventType>(
    type: K,
    listener: CacheEventListener<CacheEventMap[K]>,
    opts?: HandleSubscribeOptions,
  ): () => void;
  /** Explicit event type: `on<CacheDownloadProgressEvent>("downloadProgress", …)`. */
  on<T extends CacheEvent = CacheEvent>(
    type: CacheEventType,
    listener: CacheEventListener<T>,
    opts?: HandleSubscribeOptions,
  ): () => void;
  /**
   * Promise-based companion to `on()` - resolves with the next matching event.
   * Supports optional `timeoutMs` and `AbortSignal` for cancellation.
   */
  once<K extends CacheEventType>(
    type: K,
    options?: { timeoutMs?: number; signal?: AbortSignal }
  ): Promise<CacheEventMap[K]>;
  once<T extends CacheEvent = CacheEvent>(
    type: CacheEventType,
    options?: { timeoutMs?: number; signal?: AbortSignal }
  ): Promise<T>;
  /**
   * Reset the idle-eviction budget back to full. Call this on app-level
   * activity events (foreground, user interaction, tab focus, etc.) when
   * no cache I/O happens yet, so the idle sweep doesn't evict entries that
   * are still in use. `get()` and `put()` already call this internally.
   */
  markActive(): void;
  /**
   * Reclaim on demand down to `ProactiveSweepConfig.targetPercent` of the
   * cache budget (default 50%), returning the number of entries evicted. Runs
   * regardless of `ProactiveSweepConfig.enabled` - that flag only gates the
   * automatic background sweep timer, not this manual call. Resources with an
   * in-flight download or an actively-streamed key are never evicted.
   */
  runProactiveSweep(): Promise<number>;
  /**
   * Tear down the cache: stop timers, drop listeners, and flush the index.
   *
   * Detachment is synchronous - nothing fires after this returns - but the
   * final writes are not. **Await the returned promise when the next thing you
   * do touches the same storage**, such as deleting the cache directory;
   * otherwise that deletion races the last flush. Fire-and-forget remains
   * valid, and the promise never rejects (a failed flush is logged).
   */
  destroy(): Promise<void>;

  /**
   * Synchronous cache-read-only methods.
   * These only inspect in-memory metadata - they never touch the network.
   * Call after at least one async operation (which triggers initialization).
   *
   * There is deliberately no sync `has`: either of these answers existence
   * with `!== null` and tells you the size and expiry too, which is what a
   * "have I got this?" question usually turns out to need.
   *
   * These exist for callers that cannot `await` - most of all
   * `useSyncExternalStore`, which requires a snapshot readable in the same
   * tick as the event that changed it, so `state-store.ts` reads
   * `getEntrySync` from inside a synchronous event handler. If you can
   * `await`, {@link MediaCache.getEntry} is the same lookup and initializes
   * the cache first.
   */
  getMetadataSync(url: string): CacheEntry | null;
  getEntrySync(cacheKey: string): CacheEntry | null;

  /**
   * What is known about this asset's failures, or `null` if nothing is.
   *
   * Suppression is invisible by construction - no request leaves, no server
   * answers - so this is how a UI explains itself. `suppressUntil` from the
   * record turns a dead icon into "unavailable, retrying in 2 min".
   */
  getFailure(url: string): Promise<FailureRecord | null>;
  /**
   * The same read as {@link getFailure}, without the initialization await -
   * for a render-time check that cannot be asynchronous. Pairs with
   * {@link getEntrySync} and, like it, is web-only.
   */
  getFailureSync(url: string): FailureRecord | null;

  /**
   * Forget this asset's failures, so the next request goes to the network
   * whatever the window said. The escape hatch behind a "try again" button.
   *
   * Resolves `false` when there was no record. `invalidate()` and `clear()`
   * also drop records, since forgetting an entry means forgetting all of it.
   */
  clearFailure(url: string): Promise<boolean>;

  /** Forget every failure record. Resolves the number dropped. */
  clearFailures(): Promise<number>;

  /**
   * Reconcile the index against storage: repair entries whose byte accounting
   * has drifted, drop rows whose bytes are gone, and optionally reclaim files no
   * row claims.
   *
   * Calling it yourself is stricter than the automatic pass, which only ever
   * repairs unless `sync.removeOrphanedFiles` is on: here you have picked the
   * moment, so a row with no payload is taken at face value and dropped.
   *
   * `removeOrphans` is three-state, the same shape as a TTL. Omit it and the
   * cache's own `sync.removeOrphanedFiles` decides, which defaults to leaving
   * files alone; pass a value to override that for this one call. Omitting it is
   * not the same as passing `false` - an app that configured deletion still gets
   * deletion from a bare `sync()`.
   */
  sync(options?: { removeOrphans?: boolean }): Promise<SyncResult>;

  /** The cache-level strategy's type. Video adapters inherit it unless overridden per-video. */
  readonly strategy: CacheStrategy;
  /**
   * The strategy a range, member or streaming path runs under: `requested`
   * resolved through this cache's registry, else the cache-level strategy.
   * Throws `UNKNOWN_STRATEGY` for a type nothing is registered as.
   */
  readonly _resolveStrategy: (requested?: StrategyOption) => Strategy;
  /** The storage adapter this cache was created with. Used by video streaming hooks. */
  readonly _storage: StorageAdapter;
  /**
   * The resolved metadata index-storage adapter (the explicit `indexStorage`,
   * or the main storage wrapped). Used to persist index-adjacent metadata such
   * as per-video signed-URL sidecars to the same place as the index.
   */
  readonly _indexStorage: import("./index-storage.js").IndexAdapter;
  /** The fetcher this cache uses for HTTP requests. Used by video streaming hooks. */
  readonly _fetcher: Fetcher;
  /** The cache configuration (headers, credentials, etc.). Used by video streaming hooks. */
  readonly _config: MediaCacheConfig;
  /**
   * This instance's log. Video sessions, the streaming adapter and the SW bridge
   * take a `child()` of it so their records carry the same `cacheId` and obey the
   * level the app configured, instead of each holding a module-level logger.
   * @internal
   */
  readonly _log: import("./logging/index.js").Log;
  /** True when a Service Worker is controlling fetches and can serve cached resources. */
  readonly isServiceWorkerControlled: boolean;

  /**
   * The same read as {@link metrics}, without the initialization await.
   *
   * `metrics()` is async because every other binding reads it across a bridge.
   * `createCacheStore` cannot await: React's `getSnapshot` has to be
   * synchronous and stable, so the store builds its snapshot from this.
   * JS-only, and not part of the React Native surface.
   * @internal
   */
  _metricsSync(): CacheMetrics;

  /**
   * Register a video chunk in the metadata store for eviction tracking.
   * Called by video sessions after each range write. The chunk key is aligned
   * with the RangeStore storage key so eviction can delete the correct blob.
   * @internal
   */
  _registerVideoChunk(parentCacheKey: string, url: string, start: number, end: number, chunkIndex: number, totalSize?: number | null): void;

  /**
   * Register (or refresh) a streamed video as a first-class parent cache
   * entry, applying the full per-request option set (strategy, ttl→expiresAt,
   * tags, version, pinned, headers, priority, video shape) so a streamed entry
   * obeys the same eviction/TTL rules as a `get()` entry. The two video shape
   * fields are required here because the caller has already resolved them -
   * this records the outcome rather than repeating the decision.
   * Called by `cache.stream()`. @internal
   */
  _registerStream(
    cacheKey: string,
    url: string,
    options: StreamOptions & {
      videoEvictionMode: VideoShape;
      videoStorageMode: VideoShape;
    }
  ): void;

  /**
   * Register a per-key (item-scoped) signed-URL resolver so the SW→page client
   * round-trip bridge can refresh it on demand. Called by `cache.stream()` when
   * a per-call `resolveSignedUrl` is supplied. @internal
   */
  _registerSignedUrlResolver(cacheKey: string, resolver: SignedUrlResolver): void;

  /**
   * Resolve a signed URL for `cacheKey` on behalf of a controlling Service Worker
   * (the client round-trip). `scope: "item"` uses only the per-key resolver
   * registered via `cache.stream()`; otherwise falls back to the cache-level
   * `resolveSignedUrl`. Returns `null` when no applicable resolver exists.
   * Wired to the SW by {@link connectSignedUrlBridge}. @internal
   */
  _resolveSignedUrlForCacheKey(
    cacheKey: string,
    scope?: "item" | "cache"
  ): Promise<SignedUrlResult | null>;
}

/**
 * The cache engine, and the one door into it.
 *
 * Two spellings, the same instance either way, matching every other binding:
 *
 * ```ts
 * const cache = new MediaCache({ maxSizeBytes: 500e6 });
 * const cache = MediaCache.create({ maxSizeBytes: 500e6 });
 * ```
 *
 * Calling with no arguments picks runtime-appropriate defaults: the Cache API
 * on the web, memory elsewhere.
 *
 * The verbs live on the instance as own properties rather than on the
 * prototype, because they are per-instance closures over the engine's state
 * and because anything that spreads or enumerates a cache has always seen them
 * that way. The three internals streaming adapters read (`_emitter`,
 * `_metadata`, `_eviction`) stay non-enumerable, which is why the
 * constructor copies descriptors rather than assigning.
 *
 * `instanceof` is therefore reliable for caches built here, and false for a
 * cache that came from somewhere else - React Native's native backend, for
 * one, which implements the same interface over the C++ core.
 */
export class MediaCache {
  constructor(config: MediaCacheConfig = {}) {
    Object.defineProperties(this, Object.getOwnPropertyDescriptors(buildCache(config)));
  }

  /** Symmetric with `MediaCache.create(config)` on every other binding. */
  static create(config: MediaCacheConfig = {}): MediaCache {
    return new MediaCache(config);
  }
}


// ─── Internal Helpers ────────────────────────────────────────

/** Decode a base64 string to a fresh ArrayBuffer (works on every JS engine). */
function decodeBase64(b64: string): ArrayBuffer {
  // Prefer Node Buffer when available (native decode).
  const G = globalThis as unknown as {
    Buffer?: { from(s: string, enc: string): { buffer: ArrayBufferLike; byteOffset: number; byteLength: number } };
  };
  if (typeof G.Buffer === "function" || (G.Buffer && typeof G.Buffer.from === "function")) {
    const b = G.Buffer!.from(b64, "base64");
    return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;
  }
  return base64ToArrayBuffer(b64);
}

/** Strip leading directories from a path, accepting `/` and `\` separators. */
function pathBasename(p: string): string {
  const norm = p.replace(/\\/g, "/");
  const i = norm.lastIndexOf("/");
  return i < 0 ? norm : norm.slice(i + 1);
}

/**
 * Strip the `file://` URI scheme from a path so storage adapters and
 * `fs.readFile` get a plain absolute path. Idempotent.
 */
function stripFileUriScheme(p: string): string {
  if (p.startsWith("file:///")) return p.slice("file://".length);
  if (p.startsWith("file://")) return p.slice("file://".length);
  if (p.startsWith("file:/")) return p.slice("file:".length);
  return p;
}

/**
 * Best-effort dynamic import of `node:fs/promises`. Returns `null` outside
 * of Node-like environments (browsers, service workers, RN JSC) so the
 * caller can throw a clear "no FS here" error.
 *
 * No literal `import()`: Metro resolves every one, and Expo's release
 * serializer fails the app's bundle on one it can't resolve. Node 20.16+
 * hands out built-ins through `process.getBuiltinModule`; older Node gets an
 * indirect import, which bundlers can't see.
 */
async function loadNodeFs(): Promise<{
  readFile(p: string): Promise<{ buffer: ArrayBufferLike; byteOffset: number; byteLength: number }>;
  unlink(p: string): Promise<void>;
} | null> {
  type NodeFs = { readFile: unknown; unlink: unknown };
  const G = globalThis as unknown as {
    process?: { versions?: { node?: string }; getBuiltinModule?: (id: string) => unknown };
  };
  if (!G.process?.versions?.node) return null;
  try {
    let mod = G.process.getBuiltinModule?.("node:fs/promises") as NodeFs | undefined;
    if (!mod) {
      const nativeImport = new Function("s", "return import(s);") as (s: string) => Promise<NodeFs>;
      mod = await nativeImport("node:fs/promises");
    }
    return { readFile: mod.readFile as never, unlink: mod.unlink as never };
  } catch {
    return null;
  }
}

/**
 * The runtime's `fetch`, kept out of the runtime's own HTTP cache: MediaCache
 * does its own storage and revalidation, so a browser cache underneath would
 * answer revalidations and network-only gets, and keep a second copy on disk.
 */
function globalFetch(): (url: string, init?: RequestInit) => Promise<Response> {
  if (typeof fetch === "undefined") {
    throw new ConfigError(
      "No fetch function available. Pass a `request` function to new MediaCache()."
    );
  }
  const runtimeFetch = fetch.bind(globalThis);
  // React Native's fetch polyfill implements `no-store` by appending
  // `_=<timestamp>` to GET URLs, which breaks signed URLs and CDN cache keys.
  if (isReactNativeRuntime()) return runtimeFetch;
  return (url, init) => runtimeFetch(url, init?.cache ? init : { ...init, cache: "no-store" });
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
    suppressedRequests: 0,
    activeFailures: 0,
  };
}
