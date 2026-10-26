import type { LogLevel } from './log-vocabulary';
import type { Logger } from './logging';

export type { LogLevel, Logger };

/** The strategy types the library ships. */
export type BuiltInStrategyName =
  | 'cache-first'
  | 'network-first'
  | 'stale-while-revalidate'
  | 'cache-only'
  | 'network-only';

/**
 * A strategy type: a built-in, or a custom strategy's `type`. This is what an
 * entry persists. On the native engine a custom type names a C++ factory
 * registered with `registerCacheStrategyFactory()`; on the JS engine
 * (`JsMediaCache`) it resolves through that cache's `strategies` list.
 */
export type CacheStrategy = BuiltInStrategyName | (string & {});

/**
 * A strategy by type plus scalar options, written as an object literal:
 * `{ type: 'network-first', fallbackAfterMs: 3000 }`, or
 * `{ type: 'wifi-only', cellularMaxBytes: 5_000_000 }` for a custom C++ one.
 */
export interface StrategyDescriptor {
  type: CacheStrategy;
  /** `network-first` only: answer from the cache once the network has gone this long without answering. */
  fallbackAfterMs?: number;
  [option: string]: number | string | boolean | undefined;
}

/**
 * A strategy as a class: its `type`, with any options as its own scalar
 * fields. The built-ins ship as such classes ({@link NetworkFirst}, …), and a
 * custom C++ strategy gets one the same way:
 *
 * ```ts
 * class WifiOnly implements StrategyConfig {
 *   readonly type = 'wifi-only'; // the C++ factory name
 *   constructor(public cellularMaxBytes = 0) {}
 * }
 * ```
 */
export interface StrategyConfig {
  readonly type: CacheStrategy;
}

/** What a `strategy` option accepts: a type, a {@link StrategyDescriptor}, or a {@link StrategyConfig} instance. */
export type StrategyOption = CacheStrategy | StrategyDescriptor | StrategyConfig;

/**
 * A custom C++ eviction policy by type plus scalar params, written as an
 * object literal: `{ type: 'priority', threshold: 0.5 }`.
 */
export interface EvictionPolicyDescriptor {
  /** The C++ factory name registered with `registerEvictionPolicyFactory()`. */
  type: string;
  [param: string]: number | string | boolean;
}

/**
 * A custom C++ eviction policy as a class: its `type`, with params as its own
 * scalar fields.
 *
 * ```ts
 * class PriorityEvictionPolicy implements EvictionPolicyConfig {
 *   readonly type = 'priority'; // the C++ factory name
 *   constructor(public threshold = 100, public mode = 'fifo') {}
 * }
 * ```
 */
export interface EvictionPolicyConfig {
  readonly type: string;
}

/** What `evictionPolicy` accepts: a built-in or custom type, an {@link EvictionPolicyDescriptor}, or an {@link EvictionPolicyConfig} instance. */
export type EvictionPolicyOption =
  | 'lru'
  | 'lfu'
  | 'decay'
  | (string & {})
  | EvictionPolicyDescriptor
  | EvictionPolicyConfig;

export type DownloadPriority = 'high' | 'normal' | 'low' | 'background';

export type InvalidationMode = 'hard' | 'soft';

export type RetryBackoff = 'fixed' | 'exponential' | 'linear';

/**
 * Per-HTTP-status-code retry override (HTTP lane only).
 *
 * Sparse override that lets you change the **retry decision**, the
 * **base backoff delay**, and the **retry cap** for a specific HTTP
 * status code (e.g. opt `429` into the retry lane while keeping the
 * cache-level `maxRetries: 0` default for everything else). Anything
 * left `undefined` inherits from the parent `RetryConfig`.
 *
 * Only HTTP-lane fields exist here - the transport lane fires when
 * `httpStatus == 0` (DNS, TCP reset, offline) so per-status-code
 * overrides are conceptually meaningless there and the C++ engine
 * doesn't honour them.
 *
 * Aligned with `StatusCodeRetryConfig` on every binding (web,
 * Capacitor, Swift, Kotlin, Flutter) and with the 3-field
 * `StatusCodeRetryPolicy` in
 * `libmediacache/include/mediacache/retry_policy.h`. The wire format
 * is `{ retry, backoffMs, maxRetries }` and `retry_policy_json.cpp`
 * silently drops every other key.
 */
export interface StatusCodeRetryConfig {
  /** Whether to retry on this status code. When `false`, fail immediately. */
  retry?: boolean;
  /** Override the base backoff delay for this status code (ms). */
  backoffMs?: number;
  /** Override the HTTP-lane `maxRetries` for this status code. */
  maxRetries?: number;
}

/**
 * HTTP-lane retry policy - retries for requests that **completed** but
 * came back with a retryable HTTP error status (5xx / 408 / 429 by
 * default, per-code overrides via `perStatusCode`).
 *
 * **Disabled by default** - the engine never blindly retries HTTP error
 * codes unless you opt in with `enabled: true`.
 */
export interface HttpRetryConfig {
  /** Lane switch. Default `false`. */
  enabled?: boolean;
  /** Max retries once the lane is enabled. Default `3`. */
  maxRetries?: number;
  /** Backoff curve. Default `'exponential'`. */
  backoff?: RetryBackoff;
  /** Base backoff in ms. Default `1000`. */
  backoffDelayMs?: number;
  /** Upper bound on any single backoff delay, in ms. Default `60000`. */
  maxBackoffDelayMs?: number;
  /** ±jitter fraction applied on top of backoff (0 = off, 1 = ±100%). Default `0.2`. */
  backoffJitter?: number;
  /** Per-HTTP-status-code overrides, keyed by stringified status code. */
  perStatusCode?: Record<string, StatusCodeRetryConfig>;
}

/**
 * Transport-lane retry policy - retries for requests that **never
 * completed** (offline, DNS, TCP reset, timeout).
 *
 * **Enabled by default** with `waitForReconnect: true`, so a download
 * automatically resumes when connectivity returns, while `maxRetries: 3`
 * keeps a persistently failing transport from spinning forever.
 */
export interface TransportRetryConfig {
  /** Lane switch. Default `true`. */
  enabled?: boolean;
  /** Total cap on transport-lane retries. `-1` = unlimited; `0` = none. Default `3`. */
  maxRetries?: number;
  /**
   * When `true` (default), transport failures wait for an `online` event
   * between retries (bounded by `reconnectWaitMs`). When `false`, retries
   * just sleep the backoff curve.
   */
  waitForReconnect?: boolean;
  /** Milliseconds to wait for one `online` event. `-1` = unbounded (default). */
  reconnectWaitMs?: number;
  /** Backoff curve. Default `'exponential'`. */
  backoff?: RetryBackoff;
  /** Base backoff in ms. Default `1000`. */
  backoffDelayMs?: number;
  /** Upper bound on any single backoff delay, in ms. Default `60000`. */
  maxBackoffDelayMs?: number;
  /** ±jitter fraction applied on top of backoff (0 = off, 1 = ±100%). Default `0.2`. */
  backoffJitter?: number;
}

/**
 * Two-lane retry policy. Serialised as JSON and forwarded to the native
 * core. See the schema in `libmediacache/include/mediacache/mediacache.h`.
 *
 * The lanes are fully independent - each has its own `enabled` switch,
 * retry cap, and backoff curve:
 * - `transport` - connectivity failures (offline / DNS / timeout) with
 *   optional wait-for-online. **On by default.**
 * - `http` - retryable HTTP error statuses (5xx / 408 / 429). **Off by default.**
 *
 * Item-level overrides are sparse-merged per lane on top of the
 * cache-level policy: any field left `undefined` inherits from the
 * cache default.
 */
export interface RetryConfig {
  transport?: TransportRetryConfig;
  http?: HttpRetryConfig;
}

/**
 * How long one download attempt may go without progress before it is
 * abandoned. A field left `undefined` inherits: per request from
 * `NativeMediaCacheConfig.timeouts`, and from there the native defaults (15 s
 * connect, 30 s stall).
 *
 * A timed-out attempt is a transport failure, so `retry.transport` decides
 * whether it is tried again. There is no total-duration limit: a long transfer
 * that keeps receiving bytes is never cut off. iOS has no connect timeout
 * separate from the stall one, so `connectMs` is ignored there.
 */
export interface TransportTimeouts {
  /** TCP + TLS handshake, in milliseconds. */
  connectMs?: number;
  /** The longest gap between received bytes, in milliseconds. */
  stallMs?: number;
}

/** Per-status-code negative-cache behaviour. See {@link NegativeCacheConfig}. */
export interface StatusNegativeCacheConfig {
  /** Whether this status is remembered at all. */
  remember?: boolean;
  /** Consecutive terminal failures before suppression starts. */
  after?: number;
  /** Base suppression window, in seconds. */
  ttlSeconds?: number;
  /** Ceiling on the window as it doubles. */
  maxTtlSeconds?: number;
}

/**
 * Negative caching - remembering that a fetch *failed*, so a permanently broken
 * asset stops being re-requested on every render.
 *
 * Distinct from {@link RetryConfig}, and composed with it in series rather than
 * competing: retry decides how hard to try *within* one request (in memory,
 * with timers), while this decides when the asset may be tried *again*
 * (persisted on the entry, compared against the clock at read time). A
 * suppressed request never reaches the retry machinery, because no request is
 * made.
 *
 * **Off by default** - `enabled` must be set explicitly. Suppression swallows
 * errors, and in development you want to see them; this is a damage-control
 * feature for production traffic. Everything else has a recommended default, so
 * `{ enabled: true }` is the whole opt-in.
 *
 * The recommended policy is deliberately conservative - it remembers failures
 * that are statements about the *asset* (404, 410, and the other deterministic
 * 4xx) on the first failure, gives transient failures (429, 5xx) three chances
 * and a short window, and never remembers `401`/`403` or transport failures at
 * all. The last of those matters most: a transport failure describes the
 * device's network, not the asset, so remembering one would let a tunnel poison
 * the whole cache.
 */
