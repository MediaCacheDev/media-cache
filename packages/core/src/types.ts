/**
 * Storage adapter interface — the contract every storage backend must fulfill.
 * Any storage that implements this interface can serve as the vessel of memory.
 */
export interface StorageAdapter {
  read(key: string): Promise<ArrayBuffer | null>;
  write(key: string, data: ArrayBuffer): Promise<void>;
  delete(key: string): Promise<void>;
  exists(key: string): Promise<boolean>;
  getSize(key: string): Promise<number | null>;
  listKeys(prefix?: string): Promise<string[]>;
  getTotalSize(): Promise<number>;
}

/** Cache strategy names — the five paths of resolution. */
export type CacheStrategy =
  | "cache-first"
  | "network-first"
  | "stale-while-revalidate"
  | "cache-only"
  | "network-only";

/** Priority levels for download queue ordering. */
export type Priority = "high" | "normal" | "low" | "background";

/** HTTP methods supported for media requests. */
export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "HEAD";

/** Naming strategy for cached files. */
export type NamingStrategy = "original" | "uuid" | "custom";

/** Invalidation mode — soft marks stale, hard deletes immediately. */
export type InvalidationMode = "soft" | "hard";

/** What to do with partial downloads when cancelled. */
export type CancelBehaviour = "discard" | "keep";

/** Network fetcher function signature — pluggable networking. */
export type Fetcher = (
  url: string,
  init?: RequestInit
) => Promise<Response>;

/**
 * Metadata stored alongside each cached entry.
 * This is the memory's memory — what it knows about what it holds.
 */
export interface CacheEntryMetadata {
  key: string;
  url: string;
  filename: string;
  size: number;
  contentType: string | null;
  etag: string | null;
  lastModified: string | null;
  createdAt: number;
  lastAccessedAt: number;
  expiresAt: number | null;
  ttl: number | null;
  strategy: CacheStrategy;
  tags: string[];
  version: string | null;
  integrity: string | null;
  storedHash: string | null;
  headers: Record<string, string>;
  bytesReceived: number;
  totalBytes: number | null;
  complete: boolean;
  stale: boolean;
}

/**
 * Callback to resolve a signed URL from a cache key.
 * Called before fetch when the actual download URL must be obtained dynamically
 * (e.g. S3/CloudFront signed URLs that expire).
 */
export type SignedUrlResolver = (key: string) => Promise<string> | string;

/** Options for createMediaCache — the birth configuration of the cache. */
export interface MediaCacheConfig {
  storage: StorageAdapter;
  request?: Fetcher;
  method?: HttpMethod;
  headers?: Record<string, string>;
  defaultStrategy?: CacheStrategy;
  defaultTtl?: number;
  maxCacheSize?: number;
  cleanupInterval?: number;
  concurrency?: ConcurrencyConfig;
  retry?: RetryConfig;
  plugins?: MediaCachePlugin[];
  debug?: boolean;
  verifyIntegrity?: boolean;
  warnOnSlowStart?: boolean;
  ignoreServerHeaders?: boolean;
  resolveSignedUrl?: SignedUrlResolver;
}

/** Concurrency configuration. */
export interface ConcurrencyConfig {
  maxConcurrent?: number;
  maxConcurrentPerHost?: number;
  maxBandwidth?: string;
}

/** Retry configuration. */
export interface RetryConfig {
  maxRetries?: number;
  backoff?: "fixed" | "exponential" | "linear";
  backoffDelay?: number;
  retryOnReconnect?: boolean;
}

/** Per-request options passed to cache.get(). */
export interface CacheRequestOptions {
  strategy?: CacheStrategy;
  ttl?: number;
  priority?: Priority;
  tags?: string[];
  version?: string;
  filename?: string;
  naming?: NamingStrategy;
  cacheKey?: string;
  headers?: Record<string, string>;
  method?: HttpMethod;
  body?: string | ArrayBuffer;
  signal?: AbortSignal;
  integrity?: string;
  verifyIntegrity?: boolean;
  ignoreServerHeaders?: boolean;
  onCancel?: CancelBehaviour;
  onProgress?: (event: DownloadProgressEvent) => void;
  retry?: boolean | RetryConfig;
  resolveSignedUrl?: SignedUrlResolver;
}

/** Download progress event. */
export interface DownloadProgressEvent {
  bytesReceived: number;
  totalBytes: number | null;
  percent: number | null;
}

/** The result returned by cache.get() — what memory provides. */
export interface CacheResult {
  uri: string;
  status: "cached" | "downloaded" | "revalidated" | "passthrough";
  metadata: CacheEntryMetadata;
  fromCache: boolean;
}

