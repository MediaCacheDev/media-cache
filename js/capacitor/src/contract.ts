/**
 * The one cache interface both Capacitor engines implement.
 *
 * `NativeMediaCache` drives the iOS / Android SDKs over the plugin bridge;
 * `JsMediaCache` runs the `media-cache` JS engine inside the WebView. App code
 * is written against {@link MediaCache} and does not care which one
 * `MediaCache.create({ ios, android, web })` picked.
 *
 * This is Capacitor's own copy of the contract. React Native has its own, and
 * the two are nearly the same on purpose rather than by sharing: each package
 * owns its surface.
 */
import type {
  ByteRange,
  CacheEntry,
  CacheEvent,
  CacheMetrics,
  CacheStats,
  CompositeMemberInfo,
  EventType,
  FailureRecord,
  GetOptions,
  InvalidationMode,
  MemberKind,
  PrefetchItem,
  PutData,
  PutOptions,
  RevalidateResult,
  StreamingSessionOptions,
  SubscribeOptions,
  SyncResult,
  VideoMemberStoreConfig,
  VideoShape,
} from './definitions';
import type { Handle } from './Handle';

/** One entry's id-addressed members, plus its offset-addressed byte chunks. */
export interface CompositeEntry {
  readonly parentCacheKey: string;
  /** Write one member's bytes. `ttlSec` overrides the parent's TTL for this member. */
  write(memberId: string, data: ArrayBuffer | Uint8Array, ttlSec?: number): Promise<void>;
  /** A member's bytes, or `null` when it is not cached. */
  read(memberId: string): Promise<ArrayBuffer | null>;
  has(memberId: string): Promise<boolean>;
  list(): Promise<CompositeMemberInfo[]>;
  evict(memberId: string): Promise<void>;
  /** Write bytes at a caller-chosen offset of the entry. */
  writeChunk(offset: number, data: ArrayBuffer | Uint8Array): Promise<void>;
  /** `length` bytes at `offset`, or `null` when any of them are missing. */
  readChunk(offset: number, length: number): Promise<ArrayBuffer | null>;
  /** The byte ranges currently stored. */
  ranges(): Promise<ByteRange[]>;
  evictChunk(offset: number, length: number): Promise<void>;
}

/**
 * One video's members (manifest, segments, keys) under a single cache entry -
 * the control plane the HLS / DASH players feed through. Release it with
 * {@link close} before destroying its cache.
 */
export interface VideoMemberStore {
  note(url: string, isManifest?: boolean): Promise<void>;
  getParentCacheKey(): Promise<string>;
  memberId(url: string, range?: ByteRange): Promise<string>;
  read(url: string, range?: ByteRange): Promise<ArrayBuffer | null>;
  write(url: string, data: ArrayBuffer | Uint8Array, kind?: MemberKind, range?: ByteRange): Promise<void>;
  /** Read the member, or fetch and store it; honours the store's strategy. */
  fetchThrough(url: string, kind?: MemberKind, range?: ByteRange): Promise<ArrayBuffer>;
  signUrl(url: string, forceRefresh?: boolean): Promise<string>;
  invalidateSignedUrl(url: string): Promise<void>;
  close(): Promise<void>;
}

/** Options for {@link MediaCache.warmVideoSection}. */
export interface WarmVideoSectionOptions {
  /** Window start; omit both ends to warm the whole video. */
  fromSeconds?: number;
  toSeconds?: number;
  /**
   * Rendition to warm: `'highest'` (default) / `'auto'`, `'lowest'`, or a
   * bits/sec cap such as `'2500k'`.
   */
  bitrate?: string;
  /** Force the container; omitted sniffs `.m3u8` / `.mpd`. */
  format?: 'hls' | 'dash';
}

export interface WarmVideoSectionResult {
  membersWarmed: number;
  membersFailed: number;
}

/** A live streamed entry. {@link destroy} ends it; the cached bytes stay. */
export interface StreamHandle {
  readonly cacheKey: string;
  getBufferedRanges(): Promise<ByteRange[]>;
  getTotalSize(): Promise<number>;
  destroy(): Promise<void>;
}

