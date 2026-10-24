#import <Foundation/Foundation.h>

NS_ASSUME_NONNULL_BEGIN

@interface MCGetResult : NSObject
@property (nonatomic, copy, readonly) NSString *uri;
@property (nonatomic, readonly) BOOL fromCache;
/**
 * YES when the get failed and a plugin's `handlerDidError` answered it with
 * another stored entry: `cacheKey` is that entry's and `error` is nil.
 */
@property (nonatomic, readonly) BOOL fromFallback;
@property (nonatomic, readonly) int64_t sizeBytes;
@property (nonatomic, copy, readonly) NSString *cacheKey;
@property (nonatomic, copy, readonly, nullable) NSString *error;
/**
 * Stable code for a failure; nil on success and for failures that only have a
 * message. The one value today is `REQUEST_SUPPRESSED` - the negative cache
 * answered from a remembered failure and no request was made.
 */
@property (nonatomic, copy, readonly, nullable) NSString *errorCode;
/**
 * The body of a network-only result, held in memory (`uri` is empty then).
 * Wraps the C++ buffer without copying it. nil for every stored result.
 */
@property (nonatomic, readonly, nullable) NSData *body;
@end

@interface MCCacheStats : NSObject
@property (nonatomic, readonly) int64_t totalSizeBytes;
@property (nonatomic, readonly) int64_t maxSizeBytes;
@property (nonatomic, readonly) int entryCount;
@property (nonatomic, readonly) double usagePercent;
@property (nonatomic, readonly) int activeDownloads;
@property (nonatomic, readonly) int queuedDownloads;
@end

@interface MCCacheMetrics : NSObject
@property (nonatomic, readonly) int64_t totalRequests;
@property (nonatomic, readonly) int64_t cacheHits;
@property (nonatomic, readonly) int64_t cacheMisses;
@property (nonatomic, readonly) double hitRate;
@property (nonatomic, readonly) int64_t totalBytesDownloaded;
@property (nonatomic, readonly) int64_t totalBytesServedFromCache;
@property (nonatomic, readonly) int64_t bandwidthSaved;
@property (nonatomic, readonly) double bandwidthSavedPercent;
@property (nonatomic, readonly) double avgCacheLatencyMs;
@property (nonatomic, readonly) double avgNetworkLatencyMs;
@property (nonatomic, readonly) int64_t totalErrors;
@property (nonatomic, readonly) int64_t totalRetries;
@property (nonatomic, readonly) int64_t failedDownloads;
@property (nonatomic, readonly) int activeDownloads;
@property (nonatomic, readonly) int queuedDownloads;
@property (nonatomic, readonly) int completedDownloads;
/// Requests the negative cache answered from a remembered failure - the origin
/// round-trips it saved. 0 while negative caching is disabled.
@property (nonatomic, readonly) int64_t suppressedRequests;
/// Failure records currently held. A gauge, not a running total.
@property (nonatomic, readonly) int64_t activeFailures;
@end

@interface MCCacheEntryObj : NSObject
@property (nonatomic, copy, readonly) NSString *cacheKey;
@property (nonatomic, copy, readonly) NSString *url;
@property (nonatomic, readonly) int64_t totalSize;
@property (nonatomic, readonly) int64_t cachedBytes;
@property (nonatomic, readonly) BOOL complete;
@property (nonatomic, readonly) BOOL pinned;
@property (nonatomic, readonly) int64_t chunkIndex;
@property (nonatomic, readonly) int chunkCount;
@property (nonatomic, readonly) int cachedChunkCount;
@property (nonatomic, copy, readonly, nullable) NSString *videoEvictionMode;
@property (nonatomic, copy, readonly, nullable) NSString *filename;
@property (nonatomic, readonly) int64_t createdAt;
@property (nonatomic, readonly) int64_t lastAccessedAt;
@property (nonatomic, readonly) int64_t expiresAt;

// ── Persisted request defaults ────────────────────────────────
// Populated last-write-wins by every successful put()/get() and replayed by
// the 3-tier resolver on later refetches. -1 / nil means "unset" (falls
// through to cache-config at resolve time).
@property (nonatomic, copy, readonly, nullable) NSString *requestStrategy; // strategy type; nil = unset
@property (nonatomic, readonly) int32_t requestPriority;       // -1 = unset
@property (nonatomic, readonly) int requestIgnoreServerHeaders;// -1, 0, 1
@property (nonatomic, readonly) int requestIncludeQueryString; // -1, 0, 1
@property (nonatomic, readonly) BOOL refetchable;
@property (nonatomic, copy, readonly, nullable) NSString *credentials;
@property (nonatomic, copy, readonly, nullable) NSString *naming;
@property (nonatomic, copy, readonly, nullable) NSString *version;
@property (nonatomic, copy, readonly, nullable) NSString *retryConfigJson;
@property (nonatomic, copy, readonly, nullable) NSDictionary<NSString *, NSString *> *requestHeaders;
@property (nonatomic, copy, readonly) NSArray<NSString *> *tags;
@end

@interface MCSyncResult : NSObject
@property (nonatomic, readonly) int orphanedEntries;
@property (nonatomic, readonly) int orphanedFiles;
@property (nonatomic, readonly) int removedFiles;
@property (nonatomic, readonly) int repairedEntries;
@end

/// What `revalidate:force:` did. Raw values match the C API's MC_REVALIDATE_*.
typedef NS_ENUM(NSInteger, MCRevalidateStatus) {
    MCRevalidateStatusUpdated = 0,
    MCRevalidateStatusNotModified = 1,
    MCRevalidateStatusFailed = 2,
    MCRevalidateStatusUnsupported = 3,
};

