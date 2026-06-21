#import <Foundation/Foundation.h>

NS_ASSUME_NONNULL_BEGIN

@interface MCGetResult : NSObject
@property (nonatomic, copy, readonly) NSString *uri;
@property (nonatomic, readonly) BOOL fromCache;
@property (nonatomic, readonly) int64_t sizeBytes;
@property (nonatomic, copy, readonly) NSString *key;
@property (nonatomic, copy, readonly, nullable) NSString *error;
@end

@interface MCCacheStats : NSObject
@property (nonatomic, readonly) int64_t totalSize;
@property (nonatomic, readonly) int64_t maxSize;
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
@end

@interface MCCacheEntryObj : NSObject
@property (nonatomic, copy, readonly) NSString *key;
@property (nonatomic, copy, readonly) NSString *url;
@property (nonatomic, readonly) int64_t totalSize;
@property (nonatomic, readonly) int64_t cachedBytes;
@property (nonatomic, readonly) BOOL complete;
@property (nonatomic, readonly) BOOL pinned;
@property (nonatomic, readonly) int64_t chunkIndex;
@property (nonatomic, readonly) int chunkCount;
@property (nonatomic, readonly) int cachedChunkCount;
@property (nonatomic, copy, readonly, nullable) NSString *evictionGranularity;
@property (nonatomic, copy, readonly, nullable) NSString *filename;
@property (nonatomic, readonly) int64_t createdAt;
@property (nonatomic, readonly) int64_t lastAccessedAt;
@property (nonatomic, readonly) int64_t expiresAt;

// ── Persisted request defaults ────────────────────────────────
// Populated last-write-wins by every successful put()/get() and replayed by
// the 3-tier resolver on later refetches. -1 / nil means "unset" (falls
// through to cache-config at resolve time).
@property (nonatomic, readonly) int32_t defaultStrategy;       // -1 = unset
@property (nonatomic, readonly) int32_t defaultPriority;       // -1 = unset
@property (nonatomic, readonly) int defaultIgnoreServerHeaders;// -1, 0, 1
@property (nonatomic, readonly) int defaultIncludeQueryString; // -1, 0, 1
@property (nonatomic, readonly) BOOL refetchable;
@property (nonatomic, copy, readonly, nullable) NSString *credentials;
@property (nonatomic, copy, readonly, nullable) NSString *naming;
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

@interface MCByteRange : NSObject
@property (nonatomic, readonly) int64_t start;
@property (nonatomic, readonly) int64_t end;
@end

@interface MCCacheEvent : NSObject
@property (nonatomic, readonly) int type;
@property (nonatomic, copy, readonly) NSString *key;
@property (nonatomic, readonly) int64_t sizeBytes;
@property (nonatomic, readonly) double percent;
/// Bytes received so far. Populated on `DownloadProgress` events.
/// `0` on non-download events or when the source can't report bytes.
@property (nonatomic, readonly) int64_t bytesReceived;
/// Total bytes (Content-Length). `0` = unknown (chunked transfer
/// encoding / server omitted Content-Length).
@property (nonatomic, readonly) int64_t totalBytes;
@end

typedef void(^MCEventHandler)(MCCacheEvent *event);
typedef void(^MCCancellable)(void);

@interface MCSignedUrlResult : NSObject
@property (nonatomic, copy, readonly) NSString *url;
@property (nonatomic, readonly) int64_t expiresAt;
- (instancetype)initWithUrl:(NSString *)url expiresAt:(int64_t)expiresAt;
@end

typedef MCSignedUrlResult* _Nonnull (^MCSignedUrlResolverBlock)(NSString * _Nonnull key);

@interface MCGetOptions : NSObject
@property (nonatomic) int32_t strategy;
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
/// `1` = caller explicitly chose `strategy` (overrides entry-stored default).
@property (nonatomic) int strategySet;
/// `1` = caller explicitly chose `priority` (overrides entry-stored default).
@property (nonatomic) int prioritySet;
/// Per-session head-prefetch for streaming (mirrors web cache.stream()'s
/// prefetchBytes/prefetchSeconds). 0 = no per-session prefetch → fall back to
/// the cache-level VideoPrefetchDefaults. Explicit bytes win over seconds.
@property (nonatomic) int64_t prefetchBytes;
@property (nonatomic) int64_t prefetchSeconds;
/// Per-session physical storage shape override ("sparse" | "segmented"). nil =
/// inherit the cache-level videoChunking default. "segmented" reclaims real
/// disk per segment on chunk eviction. Mirrors web StreamOptions.videoStorageMode.
@property (nonatomic, copy, nullable) NSString *videoStorageMode;
/// Per-session sliding fetch-ahead window for streaming, in SECONDS — the amount
/// of video kept buffered AHEAD of the playhead (distinct from the one-shot head
/// warm prefetchBytes/prefetchSeconds). 0 = unset → C++ default (10s). Mapped to
/// StreamingConfig.prefetchWindowMs (seconds → ms) at the C++ boundary.
@property (nonatomic) int64_t fetchAheadSeconds;
@end