/** A download handle returned by cache.get() for cancellation and priority changes. */
export interface DownloadHandle extends Promise<CacheResult> {
  cancel(): void;
  setPriority(priority: Priority): void;
}

/** Byte range descriptor for range caching. */
export interface ByteRange {
  start: number;
  end: number;
}

/**
 * Plugin lifecycle hooks — inspired by Workbox, adapted for
 * the download → cache → stream lifecycle.
 */
export interface MediaCachePlugin {
  name: string;
  downloadWillStart?(context: PluginContext): Promise<void> | void;
  downloadDidProgress?(
    context: PluginContext,
    event: DownloadProgressEvent
  ): Promise<void> | void;
  downloadDidComplete?(context: PluginContext): Promise<void> | void;
  downloadDidFail?(
    context: PluginContext,
    error: Error
  ): Promise<void> | void;
  cacheKeyWillResolve?(
    context: PluginContext,
    key: string
  ): Promise<string> | string;
  cacheWillWrite?(
    context: PluginContext,
    data: ArrayBuffer
  ): Promise<ArrayBuffer> | ArrayBuffer;
  cacheDidWrite?(context: PluginContext): Promise<void> | void;
  cacheWillEvict?(
    context: PluginContext,
    key: string
  ): Promise<boolean> | boolean;
  cacheDidEvict?(context: PluginContext, key: string): Promise<void> | void;
  handlerDidError?(
    context: PluginContext,
    error: Error
  ): Promise<CacheResult | null> | CacheResult | null;
}

/** Context object provided to plugin hooks. */
export interface PluginContext {
  url: string;
  key: string;
  options: CacheRequestOptions;
  metadata: CacheEntryMetadata | null;
}

/** Cache event types — the signals emitted by the cache. */
export type CacheEventType =
  | "mediaRequested"
  | "downloadStarted"
  | "downloadProgress"
  | "downloadCompleted"
  | "downloadFailed"
  | "downloadCancelled"
  | "cacheHit"
  | "cacheMiss"
  | "cacheStored"
  | "cacheEvicted"
  | "cacheExpired"
  | "cacheInvalidated"
  | "cacheCleared"
  | "error";

/** Base event shape. */
export interface CacheEvent {
  type: CacheEventType;
  timestamp: number;
  key: string;
  url?: string;
}

/** Download progress event emitted by the cache. */
export interface CacheDownloadProgressEvent extends CacheEvent {
  type: "downloadProgress";
  bytesReceived: number;
  totalBytes: number | null;
  percent: number | null;
}

/** Cache hit event. */
export interface CacheHitEvent extends CacheEvent {
  type: "cacheHit";
  size: number;
  latencyMs: number;
}

/** Cache miss event. */
export interface CacheMissEvent extends CacheEvent {
  type: "cacheMiss";
}

/** Cache eviction event. */
export interface CacheEvictedEvent extends CacheEvent {
  type: "cacheEvicted";
  reason: "lru" | "ttl" | "size" | "manual";
  freedBytes: number;
}

/** Invalidation event. */
export interface CacheInvalidatedEvent extends CacheEvent {
  type: "cacheInvalidated";
  mode: InvalidationMode;
  pattern?: string | RegExp;
  tags?: string[];
}

/** Event listener callback. */
export type CacheEventListener<T extends CacheEvent = CacheEvent> = (
  event: T
) => void;

/** Queue state for inspection. */
export interface QueueState {
  active: number;
  queued: number;
  byPriority: Record<Priority, number>;
}

/** Cache statistics. */
export interface CacheStats {
  totalFiles: number;
  totalSize: number;
  maxSize: number | null;
}

/** Metrics snapshot. */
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

/**
 * The public interface of MediaCache — the contract the cache keeps with the world.
 */
export interface MediaCache {
  get(url: string, options?: CacheRequestOptions): DownloadHandle;
  prefetch(
    urls: string | string[],
    options?: CacheRequestOptions
  ): Promise<void>;
  invalidate(url: string, options?: { mode?: InvalidationMode }): Promise<void>;
  invalidateByPattern(pattern: string | RegExp): Promise<void>;
  invalidateByTag(tag: string): Promise<void>;
  delete(key: string): Promise<void>;
  deleteMany(keys: string[]): Promise<void>;
  clear(): Promise<void>;
  list(): Promise<CacheEntryMetadata[]>;
  stats(): Promise<CacheStats>;
  getMetrics(): CacheMetrics;
  getQueueState(): QueueState;
  has(url: string): Promise<boolean>;
  on<T extends CacheEvent = CacheEvent>(
    type: CacheEventType,
    listener: CacheEventListener<T>
  ): () => void;
  destroy(): void;
}
