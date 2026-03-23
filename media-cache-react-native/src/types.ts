export type CacheStrategy =
  | 'cache-first'
  | 'network-first'
  | 'stale-while-revalidate'
  | 'cache-only'
  | 'network-only';

export type DownloadPriority = 'high' | 'normal' | 'low' | 'background';

export type InvalidationMode = 'hard' | 'soft';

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
  | 'error';

export interface GetOptions {
  strategy?: CacheStrategy;
  ttl?: number;
  tags?: string[];
  priority?: DownloadPriority;
  cacheKey?: string;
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

export interface CacheMetrics {
  totalRequests: number;
  cacheHits: number;
  cacheMisses: number;
  hitRate: number;
  totalBytesDownloaded: number;
  bandwidthSaved: number;
  avgCacheLatencyMs: number;
  avgNetworkLatencyMs: number;
  totalErrors: number;
  failedDownloads: number;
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

export interface MediaCacheConfig {
  basePath?: string;
  maxSizeBytes?: number;
  defaultStrategy?: CacheStrategy;
  defaultTTL?: number;
  maxConcurrentDownloads?: number;
  requestConfig?: (url: string) => Promise<{ headers?: Record<string, string> }>;
}

export interface VideoSource {
  uri: string;
  type?: string;
  headers?: Record<string, string>;
}

export type PrefetchStrategy = 'progressive' | 'full';

export interface StreamingSessionInfo {
  sessionId: number;
  key: string;
}

export interface NativeMediaCache {
  get(url: string, strategy: number, ttl: number): CacheResult | Promise<CacheResult>;
  has(key: string): boolean;
  invalidate(key: string): void;
  invalidateByTag(tag: string): number;
  clear(): void;
  stats(): CacheStats;
  metrics(): CacheMetrics;
  resetMetrics(): void;
  listAll(): CacheEntry[];
  sync(removeOrphans: boolean): SyncResult;
  cancelDownload(key: string): void;
  cancelAllDownloads(): void;
  createVideoSource(key: string, url: string): VideoSource;
  on(eventType: number, callback: (event: CacheEvent) => void): number;
  removeListener(id: number): void;

  // Streaming session API
  createStreamingSession(key: string, url: string, prefetchStrategy: number): number;
  destroyStreamingSession(sessionId: number): void;
  getBufferedRanges(key: string): ByteRange[];
  getTotalSize(key: string): number;
  requestRange(sessionId: number, start: number, end: number): void;
  sessionPlayerIdle(sessionId: number): void;
}
