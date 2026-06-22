export type CacheStrategy =
  | 'cache-first'
  | 'network-first'
  | 'stale-while-revalidate'
  | 'cache-only'
  | 'network-only';

export type DownloadPriority = 'high' | 'normal' | 'low' | 'background';

export type InvalidationMode = 'hard' | 'soft';

export type RetryBackoff = 'fixed' | 'exponential' | 'linear';

/**
 * Per-HTTP-status-code retry override (HTTP lane only).
 *
 * Sparse override that lets you change the **retry decision**, the
 * **base backoff delay**, and the **retry cap** for a specific HTTP
 * status code (e.g. opt `429` into the retry lane while keeping the
 * cache-level `maxRetries: 0` default for everything else). Anything
 * left `undefined` inherits from the parent `RetryConfig`.
 *
 * Only HTTP-lane fields exist here — the transport lane fires when
 * `httpStatus == 0` (DNS, TCP reset, offline) so per-status-code
 * overrides for `retryOnReconnect` etc. are conceptually meaningless
 * and the C++ engine doesn't honour them.
 *
 * Aligned with `StatusCodeRetryConfig` on every binding (web,
 * Capacitor, Swift, Kotlin, Flutter) and with the 3-field
 * `StatusCodeRetryPolicy` in
 * `libmediacache/include/mediacache/retry_policy.h`. The wire format
 * is `{ retry, backoffMs, maxRetries }` and `retry_policy_json.cpp`
 * silently drops every other key.
 */
export interface StatusCodeRetryConfig {
  /** Whether to retry on this status code. When `false`, fail immediately. */
  retry?: boolean;
  /** Override the base backoff delay for this status code (ms). */
  backoffMs?: number;
  /** Override the HTTP-lane `maxRetries` for this status code. */
  maxRetries?: number;
}

/**
 * Unified retry policy. Serialised as JSON and forwarded to the native
 * core. See the schema in `libmediacache/include/mediacache/mediacache.h`.
 *
 * Two-lane defaults (applied by the native core when omitted):
 * - HTTP lane: `enabled=true`, `maxRetries=0` (no blind HTTP retries),
 *   `backoff='exponential'`, `backoffDelay=1000`, `maxBackoffDelay=60000`,
 *   `backoffJitter=0.2`.
 * - Transport lane: `retryOnReconnect=true`, `reconnectWaitMs=-1`
 *   (wait indefinitely for an `online` event), `maxReconnectRetries=3`
 *   (bounded total transport retries — `-1` for unlimited, `0` to skip).
 */
export interface RetryConfig {
  enabled?: boolean;
  maxRetries?: number;
  backoff?: RetryBackoff;
  backoffDelay?: number;
  maxBackoffDelay?: number;
  backoffJitter?: number;
  retryOnReconnect?: boolean;
  /** Milliseconds to wait for one `online` event. `-1` = unbounded. */
  reconnectWaitMs?: number;
  /** Total cap on transport-lane retries. `-1` = unlimited; `0` = none. */
  maxReconnectRetries?: number;
  /** Per-HTTP-status-code overrides, keyed by stringified status code. */
  perStatusCode?: Record<string, StatusCodeRetryConfig>;
}

export type EventType =
  | 'mediaRequested'
  | 'downloadStarted'
  | 'downloadProgress'
  | 'downloadCompleted'
  | 'downloadFailed'
  | 'downloadCancelled'
  | 'cacheHit'
  | 'cacheMiss'
  | 'cacheStored'
  | 'cacheEvicted'
  | 'cacheExpired'
  | 'cacheInvalidated'
  | 'cacheCleared'
  | 'cacheSyncOrphaned'
  | 'cacheSyncCompleted'
  | 'error'
  | 'entryRevalidated';

/**
 * Options accepted by {@link MediaCache.put}. Strict superset of
 * {@link GetOptions} — every persistable field is written onto the resulting
 * entry as a "request default" and replayed on later refetches via the
 * 3-tier resolver (call > entry > cache config).
 *
 * URL-less puts (`url == null` on `MediaCache.put`) require {@link cacheKey}.
 */