@interface MCStreamingSession : NSObject
- (void)requestRangeFrom:(int64_t)start to:(int64_t)end;
- (void)setTotalSize:(int64_t)totalSize;
- (void)playerIdle;
@end

@interface MCNativeCache : NSObject

- (instancetype)initWithBasePath:(NSString *)basePath
                    maxSizeBytes:(int64_t)maxSize
                 defaultStrategy:(int32_t)strategy
                      defaultTTL:(int64_t)ttl
           maxConcurrentDownloads:(int)maxDownloads
              cleanupIntervalMs:(int64_t)cleanupMs
                           debug:(BOOL)debug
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
           videoChunkingEnabled:(BOOL)videoChunkingEnabled
           videoChunkSizeBytes:(int64_t)videoChunkSizeBytes
videoChunkDefaultEvictionGranularity:(NSString *)videoChunkGranularity
       videoDefaultStorageMode:(nullable NSString *)videoDefaultStorageMode
          videoSegmentSizeBytes:(int64_t)videoSegmentSizeBytes
              videoPrefetchBytes:(int64_t)videoPrefetchBytes
            videoPrefetchSeconds:(int64_t)videoPrefetchSeconds
          videoFetchAheadSeconds:(int64_t)videoFetchAheadSeconds
        videoDefaultDownloadMode:(int)videoDefaultDownloadMode
             includeQueryString:(BOOL)includeQueryString
                         layout:(NSString *)layout
                  defaultNaming:(NSString *)defaultNaming
            ignoreServerHeaders:(BOOL)ignoreServerHeaders
          resolveSignedUrl:(nullable MCSignedUrlResolverBlock)resolveSignedUrl
                        plugins:(nullable NSArray<NSValue *> *)plugins;

- (MCGetResult *)get:(NSString *)url options:(nullable MCGetOptions *)opts;
- (BOOL)has:(NSString *)key;

/// Insert a fully-formed blob into the cache. `url` may be nil for URL-less
/// puts — in that case `opts.cacheKey` is REQUIRED and the call returns nil
/// otherwise. Persists every field on `opts` onto the entry as a request
/// default that the 3-tier resolver replays on later refetches. Returns the
/// canonical cache key on success.
- (nullable NSString *)put:(nullable NSString *)url
                      data:(NSData *)data
                   options:(nullable MCGetOptions *)opts;

/// Variant of `put:data:options:` that adopts an existing on-disk file
/// rather than accepting bytes in memory. Hot-path optimisation for
/// callers who already have the bytes on disk (downloaded asset, exported
/// file, temp file from a share extension) — the bytes never enter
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

- (void)invalidate:(NSString *)key;
- (int)invalidateByTag:(NSString *)tag;
- (void)clear;

- (MCCacheStats *)stats;
- (MCCacheMetrics *)metrics;
- (void)resetMetrics;

- (NSArray<MCCacheEntryObj *> *)listAll;
- (nullable MCCacheEntryObj *)getEntry:(NSString *)key;

- (MCSyncResult *)sync:(BOOL)removeOrphans;

- (MCCancellable)on:(int32_t)eventType handler:(MCEventHandler)handler;

/// Per-key event subscription — fires only when `event.key` equals `key`.
/// Backed by the C++ EventEmitter's `Map<type, Map<key, listeners>>`
/// index — emit fan-out is a single hash lookup, no key comparison runs
/// in the hot path. Used by Swift `Handle.on(_:handler:)`.
- (MCCancellable)onForKey:(NSString *)key
                eventType:(int32_t)eventType
                  handler:(MCEventHandler)handler
NS_SWIFT_NAME(onForKey(_:eventType:handler:));

