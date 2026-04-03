import { NativeModules, NativeEventEmitter } from 'react-native';
import type {
  CacheResult,
  CacheStats,
  CacheEntry,
  CacheMetrics,
  SyncResult,
  CacheEvent,
  GetOptions,
  CacheStrategy,
  EventType,
  MediaCacheConfig,
  NativeCreateConfig,
  VideoSource,
  NativeMediaCache,
  PrefetchStrategy,
  ByteRange,
  StreamingSessionInfo,
  RetryBackoff,
} from './types';

export * from './types';
export { NativeBackend, createNativeBackend } from './native-backend';
export { CachedVideo } from './CachedVideo';
export type { CachedVideoProps, CachedVideoSource, CachedVideoHandle } from './CachedVideo';
export { setupWebServiceWorker, isWebServiceWorkerActive } from './web-helpers';
export type { WebServiceWorkerOptions } from './web-helpers';

const STRATEGY_MAP: Record<CacheStrategy, number> = {
  'cache-first': 0,
  'network-first': 1,
  'stale-while-revalidate': 2,
  'cache-only': 3,
  'network-only': 4,
};

const BACKOFF_MAP: Record<RetryBackoff, number> = {
  fixed: 0,
  exponential: 1,
  linear: 2,
};

const EVENT_TYPE_MAP: Record<EventType, number> = {
  mediaRequested: 0,
  downloadStarted: 1,
  downloadProgress: 2,
  downloadCompleted: 3,
  downloadFailed: 4,
  downloadCancelled: 5,
  cacheHit: 6,
  cacheMiss: 7,
  cacheStored: 8,
  cacheEvicted: 9,
  cacheExpired: 10,
  cacheInvalidated: 11,
  cacheCleared: 12,
  cacheSyncOrphaned: 13,
  cacheSyncCompleted: 14,
  error: 15,
};

function serializeConfig(config: MediaCacheConfig): NativeCreateConfig {
  return {
    name: config.name,
    location: config.location ?? 'cache',
    basePath: config.basePath,
    maxSizeBytes: config.maxSizeBytes ?? 500 * 1024 * 1024,
    defaultStrategy: STRATEGY_MAP[config.defaultStrategy ?? 'cache-first'],
    defaultTTL: config.defaultTTL ?? 0,
    maxConcurrentDownloads: config.maxConcurrentDownloads ?? 6,
    cleanupIntervalMs: config.cleanupIntervalMs ?? 3_600_000,
    debug: config.debug ?? false,
    retryEnabled: config.retryEnabled ?? false,
    retryMaxRetries: config.retryMaxRetries ?? 3,
    retryBackoff: BACKOFF_MAP[config.retryBackoff ?? 'exponential'],
    retryBackoffDelayMs: config.retryBackoffDelayMs ?? 1000,
    retryOnReconnect: config.retryOnReconnect ?? false,
    evictionPolicy: config.evictionPolicy ?? 'decay',  // string or { type, ...params }
    decayHalfLifeMs: config.decayHalfLifeMs ?? 604_800_000,
    sizeWeight: config.sizeWeight ?? 0,
    ageWeight: config.ageWeight ?? 0,
    proactiveSweepEnabled: config.proactiveSweep?.enabled ?? false,
    proactiveSweepTargetPct: config.proactiveSweep?.targetPercent ?? 50,
    proactiveSweepIntervalHours: config.proactiveSweep?.intervalHours ?? 24,
    idleDecayEnabled: config.idleCacheDecay?.enabled ?? false,
    idleDecayHalfLifeDays: config.idleCacheDecay?.halfLifeDays ?? 7,
    idleDecayMinBudgetBytes: config.idleCacheDecay?.minBudgetBytes ?? 0,
    idleDecaySweepIntervalHours: config.idleCacheDecay?.sweepIntervalHours ?? 12,
    videoChunkingEnabled: config.videoChunking?.enabled ?? false,
    videoChunkSizeBytes: config.videoChunking?.chunkSizeBytes ?? 2 * 1024 * 1024,
    videoChunkDefaultEvictionGranularity: config.videoChunking?.defaultEvictionGranularity ?? 'video',
  };
}

function getNativeModule(): NativeMediaCache {
  const nm = NativeModules.MediaCacheNative as NativeMediaCache | undefined;
  if (!nm) {
    throw new Error(
      'media-cache-react-native: Native module not found. ' +
        'Make sure the package is properly linked.',
    );
  }
  return nm;
}

export class MediaCache {
  private _nm: NativeMediaCache;
  private _instanceId: number;
  private _destroyed = false;

  constructor(config: MediaCacheConfig) {
    this._nm = getNativeModule();
    this._instanceId = this._nm.create(serializeConfig(config));
  }

  get instanceId(): number {
    return this._instanceId;
  }

  private ensureAlive(): void {
    if (this._destroyed) {
      throw new Error('MediaCache instance has been destroyed');
    }
  }

  destroy(): void {
    if (this._destroyed) return;
    this._destroyed = true;
    this._nm.destroy(this._instanceId);
  }

