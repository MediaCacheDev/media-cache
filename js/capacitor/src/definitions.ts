import type { LogLevel } from './log-vocabulary';
import type { Logger } from './logging';

export type { LogLevel, Logger };

export type CacheStrategy =
  | 'cache-first'
  | 'network-first'
  | 'stale-while-revalidate'
  | 'cache-only'
  | 'network-only';

export type DownloadPriority = 'high' | 'normal' | 'low' | 'background';

export type VideoDownloadMode = 'progressive' | 'full';

/**
 * The unit a video is stored in and reclaimed by. Shared by `videoStorageMode`
 * ("how are the bytes laid out?") and `videoEvictionMode` ("what unit does
 * eviction reclaim?"), at cache level and per item.
 *
 * - `'whole'` - one file where the platform allows it, and one eviction
 *   candidate.
 * - `'chunk'` - stored in pieces, and reclaimable a piece at a time.
 *
 * Leaving a knob undefined is not the same as setting it to `'whole'`: an
 * undefined knob is quietly adapted when something else forces the issue, a
 * chosen one is honoured or refused with a warning. Mirrors the web
 * `media-cache` `VideoShape`, Swift `VideoShape` and Kotlin `VideoShape`.
 */
export type VideoShape = 'whole' | 'chunk';

export type RetryBackoff = 'fixed' | 'exponential' | 'linear';

/**
 * Per-status-code retry override. Values sparse-merge onto the parent
 * [HttpRetryConfig]. Keyed by HTTP status code (e.g. `429`, `503`).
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
 * HTTP-lane retry policy - retries for requests that **completed** but came
 * back with a retryable HTTP error status (5xx / 408 / 429 by default,
 * per-code overrides via `perStatusCode`).
 *
 * **Disabled by default** - opt in with `enabled: true`.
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
  /** Random ±jitter as fraction of the computed delay (0..1). Default: 0.2. */
  backoffJitter?: number;
  /** Per-status overrides (only consulted when the lane is enabled). */
  perStatusCode?: Record<number, StatusCodeRetryConfig>;
}

/**
 * Transport-lane retry policy - retries for requests that **never completed**
 * (offline, DNS, TCP reset, timeout).
 *
 * **Enabled by default** with `waitForReconnect: true` and `maxRetries: 3`.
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
  /** Random ±jitter as fraction of the computed delay (0..1). Default: 0.2. */
  backoffJitter?: number;
}

/**
 * Two-lane retry policy, identical shape at the cache level
 * ([CacheConfig.retry]) and per-request ([GetOptions.retry]). See README
 * §Retry for the full design. The lanes are fully independent:
 * - `transport` - connectivity failures with optional wait-for-online.
 *   **On by default.**
 * - `http` - retryable HTTP error statuses. **Off by default.**
 *
 * Omitted fields inherit from the cache-level default via per-lane sparse
 * merge in the native layer.
 */
export interface RetryConfig {
  transport?: TransportRetryConfig;
  http?: HttpRetryConfig;
}

/** Per-status-code negative-cache behaviour. See [NegativeCacheConfig]. */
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
 * Composed with [RetryConfig] in series rather than competing with it: retry
 * decides how hard to try *within* one request, this decides when the asset may
 * be tried *again*. A suppressed request never reaches the retry machinery,
 * because no request is made.
 *
 * **Off by default** - `enabled` must be set explicitly, because suppression
 * swallows errors and in development you want to see them. Every other field
 * has a recommended default, so `{ enabled: true }` is the whole opt-in.
 */
export interface NegativeCacheConfig {
  /** Master switch. Default `false`. */
  enabled?: boolean;
  /**
   * Read existing records, i.e. actually suppress. Default `true`.
   *
   * `{ enabled: true, consult: false }` is the rollout mode: records and logs
   * every failure, suppresses nothing.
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
  /** Growth curve between `ttlSeconds` and `maxTtlSeconds`. Default `'exponential'`. */
  backoff?: RetryBackoff;
  /**
   * Honour `Retry-After` and `Cache-Control` on the *error* response.
   * Default `true` (unless `ignoreServerHeaders` is set).
   */
  honorServerHeaders?: boolean;
  /** Remember transport failures (offline, DNS, reset) too. Default `false`. */
  transport?: boolean;
  /** Per-status overrides. Same key space as [HttpRetryConfig.perStatusCode]. */
  perStatusCode?: Record<number, StatusNegativeCacheConfig>;
  /** Ceiling on remembered failures per cache, evicted least-recent-first. Default `2048`. */
  maxEntries?: number;
  /** How long a record outlives its own window before being swept, in seconds. Default `3600`. */
  retainAfterExpirySeconds?: number;
}

/**
 * What is known about an asset's failures, or `null` if nothing is.
 *
 * Suppression is invisible by construction - no request leaves, no server
 * answers - so this is how a UI explains itself: `suppressUntil` turns a dead
 * icon into "unavailable, retrying in 2 min".
 */