/// Producer-side gate: returns YES when at least one cache-level OR
/// per-key listener is registered for `(eventType, key)`. Lets host code
/// skip building expensive event payloads when nobody is listening.
- (BOOL)hasListenersForKey:(NSString *)key
                 eventType:(int32_t)eventType
NS_SWIFT_NAME(hasListenersForKey(_:eventType:));

/// Resolve the cache key for `url + options` without dispatching a fetch.
/// Used by `Handle` to attach per-key listeners *before* `get()` so a
/// fast hit/miss can't fire events between the two calls.
- (NSString *)cacheKeyForUrl:(NSString *)url
                     options:(nullable MCGetOptions *)opts
NS_SWIFT_NAME(cacheKey(forUrl:options:));

- (NSArray<MCByteRange *> *)bufferedRangesForKey:(NSString *)key;

- (void)enqueueDownloadWithKey:(NSString *)key url:(NSString *)url
                    rangeStart:(int64_t)rangeStart rangeEnd:(int64_t)rangeEnd
                      priority:(int32_t)priority;
- (void)cancelDownload:(NSString *)key;
- (void)cancelAllDownloads;

/**
 * Re-prioritise an in-flight download. `priority` is the raw
 * `mediacache::DownloadPriority` enum value (0=high, 1=normal, 2=low,
 * 3=background). No-op when `key` has no active download.
 */
- (void)setPriority:(NSString *)key priority:(int32_t)priority;

- (nullable NSData *)readBlockingKey:(NSString *)key start:(int64_t)start end:(int64_t)end;
- (nullable NSData *)readBlockingKey:(NSString *)key start:(int64_t)start end:(int64_t)end timeoutMs:(int64_t)timeoutMs;

/// Returns an NSData backed directly by mmap'd cache storage (zero-copy).
/// The mapping stays valid for the lifetime of the returned NSData.
- (nullable NSData *)mappedDataForKey:(NSString *)key;

- (int64_t)getTotalSize:(NSString *)key;

- (MCStreamingSession *)createSessionWithKey:(NSString *)key
                                         url:(NSString *)url
                            downloadMode:(int32_t)downloadMode
                               cacheStrategy:(int32_t)cacheStrategy;

/// Streaming session with the full per-request option bundle. `options` may be
/// nil (equivalent to the 4-arg variant). When `options` is non-nil its
/// `strategy`/`strategySet` decide the cache strategy; the positional
/// `cacheStrategy` is then ignored. `evictionGranularity` ("chunk" | "video" |
/// nil) overrides the cache-level video-chunking default for this stream.
- (MCStreamingSession *)createSessionWithKey:(NSString *)key
                                         url:(NSString *)url
                                downloadMode:(int32_t)downloadMode
                               cacheStrategy:(int32_t)cacheStrategy
                                     options:(nullable MCGetOptions *)options
                         evictionGranularity:(nullable NSString *)evictionGranularity;

/// Feed-style stream prefetch (native analogue of web `cache.stream()` without
/// `attach()`): registers `key` as a first-class cache entry and warms just its
/// head — `bytes` (preferred) or `seconds` of the start, also resolvable from
/// `options.prefetchBytes`/`prefetchSeconds` — then forgets it. No session is
/// returned; a later `createSessionWithKey:` for the same key resumes from the
/// cached head. `options`/`evictionGranularity` apply as in the session variant.
- (void)prefetchStreamWithKey:(NSString *)key
                          url:(NSString *)url
                        bytes:(int64_t)bytes
                      seconds:(int64_t)seconds
                      options:(nullable MCGetOptions *)options
          evictionGranularity:(nullable NSString *)evictionGranularity;

- (void)markActive;
- (int)runProactiveSweep;
- (int)runIdleSweep;
- (int)runBackgroundSweep;

- (void)pin:(NSString *)key;
- (void)unpin:(NSString *)key;

- (void)setEvictionGranularity:(NSString *)key granularity:(NSString *)granularity;
- (NSArray<MCCacheEntryObj *> *)listChunks:(NSString *)key;

- (size_t)computeTeeCapacity:(int64_t)totalSize durationMs:(double)durationMs;
- (void)resizeTee:(NSString *)key capacity:(size_t)capacity;

- (void)setOnline:(BOOL)online;
- (BOOL)hasConnectivityObserver;

@end

NS_ASSUME_NONNULL_END