export interface NegativeCacheConfig {
  /** Master switch. Default `false`. */
  enabled?: boolean;
  /**
   * Read existing records, i.e. actually suppress. Default `true`.
   *
   * `{ enabled: true, consult: false }` is the rollout mode: records and logs
   * every failure, suppresses nothing, so you can see what *would* have been
   * suppressed before letting it.
   */
  consult?: boolean;
  /** Write new records. Default `true`. */
  remember?: boolean;
  /** Consecutive terminal failures before suppressing. Default: per status. */
  after?: number;
  /** Base suppression window in seconds. Default: per status. */
  ttlSeconds?: number;
  /** Ceiling on any single window as it doubles. Default: per status. */
  maxTtlSeconds?: number;
  /** Growth curve between `ttlSeconds` and `maxTtlSeconds`. Default exponential. */
  backoff?: RetryBackoff;
  /**
   * Honour `Retry-After` and `Cache-Control` on the *error* response. Default
   * `true` (unless `ignoreServerHeaders` is set). RFC 9111 already makes 404
   * and 410 cacheable, so an origin with an opinion about its own errors should
   * win over any default here. `no-store` on an error means "do not remember".
   */
  honorServerHeaders?: boolean;
  /**
   * Remember transport failures (offline, DNS, connection reset) too.
   * Default `false` - see the note on this interface.
   */
  transport?: boolean;
  /**
   * Per-status overrides, keyed by stringified status code. Same key space as
   * {@link HttpRetryConfig.perStatusCode}, different question: that map asks
   * "is this worth re-attempting now", this one asks "how long is it
   * remembered".
   */
  perStatusCode?: Record<string, StatusNegativeCacheConfig>;
  /**
   * Ceiling on remembered failures per cache, evicted least-recent-first.
   * Default 2048 (~400 KB of index).
   */
  maxEntries?: number;
  /**
   * How long a record outlives its own window before being swept, in seconds.
   * Default 3600. Non-zero because dropping the record also drops
   * `consecutive`, which resets the escalation and hands a chronically dead
   * asset its full request budget back.
   */
  retainAfterExpirySeconds?: number;
}

/**
 * What is known about an asset's failures, once {@link NegativeCacheConfig} is
 * enabled and something has failed.
 *
 * Suppression is invisible by construction - no request leaves, no server
 * answers - so this is how a UI explains itself. `suppressUntil` turns a dead
 * icon into "unavailable, retrying in 2 min".
 */
export interface FailureRecord {
  /** HTTP status, or `0` for a transport failure. */
  status: number;
  /** Stable code from the log vocabulary, e.g. `HTTP_ERROR`, `NETWORK_TIMEOUT`. */
  errorCode: string;
  /** Short human-facing discriminant, for logs and devtools. */
  reason: string;
  firstFailedAt: number;
  lastFailedAt: number;
  /** Terminal failures in a row. Reset to 0 by any success. */
  consecutive: number;
  /**
   * Wall-clock ms until which requests are answered from this record.
   * `0` means the failure is being *counted* but not yet suppressed.
   */
  suppressUntil: number;
  /** How many requests this record has answered. Diagnostics only. */
  suppressedHits: number;
}

export type EventType =
  | 'mediaRequested'
  | 'downloadStarted'
  | 'downloadProgress'
  | 'downloadCompleted'
  | 'downloadFailed'
  | 'downloadCancelled'
  | 'cacheHit'
  | 'cacheMiss'
  | 'cacheStored'
  | 'cacheEvicted'
  | 'cacheExpired'
  | 'cacheInvalidated'
  | 'cacheCleared'
  | 'cacheSyncOrphaned'
  | 'cacheSyncCompleted'
  | 'error'
  | 'entryRevalidated'
  /** A request was answered from a remembered failure; no request was made. */
  | 'fetchSuppressed'
  /** A terminal failure was recorded against an asset. */
  | 'failureRemembered'
  /** An asset's failure record was dropped. */
  | 'failureCleared';

/**
 * Options accepted by {@link MediaCache.put}. Strict superset of
 * {@link GetOptions} - every persistable field is written onto the resulting
 * entry as a "request default" and replayed on later refetches via the
 * 3-tier resolver (call > entry > cache config).
 *
 * URL-less puts (`url == null` on `MediaCache.put`) require {@link cacheKey}.
 */
export interface PutOptions extends GetOptions {
  /** "include" | "omit" | "same-origin" - undefined = inherit cache config. */
  credentials?: 'include' | 'omit' | 'same-origin';
  /** "original" | "uuid" - undefined = inherit cache config. */
  naming?: 'original' | 'uuid';
  /** Override the on-disk filename for this entry. */
  filename?: string;
}

/**
 * Tagged-object form of {@link PutData} that adopts an existing on-disk
 * file rather than transferring bytes across the bridge. The native side
 * either renames the file into the cache (`move = true`; `rename(2)`,
 * atomic on the same filesystem, copy + unlink across filesystems) or
 * copies it (`move = false`, default). The bytes never enter user space.
 *
 * `path` MUST be an absolute path to a regular file outside of the
 * cache's storage tree.
 */
export interface PutFilePath {
  path: string;
  move?: boolean;
}

/**
 * Discriminated input accepted by {@link MediaCache.put}:
 *
 * - `ArrayBuffer` / `Uint8Array` → binary payload (most efficient when
 *   the bytes are already in JS memory).
 * - `string` → base64-encoded payload. Plain string is always interpreted
 *   as base64 - to put from a filesystem path use the `{ path }` form.
 * - `{ path, move? }` → file-install (no bytes on the bridge). Native-only;
 *   web throws.
 *
 * Optional filename / extension overrides live on {@link PutOptions.filename}.
 */
export type PutData = ArrayBuffer | Uint8Array | string | PutFilePath;

/**
 * Internal type guard - narrows {@link PutData} to its file-path variant.
 * Exported so adapters and tests can share the same predicate.
 */
export function isPutFilePath(data: PutData): data is PutFilePath {
  return (
    typeof data === 'object' &&
    data !== null &&
    !(data instanceof ArrayBuffer) &&
    !ArrayBuffer.isView(data) &&
    typeof (data as PutFilePath).path === 'string'
  );
}

export interface GetOptions {
  /**
   * Strategy for this request. Options given here apply to this request only
   * and are not persisted; the entry stores the type.
   */
  strategy?: StrategyOption;
  /**
   * TTL in seconds for this request. Overrides config-level `ttl`.
   *
   * - `undefined` (default) - fall through to `ttl`, then headers.
   * - `0` - expire immediately.
   * - `> 0` - explicit TTL. Server headers are completely ignored.
   */
  ttl?: number;
  tags?: string[];
  priority?: DownloadPriority;
  cacheKey?: string;
  /**
   * When `true` and no explicit TTL is set, server Cache-Control / Expires
   * headers are ignored and content is cached indefinitely (Cache-Everything Mode).
   * Does NOT affect the fetching strategy - `network-first` still fetches from network.
   */
  ignoreServerHeaders?: boolean;
  /** Additional HTTP headers to send with the request. */
  headers?: Record<string, string>;
  /** When `true`, the entry is pinned on fetch - it survives eviction until explicitly unpinned. */
  pinned?: boolean;
  /** Include query-string parameters in the derived cache key for this request. */
  includeQueryString?: boolean;
  /**
   * Download progress for this request, as `handle.on("downloadProgress")`
   * would report it, released when the handle settles.
   */
  onProgress?: (event: { bytesReceived: number; totalBytes: number | null; percent: number | null }) => void;
  /** Resolve a fresh signed URL for the given cache key. Resolution runs in JS; the resolved URL is passed to native. */
  resolveSignedUrl?: SignedUrlResolver;
  /**
   * Per-request retry override. Shallow-merged into the cache-level
   * `NativeMediaCacheConfig.retry` by the native core.
   */
  retry?: RetryConfig;
  /** Per-request transport timeouts; unset fields inherit `NativeMediaCacheConfig.timeouts`. */
  timeouts?: TransportTimeouts;
  /**
   * Per-request negative cache override, sparse-merged over the cache-level
   * `NativeMediaCacheConfig.negativeCache`. `{ consult: false }` is the escape hatch
   * behind a user-facing "try again": it bypasses an active suppression window
   * for this one request without erasing the history that justified it.
   */
  negativeCache?: NegativeCacheConfig;
  /**
   * Per-request cap on a body held in memory, in bytes; unset inherits
   * `NativeMediaCacheConfig.maxInMemoryBodyBytes`.
   */
  maxInMemoryBodyBytes?: number;
  /**
   * Optional BYTE range for a slice `get()`, `{fromBytes, toBytes}` with `end`
   * EXCLUSIVE (matching {@link ByteRange}). Mirrors the cross-platform
   * top-level `range` option. When set, the get serves the slice from cached
   * bytes, gap-fills the missing sub-ranges over a ranged HTTP request, and
   * persists them under the same key - enabling offline / partial playback and
   * section warming. Read the bytes back with {@link MediaCache.readRange}
   * (spans segments). Omitted = whole-resource get.
   *
   * A {@link SecondsRange} (`{ fromSeconds, toSeconds }`) is also accepted for a
   * progressive (single-file) MP4: native probes the head, parses the moov and
   * converts the window to bytes proportionally before running the byte path
   * (soft-misses to `null` for non-MP4 / unreachable moov). For HLS/DASH
   * seconds, warm via {@link VideoMemberStore.warmSection} instead.
   */
  range?: ByteRange | SecondsRange;
  /**
   * Change-detection **re-render stamp** written onto the entry (web
   * `version`); `undefined` = unset. Not a version store and not part of the
   * cache key - the native core persists it via `applyRequestDefaultsToEntry`
   * on every resolve (hit or download), and the read side surfaces it
   * (ETag → version → size). `useCachedMedia().version` / the `#v=` URI fragment
   * flip so the image loader re-decodes the *same* on-disk bytes - no delete, no
   * re-download. Use a distinct {@link cacheKey} to store variants side by side.
   */
  version?: string;
}

/**
 * One entry in a per-item {@link MediaCache.prefetch} batch: a URL plus its own
 * optional {@link GetOptions}. Item options win over the batch's shared options
 * (except `tags`, which union), and a per-item `cacheKey` is the ONLY place a
 * prefetch cache key may be set - a shared `cacheKey` would collide across URLs
 * and is ignored (dev-mode warning).
 */
export interface PrefetchItem {
  url: string;
  options?: GetOptions;
}

/**
 * Options for the canonical `cache.warmVideoSection(url, opts)` - the explicit
 * `[fromSeconds, toSeconds)` adaptive (HLS/DASH) warm on the cache (member store
 * implicit). Flat: window + rendition knobs plus the full {@link GetOptions}.
 * Omitting the window warms the whole video. Mirrors the JS core + native SDKs.
 */