export interface FailureRecord {
  /** HTTP status, or `0` for a transport failure. */
  status: number;
  /** Stable code from the log vocabulary, e.g. `HTTP_ERROR`. */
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

export type EvictionPolicyType = 'lru' | 'lfu' | 'decay' | (string & {});

export interface SignedUrlResult {
  url: string;
  expiresAt: number;
}

export type SignedUrlResolver = (key: string) => Promise<SignedUrlResult> | SignedUrlResult;

/**
 * Config for native C++ custom eviction policies.
 *
 * `type` is **required** - it must match the factory name registered
 * in C++ via `registerEvictionPolicyFactory()`. All other properties
 * are forwarded as config parameters.
 *
 * ```ts
 * // Object form:
 * evictionPolicy: { type: 'priority', threshold: 0.5, mode: 'strict' }
 *
 * // Class form (define once, use everywhere):
 * class PriorityEvictionPolicy implements EvictionPolicyConfig {
 *   readonly type = 'priority';  // required - the C++ factory name
 *   constructor(public threshold = 100, public mode = 'fifo') {}
 * }
 * evictionPolicy: new PriorityEvictionPolicy(0.5, 'strict')
 * ```
 */
export interface EvictionPolicyConfig {
  /** Required. The C++ factory name registered via `registerEvictionPolicyFactory()`. */
  type: string;
  [param: string]: number | string | boolean;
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
  | 'fetchSuppressed'
  | 'failureRemembered'
  | 'failureCleared';

/**
 * Video prefetch configuration - cache-level defaults for video sessions.
 * Per-session `StreamingSessionOptions` values always win over these.
 * Mirrors the web `MediaCacheConfig.videoPrefetch`.
 */
export interface VideoPrefetchConfig {
  /**
   * Default download mode for video sessions: `'progressive'` (head-first,
   * default) or `'full'` (whole-file).
   */
  downloadMode?: 'progressive' | 'full';
  /** One-shot head warm in bytes. `0` = none (default). Wins over `prefetchSeconds`. */
  prefetchBytes?: number;
  /** One-shot head warm in seconds. `0` = none (default). Ignored when `prefetchBytes` > 0. */
  prefetchSeconds?: number;
  /**
   * Sliding window kept buffered AHEAD of the playhead, in SECONDS.
   * `0` = native default (10s).
   */
  fetchAheadSeconds?: number;
}

// ── Web-only pluggable interfaces ─────────────────────────────────────

/**
 * Storage adapter interface for the web implementation.
 * Matches the `StorageAdapter` contract from the `media-cache` package.
 * On native (Android/iOS), storage is handled by the C++ core's filesystem
 * layer, so this is not needed.
 */
export interface WebStorageAdapter {
  read(key: string): Promise<ArrayBuffer | null>;
  write(key: string, data: ArrayBuffer): Promise<void>;
  delete(key: string): Promise<void>;
  exists(key: string): Promise<boolean>;
  getSize(key: string): Promise<number | null>;
  listKeys(prefix?: string): Promise<string[]>;
  getTotalSize(): Promise<number>;
}

/**
 * Eviction policy interface for web - matches the `EvictionPolicy` contract
 * from the `media-cache` package. Implement this to create a custom policy.
 *
 * On native (Android/iOS) custom eviction policies are provided through the
 * platform SDK's own interface, so this is web-only.
 *
 * ```ts
 * class FIFOEvictionPolicy implements WebEvictionPolicy {
 *   readonly type = 'fifo';
 *   onAccess(entry: any, now: number) { entry.lastAccessedAt = now; }
 *   getEvictionCandidates(entries: any[]) {
 *     return entries.slice().sort((a, b) => a.createdAt - b.createdAt);
 *   }
 * }
 * ```
 */
export interface WebEvictionPolicy {
  readonly type: string;
  onAccess(entry: any, now: number): void;
  getEvictionCandidates(entries: any[]): any[];
}

/**
 * Cache plugin interface for web - matches `MediaCachePlugin` from the
 * `media-cache` package, which in turn carries the same six hooks under the
 * same names as the C++ `CachePlugin` a native build registers. So a plugin
 * is one concept with two implementations, and [CacheConfig.plugins] and
 * [WebPlatformConfig.plugins] are the two ways of naming it: a factory type
 * name for the native registry, an object for the JS engine.
 *
 * Every hook is optional; implement the ones you need. `cacheKeyWillResolve`,
 * `cacheWillRead` and `cacheWillWrite` chain - each plugin sees the previous
 * one's output. `cacheWillEvict` returning `false` vetoes the eviction, and
 * the first veto wins. `handlerDidError` returning a value recovers the
 * failed `get()`; returning `null` lets the error propagate.
 *
 * ```ts
 * const xor: WebCachePlugin = {
 *   name: 'xor-encrypt',
 *   cacheWillWrite: (_ctx, data) => xorBytes(data, 0x42),
 *   cacheWillRead: (_ctx, data) => xorBytes(data, 0x42),
 * };
 * ```
 *
 * The two implementations of a plugin are paired by intent only - nothing
 * checks that the C++ `xor-encrypt` and the JS one agree. Configure both, or
 * accept that the platforms behave differently.
 */
export interface WebCachePlugin {
  name: string;
  requestWillStart?(context: any): Promise<void> | void;
  cacheKeyWillResolve?(context: any, key: string): Promise<string> | string;
  cacheWillRead?(
    context: any,
    data: ArrayBuffer,
  ): Promise<ArrayBuffer> | ArrayBuffer;
  cacheWillWrite?(
    context: any,
    data: ArrayBuffer,
  ): Promise<ArrayBuffer> | ArrayBuffer;
  cacheWillEvict?(context: any, key: string): Promise<boolean> | boolean;
  handlerDidError?(context: any, error: Error): Promise<any> | any;
}

// ── Shared config fields ──────────────────────────────────────────────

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
 *
 * Ignored on web, where the browser owns storage placement.
 */
export type CacheLocation = 'cache' | 'files' | 'documents';

/** Fields shared across all platforms (serializable over the native bridge). */
export interface CacheConfigBase {
  /** Cache directory name (resolved under the chosen {@link location}). */
  name?: string;
  /** Storage location on device. Default: `'cache'`. See {@link CacheLocation}. */
  location?: CacheLocation;
  /**
   * Absolute path override (ignores `name` and `location`). Native only -
   * ignored on web.
   */
  basePath?: string;
  maxSizeBytes?: number;
  defaultStrategy?: CacheStrategy;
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
  defaultTTL?: number | null;
  /**
   * Cap on concurrent in-flight downloads.
   *
   * `undefined` / `0` / `-1` (the default) means "unlimited" - the underlying
   * C++ `DownloadManager` (native) and JS `DownloadQueue` (web) apply an
   * internal safety ceiling (currently 64) so the worker pool stays bounded.
   * HTTP/2 multiplexes over one connection per host anyway, so the OS HTTP
   * stack throttles long before this cap is reached. Set a positive integer
   * to impose a strict app-level cap (e.g. `2` on metered connections).
   */
  maxConcurrentDownloads?: number;
  cleanupIntervalMs?: number;
  /**
   * Emit-side coalescing for `downloadProgress` events - per-key minimum
   * interval (ms) between deliveries. Terminal (100%) always flushes. Default
   * 100. Set `0` to emit every HTTP chunk. Independent of `cacheProgress*`.
   */
  downloadProgressIntervalMs?: number;
  /**
   * Emit-side coalescing for `downloadProgress` events - minimum byte advance
   * between deliveries. Default 0 (disabled). OR-combined with the interval.
   */
  downloadProgressMinBytes?: number;
  /**
   * Emit-side coalescing for `cacheProgress` (streamed-write) events - per-key
   * minimum interval (ms) between deliveries. Default 100.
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
   * Replaces the old `debug` flag, which was accepted and then ignored on the
   * native side - setting it did nothing at all.
   */
  logLevel?: LogLevel;
  /**
   * Where records go. Undefined routes them to the console.
   *
   * Records from the Kotlin/Swift SDKs and the C++ core underneath them arrive
   * here too, so one sink covers the whole stack. The sink itself never crosses
   * into native - it stays in the WebView, and native records are forwarded to
   * it over the plugin's event channel.
   */
  logger?: Logger;
  /**
   * Whether `trace` records cross from native into {@link logger}.
   *
   * Off because trace fires per chunk - thousands per second across concurrent
   * downloads - and each crossing is a serialized message into the WebView.
   * With it off, trace still reaches logcat / os_log, which is where someone
   * debugging chunk-level behaviour is already looking.
   */
  forwardTrace?: boolean;
  /**
   * Strip query strings and credentials from logged URLs. On by default: an
   * unredacted signed URL in a log aggregator is a working credential in a log
   * aggregator.
   */
  redactUrls?: boolean;
  /**
   * Retry policy. Omit to use native defaults:
   * HTTP lane off (server errors are not blindly retried),
   * transport lane on (`waitForReconnect: true`, `maxRetries: 3`).
   */
  retry?: RetryConfig;
  /**
   * Negative caching - remember failures and stop re-requesting a broken
   * asset. Off unless `enabled: true`; see [NegativeCacheConfig].
   */
  negativeCache?: NegativeCacheConfig;

  /**
   * Eviction policy - string shorthand, object, or class instance.
   *
   * String: `'lru'`, `'lfu'`, `'decay'` (default), or a custom C++ factory name.
   * Object/Class: `{ type: 'priority', threshold: 0.5 }` or `new PriorityEvictionPolicy(...)`.
   */
  evictionPolicy?: EvictionPolicyType | EvictionPolicyConfig;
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
  /**
   * How a streamed video's bytes are laid out. Omitted (the default) means
   * "not specified", which resolves to `'whole'` - one file - except where the
   * platform cannot do that, or where `videoEvictionMode` asks for `'chunk'`.
   * A per-item [StreamingSessionOptions.videoStorageMode] wins.
   *
   * Not applicable to HLS/DASH: adaptive segments are already separate objects
   * at manifest-defined sizes, so adaptive videos are always chunk-stored.
   */
  videoStorageMode?: VideoShape;
  /**
   * What unit eviction reclaims from a video. Omitted (the default) resolves
   * to `'whole'` - the video is a single eviction candidate. `'chunk'` makes
   * individual chunks candidates and is what turns on the per-chunk
   * bookkeeping, so it costs nothing unless asked for.
   *
   * Asking for `'chunk'` without naming a storage mode promotes storage to
   * `'chunk'` too; asking for it against an explicit `videoStorageMode:
   * 'whole'` is refused with a warning and falls back to `'whole'` eviction.
   */
  videoEvictionMode?: VideoShape;
  /**
   * The chunk unit in bytes: the segment size for chunked storage, and the
   * granularity at which chunk eviction reclaims. Default 4 MiB. Progressive
   * video only - adaptive segment sizes come from the manifest.
   */
  chunkSizeBytes?: number;
  /** Video prefetch defaults - applied to all video sessions unless overridden per-session. */
  videoPrefetch?: VideoPrefetchConfig;
  /**
   * Whether to include query strings in cache key derivation.
   * Default: `true`.
   */
  includeQueryString?: boolean;
  /**
   * Stale-if-error (RFC 5861): serve EXPIRED cached bytes as a last resort
   * after a FAILED network fetch. `true` / omitted = unlimited window (the
   * default), `false` = never serve expired content, a number = only within
   * N seconds past the entry's expiry.
   */
  staleIfError?: boolean | number;
  /**
   * On-disk layout for cached entries inside the resolved cache directory.
   *
   * - `'mirror'` (default): cacheKey path segments preserved as folders
   *    (e.g. `<dir>/cdn.example.com/team/img.png`).
   * - `'flat'`: every entry shares one directory (collisions resolved
   *    with an `-<8-hex(key)>` suffix on the basename).
   * - `'hashed'`: legacy opaque shape (`<dir>/<fnv1a64-hex>/<basename>`).
   */
  layout?: 'mirror' | 'flat' | 'hashed';
  /**
   * Cache-level default naming strategy applied when no per-call
   * `naming` override is supplied. Defaults to `'original'` (URL basename).
   */
  defaultNaming?: 'original' | 'uuid' | 'custom';
  /**
   * When `true`, server `Cache-Control` / `Expires` headers are ignored for
   * every request against this cache; only explicit `defaultTTL` (cache-level)
   * or per-request `GetOptions.ttl` decides entry lifetime.
   *
   * Per-request `GetOptions.ignoreServerHeaders` can still override this on a
   * per-call basis even when the cache-level default is `false`.
   *
   * Default: `false`.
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
   * On web the browser owns the store, so this becomes the request's
   * credentials mode - and the default is deliberately *not* the native one.
   * Leaving it unset means "whatever fetch does", which carries cookies to
   * your own origin and not to others; an explicit `true` means `include`,
   * which carries them cross-origin too but requires the server to answer
   * with `Access-Control-Allow-Credentials: true` and a specific origin (a
   * wildcard `Access-Control-Allow-Origin` makes the browser reject the
   * response outright, which is why on is not the default here). `false`
   * means `omit`. A `Cookie` header of your own is not an option on web at
   * all - fetch forbids the name and drops it silently.
   */
  cookies?: boolean;

