import type {
  MediaCache,
  MediaCacheConfig,
  CacheEventType,
  CacheEvent,
  CacheEntry,
  PutData,
} from "../types.js";
import { createMediaCache } from "../media-cache.js";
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
} from "./backend.js";

const EVENT_MAP: Record<BackendEventType, CacheEventType> = {
  mediaRequested: "mediaRequested",
  downloadStarted: "downloadStarted",
  downloadProgress: "downloadProgress",
  downloadCompleted: "downloadCompleted",
  downloadFailed: "downloadFailed",
  downloadCancelled: "downloadCancelled",
  cacheHit: "cacheHit",
  cacheMiss: "cacheMiss",
  cacheStored: "cacheStored",
  cacheEvicted: "cacheEvicted",
  cacheCleared: "cacheCleared",
  entryRevalidated: "entryRevalidated",
  error: "error",
};

function metadataToEntry(m: CacheEntry): BackendCacheEntry {
  return {
    key: m.key,
    url: m.url,
    totalSize: m.totalBytes ?? m.size,
    cachedBytes: m.bytesReceived ?? m.size,
    complete: m.complete,
    createdAt: m.createdAt,
    lastAccessedAt: m.lastAccessedAt,
    expiresAt: m.expiresAt ?? 0,
    pinned: m.pinned,
  };
}

/**
 * JsBackend wraps the JavaScript-based `createMediaCache()` engine to satisfy
 * the unified `MediaCacheBackend` contract.
 *
 * Use this backend on Web or when a native C++ backend is unavailable / unwanted.
 */
export class JsBackend implements MediaCacheBackend {
  private _cache: MediaCache;

  constructor(config: MediaCacheConfig) {
    this._cache = createMediaCache(config);
  }

  /** Access the underlying MediaCache for advanced use. */
  get inner(): MediaCache {
    return this._cache;
  }

  get(
    url: string,
    options?: BackendGetOptions,
  ): Promise<BackendCachedMedia> & { cancel?: () => void } {
    const handle = this._cache.get(url, {
      strategy: options?.strategy,
      priority: options?.priority,
      ttl: options?.ttl,
      tags: options?.tags,
      cacheKey: options?.cacheKey,
      pinned: options?.pinned,
      resolveSignedUrl: options?.resolveSignedUrl,
    });

    // Translate the per-handle progress stream onto the RN-style callback,
    // scoped to this handle's key (no listener iteration on the emitter
    // hot path). Auto-disposed when the handle settles.
    if (options?.onProgress) {
      const cb = options.onProgress;
      handle.on<import("../types.js").CacheDownloadProgressEvent>(
        "downloadProgress",
        (e) => cb({ bytesReceived: e.bytesReceived, totalBytes: e.totalBytes, percent: e.percent }),
      );
    }

    const promise = handle.then(
      (result): BackendCachedMedia => ({
        src: result.src,
        fromCache: result.fromCache,
        key: result.metadata.key,
        sizeBytes: result.metadata.size,
      }),
    ) as Promise<BackendCachedMedia> & { cancel?: () => void };

    promise.cancel = () => handle.cancel();
    return promise;
  }

  put(
    url: string | null,
    data: PutData,
    options?: BackendPutOptions,
  ): Promise<string> {
    // Pass through to the JS engine — its `put()` already implements the
    // URL-less branch + request-defaults persistence + 3-tier resolver,
    // so this is a thin adapter that just widens `BackendPutOptions`
    // back to the engine's `CacheRequestOptions`. Any backend-only field
    // additions land here without touching the engine.
    return this._cache.put(url, data, options);
  }

  has(key: string): Promise<boolean> {
    return this._cache.has(key);
  }

  invalidate(key: string): Promise<void> {
    return this._cache.invalidate(key);
  }

  clear(): Promise<void> {
    return this._cache.clear();
  }

  async stats(): Promise<BackendCacheStats> {
    const s = await this._cache.stats();
    const q = this._cache.getQueueState();
    return {
      totalSize: s.totalSize,
      maxSize: s.maxSize ?? 0,
      entryCount: s.totalFiles,
      activeDownloads: q.active,
      queuedDownloads: q.queued,
    };
  }