export interface WarmVideoSectionOptions extends GetOptions {
  /** Window start in seconds (snaps outward to a segment boundary). Omit ⇒ 0. */
  fromSeconds?: number;
  /** Window end in seconds (snaps outward). Omit ⇒ end of video. */
  toSeconds?: number;
  /** Rendition selection: `'highest'` (default) / `'lowest'` / `'2500000'`. */
  bitrate?: string;
  /** Force the adaptive container; omit to sniff `.m3u8` → HLS / `.mpd` → DASH. */
  format?: 'hls' | 'dash';
}

/** Result of `cache.warmVideoSection(url, opts)`. */
export interface WarmVideoSectionResult {
  parentCacheKey: string;
  format: 'hls' | 'dash';
  membersWarmed: number;
  membersFailed: number;
}

export interface SignedUrlResult {
  url: string;
  expiresAt?: number;
}

/**
 * Resolver function for signed URLs (S3, CloudFront, GCS, …). Called by
 * `MediaCache.get()` (per-request `resolveSignedUrl` first, then the cache-
 * level config-level resolver) before each native fetch. Receives a logical
 * key (typically the cacheKey) and returns a {@link SignedUrlResult} either
 * synchronously or as a `Promise`.
 *
 * Aligned with the resolver signature on every other binding (web /
 * Capacitor: `SignedUrlResult | Promise<SignedUrlResult>`; Flutter:
 * `Future<SignedUrlResult>`; Swift: `@Sendable (String) async throws ->
 * SignedUrlResult`). The plain-string overload was removed in 2026-04-29
 * (Bucket B4) - wrap a bare URL with `{ url }`.
 */
export type SignedUrlResolver = (
  cacheKey: string,
) => Promise<SignedUrlResult> | SignedUrlResult;

/**
 * Wire-format shape returned by the native module before the
 * JS-side wrapper attaches body-reader methods. Internal type - call
 * sites should consume {@link CachedMedia}.
 */
export interface CachedMediaWire {
  /**
   * The **bare** absolute path, as the C++ core reports it. {@link CachedMedia}
   * exposes it as a `file://` URI instead; only body reads use this form, since
   * they open a file rather than resolve a URI.
   */
  src: string;
  fromCache: boolean;
  sizeBytes: number;
  cacheKey: string;
}

/**
 * The native `get` reply. A result with no file - network-only, or stored by an
 * adapter that keeps no files (SQLite, an encrypting store) - has its body held
 * natively under the `heldBody` token, and `src` is a `blob:` URL (iOS), a
 * `content://` URI (Android) or empty.
 */
export interface HeldBodyReply extends CachedMediaWire {
  heldBody?: string;
}

export interface CachedMedia extends CachedMediaWire {
  /**
   * `file://` URI for the cached entry (or a web blob/object URL).
   *
   * Pass straight to `<Image source={{ uri: src }} />` (RN's `Image` still
   * calls the prop `uri`, but our field is `src` everywhere for cross-platform
   * parity). Renamed from `uri` → `src` (April 2026) to match the canonical
   * field name used by the cross-platform `useCachedMedia` hooks (web React/
   * Vue/Solid/Svelte/Preact/Angular, Capacitor, Flutter) and the Swift/Kotlin
   * bindings.
   *
   * A URI rather than the path the native side reports, because React Native
   * cannot use a path: `Uri.parse` leaves the scheme null, `ImageSource` reads
   * that as the name of a bundled drawable, and `<Image>` renders a transparent
   * bitmap after warning `Image source "…" doesn't exist`. Path segments are
   * percent-encoded, which both platforms undo when they resolve the file.
   *
   * The Kotlin and Swift SDKs keep reporting a bare path - `BitmapFactory`,
   * `File` and `URL(fileURLWithPath:)` all want one.
   */
  src: string;
  fromCache: boolean;
  sizeBytes: number;
  cacheKey: string;

  /**
   * Read the cached body as raw bytes (like `Response.arrayBuffer()`).
   *
   * Implemented in JS via `fetch(src)`, which natively supports
   * `file://` URIs on iOS and Android (April 2026). Avoids crossing the
   * native bridge twice - bytes go straight from the file system to JS
   * via React Native's networking layer.
   */
  data(): Promise<ArrayBuffer>;
  /** Read the cached body as a UTF-8 string (like `Response.text()`). */
  text(): Promise<string>;
  /** Read and JSON-parse the cached body (like `Response.json()`). */
  json<T = unknown>(): Promise<T>;
}

export interface CacheStats {
  totalSizeBytes: number;
  maxSizeBytes: number;
  entryCount: number;
  usagePercent: number;
  activeDownloads: number;
  queuedDownloads: number;
}

/**
 * Metadata describing a cached entry on disk.
 *
 * Mirrors the cross-platform `CacheEntry` interface used by the
 * web `media-cache` core, the Capacitor plugin, and the Flutter plugin.
 * Surfaces from `listAll`, `getEntry`, `listChunks`, and the SWR
 * revalidation events.
 */
/**
 * Persistable subset of {@link GetOptions} / {@link PutOptions} stored on a
 * {@link CacheEntry} last-write-wins by every successful `put()` and
 * `get()`. Replayed on later refetches by the 3-tier resolver. All fields
 * are optional - `undefined` means "unset, fall through to cache config at
 * resolve time".
 */
export interface RequestDefaults {
  strategy?: CacheStrategy;
  priority?: DownloadPriority;
  ignoreServerHeaders?: boolean;
  includeQueryString?: boolean;
  credentials?: 'include' | 'omit' | 'same-origin';
  naming?: 'original' | 'uuid';
  /**
   * Content version stamp; omitted = unset. Every other binding has surfaced
   * this - including RN's own Android module, which has always put it on the
   * wire - and only this type left it out.
   */
  version?: string;
  headers?: Record<string, string>;
  retry?: RetryConfig;
  /**
   * True iff the entry stores a non-empty refetch URL.
   *
   * Not optional: every backend sends it, and Swift, Kotlin, Dart and the
   * Capacitor facade all declare it required. This was the one that didn't.
   */
  refetchable: boolean;
}

export interface CacheEntry {
  cacheKey: string;
  url: string;
  totalSize: number;
  cachedBytes: number;
  complete: boolean;
  createdAt: number;
  lastAccessedAt: number;
  expiresAt: number;
  /** Required: both bridges put a boolean on every entry they serialise. */
  pinned: boolean;
  chunkIndex?: number;
  chunkCount?: number;
  cachedChunkCount?: number;
  /** What eviction reclaims for this video - set on parent entries only. */
  videoEvictionMode?: VideoShape;
  filename?: string;
  /**
   * Tags this entry carries, as set by `put()` / `get()` and matched by
   * `invalidateByTag()`.
   *
   * A property of the entry rather than a request default: an item carries
   * tags regardless of what request shape created it. Empty array when
   * untagged.
   */
  tags: string[];
  /**
   * Persisted request defaults populated by `put()`/`get()`.
   *
   * Required, like `tags`: both bridges fill both fields on every entry they
   * serialise, and the JS engine's mapper fills them too. They were optional
   * while the contract declared its own entry twin, which cost every caller a
   * `?.` for a field that is always there.
   */
  requestDefaults: RequestDefaults;
}

export interface CacheMetrics {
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
 * Half-open **byte** window `[fromBytes, toBytes)`. The same two field names
 * the JS core, the native SDKs and the other facades use, so a range needs no
 * translation on the way through.
 */
export interface ByteRange {
  fromBytes: number;
  toBytes: number;
}

/**
 * Half-open SECONDS window `[fromSeconds, toSeconds)` for a slice `get()` of a
 * progressive (single-file) MP4. Mirrors the cross-platform
 * `range: { fromSeconds, toSeconds }`. Native resolves it against the asset's moov.
 */
export interface SecondsRange {
  fromSeconds: number;
  toSeconds: number;
}

/**
 * One member of a composite entry (mirror of the cross-platform `MemberInfo` /
 * C++ `mediacache::MemberInfo`). Surfaced from {@link CompositeCache.list}.
 */
export interface CompositeMemberInfo {
  id: string;
  offset: number;
  length: number;
  /** {@link length} under the name the shared `MediaCache` contract and the JS core use. */
  size: number;
  /** `true` when the parent's byte coverage fully spans this member's slot. */
  present: boolean;
}

/**
 * Fluent handle for the members of one composite entry (`one cache entry per
 * video`), returned by {@link MediaCache.composite}. Mirrors the web
 * `cache.composite(parent).members()` shape - sub-resources are id-addressed
 * and stored under a single parent key. Binary reads/writes use the JSI
 * zero-copy fast path on new arch and a base64 bridge fallback on old arch,
 * exactly like {@link MediaCache.get}/`put`.
 */
export interface CompositeCache {
  readonly parentCacheKey: string;
  /** Persist a member's bytes. `ttlSec` `-1` (default) = inherit cache default. */
  write(memberId: string, data: ArrayBuffer | Uint8Array, ttlSec?: number): Promise<void>;
  /** Member bytes, or `null` if unknown / not fully present. */
  read(memberId: string): Promise<ArrayBuffer | null>;
  has(memberId: string): Promise<boolean>;
  list(): Promise<CompositeMemberInfo[]>;
  evict(memberId: string): Promise<void>;

  // ── Layer-1 offset chunks ──────────────────────────────────────────
  // Low-level, offset-addressed mirror of the web `cache.composite(parent)`
  // Layer-1 surface. Unlike id-addressed members (offsets auto-allocated), the
  // caller chooses byte offsets - useful for tiled assets / model shards / any
  // "one entry, many offset-addressed chunks" layout. Bytes cross the bridge
  // (base64 on old arch); for HLS/DASH prefer the members / VideoMemberStore
  // control-plane so bytes stay native-side.