export interface PutOptions extends GetOptions {
  /** "include" | "omit" | "same-origin" — undefined = inherit cache config. */
  credentials?: 'include' | 'omit' | 'same-origin';
  /** "original" | "uuid" | "custom" — undefined = inherit cache config. */
  naming?: 'original' | 'uuid' | 'custom';
  /** Override the on-disk filename for this entry. */
  filename?: string;
  /** Optional version stamp persisted on the entry. */
  version?: string;
}

/**
 * Tagged-object form of {@link PutData} that adopts an existing on-disk
 * file rather than transferring bytes across the bridge. The native side
 * either renames the file into the cache (`move = true`; `rename(2)`,
 * atomic on the same filesystem, copy + unlink across filesystems) or
 * copies it (`move = false`, default). The bytes never enter user space.
 *
 * `path` MUST be an absolute path to a regular file outside of the
 * cache's storage tree.
 */
export interface PutFilePath {
  path: string;
  move?: boolean;
}

/**
 * Discriminated input accepted by {@link MediaCache.put}:
 *
 * - `ArrayBuffer` / `Uint8Array` → binary payload (most efficient when
 *   the bytes are already in JS memory).
 * - `string` → base64-encoded payload. Plain string is always interpreted
 *   as base64 — to put from a filesystem path use the `{ path }` form.
 * - `{ path, move? }` → file-install (no bytes on the bridge). Native-only;
 *   web throws.
 *
 * Optional filename / extension overrides live on {@link PutOptions.filename}.
 */
export type PutData = ArrayBuffer | Uint8Array | string | PutFilePath;

/**
 * Internal type guard — narrows {@link PutData} to its file-path variant.
 * Exported so adapters and tests can share the same predicate.
 */
export function isPutFilePath(data: PutData): data is PutFilePath {
  return (
    typeof data === 'object' &&
    data !== null &&
    !(data instanceof ArrayBuffer) &&
    !ArrayBuffer.isView(data) &&
    typeof (data as PutFilePath).path === 'string'
  );
}

export interface GetOptions {
  strategy?: CacheStrategy;
  /**
   * TTL in seconds for this request. Overrides config-level `defaultTTL`.
   *
   * - `undefined` (default) — fall through to `defaultTTL`, then headers.
   * - `0` — expire immediately.
   * - `> 0` — explicit TTL. Server headers are completely ignored.
   */
  ttl?: number;
  tags?: string[];
  priority?: DownloadPriority;
  cacheKey?: string;
  /**
   * When `true` and no explicit TTL is set, server Cache-Control / Expires
   * headers are ignored and content is cached indefinitely (Cache-Everything Mode).
   * Does NOT affect the fetching strategy — `network-first` still fetches from network.
   */
  ignoreServerHeaders?: boolean;
  /** Additional HTTP headers to send with the request. */
  headers?: Record<string, string>;
  /** When `true`, the entry is pinned on fetch — it survives eviction until explicitly unpinned. */
  pinned?: boolean;
  /** Include query-string parameters in the derived cache key for this request. */
  includeQueryString?: boolean;
  /** Resolve a fresh signed URL for the given cache key. Resolution runs in JS; the resolved URL is passed to native. */
  resolveSignedUrl?: SignedUrlResolver;
  /**
   * Per-request retry override. Shallow-merged into the cache-level
   * `MediaCacheConfig.retry` by the native core.
   */
  retry?: RetryConfig;
}

export interface SignedUrlResult {
  url: string;
  expiresAt?: number;
}

