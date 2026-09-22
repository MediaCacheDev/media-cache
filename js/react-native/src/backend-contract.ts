// ─────────────────────────────────────────────────────────────────────────────
// GENERATED FILE - do not edit.
//
//   source:     js/core/src/react-native/backend.ts
//   regenerate: make gen-rn-shared
//
// The binding implements this contract and deliberately does not import
// it, so that a native-only app can install media-cache-react-native
// without the JS core. See docs/react-native-core-peer-dependency.md §10.
// ─────────────────────────────────────────────────────────────────────────────

import type { CacheStrategy, FailureRecord, NegativeCacheConfig, DownloadPriority as Priority, PutData, RequestDefaults, RetryConfig, SignedUrlResolver, VideoShape } from "./types";

/** Options for a backend get() call. */
export interface BackendGetOptions {
  strategy?: CacheStrategy;
  priority?: Priority;
  ttl?: number;
  tags?: string[];
  cacheKey?: string;
  pinned?: boolean;
  onProgress?: (event: BackendProgressEvent) => void;
  /** Resolve a fresh signed URL for the given cache key. Resolution runs on the JS side. */
  resolveSignedUrl?: SignedUrlResolver;
  /**
   * Extra request headers for this get only - auth tokens, `Referer`, a CDN
   * signature. Merged over any headers already persisted on the entry from a
   * previous fetch, with these winning.
   *
   * Headers are part of the request, not the key: two gets that differ only by
   * header collapse onto the same entry. Pass a distinct {@link cacheKey} to
   * store per-identity variants side by side.
   */
  headers?: Record<string, string>;
  /**
   * Retry policy for this get only, overriding the cache-level `retry`.
   * Executed natively (C++ `DownloadManager`) on the native backend and by
   * `withRetry()` on the JS backend - the config shape is identical.
   */
  retry?: RetryConfig;
  /**
   * Negative cache override for this get only, sparse-merged over the
   * cache-level `negativeCache`. `{ consult: false }` is the escape hatch
   * behind a user-facing "try again": it bypasses an active suppression window
   * for this one request without erasing the history that justified it.
   */
  negativeCache?: NegativeCacheConfig;
  /**
   * Byte range `{ fromBytes, toBytes }` (`toBytes` EXCLUSIVE) for a slice get - serves the
   * window from cached coverage, gap-fills the rest over a ranged HTTP request,
   * and persists it under the same key (offline / partial playback, section
   * warming). Read it back with {@link MediaCacheBackend.readRange}. Omitted =
   * whole-resource get. Maps to the JS-core `RangeRequest.{fromBytes,toBytes}`
   * (also end-exclusive) and the native `fromBytes/toBytes`.
   */
  range?: BackendByteRange;
  /**
   * Change-detection **re-render stamp** written onto the entry. Not a version
   * store and not part of the cache key: the core persists it on every resolve
   * (hit or download) and the read side surfaces it (ETag → version → size), so
   * `useCachedMedia().version` / the `#v=` URI fragment flip and the image
   * loader re-decodes the *same* on-disk bytes - no delete, no re-download. Use
   * a distinct {@link cacheKey} to store variants side by side.
   */
  version?: string;
}

/**
 * One entry in a per-item {@link MediaCacheBackend.prefetch} batch: a URL plus
 * its own optional {@link BackendGetOptions}. Item options win over the batch's
 * `sharedOptions` (except `tags`, which union), and a per-item `cacheKey` is
 * the ONLY place a prefetch cache key may be set - a shared `cacheKey` would
 * collide across URLs and is ignored.
 */
export interface BackendPrefetchItem {
  url: string;
  options?: BackendGetOptions;
}

/**
 * Options for a backend `put()` call. Mirrors the persistable subset of
 * `CacheRequestOptions` from the JS core - fields here are written onto the
 * resulting entry's request defaults and replayed on later refetches via
 * the 3-tier resolver.
 *
 * Kept deliberately wider than `BackendGetOptions` because `put()` is the
 * single entry point that seeds an entry with credentials / naming /
 * filename metadata that has no place on a per-`get()` call. (`version` lives
 * on {@link BackendGetOptions} - it is valid on both `get()` and `put()`.)
 */
