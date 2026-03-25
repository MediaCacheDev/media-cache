export type CacheStrategy =
  | 'cache-first'
  | 'network-first'
  | 'stale-while-revalidate'
  | 'cache-only'
  | 'network-only';

export type DownloadPriority = 'high' | 'normal' | 'low' | 'background';

export type VideoPrefetchStrategy = 'progressive' | 'full';

export type RetryBackoff = 'fixed' | 'exponential' | 'linear';

export interface CacheConfig {
  /** Cache directory name (resolved under platform cache dir). */
  name?: string;
  /** Absolute path override (ignores name). */
  basePath?: string;
  maxSizeBytes?: number;
  defaultStrategy?: CacheStrategy;
  defaultTTL?: number;
  maxConcurrentDownloads?: number;
  cleanupIntervalMs?: number;
  debug?: boolean;
  retryEnabled?: boolean;
  retryMaxRetries?: number;
  retryBackoff?: RetryBackoff;
  retryBackoffDelayMs?: number;
  retryOnReconnect?: boolean;
}

export interface GetOptions {
  strategy?: CacheStrategy;
  ttl?: number;
  cacheKey?: string;
  ignoreServerHeaders?: boolean;
  integrity?: string;
  tags?: string[];
  headers?: Record<string, string>;
}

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
  failedDownloads: number;
  activeDownloads: number;
  completedDownloads: number;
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

export interface StreamingSessionResult {
  sessionId: string;
}

export interface CacheEvent {
  type: string;
  key: string;
  sizeBytes: number;
  percent: number;
}

// ── Plugin interface ──────────────────────────────────────────────────

export interface MediaCachePlugin {
  // Lifecycle
  create(options: { config: CacheConfig }): Promise<{ cacheId: string }>;
  destroy(options: { cacheId: string }): Promise<void>;

  // Get / Has
  get(options: { cacheId: string; url: string; options?: GetOptions }): Promise<CacheResult>;
  has(options: { cacheId: string; key: string }): Promise<{ value: boolean }>;

  // Invalidation
  invalidate(options: { cacheId: string; key: string }): Promise<void>;
  invalidateByTag(options: { cacheId: string; tag: string }): Promise<{ count: number }>;
  clear(options: { cacheId: string }): Promise<void>;

  // Stats / Metrics
  getStats(options: { cacheId: string }): Promise<CacheStats>;
  getMetrics(options: { cacheId: string }): Promise<CacheMetrics>;
  resetMetrics(options: { cacheId: string }): Promise<void>;

  // List / Sync
  listAll(options: { cacheId: string }): Promise<{ entries: CacheEntry[] }>;
  sync(options: { cacheId: string; removeOrphans?: boolean }): Promise<SyncResult>;

  // Downloads
  enqueueDownload(options: {
    cacheId: string;
    key: string;
    url: string;
    rangeStart?: number;
    rangeEnd?: number;
    priority?: DownloadPriority;
  }): Promise<void>;
  cancelDownload(options: { cacheId: string; key: string }): Promise<void>;

  // Streaming
  createStreamingSession(options: {
    cacheId: string;
    key: string;
    url: string;
    prefetchStrategy?: VideoPrefetchStrategy;
  }): Promise<StreamingSessionResult>;
  destroyStreamingSession(options: { cacheId: string; sessionId: string }): Promise<void>;
  requestRange(options: { cacheId: string; sessionId: string; start: number; end: number }): Promise<void>;
  sessionPlayerIdle(options: { cacheId: string; sessionId: string }): Promise<void>;
  getBufferedRanges(options: { cacheId: string; key: string }): Promise<{ ranges: ByteRange[] }>;

  // Native video overlay
  playVideo(options: {
    cacheId: string;
    url: string;
    prefetchStrategy?: VideoPrefetchStrategy;
    x?: number;
    y?: number;
    width?: number;
    height?: number;
  }): Promise<{ playerId: string }>;
  pauseVideo(options: { playerId: string }): Promise<void>;
  resumeVideo(options: { playerId: string }): Promise<void>;
  seekVideo(options: { playerId: string; positionMs: number }): Promise<void>;
  destroyVideo(options: { playerId: string }): Promise<void>;
}