export interface MediaCache {
  /**
   * Resolve `url` from the cache, fetching and storing it if needed. The
   * returned {@link Handle} is awaitable for the `CachedMedia` - `null` on a
   * soft miss or a cancel - and observable while it loads.
   */
  get(url: string, options?: GetOptions): Handle;
  /**
   * Warm entries ahead of use: one URL, many sharing `sharedOptions`, or
   * per-item options. Resolves once every request is enqueued; never rejects
   * per URL.
   */
  prefetch(input: string | string[] | PrefetchItem[], sharedOptions?: GetOptions): Promise<void>;
  /**
   * Insert or replace an entry from bytes. `url` may be `null`, in which case
   * `options.cacheKey` is required. Resolves the key written.
   */
  put(url: string | null, data: PutData, options?: PutOptions): Promise<string>;
  /** Is there an entry for this URL or cache key? Existence only. */
  has(urlOrCacheKey: string): Promise<boolean>;
  /**
   * Remove an entry and its bytes, or with `mode: "soft"` keep them and mark
   * the entry stale so the next `get()` revalidates it.
   */
  invalidate(cacheKey: string, options?: { mode?: InvalidationMode }): Promise<void>;
  /** Resolves how many of `cacheKeys` had an entry. */
  invalidateMany(cacheKeys: string[], options?: { mode?: InvalidationMode }): Promise<number>;
  /** Resolves how many entries carried `tag`. */
  invalidateByTag(tag: string, options?: { mode?: InvalidationMode }): Promise<number>;
  /**
   * Fetch the latest version of a cached entry now: a conditional request
   * when it has an `ETag` or `Last-Modified`, a full download otherwise or
   * with `force`. A call for a key already downloading joins that download.
   * Never rejects for an outcome - see {@link RevalidateResult}. Video,
   * composite, member and partial entries resolve `unsupported`.
   */
  revalidate(cacheKey: string, options?: { force?: boolean }): Promise<RevalidateResult>;
  pin(cacheKey: string): Promise<void>;
  unpin(cacheKey: string): Promise<void>;
  clear(): Promise<void>;
  /**
   * Stop the download for `cacheKey`, whoever is waiting on it. Every handle on it
   * reports `cancelled`. `handle.cancel()` withdraws only its own caller.
   */
  cancelDownload(cacheKey: string): Promise<void>;
  cancelAllDownloads(): Promise<void>;
  /** Write coalesced index changes to storage now. */
  flushIndex(): Promise<void>;
  /**
   * Reconcile the index against storage. `removeOrphans` omitted inherits the
   * cache's own `sync.removeOrphanedFiles`.
   */
  sync(options?: { removeOrphans?: boolean }): Promise<SyncResult>;
  stats(): Promise<CacheStats>;
  metrics(): Promise<CacheMetrics>;
  resetMetrics(): Promise<void>;
  listAll(): Promise<CacheEntry[]>;
  /** The stored byte ranges of a chunked (video) entry. */
  listChunks(cacheKey: string): Promise<CacheEntry[]>;
  getEntry(cacheKey: string): Promise<CacheEntry | null>;
  /** The key `get(url, options)` would store under, without fetching. */
  resolveCacheKey(url: string, options?: { cacheKey?: string; includeQueryString?: boolean }): Promise<string>;
  getFailure(urlOrCacheKey: string): Promise<FailureRecord | null>;
  /** `false` when there was no record. */
  clearFailure(urlOrCacheKey: string): Promise<boolean>;
  /** Resolves how many records were dropped. */
  clearFailures(): Promise<number>;
  /**
   * Subscribe to one event type on this cache. Returns an unsubscribe; the
   * subscription is live once registration completes, a moment later on the
   * native engine.
   */
  on(type: EventType, listener: (event: CacheEvent) => void, options?: SubscribeOptions): () => void;
  /** The next event of `type`, or a rejection on timeout / abort. */
  once(type: EventType, options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<CacheEvent>;
  /** Cached byte ranges of a streamed entry, for a buffer bar. */
  getBufferedRanges(cacheKey: string): Promise<ByteRange[]>;
  /** Bytes stored for `cacheKey`, summed across its chunks. */
  getTotalSize(cacheKey: string): Promise<number>;
  /** Change what eviction reclaims for a video. `false` when it cannot. */
  setVideoEvictionMode(cacheKey: string, mode: VideoShape): Promise<boolean>;
  /** `[fromBytes, toBytes)` of an entry, or `null` when it is not all cached. */
  readRange(cacheKey: string, fromBytes: number, toBytes: number): Promise<ArrayBuffer | null>;
  composite(parentCacheKey: string): CompositeEntry;
  createVideoMemberStore(config?: VideoMemberStoreConfig): Promise<VideoMemberStore>;
  /**
   * Start a streamed entry. Absent on the JS engine on iOS, where the
   * WebView has no `MediaSource`; the player downloads there instead.
   */
  stream?(url: string, options?: StreamingSessionOptions): Promise<StreamHandle>;
  /** Warm a stream's head without keeping a session. */
  prefetchStream(url: string, options?: StreamingSessionOptions): Promise<void>;
  /** Warm a time section of an HLS / DASH video. */
  warmVideoSection(url: string, options?: WarmVideoSectionOptions): Promise<WarmVideoSectionResult>;
  /**
   * Free what backs `cacheKey`'s resolved `src`: the `blob:` URLs minted for it -
   * every result on the JS engine, network-only results on the native one,
   * where any other `src` is a file. Safe to call either way.
   */
  release(cacheKey: string): Promise<void>;
  destroy(): Promise<void>;
}