/**
 * Resolver function for signed URLs (S3, CloudFront, GCS, …). Called by
 * `MediaCache.get()` (per-request `resolveSignedUrl` first, then the cache-
 * level config-level resolver) before each native fetch. Receives a logical
 * key (typically the cacheKey) and returns a {@link SignedUrlResult} either
 * synchronously or as a `Promise`.
 *
 * Aligned with the resolver signature on every other binding (web /
 * Capacitor: `SignedUrlResult | Promise<SignedUrlResult>`; Flutter:
 * `Future<SignedUrlResult>`; Swift: `@Sendable (String) async throws ->
 * SignedUrlResult`). The plain-string overload was removed in 2026-04-29
 * (Bucket B4) — wrap a bare URL with `{ url }`.
 */
export type SignedUrlResolver = (
  key: string,
) => Promise<SignedUrlResult> | SignedUrlResult;

/**
 * Wire-format shape returned by the native module before the
 * JS-side wrapper attaches body-reader methods. Internal type — call
 * sites should consume {@link CachedMedia}.
 */
export interface CachedMediaWire {
  src: string;
  fromCache: boolean;
  sizeBytes: number;
  key: string;
}

export interface CachedMedia extends CachedMediaWire {
  /**
   * Local file path (or web blob/object URL) for the cached entry.
   *
   * Renamed from `uri` → `src` (April 2026) to match the canonical field
   * name used by the cross-platform `useCachedMedia` hooks (web React/Vue/
   * Solid/Svelte/Preact/Angular, Capacitor, Flutter) and the Swift/Kotlin
   * bindings. Pass straight to `<Image source={{ uri: src }} />` (RN's
   * `Image` still calls the prop `uri`, but our field is `src` everywhere
   * for cross-platform parity).
   */
  src: string;
  fromCache: boolean;
  sizeBytes: number;
  key: string;

  /**
   * Read the cached body as raw bytes (like `Response.arrayBuffer()`).
   *
   * Implemented in JS via `fetch(src)`, which natively supports
   * `file://` URIs on iOS and Android (April 2026). Avoids crossing the
   * native bridge twice — bytes go straight from the file system to JS
   * via React Native's networking layer.
   */
  data(): Promise<ArrayBuffer>;
  /** Read the cached body as a UTF-8 string (like `Response.text()`). */
  text(): Promise<string>;
  /** Read and JSON-parse the cached body (like `Response.json()`). */
  json<T = unknown>(): Promise<T>;
}

export interface CacheStats {
  totalSize: number;
  maxSize: number;
  entryCount: number;
  usagePercent: number;
  activeDownloads: number;
  queuedDownloads: number;
}

/**
 * Metadata describing a cached entry on disk.
 *
 * Mirrors the cross-platform `CacheEntry` interface used by the
 * web `media-cache` core, the Capacitor plugin, and the Flutter plugin.
 * Surfaces from `listAll`, `getEntry`, `listChunks`, and the SWR
 * revalidation events.
 */
/**
 * Persistable subset of {@link GetOptions} / {@link PutOptions} stored on a
 * {@link CacheEntry} last-write-wins by every successful `put()` and
 * `get()`. Replayed on later refetches by the 3-tier resolver. All fields
 * are optional — `undefined` means "unset, fall through to cache config at
 * resolve time".
 */
export interface RequestDefaults {
  strategy?: CacheStrategy;
  priority?: DownloadPriority;
  ignoreServerHeaders?: boolean;
  includeQueryString?: boolean;
  credentials?: 'include' | 'omit' | 'same-origin';
  naming?: 'original' | 'uuid' | 'custom';
  headers?: Record<string, string>;
  retry?: RetryConfig;
  /** True iff the entry stores a non-empty refetch URL. */
  refetchable?: boolean;
}

export interface CacheEntry {
  key: string;
  url: string;
  totalSize: number;
  cachedBytes: number;
  complete: boolean;
  createdAt: number;
  lastAccessedAt: number;
  expiresAt: number;
  pinned?: boolean;
  chunkIndex?: number;
  chunkCount?: number;
  cachedChunkCount?: number;
  evictionGranularity?: string;
  filename?: string;
  /** Persisted request defaults populated by `put()`/`get()`. */
  requestDefaults?: RequestDefaults;
}