  async metrics(): Promise<BackendCacheMetrics> {
    const m = this._cache.getMetrics();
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
    const entries = await this._cache.list();
    return entries.map(metadataToEntry);
  }

  async getEntry(key: string): Promise<BackendCacheEntry | null> {
    const m = this._cache.getEntrySync(key);
    return m ? metadataToEntry(m) : null;
  }

  on(event: BackendEventType, cb: (e: BackendCacheEvent) => void): () => void {
    const cacheEventType = EVENT_MAP[event];
    if (!cacheEventType) return () => {};

    return this._cache.on(cacheEventType, (e: CacheEvent) => {
      // `bytesReceived` is the canonical field on `downloadProgress`
      // events from the JS engine; older events use `size` /
      // `freedBytes` (e.g. `cacheStored` / `cacheEvicted`). Keep
      // both fallbacks so non-progress events still populate
      // `sizeBytes` for backend consumers.
      const evAny = e as unknown as Record<string, unknown>;
      const sizeBytes =
        (typeof evAny.bytesReceived === "number" ? evAny.bytesReceived : undefined) ??
        (typeof evAny.size === "number" ? evAny.size : undefined) ??
        (typeof evAny.freedBytes === "number" ? evAny.freedBytes : undefined);
      const totalBytes =
        typeof evAny.totalBytes === "number" || evAny.totalBytes === null
          ? (evAny.totalBytes as number | null)
          : undefined;
      const percent = typeof evAny.percent === "number" ? evAny.percent : undefined;
      const errorMsg =
        ((evAny.error as { message?: unknown })?.message as string | undefined) ??
        (typeof evAny.reason === "string" ? evAny.reason : undefined);

      cb({
        type: event,
        key: e.key,
        sizeBytes,
        totalBytes,
        percent,
        error: errorMsg,
      });
    });
  }

  once(
    event: BackendEventType,
    options?: { timeoutMs?: number; signal?: AbortSignal }
  ): Promise<BackendCacheEvent> {
    return new Promise<BackendCacheEvent>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let unsub: (() => void) | null = null;

      const cleanup = () => {
        if (timer !== undefined) clearTimeout(timer);
        options?.signal?.removeEventListener("abort", onAbort);
        unsub?.();
      };
      const onAbort = () => {
        cleanup();
        reject(new Error("once() aborted"));
      };

      if (options?.signal?.aborted) {
        reject(new Error("once() aborted"));
        return;
      }

      unsub = this.on(event, (e) => {
        cleanup();
        resolve(e);
      });

      if (options?.timeoutMs && options.timeoutMs > 0) {
        timer = setTimeout(() => {
          cleanup();
          reject(new Error(`once("${event}") timed out after ${options.timeoutMs}ms`));
        }, options.timeoutMs);
      }

      options?.signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  createVideoSource(key: string, url: string): BackendVideoSource {
    return { uri: url };
  }

  async destroy(): Promise<void> {
    this._cache.destroy();
  }
}

/**
 * Create a `JsBackend` — a `MediaCacheBackend` backed by the JavaScript cache engine.
 *
 * Use this on Web or when a native C++ backend is unavailable / unwanted.
 * Mirrors the `createNativeBackend()` API from `media-cache-react-native`.
 *
 * @example
 * ```ts
 * import { createReactNativeCache } from "media-cache/react-native";
 * import { createNativeBackend, createJSBackend } from "media-cache-react-native";
 *
 * // Pass factory functions so each backend is only resolved on the
 * // platform that needs it — the `ios` / `android` factories never
 * // run on web (where `createNativeBackend` is a throwing stub), and
 * // the `web` factory never runs on native.
 * const cache = await createReactNativeCache({
 *   backends: {
 *     web:     () => createJSBackend({ storage, maxSizeBytes: 500 * 1024 * 1024 }),
 *     ios:     () => createNativeBackend({ name: "media", maxSizeBytes: 500 * 1024 * 1024 }),
 *     android: () => createNativeBackend({ name: "media", maxSizeBytes: 500 * 1024 * 1024 }),
 *   },
 * });
 * ```
 */
export function createJSBackend(config: MediaCacheConfig): JsBackend {
  return new JsBackend(config);
}
