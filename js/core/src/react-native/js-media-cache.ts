import type {
  MediaCacheConfig,
  CacheEventType,
  CacheEvent,
  CacheEntry,
  FailureRecord,
  PutData,
  CompositeOptions,
  CacheRequestOptions,
  PrefetchItem,
  Handle,
  HandleStatus,
  InvalidationMode,
  StreamOptions,
  VideoShape,
} from "../types.js";
import { logOf, type Log } from "../logging/index.js";
import { createAbortError } from "../errors.js";
import { MediaCache as CoreMediaCache } from "../media-cache.js";
import { RANGE_DATA_SOURCE_NAME, registerRangeDataSource } from "../range-source/byte-source.js";
import { toFacadeEntry } from "../facade-entry.js";
import { toFacadeRevalidateResult, toFacadeStats, toFacadeSyncResult } from "../facade-types.js";
import { VideoMemberStore as CoreVideoMemberStore } from "../video/video-member-store.js";
import type { MediaCache } from "./choose-media-cache.js";
import type {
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
  BackendByteRange,
  BackendMemberKind,
  BackendVideoMemberStore,
  BackendVideoMemberStoreConfig,
  BackendHandle,
  BackendHandleControls,
  BackendHandleStatus,
  BackendRevalidateResult,
  BackendSyncResult,
  BackendStreamOptions,
  BackendSubscribeOptions,
  BackendStreamHandle,
  BackendWarmVideoSectionOptions,
  BackendWarmVideoSectionResult,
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

/**
 * Narrow a core `CacheEvent` to the backend's flatter event shape.
 *
 * Shared by the cache-level `on()` and by a handle's per-key `on()`, so the two
 * cannot drift into reporting the same event differently.
 */
function toBackendEvent(
  type: BackendEventType,
  e: CacheEvent,
): BackendCacheEvent {
  // `bytesReceived` is the canonical field on `downloadProgress` events from
  // the JS engine; older events use `size` / `freedBytes` (e.g. `cacheStored` /
  // `cacheEvicted`). Keep both fallbacks so non-progress events still populate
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

  // Negative-cache payload, present only on the three negative-cache events -
  // no other core event declares these names, so no type gate is needed.
  // Narrowing this event to bytes-and-percent is why they never reached a
  // React Native subscriber while the type declared them, and
  // suppression is invisible by construction: an event without its status and
  // retry time says only that *something* was withheld.
  const num = (k: string) =>
    typeof evAny[k] === "number" ? (evAny[k] as number) : undefined;

  return {
    type,
    cacheKey: e.cacheKey,
    sizeBytes,
    totalBytes,
    percent,
    error: errorMsg,
    httpStatus: num("httpStatus"),
    consecutiveFailures: num("consecutiveFailures"),
    suppressUntil: num("suppressUntil"),
  };
}

/**
 * The JS core's status vocabulary is finer than the backend contract's: it
 * tells a first download apart from a revalidation of something already held.
 * The contract keeps the native `Handle`'s five, so those collapse.
 */
const HANDLE_STATUS_MAP: Record<HandleStatus, BackendHandleStatus> = {
  idle: "idle",
  downloading: "loading",
  revalidating: "loading",
  cached: "cached",
  revalidated: "cached",
  error: "failed",
  cancelled: "cancelled",
};

/**
 * Dress the mapped promise as a {@link BackendHandle}.
 *
 * The controls are defined *on* the promise rather than wrapping it, so the
 * result is still a real `Promise` - `await`, `.catch()` and `.finally()` keep
 * working - and every control reads through to the live core handle rather
 * than to a snapshot taken here.
 */
function attachHandleControls(
  promise: Promise<BackendCachedMedia>,
  url: string,
  handle: Handle,
): BackendHandle {
  const controls: BackendHandleControls = {
    get cacheKey() {
      return handle.cacheKey;
    },
    get url() {
      return url;
    },
    get status() {
      return HANDLE_STATUS_MAP[handle.status];
    },
    on(event, cb, options) {
      const coreEvent = EVENT_MAP[event];
      if (!coreEvent) return () => {};
      return handle.on(coreEvent, (e) => cb(toBackendEvent(event, e)), options);
    },
    once(event, options) {
      const coreEvent = EVENT_MAP[event];
      return new Promise<BackendCacheEvent>((resolve, reject) => {
        if (!coreEvent) {
          reject(new Error(`Unknown event type: ${event}`));
          return;
        }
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
        options?.signal?.addEventListener("abort", onAbort);
        if (options?.timeoutMs !== undefined) {
          timer = setTimeout(() => {
            cleanup();
            reject(new Error(`once("${event}") timed out after ${options.timeoutMs}ms`));
          }, options.timeoutMs);
        }
        unsub = handle.on(coreEvent, (e) => {
          cleanup();
          resolve(toBackendEvent(event, e));
        });
      });
    },
    // The contract fires immediately with the current state, as the native
    // handle does; the core's handle only reports later transitions.
    onChange(cb) {
      const off = handle.onChange((state) =>
        cb({
          status: HANDLE_STATUS_MAP[state.status],
          cacheKey: handle.cacheKey,
          src: state.src,
          error: state.error,
        }),
      );
      cb({
        status: HANDLE_STATUS_MAP[handle.status],
        cacheKey: handle.cacheKey,
        src: handle.src,
        error: handle.error,
      });
      return off;
    },
    cancel() {
      handle.cancel();
    },
    setPriority(priority) {
      handle.setPriority(priority);
    },
    async revalidate(options) {
      return toFacadeRevalidateResult(await handle.revalidate(options));
    },
    release() {
      handle.release();
    },
  };

  return Object.defineProperties(
    promise,
    Object.getOwnPropertyDescriptors(controls),
  ) as BackendHandle;
}

/**
 * One line, because the translation belongs to the core rather than to a
 * binding - see `facade-entry.ts`. This used to be a hand-written copy that
 * filled 9 of the 15 fields the RN facade's `CacheEntry` declares, so
 * `requestDefaults`, `tags`, `filename`, `chunkIndex`, `cachedChunkCount` and
 * `videoEvictionMode` were absent on web while the Capacitor shim's own copy
 * of the same mapping filled most of them.
 */
function metadataToEntry(m: CacheEntry): BackendCacheEntry {
  return toFacadeEntry(m);
}

/**
 * The portable stream options onto the core's: the same eight names, over the
 * request options every get shares.
 */
function toCoreStreamOptions(
  request: CacheRequestOptions | undefined,
  options: BackendStreamOptions | undefined,
): StreamOptions | undefined {
  if (!options) return undefined;
  return {
    ...request,
    downloadMode: options.downloadMode,
    fetchAheadSeconds: options.fetchAheadSeconds,
    prefetchBytes: options.prefetchBytes,
    prefetchSeconds: options.prefetchSeconds,
    videoStorageMode: options.videoStorageMode,
    videoEvictionMode: options.videoEvictionMode,
    chunkSizeBytes: options.chunkSizeBytes,
    bitrate: options.bitrate,
  };
}

/**
 * What {@link JsMediaCache.create} takes: the core engine's config. It has no
 * native twin to unify with - the JS engine takes adapter objects where the
 * native one takes names the bridge can carry.
 */
export type JsMediaCacheConfig = MediaCacheConfig;

/**
 * The {@link MediaCache} React Native apps hold on the JS engine: an adapter
 * over a core `MediaCache`, translating its shapes into the facade vocabulary
 * the native engine speaks too.
 *
 * An adapter rather than a subclass, because three reads return different
 * types on the two sides and an override may not change a return type.
 * Use it on the web, or on a device
 * that should run the JS engine over a storage adapter instead of the C++ one.
 */
export class JsMediaCache implements MediaCache {
  private _cache: CoreMediaCache;
  /** The `blob:` srcs results were handed, by key, for {@link release}. */
  private _blobSrcs = new Map<string, Set<string>>();
  /** Unregister functions, by range-source name. */
  private _rangeSources = new Map<string, () => void>();

  /**
   * Open a stream - only where there is a player for it: the web, whose
   * `<video>` the core feeds through MSE or a service worker. On a device the
   * JS engine has neither, so the member is absent and the app checks for it
   * rather than choosing between two streaming paths (§2f).
   */
  readonly stream?: (url: string, options?: BackendStreamOptions) => Promise<BackendStreamHandle>;

  static async create(config: JsMediaCacheConfig): Promise<JsMediaCache> {
    return new JsMediaCache(config);
  }

  constructor(config: JsMediaCacheConfig) {
    if (typeof document !== "undefined") {
      this.stream = async (url, options) =>
        this._cache.stream(url, toCoreStreamOptions(this._toCoreOptions(options), options));
    }
    this._cache = new CoreMediaCache({
      // RN's native facade re-resolves once on *any* 403 raised while a
      // resolver is active, freshly minted or not (`MediaCache._performGet`),
      // so a signed-URL `get()` recovers on iOS/Android from a resolver whose
      // first answer was already expired. The core is stricter by default, and
      // this backend is the only RN path where the core's rule is the one a
      // caller sees - so match the facade here rather than leave `get()`
      // behaving differently on web. An explicit config value still wins.
      reresolveFreshSignedUrlOn403: true,
      ...config,
    });
  }

  /** @internal */
  get _core(): CoreMediaCache {
    return this._cache;
  }

  /** @internal */
  get _log(): Log {
    return logOf(this._cache);
  }

  get(url: string, options?: BackendGetOptions): BackendHandle {
    const handle = this._cache.get(url, {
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
      maxInMemoryBodyBytes: options?.maxInMemoryBodyBytes,
      // Byte-range slice get. The facade and the core name the same two
      // end-exclusive numbers identically now, so there is nothing to map.
      range: options?.range,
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

    // Every `blob:` src the handle settles on - the first and each SWR
    // revalidation's - so `release(cacheKey)` can revoke them.
    handle.onChange((state) => {
      const src = state.entry?.src;
      if (src?.startsWith("blob:")) this._trackBlobSrc(state.entry!.metadata.cacheKey, src);
    });

    // A withdrawn caller rejects, as on the native engine, even when the shared
    // download it left finishes for someone else - the core's own handle hands
    // those bytes over.
    const promise = handle.then(
      (result): BackendCachedMedia => {
        if (handle.status === "cancelled") throw createAbortError("Download cancelled");
        return {
        src: result.src,
        fromCache: result.fromCache,
        cacheKey: result.metadata.cacheKey,
        sizeBytes: result.metadata.size,
        data: () => result.data(),
        text: () => result.text(),
        json: <T = unknown>() => result.json<T>(),
        };
      },
    );
    promise.catch(() => {});

    return attachHandleControls(promise, url, handle);
  }

  /**
   * Widen a {@link BackendGetOptions} to the JS core's `CacheRequestOptions`,
   * translating the unified end-EXCLUSIVE `range: {start,end}` to the core's
   * `{fromBytes,toBytes}`. Shared by `get()` and `prefetch()`; `undefined` in →
   * `undefined` out so the core's own defaulting applies.
   */
  private _toCoreOptions(
    options?: BackendGetOptions,
  ): CacheRequestOptions | undefined {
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
      maxInMemoryBodyBytes: options.maxInMemoryBodyBytes,
      range: options.range,
    };
  }

  /**
   * Delegate to the JS core's `prefetch`, which owns the three-form
   * normalization + shared/item option merge (item wins, tags union, shared
   * `cacheKey` ignored, `priority` defaults to "low"). We only widen the
   * backend option shapes to the core's `CacheRequestOptions`/`PrefetchItem`.
   */
  async prefetch(
    input: string | string[] | BackendPrefetchItem[],
    sharedOptions?: BackendGetOptions,
  ): Promise<void> {
    const shared = this._toCoreOptions(sharedOptions) ?? {};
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
      options: this._toCoreOptions(it.options),
    }));
    await this._cache.prefetch(items, shared);
  }

  put(
    url: string | null,
    data: PutData,
    options?: BackendPutOptions,
  ): Promise<string> {
    // Pass through to the JS engine - its `put()` already implements the
    // URL-less branch + request-defaults persistence + 3-tier resolver,
    // so this is a thin adapter that just widens `BackendPutOptions`
    // back to the engine's `CacheRequestOptions`. `range` is a get-only
    // fetch window (the engine's `put` ignores it and its `{start,end}`
    // shape differs from the engine's `RangeRequest`), so drop it here.
    const { range: _range, ...putOptions } = options ?? {};
    return this._cache.put(url, data, putOptions);
  }

  has(urlOrCacheKey: string): Promise<boolean> {
    return this._cache.has(urlOrCacheKey);
  }

  invalidate(cacheKey: string, options?: { mode?: InvalidationMode }): Promise<void> {
    return this._cache.invalidate(cacheKey, options);
  }

  async revalidate(
    cacheKey: string,
    options?: { force?: boolean },
  ): Promise<BackendRevalidateResult> {
    return toFacadeRevalidateResult(await this._cache.revalidate(cacheKey, options));
  }

  async release(cacheKey: string): Promise<void> {
    for (const url of this._blobSrcs.get(cacheKey) ?? []) revokeBlobUrl(url);
    this._blobSrcs.delete(cacheKey);
  }

  private _trackBlobSrc(cacheKey: string, url: string): void {
    let urls = this._blobSrcs.get(cacheKey);
    if (!urls) this._blobSrcs.set(cacheKey, (urls = new Set()));
    urls.add(url);
  }

  invalidateMany(cacheKeys: string[], options?: { mode?: InvalidationMode }): Promise<number> {
    return this._cache.invalidateMany(cacheKeys, options);
  }

  invalidateByTag(tag: string, options?: { mode?: InvalidationMode }): Promise<number> {
    return this._cache.invalidateByTag(tag, options);
  }

  pin(cacheKey: string): Promise<void> {
    return this._cache.pin(cacheKey);
  }

  unpin(cacheKey: string): Promise<void> {
    return this._cache.unpin(cacheKey);
  }

  clear(): Promise<void> {
    return this._cache.clear();
  }

  cancelDownload(cacheKey: string): Promise<void> {
    return this._cache.cancelDownload(cacheKey);
  }

  cancelAllDownloads(): Promise<void> {
    return this._cache.cancelAllDownloads();
  }

  flushIndex(): Promise<void> {
    return this._cache.flushIndex();
  }

  async sync(options?: { removeOrphans?: boolean }): Promise<BackendSyncResult> {
    return toFacadeSyncResult(await this._cache.sync(options));
  }

  resetMetrics(): Promise<void> {
    return this._cache.resetMetrics();
  }

  async stats(): Promise<BackendCacheStats> {
    return toFacadeStats(await this._cache.stats(), this._cache.getQueueState());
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
    return entries.map(metadataToEntry);
  }

  async listChunks(cacheKey: string): Promise<BackendCacheEntry[]> {
    return (await this._cache.listChunks(cacheKey)).map(metadataToEntry);
  }

  async getEntry(cacheKey: string): Promise<BackendCacheEntry | null> {
    const m = await this._cache.getEntry(cacheKey);
    return m ? metadataToEntry(m) : null;
  }

  getEntrySync(cacheKey: string): BackendCacheEntry | null {
    const m = this._cache.getEntrySync(cacheKey);
    return m ? metadataToEntry(m) : null;
  }

  getMetadataSync(url: string): BackendCacheEntry | null {
    const m = this._cache.getMetadataSync(url);
    return m ? metadataToEntry(m) : null;
  }

  // Declared optional on the contract, and left unimplemented here for a while
  // because the JS core only answered this through a live `StreamHandle` -
  // which is no use to a caller asking about a video it is not playing. The
  // core reads it off the range manifest now, so web can answer too.
  async getBufferedRanges(cacheKey: string): Promise<BackendByteRange[]> {
    return this._cache.getBufferedRanges(cacheKey);
  }

  getTotalSize(cacheKey: string): Promise<number> {
    return this._cache.getTotalSize(cacheKey);
  }

  setVideoEvictionMode(cacheKey: string, mode: VideoShape): Promise<boolean> {
    return this._cache.setVideoEvictionMode(cacheKey, mode);
  }

  prefetchStream(url: string, options?: BackendStreamOptions): Promise<void> {
    return this._cache.prefetchStream(
      url,
      toCoreStreamOptions(this._toCoreOptions(options), options),
    );
  }

  warmVideoSection(
    url: string,
    options?: BackendWarmVideoSectionOptions,
  ): Promise<BackendWarmVideoSectionResult> {
    return this._cache.warmVideoSection(
      url,
      options && {
        ...this._toCoreOptions(options),
        fromSeconds: options.fromSeconds,
        toSeconds: options.toSeconds,
        bitrate: options.bitrate,
        format: options.format,
      },
    );
  }

  // The core's `getFailure` is synchronous; the contract is async because the
  // native backend has a bridge in the way. Wrapping is free.
  async getFailure(urlOrCacheKey: string): Promise<FailureRecord | null> {
    return this._cache.getFailure(urlOrCacheKey);
  }

  async clearFailure(urlOrCacheKey: string): Promise<boolean> {
    return this._cache.clearFailure(urlOrCacheKey);
  }

  async clearFailures(): Promise<number> {
    return this._cache.clearFailures();
  }

  on(
    event: BackendEventType,
    cb: (e: BackendCacheEvent) => void,
    options?: BackendSubscribeOptions,
  ): () => void {
    const cacheEventType = EVENT_MAP[event];
    if (!cacheEventType) return () => {};

    return this._cache.on(
      cacheEventType,
      (e: CacheEvent) => {
        cb(toBackendEvent(event, e));
      },
      options,
    );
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

  async createVideoSource(cacheKey: string, url: string): Promise<BackendVideoSource> {
    return { uri: url };
  }

  async readRange(
    cacheKey: string,
    start: number,
    end: number,
  ): Promise<ArrayBuffer | null> {
    if (start < 0 || !(end > start)) {
      throw new Error(
        `JsMediaCache.readRange: invalid range [${start}, ${end}) - need 0 <= start < end`,
      );
    }
    // Layer-1 offset read over the composite entry - the JS-core equivalent of
    // the native `readBlocking(cacheKey, start, end)` cross-mode read.
    return this._cache.composite(cacheKey).readChunk(start, end - start);
  }

  composite(parentCacheKey: string): BackendCompositeEntry {
    const members = this._cache.composite(parentCacheKey).members();
    return {
      parentCacheKey,
      async write(
        memberId: string,
        data: ArrayBuffer | Uint8Array,
        ttlSec?: number,
      ): Promise<void> {
        const buf =
          data instanceof ArrayBuffer
            ? data
            : (data.buffer.slice(
                data.byteOffset,
                data.byteOffset + data.byteLength,
              ) as ArrayBuffer);
        // `-1` is the cross-binding "inherit default" sentinel - treat it (and
        // omitted) as "no per-member TTL" so the parent/class TTL applies.
        await members.write(
          memberId,
          buf,
          ttlSec !== undefined && ttlSec >= 0 ? { ttl: ttlSec } : undefined,
        );
      },
      read: (memberId: string) => members.read(memberId),
      has: (memberId: string) => members.has(memberId),
      async list(): Promise<BackendCompositeMemberInfo[]> {
        // JS-core member info is already `{id, size, present}` - pass through.
        return members.list();
      },
      evict: (memberId: string) => members.evict(memberId),
    };
  }

  async createVideoMemberStore(
    config?: BackendVideoMemberStoreConfig,
  ): Promise<BackendVideoMemberStore> {
    const options: CompositeOptions = {
      strategy: config?.strategy,
      headers: config?.headers,
      includeQueryString: config?.includeQueryString,
      manifestTtl: config?.manifestTtl,
      segmentTtl: config?.segmentTtl,
      keyTtl: config?.keyTtl,
      videoEvictionMode: config?.videoEvictionMode,
      chunkSizeBytes: config?.chunkSizeBytes,
      resolveSignedUrl: config?.resolveSignedUrl,
    };
    const store = new CoreVideoMemberStore({
      cache: this._cache,
      format: config?.format,
      options,
    });
    const toBuf = (data: ArrayBuffer | Uint8Array): ArrayBuffer =>
      data instanceof ArrayBuffer
        ? data
        : (data.buffer.slice(
            data.byteOffset,
            data.byteOffset + data.byteLength,
          ) as ArrayBuffer);
    return {
      async note(url: string, isManifest = false): Promise<void> {
        store.note(url, isManifest);
      },
      async getParentCacheKey(): Promise<string> {
        return store.parentCacheKey ?? "";
      },
      async memberId(url: string, range?: BackendByteRange): Promise<string> {
        return store.memberId(url, range);
      },
      read: (url: string, range?: BackendByteRange) =>
        store.read(url, range),
      async write(
        url: string,
        data: ArrayBuffer | Uint8Array,
        kind: BackendMemberKind = "segment",
        range?: BackendByteRange,
      ): Promise<void> {
        await store.write(url, toBuf(data), kind, range);
      },
      fetchThrough: (
        url: string,
        kind: BackendMemberKind = "segment",
        range?: BackendByteRange,
      ) => store.fetchThrough(url, kind, { range: range }),
      signUrl: (url: string, forceRefresh = false) =>
        store.signUrl(url, forceRefresh),
      async invalidateSignedUrl(url: string): Promise<void> {
        store.invalidateSignedUrl(url);
      },
      // No native handle to release on the JS engine - the store is GC'd.
      async close(): Promise<void> {},
    };
  }

  async registerRangeDataSource(name = RANGE_DATA_SOURCE_NAME, options?: BackendStreamOptions): Promise<boolean> {
    // range-source-web's players need a page; a device on this engine has native players
    if (typeof document === "undefined") return false;
    this._rangeSources.get(name)?.();
    this._rangeSources.set(name, registerRangeDataSource(this._cache, name, toCoreStreamOptions(this._toCoreOptions(options), options)));
    return true;
  }

  async unregisterRangeDataSource(name = RANGE_DATA_SOURCE_NAME): Promise<void> {
    this._rangeSources.get(name)?.();
    this._rangeSources.delete(name);
  }

  async destroy(): Promise<void> {
    for (const unregister of this._rangeSources.values()) unregister();
    this._rangeSources.clear();
    for (const urls of this._blobSrcs.values()) urls.forEach(revokeBlobUrl);
    this._blobSrcs.clear();
    // Awaited, so this promise means what a caller assumes: the final index
    // flush has landed, not merely that teardown was started.
    await this._cache.destroy();
  }
}

// React Native's `URL.revokeObjectURL` throws ("not implemented").
function revokeBlobUrl(url: string): void {
  try {
    URL.revokeObjectURL(url);
  } catch {
    /* nothing to free */
  }
}