export interface CacheMetrics {
  totalRequests: number;
  cacheHits: number;
  cacheMisses: number;
  hitRate: number;
  totalBytesDownloaded: number;
  totalBytesServedFromCache: number;
  bandwidthSaved: number;
  bandwidthSavedPercent: number;
  avgCacheLatencyMs: number;
  avgNetworkLatencyMs: number;
  totalErrors: number;
  totalRetries: number;
  failedDownloads: number;
  activeDownloads: number;
  queuedDownloads: number;
  completedDownloads: number;
}

export interface ByteRange {
  start: number;
  end: number;
}

/**
 * Payload for the `<StreamingVideo>` / `<CachedVideo>` `onCacheProgress` push
 * event — **cache** progress (cached bytes / percent / byte ranges), distinct
 * from the `onProgress` prop which reports **playback** position. Mirrors the
 * web `cacheProgress` event so a cross-platform buffer bar can be driven the
 * same way on both web and native.
 */
export interface VideoCacheProgressEvent {
  cachedBytes: number;
  totalSize: number;
  /** Cached percentage (0–100). */
  percent: number;
  ranges: ByteRange[];
}

export interface SyncResult {
  orphanedEntries: number;
  orphanedFiles: number;
  removedFiles: number;
}

export interface CacheEvent {
  type: EventType;
  key: string;
  sizeBytes: number;
  percent: number;
  /**
   * Bytes received so far for the in-flight download. Populated for
   * `downloadProgress`; zero on every other event type. Mirrors the
   * field on the canonical JS `CacheEvent` (`packages/media-cache`)
   * and the C++ `mediacache::CacheEvent`. Carried over the bridge so
   * `Handle.on(...)` and its throttler can byte-delta gate without a
   * second round-trip.
   */
  bytesReceived?: number;
  /**
   * Total bytes expected for the download (from `Content-Length`).
   * Zero when the server didn't advertise a size — Handle consumers
   * should therefore treat zero as "unknown total". Same parity
   * rationale as `bytesReceived`.
   */
  totalBytes?: number;
}

/** Where on the device the cache directory should live. */
export type CacheLocation = 'cache' | 'files' | 'documents';

export interface MediaCacheConfig {
  /** Instance name — becomes a subdirectory under the resolved location. */
  name: string;
  /** Storage location on device. Default: 'cache'. */
  location?: CacheLocation;
  /** Full filesystem base path — overrides location+name if provided. */
  basePath?: string;
  /** Maximum cache size in bytes (default: 500 MB). */
  maxSizeBytes?: number;
  /** Default cache strategy (default: 'cache-first'). */
  defaultStrategy?: CacheStrategy;
  /**
   * Default TTL in seconds.
   *
   * Your explicit settings always win — server headers are only consulted
   * when no TTL is set.
   *
   * - `undefined` (default) — use server Cache-Control / Expires headers.
   *   If no headers, content lives until evicted by size/policy.
   * - `0` — expire immediately (forces revalidation every time).
   * - `> 0` — explicit TTL in seconds. Server headers are completely ignored.
   */
  defaultTTL?: number;
  /**
   * Cap on concurrent in-flight downloads.
   *
   * `undefined` / `0` / `-1` (the default) means "unlimited" — the underlying
   * C++ `DownloadManager` applies an internal safety ceiling (currently 64) so
   * the worker pool stays bounded on memory-constrained devices. HTTP/2
   * multiplexes over one connection per host anyway, so the OS HTTP stack
   * throttles long before this cap is reached. Set a positive integer to
   * impose a strict app-level cap (e.g. `2` on metered connections).
   */
  maxConcurrentDownloads?: number;
  /** Cleanup interval in milliseconds (default: 3600000 = 1 hour). */
  cleanupIntervalMs?: number;
  /** Enable debug logging. */
  debug?: boolean;
  /**
   * Unified retry policy (two-lane: HTTP + transport).
   * `undefined` uses the native defaults. See {@link RetryConfig}.
   */
  retry?: RetryConfig;
  /**
   * Eviction policy — string shorthand, object, or class instance.
   *
   * String: `'lru'`, `'lfu'`, `'decay'` (default), or a custom C++ factory name.
   *
   * Object or class with parameters (`type` is **required** — the C++ factory name):
   * ```ts
   * evictionPolicy: { type: 'priority', threshold: 0.5 }
   * evictionPolicy: new PriorityEvictionPolicy({ threshold: 0.5 })
   * ```
   */
  evictionPolicy?: 'lru' | 'lfu' | 'decay' | (string & {}) | { type: string; [param: string]: number | string | boolean };
  /** Half-life for decay scoring in milliseconds (default: 604800000 = 7 days). */
  decayHalfLifeMs?: number;
  /** Weight given to entry size in decay scoring (default: 0). */
  sizeWeight?: number;
  /** Weight given to entry age in decay scoring (default: 0). */
  ageWeight?: number;