export interface BackendPutOptions extends BackendGetOptions {
  ignoreServerHeaders?: boolean;
  includeQueryString?: boolean;
  credentials?: 'include' | 'omit' | 'same-origin';
  naming?: 'original' | 'uuid' | 'custom';
  filename?: string;
  headers?: Record<string, string>;
}

/** Progress event from the backend. */
export interface BackendProgressEvent {
  bytesReceived: number;
  totalBytes: number | null;
  percent: number | null;
}

/** Result of a successful get() call - common shape across backends. */
export interface BackendCachedMedia {
  /**
   * Local file path for the cached entry. Renamed from `uri` → `src`
   * (April 2026) for cross-platform parity with the public
   * `media-cache-react-native` `CachedMedia` and the canonical field
   * name used everywhere else.
   */
  src: string;
  fromCache: boolean;
  key: string;
  sizeBytes: number;
}

/** Cache statistics - common shape across backends. */
export interface BackendCacheStats {
  totalSizeBytes: number;
  maxSizeBytes: number;
  entryCount: number;
  activeDownloads: number;
  queuedDownloads: number;
}

/** Cache metrics - full shape matching C++ CacheMetrics. */
export interface BackendCacheMetrics {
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
  totalRetries: number;
  failedDownloads: number;
  activeDownloads: number;
  queuedDownloads: number;
  completedDownloads: number;
  /**
   * Requests the negative cache answered from a remembered failure - the origin
   * round-trips it saved. 0 while negative caching is disabled.
   */
  suppressedRequests: number;
  /** Failure records currently held. A gauge, not a running total. */
  activeFailures: number;
}

/**
 * Cache entry metadata.
 *
 * This declared 9 fields for a long time while the RN facade's public
 * `CacheEntry` declared 15 and `getEntry()` returned a backend entry straight
 * through. The native backend passed the richer object up and it worked; the
 * JS backend built the 9 by hand and the other six were quietly missing on
 * web, with no type to notice. Widened so the contract says what the facade
 * promises - a future omission is now a type error rather than an `undefined`.
 */
export interface BackendCacheEntry {
  key: string;
  url: string;
  totalSize: number;
  cachedBytes: number;
  complete: boolean;
  createdAt: number;
  lastAccessedAt: number;
  expiresAt: number;
  pinned: boolean;
  /**
   * Tags on the entry, matched by `invalidateByTag()`. Optional because an
   * older native build may not send it.
   */
  tags?: string[];
  chunkIndex?: number;
  chunkCount?: number;
  cachedChunkCount?: number;
  videoEvictionMode?: VideoShape;
  filename?: string;
  requestDefaults?: RequestDefaults;
}

/** Event types emitted by the backend. */
export type BackendEventType =
  | "mediaRequested"
  | "downloadStarted"
  | "downloadProgress"
  | "downloadCompleted"
  | "downloadFailed"
  | "downloadCancelled"
  | "cacheHit"
  | "cacheMiss"
  | "cacheStored"
  | "cacheEvicted"
  | "cacheExpired"
  | "cacheInvalidated"
  | "cacheCleared"
  | "cacheSyncOrphaned"
  | "cacheSyncCompleted"
  | "entryRevalidated"
  | "error"
  /** A request was answered from a remembered failure; no request was made. */
  | "fetchSuppressed"
  /** A terminal failure was recorded against an asset. */
  | "failureRemembered"
  /** An asset's failure record was dropped. */
  | "failureCleared";

/**
 * Event payload from the backend.
 *
 * `sizeBytes` carries `bytesReceived` on `downloadProgress` events and
 * the final entry size on `downloadCompleted`. `totalBytes` is the
 * advertised content length on `downloadProgress` (may be `null` for
 * unknown-length streams). Native plugins (iOS / Android / Capacitor)
 * are expected to populate `totalBytes` from the response's
 * `Content-Length` header / equivalent - older plugin builds that
 * don't send it will simply leave it `undefined`, in which case the
 * store falls back to the previous value (or `null`).
 */
