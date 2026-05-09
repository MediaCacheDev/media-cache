import type { CacheStrategy, Priority, PutData, SignedUrlResolver } from "../types.js";

/** Options for a backend get() call. */
export interface BackendGetOptions {
  strategy?: CacheStrategy;
  priority?: Priority;
  ttl?: number;
  tags?: string[];
  cacheKey?: string;
  pinned?: boolean;
  onProgress?: (event: BackendProgressEvent) => void;
  /** Resolve a fresh signed URL for the given cache key. Resolution runs on the JS side. */
  resolveSignedUrl?: SignedUrlResolver;
}

/**
 * Options for a backend `put()` call. Mirrors the persistable subset of
 * `CacheRequestOptions` from the JS core — fields here are written onto the
 * resulting entry's request defaults and replayed on later refetches via
 * the 3-tier resolver.
 *
 * Kept deliberately wider than `BackendGetOptions` because `put()` is the
 * single entry point that seeds an entry with credentials / naming /
 * version metadata that has no place on a per-`get()` call.
 */
export interface BackendPutOptions extends BackendGetOptions {
  ignoreServerHeaders?: boolean;
  includeQueryString?: boolean;
  credentials?: 'include' | 'omit' | 'same-origin';
  naming?: 'original' | 'uuid' | 'custom';
  filename?: string;
  version?: string;
  headers?: Record<string, string>;
}

/** Progress event from the backend. */
export interface BackendProgressEvent {
  bytesReceived: number;
  totalBytes: number | null;
  percent: number | null;
}

/** Result of a successful get() call — common shape across backends. */
export interface BackendCachedMedia {
  /**
   * Local file path for the cached entry. Renamed from `uri` → `src`
   * (April 2026) for cross-platform parity with the public
   * `media-cache-react-native` `CachedMedia` and the canonical field
   * name used everywhere else.
   */
  src: string;
  fromCache: boolean;
  key: string;
  sizeBytes: number;
}

/** Cache statistics — common shape across backends. */
export interface BackendCacheStats {
  totalSize: number;
  maxSize: number;
  entryCount: number;
  activeDownloads: number;
  queuedDownloads: number;
}

/** Cache metrics — full shape matching C++ CacheMetrics. */
export interface BackendCacheMetrics {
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

/** Cache entry metadata. */
export interface BackendCacheEntry {
  key: string;
  url: string;
  totalSize: number;
  cachedBytes: number;
  complete: boolean;
  createdAt: number;
  lastAccessedAt: number;
  expiresAt: number;
  pinned: boolean;
}

/** Event types emitted by the backend. */
export type BackendEventType =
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
  | "cacheCleared"
  | "entryRevalidated"
  | "error";

/**
 * Event payload from the backend.
 *
 * `sizeBytes` carries `bytesReceived` on `downloadProgress` events and
 * the final entry size on `downloadCompleted`. `totalBytes` is the
 * advertised content length on `downloadProgress` (may be `null` for
 * unknown-length streams). Native plugins (iOS / Android / Capacitor)
 * are expected to populate `totalBytes` from the response's
 * `Content-Length` header / equivalent — older plugin builds that
 * don't send it will simply leave it `undefined`, in which case the
 * store falls back to the previous value (or `null`).
 */
export interface BackendCacheEvent {
  type: BackendEventType;
  key: string;
  sizeBytes?: number;
  totalBytes?: number | null;
  percent?: number;
  error?: string;
}

/** Video source descriptor for native player integration. */
export interface BackendVideoSource {
  uri: string;
  type?: string;
  headers?: Record<string, string>;
}

/**
 * The unified backend interface for React Native.
 *
 * Both the JS engine (`JsBackend`) and the native C++ module (`NativeBackend`)
 * implement this contract. Hooks and components code against this interface,
 * making them backend-agnostic.
 */
export interface MediaCacheBackend {
  /** Fetch a resource — from cache or network based on strategy. */
  get(url: string, options?: BackendGetOptions): Promise<BackendCachedMedia> & { cancel?: () => void };

  /**
   * Insert or replace a cache entry from caller-provided bytes. Mirrors
   * the cross-platform `MediaCache.put` contract — `url` may be `null`
   * for key-only entries (which are evicted on TTL expiry rather than
   * refetched), in which case `options.cacheKey` is required.
   *
   * Resolves with the stored entry's key.
   */
  put(
    url: string | null,
    data: PutData,
    options?: BackendPutOptions,
  ): Promise<string>;

  /** Check whether a key exists in the cache. */
  has(key: string): Promise<boolean>;

  /** Invalidate a cached entry. */
  invalidate(key: string): Promise<void>;

  /** Clear the entire cache. */
  clear(): Promise<void>;

  /** Get cache statistics. */
  stats(): Promise<BackendCacheStats>;

  /** Get cache metrics (hits, misses, bandwidth, latency, etc.). */
  metrics(): Promise<BackendCacheMetrics>;

  /** List all cache entries. */
  list(): Promise<BackendCacheEntry[]>;

  /** Get a single cache entry by key. Returns null if not found. */
  getEntry(key: string): Promise<BackendCacheEntry | null>;

  /** Subscribe to cache events. Returns an unsubscribe function. */
  on(event: BackendEventType, cb: (e: BackendCacheEvent) => void): () => void;

  /**
   * Promise-based companion to `on()`. Resolves with the next event of the
   * given type; supports optional `timeoutMs` and `AbortSignal` for cancellation.
   */
  once(
    event: BackendEventType,
    options?: { timeoutMs?: number; signal?: AbortSignal }
  ): Promise<BackendCacheEvent>;

  /**
   * Create a video source for native player integration.
   * Only meaningful on the native backend — JS backend returns a simple file URI.
   */
  createVideoSource?(key: string, url: string): BackendVideoSource | Promise<BackendVideoSource>;

  /** Cancel a download by key. */
  cancelDownload?(key: string): Promise<void>;

  /** Cancel all active downloads. */
  cancelAllDownloads?(): Promise<void>;

  /** Get the cached byte ranges for a given cache key (video streaming). */
  getBufferedRanges?(key: string): Promise<Array<{ start: number; end: number }>>;

  /** Get the total size in bytes for a given cache key. Returns 0 if unknown. */
  getTotalSize?(key: string): Promise<number>;

  /** Native cache instance ID (used to share a cache between backend and native views). */
  readonly cacheInstanceId?: number;

  /** Tear down the backend and release resources. */
  destroy(): Promise<void>;
}
