import type {
  MediaCacheBackend,
  BackendGetOptions,
  BackendCacheResult,
  BackendCacheStats,
  BackendCacheMetrics,
  BackendCacheEntry,
  BackendCacheEvent,
  BackendEventType,
  BackendVideoSource,
} from "media-cache/react-native";
import { MediaCache } from "./MediaCache";
import type { MediaCacheConfig, EventType, CacheEvent } from "./types";

const BACKEND_TO_NATIVE_EVENT: Record<BackendEventType, EventType> = {
  downloadStarted: "downloadStarted",
  downloadProgress: "downloadProgress",
  downloadCompleted: "downloadCompleted",
  downloadFailed: "downloadFailed",
  cacheHit: "cacheHit",
  cacheMiss: "cacheMiss",
  cacheEvicted: "cacheEvicted",
  cacheCleared: "cacheCleared",
  error: "error",
};

function nativeEventToBackend(
  type: BackendEventType,
  e: CacheEvent,
): BackendCacheEvent {
  return {
    type,
    key: e.key,
    sizeBytes: e.sizeBytes,
    percent: e.percent,
  };
}

/**
 * NativeBackend wraps the C++ native module (`MediaCache`) to satisfy
 * the unified `MediaCacheBackend` interface.
 */
export class NativeBackend implements MediaCacheBackend {
  private _cache: MediaCache;

  constructor(config: MediaCacheConfig) {
    this._cache = new MediaCache(config);
  }

  /** Access the underlying native MediaCache for advanced use. */
  get inner(): MediaCache {
    return this._cache;
  }

  get cacheInstanceId(): number {
    return this._cache.instanceId;
  }

  get(
    url: string,
    options?: BackendGetOptions,
  ): Promise<BackendCacheResult> & { cancel?: () => void } {
    const promise = this._cache
      .get(url, {
        strategy: options?.strategy,
        priority: options?.priority,
        ttl: options?.ttl,
        tags: options?.tags,
        cacheKey: options?.cacheKey,
      })
      .then(
        (r): BackendCacheResult => ({
          uri: r.uri,
          fromCache: r.fromCache,
          key: r.key,
          sizeBytes: r.sizeBytes,
        }),
      ) as Promise<BackendCacheResult> & { cancel?: () => void };

    return promise;
  }

  async has(key: string): Promise<boolean> {
    return this._cache.has(key);
  }

  async invalidate(key: string): Promise<void> {
    this._cache.invalidate(key);
  }

  async clear(): Promise<void> {
    this._cache.clear();
  }

  async stats(): Promise<BackendCacheStats> {
    const s = this._cache.stats();
    return {
      totalSize: s.totalSize,
      maxSize: s.maxSize,
      entryCount: s.entryCount,
      activeDownloads: s.activeDownloads,
      queuedDownloads: s.queuedDownloads,
    };
  }

  async metrics(): Promise<BackendCacheMetrics> {
    const m = this._cache.metrics();
    return {
      totalRequests: m.totalRequests,
      cacheHits: m.cacheHits,
      cacheMisses: m.cacheMisses,
      hitRate: m.hitRate,
      totalBytesDownloaded: m.totalBytesDownloaded,
      totalBytesServedFromCache: m.totalBytesServedFromCache,
      bandwidthSaved: m.bandwidthSaved,
      bandwidthSavedPercent: m.bandwidthSavedPercent,
      avgCacheLatencyMs: m.avgCacheLatencyMs,
      avgNetworkLatencyMs: m.avgNetworkLatencyMs,
      totalErrors: m.totalErrors,
      totalRetries: m.totalRetries,
      failedDownloads: m.failedDownloads,
      activeDownloads: m.activeDownloads,
      queuedDownloads: m.queuedDownloads,
      completedDownloads: m.completedDownloads,
    };
  }

  async list(): Promise<BackendCacheEntry[]> {
    return this._cache.listAll();
  }

  async getEntry(key: string): Promise<BackendCacheEntry | null> {
    return this._cache.getEntry(key);
  }

  on(
    event: BackendEventType,
    cb: (e: BackendCacheEvent) => void,
  ): () => void {
    const nativeEvent = BACKEND_TO_NATIVE_EVENT[event];
    if (!nativeEvent) return () => {};
    return this._cache.on(nativeEvent, (e) => cb(nativeEventToBackend(event, e)));
  }

  createVideoSource(key: string, url: string): BackendVideoSource {
    return this._cache.createVideoSource(key, url);
  }

  cancelDownload(key: string): void {
    this._cache.cancelDownload(key);
  }

  cancelAllDownloads(): void {
    this._cache.cancelAllDownloads();
  }

  async getBufferedRanges(key: string): Promise<Array<{ start: number; end: number }>> {
    return this._cache.getBufferedRanges(key);
  }

  async getTotalSize(key: string): Promise<number> {
    return this._cache.getTotalSize(key);
  }

  destroy(): void {
    this._cache.destroy();
  }
}

/**
 * Create a `NativeBackend` — a `MediaCacheBackend` backed by the C++ native module.
 *
 * @example
 * ```ts
 * import { createNativeBackend } from "media-cache-react-native";
 * import { CacheProvider } from "media-cache/react-native";
 *
 * const cache = createNativeBackend({
 *   name: "media",
 *   location: "cache",
 *   maxSizeBytes: 500 * 1024 * 1024,
 * });
 *
 * <CacheProvider value={cache}>
 *   <App />
 * </CacheProvider>
 * ```
 */
export function createNativeBackend(config: MediaCacheConfig): NativeBackend {
  return new NativeBackend(config);
}
