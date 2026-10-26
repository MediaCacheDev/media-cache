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

import type { ByteRange as BackendByteRange, CacheMetrics as BackendCacheMetrics, DownloadMode, FailureRecord, InvalidationMode, NegativeCacheConfig, DownloadPriority as Priority, PutData, RequestDefaults, RetryConfig, SignedUrlResolver, StrategyOption, VideoShape, WarmVideoSectionResult as BackendWarmVideoSectionResult } from "./types";
import type { CacheEntry as BackendCacheEntry } from "./types";
import type { CacheStats as BackendCacheStats, RevalidateResult as BackendRevalidateResult, SyncResult as BackendSyncResult, VideoSource as BackendVideoSource } from "./types";

/**
 * Shapes this file used to declare itself, or would have, kept under their
 * contract names.
 *
 * Both engines produce them and both bindings declare them, so re-declaring
 * here bought a fourth copy that had to be checked for drift instead of a type
 * the compiler could check. The binding's generated copy resolves the same
 * shapes from its own `types.ts`. See `js/core/src/facade-types.ts`.
 */
export type {
  BackendByteRange,
  BackendCacheEntry,
  BackendCacheMetrics,
  BackendCacheStats,
  BackendRevalidateResult,
  BackendSyncResult,
  BackendVideoSource,
  BackendWarmVideoSectionResult,
};

/** Options for a backend get() call. */
export interface BackendGetOptions {
  strategy?: StrategyOption;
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
   * Cap on a body held in memory for this get only, in bytes, overriding the
   * cache-level `maxInMemoryBodyBytes`.
   */
  maxInMemoryBodyBytes?: number;
  /**
   * Byte range `{ fromBytes, toBytes }` (`toBytes` EXCLUSIVE) for a slice get - serves the
   * window from cached coverage, gap-fills the rest over a ranged HTTP request,
   * and persists it under the same key (offline / partial playback, section
   * warming). Read it back with {@link MediaCache.readRange}. Omitted =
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
 * One entry in a per-item {@link MediaCache.prefetch} batch: a URL plus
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
  naming?: 'original' | 'uuid';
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
  cacheKey: string;
  sizeBytes: number;
  /** Read the cached body as raw bytes (like `Response.arrayBuffer()`). */
  data(): Promise<ArrayBuffer>;
  /** Read the cached body as a UTF-8 string (like `Response.text()`). */
  text(): Promise<string>;
  /** Read and JSON-parse the cached body (like `Response.json()`). */
  json<T = unknown>(): Promise<T>;
}

/**
 * Throttling for `on(...)`, on the cache or on a handle. Rules are OR-combined:
 * an event is delivered when any of them advances. Terminal events bypass it.
 * A keyless cache-level `everyMs` also retunes the download producer, so a
 * fine subscriber gets more ticks rather than just fewer being dropped.
 */
export interface BackendSubscribeOptions {
  /** Minimum milliseconds between deliveries. `0` = unthrottled. */
  everyMs?: number;
  /** Minimum percent advance between deliveries (`downloadProgress` only). */
  deltaPercent?: number;
  /** Minimum byte advance between deliveries. */
  deltaBytes?: number;
  /** Deliver the first event for free. Default `true`. */
  leading?: boolean;
  /** Always deliver the terminal event. Default `true`. */
  trailing?: boolean;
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
  cacheKey: string;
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
 * the native `composite(parentCacheKey)` facades. Binary read/write move bytes as
 * `ArrayBuffer`s (zero-copy JSI fast path on native new arch; direct on web).
 */
export interface BackendCompositeEntry {
  readonly parentCacheKey: string;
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
 * Config for a per-video member store ({@link MediaCache.createVideoMemberStore}).
 * Cross-backend mirror of the native `VideoMemberStoreConfig`. Any TTL left
 * `undefined` inherits the cache default; an omitted `resolveSignedUrl`
 * inherits the cache-level resolver.
 */
export interface BackendVideoMemberStoreConfig {
  strategy?: StrategyOption;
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

/**
 * Backend-agnostic handle for a per-video member store ("one cache entry per
 * video"). Mirrors the web `VideoMemberStore` and the native facades. Binary
 * read/write/fetch move bytes as `ArrayBuffer`s.
 */
export interface BackendVideoMemberStore {
  note(url: string, isManifest?: boolean): Promise<void>;
  getParentCacheKey(): Promise<string>;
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
  readonly cacheKey: string;
  /** The URL this request was issued for. */
  readonly url: string;
  /** Live status. Reads through to the underlying handle rather than a snapshot. */
  readonly status: BackendHandleStatus;