@interface MCRevalidateResult : NSObject
@property (nonatomic, readonly) MCRevalidateStatus status;
@property (nonatomic, copy, readonly) NSString *cacheKey;
@property (nonatomic, readonly) int64_t sizeBytes;
@property (nonatomic, copy, readonly) NSString *uri;
@property (nonatomic, copy, readonly, nullable) NSString *error;
/// `ENTRY_NOT_FOUND`, `NO_SOURCE_URL`, `REQUEST_SUPPRESSED`, ... when failed.
@property (nonatomic, copy, readonly, nullable) NSString *errorCode;
/// `partial`, `video`, `composite` or `member` when unsupported.
@property (nonatomic, copy, readonly, nullable) NSString *reason;
@end

@interface MCByteRange : NSObject
@property (nonatomic, readonly) int64_t fromBytes;
@property (nonatomic, readonly) int64_t toBytes;
@end

@interface MCCacheEvent : NSObject
@property (nonatomic, readonly) int type;
@property (nonatomic, copy, readonly) NSString *cacheKey;
@property (nonatomic, readonly) int64_t sizeBytes;
@property (nonatomic, readonly) double percent;
/// Bytes received so far. Populated on `DownloadProgress` events.
/// `0` on non-download events or when the source can't report bytes.
@property (nonatomic, readonly) int64_t bytesReceived;
/// Total bytes (Content-Length). `0` = unknown (chunked transfer
/// encoding / server omitted Content-Length).
@property (nonatomic, readonly) int64_t totalBytes;
/// Merged cached byte ranges (`[fromBytes, toBytes)`) at emit time. Populated only on
/// `.cacheProgress` events whose subscription opted in via `wantsRanges` - lets
/// a buffer bar render straight from the payload with no `bufferedRanges:`
/// round-trip. Empty on every other event / when ranges weren't requested.
@property (nonatomic, copy, readonly) NSArray<MCByteRange *> *ranges;
/// Why, where the core has something to say: the failure discriminant on the
/// negative-cache events, the cause on an eviction. `nil` elsewhere.
@property (nonatomic, copy, readonly, nullable) NSString *reason;
/// Negative-cache payload (`.fetchSuppressed` / `.failureRemembered` /
/// `.failureCleared`); `0` on every other event type. `httpStatus` is 0 for a
/// transport failure - there was no response to read a status from - and
/// `suppressUntil` is 0 while a failure is still only counting towards its
/// status's `after` threshold, so nothing is suppressed yet.
@property (nonatomic, readonly) int httpStatus;
@property (nonatomic, readonly) int consecutiveFailures;
@property (nonatomic, readonly) int64_t suppressUntil;
@end

typedef void(^MCEventHandler)(MCCacheEvent *event);

/// Receives one structured log record from the C++ core.
///
/// Separate from the Swift `MediaCacheLogger` protocol because the boundary
/// needs a plain block and an integer level; the enum and the public contract
/// stay on the Swift side of it.
///
/// Called on arbitrary native threads - download workers, the index flusher,
/// eviction, sync - never guaranteed to be the main thread.
typedef void(^MCLogHandler)(int32_t level, NSString *event, NSDictionary<NSString *, id> *context);
typedef void(^MCCancellable)(void);

@interface MCSignedUrlResult : NSObject
@property (nonatomic, copy, readonly) NSString *url;
@property (nonatomic, readonly) int64_t expiresAt;
- (instancetype)initWithUrl:(NSString *)url expiresAt:(int64_t)expiresAt;
@end

typedef MCSignedUrlResult* _Nonnull (^MCSignedUrlResolverBlock)(NSString * _Nonnull cacheKey);

@interface MCGetOptions : NSObject
/// Strategy type; nil = unset (the entry's stored type, then the cache level).
@property (nonatomic, copy, nullable) NSString *strategy;
/// One-off strategy options as a JSON object of scalars; nil = none.
@property (nonatomic, copy, nullable) NSString *strategyConfigJson;
@property (nonatomic) int64_t ttl;
@property (nonatomic, copy, nullable) NSString *cacheKey;
@property (nonatomic) BOOL ignoreServerHeaders;
@property (nonatomic, copy) NSArray<NSString *> *tags;
@property (nonatomic, copy) NSDictionary<NSString *, NSString *> *headers;
@property (nonatomic) BOOL pinned;
@property (nonatomic, copy, nullable) MCSignedUrlResolverBlock resolveSignedUrl;
@property (nonatomic) int includeQueryString;  // tri-state: -1=config default, 0=false, 1=true
/// JSON-encoded RetryPolicy override. See CMediaCache.h for schema.
/// Nil = use cache-level policy. Partial objects shallow-merge over the cache policy.
@property (nonatomic, copy, nullable) NSString *retryConfigJson;
/// JSON-encoded NegativeCacheConfig override, sparse-merged over the cache
/// policy. Nil = use the cache policy. `{"consult":false}` bypasses an active
/// suppression window for this one request without erasing the history.
@property (nonatomic, copy, nullable) NSString *negativeCacheJson;
/// Transport timeouts in ms; 0 (default) = inherit the cache-level value.
@property (nonatomic) int64_t connectTimeoutMs;
@property (nonatomic) int64_t stallTimeoutMs;
/// Cap on a body held in memory, in bytes; 0 (default) = inherit the cache-level value.
@property (nonatomic) int64_t maxInMemoryBodyBytes;
/// DownloadPriority for this request. Mirrors `mediacache::DownloadPriority`:
/// 0=High, 1=Normal, 2=Low, 3=Background. Default: 1 (Normal). Any out-of-range
/// value is interpreted by the C++ engine as "use default" (Normal).
@property (nonatomic) int32_t priority;