export interface BackendCacheEvent {
  type: BackendEventType;
  key: string;
  sizeBytes?: number;
  totalBytes?: number | null;
  percent?: number;
  error?: string;
  /**
   * Negative-cache payload, on `fetchSuppressed` / `failureRemembered` /
   * `failureCleared` only; `undefined` on every other type and on every event
   * while negative caching is off. `httpStatus` is `undefined` for a transport
   * failure - nothing answered, so there is no status - and `suppressUntil` is
   * `undefined` while a failure is still only counting towards its status's
   * `after` threshold, so nothing is being suppressed yet.
   *
   * Both cores carry these, which is the bar for being on this contract.
   * `suppressedHits` is deliberately absent: the JS core puts it on
   * `failureCleared` and the native event struct has no slot for it, so a
   * subscriber could not rely on it. Read it off the record before clearing.
   */
  httpStatus?: number;
  consecutiveFailures?: number;
  suppressUntil?: number;
}

/**
 * One member of a composite entry, normalized across backends. Uses the
 * JS-core `{id, size, present}` shape - the native facades additionally expose
 * an internal `offset`, but it's never consumed by callers, so the unified
 * surface omits it.
 */
export interface BackendCompositeMemberInfo {
  id: string;
  size: number;
  present: boolean;
}

/**
 * Backend-agnostic handle for the members of one composite entry ("one cache
 * entry per video"). Mirrors the web `cache.composite(parent).members()` and
 * the native `composite(parentKey)` facades. Binary read/write move bytes as
 * `ArrayBuffer`s (zero-copy JSI fast path on native new arch; direct on web).
 */
export interface BackendCompositeEntry {
  readonly parentKey: string;
  /** Persist a member's bytes. `ttlSec` `-1`/omitted = inherit cache default. */
  write(memberId: string, data: ArrayBuffer | Uint8Array, ttlSec?: number): Promise<void>;
  /** Member bytes, or `null` if unknown / not fully present. */
  read(memberId: string): Promise<ArrayBuffer | null>;
  has(memberId: string): Promise<boolean>;
  list(): Promise<BackendCompositeMemberInfo[]>;
  /** Drop a member's bytes (becomes `present:false`); retains its slot record. */
  evict(memberId: string): Promise<void>;
}

/** Member class - drives per-class TTL on a {@link BackendVideoMemberStore}. */
export type BackendMemberKind = "manifest" | "segment" | "key";

/**
 * Config for a per-video member store ({@link MediaCacheBackend.createVideoMemberStore}).
 * Cross-backend mirror of the native `VideoMemberStoreConfig`. Any TTL left
 * `undefined` inherits the cache default; an omitted `resolveSignedUrl`
 * inherits the cache-level resolver.
 */
export interface BackendVideoMemberStoreConfig {
  strategy?: CacheStrategy;
  manifestTtl?: number;
  segmentTtl?: number;
  keyTtl?: number;
  headers?: Record<string, string>;
  includeQueryString?: boolean;
  videoEvictionMode?: VideoShape;
  chunkSizeBytes?: number;
  format?: "hls" | "dash";
  resolveSignedUrl?: SignedUrlResolver;
}

/** A half-open byte range `[fromBytes, toBytes)` (`toBytes` exclusive). */
export interface BackendByteRange {
  fromBytes: number;
  toBytes: number;
}

/**
 * Backend-agnostic handle for a per-video member store ("one cache entry per
 * video"). Mirrors the web `VideoMemberStore` and the native facades. Binary
 * read/write/fetch move bytes as `ArrayBuffer`s.
 */
export interface BackendVideoMemberStore {
  note(url: string, isManifest?: boolean): Promise<void>;
  getParentKey(): Promise<string>;
  memberId(url: string, range?: BackendByteRange): Promise<string>;
  read(url: string, range?: BackendByteRange): Promise<ArrayBuffer | null>;
  write(url: string, data: ArrayBuffer | Uint8Array, kind?: BackendMemberKind, range?: BackendByteRange): Promise<void>;
  fetchThrough(url: string, kind?: BackendMemberKind, range?: BackendByteRange): Promise<ArrayBuffer>;
  signUrl(url: string, forceRefresh?: boolean): Promise<string>;
  invalidateSignedUrl(url: string): Promise<void>;
  /** Release the store (native handle + listeners). Idempotent. */
  close(): Promise<void>;
}

/**
 * Where a {@link BackendHandle}'s request has got to.
 *
 * This is the native `Handle`'s vocabulary, so the native backend passes it
 * straight through. The JS core draws finer distinctions - it separates a first
 * download from a revalidation - and the JS backend folds those in: both
 * `downloading` and `revalidating` read as `loading`, both `cached` and
 * `revalidated` as `cached`, and `error` as `failed`.
 */