  /**
   * Native C++ cache plugins registered via `registerCachePluginFactory()`
   * in your app's native code (iOS: MediaCacheKit, Android: media-cache-android).
   *
   * Plugin hook logic (encryption / hashing / signing / compression / …)
   * executes entirely in C++ - **no cache data ever crosses the Capacitor
   * bridge** for plugin execution. Only the plugin's **string type name**
   * and optional **scalar config** cross the bridge once, during cache
   * construction.
   *
   * String shorthand: `'my-encrypt'` - resolves to the factory named
   * `"my-encrypt"` with default (empty) config.
   *
   * Object: `{ type: 'my-encrypt', key: 42, mode: 'xor' }` - forwards
   * scalar params to the factory.
   *
   * Ignored on web, where there is no C++ registry for a name to resolve
   * against: pass the plugin objects themselves as
   * [WebPlatformConfig.plugins] (`web: { plugins: [...] }`). The hooks are
   * the same six under the same names on both sides, so the two are
   * implementations of one plugin rather than two different features.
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
   * backend your app registered via `registerStorageAdapterFactory()` in its
   * own native C++. Omitted = the default filesystem store.
   * `storageAdapterConfig` forwards small scalar params to the factory - **no
   * bytes cross the bridge**; `basePath` is injected natively. Ignored on web.
   */
  storageAdapterType?: string;
  storageAdapterConfig?: Record<string, number | string | boolean>;