// ── Persisted request defaults (mirror of CacheRequestOptions) ─────────
// All optional. nil string / -1 int = "unset" (falls through to cache config).
@property (nonatomic, copy, nullable) NSString *credentials;
@property (nonatomic, copy, nullable) NSString *naming;
@property (nonatomic, copy, nullable) NSString *filename;
@property (nonatomic, copy, nullable) NSString *version;
/// `1` = caller explicitly chose `priority` (overrides entry-stored default).
@property (nonatomic) int prioritySet;
/// Per-session head-prefetch for streaming (mirrors web cache.stream()'s
/// prefetchBytes/prefetchSeconds). 0 = no per-session prefetch → fall back to
/// the cache-level VideoPrefetchDefaults. Explicit bytes win over seconds.
@property (nonatomic) int64_t prefetchBytes;
@property (nonatomic) int64_t prefetchSeconds;
/// Per-item video shape overrides, as tri-state ints so that "unset" survives a
/// zeroed struct: 0 = inherit the cache-level setting, 1 = whole, 2 = chunk.
/// Mirror `CacheConfig.videoStorageMode` / `.videoEvictionMode`.
@property (nonatomic) int videoStorageMode;
@property (nonatomic) int videoEvictionMode;
/// Per-item chunk unit in bytes. 0 = inherit the cache-level `chunkSizeBytes`.
@property (nonatomic) int64_t chunkSizeBytes;
/// Per-session sliding fetch-ahead window for streaming, in SECONDS - the amount
/// of video kept buffered AHEAD of the playhead (distinct from the one-shot head
/// warm prefetchBytes/prefetchSeconds). 0 = unset → C++ default (10s). Mapped to
/// StreamingConfig.prefetchWindowMs (seconds → ms) at the C++ boundary.
@property (nonatomic) int64_t fetchAheadSeconds;
/// Optional BYTE range for a slice get(). Both -1 (default) → whole-resource get.
/// When set (toBytes > fromBytes >= 0) the get routes into the composite offset
/// path: serve the slice from cached bytes, gap-fill missing sub-ranges over a
/// ranged HTTP request, persist them under the same key. End is EXCLUSIVE. Read
/// the bytes back with `readBlockingCacheKey:fromBytes:toBytes:` (spans segments). The result
/// `uri` is populated only for SPARSE storage; for SEGMENTED keys it is empty.
@property (nonatomic) int64_t fromBytes;
@property (nonatomic) int64_t toBytes;
/// Optional SECONDS window for a slice get() of a progressive (single-file) MP4.
/// Both -1 (default) → unset. Honoured only when no byte range is given
/// (toSeconds > fromSeconds >= 0): the get probes the head, locates+parses the
/// moov, converts the window to bytes proportionally, then runs the byte path.
@property (nonatomic) double fromSeconds;
@property (nonatomic) double toSeconds;
/// Opaque per-call identity for subscriber-aware cancellation. `0` (default) =
/// none. Several `get`s for one key share a single transfer, so `Handle.cancel`
/// passes this to `cancelDownload:requestId:` to withdraw just its own caller
/// rather than stopping the download for everyone waiting on it.
@property (nonatomic) uint64_t requestId;
@end

/// One entry in a batch `prefetch:` call - a URL plus its own (nullable)
/// per-URL options. Mirror of C++ `mediacache::PrefetchItem`. `options` nil ⇒
/// inherit the shared/cache defaults wholesale; a per-URL `cacheKey` (the only
/// place one can be set for a batch) lives on `options`.
@interface MCPrefetchItem : NSObject
@property (nonatomic, copy) NSString *url;
@property (nonatomic, strong, nullable) MCGetOptions *options;
- (instancetype)initWithUrl:(NSString *)url options:(nullable MCGetOptions *)options;
@end

/// One member of a composite entry (mirror of C++ `mediacache::MemberInfo`).
@interface MCCompositeMemberInfo : NSObject
@property (nonatomic, copy, readonly) NSString *memberId;
@property (nonatomic, readonly) int64_t offset;
@property (nonatomic, readonly) int64_t len;
/// YES when the parent's byte coverage fully spans this member's slot.
@property (nonatomic, readonly) BOOL present;
@end

/// Config for a per-video member store (mirror of C++ `VideoMemberStoreConfig`).
@interface MCVideoMemberStoreConfig : NSObject
/// Strategy type whose streaming behaviour gates member reads, writes and
/// fetches; nil = the cache level.
@property (nonatomic, copy, nullable) NSString *strategy;
/// Per-class TTLs in seconds; -1 = unset.
@property (nonatomic) int64_t manifestTtl;
@property (nonatomic) int64_t segmentTtl;
@property (nonatomic) int64_t keyTtl;
/// Headers sent with every member fetch.
@property (nonatomic, copy, nullable) NSDictionary<NSString *, NSString *> *headers;
@property (nonatomic) BOOL includeQueryString;
/// Explicit composite parent identity (the "cache key"). Nil/empty → derive the
/// parent key from the first manifest/segment URL (legacy). Non-nil → grouped
/// under one video entry while URLs are still used for fetches + member ids.
@property (nonatomic, copy, nullable) NSString *cacheKey;
/// Adaptive members are always chunk-stored - segments are already separate
/// objects - so only the eviction unit is a choice here: 0 = inherit, 1 = whole
/// (the video is one candidate), 2 = chunk (segments reclaim individually).
@property (nonatomic) int videoEvictionMode;
@property (nonatomic) int64_t chunkSizeBytes;
/// "hls" | "dash" | nil (informational).
@property (nonatomic, copy, nullable) NSString *format;
/// Per-store signed-URL resolver. Nil → inherit the cache-level resolver.
@property (nonatomic, copy, nullable) MCSignedUrlResolverBlock resolveSignedUrl;

