import type {
  MediaCacheBackend,
  BackendGetOptions,
  BackendPrefetchItem,
  BackendPutOptions,
  BackendCachedMedia,
  BackendCacheStats,
  BackendCacheMetrics,
  BackendCacheEntry,
  BackendCacheEvent,
  BackendEventType,
  BackendVideoSource,
  BackendCompositeEntry,
  BackendCompositeMemberInfo,
  BackendVideoMemberStore,
  BackendVideoMemberStoreConfig,
  BackendHandle,
  BackendHandleControls,
} from "./backend-contract";
import { MediaCache } from "./MediaCache";
import type { Handle } from "./Handle";
import type {
  MediaCacheConfig,
  EventType,
  CacheEvent,
  GetOptions,
  PrefetchItem,
  FailureRecord,
  ByteRange,
} from "./types";

const BACKEND_TO_NATIVE_EVENT: Record<BackendEventType, EventType> = {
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
  cacheExpired: "cacheExpired",
  cacheInvalidated: "cacheInvalidated",
  cacheCleared: "cacheCleared",
  cacheSyncOrphaned: "cacheSyncOrphaned",
  cacheSyncCompleted: "cacheSyncCompleted",
  entryRevalidated: "entryRevalidated",
  error: "error",
  fetchSuppressed: "fetchSuppressed",
  failureRemembered: "failureRemembered",
  failureCleared: "failureCleared",
};

function nativeEventToBackend(
  type: BackendEventType,
  e: CacheEvent,
): BackendCacheEvent {
  // Normalize identically to the JS-core seam (`js-backend.ts`): `sizeBytes`
  // carries `bytesReceived` on progress events, falling back to the native
  // `sizeBytes`; `totalBytes` is forwarded so a dual-core subscriber sees the
  // same payload whether the event came from the C++ core or the JS core.
  //
  // "Identically" was aspirational until the negative-cache payload went
  // through: this seam dropped `reason` and the three failure fields the
  // plugins had been sending all along, so a `createReactNativeCache`
  // subscriber saw less on native than the same code saw on web - and less
  // than `MediaCache.on()` right beside it.
  return {
    type,
    key: e.key,
    sizeBytes: e.bytesReceived != null && e.bytesReceived > 0
      ? e.bytesReceived
      : e.sizeBytes,
    totalBytes: e.totalBytes != null && e.totalBytes > 0 ? e.totalBytes : undefined,
    percent: e.percent,
    error: e.reason,
    httpStatus: e.httpStatus,
    consecutiveFailures: e.consecutiveFailures,
    suppressUntil: e.suppressUntil,
  };
}

/**
 * Dress the mapped promise as a {@link BackendHandle}.
 *
 * Mirrors the JS backend's helper of the same name. The controls are defined
 * *on* the promise rather than wrapping it, so the result stays a real
 * `Promise` - `await`, `.catch()` and `.finally()` behave - while every control
 * reads through to the live native handle rather than to a snapshot.
 *
 * The native `HandleStatus` and {@link BackendHandleStatus} are the same five
 * words, so status passes straight through; it is the JS core that has to fold
 * its finer set down.
 */