  /**
   * Host-swappable metadata-index backend selected by type name (design §11).
   * `'sqlite'` selects the bundled SQLite index; omitted = the default
   * filesystem index. `indexAdapterConfig` forwards scalar params to a custom
   * factory. Ignored on web.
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
   * Opt-in storage-pressure eviction (storage-pressure design). Native-only;
   * ignored on web. When enabled, the native layer evicts low-importance
   * entries when device free space drops below `thresholdBytes` -
   * event-driven on Android (`ACTION_DEVICE_STORAGE_LOW` broadcast),
   * foreground-check + background-poll on iOS. Omitted = off.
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
 * every mutation's record immediately (granular backends; O(1) per key on
 * every native backend).
 */
export interface IndexPersistenceConfig {
  mode?: 'auto' | 'coalesced' | 'through';
  /** Coalesce window in ms before a write-back fires. Default 100. */
  debounceMs?: number;
  /** Cap so a steady write stream still flushes at least this often. Default 1000. */
  maxDelayMs?: number;
  /** Flush after this many pending changes regardless of the timer. Default 256. */
  maxBatch?: number;
  /** Web only: flush automatically on pagehide/visibility-hidden. Default true. */
  flushOnHidden?: boolean;
}

/**
 * Cross-realm index coherence - for sharing one backing index across realms
 * (tab + Service Worker on web; app + extension on native). `shared` marks
 * this holder as a secondary realm: implies `readThrough` and turns local
 * periodic sweeps OFF (the designated eviction owner uses `readThrough: true`
 * WITHOUT `shared`). `staleMs` gates re-read frequency (0 = every read).
 */
export interface IndexCoherenceConfig {
  shared?: boolean;
  readThrough?: boolean;
  staleMs?: number;
}

/**
 * Opt-in storage-pressure eviction (storage-pressure design). Disabled by
 * default; enable per cache instance via `storagePressure: { enabled: true }`.
 * All byte values are device-level free-space thresholds, not cache sizes.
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
   * Per-round eviction cap: `'gentle'` (25% of cache), `'moderate'` (50%),
   * `'aggressive'` (everything above `minBudgetBytes`). Default `'moderate'`.
   */
  aggressiveness?: 'gentle' | 'moderate' | 'aggressive';
  /** At most one eviction round per this many ms. Default 60 000. */
  cooldownMs?: number;
}

// ── Per-platform overrides ────────────────────────────────────────────

/**
 * Web-specific overrides. Merged on top of the shared config when
 * running in the browser.
 *
 * Accepts two web-only pluggable fields:
 * - `storage` - custom storage adapter (falls back to IndexedDB)
 * - `evictionPolicy` - can be a string shorthand OR an `WebEvictionPolicy`
 *   object instance (including custom implementations)
 *
 * ```ts
 * web: {
 *   storage: new CacheAPIStorageAdapter({ cacheName: 'media' }),
 *   evictionPolicy: new DecayEvictionPolicy({ decayHalfLifeMs: 86_400_000 }),
 * }
 * ```
 */
export type WebStorageType = 'cache-api' | 'indexeddb' | 'opfs';

export interface ServiceWorkerConfig {
  /** URL of the compiled Service Worker script (e.g. '/media-cache-sw.js'). */
  scriptUrl: string;
  /** SW registration scope. Default: '/' */
  scope?: string;
  /**
   * Block until the SW has claimed this client so fetch events are
   * intercepted from the very first render. Default: true
   */
  waitForControl?: boolean;
}

export interface WebPlatformConfig
  extends Omit<Partial<CacheConfigBase>, 'evictionPolicy' | 'plugins'> {
  /** Pluggable storage adapter. Falls back to `storageType` if omitted. */
  storage?: WebStorageAdapter;
  /**
   * Convenience shorthand for storage backend selection.
   * Ignored when an explicit `storage` adapter is provided.
   *
   * - `'cache-api'` (default) - `CacheApiStorageAdapter` (pairs with Service
   *   Worker for zero-blob-URL image serving). Where the Cache API is
   *   unavailable (non-secure contexts) the default is `'indexeddb'` instead.
   * - `'indexeddb'` - `IndexedDBStorageAdapter`
   * - `'opfs'` - `OPFSStorageAdapter` (best for large files and video range
   *   serving via SW)
   */
  storageType?: WebStorageType;
  /**
   * Cache API bucket name - used when `storageType` is `'cache-api'` or when
   * a `CacheApiStorageAdapter` is provided without an explicit name.
   * Must match the `cacheName` in the Service Worker handler config.
   * Default: `'media-cache'`
   */
  cacheName?: string;
  /**
   * Register a media-cache Service Worker during `create()`.
   * The SW intercepts fetch requests and serves cached responses directly
   * from the Cache API or OPFS, avoiding blob URL overhead for images and
   * enabling zero-copy range serving for video.
   */
  serviceWorker?: ServiceWorkerConfig;
  /**
   * Eviction policy - a string shorthand ('lru', 'lfu', 'decay') or an
   * object implementing `WebEvictionPolicy`. On web, object instances are
   * passed directly to the JS engine. On native, only strings are supported
   * (objects are not serializable over the bridge).
   */
  evictionPolicy?: EvictionPolicyType | WebEvictionPolicy;
  /**
   * Cache plugins for the JS engine - the web half of
   * [CacheConfig.plugins].
   *
   * The native field takes factory type names, because a C++ plugin is
   * registered in your app's native code and only its name can cross the
   * bridge. There is no registry on web and nothing to cross, so this one
   * takes the objects themselves, exactly as `MediaCache` does. Same
   * reasoning as `evictionPolicy` above, and the same split: strings on
   * native, instances on web.
   *
   * Set both to get a plugin on every platform. Neither field implies the
   * other, and nothing checks that the two implementations agree - a cache
   * with `plugins: [{ type: 'xor-encrypt', key: 0x42 }]` and no
   * `web.plugins` encrypts on device and stores plaintext in the browser.
   *
   * ```ts
   * await MediaCache.create({
   *   name: 'media',
   *   plugins: [{ type: 'xor-encrypt', key: 0x42 }],  // C++ factory name
   *   web: { plugins: [xorEncryptJs(0x42)] },          // JS instance
   * });
   * ```
   */
  plugins?: WebCachePlugin[];
}

/**
 * Native-platform overrides.  Merged on top of shared config for the
 * matching platform.  iOS/Android-specific keys win over `native`.
 */
export type NativePlatformConfig = Partial<CacheConfigBase>;

// ── Top-level config ──────────────────────────────────────────────────

/**
 * Full cache configuration.
 *
 * Top-level fields are the shared defaults. Per-platform sections override
 * individual fields for that platform:
 *
 * ```ts
 * MediaCache.create({
 *   name: 'media',
 *   maxSizeBytes: 500 * 1024 * 1024,
 *   defaultStrategy: 'cache-first',
 *   evictionPolicy: 'decay',
 *
 *   web: {
 *     storage: new CacheApiStorageAdapter({ cacheName: 'media' }),
 *   },
 *   native: {
 *     maxSizeBytes: 200 * 1024 * 1024,
 *   },
 *   ios: {
 *     basePath: '/custom/ios/path',
 *   },
 * });
 * ```
 *
 * Resolution order per platform:
 *   - Web:     shared ← web
 *   - iOS:     shared ← native ← ios
 *   - Android: shared ← native ← android
 */
export interface CacheConfig extends CacheConfigBase {
  /**
   * Web-specific overrides (browser / PWA). Holds live objects - adapters,
   * policies, plugin instances - so the binding drops it before the native
   * bridge rather than asking a serializer to carry a function.
   */
  web?: WebPlatformConfig;
  /** Shared native overrides (applied to both iOS and Android). */
  native?: NativePlatformConfig;
  /** iOS-specific overrides (wins over `native`). */
  ios?: NativePlatformConfig;
  /** Android-specific overrides (wins over `native`). */
  android?: NativePlatformConfig;
  /** Config-level signed URL resolver. Called when `get()` has no per-request resolver. Resolution runs in JS. */
  resolveSignedUrl?: SignedUrlResolver;
}

// ── Other types ───────────────────────────────────────────────────────

export interface GetOptions {
  strategy?: CacheStrategy;
  /**
   * TTL in seconds for this request. Overrides config-level `defaultTTL`.
   *
   * - `undefined` (default) - fall through to `defaultTTL`, then headers.
   * - `0` - expire immediately.
   * - `> 0` - explicit TTL. Server headers are completely ignored.
   */
  ttl?: number;
  cacheKey?: string;
  /**
   * Change-detection re-render stamp, valid on BOTH get() and put() (full
   * native parity). NOT a cache-key discriminator: a different `version` on
   * the same URL resolves to the same entry and never deletes/re-downloads.
   * The core writes it onto the entry and the read side derives a `#v=`
   * fragment (ETag → version → size) so image loaders re-decode on change.
   * Use `cacheKey` for genuinely distinct variants.
   */
  version?: string;
  /**
   * When `true` and no explicit TTL is set, server Cache-Control / Expires
   * headers are ignored and content is cached indefinitely (Cache-Everything Mode).
   * Does NOT affect the fetching strategy.
   */
  ignoreServerHeaders?: boolean;
  tags?: string[];
  headers?: Record<string, string>;
  pinned?: boolean;
  /**
   * Whether to include the query string in cache key derivation for this request.
   * Overrides the cache-level `includeQueryString` setting.
   * Default: `undefined` (uses the cache-level default).
   */
  includeQueryString?: boolean;
  /**
   * Per-request retry override. Shallow-merged on top of the cache-level
   * [CacheConfig.retry] - omitted fields inherit the cache default.
   */
  retry?: RetryConfig;
  /**
   * Per-request negative-cache override, sparse-merged onto the cache-level
   * [CacheConfig.negativeCache]. `{ consult: false }` is the escape hatch that
   * forces one request through an active suppression window - what a "try
   * again" button should send.
   */
  negativeCache?: NegativeCacheConfig;
  /** Resolve a fresh signed URL for the given cache key. Resolution runs in JS; the resolved URL is passed to native. */
  resolveSignedUrl?: SignedUrlResolver;
  /**
   * Download priority for this request. Mirrors the cross-platform
   * [DownloadPriority] enum surfaced on every other binding's `GetOptions`
   * (web `CacheRequestOptions.priority`, RN `BackendGetOptions.priority`,
   * Swift `GetOptions.priority`, Kotlin `GetOptions.priority`, Flutter
   * `GetOptions.priority`). The C++ engine schedules concurrent downloads
   * using this value - high-priority requests preempt the queue ahead of
   * normal/low/background ones. Default: `'normal'`. Added in Bucket B5
   * (April 2026) to close the field-set parity gap.
   */
  priority?: DownloadPriority;
  /**
   * Optional **byte range** for a slice `get()` (half-open `[fromBytes, toBytes)`,
   * `toBytes` exclusive). When set, the fetch is routed into the same cache
   * entry's composite path: the slice is served from cached bytes, missing
   * sub-ranges are gap-filled over a ranged HTTP request and persisted under
   * the same key - enabling section warming / offline / partial playback. On
   * native (Android/iOS) the bytes stay native-side (control-plane); read
   * them back with a ranged read. On web it maps to the JS-core `range`
   * (`{ fromBytes, toBytes }`). Mirrors the cross-platform top-level `range`
   * option (web `RangeRequest`, RN/Flutter/Swift/Kotlin `range`).
   *
   * A {@link SecondsRange} (`{ fromSeconds, toSeconds }`) is also accepted for a
   * progressive (single-file) MP4: native probes the head, parses the moov and
   * converts the window to bytes proportionally before running the byte path
   * (soft-misses to `null` for non-MP4 / unreachable moov). For HLS/DASH
   * seconds, warm via `warmVideoSection` instead.
   */
  range?: ByteRange | SecondsRange;
}

/**
 * One entry in a per-item [MediaCacheClient.prefetch] batch: a URL plus its own
 * optional [GetOptions]. Item options win over the batch's shared options
 * (except `tags`, which union), and a per-item `cacheKey` is the ONLY place a
 * prefetch cache key may be set - a shared `cacheKey` would collide across URLs
 * and is ignored (dev-mode warning). Mirrors the `PrefetchItem` type on the RN /
 * Swift / Kotlin / Flutter bindings.
 */
export interface PrefetchItem {
  url: string;
  options?: GetOptions;
}

/**
 * Options for the streaming verbs ([MediaCachePlugin.createStreamingSession],
 * [MediaCachePlugin.prefetchStream], and [MediaCachePlugin.createPlayer]'s
 * streaming tier). A strict superset of [GetOptions] - the streamed video is a
 * first-class cache entry that honours the same `ttl`/`tags`/`headers`/
 * `priority`/`retry`/`pinned`/`strategy` request shape as `get()` - plus the
 * streaming-only fields below. Mirrors the canonical `StreamingSessionOptions`
 * on the React Native SDK and the Swift `MediaCacheKit.StreamingSessionOptions`.
 */
export interface StreamingSessionOptions extends GetOptions {
  /**
   * Download tier for the session: `'progressive'` (default) streams while
   * caching; `'full'` downloads the whole asset up front.
   */
  downloadMode?: VideoDownloadMode;
  /**
   * One-shot head warm at session creation, in bytes. Mirrors web
   * `cache.stream()`'s `prefetchBytes`. Omitted/0 = fall back to the
   * cache-level video prefetch defaults. Explicit `prefetchBytes` wins over
   * `prefetchSeconds`.
   */
  prefetchBytes?: number;
  /**
   * One-shot head warm at session creation, in seconds. Resolved natively
   * (probe + moov) so it works even on a cold cache.
   */
  prefetchSeconds?: number;
  /**
   * Sliding fetch-ahead window kept buffered AHEAD of the playhead, in
   * SECONDS. Distinct from the one-shot head warm (`prefetchBytes`/
   * `prefetchSeconds`): this is the continuously-maintained read-ahead the
   * session targets as playback advances. Omitted/0 = native default (10s).
   */
  fetchAheadSeconds?: number;
  /**
   * Per-item overrides of the cache-level video shape - same names, same
   * values, same meaning, with the item winning. Omitted = inherit. Storage
   * shape and chunk size are settled at the first write and cannot change
   * afterwards; the eviction mode can be changed later with
   * [MediaCachePlugin.setVideoEvictionMode].
   */
  videoStorageMode?: VideoShape;
  videoEvictionMode?: VideoShape;
  /** Omitted/0 inherits the cache-level [CacheConfigBase.chunkSizeBytes]. */
  chunkSizeBytes?: number;
  /**
   * Adaptive streaming format. On **web**, `'hls'` / `'dash'` routes playback
   * through hls.js / dash.js with cache interception (install the peer lib).
   * When omitted, the format is sniffed from the manifest URL extension
   * (`.m3u8`/`.mpd`) - set this for signed / extensionless manifest URLs.
   * On native, HLS/DASH is detected from the URL/streamOptions as before.
   */
  format?: 'hls' | 'dash';
  /**
   * Rendition / bitrate selection for adaptive (HLS/DASH) sources. Caps player
   * ABR - hls.js `autoLevelCapping` / dash.js `maxBitrate` on web, ExoPlayer
   * `setMaxVideoBitrate` on Android, and AVPlayer `preferredPeakBitRate` (a
   * **hint**, not an exact cap) on iOS. `'highest'`/`'auto'` (default) =
   * uncapped; `'lowest'`; or a bits/sec cap (`'2500000'`/`'2500k'`/`'2.5M'`).
   * No-op for a progressive source. Mirrors web `StreamOptions.bitrate`.
   */
  bitrate?: string;
}

/**
 * Options accepted by [MediaCachePlugin.put]. Strict superset of
 * [GetOptions] - every persistable field is written onto the resulting
 * entry as a "request default" and replayed on later refetches via the
 * 3-tier resolver (call > entry > cache config). Mirrors `PutOptions`
 * on every other SDK (Swift, Kotlin, Flutter, RN, web).
 *
 * URL-less puts (`url == null`) require `cacheKey`. The native plugin
 * rejects with `PUT_INVALID` otherwise.
 */
export interface PutOptions extends GetOptions {
  /** "include" | "omit" | "same-origin" - `undefined` = inherit cache config. */
  credentials?: 'include' | 'omit' | 'same-origin';
  /** "original" | "uuid" | "custom" - `undefined` = inherit cache config. */
  naming?: 'original' | 'uuid' | 'custom';
  /** Override the on-disk filename for this entry. */
  filename?: string;
  // `version` is inherited from GetOptions - valid on both get() and put().
}

/**
 * What `cache.put(url, data)` accepts:
 *
 * - `ArrayBuffer` / `Uint8Array` - binary, base64-encoded for the bridge.
 * - `string` - an already-base64 payload.
 * - `{ path, move? }` - file-install, native-only. Bytes never cross the
 *   bridge; the native plugin renames (`move = true`; `rename(2)`, atomic on
 *   the same filesystem, copy + unlink across filesystems) or copies the file.
 *   On web this throws - there is no real-FS equivalent.
 */
export type PutData = ArrayBuffer | Uint8Array | string | { path: string; move?: boolean };

/**
 * Persistable subset of [GetOptions] / [PutOptions] surfaced on every
 * [CacheEntry]. Last-write-wins by every successful `put()` and `get()`.
 * Replayed on later refetches via the 3-tier resolver (call > entry >
 * cache config). All fields optional - `undefined` means "unset, fall
 * through to the next tier at resolve time".
 */
export interface RequestDefaults {
  strategy?: CacheStrategy;
  priority?: DownloadPriority;
  ignoreServerHeaders?: boolean;
  includeQueryString?: boolean;
  credentials?: string;
  naming?: string;
  /** Content version stamp (web `version`); omitted = unset. */
  version?: string;
  headers?: Record<string, string>;
  /**
   * Retry policy persisted for a later refetch. The C ABI has carried this on
   * every entry all along (`retry_config_json`), and for a long time Swift was
   * the only binding that surfaced it.
   */
  retry?: RetryConfig;
  /** True iff the entry stores a non-empty refetch URL. */
  refetchable: boolean;
}

/**
 * Wire-format shape returned by the native plugin (or web shim) before
 * the JS-side wrapper attaches body-reader methods. Internal type - call
 * sites should consume {@link CachedMedia}.
 */
export interface CachedMediaWire {
  src: string;
  fromCache: boolean;
  sizeBytes: number;
  key: string;
}

export interface CachedMedia extends CachedMediaWire {
  /**
   * Local file path (or web blob/object URL) for the cached entry.
   *
   * Renamed from `uri` → `src` (April 2026) to match the canonical field
   * name used by the cross-platform `useCachedMedia` hooks (web React/Vue/
   * Solid/Svelte/Preact/Angular, React Native, Flutter) and the Swift/
   * Kotlin bindings. Bind straight to `<img src>` / `<video src>`.
   */
  src: string;
  fromCache: boolean;
  sizeBytes: number;
  key: string;