// ── Parent-entry request defaults (mirror MCGetOptions) ───────────────
// Applied to the single parent CacheEntry when the first member lands, so the
// video obeys the same TTL / tag / pin / priority / retry / credentials rules
// as a get(). Same 3-tier inheritance (per-call > entry > cache config).
/// Parent-entry TTL in seconds; -1 (or 0) = inherit the cache default.
@property (nonatomic) int64_t ttl;
/// Tags stamped on the parent entry.
@property (nonatomic, copy, nullable) NSArray<NSString *> *tags;
/// Pin the parent entry - survives eviction sweeps (offline downloads).
@property (nonatomic) BOOL pinned;
/// DownloadPriority raw value 0..3, or <0 = unset.
@property (nonatomic) int32_t priority;
/// Credentials mode ("include" | "omit" | "same-origin") or nil.
@property (nonatomic, copy, nullable) NSString *credentials;
/// Content version stamp on the parent entry (web `version`), or nil.
@property (nonatomic, copy, nullable) NSString *version;
/// Tristate ignore-server-headers: -1 unset, 0 false, 1 true.
@property (nonatomic) int32_t ignoreServerHeaders;
/// Partial retry-policy override as a JSON string, or nil.
@property (nonatomic, copy, nullable) NSString *retryConfigJson;
/// Member-fetch transport timeouts in ms; 0 (default) = inherit the cache-level value.
@property (nonatomic) int64_t connectTimeoutMs;
@property (nonatomic) int64_t stallTimeoutMs;
@end

/// Member kinds - drive per-class TTL. Match C++ `mediacache::MemberKind`.
typedef NS_ENUM(int32_t, MCMemberKind) {
    MCMemberKindManifest = 0,
    MCMemberKindSegment = 1,
    MCMemberKindKey = 2,
};

/// Stateful per-video member store (mirror of C++ `VideoMemberStore`). One per
/// video; borrows the cache's composite/range storage + HTTP client, so it MUST
/// be released before its owning MCNativeCache.
@interface MCVideoMemberStore : NSObject
/// Note a request so the parent key / master manifest can be established.
- (void)note:(NSString *)url isManifest:(BOOL)isManifest;
/// Resolved parent key (empty until the first note/fetch).
- (NSString *)parentCacheKey;
/// Member id for `url` (+ optional byte range). Pass fromBytes < 0 for "no
/// range"; toBytes < 0 with fromBytes >= 0 means open-ended. Master → "manifest".
- (NSString *)memberIdForUrl:(NSString *)url
                  fromBytes:(int64_t)fromBytes
                    toBytes:(int64_t)toBytes;
/// Cache read honouring strategy; nil on miss / network-first|only gate.
/// fromBytes < 0 = whole member.
- (nullable NSData *)read:(NSString *)url
               fromBytes:(int64_t)fromBytes
                 toBytes:(int64_t)toBytes;
/// Persist a member (no-op for cache-only). fromBytes < 0 = whole member.
- (void)write:(NSString *)url
         data:(NSData *)data
         kind:(MCMemberKind)kind
   fromBytes:(int64_t)fromBytes
     toBytes:(int64_t)toBytes;
/// Read-or-fetch a member honouring strategy (network fetch on a miss; re-signs +
/// retries once on 401/403; fetched bytes are written back). Returns nil and sets
/// `error` on a cache-only miss / network error.
- (nullable NSData *)fetchThrough:(NSString *)url
                             kind:(MCMemberKind)kind
                       fromBytes:(int64_t)fromBytes
                         toBytes:(int64_t)toBytes
                            error:(NSError * _Nullable * _Nullable)error;
/// Mint the network fetch URL via the resolver (reuse-until-expiry). Returns
/// `url` unchanged when no resolver is configured.
- (NSString *)signUrl:(NSString *)url forceRefresh:(BOOL)forceRefresh;
/// Drop any cached signed URL for `url` so the next sign re-resolves.
- (void)invalidateSignedUrl:(NSString *)url;
@end

@interface MCStreamingSession : NSObject
- (void)requestRangeFrom:(int64_t)fromBytes to:(int64_t)toBytes;
- (void)setTotalSize:(int64_t)totalSize;
/// The resource size this session knows, -1 while unknown.
- (int64_t)totalSize;
- (void)playerIdle;
/// Teardown: cancel this session's in-flight download so its cached bytes stop
/// being eviction-protected. Unlike -playerIdle (a no-op in full mode so a
/// paused player keeps buffering), this stops the download outright. Call when
/// the session is being retired (e.g. the resource-loader delegate deinits).
- (void)abortSession;
@end

@interface MCNativeCache : NSObject

