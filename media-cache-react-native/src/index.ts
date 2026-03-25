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
export type { CachedVideoProps, CachedVideoSource } from './CachedVideo';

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
  };
}

type JSIInstance = {
  get(url: string, strategy: number, ttl: number): CacheResult;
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
  createStreamingSession(key: string, url: string, prefetchStrategy: number): number;
  destroyStreamingSession(sessionId: number): void;
  getBufferedRanges(key: string): ByteRange[];
  getTotalSize(key: string): number;
  requestRange(sessionId: number, start: number, end: number): void;
  sessionPlayerIdle(sessionId: number): void;
  destroy(): void;
};

export class MediaCache {
  private _jsi: JSIInstance | null = null;
  private _nm: NativeMediaCache | null = null;
  private _instanceId: number = -1;
  private _destroyed = false;

  constructor(config: MediaCacheConfig) {
    const nativeConfig = serializeConfig(config);

    // Try JSI factory first (registered as globalThis.__createMediaCache)
    const jsiFactory = (globalThis as any).__createMediaCache;
    if (typeof jsiFactory === 'function') {
      this._jsi = jsiFactory(nativeConfig) as JSIInstance;
      return;
    }

    // Fall back to NativeModule
    const nm = NativeModules.MediaCacheNative as NativeMediaCache | undefined;
    if (!nm) {
      throw new Error(
        'media-cache-react-native: Native module not found. ' +
          'Make sure the package is properly linked.',
      );
    }
    this._nm = nm;
    this._instanceId = nm.create(nativeConfig);
  }

  private ensureAlive(): void {
    if (this._destroyed) {
      throw new Error('MediaCache instance has been destroyed');
    }
  }

  destroy(): void {
    if (this._destroyed) return;
    this._destroyed = true;
    if (this._jsi) {
      this._jsi.destroy();
      this._jsi = null;
    } else if (this._nm) {
      this._nm.destroy(this._instanceId);
      this._nm = null;
    }
  }

  async get(url: string, opts?: GetOptions): Promise<CacheResult> {
    this.ensureAlive();
    const strategy = STRATEGY_MAP[opts?.strategy ?? 'cache-first'];
    const ttl = opts?.ttl ?? 0;

    if (this._jsi) {
      return Promise.resolve(this._jsi.get(url, strategy, ttl));
    }

    const nativeOpts: Record<string, unknown> = { strategy, ttl };
    if (opts?.cacheKey) nativeOpts.cacheKey = opts.cacheKey;
    if (opts?.ignoreServerHeaders) nativeOpts.ignoreServerHeaders = true;
    if (opts?.integrity) nativeOpts.integrity = opts.integrity;
    if (opts?.tags && opts.tags.length > 0) nativeOpts.tags = opts.tags;
    if (opts?.headers && Object.keys(opts.headers).length > 0) nativeOpts.headers = opts.headers;
    const result = this._nm!.get(this._instanceId, url, nativeOpts);
    return result instanceof Promise ? result : Promise.resolve(result);
  }

  has(key: string): boolean {
    this.ensureAlive();
    if (this._jsi) return this._jsi.has(key);
    return this._nm!.has(this._instanceId, key);
  }

  invalidate(key: string): void {
    this.ensureAlive();
    if (this._jsi) return this._jsi.invalidate(key);
    this._nm!.invalidate(this._instanceId, key);
  }

  invalidateByTag(tag: string): number {
    this.ensureAlive();
    if (this._jsi) return this._jsi.invalidateByTag(tag);
    return this._nm!.invalidateByTag(this._instanceId, tag);
  }

  clear(): void {
    this.ensureAlive();
    if (this._jsi) return this._jsi.clear();
    this._nm!.clear(this._instanceId);
  }

  stats(): CacheStats {
    this.ensureAlive();
    if (this._jsi) return this._jsi.stats();
    return this._nm!.stats(this._instanceId);
  }

  metrics(): CacheMetrics {
    this.ensureAlive();
    if (this._jsi) return this._jsi.metrics();
    return this._nm!.metrics(this._instanceId);
  }

  resetMetrics(): void {
    this.ensureAlive();
    if (this._jsi) return this._jsi.resetMetrics();
    this._nm!.resetMetrics(this._instanceId);
  }

  listAll(): CacheEntry[] {
    this.ensureAlive();
    if (this._jsi) return this._jsi.listAll();
    return this._nm!.listAll(this._instanceId);
  }

  sync(removeOrphans: boolean = true): SyncResult {
    this.ensureAlive();
    if (this._jsi) return this._jsi.sync(removeOrphans);
    return this._nm!.sync(this._instanceId, removeOrphans);
  }

  cancelDownload(key: string): void {
    this.ensureAlive();
    if (this._jsi) return this._jsi.cancelDownload(key);
    this._nm!.cancelDownload(this._instanceId, key);
  }

  cancelAllDownloads(): void {
    this.ensureAlive();
    if (this._jsi) return this._jsi.cancelAllDownloads();
    this._nm!.cancelAllDownloads(this._instanceId);
  }

  createVideoSource(key: string, url: string): VideoSource {
    this.ensureAlive();
    if (this._jsi) return this._jsi.createVideoSource(key, url);
    return this._nm!.createVideoSource(this._instanceId, key, url);
  }

  createStreamingSession(
    key: string,
    url: string,
    prefetchStrategy: PrefetchStrategy = 'progressive',
  ): StreamingSessionInfo {
    this.ensureAlive();
    const strategyNum = prefetchStrategy === 'full' ? 1 : 0;
    if (this._jsi) {
      const sessionId = this._jsi.createStreamingSession(key, url, strategyNum);
      return { sessionId, key };
    }
    const sessionId = this._nm!.createStreamingSession(this._instanceId, key, url, strategyNum);
    return { sessionId, key };
  }

  destroyStreamingSession(sessionId: number): void {
    this.ensureAlive();
    if (this._jsi) return this._jsi.destroyStreamingSession(sessionId);
    this._nm!.destroyStreamingSession(this._instanceId, sessionId);
  }

  getBufferedRanges(key: string): ByteRange[] {
    this.ensureAlive();
    if (this._jsi) return this._jsi.getBufferedRanges(key);
    return this._nm!.getBufferedRanges(this._instanceId, key);
  }

  getTotalSize(key: string): number {
    this.ensureAlive();
    if (this._jsi) return this._jsi.getTotalSize(key);
    return this._nm!.getTotalSize(this._instanceId, key);
  }

  requestRange(sessionId: number, start: number, end: number): void {
    this.ensureAlive();
    if (this._jsi) return this._jsi.requestRange(sessionId, start, end);
    this._nm!.requestRange(this._instanceId, sessionId, start, end);
  }

  sessionPlayerIdle(sessionId: number): void {
    this.ensureAlive();
    if (this._jsi) return this._jsi.sessionPlayerIdle(sessionId);
    this._nm!.sessionPlayerIdle(this._instanceId, sessionId);
  }

  on(eventType: EventType, callback: (event: CacheEvent) => void): () => void {
    this.ensureAlive();
    const typeNum = EVENT_TYPE_MAP[eventType];

    if (this._jsi) {
      const id = this._jsi.on(typeNum, callback);
      return () => {
        if (!this._destroyed && this._jsi) this._jsi.removeListener(id);
      };
    }

    // NativeModule path
    const id = this._nm!.on(this._instanceId, typeNum, () => {});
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
      if (!this._destroyed && this._nm) {
        this._nm.removeListener(this._instanceId, id);
      }
      sub.remove();
    };
  }
}