  /**
   * Read the cached body as raw bytes (like `Response.arrayBuffer()`).
   *
   * Implemented in JS via `fetch(src)`, which uniformly supports
   * `file://` URIs (Capacitor iOS/Android) and `blob:` / object URLs
   * (web). Bytes never re-cross the Capacitor bridge - they go straight
   * from the file system to JS via the platform's networking layer.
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
  /**
   * Retry attempts spent across every download - a running total, so it
   * counts attempts and not the requests that needed them. `totalErrors`
   * without retries means failures nothing tried to recover from.
   */
  totalRetries: number;
  failedDownloads: number;
  activeDownloads: number;
  /** Downloads admitted but not yet started: queue depth now, not a total. */
  queuedDownloads: number;
  completedDownloads: number;
  /**
   * Requests answered from a [FailureRecord] rather than the network. The
   * headline number for negative caching: how many origin requests it saved.
   */
  suppressedRequests: number;
  /** Records currently inside their suppression window. */
  activeFailures: number;
}

/**
 * Metadata describing a cached entry on disk.
 *
 * Mirrors the cross-platform `CacheEntry` interface used by the web
 * `media-cache` core, the React Native package, and the Flutter plugin.
 * Surfaces from `listAll`, `getEntry`, and SWR revalidation events.
 */
export interface CacheEntry {
  key: string;
  url: string;
  totalSize: number;
  cachedBytes: number;
  complete: boolean;
  createdAt: number;
  lastAccessedAt: number;
  expiresAt: number;
  pinned: boolean;
  chunkIndex?: number;
  chunkCount?: number;
  cachedChunkCount?: number;
  /** What eviction reclaims for this video. Absent for non-video entries. */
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
   * Request defaults persisted on this entry - the last `put()` or
   * `get()` call's persistable [PutOptions] / [GetOptions] subset.
   * Surfaces strategy / priority / headers / credentials so a future
   * refetch can replay the same request shape without the caller
   * re-supplying it. Always present for entries written by SDKs that
   * persist defaults (current native + JS engines); older entries may
   * surface with `refetchable: false` and no other fields.
   *
   * Required, with `tags` and `pinned`: every producer fills them - both
   * plugins on every entry they serialise, and the core's mapper on web. The
   * React Native binding declares the same three the same way.
   */
  requestDefaults: RequestDefaults;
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
 * Half-open **seconds** window `[fromSeconds, toSeconds)` for a slice `get()`
 * of a progressive (single-file) MP4. Native resolves it against the asset's
 * moov (proportional to track duration); web maps it straight to the JS-core
 * `range`.
 */
export interface SecondsRange {
  fromSeconds: number;
  toSeconds: number;
}

/**
 * One member of a composite entry (mirror of the cross-platform
 * `CompositeMemberInfo` on web / Swift / Kotlin / Flutter).
 */
export interface CompositeMemberInfo {
  id: string;
  /** Byte offset within the parent entry. */
  offset: number;
  /** Member length in bytes. */
  length: number;
  /** `true` when the parent's byte coverage fully spans this member. */
  present: boolean;
}

/** Member class - drives per-class TTL. Mirrors C++ `mediacache::MemberKind`. */
export type MemberKind = 'manifest' | 'segment' | 'key';

/**
 * Config for a per-video member store ("one cache entry per video"). Any TTL
 * left `undefined` inherits the cache default. The store inherits the
 * cache-level signed-URL resolver (per-store resolvers run in JS and are a
 * documented follow-up on the Capacitor bridge).
 */
export interface VideoMemberStoreConfig {
  strategy?: CacheStrategy;
  manifestTtl?: number;
  segmentTtl?: number;
  keyTtl?: number;
  headers?: Record<string, string>;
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
   * Omitted inherits the cache-level [CacheConfigBase.videoEvictionMode].
   */
  videoEvictionMode?: VideoShape;
  /** Omitted/0 inherits the cache-level [CacheConfigBase.chunkSizeBytes]. */
  chunkSizeBytes?: number;
  /** `'hls'` | `'dash'` | undefined (informational). */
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
}

export interface SyncResult {
  orphanedEntries: number;
  orphanedFiles: number;
  removedFiles: number;
  /** Entries whose recorded accounting was corrected to match the bytes on disk. */
  repairedEntries: number;
}

export interface StreamingSessionResult {
  sessionId: string;
}

export interface CacheEvent {
  type: string;
  key: string;
  sizeBytes: number;
  percent: number;
  /**
   * Bytes received so far for the in-flight download. Populated for
   * `downloadProgress`; zero on every other event type. Carried so
   * `Handle.on(...)` and its throttler can byte-delta gate without a
   * second round-trip. Mirrors the field on every cross-platform
   * `CacheEvent`.
   */
  bytesReceived?: number;
  /**
   * Total bytes expected (from `Content-Length`). Zero when the server
   * didn't advertise a size - Handle consumers should treat zero as
   * "unknown total". Same parity rationale as [bytesReceived].
   */
  totalBytes?: number;
  /**
   * Why, where the core has something to say: the failure discriminant on the
   * negative-cache events (`fetchSuppressed`, `failureRemembered`,
   * `failureCleared`), the cause on an eviction. Undefined elsewhere.
   */
  reason?: string;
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

// ─── Handle ────────────────────────────────────────────────────────────────
//
// Mirrors the canonical `Handle` shape on the rest of the SDK
// (Swift / Kotlin / RN / JS / Flutter). Same field names, same
// throttling semantics, same terminal-event teardown rules - so
// cross-platform tests and Configurator snippets compare without
// translation. The Capacitor binding chooses the "additive" rollout:
// `cache.get(...)` keeps its `Promise<CachedMedia | null>` shape (the
// idiomatic Capacitor API), and `cache.getLive(...)` returns a
// {@link Handle} for callers who want live progress, cancel, or
// per-item events.

export type HandleStatus = 'idle' | 'loading' | 'cached' | 'failed' | 'cancelled';

export interface HandleState {
  status: HandleStatus;
  /** Final entry once `status === 'cached'`; otherwise `null`. */
  entry: CachedMediaWire | null;
  /** Convenience alias for `entry?.src`. */
  src: string | null;
  /** Last error if the request failed; cleared on retry. */
  error: Error | null;
  /**
   * Monotonic counter incremented on every observable transition.
   * Lets consumers (e.g. React `useSyncExternalStore`) skip stale
   * snapshots without comparing field-by-field.
   */
  version: number;
}

/**
 * Throttling rules for `Handle.on(...)`. ORed gates - any single rule
 * advancing is enough to deliver. Terminal events
 * (`downloadCompleted` / `downloadFailed` / `downloadCancelled`)
 * bypass throttling so consumers never miss the final signal.
 */
export interface SubscribeOptions {
  /** Minimum milliseconds between deliveries. `0` = unthrottled. */
  everyMs?: number;
  /** Minimum percent advance between deliveries. `0` = unthrottled. */
  deltaPercent?: number;
  /** Minimum byte advance between deliveries. `0` = unthrottled. */
  deltaBytes?: number;
  /** Deliver the first event for free (default `true`). */
  leading?: boolean;
  /** Always deliver the final terminal event (default `true`). */
  trailing?: boolean;
}

// ── Plugin interface ──────────────────────────────────────────────────

export interface MediaCachePlugin {
  // Lifecycle
  create(options: { config: CacheConfig }): Promise<{ cacheId: string }>;
  destroy(options: { cacheId: string }): Promise<void>;