  /** Proactive sweep: periodically trim cache to a target percentage. */
  proactiveSweep?: {
    enabled?: boolean;
    targetPercent?: number;
    intervalHours?: number;
  };
  /** Idle cache decay: shrink cache budget during inactivity. */
  idleCacheDecay?: {
    enabled?: boolean;
    halfLifeDays?: number;
    minBudgetBytes?: number;
    sweepIntervalHours?: number;
  };
  /** Include query-string parameters in derived cache keys. Default: true. */
  includeQueryString?: boolean;
  /**
   * On-disk layout for cached entries inside the resolved cache directory.
   * - `"mirror"` (default): cacheKey path segments preserved as folders
   *    (e.g. `<dir>/cdn.example.com/team/img.png`). Matches the JS Node
   *    adapter byte-for-byte.
   * - `"flat"`: every entry shares one directory; basename becomes the
   *    file (collision-resolved with an `-<8-hex(key)>` suffix).
   * - `"hashed"`: legacy opaque shape (`<dir>/<fnv1a64-hex(key)>/<file>`).
   *
   * The `name`/`location`/`basePath` config fields decide *where the cache
   * root lives*; `layout` decides *how each entry is laid out below it*.
   */
  layout?: 'mirror' | 'flat' | 'hashed';
  /**
   * Default {@link CacheRequestOptions.naming} applied when no per-call
   * override is supplied. Defaults to `"original"` (URL basename).
   */
  defaultNaming?: 'original' | 'uuid' | 'custom';
  /**
   * When `true` and no explicit TTL is set, server Cache-Control / Expires
   * headers are ignored and content is cached indefinitely (Cache-Everything Mode).
   */
  ignoreServerHeaders?: boolean;
  /** Config-level signed URL resolver. Called when `get()` has no per-request resolver. Resolution runs in JS. */
  resolveSignedUrl?: SignedUrlResolver;
  /** Video chunking: split cached videos into evictable chunks. */
  videoChunking?: VideoChunkingConfig;
  /**
   * Cache-level default streaming behaviour for video sessions. A per-session
   * `StreamingSessionOptions` field always wins; these apply when it is unset.
   * Mirrors the web `MediaCacheConfig.videoPrefetch`.
   */
  videoPrefetch?: VideoPrefetchConfig;
  /**
   * Native C++ cache plugins registered via `registerCachePluginFactory()`
   * in your app's native code.
   *
   * Plugin hook logic (encryption / hashing / signing / compression / …)
   * runs entirely in C++ — **no cache data ever crosses the JS bridge**
   * for plugin execution. Only the plugin's **string type name** and
   * optional **scalar config** cross the bridge once during cache
   * construction.
   *
   * String shorthand: `'my-encrypt'` — resolves to the factory named
   * `"my-encrypt"` with default (empty) config.
   *
   * Object: `{ type: 'my-encrypt', key: 42, mode: 'xor' }` — forwards
   * the scalar params to the factory.
   *
   * See README § "Cache Plugins" for how to register plugin factories
   * in your native code.
   */
  plugins?: Array<
    | string
    | { type: string; [param: string]: number | string | boolean }
  >;
}