  /** Write `data` at a caller-chosen byte `offset` (`[offset, offset+len)`). */
  writeChunk(offset: number, data: ArrayBuffer | Uint8Array): Promise<void>;
  /** Non-blocking present-or-`null` read of `[offset, offset+length)`. */
  readChunk(offset: number, length: number): Promise<ArrayBuffer | null>;
  /** Cached byte ranges (`[fromBytes, toBytes)`) under the parent key. */
  ranges(): Promise<ByteRange[]>;
  /** Drop the bytes in `[offset, offset+length)`. */
  evictChunk(offset: number, length: number): Promise<void>;
}

/**
 * What a cached request is - drives per-class TTL on a
 * {@link VideoMemberStore}. Mirrors C++ `mediacache::MemberKind`, Swift
 * `MemberKind`, and Kotlin `MemberKind`.
 */
export type MemberKind = 'manifest' | 'segment' | 'key';

/**
 * Configuration for a per-video member store ({@link MediaCache.createVideoMemberStore}).
 * Mirrors the cross-platform `VideoMemberStoreConfig` (C++ / Swift / Kotlin).
 * Any TTL left `undefined` inherits the cache default; an omitted
 * `resolveSignedUrl` inherits the cache-level resolver (passed to `create`).
 */
export interface VideoMemberStoreConfig {
  /** Fetch strategy for member reads/fetches. Default: `'cache-first'`. */
  strategy?: StrategyOption;
  /** TTL (s) for the master manifest member; omitted = cache default. */
  manifestTtl?: number;
  /** TTL (s) for media segment members; omitted = cache default. */
  segmentTtl?: number;
  /** TTL (s) for key/license members; omitted = cache default. */
  keyTtl?: number;
  /** Extra headers sent with every member fetch. */
  headers?: Record<string, string>;
  /** Include query-string params in the derived member id. Default: true. */
  includeQueryString?: boolean;
  /**
   * Explicit composite parent identity (the "cache key"). Omitted → derive the
   * parent key from the first manifest/segment URL (legacy). Set → group
   * distinct manifest/segment URLs under one video entry while the URLs are
   * still used for fetches + member ids. Mirrors `GetOptions.cacheKey`.
   */
  cacheKey?: string;
  /**
   * Adaptive members are always chunk-stored - the manifest has already split
   * them into separate objects - so only the eviction unit is a choice here.
   * Omitted inherits the cache-level `videoEvictionMode`.
   */
  videoEvictionMode?: VideoShape;
  /** Chunk unit in bytes; omitted/0 inherits the cache-level value. */
  chunkSizeBytes?: number;
  /** Manifest format (`'hls'` | `'dash'` | `''`), informational. */
  format?: string;
  // ── Parent-entry request defaults (mirror CacheRequestOptions) ───────
  // Applied to the single parent cache entry the first time a member lands, so
  // the video obeys the same TTL / tag / pin / priority / retry / credentials
  // rules as `get`. Same 3-tier inheritance (per-call > entry > cache config).
  /** Parent-entry TTL (s); omitted = inherit the cache default. */
  ttl?: number;
  /** Tags stamped on the parent entry. */
  tags?: string[];
  /** Pin the parent entry - survives eviction sweeps (offline downloads). */
  pinned?: boolean;
  /** Download priority for the parent entry; omitted = inherit. */
  priority?: DownloadPriority;
  /** Credentials mode; omitted = inherit. */
  credentials?: 'include' | 'omit' | 'same-origin';
  /** Content version stamp on the parent entry (web `version`); omitted = unset. */
  version?: string;
  /** Ignore server cache-control headers; omitted = inherit. */
  ignoreServerHeaders?: boolean;
  /** Per-video retry override; omitted = inherit the cache policy. */
  retry?: RetryConfig;
  /** Member-fetch transport timeouts; unset fields inherit `NativeMediaCacheConfig.timeouts`. */
  timeouts?: TransportTimeouts;
  /**
   * Resolve a fresh signed URL for a member's logical key. Unlike `get()`'s
   * resolver (which resolves in JS *before* the native fetch), this resolver
   * is driven **from native**: the native member store owns the signed-URL
   * lifecycle (reuse-until-expiry, sidecar persistence, one re-sign on a
   * 401/403) and calls back into JS for a fresh signature only when needed,
   * via a bridge round-trip. Inherits the cache-level resolver when omitted.
   */
  resolveSignedUrl?: SignedUrlResolver;
}

/**
 * Stateful per-video member store - the RN mirror of the C++/Swift/Kotlin
 * `VideoMemberStore` (and the web `VideoMemberStore`). One per video: it
 * captures the parent key from the first manifest/segment request and
 * serves / writes every other request as a **member** under a single
 * composite entry, so a section warmed by `get({range})` and a section
 * played by the player share storage and replay offline.
 *
 * Built on the native Phase-2 primitives (composite member bytes +
 * signed-URL session). The native side owns the network fetch and the
 * signed-URL lifecycle; JS only supplies fresh signatures on demand
 * through the `resolveSignedUrl` callback bridge.
 *
 * Release with {@link close} before the owning {@link MediaCache} - it
 * borrows the cache's storage + HTTP client and unregisters the
 * resolver listener.
 */
export interface VideoMemberStore {
  /**
   * Note a request so the parent key / master manifest can be established.
   * The first manifest seen becomes the master (its bytes → `"manifest"`);
   * the parent key is taken from the first request of any kind.
   */
  note(url: string, isManifest?: boolean): Promise<void>;
  /** Resolved parent key (empty string until the first note/fetch). */
  getParentCacheKey(): Promise<string>;
  /** Member id for `url` (+ optional half-open `[fromBytes,toBytes)` byte range). */
  memberId(url: string, range?: ByteRange): Promise<string>;
  /** Cache read honouring strategy; `null` on miss / network-first|only gate. */
  read(url: string, range?: ByteRange): Promise<ArrayBuffer | null>;
  /** Persist a member (no-op for cache-only strategy). */
  write(
    url: string,
    data: ArrayBuffer | Uint8Array,
    kind?: MemberKind,
    range?: ByteRange,
  ): Promise<void>;
  /**
   * Read-or-fetch a member honouring strategy. Fetches over the network on a
   * miss (re-signing + retrying once on a 401/403, writing fetched bytes
   * back). Rejects on a cache-only miss / network error.
   */
  fetchThrough(url: string, kind?: MemberKind, range?: ByteRange): Promise<ArrayBuffer>;
  /**
   * Warm a time SECTION of an HLS/DASH video into this store's single composite
   * entry - the native control-plane. Bytes NEVER cross the bridge: native
   * parses the manifest, picks a rendition per `bitrate` (default `'highest'`),
   * windows its segments to `[fromSeconds, toSeconds)` (omit both, or pass
   * `toSeconds <= fromSeconds`, to warm the whole video) and fetch-throughs the init/map
   * + distinct keys + windowed segments as members. A later native player /
   * `get({ range })` on the same video reuses them. Returns the per-class member
   * tallies. Best-effort: a single failed segment is counted in `membersFailed`,
   * not fatal.
   *
   * `bitrate` is the same string form as {@link StreamingSessionOptions.bitrate}:
   * `'highest'` (default) / `'lowest'` / `'auto'`, or a bits/sec cap
   * (`'2500000'`/`'2500k'`/`'2.5M'`).
   */
  warmSection(
    manifestUrl: string,
    fromSeconds?: number,
    toSeconds?: number,
    bitrate?: string,
  ): Promise<{ membersWarmed: number; membersFailed: number }>;
  /**
   * Mint the network fetch URL via the resolver (reuse-until-expiry). Returns
   * `url` unchanged when no resolver is configured. `forceRefresh`
   * re-resolves after an auth failure.
   */
  signUrl(url: string, forceRefresh?: boolean): Promise<string>;
  /** Drop any cached signed URL for `url` so the next sign re-resolves. */
  invalidateSignedUrl(url: string): Promise<void>;
  /**
   * Release the native store and unregister the resolver listener. Call
   * before disposing the owning cache. Idempotent.
   */
  close(): Promise<void>;
}

/**
 * Payload for the `<StreamingVideo>` / `<CachedVideo>` `onCacheProgress` push
 * event - **cache** progress (cached bytes / percent / byte ranges), distinct
 * from the `onProgress` prop which reports **playback** position. Mirrors the
 * web `cacheProgress` event so a cross-platform buffer bar can be driven the
 * same way on both web and native.
 */
export interface VideoCacheProgressEvent {
  cachedBytes: number;
  totalSize: number;
  /** Cached percentage (0–100). */
  percent: number;
  ranges: ByteRange[];
}

export interface SyncResult {
  orphanedEntries: number;
  orphanedFiles: number;
  removedFiles: number;
  /** Entries whose recorded accounting was corrected to match the bytes on disk. */
  repairedEntries: number;
}

/**
 * Why an entry can't be revalidated: it doesn't hold one whole file.
 *
 * - `member` - a chunk or segment of a parent entry;
 * - `video` - a progressive video parent or segmented storage;
 * - `composite` - an HLS/DASH or byte-range composite parent;
 * - `partial` - any other entry that isn't complete.
 */
export type RevalidateUnsupportedReason = 'member' | 'video' | 'composite' | 'partial';

/**
 * What a revalidation found. Never thrown: a failed revalidation leaves the
 * cached copy in place, so it is an answer rather than an exception.
 *
 * `entry` is read back after the refetch, so it is `null` if the entry went in
 * between. `errorCode` is the stable code when there is one - `ENTRY_NOT_FOUND`,
 * `NO_SOURCE_URL` (stored with `put()` and no URL) or `REQUEST_SUPPRESSED`.
 */
export type RevalidateResult =
  | { status: 'updated' | 'not-modified'; cacheKey: string; entry: CacheEntry | null }
  | { status: 'failed'; cacheKey: string; error: Error; errorCode?: string }
  | { status: 'unsupported'; cacheKey: string; reason: RevalidateUnsupportedReason };

/** The bridge's answer to `revalidate`, before the entry is read back. */
export interface NativeRevalidateResult {
  status: 'updated' | 'not-modified' | 'failed' | 'unsupported';
  cacheKey: string;
  error?: string;
  errorCode?: string;
  reason?: RevalidateUnsupportedReason;
}

export interface CacheEvent {
  type: EventType;
  cacheKey: string;
  /**
   * The entry's size - except on `downloadProgress`, where it carries
   * {@link bytesReceived}, as the shared `MediaCache` contract defines it.
   */
  sizeBytes: number;
  percent: number;
  /**
   * Bytes received so far for the in-flight download. Populated for
   * `downloadProgress`; zero on every other event type. Mirrors the
   * field on the canonical JS `CacheEvent` (`js/core`)
   * and the C++ `mediacache::CacheEvent`. Carried over the bridge so
   * `Handle.on(...)` and its throttler can byte-delta gate without a
   * second round-trip.
   */
  bytesReceived?: number;
  /**
   * Total bytes expected for the download (from `Content-Length`). Absent
   * while the server hasn't advertised a size, as on the JS engine.
   */
  totalBytes?: number;
  /**
   * Merged cached byte ranges at emit time. Populated only on `cacheProgress`
   * events whose bridge attaches them (payload-driven buffer bar with no
   * `getBufferedRanges` round-trip); empty / undefined on every other event.
   * Mirrors the C++ `mediacache::CacheEvent.ranges` and the web `cacheProgress`
   * `ranges` payload.
   */
  ranges?: ByteRange[];
  /**
   * Why, where the core has something to say: the failure message on
   * `downloadFailed` / `error`, the failure discriminant on the negative-cache
   * events (`fetchSuppressed`, `failureRemembered`, `failureCleared`), the
   * cause on an eviction. Undefined elsewhere.
   */
  reason?: string;
  /**
   * {@link reason}, under the name the shared `MediaCache` contract uses. The
   * JS engine fills it the same way, so a portable subscriber reads one field
   * on both engines.
   */
  error?: string;
  /**
   * Negative-cache payload; undefined on every other event type.
   *
   * `httpStatus` is absent for a transport failure - DNS, TCP reset, offline -
   * because there was no response to read a status from. `suppressUntil` is
   * absent while a failure is still only counting towards its status's `after`
   * threshold, so nothing is being suppressed yet.
   */
  httpStatus?: number;
  consecutiveFailures?: number;
  suppressUntil?: number;
}

/**
 * Where on the device the cache keeps its bytes.
 *
 * | | Android | iOS |
 * | --- | --- | --- |
 * | `cache` | `cacheDir` | `Library/Caches` |
 * | `files` | `noBackupFilesDir` | `Library/Application Support` |
 * | `documents` | app-specific external Documents | `Documents` |
 *
 * `cache` is the default and the honest choice: both systems reclaim it under
 * storage pressure, which is right for content that can be re-fetched. Choose
 * another when re-fetching is expensive enough to justify holding space the
 * system wants back - not merely because losing it would be inconvenient.
 *
 * Both persistent locations are excluded from backup: Android's no-backup
 * directory by construction, iOS through `isExcludedFromBackup`. Cached media
 * is re-downloadable by definition, so backing it up spends the user's iCloud
 * or Drive quota to preserve what the app can fetch again - and Apple asks
 * explicitly that it not be. Nothing here syncs to iCloud Drive in any case;
 * that needs a ubiquity container the app would have to declare.
 *
 * `documents` is the one name whose platforms are not quite equivalent: on iOS
 * it is visible in the Files app when the app sets `UIFileSharingEnabled`
 * (usually the reason to pick it), while on Android it lands on app-specific
 * external storage, which may be a removable volume.
 */
export type CacheLocation = 'cache' | 'files' | 'documents';

/**
 * What {@link NativeMediaCache.create} takes. It names things the bridge can
 * carry - a storage adapter type rather than an adapter object, a location rather
 * than a filesystem - which is why it is not the JS engine's config
 * (`docs/react-native-api-design.md` §4).
 */
export interface NativeMediaCacheConfig {
  /** Instance name - becomes a subdirectory under the resolved location. */
  name: string;
  /** Storage location on device. Default: `'cache'`. See {@link CacheLocation}. */
  location?: CacheLocation;
  /** Full filesystem base path - overrides location+name if provided. */
  basePath?: string;
  /** Maximum cache size in bytes (default: 500 MB). */
  maxSizeBytes?: number;
  /** The strategy a request uses when neither it nor its entry names one (default: `'cache-first'`). */
  strategy?: StrategyOption;
  /**
   * Configured strategy instances, so a bare type (per request, or persisted
   * on an entry) resolves to the options given here. A duplicate or
   * unregistered type is skipped with a `config.option_downgraded` warning.
   */
  strategies?: Array<StrategyDescriptor | StrategyConfig>;
  /**
   * Default TTL in seconds.
   *
   * Your explicit settings always win - server headers are only consulted
   * when no TTL is set.
   *
   * - `undefined` / `null` (default) - use server Cache-Control / Expires
   *   headers. If no headers, content lives until evicted by size/policy.
   * - `0` - expire immediately (forces revalidation every time).
   * - `> 0` - explicit TTL in seconds. Server headers are completely ignored.
   */
  ttl?: number | null;
  /**
   * Cap on concurrent in-flight downloads.
   *
   * `undefined` / `0` / `-1` (the default) means "unlimited" - the underlying
   * C++ `DownloadManager` applies an internal safety ceiling (currently 64) so
   * the worker pool stays bounded on memory-constrained devices. HTTP/2
   * multiplexes over one connection per host anyway, so the OS HTTP stack
   * throttles long before this cap is reached. Set a positive integer to
   * impose a strict app-level cap (e.g. `2` on metered connections).
   */
  maxConcurrentDownloads?: number;
  /** Cleanup interval in milliseconds (default: 3600000 = 1 hour). */
  cleanupIntervalMs?: number;
  /**
   * Emit-side coalescing for `downloadProgress` events - per-key minimum
   * interval (ms) between deliveries. Terminal (100%) always flushes. Default
   * 100. Set `0` to emit every HTTP chunk. Independent of `cacheProgress*`.
   * Mirrors the web / native config knob of the same name.
   */
  downloadProgressIntervalMs?: number;
  /**
   * Emit-side coalescing for `downloadProgress` events - minimum byte advance
   * between deliveries. Default 0 (disabled). OR-combined with the interval.
   */
  downloadProgressMinBytes?: number;
  /**
   * Emit-side coalescing for `cacheProgress` (streamed-write) events - per-key
   * minimum interval (ms) between deliveries. Default 100. Mirrors the web /
   * native `cacheProgressIntervalMs`.
   */
  cacheProgressIntervalMs?: number;
  /**
   * Emit-side coalescing for `cacheProgress` events - minimum byte advance
   * between deliveries. Default 0 (disabled).
   */
  cacheProgressMinBytes?: number;
  /**
   * How much MediaCache reports. Everything at this severity or above reaches
   * {@link logger}; the rest costs an integer comparison.
   *
   * Replaces the old `debug` flag, which was accepted and then ignored on this
   * bridge - it never reached the native core, so setting it did nothing.
   */
  logLevel?: LogLevel;
  /**
   * Where records go. Undefined routes them to the console.
   *
   * Records from the Kotlin/Swift SDKs and the C++ core underneath them arrive
   * here too, so one sink covers the whole stack. The sink itself never crosses
   * the bridge - it stays in JS, and native records are forwarded to it.
   */
  logger?: Logger;
  /**
   * Whether `trace` records cross from native into {@link logger}.
   *
   * Off because trace fires per chunk - thousands per second across concurrent
   * downloads - and each crossing lands on the single JS thread. With it off,
   * trace still reaches logcat / os_log, which is where someone debugging
   * chunk-level behaviour is already looking.
   */
  forwardTrace?: boolean;
  /**
   * Strip query strings and credentials from logged URLs. On by default: an
   * unredacted signed URL in a log aggregator is a working credential in a log
   * aggregator.
   */
  redactUrls?: boolean;
  /**
   * Unified retry policy (two-lane: HTTP + transport).
   * `undefined` uses the native defaults. See {@link RetryConfig}.
   */
  retry?: RetryConfig;
  /** Per-attempt transport timeouts. See {@link TransportTimeouts}. */
  timeouts?: TransportTimeouts;
  /**
   * Negative caching - stop re-requesting an asset that keeps failing.
   * Off until `{ enabled: true }`; see {@link NegativeCacheConfig}.
   */
  negativeCache?: NegativeCacheConfig;
  /**
   * Eviction policy - string shorthand, object, or class instance.
   *
   * String: `'lru'`, `'lfu'`, `'decay'` (default), or a custom C++ factory name.
   *
   * Object or class with parameters (`type` is **required** - the C++ factory name):
   * ```ts
   * evictionPolicy: { type: 'priority', threshold: 0.5 }
   * evictionPolicy: new PriorityEvictionPolicy({ threshold: 0.5 })
   * ```
   */
  evictionPolicy?: EvictionPolicyOption;
  /** Half-life for decay scoring in milliseconds (default: 604800000 = 7 days). */
  decayHalfLifeMs?: number;
  /** Weight given to entry size in decay scoring (default: 0). */
  sizeWeight?: number;
  /** Weight given to entry age in decay scoring (default: 0). */
  ageWeight?: number;