function attachHandleControls(
  promise: Promise<BackendCachedMedia>,
  url: string,
  handle: Handle,
): BackendHandle {
  const controls: BackendHandleControls = {
    get key() {
      return handle.key;
    },
    get url() {
      return url;
    },
    get status() {
      return handle.status;
    },
    on(event, cb, options) {
      const nativeEvent = BACKEND_TO_NATIVE_EVENT[event];
      if (!nativeEvent) return () => {};
      return handle.on(nativeEvent, (e) => cb(nativeEventToBackend(event, e)), options);
    },
    async once(event, options) {
      const nativeEvent = BACKEND_TO_NATIVE_EVENT[event];
      if (!nativeEvent) throw new Error(`once(): unsupported event "${event}"`);
      return nativeEventToBackend(event, await handle.once(nativeEvent, options));
    },
    onChange(cb) {
      return handle.onChange((state) =>
        cb({
          status: state.status,
          key: handle.key,
          src: state.src,
          error: state.error,
        }),
      );
    },
    cancel() {
      handle.cancel();
    },
    setPriority(priority) {
      handle.setPriority(priority);
    },
  };

  return Object.defineProperties(
    promise,
    Object.getOwnPropertyDescriptors(controls),
  ) as BackendHandle;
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

  get(url: string, options?: BackendGetOptions): BackendHandle {
    const handle = this._cache
      .get(url, {
        strategy: options?.strategy,
        priority: options?.priority,
        ttl: options?.ttl,
        tags: options?.tags,
        cacheKey: options?.cacheKey,
        pinned: options?.pinned,
        resolveSignedUrl: options?.resolveSignedUrl,
        version: options?.version,
        headers: options?.headers,
        retry: options?.retry,
        negativeCache: options?.negativeCache,
        // Byte-range slice get (end EXCLUSIVE on both surfaces → 1:1 map).
        range: options?.range,
      });

    // The handle is only `PromiseLike`, and `.then()` on it yields something
    // plainer still - which is how the whole Handle surface used to be lost at
    // this seam: awaiting worked and nothing else did. `Promise.resolve` adopts
    // it into a real promise (so `.catch` / `.finally` work, as they do on the
    // JS backend), then the controls go back on.
    const promise = Promise.resolve(handle).then((r): BackendCachedMedia => {
      // The native handle resolves `null` on a cancel or a soft miss, where
      // the JS core's is non-nullable and rejects - a real divergence between
      // the two cores. The unified contract is non-nullable, so the seam
      // settles it by rejecting, which is what a `await backend.get(...)`
      // caller can actually branch on. `cache.get()` used directly keeps its
      // native shape: resolves `null`, with the reason in `handle.status`.
      if (!r) {
        throw new Error(
          handle.status === 'cancelled'
            ? `get("${url}") was cancelled`
            : `get("${url}") did not resolve to an entry`,
        );
      }
      return {
        src: r.src,
        fromCache: r.fromCache,
        key: r.key,
        sizeBytes: r.sizeBytes,
      };
    });

    if (options?.onProgress) {
      const cb = options.onProgress;
      handle.on('downloadProgress', (e) =>
        cb({
          bytesReceived: e.bytesReceived ?? 0,
          totalBytes: e.totalBytes ?? null,
          percent: e.percent ?? 0,
        }),
      );
    }

    return attachHandleControls(promise, url, handle);
  }

  /**
   * Widen a {@link BackendGetOptions} to the native `GetOptions`. The two share
   * the same field shapes (including the toBytes-EXCLUSIVE `range: {fromBytes,toBytes}`), so
   * this is a straight pick of the prefetch-relevant fields.
   */
  private _toNativeOptions(options?: BackendGetOptions): GetOptions | undefined {
    if (!options) return undefined;
    return {
      strategy: options.strategy,
      priority: options.priority,
      ttl: options.ttl,
      tags: options.tags,
      cacheKey: options.cacheKey,
      pinned: options.pinned,
      resolveSignedUrl: options.resolveSignedUrl,
      version: options.version,
      headers: options.headers,
      retry: options.retry,
      negativeCache: options.negativeCache,
      range: options.range,
    };
  }

  /**
   * Delegate to the native `MediaCache.prefetch`, which owns the three-form
   * normalization + shared/item merge (item wins, tags union, shared `cacheKey`
   * ignored, `priority` defaults to "low"). We only widen the backend option
   * shapes to the native `GetOptions`/`PrefetchItem`.
   */
  async prefetch(
    input: string | string[] | BackendPrefetchItem[],
    sharedOptions?: BackendGetOptions,
  ): Promise<void> {
    const shared = this._toNativeOptions(sharedOptions) ?? {};
    if (typeof input === "string") {
      await this._cache.prefetch(input, shared);
      return;
    }
    if (input.length === 0) return;
    if (typeof input[0] === "string") {
      await this._cache.prefetch(input as string[], shared);
      return;
    }
    const items: PrefetchItem[] = (input as BackendPrefetchItem[]).map((it) => ({
      url: it.url,
      options: this._toNativeOptions(it.options),
    }));
    await this._cache.prefetch(items, shared);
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

  async has(urlOrKey: string): Promise<boolean> {
    return this._cache.has(urlOrKey);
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
      totalSizeBytes: s.totalSizeBytes,
      maxSizeBytes: s.maxSizeBytes,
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
      suppressedRequests: m.suppressedRequests ?? 0,
      activeFailures: m.activeFailures ?? 0,
    };
  }

  async listAll(): Promise<BackendCacheEntry[]> {
    const entries = await this._cache.listAll();
    return entries.map((e) => ({ ...e, pinned: e.pinned ?? false }));
  }

  async getEntry(key: string): Promise<BackendCacheEntry | null> {
    const entry = await this._cache.getEntry(key);
    if (!entry) return null;
    return { ...entry, pinned: entry.pinned ?? false };
  }

  async getFailure(urlOrKey: string): Promise<FailureRecord | null> {
    return this._cache.getFailure(urlOrKey);
  }

  async clearFailure(urlOrKey: string): Promise<boolean> {
    return this._cache.clearFailure(urlOrKey);
  }

  async clearFailures(): Promise<number> {
    return this._cache.clearFailures();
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

  async getBufferedRanges(key: string): Promise<ByteRange[]> {
    return this._cache.getBufferedRanges(key);
  }

  async getTotalSize(key: string): Promise<number> {
    return this._cache.getTotalSize(key);
  }

  async readRange(
    key: string,
    fromBytes: number,
    toBytes: number,
  ): Promise<ArrayBuffer | null> {
    return this._cache.readRange(key, fromBytes, toBytes);
  }

  composite(parentKey: string): BackendCompositeEntry {
    const entry = this._cache.composite(parentKey);
    return {
      parentKey: entry.parentKey,
      write: (memberId, data, ttlSec) => entry.write(memberId, data, ttlSec),
      read: (memberId) => entry.read(memberId),
      has: (memberId) => entry.has(memberId),
      // Normalize the richer native `{id, offset, length, present}` down to the
      // unified `{id, size, present}` (offset is internal, never consumed).
      list: async (): Promise<BackendCompositeMemberInfo[]> =>
        (await entry.list()).map((m) => ({
          id: m.id,
          size: m.length,
          present: m.present,
        })),
      evict: (memberId) => entry.evict(memberId),
    };
  }

  async createVideoMemberStore(
    config?: BackendVideoMemberStoreConfig,
  ): Promise<BackendVideoMemberStore> {
    // The native facade's `VideoMemberStore` is structurally the backend shape
    // already (note/getParentKey/memberId/read/write/fetchThrough/signUrl/
    // invalidateSignedUrl/close); it owns the native handle + the native→JS
    // signed-URL resolver round-trip.
    const store = await this._cache.createVideoMemberStore(config);
    return {
      note: (url, isManifest) => store.note(url, isManifest),
      getParentKey: () => store.getParentKey(),
      memberId: (url, range) => store.memberId(url, range),
      read: (url, range) => store.read(url, range),
      write: (url, data, kind, range) => store.write(url, data, kind, range),
      fetchThrough: (url, kind, range) => store.fetchThrough(url, kind, range),
      signUrl: (url, forceRefresh) => store.signUrl(url, forceRefresh),
      invalidateSignedUrl: (url) => store.invalidateSignedUrl(url),
      close: () => store.close(),
    };
  }

  async destroy(): Promise<void> {
    await this._cache.destroy();
  }
}

/**
 * Create a `NativeBackend` - a `MediaCacheBackend` backed by the C++ native module.
 *
 * @example
 * ```ts
 * import { createNativeBackend, CacheProvider } from "media-cache-react-native";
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
