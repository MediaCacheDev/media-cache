export type CacheStrategy =
  | 'cache-first'
  | 'network-first'
  | 'stale-while-revalidate'
  | 'cache-only'
  | 'network-only';

export type DownloadPriority = 'high' | 'normal' | 'low' | 'background';

export type InvalidationMode = 'hard' | 'soft';

export type RetryBackoff = 'fixed' | 'exponential' | 'linear';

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
}

export interface SignedUrlResult {
  url: string;
  expiresAt?: number;
}

export type SignedUrlResolver = (
  key: string,
) =>
  | Promise<SignedUrlResult | string>
  | SignedUrlResult
  | string;

export interface CacheResult {
  uri: string;
  fromCache: boolean;
  sizeBytes: number;
  key: string;
}

export interface CacheStats {
  totalSize: number;
  maxSize: number;
  entryCount: number;
  usagePercent: number;
  activeDownloads: number;
  queuedDownloads: number;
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
  /** Maximum concurrent downloads (default: 6). */
  maxConcurrentDownloads?: number;
  /** Cleanup interval in milliseconds (default: 3600000 = 1 hour). */
  cleanupIntervalMs?: number;
  /** Enable debug logging. */
  debug?: boolean;
  /** Enable automatic download retries. */
  retryEnabled?: boolean;
  /** Maximum number of retry attempts (default: 3). */
  retryMaxRetries?: number;
  /** Backoff strategy between retries (default: 'exponential'). */
  retryBackoff?: RetryBackoff;
  /** Base delay between retries in milliseconds (default: 1000). */
  retryBackoffDelayMs?: number;
  /** Automatically retry failed downloads when connectivity is restored. */
  retryOnReconnect?: boolean;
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
   * When `true` and no explicit TTL is set, server Cache-Control / Expires
   * headers are ignored and content is cached indefinitely (Cache-Everything Mode).
   */
  ignoreServerHeaders?: boolean;
  /** Config-level signed URL resolver. Called when `get()` has no per-request resolver. Resolution runs in JS. */
  resolveSignedUrl?: SignedUrlResolver;
  /** Video chunking: split cached videos into evictable chunks. */
  videoChunking?: VideoChunkingConfig;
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
  retryEnabled: boolean;
  retryMaxRetries: number;
  retryBackoff: number;
  retryBackoffDelayMs: number;
  retryOnReconnect: boolean;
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
  ignoreServerHeaders: boolean;
  videoChunkingEnabled: boolean;
  videoChunkSizeBytes: number;
  videoChunkDefaultEvictionGranularity: string;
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

  get(instanceId: number, url: string, options: Record<string, unknown>): Promise<CacheResult>;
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
  createVideoSource(instanceId: number, key: string, url: string): Promise<VideoSource>;
  on(instanceId: number, eventType: number): Promise<number>;
  removeListener(instanceId: number, id: number): void;

  createStreamingSession(instanceId: number, key: string, url: string, downloadMode: number, cacheStrategy: number): Promise<number>;
  destroyStreamingSession(instanceId: number, sessionId: number): Promise<void>;
  getBufferedRanges(instanceId: number, key: string): Promise<ByteRange[]>;
  getTotalSize(instanceId: number, key: string): Promise<number>;
  requestRange(instanceId: number, sessionId: number, start: number, end: number): void;
  sessionPlayerIdle(instanceId: number, sessionId: number): void;
}