  async get(url: string, opts?: GetOptions): Promise<CacheResult> {
    this.ensureAlive();
    const strategy = STRATEGY_MAP[opts?.strategy ?? 'cache-first'];
    const ttl = opts?.ttl ?? 0;

    const nativeOpts: Record<string, unknown> = { strategy, ttl };
    if (opts?.cacheKey) nativeOpts.cacheKey = opts.cacheKey;
    if (opts?.ignoreServerHeaders) nativeOpts.ignoreServerHeaders = true;
    if (opts?.integrity) nativeOpts.integrity = opts.integrity;
    if (opts?.tags && opts.tags.length > 0) nativeOpts.tags = opts.tags;
    if (opts?.headers && Object.keys(opts.headers).length > 0) nativeOpts.headers = opts.headers;
    const result = this._nm.get(this._instanceId, url, nativeOpts);
    return result instanceof Promise ? result : Promise.resolve(result);
  }

  has(key: string): boolean {
    this.ensureAlive();
    return this._nm.has(this._instanceId, key);
  }

  invalidate(key: string): void {
    this.ensureAlive();
    this._nm.invalidate(this._instanceId, key);
  }

  async pin(key: string): Promise<void> {
    this.ensureAlive();
    return this._nm.pin(this._instanceId, key);
  }

  async unpin(key: string): Promise<void> {
    this.ensureAlive();
    return this._nm.unpin(this._instanceId, key);
  }

  invalidateByTag(tag: string): number {
    this.ensureAlive();
    return this._nm.invalidateByTag(this._instanceId, tag);
  }

  clear(): void {
    this.ensureAlive();
    this._nm.clear(this._instanceId);
  }

  stats(): CacheStats {
    this.ensureAlive();
    return this._nm.stats(this._instanceId);
  }

  metrics(): CacheMetrics {
    this.ensureAlive();
    return this._nm.metrics(this._instanceId);
  }

  resetMetrics(): void {
    this.ensureAlive();
    this._nm.resetMetrics(this._instanceId);
  }

  listAll(): CacheEntry[] {
    this.ensureAlive();
    return this._nm.listAll(this._instanceId);
  }

  getEntry(key: string): CacheEntry | null {
    this.ensureAlive();
    return this._nm.getEntry(this._instanceId, key);
  }

  listChunks(key: string): CacheEntry[] {
    this.ensureAlive();
    return this._nm.listChunks(this._instanceId, key);
  }

  setEvictionGranularity(key: string, granularity: string): void {
    this.ensureAlive();
    this._nm.setEvictionGranularity(this._instanceId, key, granularity);
  }

  sync(removeOrphans: boolean = true): SyncResult {
    this.ensureAlive();
    return this._nm.sync(this._instanceId, removeOrphans);
  }

  cancelDownload(key: string): void {
    this.ensureAlive();
    this._nm.cancelDownload(this._instanceId, key);
  }

  cancelAllDownloads(): void {
    this.ensureAlive();
    this._nm.cancelAllDownloads(this._instanceId);
  }

  createVideoSource(key: string, url: string): VideoSource {
    this.ensureAlive();
    return this._nm.createVideoSource(this._instanceId, key, url);
  }

  createStreamingSession(
    key: string,
    url: string,
    prefetchStrategy: PrefetchStrategy = 'progressive',
    cacheStrategy: CacheStrategy = 'cache-first',
  ): StreamingSessionInfo {
    this.ensureAlive();
    const strategyNum = prefetchStrategy === 'full' ? 1 : 0;
    const cacheStrategyNum = STRATEGY_MAP[cacheStrategy];
    const sessionId = this._nm.createStreamingSession(this._instanceId, key, url, strategyNum, cacheStrategyNum);
    return { sessionId, key };
  }

  destroyStreamingSession(sessionId: number): void {
    this.ensureAlive();
    this._nm.destroyStreamingSession(this._instanceId, sessionId);
  }

  getBufferedRanges(key: string): ByteRange[] {
    this.ensureAlive();
    return this._nm.getBufferedRanges(this._instanceId, key);
  }

  getTotalSize(key: string): number {
    this.ensureAlive();
    return this._nm.getTotalSize(this._instanceId, key);
  }

  requestRange(sessionId: number, start: number, end: number): void {
    this.ensureAlive();
    this._nm.requestRange(this._instanceId, sessionId, start, end);
  }

  sessionPlayerIdle(sessionId: number): void {
    this.ensureAlive();
    this._nm.sessionPlayerIdle(this._instanceId, sessionId);
  }

  on(eventType: EventType, callback: (event: CacheEvent) => void): () => void {
    this.ensureAlive();
    const typeNum = EVENT_TYPE_MAP[eventType];

    const id = this._nm.on(this._instanceId, typeNum);
    const emitter = new NativeEventEmitter(NativeModules.MediaCacheNative);
    const sub = emitter.addListener('MediaCacheEvent', (data: any) => {
      if (data.instanceId === this._instanceId && data.type === typeNum) {
        callback({
          type: eventType,
          key: data.key,
          sizeBytes: data.sizeBytes,
          percent: data.percent,
        });
      }
    });
    return () => {
      if (!this._destroyed) {
        this._nm.removeListener(this._instanceId, id);
      }
      sub.remove();
    };
  }
}