- (instancetype)initWithBasePath:(NSString *)basePath
                    maxSizeBytes:(int64_t)maxSize
                        strategy:(nullable NSString *)strategy
              strategyConfigJson:(nullable NSString *)strategyConfigJson
                  strategiesJson:(nullable NSString *)strategiesJson
                             ttl:(int64_t)ttl
           maxConcurrentDownloads:(int)maxDownloads
              cleanupIntervalMs:(int64_t)cleanupMs
       downloadProgressIntervalMs:(int)downloadProgressIntervalMs
        downloadProgressMinBytes:(int64_t)downloadProgressMinBytes
          cacheProgressIntervalMs:(int)cacheProgressIntervalMs
           cacheProgressMinBytes:(int64_t)cacheProgressMinBytes
                        logLevel:(int32_t)logLevel
                      logHandler:(nullable MCLogHandler)logHandler
                    forwardTrace:(BOOL)forwardTrace
                      redactUrls:(BOOL)redactUrls
                 retryConfigJson:(nullable NSString *)retryConfigJson
                  evictionPolicy:(int32_t)evictionPolicy
               decayHalfLifeMs:(int64_t)decayHalfLifeMs
                      sizeWeight:(double)sizeWeight
                       ageWeight:(double)ageWeight
        customEvictionPolicy:(nullable void *)customEvictionPolicy
           proactiveSweepEnabled:(BOOL)proactiveSweepEnabled
          proactiveSweepTargetPct:(double)proactiveSweepTargetPct
     proactiveSweepIntervalHours:(double)proactiveSweepIntervalHours
               idleDecayEnabled:(BOOL)idleDecayEnabled
          idleDecayHalfLifeDays:(double)idleDecayHalfLifeDays
         idleDecayMinBudgetBytes:(int64_t)idleDecayMinBudgetBytes
    idleDecaySweepIntervalHours:(double)idleDecaySweepIntervalHours
               videoStorageMode:(int)videoStorageMode
              videoEvictionMode:(int)videoEvictionMode
                 chunkSizeBytes:(int64_t)chunkSizeBytes
              videoPrefetchBytes:(int64_t)videoPrefetchBytes
            videoPrefetchSeconds:(int64_t)videoPrefetchSeconds
          videoFetchAheadSeconds:(int64_t)videoFetchAheadSeconds
        videoDownloadMode:(int)videoDownloadMode
             includeQueryString:(BOOL)includeQueryString
                         layout:(NSString *)layout
                         naming:(NSString *)naming
            ignoreServerHeaders:(BOOL)ignoreServerHeaders
                        cookies:(BOOL)cookies
          resolveSignedUrl:(nullable MCSignedUrlResolverBlock)resolveSignedUrl
                        plugins:(nullable NSArray<NSValue *> *)plugins
              storageAdapterType:(nullable NSString *)storageAdapterType
        storageAdapterConfigJson:(nullable NSString *)storageAdapterConfigJson
                indexAdapterType:(nullable NSString *)indexAdapterType
          indexAdapterConfigJson:(nullable NSString *)indexAdapterConfigJson
                 indexTuningJson:(nullable NSString *)indexTuningJson
               negativeCacheJson:(nullable NSString *)negativeCacheJson
                connectTimeoutMs:(int64_t)connectTimeoutMs
                  stallTimeoutMs:(int64_t)stallTimeoutMs;

/// Create **and own** a native cache from a single JSON config document (the
/// canonical JS/RN config shape - see `mediacache::parseMediaCacheConfigJson`).
/// The SDK parses the config with the shared C++ parser, creates the platform
/// HTTP client + a `ConnectivityObserver` (when the retry policy wants one), and
/// takes ownership of the C++ cache (freed on `dealloc`). This is the
/// "SDK owns *and creates* the cache" path - framework bridges call this instead
/// of hand-building a `MediaCacheConfig` in ObjC++ and adopting the handle.
///
/// `resolveSignedUrl` is the one config field that cannot be serialized, so it
/// is passed as a callback (nil = no cache-level resolver).
///
/// Returns nil if `configJSON` is non-empty but not a parseable JSON object.
- (nullable instancetype)initWithConfigJSON:(NSString *)configJSON
                           resolveSignedUrl:(nullable MCSignedUrlResolverBlock)resolveSignedUrl;

/// As above, plus a destination for the core's log records.
///
/// `logLevel` and `redactUrls` travel inside `configJSON`, but a *sink* cannot,
/// so bridges that want records in their host language pass one here. With a nil
/// handler the core writes to the unified log itself and never calls back -
/// which is what a bridge whose host installed no logger should do, since the
/// crossing is not free.
///
/// `forwardTrace` gates the per-chunk records specifically: they fire thousands
/// of times a second, and forwarding them costs a dictionary each.
- (nullable instancetype)initWithConfigJSON:(NSString *)configJSON
                           resolveSignedUrl:(nullable MCSignedUrlResolverBlock)resolveSignedUrl
                                 logHandler:(nullable MCLogHandler)logHandler
                               forwardTrace:(BOOL)forwardTrace;

/// Adopt an already-constructed C++ `mediacache::MediaCache*` handle, **taking
/// ownership**: this `MCNativeCache` frees it on `dealloc`. Used by framework
/// bridges (e.g. the RN module) that build the C++ cache themselves - keeping
/// their rich config logic in ObjC++ - but want MediaCacheKit to own it so every
/// consumer (JSI fast path, imperative API, player) borrows one shared handle.
/// `handle` must be a non-null `mediacache::MediaCache*` cast to `void *`.
- (instancetype)initAdoptingHandle:(void * _Nonnull)handle;

/// **Borrow** an already-constructed C++ `mediacache::MediaCache*` handle WITHOUT
/// taking ownership: this `MCNativeCache` does **not** free it on `dealloc`. Used
/// when the native cache is owned elsewhere (e.g. Flutter's separate cache plugin
/// owns the `cachePtr`; its player plugin only borrows it to build cached
/// `AVPlayerItem`s). The caller must keep the handle alive for this wrapper's
/// lifetime. `handle` must be a non-null `mediacache::MediaCache*` cast to `void *`.
- (instancetype)initBorrowingHandle:(void * _Nonnull)handle;

/// The underlying `mediacache::MediaCache*` (cast to `void *`), for hot paths
/// that call the C++ core directly (JSI host functions, the player view).
/// **Borrowed** - owned by this `MCNativeCache`; do not free.
- (void * _Nonnull)cppHandle;

/// The level the core is currently filtering at, as an `mc_log_level_t`.
/// Read rather than remembered, so a cache adopted from a bridge - which built
/// its config from JSON this object never saw - still reports the truth.
@property (nonatomic, readonly) int32_t logLevel;

/// Whether the core is stripping credentials from logged URLs. Same reason.
@property (nonatomic, readonly) BOOL redactsUrls;

/// The cache-level strategy's type. Same reason.
@property (nonatomic, readonly, copy) NSString *strategy;

- (MCGetResult *)get:(NSString *)url options:(nullable MCGetOptions *)opts;
- (BOOL)has:(NSString *)cacheKey;

