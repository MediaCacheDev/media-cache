import type {
  MediaCacheBackend,
  BackendGetOptions,
  BackendPutOptions,
  BackendCachedMedia,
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
  mediaRequested: "mediaRequested",
  downloadStarted: "downloadStarted",
  downloadProgress: "downloadProgress",
  downloadCompleted: "downloadCompleted",
  downloadFailed: "downloadFailed",
  cacheHit: "cacheHit",
  cacheMiss: "cacheMiss",
  cacheStored: "cacheStored",
  cacheEvicted: "cacheEvicted",
  cacheCleared: "cacheCleared",
  entryRevalidated: "entryRevalidated",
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
 *
 * Use the async factory `createNativeBackend()` or `NativeBackend.create()`.
 */
export class NativeBackend implements MediaCacheBackend {
  private _cache: MediaCache;

  private constructor(cache: MediaCache) {
    this._cache = cache;
  }

  static async create(config: MediaCacheConfig): Promise<NativeBackend> {
    const cache = await MediaCache.create(config);
    return new NativeBackend(cache);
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
  ): Promise<BackendCachedMedia> & { cancel?: () => void } {
    const promise = this._cache
      .get(url, {
        strategy: options?.strategy,
        priority: options?.priority,
        ttl: options?.ttl,
        tags: options?.tags,
        cacheKey: options?.cacheKey,
        pinned: options?.pinned,
        resolveSignedUrl: options?.resolveSignedUrl,
      })
      .then(
        (r): BackendCachedMedia => ({
          src: r!.src,
          fromCache: r!.fromCache,
          key: r!.key,
          sizeBytes: r!.sizeBytes,
        }),
      ) as Promise<BackendCachedMedia> & { cancel?: () => void };

    return promise;
  }

  put(
    url: string | null,
    data: ArrayBuffer | Uint8Array,
    options?: BackendPutOptions,
  ): Promise<string> {
    // Forward to the native bridge wrapper. `MediaCache.put` handles the
    // URL-less validation + base64 marshalling + request-defaults
    // serialisation, so the backend only needs to widen the option set.
    return this._cache.put(url, data, options);
  }

  async has(key: string): Promise<boolean> {
    return this._cache.has(key);
  }

  async invalidate(key: string): Promise<void> {
    await this._cache.invalidate(key);
  }

  async clear(): Promise<void> {
    await this._cache.clear();
  }

  async stats(): Promise<BackendCacheStats> {
    const s = await this._cache.stats();
    return {
      totalSize: s.totalSize,
      maxSize: s.maxSize,
      entryCount: s.entryCount,
      activeDownloads: s.activeDownloads,
      queuedDownloads: s.queuedDownloads,
    };
  }

  async metrics(): Promise<BackendCacheMetrics> {
    const m = await this._cache.metrics();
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
    const entries = await this._cache.listAll();
    return entries.map((e) => ({ ...e, pinned: e.pinned ?? false }));
  }

  async getEntry(key: string): Promise<BackendCacheEntry | null> {
    const entry = await this._cache.getEntry(key);
    if (!entry) return null;
    return { ...entry, pinned: entry.pinned ?? false };
  }

  on(
    event: BackendEventType,
    cb: (e: BackendCacheEvent) => void,
  ): () => void {
    const nativeEvent = BACKEND_TO_NATIVE_EVENT[event];
    if (!nativeEvent) return () => {};
    return this._cache.on(nativeEvent, (e) => cb(nativeEventToBackend(event, e)));
  }

  async once(
    event: BackendEventType,
    options?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<BackendCacheEvent> {
    const nativeEvent = BACKEND_TO_NATIVE_EVENT[event];
    if (!nativeEvent) {
      throw new Error(`once(): unsupported event "${event}"`);
    }
    const nativeResult = await this._cache.once(nativeEvent as EventType, options);
    return nativeEventToBackend(event, nativeResult);
  }

  async createVideoSource(key: string, url: string): Promise<BackendVideoSource> {
    return this._cache.createVideoSource(key, url);
  }

  async cancelDownload(key: string): Promise<void> {
    await this._cache.cancelDownload(key);
  }

  async cancelAllDownloads(): Promise<void> {
    await this._cache.cancelAllDownloads();
  }

  async getBufferedRanges(key: string): Promise<Array<{ start: number; end: number }>> {
    return this._cache.getBufferedRanges(key);
  }

  async getTotalSize(key: string): Promise<number> {
    return this._cache.getTotalSize(key);
  }

  async destroy(): Promise<void> {
    await this._cache.destroy();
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
 * const cache = await createNativeBackend({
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
export async function createNativeBackend(config: MediaCacheConfig): Promise<NativeBackend> {
  return NativeBackend.create(config);
}