export interface VideoChunkingConfig {
  enabled?: boolean;
  chunkSizeBytes?: number;
  defaultEvictionGranularity?: string;
  /**
   * Cache-level default physical storage shape for single-source video:
   * `'sparse'` (default — one file, chunk eviction is index-only) or
   * `'segmented'` (fixed-size segment files, chunk eviction reclaims real disk
   * per segment). Per-session `StreamingSessionOptions.videoStorageMode` wins.
   */
  defaultStorageMode?: 'sparse' | 'segmented';
  /**
   * Segment-file size in bytes for `'segmented'` storage; omitted/0 = use
   * `chunkSizeBytes` (one segment file per eviction chunk).
   */
  segmentSizeBytes?: number;
}

/**
 * Cache-level default streaming behaviour, applied when the matching
 * `StreamingSessionOptions` field is left unset. Mirrors the web
 * `MediaCacheConfig.videoPrefetch`.
 */
export interface VideoPrefetchConfig {
  /** Default sequential head-first (`'progressive'`) vs whole-file (`'full'`). Default: `'progressive'`. */
  downloadMode?: 'progressive' | 'full';
  /** One-shot head warm in bytes. `0` = none. Wins over `prefetchSeconds`. */
  prefetchBytes?: number;
  /** One-shot head warm in seconds. `0` = none. Ignored when `prefetchBytes` > 0. */
  prefetchSeconds?: number;
  /** Sliding window kept buffered AHEAD of the playhead, in SECONDS. `0` = native default (10s). */
  fetchAheadSeconds?: number;
}

export interface VideoSource {
  uri: string;
  type?: string;
  headers?: Record<string, string>;
}

export type DownloadMode = 'progressive' | 'full';

export interface StreamingSessionInfo {
  sessionId: number;
  key: string;
}

/**
 * Handle returned by {@link MediaCache.stream} — the native counterpart of the
 * web `cache.stream()` `StreamHandle`. Wraps a live streaming session and
 * exposes the same query/control surface: inspect what's cached
 * ({@link getBufferedRanges}/{@link getTotalSize}), extend the warm
 * ({@link requestRange}), back off ({@link cancel}, progressive mode), and tear
 * down ({@link destroy}). Unlike web there is no `attach(video)` — the native
 * video components own playback and resume from this session's cached bytes.
 */
export interface StreamHandle {
  readonly sessionId: number;
  readonly key: string;
  getBufferedRanges(): Promise<ByteRange[]>;
  getTotalSize(): Promise<number>;
  requestRange(start: number, end: number): void;
  /** Signal the player has enough buffered; cancels active downloads (progressive). */
  cancel(): void;
  destroy(): Promise<void>;
}

/**
 * Per-request options for {@link MediaCache.createStreamingSession} — the same
 * `GetOptions` set used by `get()` (strategy/ttl/tags/headers/priority/retry/
 * pinned/resolveSignedUrl/...), making the streamed video a first-class cache
 * entry, plus an optional per-call eviction granularity.
 */
export interface StreamingSessionOptions extends GetOptions {
  /**
   * Sequential head-first (`'progressive'`) vs whole-file (`'full'`) download.
   * Defaults to `'progressive'`. Mirrors web `StreamOptions.downloadMode`.
   */
  downloadMode?: DownloadMode;
  /**
   * Sliding fetch-ahead window kept buffered AHEAD of the playhead, in
   * **seconds**. Distinct from the one-shot head warm
   * `prefetchBytes`/`prefetchSeconds`. Omitted = platform default (10s).
   * Mirrors web `StreamOptions.fetchAheadSeconds`.
   */
  fetchAheadSeconds?: number;
  /**
   * Per-call eviction granularity override:
   * - `'chunk'` — reclaim individual chunks under disk pressure.
   * - `'video'` — evict the whole video as one unit.
   * Empty/undefined inherits the cache-level `videoChunking` default.
   */
  evictionGranularity?: 'chunk' | 'video';
  /**
   * Initial head-prefetch warmed at session creation, mirroring web
   * `cache.stream()`'s `prefetchBytes`/`prefetchSeconds`. Omitted/0 = no
   * per-session prefetch → fall back to the cache-level video prefetch
   * defaults. Explicit `prefetchBytes` wins over `prefetchSeconds`; seconds
   * are resolved natively (probe + moov) so they work even on a cold cache.
   */
  prefetchBytes?: number;
  prefetchSeconds?: number;
  /**
   * Per-session physical storage shape override (`'sparse'` | `'segmented'`).
   * Omitted = inherit the cache-level `videoChunking.defaultStorageMode`.
   * `'segmented'` stores the video as fixed-size segment files so chunk
   * eviction reclaims real disk per segment. Mirrors the web
   * `StreamOptions.videoStorageMode`.
   */
  videoStorageMode?: 'sparse' | 'segmented';
}