export type BackendHandleStatus =
  | "idle"
  | "loading"
  | "cached"
  | "failed"
  | "cancelled";

/**
 * The controls a {@link BackendHandle} carries on top of being a promise.
 *
 * Split out from the handle itself so the two backends can assert they
 * implement the same surface, and so a caller can accept "the controls" without
 * taking on the promise.
 */
export interface BackendHandleControls {
  /** The resolved cache key. Available synchronously, before the fetch settles. */
  readonly key: string;
  /** The URL this request was issued for. */
  readonly url: string;
  /** Live status. Reads through to the underlying handle rather than a snapshot. */
  readonly status: BackendHandleStatus;

  /**
   * Subscribe to this request's events - scoped to this key, not the whole
   * cache. `everyMs` throttles a high-frequency stream (`downloadProgress`)
   * to at most one delivery per interval.
   */
  on(
    event: BackendEventType,
    cb: (e: BackendCacheEvent) => void,
    options?: { everyMs?: number },
  ): () => void;

  /** Resolves with this request's next event of the given type. */
  once(
    event: BackendEventType,
    options?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<BackendCacheEvent>;

  /**
   * Subscribe to coarse state transitions (status, bytes, error) rather than
   * to individual events. Fires immediately with the current state.
   */
  onChange(cb: (state: BackendHandleState) => void): () => void;

  /** Withdraw the request. A no-op once it has settled. */
  cancel(): void;

  /** Re-prioritise a request that is still queued. */
  setPriority(priority: Priority): void;
}

/**
 * The state a {@link BackendHandleControls.onChange} listener receives.
 *
 * Deliberately coarse. Byte counts are not here: `downloadProgress` is a
 * subscriber-gated, throttled event on both cores, and folding it into state
 * would mean every handle subscribed to it whether or not anyone was watching
 * - which is the one thing the event design forbids. Ask for progress
 * explicitly with `handle.on("downloadProgress", cb, { everyMs })`.
 */
export interface BackendHandleState {
  status: BackendHandleStatus;
  key: string;
  src: string | null;
  error: Error | null;
}

/**
 * What `backend.get()` hands back.
 *
 * A real `Promise`, not merely a `PromiseLike`, so `await`, `.catch()` and
 * `.finally()` all behave as callers expect - the controls are added to the
 * promise rather than replacing it.
 */
export type BackendHandle = Promise<BackendCachedMedia> & BackendHandleControls;

/** Video source descriptor for native player integration. */
export interface BackendVideoSource {
  uri: string;
  type?: string;
  headers?: Record<string, string>;
}

/**
 * The unified backend interface for React Native.
 *
 * Both the JS engine (`JsBackend`) and the native C++ module (`NativeBackend`)
 * implement this contract. Hooks and components code against this interface,
 * making them backend-agnostic.
 */
export interface MediaCacheBackend {
  /**
   * Fetch a resource - from cache or network based on strategy.
   *
   * Returns a {@link BackendHandle}: awaitable like a plain promise, and also
   * observable and controllable while the request is still in flight. Both
   * backends return the same surface, so a `handle.on("downloadProgress", …)`
   * written once runs unchanged on iOS, Android and the web.
   */
  get(url: string, options?: BackendGetOptions): BackendHandle;

  /**
   * Warm one or more entries into the cache ahead of first use. Fire-and-forget:
   * resolves once every request has been *enqueued* (not downloaded), never
   * rejects on a per-URL failure, and is a no-op over an already-fresh entry.
   * Requests default to `priority: "low"` unless an item/shared option overrides.
   *
   * Three call forms:
   *  - `prefetch(url, options?)` - a single URL (`options` are that URL's own, so
   *    a `cacheKey` is allowed here).
   *  - `prefetch(urls[], sharedOptions?)` - many URLs sharing one option set.
   *  - `prefetch(items[], sharedOptions?)` - per-URL {@link BackendPrefetchItem}
   *    options; item wins over shared (tags union), shared `cacheKey` ignored.
   */
  prefetch?(
    input: string | string[] | BackendPrefetchItem[],
    sharedOptions?: BackendGetOptions,
  ): Promise<void>;