  /**
   * Subscribe to this request's events - scoped to this key, not the whole
   * cache. `options` throttles a high-frequency stream (`downloadProgress`);
   * see {@link BackendSubscribeOptions}.
   */
  on(
    event: BackendEventType,
    cb: (e: BackendCacheEvent) => void,
    options?: BackendSubscribeOptions,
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

  /**
   * Withdraw this caller: the handle reports `cancelled` at once and rejects
   * with an `AbortError`. The download stops only when no other caller is
   * waiting on it. A no-op once it has settled.
   */
  cancel(): void;

  /** Re-prioritise a request that is still queued. */
  setPriority(priority: Priority): void;

  /**
   * {@link MediaCache.revalidate} for this handle's key, once its own request
   * has settled.
   */
  revalidate(options?: { force?: boolean }): Promise<BackendRevalidateResult>;

  /**
   * Free what backs this handle's `src` when it is not a stored file: its
   * body held natively on iOS and Android (network-only, or stored by an
   * adapter that keeps no files), its `blob:` URLs on the JS engine.
   * Only this handle's - other handles on the key keep theirs. A no-op for a
   * file or a Service Worker URL; called before the fetch settles, it frees
   * the result as it arrives. {@link MediaCache.release} frees a whole key.
   */
  release(): void;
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
  cacheKey: string;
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

/**
 * Options for {@link MediaCache.warmVideoSection}: the window to warm, plus the
 * request options every member fetch inherits.
 *
 * Narrower than the core's own options, which also take per-class member TTLs
 * the native warm does not accept. Omitting both bounds warms the whole video
 * of the selected rendition.
 */
export interface BackendWarmVideoSectionOptions extends BackendGetOptions {
  /** Window start in seconds (snaps outward to a segment boundary). Omit ⇒ 0. */
  fromSeconds?: number;
  /** Window end in seconds (snaps outward). Omit ⇒ end of video. */
  toSeconds?: number;
  /**
   * Rendition selection for adaptive sources - `"highest"` (default) /
   * `"lowest"` / `"2500000"` / `"2.5M"` (cap). No-op on a progressive source.
   */
  bitrate?: string;
  /** Force the adaptive container; omit to sniff `.m3u8` → HLS / `.mpd` → DASH. */
  format?: "hls" | "dash";
}

/**
 * Options for {@link MediaCache.stream} and {@link MediaCache.prefetchStream}.
 *
 * The native session's eight fields, which are a strict subset of the core's
 * `StreamOptions` under the same names. The rest of the core's set drives the
 * web player the handle owns there, and stays on the core.
 */
export interface BackendStreamOptions extends BackendGetOptions {
  /** Sequential head-first (`"progressive"`, the default) vs whole-file (`"full"`). */
  downloadMode?: DownloadMode;
  /** Sliding window kept buffered ahead of the playhead, in seconds. */
  fetchAheadSeconds?: number;
  /**
   * One-shot head warm at stream start. `prefetchBytes` wins over
   * `prefetchSeconds`; omitted or 0 falls back to the cache-level defaults.
   */
  prefetchBytes?: number;
  prefetchSeconds?: number;
  /** Per-stream video shape; omitted inherits. Storage is frozen at the first write. */
  videoStorageMode?: VideoShape;
  videoEvictionMode?: VideoShape;
  /** Chunk unit in bytes; omitted or 0 inherits the cache-level value. */
  chunkSizeBytes?: number;
  /** Rendition cap for adaptive sources, as {@link BackendWarmVideoSectionOptions.bitrate}. */
  bitrate?: string;
}

/**
 * What {@link MediaCache.stream} resolves with: the session half of the two
 * engines' stream handles.
 *
 * Playback control stays on the core's web handle (`attach`, `play`, `seek`,
 * …) and range pull on the native one (`requestRange`, `stopDownloads`), both
 * reachable by narrowing to the concrete class. What is here means the same
 * thing on both. See `docs/react-native-api-design.md` §2f, §2g.
 */
export interface BackendStreamHandle {
  /** The resolved cache key. */
  readonly cacheKey: string;
  getBufferedRanges(): Promise<BackendByteRange[]>;
  /** Total bytes: `-1` with no such entry, `0` when the size is not known yet. */
  getTotalSize(): Promise<number>;
  /** Tear the stream down: abort its fetches and release the session. */
  destroy(): Promise<void>;
}

type EngineLog = import("./logging").Log;

/**
 * What the store and the JSI index reads need of a cache's log: the levelled
 * methods and `child`. Both engines' logs have that much and each has one
 * member the other lacks - the core's `at()`, the native binding's `deliver()`
 * - so naming either whole would make the other engine's cache unassignable.
 * @internal
 */
export interface BackendLog
  extends Pick<EngineLog, "enabled" | "trace" | "debug" | "info" | "warn" | "error"> {
  child(defaults: Parameters<EngineLog["child"]>[0]): BackendLog;
}

/**
 * A media cache on React Native, whichever engine is behind it.
 *
 * The native C++ core (`NativeMediaCache`) and the JS core (`JsMediaCache`)
 * both implement it, so an app holds one type on iOS, Android and the web.
 * It is the core's own `MediaCache` over the facade vocabulary the SDKs share,
 * less what only a JS engine can have (the queue, the service worker, the
 * eviction internals), and every member is honoured by both engines except
 * {@link stream}, which only exists where the platform has a player to feed.
 *
 * What only the native engine has - signed URLs, storage pressure, raw
 * streaming sessions - is on `NativeMediaCache`, reachable by narrowing.
 * See `docs/react-native-api-design.md` §5.
 */
export interface MediaCache {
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
  prefetch(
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
  has(urlOrCacheKey: string): Promise<boolean>;

  /**
   * Remove a cached entry and its bytes, or with `mode: "soft"` keep them and
   * mark the entry stale so the next `get()` revalidates it.
   */
  invalidate(cacheKey: string, options?: { mode?: InvalidationMode }): Promise<void>;

  /**
   * Fetch the latest version of a cached entry now: a conditional request
   * when it has validators, a full download otherwise or with `force`.
   * Resolves the outcome rather than rejecting - see `RevalidateResult`.
   */
  revalidate(cacheKey: string, options?: { force?: boolean }): Promise<BackendRevalidateResult>;

  /**
   * Free what backs `cacheKey`'s resolved `src` when it is not a stored file: the
   * body native holds for a network-only result (otherwise freed when JS
   * collects the result, where JSI is installed), or a `blob:` URL on the JS
   * engine. `data()` rejects and `src` stops loading afterwards. Safe to call
   * for any key.
   */
  release(cacheKey: string): Promise<void>;

  /**
   * Remove several entries in one pass over the index. Resolves how many of
   * the keys had an entry, so a caller working from stale state learns what
   * was actually there.
   */
  invalidateMany(cacheKeys: string[], options?: { mode?: InvalidationMode }): Promise<number>;

  /** Remove every entry carrying this tag. Resolves the number removed. */
  invalidateByTag(tag: string, options?: { mode?: InvalidationMode }): Promise<number>;

  /**
   * Protect an entry from size and policy eviction. Orthogonal to TTL: a
   * pinned entry still goes stale when its TTL runs out.
   */
  pin(cacheKey: string): Promise<void>;

  /** Make a pinned entry evictable again. */
  unpin(cacheKey: string): Promise<void>;

  /** Clear the entire cache. */
  clear(): Promise<void>;

  /**
   * Stop the download for `cacheKey`, whoever is waiting on it: the transfer is
   * aborted, its partial bytes discarded, and every `get()` sharing it gets a
   * cancelled result. `handle.cancel()` is the form that withdraws only its own
   * caller and leaves the download to the others.
   */
  cancelDownload(cacheKey: string): Promise<void>;

  /** {@link MediaCache.cancelDownload} for every download running or queued. */
  cancelAllDownloads(): Promise<void>;

  /** Persist the index now rather than on its next scheduled write. */
  flushIndex(): Promise<void>;

  /**
   * Reconcile the index against storage: drop entries whose bytes are gone,
   * correct accounting that disagrees with disk, and - with `removeOrphans`,
   * or the cache's own setting when omitted - delete files no entry owns.
   */
  sync(options?: { removeOrphans?: boolean }): Promise<BackendSyncResult>;

  /** Get cache statistics. */
  stats(): Promise<BackendCacheStats>;

  /** Get cache metrics (hits, misses, bandwidth, latency, etc.). */
  metrics(): Promise<BackendCacheMetrics>;

  /**
   * Zero the accumulated counters, so a later {@link metrics} describes only
   * what happened after this call. The live gauges (active and queued
   * downloads, active failures) are read rather than counted, and unaffected.
   */
  resetMetrics(): Promise<void>;

  /** List all cache entries. */
  listAll(): Promise<BackendCacheEntry[]>;

  /** The per-chunk detail entries of a chunked video entry. */
  listChunks(cacheKey: string): Promise<BackendCacheEntry[]>;

  /** Get a single cache entry by key. Returns null if not found. */
  getEntry(cacheKey: string): Promise<BackendCacheEntry | null>;

  /**
   * {@link getEntry}, answered synchronously - for a render path that cannot
   * wait a tick, such as choosing a placeholder.
   *
   * Works on every engine and runtime. The native engine reads its JSI index
   * where it is installed and otherwise makes a blocking native call, which
   * returns the same entry more slowly and holds the JS thread while it does.
   */
  getEntrySync(cacheKey: string): BackendCacheEntry | null;

  /**
   * {@link getEntrySync} by URL: the URL is resolved to its key the way
   * `get(url)` without a `cacheKey` would resolve it.
   */
  getMetadataSync(url: string): BackendCacheEntry | null;

  /**
   * What is known about this asset's failures, or `null` if nothing is.
   *
   * Async on both backends, unlike the JS core's synchronous `getFailure` -
   * the native backend has to cross the bridge for it.
   */
  getFailure(urlOrCacheKey: string): Promise<FailureRecord | null>;

  /** Forget this asset's failures. Resolves `false` when there was no record. */
  clearFailure(urlOrCacheKey: string): Promise<boolean>;

  /** Forget every failure record. Resolves the number dropped. */
  clearFailures(): Promise<number>;

  /**
   * Subscribe to cache events, for every key. Returns an unsubscribe function.
   * `options` throttles as on a handle, and a keyless `everyMs` also sets a
   * cache-wide floor on how often the download producer reports progress.
   */
  on(
    event: BackendEventType,
    cb: (e: BackendCacheEvent) => void,
    options?: BackendSubscribeOptions,
  ): () => void;

  /**
   * Promise-based companion to `on()`. Resolves with the next event of the
   * given type; supports optional `timeoutMs` and `AbortSignal` for cancellation.
   */
  once(
    event: BackendEventType,
    options?: { timeoutMs?: number; signal?: AbortSignal }
  ): Promise<BackendCacheEvent>;

  /**
   * A source to hand a player, as `<Video source={{ uri }} />`. The native
   * engine resolves it through the cache to a `file://` URI; the JS engine
   * returns the URL as given.
   */
  createVideoSource(cacheKey: string, url: string): Promise<BackendVideoSource>;

  /** Get the cached byte ranges for a given cache key (video streaming). */
  getBufferedRanges(cacheKey: string): Promise<BackendByteRange[]>;

  /** Total bytes for a cache key: `-1` with no such entry, `0` when its size is not known yet. */
  getTotalSize(cacheKey: string): Promise<number>;

  /**
   * Change what eviction reclaims for an existing video entry. Resolves
   * `false` when the entry is missing, or when `"chunk"` is asked of an entry
   * stored whole - the storage shape is settled at the first write.
   */
  setVideoEvictionMode(cacheKey: string, mode: VideoShape): Promise<boolean>;

  /**
   * Read a byte range `[fromBytes, toBytes)` (`toBytes` EXCLUSIVE) from a cached entry,
   * spanning segment boundaries in `segmented` storage. The read-back companion
   * to `get({ range })`. Returns `null` when the range isn't fully present (no
   * implicit network fetch).
   */
  readRange(cacheKey: string, start: number, end: number): Promise<ArrayBuffer | null>;

  /**
   * Registers this cache with range-source under `name` (`"mediacache"` unless
   * given), for react-native-alpha-video and react-native-alpha-video-gpu:
   * `<AlphaVideoView source={{ uri, dataSource: name }} />` then streams through
   * the cache on Android, iOS and react-native-web. Resolves false where no
   * player can read through it: an app without range-source, or the JS engine on
   * a device. `destroy()` unregisters every name.
   *
   * @param options the streamed entries' options; `downloadMode` defaults to `"progressive"`
   */
  registerRangeDataSource(name?: string, options?: BackendStreamOptions): Promise<boolean>;

  /** Undoes {@link registerRangeDataSource}. */
  unregisterRangeDataSource(name?: string): Promise<void>;

  /** Open a composite entry handle (members under one parent key). */
  composite(parentCacheKey: string): BackendCompositeEntry;

  /**
   * Build a stateful per-video member store ("one cache entry per video"):
   * captures the parent key from the first request and serves/writes every
   * other request as a member under a single composite entry. The native
   * engine owns the signed-URL lifecycle and calls back into JS for fresh
   * signatures; the JS engine resolves inline.
   */
  createVideoMemberStore(config?: BackendVideoMemberStoreConfig): Promise<BackendVideoMemberStore>;

  /**
   * Open a stream: register the video as a cache entry, warm its head, and
   * keep a session filling ranges as the player asks for them.
   *
   * Absent where the platform has no player for this engine to feed - the JS
   * engine on a device, which has neither the DOM nor MSE. Every platform has
   * exactly one streaming path, so an app checks for the member rather than
   * choosing between two. See `docs/react-native-api-design.md` §2f.
   */
  stream?(url: string, options?: BackendStreamOptions): Promise<BackendStreamHandle>;

  /**
   * Warm a stream's head without opening a session: the entry is registered
   * (so the bytes obey TTL, tags and eviction) and the first
   * `prefetchBytes` / `prefetchSeconds` fetched. A later stream of the same
   * key resumes from them. For warming many feed items cheaply.
   */
  prefetchStream(url: string, options?: BackendStreamOptions): Promise<void>;

  /**
   * Warm an explicit window of an adaptive (HLS/DASH) video, member by member,
   * under one composite entry. Tolerant: an unreachable segment is counted in
   * `membersFailed` rather than thrown.
   */
  warmVideoSection(
    url: string,
    options?: BackendWarmVideoSectionOptions,
  ): Promise<BackendWarmVideoSectionResult>;

  /**
   * The cache's log, so the store and the JSI index reads it drives report
   * through the same sink and level as the cache behind them. Absent on
   * hand-written or mocked caches, which are then silent.
   * @internal
   */
  readonly _log?: BackendLog;

  /**
   * The native engine's instance id: what the JSI index is keyed by, and what
   * the native video views are handed so they read the same cache. Absent on
   * the JS engine.
   * @internal
   */
  readonly _nativeInstanceId?: number;

  /**
   * The JS engine's core `MediaCache`, for the web `StreamingVideo`, which
   * drives the core's full stream handle (`attach`, `play`, …) rather than the
   * portable half on this interface. `unknown` here because the native
   * binding has no core class to name; `JsMediaCache` narrows it. Absent on
   * the native engine.
   * @internal
   */
  readonly _core?: unknown;

  /** Tear down the cache and release resources. */
  destroy(): Promise<void>;
}