/** Serialized config passed to the native create() call. */
export interface NativeCreateConfig {
  name: string;
  location: string;
  basePath?: string;
  maxSizeBytes: number;
  defaultStrategy: number;
  defaultTTL: number;
  maxConcurrentDownloads: number;
  cleanupIntervalMs: number;
  debug: boolean;
  /**
   * JSON-serialised {@link RetryConfig}. `null` / undefined = native defaults.
   * Keeps the bridge payload small and lets the native core own the parse step.
   */
  retryConfigJson: string | null;
  evictionPolicy: string | { type: string; [param: string]: number | string | boolean };
  decayHalfLifeMs: number;
  sizeWeight: number;
  ageWeight: number;
  proactiveSweepEnabled: boolean;
  proactiveSweepTargetPct: number;
  proactiveSweepIntervalHours: number;
  idleDecayEnabled: boolean;
  idleDecayHalfLifeDays: number;
  idleDecayMinBudgetBytes: number;
  idleDecaySweepIntervalHours: number;
  includeQueryString: boolean;
  /** Storage layout — string form of `MediaCacheConfig.layout`. */
  layout: 'mirror' | 'flat' | 'hashed';
  /** Cache-level default naming strategy. */
  defaultNaming: 'original' | 'uuid' | 'custom';
  ignoreServerHeaders: boolean;
  videoChunkingEnabled: boolean;
  videoChunkSizeBytes: number;
  videoChunkDefaultEvictionGranularity: string;
  videoDefaultStorageMode: string;
  videoSegmentSizeBytes: number;
  videoPrefetchBytes: number;
  videoPrefetchSeconds: number;
  videoFetchAheadSeconds: number;
  videoDefaultDownloadMode: string;
  /** Plugins, serialized as an array of `{ type, ...scalarParams }` objects.
   *  Only string factory names + scalar config values cross the bridge. */
  plugins: Array<{ type: string; [param: string]: number | string | boolean }>;
}

/**
 * Low-level NativeModule / TurboModule bridge contract.
 * All methods take an instanceId as the first argument to identify which
 * cache instance to operate on.
 *
 * Every method that previously blocked the JS thread is now Promise-based.
 * Fire-and-forget commands remain void.
 */
export interface NativeMediaCache {
  create(config: NativeCreateConfig): Promise<number>;
  destroy(instanceId: number): Promise<void>;

  /**
   * Installs the JSI fast path for `CachedMedia` body methods. Synchronous;
   * may be absent on old-arch / pre-3.x builds, in which case JS body methods
   * fall back to `fetch(src)`. See {@link tryInstallJSI}.
   */
  installJSI?: () => boolean;

  /**
   * Bridge fallback for body-method reads when JSI isn't available.
   * Returns the cached entry's bytes as a base64 string. Optional because
   * older native module builds (or non-RN test mocks) may not implement it.
   * See {@link readCachedBytes} for the priority chain.
   */
  readBytes?: (instanceId: number, key: string) => Promise<string>;