  /** Proactive sweep: periodically trim cache to a target percentage. */
  proactiveSweep?: {
    enabled?: boolean;
    targetPercent?: number;
    intervalHours?: number;
  };
  /** Idle cache decay: shrink cache budget during inactivity. */
  idleCacheDecay?: {
    enabled?: boolean;
    halfLifeDays?: number;
    minBudgetBytes?: number;
    sweepIntervalHours?: number;
  };
  /** Include query-string parameters in derived cache keys. Default: true. */
  includeQueryString?: boolean;
  /**
   * Stale-if-error (RFC 5861): serve EXPIRED cached bytes as a last resort
   * after a FAILED network fetch. `true` / omitted = unlimited window (the
   * default), `false` = never serve expired content, a number = only within
   * N seconds past the entry's expiry.
   */
  staleIfError?: boolean | number;
  /**
   * Largest body held in memory, in bytes (default 100 MB): a `network-only`
   * get over it fails with `BODY_TOO_LARGE`, it bounds a network-only video's
   * buffered window, and on iOS it caps the copy behind the `blob:` src of a
   * stored body with no file (a SQLite-style storage adapter). Per-request
   * `GetOptions.maxInMemoryBodyBytes` overrides it.
   */
  maxInMemoryBodyBytes?: number;
  /**
   * On-disk layout for cached entries inside the resolved cache directory.
   * - `"mirror"` (default): cacheKey path segments preserved as folders
   *    (e.g. `<dir>/cdn.example.com/team/img.png`). Matches the JS Node
   *    adapter byte-for-byte.
   * - `"flat"`: every entry shares one directory; basename becomes the
   *    file (collision-resolved with an `-<8-hex(cacheKey)>` suffix).
   * - `"hashed"`: legacy opaque shape (`<dir>/<fnv1a64-hex(cacheKey)>/<file>`).
   *
   * The `name`/`location`/`basePath` config fields decide *where the cache
   * root lives*; `layout` decides *how each entry is laid out below it*.
   */
  layout?: 'mirror' | 'flat' | 'hashed';
  /**
   * Default {@link CacheRequestOptions.naming} applied when no per-call
   * override is supplied. Defaults to `"original"` (URL basename).
   */
  naming?: 'original' | 'uuid';
  /**
   * When `true` and no explicit TTL is set, server Cache-Control / Expires
   * headers are ignored and content is cached indefinitely (Cache-Everything Mode).
   */
  ignoreServerHeaders?: boolean;
  /**
   * Whether the app's cookie store is attached to cache requests.
   *
   * On. The cache never stores a cookie itself - the platform HTTP stack does,
   * in the store the rest of the app already shares: `HTTPCookieStorage` on
   * iOS, the WebView store on Android. So a session established elsewhere (a
   * WebView login, another `fetch`) is presented by cache requests too, and a
   * `Set-Cookie` a cache request receives is stored for the next one.
   *
   * Turn it off for a cache that must never send ambient credentials. A
   * `Cookie` header you pass yourself is honoured either way and takes
   * precedence over the store.
   *
   * Native only, because this is the native backend's config. The web backend
   * says the same thing as the browser does - `credentials` on
   * `JsMediaCache.create({ … })` - where `true` here corresponds to `'include'`
   * and `false` to `'omit'`. Worth setting both when you configure both
   * backends: a cross-origin request carries no cookie without `'include'`,
   * and `'include'` in turn needs the server to answer with
   * `Access-Control-Allow-Credentials: true` and a concrete origin.
   */
  cookies?: boolean;
  /** Config-level signed URL resolver. Called when `get()` has no per-request resolver. Resolution runs in JS. */
  resolveSignedUrl?: SignedUrlResolver;
  /**
   * How a video's bytes are laid out. Omitted means "not specified", which
   * resolves to `'whole'` - one growable file - but stays distinct from an
   * explicit `'whole'` when reconciled against {@link videoEvictionMode}.
   */
  videoStorageMode?: VideoShape;
  /**
   * What unit eviction reclaims for a video. Omitted resolves to `'whole'` -
   * the whole video is one eviction candidate. `'chunk'` makes individual
   * chunks candidates, and promotes {@link videoStorageMode} to `'chunk'`
   * unless it was explicitly set to `'whole'`, in which case chunk eviction is
   * refused with a warning.
   */
  videoEvictionMode?: VideoShape;
  /** The chunk unit in bytes. Default 4 MiB. */
  chunkSizeBytes?: number;
  /**
   * Cache-level default streaming behaviour for video sessions. A per-session
   * `StreamingSessionOptions` field always wins; these apply when it is unset.
   * Mirrors the web `MediaCacheConfig.videoPrefetch`.
   */
  videoPrefetch?: VideoPrefetchConfig;
  /**
   * Native C++ cache plugins registered via `registerCachePluginFactory()`
   * in your app's native code.
   *
   * Plugin hook logic (encryption / hashing / signing / compression / …)
   * runs entirely in C++ - **no cache data ever crosses the JS bridge**
   * for plugin execution. Only the plugin's **string type name** and
   * optional **scalar config** cross the bridge once during cache
   * construction.
   *
   * String shorthand: `'my-encrypt'` - resolves to the factory named
   * `"my-encrypt"` with default (empty) config.
   *
   * Object: `{ type: 'my-encrypt', key: 42, mode: 'xor' }` - forwards
   * the scalar params to the factory.
   *
   * See README § "Cache Plugins" for how to register plugin factories
   * in your native code.
   */
  plugins?: Array<
    | string
    | { type: string; [param: string]: number | string | boolean }
  >;
  /**
   * Host-swappable raw-bytes backend selected by type name (design §11).
   * `'sqlite'` selects the bundled SQLite store; any other name resolves to a
   * backend your app registered via `registerStorageAdapterFactory()` in its own
   * native C++. Omitted = the default filesystem store. `storageAdapterConfig`
   * forwards small scalar params to the factory - **no bytes cross the bridge**;
   * `basePath` is injected natively.
   */
  storageAdapterType?: string;
  storageAdapterConfig?: Record<string, number | string | boolean>;
  /**
   * Host-swappable metadata-index backend selected by type name (design §11).
   * `'sqlite'` selects the bundled SQLite index; omitted = the default
   * filesystem index. `indexAdapterConfig` forwards scalar params to a custom
   * factory.
   */
  indexAdapterType?: string;
  indexAdapterConfig?: Record<string, number | string | boolean>;
  /**
   * Index write cadence (index-persistence design §5). Mirrors the web/C++
   * `indexPersistence` group. Omitted = coalesced write-back defaults.
   */
  indexPersistence?: IndexPersistenceConfig;
  /**
   * Cross-realm index coherence (index-persistence design §5). Mirrors the
   * web/C++ `indexCoherence` group. Omitted = off (memory-only reads).
   */
  indexCoherence?: IndexCoherenceConfig;
  /**
   * Opt-in storage-pressure eviction (storage-pressure design). When the
   * device runs low on free space, the cache evicts its least important
   * entries via the configured eviction policy - instead of the OS deleting
   * files blindly. Omitted = disabled. On Android the SDK reacts to the OS
   * low-storage broadcast and the native background poll; iOS is
   * polling-based (foreground checks + background poll + BGTask sweep).
   */
  storagePressure?: StoragePressureConfig;
  /**
   * Index sync - reconciling the index against what is actually on disk.
   * Omitted = a repair-only pass shortly after init. See {@link SyncConfig}.
   */
  sync?: SyncConfig;
}

/**
 * Index sync - reconcile the metadata index against the files on disk.
 *
 * A pass repairs accounting drift (an entry whose recorded size no longer
 * matches its bytes). Deleting anything - rows whose bytes have vanished,
 * files no cache entry claims - is opt-in via `removeOrphanedFiles`, so the
 * default-on startup pass can never lose data.
 */
export interface SyncConfig {
  /**
   * Reconcile shortly after init, off the calling thread. Default `true`.
   * Deletes nothing unless `removeOrphanedFiles` is on.
   */
  onStartup?: boolean;
  /** Reconcile on a timer as well. Default `false` (`true` if `intervalMs` is set). */
  periodic?: boolean;
  /** Timer period when `periodic`. Default 1 hour. */
  intervalMs?: number;
  /**
   * Let the automatic passes delete: rows whose bytes are gone, and files no
   * entry claims. Default `false` - a rolled-back app version or a writer this
   * process cannot see would otherwise have its files swept away.
   */
  removeOrphanedFiles?: boolean;
}

/**
 * Index write cadence - when in-memory index mutations reach the backing
 * store. `mode: 'auto'` (default) resolves to coalesced; `'through'` writes
 * every mutation's record immediately (O(1) per key on every native backend).
 */
export interface IndexPersistenceConfig {
  mode?: 'auto' | 'coalesced' | 'through';
  /** Coalesce window in ms before a write-back fires. Default 100. */
  debounceMs?: number;
  /** Cap so a steady write stream still flushes at least this often. Default 1000. */
  maxDelayMs?: number;
  /** Flush after this many pending changes regardless of the timer. Default 256. */
  maxBatch?: number;
}

/**
 * Cross-realm index coherence - for sharing one backing index across
 * processes (app + extension). `shared` marks this holder as a secondary
 * realm: implies `readThrough` and turns local periodic sweeps OFF (the
 * designated eviction owner uses `readThrough: true` WITHOUT `shared`).
 * `staleMs` gates re-read frequency (0 = every read).
 */
export interface IndexCoherenceConfig {
  shared?: boolean;
  readThrough?: boolean;
  staleMs?: number;
}

/**
 * Opt-in storage-pressure eviction. Disabled unless `enabled: true`.
 */
export interface StoragePressureConfig {
  enabled?: boolean;
  /** React when device free space drops below this. Default 1 GiB. */
  thresholdBytes?: number;
  /** Evict until the device has at least this much free. Default 2 GiB. */
  targetFreeBytes?: number;
  /** Never shrink the cache below this. Default 10 MiB. */
  minBudgetBytes?: number;
  /**
   * Per-round eviction cap: `'gentle'` (25% of the cache), `'moderate'`
   * (50%, default), `'aggressive'` (everything above `minBudgetBytes`).
   */
  aggressiveness?: 'gentle' | 'moderate' | 'aggressive';
  /** At most one eviction round per this many ms. Default 60000. */
  cooldownMs?: number;
}

/**
 * The vocabulary shared by both video knobs - `videoStorageMode` ("how are the
 * bytes laid out?") and `videoEvictionMode` ("what unit does eviction
 * reclaim?"), at cache level and per item. Mirrors the cross-platform
 * `VideoShape` (JS core / Swift / Kotlin / C++).
 */
export type VideoShape = 'whole' | 'chunk';

/**
 * Cache-level default streaming behaviour, applied when the matching
 * `StreamingSessionOptions` field is left unset. Mirrors the web
 * `MediaCacheConfig.videoPrefetch`.
 */
export interface VideoPrefetchConfig {
  /** Default sequential head-first (`'progressive'`) vs whole-file (`'full'`). Default: `'progressive'`. */
  downloadMode?: 'progressive' | 'full';
  /** One-shot head warm in bytes. `0` = none. Wins over `prefetchSeconds`. */
  prefetchBytes?: number;
  /** One-shot head warm in seconds. `0` = none. Ignored when `prefetchBytes` > 0. */
  prefetchSeconds?: number;
  /** Sliding window kept buffered AHEAD of the playhead, in SECONDS. `0` = native default (10s). */
  fetchAheadSeconds?: number;
}

export interface VideoSource {
  uri: string;
  type?: string;
  headers?: Record<string, string>;
}

export type DownloadMode = 'progressive' | 'full';

export interface StreamingSessionInfo {
  sessionId: number;
  cacheKey: string;
}

/**
 * Handle returned by {@link NativeMediaCache.stream} - the native counterpart
 * of the web `cache.stream()` `StreamHandle`. Wraps a live streaming session:
 * inspect what's cached ({@link getBufferedRanges}/{@link getTotalSize}),
 * extend the warm ({@link requestRange}), back off ({@link stopDownloads},
 * progressive mode), and tear down ({@link destroy}). Unlike web there is no
 * `attach(video)` - the native video components own playback and resume from
 * this session's cached bytes.
 */
export interface StreamHandle {
  readonly sessionId: number;
  readonly cacheKey: string;
  getBufferedRanges(): Promise<ByteRange[]>;
  getTotalSize(): Promise<number>;
  requestRange(start: number, end: number): void;
  /**
   * The player has enough buffered: stop the session's active downloads
   * (progressive mode). The session stays open; {@link destroy} ends it.
   */
  stopDownloads(): void;
  /** Tear the stream down and release the session. */
  destroy(): Promise<void>;
}

/**
 * Per-request options for {@link MediaCache.createStreamingSession} - the same
 * `GetOptions` set used by `get()` (strategy/ttl/tags/headers/priority/retry/
 * pinned/resolveSignedUrl/...), making the streamed video a first-class cache
 * entry, plus the per-call video shape.
 */
export interface StreamingSessionOptions extends GetOptions {
  /**
   * Sequential head-first (`'progressive'`) vs whole-file (`'full'`) download.
   * Defaults to `'progressive'`. Mirrors web `StreamOptions.downloadMode`.
   */
  downloadMode?: DownloadMode;
  /**
   * Sliding fetch-ahead window kept buffered AHEAD of the playhead, in
   * **seconds**. Distinct from the one-shot head warm
   * `prefetchBytes`/`prefetchSeconds`. Omitted = platform default (10s).
   * Mirrors web `StreamOptions.fetchAheadSeconds`.
   */
  fetchAheadSeconds?: number;
  /**
   * Initial head-prefetch warmed at session creation, mirroring web
   * `cache.stream()`'s `prefetchBytes`/`prefetchSeconds`. Omitted/0 = no
   * per-session prefetch → fall back to the cache-level video prefetch
   * defaults. Explicit `prefetchBytes` wins over `prefetchSeconds`; seconds
   * are resolved natively (probe + moov) so they work even on a cold cache.
   */
  prefetchBytes?: number;
  prefetchSeconds?: number;
  /**
   * Per-session override of the cache-level video shape. Omitted inherits.
   * See {@link NativeMediaCacheConfig.videoStorageMode} /
   * {@link NativeMediaCacheConfig.videoEvictionMode} for how the two reconcile;
   * storage has to be decided here because it is frozen at the first write.
   */
  videoStorageMode?: VideoShape;
  videoEvictionMode?: VideoShape;
  /** Per-session chunk unit in bytes. Omitted/0 inherits the cache-level value. */
  chunkSizeBytes?: number;
  /**
   * Rendition / bitrate selection for adaptive (HLS/DASH) sources - caps player
   * ABR (ExoPlayer `setMaxVideoBitrate` / AVPlayer `preferredPeakBitRate`).
   * `'highest'`/`'auto'` (default) = uncapped; `'lowest'`; or a bits/sec cap
   * (`'2500000'`/`'2500k'`/`'2.5M'`). No-op for a progressive source. Mirrors web
   * `StreamOptions.bitrate`.
   */
  bitrate?: string;
}

/** Serialized config passed to the native create() call. */
export interface NativeCreateConfig {
  name: string;
  location: string;
  basePath?: string;
  maxSizeBytes: number;
  /** The type alone, or `{ type, ...scalarOptions }` when it has options. */
  strategy: string | { type: string; [option: string]: number | string | boolean };
  /** Omitted when empty. */
  strategies?: Array<{ type: string; [option: string]: number | string | boolean }>;
  ttl: number;
  maxConcurrentDownloads: number;
  cleanupIntervalMs: number;
  downloadProgressIntervalMs: number;
  downloadProgressMinBytes: number;
  cacheProgressIntervalMs: number;
  cacheProgressMinBytes: number;
  /** Level name (`'warn'`, `'debug'`, …) - what the shared C++ parser reads. */
  logLevel: string;
  redactUrls: boolean;
  /**
   * Whether native should push its records back over the bridge. False when no
   * JS sink is installed, in which case the native half writes to logcat /
   * os_log and nothing crosses.
   */
  forwardLogs: boolean;
  forwardTrace: boolean;
  /**
   * JSON-serialised {@link RetryConfig}. `null` / undefined = native defaults.
   * Keeps the bridge payload small and lets the native core own the parse step.
   */
  retryConfigJson: string | null;
  /** Omitted when unset, so the native defaults apply. */
  timeouts?: TransportTimeouts;
  /**
   * JSON-serialised {@link NegativeCacheConfig}. `null` / undefined = disabled,
   * which is the default. Same convention as {@link retryConfigJson}.
   */
  negativeCacheJson: string | null;
  evictionPolicy: string | { type: string; [param: string]: number | string | boolean };
  decayHalfLifeMs: number;
  sizeWeight: number;
  ageWeight: number;
  proactiveSweepEnabled: boolean;
  proactiveSweepTargetPct: number;
  proactiveSweepIntervalHours: number;
  idleDecayEnabled: boolean;
  idleDecayHalfLifeDays: number;
  idleDecayMinBudgetBytes: number;
  idleDecaySweepIntervalHours: number;
  includeQueryString: boolean;
  /**
   * Stale-if-error window, C-ABI encoded: `-1` = unlimited (default),
   * `0` = never, `>0` = seconds past expiry.
   */
  staleIfError: number;
  /** Largest body held in memory, in bytes; `0` = the native default (100 MB). */
  maxInMemoryBodyBytes: number;
  /** Storage layout - string form of `NativeMediaCacheConfig.layout`. */
  layout: 'mirror' | 'flat' | 'hashed';
  /** Cache-level default naming strategy. */
  naming: 'original' | 'uuid';
  ignoreServerHeaders: boolean;
  /** Whether the native HTTP client takes part in the app's cookie store. */
  cookies: boolean;
  /**
   * Video shape. `null` is "unset", which the native side keeps distinct from
   * an explicit `'whole'`: only an explicit one refuses chunk eviction, an
   * unset one is promoted to `'chunk'` to honour it.
   */
  videoStorageMode: VideoShape | null;
  videoEvictionMode: VideoShape | null;
  chunkSizeBytes: number;
  videoPrefetchBytes: number;
  videoPrefetchSeconds: number;
  videoFetchAheadSeconds: number;
  videoDownloadMode: string;
  /** Plugins, serialized as an array of `{ type, ...scalarParams }` objects.
   *  Only string factory names + scalar config values cross the bridge. */
  plugins: Array<{ type: string; [param: string]: number | string | boolean }>;
  /** Pluggable storage/index backends (design §11). Type names select a native
   *  factory ('sqlite' or an app-registered C++ type); the *ConfigJson is a JSON
   *  object string of scalar params (null when none). Only a name + scalars
   *  cross the bridge - never bytes. */
  storageAdapterType: string | null;
  storageAdapterConfigJson: string | null;
  indexAdapterType: string | null;
  indexAdapterConfigJson: string | null;
  /** Index write cadence (canonical JSON shape parsed natively). Null = defaults. */
  indexPersistence: {
    mode: string;
    debounceMs: number;
    maxDelayMs: number;
    maxBatch: number;
  } | null;
  /** Cross-realm index coherence (canonical JSON shape). Null = off. */
  indexCoherence: {
    shared: boolean;
    readThrough: boolean;
    staleMs: number;
  } | null;
  /** Storage-pressure eviction (canonical JSON shape). Null = disabled. */
  storagePressure: {
    enabled: boolean;
    thresholdBytes: number;
    targetFreeBytes: number;
    minBudgetBytes: number;
    aggressiveness: string;
    cooldownMs: number;
  } | null;
  /**
   * Index sync (canonical JSON shape). Never null, unlike the groups above:
   * its defaults are "do something", so the resolved values always cross.
   */
  sync: {
    onStartup: boolean;
    periodic: boolean;
    intervalMs: number;
    removeOrphanedFiles: boolean;
  };
}

/**
 * Low-level NativeModule / TurboModule bridge contract - the module registered
 * as `MediaCacheNative`, not the {@link NativeMediaCache} class over it.
 * All methods take an instanceId as the first argument to identify which
 * cache instance to operate on.
 *
 * Every method that previously blocked the JS thread is now Promise-based.
 * Fire-and-forget commands remain void.
 */
export interface MediaCacheNativeModule {
  create(config: NativeCreateConfig): Promise<number>;
  destroy(instanceId: number): Promise<void>;