/// Warm N whole files, low priority, fire-and-forget. Each item runs the full
/// `get:` path (idempotent cache-first, real key resolution, honors options) on
/// a background thread; `shared` merges into each item (item wins per field,
/// `tags` unioned, `cacheKey` per-item only - a `cacheKey` on `shared` is
/// ignored). Returns immediately. Mirror of C++ `MediaCache::prefetch`.
- (void)prefetch:(NSArray<MCPrefetchItem *> *)items
          shared:(nullable MCGetOptions *)shared
NS_SWIFT_NAME(prefetch(_:shared:));

/// Insert a fully-formed blob into the cache. `url` may be nil for URL-less
/// puts - in that case `opts.cacheKey` is REQUIRED and the call returns nil
/// otherwise. Persists every field on `opts` onto the entry as a request
/// default that the 3-tier resolver replays on later refetches. Returns the
/// canonical cache key on success.
- (nullable NSString *)put:(nullable NSString *)url
                      data:(NSData *)data
                   options:(nullable MCGetOptions *)opts;

/// Variant of `put:data:options:` that adopts an existing on-disk file
/// rather than accepting bytes in memory. Hot-path optimisation for
/// callers who already have the bytes on disk (downloaded asset, exported
/// file, temp file from a share extension) - the bytes never enter
/// user-space buffers.
///
/// `srcPath` MUST be an absolute path to a regular file outside the
/// cache's storage tree. `move = YES` uses `rename(2)` semantics
/// (atomic when same filesystem; copy + unlink across filesystems);
/// `move = NO` leaves the source in place and copies the bytes.
///
/// Default storage filename = basename of `srcPath` unless
/// `opts.filename` overrides. Same option-persistence semantics as
/// `put:data:options:`. Returns the canonical cache key on success,
/// `nil` on failure (source missing/unreadable, source-inside-cache,
/// URL-less without cacheKey, write error).
- (nullable NSString *)putFromPath:(nullable NSString *)url
                           srcPath:(NSString *)srcPath
                              move:(BOOL)move
                           options:(nullable MCGetOptions *)opts
NS_SWIFT_NAME(putFromPath(_:srcPath:move:options:));

- (void)invalidate:(NSString *)cacheKey;
- (int)invalidateMany:(NSArray<NSString *> *)cacheKeys;
- (int)invalidateByTag:(NSString *)tag;
/// `soft = YES` keeps the bytes and marks the entry expired instead of deleting it.
- (void)invalidate:(NSString *)cacheKey soft:(BOOL)soft;
- (int)invalidateMany:(NSArray<NSString *> *)cacheKeys soft:(BOOL)soft;
- (int)invalidateByTag:(NSString *)tag soft:(BOOL)soft;
- (void)clear;

/// Fetch the most recent version of a cached entry now (docs/revalidate-design.md).
/// Blocks until the fetch settles - call it off the main thread.
- (MCRevalidateResult *)revalidate:(NSString *)cacheKey force:(BOOL)force
NS_SWIFT_NAME(revalidate(_:force:));

- (MCCacheStats *)stats;
- (MCCacheMetrics *)metrics;
/// Cache-level fetch-ahead default (`VideoPrefetchDefaults.bufferAheadMs`, ms).
/// Used to honor a cache-configured `fetchAheadSeconds` when a per-session
/// override isn't supplied (iOS maps it to `preferredForwardBufferDuration`).
- (int64_t)fetchAheadMs;
- (void)resetMetrics;

// ── Negative cache (docs/negative-caching-design.md) ─────────────────────
/// The failure record for a URL or key as JSON; nil when none is held.
- (nullable NSString *)failureJSONFor:(NSString *)urlOrCacheKey;
/// Forget the record for one URL or key. YES if one was held.
- (BOOL)clearFailure:(NSString *)urlOrCacheKey;
/// Forget every record. Returns how many were dropped.
- (int)clearFailures;

- (NSArray<MCCacheEntryObj *> *)listAll;
- (nullable MCCacheEntryObj *)getEntry:(NSString *)cacheKey;

/// `nil` inherits the cache's configured `sync.removeOrphanedFiles`, which is
/// not the same as `@NO` - a host that asked for deletion still gets it from a
/// bare call.
- (MCSyncResult *)sync:(nullable NSNumber *)removeOrphans;

- (MCCancellable)on:(int32_t)eventType handler:(MCEventHandler)handler;

/// Per-key event subscription - fires only when `event.cacheKey` equals `cacheKey`.
/// Backed by the C++ EventEmitter's `Map<type, Map<key, listeners>>`
/// index - emit fan-out is a single hash lookup, no key comparison runs
/// in the hot path. Used by Swift `Handle.on(_:handler:)`.
- (MCCancellable)onForCacheKey:(NSString *)cacheKey
                eventType:(int32_t)eventType
              wantsRanges:(BOOL)wantsRanges
                  handler:(MCEventHandler)handler
NS_SWIFT_NAME(onForCacheKey(_:eventType:wantsRanges:handler:));

/// Producer-side gate: returns YES when at least one cache-level OR
/// per-key listener is registered for `(eventType, key)`. Lets host code
/// skip building expensive event payloads when nobody is listening.
- (BOOL)hasListenersForCacheKey:(NSString *)cacheKey
                 eventType:(int32_t)eventType
NS_SWIFT_NAME(hasListenersForCacheKey(_:eventType:));

/// Resolve the cache key for `url + options` without dispatching a fetch.
/// Used by `Handle` to attach per-key listeners *before* `get()` so a
/// fast hit/miss can't fire events between the two calls.
- (NSString *)cacheKeyForUrl:(NSString *)url
                     options:(nullable MCGetOptions *)opts