  get(instanceId: number, url: string, options: Record<string, unknown>): Promise<CachedMediaWire | null>;
  /**
   * Insert a fully-formed blob into the cache. `dataBase64` is the raw
   * bytes encoded as base64 — keeping the bridge payload language-neutral
   * across new arch (TurboModule) and old arch (legacy bridge). `url` may
   * be null for URL-less puts (in which case `options.cacheKey` is
   * required). Returns the canonical cache key on success.
   */
  put(
    instanceId: number,
    url: string | null,
    dataBase64: string,
    options: Record<string, unknown>,
  ): Promise<string>;
  /**
   * File-install variant of {@link put}. Adopts an existing on-disk file
   * at `srcPath` rather than transferring bytes across the bridge. Native
   * either renames the file into the cache (`move = true`; `rename(2)`,
   * atomic on same FS, copy + unlink across FS) or copies it.
   */
  putFromPath(
    instanceId: number,
    url: string | null,
    srcPath: string,
    move: boolean,
    options: Record<string, unknown>,
  ): Promise<string>;
  has(instanceId: number, key: string): Promise<boolean>;
  invalidate(instanceId: number, key: string): Promise<void>;
  pin(instanceId: number, key: string): Promise<void>;
  unpin(instanceId: number, key: string): Promise<void>;
  invalidateByTag(instanceId: number, tag: string): Promise<number>;
  clear(instanceId: number): Promise<void>;
  stats(instanceId: number): Promise<CacheStats>;
  metrics(instanceId: number): Promise<CacheMetrics>;
  resetMetrics(instanceId: number): Promise<void>;
  listAll(instanceId: number): Promise<CacheEntry[]>;
  getEntry(instanceId: number, key: string): Promise<CacheEntry | null>;
  listChunks(instanceId: number, key: string): Promise<CacheEntry[]>;
  setEvictionGranularity(instanceId: number, key: string, granularity: string): Promise<void>;
  sync(instanceId: number, removeOrphans: boolean): Promise<SyncResult>;
  cancelDownload(instanceId: number, key: string): Promise<void>;
  cancelAllDownloads(instanceId: number): Promise<void>;
  /**
   * Reprioritise an in-flight download (added with the unified
   * `Handle` API). No-op if the key has no in-flight download.
   * Optional in the runtime type so older native modules without
   * the symbol don't trip a hard crash — the JS `Handle.setPriority`
   * silently no-ops when this is missing.
   */
  setPriority?(instanceId: number, key: string, priority: number): Promise<void>;
  /**
   * Resolve the cache key for `(url, options)` *without* dispatching
   * a fetch. Optional for the same reason as `setPriority` — JS falls
   * back to URL-as-key when the bridge is older than the Handle API.
   */
  resolveCacheKey?(instanceId: number, url: string, options: Record<string, unknown>): Promise<string>;
  createVideoSource(instanceId: number, key: string, url: string): Promise<VideoSource>;
  on(instanceId: number, eventType: number): Promise<number>;
  removeListener(instanceId: number, id: number): void;

  createStreamingSession(instanceId: number, key: string, url: string, downloadMode: number, cacheStrategy: number): Promise<number>;
  createStreamingSessionWithOptions(instanceId: number, key: string, url: string, downloadMode: number, options: Record<string, unknown>): Promise<number>;
  /**
   * Feed-style stream prefetch (native analogue of web `cache.stream()` without
   * `attach()`): registers `key` as a first-class entry and warms just its head,
   * then forgets it — no session handle is returned. Optional so older native
   * modules without the symbol degrade gracefully.
   */
  prefetchStream?(instanceId: number, key: string, url: string, bytes: number, seconds: number, options: Record<string, unknown>): Promise<void>;
  destroyStreamingSession(instanceId: number, sessionId: number): Promise<void>;
  getBufferedRanges(instanceId: number, key: string): Promise<ByteRange[]>;
  getTotalSize(instanceId: number, key: string): Promise<number>;
  requestRange(instanceId: number, sessionId: number, start: number, end: number): void;
  sessionPlayerIdle(instanceId: number, sessionId: number): void;
}