  /**
   * Installs the JSI fast path for `CachedMedia` body methods. Synchronous;
   * may be absent on old-arch / pre-3.x builds, in which case JS body methods
   * fall back to `fetch(src)`. See {@link tryInstallJSI}.
   */
  installJSI?: () => boolean;

  /**
   * Bridge fallback for body-method reads when JSI isn't available.
   * Returns the cached entry's bytes as a base64 string. Optional because
   * older native module builds (or non-RN test mocks) may not implement it.
   * See {@link readCachedBytes} for the priority chain.
   */
  readBytes?: (instanceId: number, cacheKey: string) => Promise<string>;

  /** Bridge fallback for a held body (base64); see {@link HeldBodyReply}. */
  readHeldBody?: (token: string) => Promise<string>;
  /** Frees every held body handed out for `cacheKey`. */
  releaseHeldBodies?: (instanceId: number, cacheKey: string) => void;
  /** Frees the one held body under `token`. */
  releaseHeldBody?: (token: string) => void;

  get(instanceId: number, url: string, options: Record<string, unknown>): Promise<HeldBodyReply | null>;
  /**
   * Insert a fully-formed blob into the cache. `dataBase64` is the raw
   * bytes encoded as base64 - keeping the bridge payload language-neutral
   * across new arch (TurboModule) and old arch (legacy bridge). `url` may
   * be null for URL-less puts (in which case `options.cacheKey` is
   * required). Returns the canonical cache key on success.
   */
  put(
    instanceId: number,
    url: string | null,
    dataBase64: string,
    options: Record<string, unknown>,
  ): Promise<string>;
  /**
   * File-install variant of {@link put}. Adopts an existing on-disk file
   * at `srcPath` rather than transferring bytes across the bridge. Native
   * either renames the file into the cache (`move = true`; `rename(2)`,
   * atomic on same FS, copy + unlink across FS) or copies it.
   */
  putFromPath(
    instanceId: number,
    url: string | null,
    srcPath: string,
    move: boolean,
    options: Record<string, unknown>,
  ): Promise<string>;
  has(instanceId: number, cacheKey: string): Promise<boolean>;
  invalidate(instanceId: number, cacheKey: string, soft: boolean): Promise<void>;
  revalidate(instanceId: number, cacheKey: string, force: boolean): Promise<NativeRevalidateResult>;
  pin(instanceId: number, cacheKey: string): Promise<void>;
  unpin(instanceId: number, cacheKey: string): Promise<void>;
  /** Flush coalesced index changes to the backing store now (§5.6). */
  flushIndex(instanceId: number): Promise<void>;
  /**
   * Push a storage-pressure check. `deviceFreeBytes < 0` = let the native
   * layer measure free space itself; `signalled` = the host has its own
   * authoritative low-storage signal (bypasses the threshold gate). Returns
   * bytes evicted (0 unless `storagePressure.enabled`).
   */
  checkStoragePressure(
    instanceId: number,
    deviceFreeBytes: number,
    signalled: boolean,
  ): Promise<number>;
  invalidateMany(instanceId: number, cacheKeys: string[], soft: boolean): Promise<number>;
  invalidateByTag(instanceId: number, tag: string, soft: boolean): Promise<number>;
  clear(instanceId: number): Promise<void>;
  stats(instanceId: number): Promise<CacheStats>;
  metrics(instanceId: number): Promise<CacheMetrics>;
  resetMetrics(instanceId: number): Promise<void>;
  listAll(instanceId: number): Promise<CacheEntry[]>;
  getEntry(instanceId: number, cacheKey: string): Promise<CacheEntry | null>;
  /** {@link getEntry}, blocking: the entry as JSON, `"null"` when absent. */
  getEntrySync(instanceId: number, cacheKey: string): string;
  getFailure(instanceId: number, urlOrCacheKey: string): Promise<FailureRecord | null>;
  clearFailure(instanceId: number, urlOrCacheKey: string): Promise<boolean>;
  clearFailures(instanceId: number): Promise<number>;
  listChunks(instanceId: number, cacheKey: string): Promise<CacheEntry[]>;
  setVideoEvictionMode(instanceId: number, cacheKey: string, mode: string): Promise<boolean>;
  /**
   * `removeOrphans` is three-state because the bridge cannot carry `undefined`:
   * negative = "unspecified, use the configured policy", 0 = false, 1 = true.
   */
  sync(instanceId: number, removeOrphans: number): Promise<SyncResult>;
  cancelDownload(instanceId: number, cacheKey: string): Promise<void>;
  /**
   * Withdraw one caller's interest - the `requestId` its `get` carried - so the
   * download stops only if nobody else is waiting on it. Optional in the runtime
   * type so older native modules without the symbol don't trip a hard crash:
   * `Handle.cancel` falls back to `cancelDownload` when it is missing, which is
   * the pre-refcount behaviour.
   */
  cancelDownloadRequest?(instanceId: number, cacheKey: string, requestId: number): Promise<void>;
  cancelAllDownloads(instanceId: number): Promise<void>;
  /**
   * Reprioritise an in-flight download (added with the unified
   * `Handle` API). No-op if the key has no in-flight download.
   * Optional in the runtime type so older native modules without
   * the symbol don't trip a hard crash - the JS `Handle.setPriority`
   * silently no-ops when this is missing.
   */
  setPriority?(instanceId: number, cacheKey: string, priority: number): Promise<void>;
  /**
   * Resolve the cache key for `(url, options)` *without* dispatching
   * a fetch. Optional for the same reason as `setPriority` - JS falls
   * back to URL-as-key when the bridge is older than the Handle API.
   */
  resolveCacheKey?(instanceId: number, url: string, options: Record<string, unknown>): Promise<string>;
  createVideoSource(instanceId: number, cacheKey: string, url: string): Promise<VideoSource>;
  on(instanceId: number, eventType: number): Promise<number>;
  /**
   * As {@link on}, but scoped to one cache `cacheKey` - the C++ core's per-key
   * listener index (`EventEmitter::onForCacheKey`), which Swift and Kotlin have
   * always used and this bridge did not.
   *
   * What this buys is producer gating, not cheaper delivery. The core checks
   * `hasListenersFor(type, cacheKey)` before computing an event, so a cache-wide
   * subscription satisfies it for *every* key: one `downloadProgress`
   * subscriber made every concurrent download produce and ship progress, all
   * discarded by the key filter on this side. Scoped to a key, the rest do no
   * work and cross no bridge.
   *
   * Optional - older native binaries lack it, and `MediaCache` falls back to
   * {@link on} with the same JS-side key filter.
   */
  onForCacheKey?(instanceId: number, eventType: number, cacheKey: string): Promise<number>;
  removeListener(instanceId: number, id: number): void;