  // Get / Has
  /**
   * `requestId` is an opaque per-call identity set by {@link MediaCache.getLive}
   * so that the handle it returns can cancel *its own* caller without stopping a
   * download that sibling handles on the same key are still waiting for. Omitted
   * for a plain `get`, which has no handle to cancel through.
   */
  get(options: {
    cacheId: string;
    url: string;
    options?: GetOptions;
    requestId?: number;
  }): Promise<CachedMediaWire | null>;
  /**
   * Is there an entry for this URL or cache key? `key` accepts either - it is
   * tried as a key first, then resolved as a URL.
   *
   * Existence only: an expired entry answers `true`, and so does a video with
   * a single byte range cached.
   */
  has(options: { cacheId: string; key: string }): Promise<{ value: boolean }>;

  /**
   * Insert or replace a cache entry from caller-provided bytes. Mirrors
   * `MediaCache.put` in the `media-cache` core package - `url` may be `null`
   * for "URL-less" entries, in which case `options.cacheKey` is REQUIRED
   * and the entry is non-refetchable on TTL expiry.
   *
   * Binary `data` crosses the Capacitor bridge as a base64 string so it
   * survives the JSON-only serialiser used by the iOS/Android plugin
   * runtimes; the native side decodes it once and writes the raw bytes
   * to the underlying C++ cache via `mc_put`.
   */
  put(options: {
    cacheId: string;
    url: string | null;
    /** Base64-encoded payload bytes. */
    data: string;
    options?: PutOptions;
  }): Promise<{ key: string }>;

  /**
   * File-install variant of [put]. Adopts an existing on-disk file at
   * `srcPath` rather than transferring bytes through the WebView↔native
   * bridge. The native side either renames the file into the cache
   * (`move = true`; `rename(2)`, atomic when same filesystem, copy +
   * unlink across filesystems) or copies it (`move = false`).
   *
   * `srcPath` MUST be an absolute path to a regular file outside the
   * cache's storage tree. Default storage filename is the basename of
   * `srcPath` unless `options.filename` overrides.
   *
   * NOTE: native-only. The web shim throws `UnsupportedError` because
   * browsers have no concept of an absolute on-disk file path that the
   * cache can rename / copy from. JS callers normally hit this path via
   * the `MediaCacheClient.put({ data: { path, move? } })` proxy.
   */
  putFromPath(options: {
    cacheId: string;
    url: string | null;
    srcPath: string;
    move: boolean;
    options?: PutOptions;
  }): Promise<{ key: string }>;

  // Entry lookup
  getEntry(options: { cacheId: string; key: string }): Promise<CacheEntry | null>;

  // Negative cache
  /**
   * What is known about this asset's failures. Resolves `{ record: null }` when
   * nothing is - a plain `null` cannot cross the Capacitor bridge as a result.
   */
  getFailure(options: { cacheId: string; urlOrKey: string }): Promise<{ record: FailureRecord | null }>;
  /** Forget this asset's failures. `cleared` is `false` when there was no record. */
  clearFailure(options: { cacheId: string; urlOrKey: string }): Promise<{ cleared: boolean }>;
  /** Forget every failure record. `count` is how many were dropped. */
  clearFailures(options: { cacheId: string }): Promise<{ count: number }>;

  // Invalidation
  invalidate(options: { cacheId: string; key: string }): Promise<void>;
  /** Invalidate known keys in one call. `count` is how many of them had an entry. */
  invalidateMany(options: { cacheId: string; keys: string[] }): Promise<{ count: number }>;
  invalidateByTag(options: { cacheId: string; tag: string }): Promise<{ count: number }>;
  clear(options: { cacheId: string }): Promise<void>;

  // Pin / Unpin
  pin(options: { cacheId: string; key: string }): Promise<void>;
  unpin(options: { cacheId: string; key: string }): Promise<void>;

  // Stats / Metrics
  stats(options: { cacheId: string }): Promise<CacheStats>;
  metrics(options: { cacheId: string }): Promise<CacheMetrics>;
  resetMetrics(options: { cacheId: string }): Promise<void>;

  // List / Sync / Chunks
  listAll(options: { cacheId: string }): Promise<{ entries: CacheEntry[] }>;
  listChunks(options: { cacheId: string; key: string }): Promise<{ entries: CacheEntry[] }>;
  /**
   * Change what eviction reclaims for an existing video. Resolves `false` when
   * the entry is missing or already stored whole - the bytes are laid out at
   * the first write and never migrated, so a whole-stored video has no chunks
   * to reclaim.
   */
  setVideoEvictionMode(options: {
    cacheId: string;
    key: string;
    mode: VideoShape;
  }): Promise<{ value: boolean }>;
  sync(options: { cacheId: string; removeOrphans?: boolean }): Promise<SyncResult>;
  getTotalSize(options: { cacheId: string; key: string }): Promise<{ size: number }>;

  // Downloads
  enqueueDownload(options: {
    cacheId: string;
    key: string;
    url: string;
    fromBytes?: number;
    toBytes?: number;
    priority?: DownloadPriority;
  }): Promise<void>;
  /**
   * With `requestId` (as `handle.cancel()` sends), this withdraws just that
   * caller and the download stops only if nobody else is waiting on it. Without
   * it, the download is stopped regardless of who is waiting and its partial
   * bytes are discarded.
   */
  cancelDownload(options: {
    cacheId: string;
    key: string;
    requestId?: number;
  }): Promise<void>;
  cancelAllDownloads(options: { cacheId: string }): Promise<void>;

  /**
   * Release the local resources backing `key`'s resolved `src`.
   *
   * **Web-only effect.** In a browser without a Service Worker, `get()`
   * materialises cached bytes into a `blob:` URL that pins the payload in
   * memory until revoked; `release()` revokes every blob URL minted for
   * this key so the browser can free the bytes. With a SW (src is the
   * original URL) and on iOS/Android (src is a `file://` path) this is a
   * no-op - safe to call unconditionally from cross-platform code.
   *
   * Call it when no element uses the resolved `src` anymore (the
   * `watchMedia` watcher calls it from `destroy()`). Caveat: the release
   * scope is per `(cacheId, key)` - if two live consumers resolved the
   * same key in a PWA, releasing one revokes the other's blob URL too
   * (an already-loaded `<img>` keeps displaying; new loads need a fresh
   * `get()`).
   */
  release(options: { cacheId: string; key: string }): Promise<void>;

  /**
   * Reprioritise an in-flight download. `priority` uses the same
   * 0=high / 1=normal / 2=low / 3=background mapping as the rest of
   * the cross-platform bindings. No-op when the key has no in-flight
   * download (engine guard). Used by the JS `Handle.setPriority(...)`.
   */
  setPriority(options: { cacheId: string; key: string; priority: number }): Promise<void>;

  /**
   * Subscription-driven producer cadence (design §10). Retunes how often a
   * high-frequency progress producer emits, based on the finest `everyMs`
   * across live subscribers. Called by the JS aggregator (`NativeProgressCadence`)
   * on subscribe/unsubscribe - app code never calls it directly.
   *
   * `kind`: `0` = downloadProgress, `1` = cacheProgress. `key`: cache key or
   * `"*"` for a global floor across all keys. `intervalMs` / `minBytes`: the
   * resolved values the aggregator computed (`-1` inherits the configured
   * default). Optional so older native builds degrade gracefully - the JS
   * proxy calls it through a `typeof`-guard and the per-subscriber JS throttle
   * still applies.
   */
  setProgressCadence?(options: {
    cacheId: string;
    kind: number;
    key: string;
    intervalMs: number;
    minBytes: number;
  }): Promise<void>;
  /** Remove a cadence override set via {@link setProgressCadence}; relaxes to the default. */
  clearProgressCadence?(options: {
    cacheId: string;
    kind: number;
    key: string;
  }): Promise<void>;

  /**
   * Resolve the cache key for `(url, options)` *without* dispatching
   * a fetch. Lets `Handle` install per-key listeners *before* `get()`
   * so a fast cache-hit can't fire events between the two calls.
   */
  resolveCacheKey(options: {
    cacheId: string;
    url: string;
    cacheKey?: string;
    includeQueryString?: boolean;
  }): Promise<{ key: string }>;

  // Sweep / Activity
  markActive(options: { cacheId: string }): Promise<void>;
  /**
   * Flush coalesced index changes to the backing store now - the explicit
   * lifecycle durability point (index-persistence design §5.6). Web also
   * flushes automatically on pagehide/hidden (`indexPersistence.flushOnHidden`).
   */
  flushIndex(options: { cacheId: string }): Promise<void>;
  /**
   * Run a storage-pressure check now (storage-pressure design). Native-only;
   * resolves `{ evictedBytes: 0 }` on web (browsers already treat origin
   * storage as evictable). `deviceFreeBytes` omitted or `-1` = the native layer
   * measures free space itself; `signalled: true` marks the check as
   * OS-signal-driven (bypasses the threshold gate). Resolves with the number
   * of bytes evicted (0 = no pressure / cooldown / disabled).
   */
  checkStoragePressure(options: {
    cacheId: string;
    deviceFreeBytes?: number;
    signalled?: boolean;
  }): Promise<{ evictedBytes: number }>;
  runProactiveSweep(options: { cacheId: string }): Promise<{ evicted: number }>;
  runIdleSweep(options: { cacheId: string }): Promise<{ evicted: number }>;
  runBackgroundSweep(options: { cacheId: string }): Promise<{ evicted: number }>;