NS_SWIFT_NAME(cacheKey(forUrl:options:));

- (NSArray<MCByteRange *> *)bufferedRangesForCacheKey:(NSString *)cacheKey;

- (void)enqueueDownloadWithCacheKey:(NSString *)cacheKey url:(NSString *)url
                    fromBytes:(int64_t)fromBytes toBytes:(int64_t)toBytes
                      priority:(int32_t)priority;
/// Stop the download for `cacheKey` outright, aborting it and discarding its partial
/// bytes even if other `get`s were sharing it.
- (void)cancelDownload:(NSString *)cacheKey;
/// Withdraw one caller's interest - the `requestId` its `get` carried - and stop
/// the download only if nobody else is waiting on it. `0`, or an unknown id with
/// nothing else registered, behaves as `cancelDownload:`.
- (void)cancelDownload:(NSString *)cacheKey requestId:(uint64_t)requestId;
- (void)cancelAllDownloads;

/**
 * Re-prioritise an in-flight download. `priority` is the raw
 * `mediacache::DownloadPriority` enum value (0=high, 1=normal, 2=low,
 * 3=background). No-op when `cacheKey` has no active download.
 */
- (void)setPriority:(NSString *)cacheKey priority:(int32_t)priority;

/**
 * Subscription-driven producer-cadence override (design §10). `kind` selects
 * the stream (0 = downloadProgress, 1 = cacheProgress); `cacheKey` is the cache key
 * or `"*"` for a global floor; `intervalMs` / `minBytes` are the resolved
 * values (a negative field inherits the configured default). The Swift SDK
 * computes the finest rate across live subscribers and pushes it here;
 * `clearProgressCadence` relaxes the key back to the default.
 */
- (void)setProgressCadence:(int32_t)kind
                  cacheKey:(NSString *)cacheKey
                intervalMs:(int32_t)intervalMs
                  minBytes:(int64_t)minBytes
NS_SWIFT_NAME(setProgressCadence(_:cacheKey:intervalMs:minBytes:));
- (void)clearProgressCadence:(int32_t)kind
                         cacheKey:(NSString *)cacheKey
NS_SWIFT_NAME(clearProgressCadence(_:cacheKey:));

/// What the cache holds for `cacheKey`; never a network-only session's bytes.
- (nullable NSData *)readBlockingCacheKey:(NSString *)cacheKey fromBytes:(int64_t)fromBytes toBytes:(int64_t)toBytes;
- (nullable NSData *)readBlockingCacheKey:(NSString *)cacheKey fromBytes:(int64_t)fromBytes toBytes:(int64_t)toBytes timeoutMs:(int64_t)timeoutMs;
/// A player's read of what `session` streams: a network-only session's bytes
/// come from its memory buffer, any other's from the cache.
- (nullable NSData *)readBlockingSession:(MCStreamingSession *)session fromBytes:(int64_t)fromBytes toBytes:(int64_t)toBytes;

/// Returns an NSData backed directly by mmap'd cache storage (zero-copy).
/// The mapping stays valid for the lifetime of the returned NSData.
- (nullable NSData *)mappedDataForCacheKey:(NSString *)cacheKey;

- (int64_t)getTotalSize:(NSString *)cacheKey;

- (MCStreamingSession *)createSessionWithCacheKey:(NSString *)cacheKey
                                         url:(NSString *)url
                            downloadMode:(int32_t)downloadMode
                               cacheStrategy:(nullable NSString *)cacheStrategy;

/// Streaming session with the full per-request option bundle. `options` may be
/// nil (equivalent to the 4-arg variant). A `strategy` on `options` wins over
/// the positional `cacheStrategy`; nil for both means the cache level. The
/// video shape for this stream comes from
/// `options.videoStorageMode`/`.videoEvictionMode`/`.chunkSizeBytes`.
- (MCStreamingSession *)createSessionWithCacheKey:(NSString *)cacheKey
                                         url:(NSString *)url
                                downloadMode:(int32_t)downloadMode
                               cacheStrategy:(nullable NSString *)cacheStrategy
                                     options:(nullable MCGetOptions *)options;

/// Feed-style stream prefetch (native analogue of web `cache.stream()` without
/// `attach()`): registers `cacheKey` as a first-class cache entry and warms just its
/// head - `bytes` (preferred) or `seconds` of the start, also resolvable from
/// `options.prefetchBytes`/`prefetchSeconds` - then forgets it. No session is
/// returned; a later `createSessionWithCacheKey:` for the same key resumes from the
/// cached head. `options` applies as in the session variant.
- (void)prefetchStreamWithCacheKey:(NSString *)cacheKey
                          url:(NSString *)url
                        bytes:(int64_t)bytes
                      seconds:(int64_t)seconds
                      options:(nullable MCGetOptions *)options
             variantPreference:(int)variantPreference
                    maxBitrate:(int64_t)maxBitrate;

/// Flush coalesced index changes to the backing store now (index-persistence
/// design §5.6). Call from app lifecycle callbacks (didEnterBackground).
- (void)flushIndex;
- (void)markActive;
- (int)runProactiveSweep;
- (int)runIdleSweep;
- (int)runBackgroundSweep;

/// Push a storage-pressure check (storage-pressure design §2.2). Pass a
/// negative `deviceFreeBytes` to let the native layer measure free space via
/// the installed provider (volumeAvailableCapacityForImportantUsage when the
/// cache was created through this wrapper with storagePressure enabled).
/// `signalled` = YES bypasses the configured threshold gate. Returns bytes
/// evicted; always 0 unless storagePressure is enabled.
- (int64_t)checkStoragePressure:(int64_t)deviceFreeBytes
                      signalled:(BOOL)signalled
NS_SWIFT_NAME(checkStoragePressure(_:signalled:));