  /**
   * Retune the *producer* cadence of a progress event stream (design §10).
   * `kind` selects the stream (`0` = downloadProgress, `1` = cacheProgress),
   * `cacheKey` is the cache key or `"*"` for a global floor, `intervalMs` is the
   * resolved emit interval and `minBytes` the resolved byte-advance (`-1`
   * inherits the configured default). Fire-and-forget. Optional so older native
   * module builds (without cadence support) degrade gracefully - the JS layer
   * calls it through `?.` and the per-subscriber JS throttle still applies.
   */
  setProgressCadence?(instanceId: number, kind: number, cacheKey: string, intervalMs: number, minBytes: number): void;
  /** Remove a cadence override set via {@link setProgressCadence}; relaxes to the default. */
  clearProgressCadence?(instanceId: number, kind: number, cacheKey: string): void;

  createStreamingSession(instanceId: number, cacheKey: string, url: string, downloadMode: number, cacheStrategy: string): Promise<number>;
  createStreamingSessionWithOptions(instanceId: number, cacheKey: string, url: string, downloadMode: number, options: Record<string, unknown>): Promise<number>;
  /**
   * Feed-style stream prefetch (native analogue of web `cache.stream()` without
   * `attach()`): registers `cacheKey` as a first-class entry and warms just its head,
   * then forgets it - no session handle is returned. Optional so older native
   * modules without the symbol degrade gracefully.
   */
  prefetchStream?(instanceId: number, cacheKey: string, url: string, bytes: number, seconds: number, options: Record<string, unknown>): Promise<void>;
  destroyStreamingSession(instanceId: number, sessionId: number): Promise<void>;
  getBufferedRanges(instanceId: number, cacheKey: string): Promise<ByteRange[]>;
  getTotalSize(instanceId: number, cacheKey: string): Promise<number>;
  requestRange(instanceId: number, sessionId: number, start: number, end: number): void;
  sessionPlayerIdle(instanceId: number, sessionId: number): void;