  // Events
  /**
   * Register the native-side filter for `eventType` (one C++ callback per type,
   * refcounted across JS subscribers) and return its `listenerId`. Pair with
   * `addListener('MediaCacheEvent', cb)` to receive the broadcast, and
   * [removeCacheListener] to detach.
   *
   * `everyMs` (optional) makes this a **cache-level producer-cadence** subscriber:
   * it contributes a *global* floor across every key for the finest requested
   * interval - the keyless analogue of `Handle.on(type, cb, { everyMs })` and a
   * mirror of RN's `MediaCache.on(type, cb, { everyMs })`. Only meaningful for
   * high-frequency progress types (`downloadProgress` / `cacheProgress`); ignored
   * otherwise. The floor is tied to the returned `listenerId` and relaxed when
   * you call [removeCacheListener]. No-op on native builds without
   * `setProgressCadence`.
   */
  on(options: {
    cacheId: string;
    eventType: EventType;
    everyMs?: number;
  }): Promise<{ listenerId: string }>;
  removeCacheListener(options: { cacheId: string; listenerId: string }): Promise<void>;

  // ── Composite members (control-plane + opt-in Layer-2 bytes) ──────────
  //
  // "One cache entry, many parts": id-addressed members under a single
  // `parentKey`. Control-plane verbs (`has`/`list`/`evict`, and warming via
  // `get({ range })`) keep bytes native-side; bytes only cross the bridge on
  // explicit `compositeWriteMember` / `compositeReadMember` (base64, like
  // `put`). Layer-1 offset chunks (`compositeWriteChunk`/`compositeReadChunk`/
  // `compositeGetRanges`/`compositeEvictChunk`) are the offset-addressed mirror
  // of the web `cache.composite(parent)` Layer-1 surface (bytes base64 like a
  // member write).
  compositeWriteMember(options: {
    cacheId: string;
    parentKey: string;
    memberId: string;
    /** Base64-encoded member bytes. */
    data: string;
    ttlSec?: number;
  }): Promise<void>;
  compositeReadMember(options: {
    cacheId: string;
    parentKey: string;
    memberId: string;
  }): Promise<{ data: string | null }>;
  compositeHasMember(options: {
    cacheId: string;
    parentKey: string;
    memberId: string;
  }): Promise<{ value: boolean }>;
  compositeListMembers(options: {
    cacheId: string;
    parentKey: string;
  }): Promise<{ members: CompositeMemberInfo[] }>;
  compositeEvictMember(options: {
    cacheId: string;
    parentKey: string;
    memberId: string;
  }): Promise<void>;

  // ── Composite Layer-1 offset chunks (opt-in byte read/write) ──────────
  // Offset-addressed mirror of the web `cache.composite(parent)` Layer-1
  // surface: caller-chosen byte offsets (unlike id-addressed members). `data`
  // is base64 (like `put`/`compositeWriteMember`); for HLS/DASH prefer the
  // members / VideoMemberStore control-plane so bytes stay native-side.
  compositeWriteChunk(options: {
    cacheId: string;
    key: string;
    offset: number;
    /** Base64-encoded bytes. */
    data: string;
  }): Promise<void>;
  compositeReadChunk(options: {
    cacheId: string;
    key: string;
    offset: number;
    length: number;
  }): Promise<{ data: string | null }>;
  compositeGetRanges(options: {
    cacheId: string;
    key: string;
  }): Promise<{ ranges: ByteRange[] }>;
  compositeEvictChunk(options: {
    cacheId: string;
    key: string;
    offset: number;
    length: number;
  }): Promise<void>;

  // ── VideoMemberStore (per-video control-plane) ────────────────────────
  //
  // The native control-plane for HLS/DASH section warming + offline.
  // `videoMemberFetchThrough` runs the network fetch + persist natively;
  // bytes only cross the bridge for the explicit read/write/fetchThrough
  // verbs. Release the store (`destroyVideoMemberStore`) before its cache.
  createVideoMemberStore(options: {
    cacheId: string;
    config?: VideoMemberStoreConfig;
  }): Promise<{ storeId: string }>;
  destroyVideoMemberStore(options: { cacheId: string; storeId: string }): Promise<void>;
  videoMemberNote(options: {
    cacheId: string;
    storeId: string;
    url: string;
    isManifest?: boolean;
  }): Promise<void>;
  videoMemberParentKey(options: {
    cacheId: string;
    storeId: string;
  }): Promise<{ parentKey: string }>;
  videoMemberId(options: {
    cacheId: string;
    storeId: string;
    url: string;
    fromBytes?: number;
    toBytes?: number;
  }): Promise<{ memberId: string }>;
  videoMemberRead(options: {
    cacheId: string;
    storeId: string;
    url: string;
    fromBytes?: number;
    toBytes?: number;
  }): Promise<{ data: string | null }>;
  videoMemberWrite(options: {
    cacheId: string;
    storeId: string;
    url: string;
    /** Base64-encoded bytes. */
    data: string;
    kind?: MemberKind;
    fromBytes?: number;
    toBytes?: number;
  }): Promise<void>;
  /** Read-or-fetch a member honouring strategy. Rejects on a cache-only miss / network error. */
  videoMemberFetchThrough(options: {
    cacheId: string;
    storeId: string;
    url: string;
    kind?: MemberKind;
    fromBytes?: number;
    toBytes?: number;
  }): Promise<{ data: string }>;
  videoMemberSignUrl(options: {
    cacheId: string;
    storeId: string;
    url: string;
    forceRefresh?: boolean;
  }): Promise<{ url: string }>;
  videoMemberInvalidateSignedUrl(options: {
    cacheId: string;
    storeId: string;
    url: string;
  }): Promise<void>;
  /**
   * Warm a time SECTION of an HLS/DASH video into the store's single composite
   * entry - the native control-plane. The manifest is parsed natively, the
   * highest-bitrate variant is picked, its segments are windowed to
   * `[fromSeconds, toSeconds)` (omit both, or pass `toSeconds <= fromSeconds`, to warm the whole
   * video) and the init/map + distinct keys + windowed segments are fetched as
   * members. Bytes NEVER cross the bridge. On web this delegates to the JS-core
   * composite warm path. Returns the per-class member tallies.
   */
  warmVideoSection(options: {
    cacheId: string;
    /** The manifest URL (HLS `.m3u8` / DASH `.mpd`). */
    url: string;
    /**
     * Optional explicit member store. Omit for the canonical
     * `cache.warmVideoSection(url, opts)` shape (the store is implicit - created,
     * used, and released internally).
     */
    storeId?: string;
    fromSeconds?: number;
    toSeconds?: number;
    /**
     * Which rendition to materialise, as a `bitrate` string (default
     * `'highest'`): `'highest'`/`'auto'` = highest bitrate, `'lowest'` = lowest,
     * or a bits/sec cap (`'2500000'`/`'2500k'`/`'2.5M'`) = highest rendition at
     * or below the cap. Same form as {@link StreamingSessionOptions.bitrate}.
     */
    bitrate?: string;
    /** Force the adaptive container; omit to sniff `.m3u8` → HLS / `.mpd` → DASH. */
    format?: 'hls' | 'dash';
  }): Promise<{ membersWarmed: number; membersFailed: number }>;

  // Streaming
  createStreamingSession(options: {
    cacheId: string;
    key: string;
    url: string;
    /**
     * Full streaming option bundle ([StreamingSessionOptions]) - the same
     * `ttl`/`tags`/`headers`/`priority`/`retry`/`pinned`/`strategy` request
     * shape as `get()`, plus streaming-only fields (`downloadMode`,
     * `prefetchBytes`/`prefetchSeconds`, `fetchAheadSeconds`,
     * `videoStorageMode`, `videoEvictionMode`, `chunkSizeBytes`). Makes the
     * streamed video a first-class cache entry. Signed-URL resolution runs in
     * JS (resolved URL passed to native).
     */
    options?: StreamingSessionOptions;
  }): Promise<StreamingSessionResult>;
  /**
   * Feed-style stream prefetch - the native analogue of web `cache.stream()`
   * called without attaching a player. Registers `key` as a first-class cache
   * entry (so the warmed bytes obey TTL/tags/eviction and the manifest is
   * written) and warms just its head - `options.prefetchBytes` (preferred) or
   * `options.prefetchSeconds` - then forgets it. No session is created/kept; a
   * later `createStreamingSession`/`createPlayer` for the same key resumes from
   * the cached head. Ideal for warming many near-viewport feed items cheaply.
   */
  prefetchStream(options: {
    cacheId: string;
    url: string;
    /** Full streaming option bundle. The cache key comes from `options.cacheKey` (falling back to the URL). See [StreamingSessionOptions]. */
    options?: StreamingSessionOptions;
  }): Promise<void>;
  destroyStreamingSession(options: { cacheId: string; sessionId: string }): Promise<void>;
  requestRange(options: { cacheId: string; sessionId: string; fromBytes: number; toBytes: number }): Promise<void>;
  sessionPlayerIdle(options: { cacheId: string; sessionId: string }): Promise<void>;
  getBufferedRanges(options: { cacheId: string; key: string }): Promise<{ ranges: ByteRange[] }>;