  /**
   * Insert or replace a cache entry from caller-provided bytes. Mirrors
   * the cross-platform `MediaCache.put` contract - `url` may be `null`
   * for key-only entries (which are evicted on TTL expiry rather than
   * refetched), in which case `options.cacheKey` is required.
   *
   * Resolves with the stored entry's key.
   */
  put(
    url: string | null,
    data: PutData,
    options?: BackendPutOptions,
  ): Promise<string>;

  /** Existence check - accepts a URL or an already-resolved cache key. */
  has(urlOrKey: string): Promise<boolean>;

  /** Invalidate a cached entry. */
  invalidate(key: string): Promise<void>;

  /** Clear the entire cache. */
  clear(): Promise<void>;

  /** Get cache statistics. */
  stats(): Promise<BackendCacheStats>;

  /** Get cache metrics (hits, misses, bandwidth, latency, etc.). */
  metrics(): Promise<BackendCacheMetrics>;

  /** List all cache entries. */
  listAll(): Promise<BackendCacheEntry[]>;

  /** Get a single cache entry by key. Returns null if not found. */
  getEntry(key: string): Promise<BackendCacheEntry | null>;

  /**
   * What is known about this asset's failures, or `null` if nothing is.
   *
   * Async on both backends, unlike the JS core's synchronous `getFailure` -
   * the native backend has to cross the bridge for it.
   */
  getFailure(urlOrKey: string): Promise<FailureRecord | null>;

  /** Forget this asset's failures. Resolves `false` when there was no record. */
  clearFailure(urlOrKey: string): Promise<boolean>;

  /** Forget every failure record. Resolves the number dropped. */
  clearFailures(): Promise<number>;

  /** Subscribe to cache events. Returns an unsubscribe function. */
  on(event: BackendEventType, cb: (e: BackendCacheEvent) => void): () => void;

  /**
   * Promise-based companion to `on()`. Resolves with the next event of the
   * given type; supports optional `timeoutMs` and `AbortSignal` for cancellation.
   */
  once(
    event: BackendEventType,
    options?: { timeoutMs?: number; signal?: AbortSignal }
  ): Promise<BackendCacheEvent>;

  /**
   * Create a video source for native player integration.
   * Only meaningful on the native backend - JS backend returns a simple file URI.
   */
  createVideoSource?(key: string, url: string): BackendVideoSource | Promise<BackendVideoSource>;

  /** Cancel a download by key. */
  cancelDownload?(key: string): Promise<void>;

  /** Cancel all active downloads. */
  cancelAllDownloads?(): Promise<void>;

  /** Get the cached byte ranges for a given cache key (video streaming). */
  getBufferedRanges?(key: string): Promise<BackendByteRange[]>;

  /** Total bytes for a cache key: `-1` with no such entry, `0` when its size is not known yet. */
  getTotalSize?(key: string): Promise<number>;

  /**
   * Read a byte range `[fromBytes, toBytes)` (`toBytes` EXCLUSIVE) from a cached entry,
   * spanning segment boundaries in `segmented` storage. The read-back companion
   * to `get({ range })`. Returns `null` when the range isn't fully present (no
   * implicit network fetch). Optional - present on backends that support the
   * HLS/DASH + byte-range composite surface.
   */
  readRange?(key: string, start: number, end: number): Promise<ArrayBuffer | null>;

  /**
   * Open a composite entry handle (members under one parent key). Optional -
   * present on backends that support the "one cache entry per video" surface.
   */
  composite?(parentKey: string): BackendCompositeEntry;

  /**
   * Build a stateful per-video member store ("one cache entry per video"):
   * captures the parent key from the first request and serves/writes every
   * other request as a member under a single composite entry. Optional -
   * present on backends that support the HLS/DASH member surface. The native
   * backend owns the signed-URL lifecycle and calls back into JS for fresh
   * signatures; the JS backend resolves inline.
   */
  createVideoMemberStore?(config?: BackendVideoMemberStoreConfig): Promise<BackendVideoMemberStore>;

  /** Native cache instance ID (used to share a cache between backend and native views). */
  readonly cacheInstanceId?: number;

  /**
   * The backend's log, so the store and the JSI index reads it drives report
   * through the same sink and level as the cache behind them. Absent on
   * hand-written or mocked backends, which are then silent.
   * @internal
   */
  readonly _log?: import("./logging").Log;

  /** Tear down the backend and release resources. */
  destroy(): Promise<void>;
}