- (void)pin:(NSString *)cacheKey;
- (void)unpin:(NSString *)cacheKey;

/// Change what unit an existing video evicts by. `mode` is 1 = whole, 2 = chunk.
/// Returns NO when the entry cannot honour the request - asking a whole-stored
/// video to evict by chunk when there are no chunks to reclaim.
- (BOOL)setVideoEvictionMode:(NSString *)cacheKey mode:(int)mode;
- (NSArray<MCCacheEntryObj *> *)listChunks:(NSString *)cacheKey;

- (size_t)computeTeeCapacity:(int64_t)totalSize durationMs:(double)durationMs;
- (void)resizeTee:(NSString *)cacheKey capacity:(size_t)capacity;

- (void)setOnline:(BOOL)online;
- (BOOL)hasConnectivityObserver;

// ── Composite members (Layer 2: one entry, many parts) ─────────────────
// id-addressed sub-resources of a single `parentCacheKey`; presence is derived from
// the parent's byte coverage. Mirror of C++ `CompositeStore`.

- (void)compositeWriteMember:(NSString *)parentCacheKey
                    memberId:(NSString *)memberId
                        data:(NSData *)data
                      ttlSec:(int64_t)ttlSec
NS_SWIFT_NAME(compositeWriteMember(_:memberId:data:ttlSec:));

/// Member bytes, or nil if unknown / not fully present.
- (nullable NSData *)compositeReadMember:(NSString *)parentCacheKey
                                memberId:(NSString *)memberId
NS_SWIFT_NAME(compositeReadMember(_:memberId:));

- (BOOL)compositeHasMember:(NSString *)parentCacheKey
                  memberId:(NSString *)memberId
NS_SWIFT_NAME(compositeHasMember(_:memberId:));

- (NSArray<MCCompositeMemberInfo *> *)compositeListMembers:(NSString *)parentCacheKey
NS_SWIFT_NAME(compositeListMembers(_:));

- (void)compositeEvictMember:(NSString *)parentCacheKey
                    memberId:(NSString *)memberId
NS_SWIFT_NAME(compositeEvictMember(_:memberId:));

/// The shared byte-range member-id convention ("<url>#<fromBytes>-<toBytes>").
+ (NSString *)compositeByteRangeMemberIdForUrl:(NSString *)url
                                         fromBytes:(int64_t)fromBytes
                                            toBytes:(int64_t)toBytes
NS_SWIFT_NAME(compositeByteRangeMemberId(forUrl:fromBytes:toBytes:));

// ── Composite Layer-1 offset chunks (the native mirror of the web
//    `composite(parentKey)` Layer-1 writeChunk/readChunk/ranges/evictChunk).
//    Offsets are caller-chosen and operate directly on the parent key's
//    RangeStore coverage (unlike id-addressed Layer-2 members). ──────────────

/// Write `data` at caller-chosen `offset` under `cacheKey` (half-open slot
/// `[offset, offset+data.length)`), then persist the range manifest.
- (void)compositeWriteChunk:(NSString *)cacheKey
                     offset:(int64_t)offset
                       data:(NSData *)data
NS_SWIFT_NAME(compositeWriteChunk(_:offset:data:));

/// Non-blocking present-or-nil read of the `[offset, offset+length)` slot. Does
/// NOT wait for an in-flight streaming download (matches the web `readChunk`).
- (nullable NSData *)compositeReadChunk:(NSString *)cacheKey
                                 offset:(int64_t)offset
                                 length:(int64_t)length
NS_SWIFT_NAME(compositeReadChunk(_:offset:length:));

/// Cached byte ranges for `cacheKey` as `[fromBytes, toBytes)` pairs (== bufferedRangesForKey).
- (NSArray<MCByteRange *> *)compositeGetRanges:(NSString *)cacheKey
NS_SWIFT_NAME(compositeGetRanges(_:));

/// Drop the bytes in the `[offset, offset+length)` slot (reclaims real disk in
/// Segmented storage), then persist the range manifest.
- (void)compositeEvictChunk:(NSString *)cacheKey
                     offset:(int64_t)offset
                     length:(int64_t)length
NS_SWIFT_NAME(compositeEvictChunk(_:offset:length:));

// ── VideoMemberStore (per-video) ───────────────────────────────────────

/// Build a per-video member store bound to this cache. Release it before this
/// MCNativeCache. A nil resolver on `config` inherits the cache-level resolver.
- (MCVideoMemberStore *)createVideoMemberStore:(MCVideoMemberStoreConfig *)config
NS_SWIFT_NAME(createVideoMemberStore(_:));

/// Warm a time SECTION of an HLS/DASH video into the single composite entry that
/// `store` owns - the control-plane mirror of the web get()/prefetch() composite
/// warm path. Parses the manifest natively, picks a variant per
/// `variantPreference` (0 highest / 1 lowest / 2 highest-at-or-below
/// `maxBitrate`), windows its segments to `[fromSeconds, toSeconds)` (snap outward;
/// `fromSeconds < 0` OR `toSeconds <= fromSeconds` warms the whole video) and fetch-throughs
/// the init/map, each distinct key, and the windowed segments as members. Bytes
/// never leave native. Returns `@[warmed, failed]` (member tallies). Best-effort:
/// a single failed segment is counted, not fatal.
- (NSArray<NSNumber *> *)warmVideoSection:(MCVideoMemberStore *)store
                                      url:(NSString *)url
                                  fromSeconds:(double)fromSeconds
                                    toSeconds:(double)toSeconds
                        variantPreference:(int)variantPreference
                               maxBitrate:(int64_t)maxBitrate
NS_SWIFT_NAME(warmVideoSection(_:url:fromSeconds:toSeconds:variantPreference:maxBitrate:));

@end

NS_ASSUME_NONNULL_END