  // ── Inline video player (hole-punch pattern) ─────────────────────
  //
  // On native, creates an AVPlayer (iOS) or ExoPlayer (Android) behind
  // the transparent WebView.  The `<media-cache-player>` web component
  // calls updatePlayerBounds automatically on scroll/resize.
  // On web, embeds an HTML <video> with optional MSE caching.

  createPlayer(options: {
    cacheId: string;
    url: string;
    /** MIME type with codecs for MSE (web only). */
    mimeType?: string;
    /**
     * Where to position the native player view relative to the WebView.
     * - `'overlay'` (default) - above the WebView. Always visible, but may
     *   overlap web UI like navigation bars when scrolling.
     * - `'behind'` - below the WebView. The player is visible through a
     *   transparent region in the web page, so it naturally clips under nav bars
     *   and the status bar. Requires transparent CSS backgrounds on ancestors
     *   of the `<media-cache-player>` element.
     */
    playerPosition?: 'overlay' | 'behind';
    /**
     * Which playback tier the native player runs:
     * - `'stream'` (default) - stream-while-cache. The player is fed from the
     *   cache `MediaCacheDataSource` / resource loader and plays progressively while
     *   downloading.
     * - `'download'` - download-then-play. The caller has already run
     *   `MediaCache.get()` to fully download the file and passes its local path
     *   via `localSrc`. The native player plays that finished local file with a
     *   plain data source - no cache data source / resource loader in the
     *   playback path - while still using the overlay / hole-punch stacking.
     */
    playbackMode?: 'stream' | 'download';
    /**
     * Local file path (native) or blob/object URL (web) of the fully-downloaded
     * media, as returned by `MediaCache.get().src`. Required when
     * `playbackMode === 'download'`; ignored otherwise.
     */
    localSrc?: string;
    /**
     * Full streaming option bundle ([StreamingSessionOptions]) applied to the
     * streamed entry in the `'stream'` tier - the same `get()` request shape
     * plus the streaming-only fields (`downloadMode`, `prefetchBytes`/
     * `prefetchSeconds`, `fetchAheadSeconds`, `videoStorageMode`,
     * `videoEvictionMode`, `chunkSizeBytes`). Makes the streamed video a
     * first-class cache entry. Signed-URL resolution runs in JS (resolve and
     * pass the resolved `url`). Ignored in the `'download'` tier (use `get()`
     * options there).
     */
    options?: StreamingSessionOptions;
    /** Mute audio. Required for autoplay-with-sound policies on web. */
    muted?: boolean;
    /** Loop playback when it reaches the end. */
    loop?: boolean;
    /** Audio volume, 0..1. Defaults to 1. */
    volume?: number;
    /** Playback speed multiplier (1 = normal). */
    rate?: number;
  }): Promise<{ playerId: string; cacheKey: string }>;

  updatePlayerBounds(options: {
    playerId: string;
    x: number;
    y: number;
    width: number;
    height: number;
    /**
     * Visible content rect edges in physical pixels. In "behind" mode the
     * native view is masked so it cannot render outside this rect - ensuring
     * it clips under headers, tab bars, and side panels.
     * Each edge is optional; omitted edges are unconstrained.
     */
    clipTop?: number;
    clipBottom?: number;
    clipLeft?: number;
    clipRight?: number;
  }): Promise<void>;

  playerPlay(options: { playerId: string }): Promise<void>;
  playerPause(options: { playerId: string }): Promise<void>;
  playerSeek(options: { playerId: string; positionMs: number }): Promise<void>;
  playerSetFullscreen(options: { playerId: string; fullscreen: boolean }): Promise<void>;

  /** Mute/unmute the player's audio. */
  playerSetMuted(options: { playerId: string; muted: boolean }): Promise<void>;
  /** Set audio volume (0..1). */
  playerSetVolume(options: { playerId: string; volume: number }): Promise<void>;
  /** Set playback speed (1 = normal). */
  playerSetRate(options: { playerId: string; rate: number }): Promise<void>;
  /** Enable/disable looping. */
  playerSetLoop(options: { playerId: string; loop: boolean }): Promise<void>;

  destroyPlayer(options: { playerId: string }): Promise<void>;

  /** Enable/disable touch pass-through for a player region on native. */
  setPlayerTouchEnabled(options: { playerId: string; enabled: boolean }): Promise<void>;

  addListener(
    eventName: 'videoPlaybackEvent',
    listenerFunc: (event: VideoPlaybackEvent) => void,
  ): Promise<{ remove: () => Promise<void> }>;

  /**
   * Listen for **cache** progress on a streaming player - cached bytes /
   * percent / byte `ranges`, distinct from `videoPlaybackEvent` (which reports
   * playback position). Use the `ranges` with `mapBytesToTimeline()` to draw a
   * cached-range buffer bar. Emitted on web, Android, and iOS for streaming
   * players (`mode: 'stream'`).
   */
  addListener(
    eventName: 'videoCacheProgress',
    listenerFunc: (event: VideoCacheProgressEvent) => void,
  ): Promise<{ remove: () => Promise<void> }>;

  /**
   * Listen for cache lifecycle events. Pair with [on] to register the
   * specific [EventType]s you care about - `on()` installs the native-side
   * filter (one C++ callback per type, refcounted across JS subscribers),
   * `addListener('MediaCacheEvent', cb)` receives the broadcast.
   *
   * Use [removeCacheListener] to detach the native filter when done; the
   * returned `remove()` only detaches the JS-side broadcast handler.
   */
  addListener(
    eventName: 'MediaCacheEvent',
    listenerFunc: (event: MediaCacheEventPayload) => void,
  ): Promise<{ remove: () => Promise<void> }>;

  /**
   * Log records forwarded from below the WebView - the Kotlin/Swift SDK and
   * the C++ core under it.
   *
   * Subscribed automatically when a `logger` is configured, so apps do not
   * normally touch this; it is here for hosts that want the raw stream.
   */
  addListener(
    eventName: 'MediaCacheLogEvent',
    listenerFunc: (event: MediaCacheLogEventPayload) => void,
  ): Promise<{ remove: () => Promise<void> }>;
}

/**
 * One structured log record, already levelled and already redacted by the side
 * that emitted it.
 */
export interface MediaCacheLogEventPayload {
  cacheId: string;
  /** Severity name - never `silent`, which is a threshold rather than a level. */
  level: string;
  /** A stable name from `LogEvents`, such as `download.failed`. */
  event: string;
  /** Structured fields keyed by `LogFields` names. */
  context?: Record<string, unknown>;
}

/**
 * Payload broadcast by the plugin on every registered cache event.
 *
 * `cacheId` lets a single global `addListener('MediaCacheEvent', …)`
 * disambiguate events when multiple `MediaCache` instances are active.
 */
export interface MediaCacheEventPayload {
  cacheId: string;
  type: EventType;
  key: string;
  sizeBytes: number;
  percent: number;
  /**
   * Bytes received so far for an in-flight download. Populated on
   * `downloadProgress` (zero on other event types). Carried across the
   * bridge - identically by the web, Android, and iOS cores - so the
   * JS-side `Handle` throttler can byte-delta gate without a second
   * round-trip. Mirrors the RN `CacheEvent.bytesReceived` field.
   */
  bytesReceived?: number;
  /**
   * Total bytes expected for the download (from `Content-Length`); `0`
   * when the server didn't advertise a size (treat as "unknown total").
   * Same cross-core parity rationale as `bytesReceived`.
   */
  totalBytes?: number;
  /**
   * Why, on the negative-cache events (`fetchSuppressed`,
   * `failureRemembered`, `failureCleared`) and on an eviction. Absent
   * elsewhere. Same field as [CacheEvent.reason] - this is the raw bridge
   * payload that `MediaCache.on(...)` hands to its callback.
   */
  reason?: string;
  /**
   * Negative-cache payload; see [CacheEvent.httpStatus]. Each field is sent
   * only when it has a value, so a suppression that never got a response has
   * no `httpStatus` rather than a zero.
   */
  httpStatus?: number;
  consecutiveFailures?: number;
  suppressUntil?: number;
}

export interface VideoPlaybackEvent {
  playerId: string;
  currentTime?: number;
  duration?: number;
  isPlaying?: boolean;
  cacheKey?: string;
  error?: string;
}

/**
 * **Cache** progress for a streaming player (mirrors the web `cacheProgress`
 * event). Use `ranges` + `totalSize` with `mapBytesToTimeline()` to render a
 * cached-range buffer bar.
 */
export interface VideoCacheProgressEvent {
  playerId: string;
  /** Total bytes cached so far across all ranges. */
  cachedBytes: number;
  /** Resource size in bytes (0 if not yet known). */
  totalSize: number;
  /** Cached percentage (0–100). */
  percent: number;
  /** Cached byte ranges `[{ fromBytes, toBytes }]` (toBytes exclusive). */
  ranges: ByteRange[];
  cacheKey?: string;
}
