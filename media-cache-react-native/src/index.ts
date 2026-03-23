import { NativeModules, NativeEventEmitter, Platform } from 'react-native';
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
  VideoSource,
  NativeMediaCache,
  PrefetchStrategy,
  ByteRange,
  StreamingSessionInfo,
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
  error: 13,
};

function getNativeModule(): NativeMediaCache {
  const jsiModule = (global as any).__MediaCacheProxy;
  if (jsiModule) return jsiModule;

  const nativeModule = NativeModules.MediaCacheNative;
  if (nativeModule) return nativeModule;

  throw new Error(
    'media-cache-react-native: Native module not found. ' +
      'Make sure the package is properly linked.',
  );
}

export class MediaCache {
  private native: NativeMediaCache;

  constructor(_config?: MediaCacheConfig) {
    this.native = getNativeModule();
  }

  async get(url: string, opts?: GetOptions): Promise<CacheResult> {
    const strategy = STRATEGY_MAP[opts?.strategy ?? 'cache-first'];
    const ttl = opts?.ttl ?? 0;
    const result = this.native.get(url, strategy, ttl);
    return result instanceof Promise ? result : Promise.resolve(result);
  }

  has(key: string): boolean {
    return this.native.has(key);
  }

  invalidate(key: string): void {
    this.native.invalidate(key);
  }

  invalidateByTag(tag: string): number {
    return this.native.invalidateByTag(tag);
  }

  clear(): void {
    this.native.clear();
  }

  stats(): CacheStats {
    return this.native.stats();
  }

  metrics(): CacheMetrics {
    return this.native.metrics();
  }

  resetMetrics(): void {
    this.native.resetMetrics();
  }

  listAll(): CacheEntry[] {
    return this.native.listAll();
  }

  sync(removeOrphans: boolean = true): SyncResult {
    return this.native.sync(removeOrphans);
  }

  cancelDownload(key: string): void {
    this.native.cancelDownload(key);
  }

  cancelAllDownloads(): void {
    this.native.cancelAllDownloads();
  }

  createVideoSource(key: string, url: string): VideoSource {
    return this.native.createVideoSource(key, url);
  }

  createStreamingSession(
    key: string,
    url: string,
    prefetchStrategy: PrefetchStrategy = 'progressive',
  ): StreamingSessionInfo {
    const strategyNum = prefetchStrategy === 'full' ? 1 : 0;
    const sessionId = this.native.createStreamingSession(key, url, strategyNum);
    return { sessionId, key };
  }

  destroyStreamingSession(sessionId: number): void {
    this.native.destroyStreamingSession(sessionId);
  }

  getBufferedRanges(key: string): ByteRange[] {
    return this.native.getBufferedRanges(key);
  }

  getTotalSize(key: string): number {
    return this.native.getTotalSize(key);
  }

  requestRange(sessionId: number, start: number, end: number): void {
    this.native.requestRange(sessionId, start, end);
  }

  sessionPlayerIdle(sessionId: number): void {
    this.native.sessionPlayerIdle(sessionId);
  }

  on(eventType: EventType, callback: (event: CacheEvent) => void): () => void {
    const typeNum = EVENT_TYPE_MAP[eventType];
    const isJSI = !!(global as any).__MediaCacheProxy;

    if (isJSI) {
      const id = this.native.on(typeNum, callback);
      return () => this.native.removeListener(id);
    }

    // NativeModule path: register native listener, receive via DeviceEventEmitter
    const id = this.native.on(typeNum, () => {});
    const nativeModule = NativeModules.MediaCacheNative;
    const emitter = new NativeEventEmitter(nativeModule);
    const sub = emitter.addListener('MediaCacheEvent', (data: any) => {
      if (data.type === typeNum) {
        callback({
          type: eventType,
          key: data.key,
          sizeBytes: data.sizeBytes,
          percent: data.percent,
        });
      }
    });
    return () => {
      this.native.removeListener(id);
      sub.remove();
    };
  }
}