  // ── Byte-range read + composite members (base64 bridge fallback path) ──
  // Optional so older native modules without the symbols degrade gracefully;
  // the new-arch JSI host fns (`__mc_readRange` / `__mc_compositeReadMember` /
  // `__mc_compositeWriteMember`) are the zero-copy fast path checked first.

  /** Base64 bytes of `[fromBytes,toBytes)` from `cacheKey`, or `""` when not fully present. */
  readRange?(instanceId: number, cacheKey: string, start: number, end: number): Promise<string>;
  compositeWriteMember?(
    instanceId: number,
    parentCacheKey: string,
    memberId: string,
    dataBase64: string,
    ttlSec: number,
  ): Promise<void>;
  /** Base64 member bytes, or `""` when unknown / not fully present. */
  compositeReadMember?(instanceId: number, parentCacheKey: string, memberId: string): Promise<string>;
  compositeHasMember?(instanceId: number, parentCacheKey: string, memberId: string): Promise<boolean>;
  compositeListMembers?(instanceId: number, parentCacheKey: string): Promise<CompositeMemberInfo[]>;
  compositeEvictMember?(instanceId: number, parentCacheKey: string, memberId: string): Promise<void>;
  // Layer-1 offset chunks. Optional so older native modules degrade gracefully.
  compositeWriteChunk?(instanceId: number, cacheKey: string, offset: number, dataBase64: string): Promise<void>;
  /** Base64 bytes of `[offset, offset+length)`, or `""` when not fully present. */
  compositeReadChunk?(instanceId: number, cacheKey: string, offset: number, length: number): Promise<string>;
  /** Flat `[start0, end0, start1, end1, …]` of cached byte ranges. */
  compositeGetRanges?(instanceId: number, cacheKey: string): Promise<number[]>;
  compositeEvictChunk?(instanceId: number, cacheKey: string, offset: number, length: number): Promise<void>;

  // ── Per-video member store (stateful native handle) ──
  // Optional so older native modules without the symbols degrade gracefully.
  // `config.hasResolver` tells native to install the native→JS signed-URL
  // resolver round-trip (emits a `MediaCacheSignedUrlRequest` event keyed by
  // `{instanceId, storeId, requestId}`; JS replies via `resolveSignedUrlReply`
  // / `resolveSignedUrlReplyError`). All binary payloads cross as base64.

  /** Create a native member store; resolves with its `storeId`. */
  createVideoMemberStore?(instanceId: number, config: Record<string, unknown>): Promise<number>;
  destroyVideoMemberStore?(instanceId: number, storeId: number): Promise<void>;
  videoMemberNote?(instanceId: number, storeId: number, url: string, isManifest: boolean): Promise<void>;
  videoMemberParentCacheKey?(instanceId: number, storeId: number): Promise<string>;
  /** `fromBytes`/`toBytes` of `-1` mean "no range". */
  videoMemberMemberId?(instanceId: number, storeId: number, url: string, fromBytes: number, toBytes: number): Promise<string>;
  /** Base64 member bytes, or `""` on miss / strategy gate. */
  videoMemberRead?(instanceId: number, storeId: number, url: string, fromBytes: number, toBytes: number): Promise<string>;
  videoMemberWrite?(instanceId: number, storeId: number, url: string, dataBase64: string, kind: number, fromBytes: number, toBytes: number): Promise<void>;
  /** Base64 fetched/served member bytes. Rejects on cache-only miss / net error. */
  videoMemberFetchThrough?(instanceId: number, storeId: number, url: string, kind: number, fromBytes: number, toBytes: number): Promise<string>;
  videoMemberSignUrl?(instanceId: number, storeId: number, url: string, forceRefresh: boolean): Promise<string>;
  videoMemberInvalidateSignedUrl?(instanceId: number, storeId: number, url: string): Promise<void>;
  /** Warm a section of an HLS/DASH video natively; bytes never cross the bridge. */
  warmVideoSection?(
    instanceId: number,
    storeId: number,
    manifestUrl: string,
    fromSeconds: number,
    toSeconds: number,
    variantPreference: number,
    maxBitrate: number,
  ): Promise<{ membersWarmed: number; membersFailed: number }>;

  // Signed-URL resolver round-trip replies (native waits on these).
  resolveSignedUrlReply?(instanceId: number, requestId: number, url: string, expiresAtMs: number): void;
  resolveSignedUrlReplyError?(instanceId: number, requestId: number, message: string): void;

  /** Registers the cache with range-source under `name`; false when the app has no range-source. */
  registerRangeDataSource?(instanceId: number, name: string, downloadMode: string, optionsJson: string): Promise<boolean>;
  unregisterRangeDataSource?(instanceId: number, name: string): Promise<void>;
}
