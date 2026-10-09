#import "MCNativeCache.h"
#import <os/log.h>
#include <mediacache/media_cache.h>
#include <mediacache/logging.h>
#include <mediacache/strategy_engine.h>
#include <mediacache/eviction_policy.h>
#include <mediacache/cache_plugin.h>
#include <mediacache/connectivity_observer.h>
#include <mediacache/retry_policy.h>
#include <mediacache/retry_policy_json.h>
#include <mediacache/negative_cache_json.h>
#include <mediacache/config_json.h>
#include <string_view>
#include <mediacache/tee_buffer.h>
#include "platform/URLSessionPlatformHttp.h"
#include <memory>
#include <functional>
#include <optional>
#include <exception>

namespace {
/// Swift hands video shapes across as tri-state ints so that an unset field is
/// distinguishable from an explicit choice: 0 unset, 1 whole, 2 chunk.
static std::optional<mediacache::VideoShape> MCVideoShapeFromABI(int v) {
    switch (v) {
        case 1: return mediacache::VideoShape::Whole;
        case 2: return mediacache::VideoShape::Chunk;
        default: return std::nullopt;
    }
}

static bool parseRetryPolicyJsonNS(NSString *json, mediacache::RetryPolicy& out) {
    if (!json || json.length == 0) return false;
    return mediacache::parseRetryPolicyJson(std::string_view(json.UTF8String), out);
}

static bool parseNegativeCacheJsonNS(NSString *json, mediacache::NegativeCachePolicy& out) {
    if (!json || json.length == 0) return false;
    return mediacache::parseNegativeCachePolicyJson(std::string_view(json.UTF8String), out);
}

/// Whether a JSON config asks for the app's cookie store. Anything other than
/// an explicit `false` means yes, so an older bridge that has never heard of
/// the key gets the default every other SDK has.
static bool cookiesEnabledInConfigJSON(NSString *json) {
    if (!json || json.length == 0) return true;
    NSData *data = [json dataUsingEncoding:NSUTF8StringEncoding];
    if (!data) return true;
    id parsed = [NSJSONSerialization JSONObjectWithData:data options:0 error:nil];
    if (![parsed isKindOfClass:NSDictionary.class]) return true;
    id value = ((NSDictionary *)parsed)[@"cookies"];
    if (![value isKindOfClass:NSNumber.class]) return true;
    return [value boolValue];
}

/// Everything the log sink needs, owned by the cache that installed it.
///
/// Held by `shared_ptr` and captured into the callback's user data so that a
/// record already in flight on a download worker cannot find it freed. The
/// block is copied once at construction rather than looked up per record.
struct LogBridge {
    MCLogHandler handler = nil;
    bool forwardTrace = false;
};

/// Maps a native level onto the unified log's four types.
static os_log_type_t osLogType(int level) {
    if (level >= MC_LOG_WARN) return OS_LOG_TYPE_ERROR;
    if (level >= MC_LOG_INFO) return OS_LOG_TYPE_INFO;
    return OS_LOG_TYPE_DEBUG;
}

static os_log_t mediaCacheLog() {
    static os_log_t log = os_log_create("dev.mediacache", "MediaCache");
    return log;
}

/// Renders one record as `event key=value …`, for the paths that write to the
/// unified log directly.
static NSString *renderRecord(const char* event, const mc_log_field_t* fields, int count) {
    NSMutableString *line = [NSMutableString stringWithUTF8String:event ? event : ""];
    for (int i = 0; i < count; ++i) {
        const mc_log_field_t& f = fields[i];
        [line appendFormat:@" %s=", f.key ? f.key : "?"];
        switch (f.type) {
            case MC_FIELD_STR: [line appendFormat:@"%s", f.s ? f.s : ""]; break;
            case MC_FIELD_I64: [line appendFormat:@"%lld", (long long)f.i]; break;
            case MC_FIELD_F64: [line appendFormat:@"%f", f.d]; break;
            case MC_FIELD_BOOL: [line appendString:(f.i ? @"true" : @"false")]; break;
            default: break;
        }
    }
    return line;
}

/// The default destination when the host installs no logger: straight to the
/// unified log from the emitting thread, with no Swift involvement at all. Also
/// the right default for an app that only wants to look in Console.app.
static void osLogSink(int level, const char* event, const mc_log_field_t* fields, int count,
                      void* /*userData*/) {
    @autoreleasepool {
        os_log_with_type(mediaCacheLog(), osLogType(level), "%{public}s",
                         renderRecord(event, fields, count).UTF8String);
    }
}

/// Forwards one record to the Swift logger as an `NSDictionary`.
///
/// Called on arbitrary native threads, so the Swift sink must be thread-safe -
/// documented on `MediaCacheLogger`. There is no queue hop, matching how event
/// listeners already behave on this platform.
static void swiftSink(int level, const char* event, const mc_log_field_t* fields, int count,
                      void* userData) {
    auto* bridge = static_cast<LogBridge*>(userData);
    if (bridge == nullptr || bridge->handler == nil) return;

    // Trace is per-chunk: thousands per second across concurrent downloads. It
    // stays in the unified log unless somebody deliberately asked for it.
    if (level <= MC_LOG_TRACE && !bridge->forwardTrace) {
        osLogSink(level, event, fields, count, nullptr);
        return;
    }

    @autoreleasepool {
        NSMutableDictionary<NSString *, id> *context =
            [NSMutableDictionary dictionaryWithCapacity:(NSUInteger)count];
        for (int i = 0; i < count; ++i) {
            const mc_log_field_t& f = fields[i];
            if (f.key == nullptr) continue;
            NSString *key = [NSString stringWithUTF8String:f.key];
            if (key == nil) continue;
            switch (f.type) {
                case MC_FIELD_STR:
                    if (f.s != nullptr) {
                        NSString *value = [NSString stringWithUTF8String:f.s];
                        if (value != nil) context[key] = value;
                    }
                    break;
                case MC_FIELD_I64: context[key] = @((long long)f.i); break;
                case MC_FIELD_F64: context[key] = @(f.d); break;
                case MC_FIELD_BOOL: context[key] = @(f.i != 0); break;
                default: break;
            }
        }
        NSString *name = [NSString stringWithUTF8String:event ? event : ""];
        @try {
            bridge->handler((int32_t)level, name ?: @"", context);
        } @catch (NSException *e) {
            // A throwing sink must not take down the emitting thread, and there
            // is nowhere to report the failure to except the one destination
            // that cannot itself be the broken sink.
            os_log_error(mediaCacheLog(), "logger threw while handling %{public}s: %{public}s",
                         event ? event : "?", e.reason.UTF8String ?: "unknown");
        }
    }
}

/// Calls an app-supplied signed-URL block from a C++ download worker.
///
/// Three things can go wrong here that used to be fatal or undefined: the block
/// can raise an ObjC exception, which would unwind through C++ frames that have
/// no handler; it can return nil; and it can return a result whose `url` is nil,
/// which `UTF8String` answers with a null pointer that `std::string` will not
/// accept. All three now come out as an empty URL, which the engine already
/// treats as "resolution failed" and logs as such.
static mediacache::SignedUrlResult invokeSignedUrlBlock(MCSignedUrlResolverBlock block,
                                                        const std::string& cacheKey) {
    @autoreleasepool {
        NSString *nsCacheKey = [NSString stringWithUTF8String:cacheKey.c_str()];
        MCSignedUrlResult *result = nil;
        @try {
            result = block(nsCacheKey ?: @"");
        } @catch (NSException *e) {
            return {};
        }
        if (result == nil || result.url == nil) return {};
        const char* url = result.url.UTF8String;
        return { url ? std::string(url) : std::string(), result.expiresAt };
    }
}

// Override the core's default std::filesystem::space probe with the Apple
// notion of usable free space: volumeAvailableCapacityForImportantUsage
// includes space the system could reclaim by purging other apps' caches -
// matching what the OS would actually give us (storage-pressure design §5.2).
// Only installed when storagePressure is enabled.
static void installStoragePressureProvider(mediacache::MediaCache* cache,
                                           const mediacache::MediaCacheConfig& cfg) {
    if (!cfg.storagePressure.enabled) return;
    std::string basePath = cfg.basePath;
    mediacache::log::Logger log = cache->logger();
    cache->setDeviceFreeBytesProvider([basePath, log]() -> int64_t {
        @autoreleasepool {
            NSURL *url = [NSURL fileURLWithPath:
                [NSString stringWithUTF8String:basePath.c_str()]];
            NSNumber *capacity = nil;
            NSError *err = nil;
            if ([url getResourceValue:&capacity
                               forKey:NSURLVolumeAvailableCapacityForImportantUsageKey
                                error:&err] && capacity != nil) {
                return capacity.longLongValue;
            }
            // Unknown → report "no pressure" rather than risk a spurious wipe.
            // Which means pressure eviction is now switched off for as long as
            // the probe keeps failing, and only this record says so.
            MC_WARN(log, MC_LOG_EVENT_STORAGE_PRESSURE,
                    mediacache::log::str(MC_LOG_FIELD_REASON, "free_space_probe_failed"),
                    mediacache::log::str(MC_LOG_FIELD_ERROR,
                                         err.localizedDescription.UTF8String
                                             ?: "unknown"));
            return INT64_MAX;
        }
    });
}
}  // namespace

// MARK: - Private inits
//
// `MCCacheEvent` has its full init declared in a class extension so the
// designated initialiser is visible to helper functions inside this
// translation unit (the public header declares only the readonly
// properties - internal callers that build events go through here).

@interface MCCacheEvent ()
- (instancetype)initWithType:(int)type
                    cacheKey:(NSString *)cacheKey
                   sizeBytes:(int64_t)sb
                     percent:(double)p
               bytesReceived:(int64_t)br
                  totalBytes:(int64_t)tb;
- (instancetype)initWithType:(int)type
                    cacheKey:(NSString *)cacheKey
                   sizeBytes:(int64_t)sb
                     percent:(double)p
               bytesReceived:(int64_t)br
                  totalBytes:(int64_t)tb
                      ranges:(NSArray<MCByteRange *> *)ranges;
// Designated initialiser - the one that fills every property. The shorter
// forms above delegate to it.
- (instancetype)initWithType:(int)type
                    cacheKey:(NSString *)cacheKey
                   sizeBytes:(int64_t)sb
                     percent:(double)p
               bytesReceived:(int64_t)br
                  totalBytes:(int64_t)tb
                      ranges:(NSArray<MCByteRange *> *)ranges
                      reason:(nullable NSString *)reason
                  httpStatus:(int)httpStatus
         consecutiveFailures:(int)consecutiveFailures
               suppressUntil:(int64_t)suppressUntil;
@end

// MARK: - Data class implementations

@implementation MCGetResult
- (instancetype)initWithUri:(NSString *)uri fromCache:(BOOL)fromCache
                  sizeBytes:(int64_t)sizeBytes cacheKey:(NSString *)cacheKey error:(NSString *)error
                  errorCode:(NSString *)errorCode body:(NSData *)body {
    self = [super init];
    if (self) {
        _uri = [uri copy]; _fromCache = fromCache; _sizeBytes = sizeBytes;
        _cacheKey = [cacheKey copy]; _error = [error copy]; _errorCode = [errorCode copy];
        _body = body;
    }
    return self;
}
@end

/// The deallocator block owns a copy of the shared_ptr, so the bytes live
/// exactly as long as the NSData does.
static NSData *bodyAsData(const std::shared_ptr<const std::vector<uint8_t>>& body) {
    if (!body) return nil;
    if (body->empty()) return [NSData data];
    auto owner = body;
    return [[NSData alloc] initWithBytesNoCopy:const_cast<uint8_t *>(owner->data())
                                        length:owner->size()
                                   deallocator:^(void *, NSUInteger) { (void)owner; }];
}

@implementation MCCacheStats
- (instancetype)initWith:(const mediacache::MediaCache::CacheStats&)s {
    self = [super init];
    if (self) {
        _totalSizeBytes = s.totalSizeBytes; _maxSizeBytes = s.maxSizeBytes; _entryCount = s.entryCount;
        _usagePercent = s.usagePercent; _activeDownloads = s.activeDownloads;
        _queuedDownloads = s.queuedDownloads;
    }
    return self;
}
@end

@implementation MCCacheMetrics
- (instancetype)initWith:(const mediacache::CacheMetrics&)m {
    self = [super init];
    if (self) {
        _totalRequests = m.totalRequests; _cacheHits = m.cacheHits;
        _cacheMisses = m.cacheMisses; _hitRate = m.hitRate;
        _totalBytesDownloaded = m.totalBytesDownloaded;
        _totalBytesServedFromCache = m.totalBytesServedFromCache;
        _bandwidthSaved = m.bandwidthSaved; _bandwidthSavedPercent = m.bandwidthSavedPercent;
        _avgCacheLatencyMs = m.avgCacheLatencyMs; _avgNetworkLatencyMs = m.avgNetworkLatencyMs;
        _totalErrors = m.totalErrors; _totalRetries = m.totalRetries;
        _failedDownloads = m.failedDownloads; _activeDownloads = m.activeDownloads;
        _queuedDownloads = m.queuedDownloads; _completedDownloads = m.completedDownloads;
        _suppressedRequests = m.suppressedRequests; _activeFailures = m.activeFailures;
    }
    return self;
}
@end

@implementation MCCacheEntryObj
- (instancetype)initWith:(const mediacache::CacheEntry&)e
                   cache:(mediacache::MediaCache*)cache {
    self = [super init];
    if (self) {
        _cacheKey = [NSString stringWithUTF8String:e.cacheKey.c_str()];
        _url = [NSString stringWithUTF8String:e.url.c_str()];
        _totalSize = e.totalSize; _cachedBytes = e.cachedBytes;
        _complete = e.complete; _pinned = e.pinned;
        _chunkIndex = e.chunkIndex;
        _createdAt = e.createdAt; _lastAccessedAt = e.lastAccessedAt;
        _expiresAt = e.expiresAt;
        if (!e.evictionGranularity.empty()) {
            _videoEvictionMode = [NSString stringWithUTF8String:e.evictionGranularity.c_str()];
            auto chunks = cache->listChunks(e.cacheKey);
            _cachedChunkCount = (int)chunks.size();
            if (e.totalSize > 0 && e.chunkType == "progressive" && e.segmentSize > 0) {
                _chunkCount = (int)((e.totalSize + e.segmentSize - 1) / e.segmentSize);
            } else {
                _chunkCount = _cachedChunkCount;
            }
        } else {
            _chunkCount = 0; _cachedChunkCount = 0;
        }
        if (!e.filename.empty())
            _filename = [NSString stringWithUTF8String:e.filename.c_str()];

        // Persisted request defaults - surfaced 1:1 from the C++ side.
        // -1 / nil means "unset"; the Swift facade maps these to optional
        // properties on the public `CacheEntry` struct.
        _requestStrategy = e.strategy.empty()
            ? nil : [NSString stringWithUTF8String:e.strategy.c_str()];
        _requestPriority = e.priority;
        _requestIgnoreServerHeaders = e.ignoreServerHeaders;
        _requestIncludeQueryString = e.includeQueryString;
        _refetchable = !e.url.empty();
        if (!e.credentials.empty()) {
            _credentials = [NSString stringWithUTF8String:e.credentials.c_str()];
        }
        if (!e.naming.empty()) {
            _naming = [NSString stringWithUTF8String:e.naming.c_str()];
        }
        if (!e.version.empty()) {
            _version = [NSString stringWithUTF8String:e.version.c_str()];
        }
        if (e.retry.has_value()) {
            // Re-use the JSON serializer that lives in cache_index.cpp by way
            // of a minimal local emit - keeps this file independent of
            // nlohmann/json (the C++ library publishes retryToJson as static).
            // Schema must stay in sync with `mc_entry_t.retry_config_json`:
            // two lane objects, `http` and `transport`.
            const auto& r = *e.retry;
            auto backoffStr = [](mediacache::BackoffStrategy b) -> const char* {
                switch (b) {
                    case mediacache::BackoffStrategy::Fixed:  return "fixed";
                    case mediacache::BackoffStrategy::Linear: return "linear";
                    default:                                   return "exponential";
                }
            };
            NSMutableString *s = [NSMutableString stringWithString:@"{"];
            [s appendString:@"\"http\":{"];
            [s appendFormat:@"\"enabled\":%@,", r.http.enabled ? @"true" : @"false"];
            [s appendFormat:@"\"maxRetries\":%d,", r.http.maxRetries];
            [s appendFormat:@"\"backoff\":\"%s\",", backoffStr(r.http.backoff)];
            [s appendFormat:@"\"backoffDelayMs\":%lld,", (long long)r.http.backoffDelayMs];
            [s appendFormat:@"\"maxBackoffDelayMs\":%lld,", (long long)r.http.maxBackoffDelayMs];
            [s appendFormat:@"\"backoffJitter\":%g", r.http.backoffJitter];
            if (!r.http.perStatusCode.empty()) {
                [s appendString:@",\"perStatusCode\":{"];
                BOOL first = YES;
                for (const auto& [code, sp] : r.http.perStatusCode) {
                    if (!first) [s appendString:@","];
                    first = NO;
                    [s appendFormat:@"\"%d\":{\"retry\":%@,\"backoffMs\":%lld,\"maxRetries\":%d}",
                        code, sp.retry ? @"true" : @"false",
                        (long long)sp.backoffMs, sp.maxRetries];
                }
                [s appendString:@"}"];
            }
            [s appendString:@"},"];
            [s appendString:@"\"transport\":{"];
            [s appendFormat:@"\"enabled\":%@,", r.transport.enabled ? @"true" : @"false"];
            [s appendFormat:@"\"maxRetries\":%d,", r.transport.maxRetries];
            [s appendFormat:@"\"waitForReconnect\":%@,", r.transport.waitForReconnect ? @"true" : @"false"];
            [s appendFormat:@"\"reconnectWaitMs\":%lld,", (long long)r.transport.reconnectWaitMs];
            [s appendFormat:@"\"backoff\":\"%s\",", backoffStr(r.transport.backoff)];
            [s appendFormat:@"\"backoffDelayMs\":%lld,", (long long)r.transport.backoffDelayMs];
            [s appendFormat:@"\"maxBackoffDelayMs\":%lld,", (long long)r.transport.maxBackoffDelayMs];
            [s appendFormat:@"\"backoffJitter\":%g", r.transport.backoffJitter];
            [s appendString:@"}}"];
            _retryConfigJson = [s copy];
        }
        if (!e.requestHeaders.empty()) {
            NSMutableDictionary<NSString *, NSString *> *h = [NSMutableDictionary dictionary];
            for (const auto& [k, v] : e.requestHeaders) {
                NSString *nsK = [NSString stringWithUTF8String:k.c_str()];
                NSString *nsV = [NSString stringWithUTF8String:v.c_str()];
                if (nsK && nsV) h[nsK] = nsV;
            }
            _requestHeaders = [h copy];
        }
        NSMutableArray<NSString *> *tagArr = [NSMutableArray arrayWithCapacity:e.tags.size()];
        for (const auto& t : e.tags) {
            NSString *nsT = [NSString stringWithUTF8String:t.c_str()];
            if (nsT) [tagArr addObject:nsT];
        }
        _tags = [tagArr copy];
    }
    return self;
}
@end

@implementation MCSyncResult
- (instancetype)initWithOrphanedEntries:(int)oe orphanedFiles:(int)of removedFiles:(int)rf repairedEntries:(int)re {
    self = [super init];
    if (self) { _orphanedEntries = oe; _orphanedFiles = of; _removedFiles = rf; _repairedEntries = re; }
    return self;
}
@end

@implementation MCRevalidateResult
- (instancetype)initWithResult:(const mediacache::RevalidateResult&)r {
    self = [super init];
    if (self) {
        switch (r.status) {
            case mediacache::RevalidateStatus::Updated: _status = MCRevalidateStatusUpdated; break;
            case mediacache::RevalidateStatus::NotModified: _status = MCRevalidateStatusNotModified; break;
            case mediacache::RevalidateStatus::Failed: _status = MCRevalidateStatusFailed; break;
            case mediacache::RevalidateStatus::Unsupported: _status = MCRevalidateStatusUnsupported; break;
        }
        _cacheKey = [NSString stringWithUTF8String:r.cacheKey.c_str()] ?: @"";
        _sizeBytes = r.sizeBytes;
        _uri = [NSString stringWithUTF8String:r.uri.c_str()] ?: @"";
        _error = r.status == mediacache::RevalidateStatus::Failed
            ? ([NSString stringWithUTF8String:r.error.c_str()] ?: @"") : nil;
        _errorCode = r.errorCode.empty() ? nil : [NSString stringWithUTF8String:r.errorCode.c_str()];
        _reason = r.reason.empty() ? nil : [NSString stringWithUTF8String:r.reason.c_str()];
    }
    return self;
}
@end

@implementation MCByteRange
- (instancetype)initWithFromBytes:(int64_t)fromBytes toBytes:(int64_t)toBytes {
    self = [super init];
    if (self) { _fromBytes = fromBytes; _toBytes = toBytes; }
    return self;
}
@end

@implementation MCCacheEvent
- (instancetype)initWithType:(int)type cacheKey:(NSString *)cacheKey sizeBytes:(int64_t)sb percent:(double)p {
    return [self initWithType:type cacheKey:cacheKey sizeBytes:sb percent:p bytesReceived:0 totalBytes:0];
}
- (instancetype)initWithType:(int)type
                    cacheKey:(NSString *)cacheKey
                   sizeBytes:(int64_t)sb
                     percent:(double)p
               bytesReceived:(int64_t)br
                  totalBytes:(int64_t)tb {
    return [self initWithType:type cacheKey:cacheKey sizeBytes:sb percent:p
                bytesReceived:br totalBytes:tb ranges:@[]];
}
- (instancetype)initWithType:(int)type
                    cacheKey:(NSString *)cacheKey
                   sizeBytes:(int64_t)sb
                     percent:(double)p
               bytesReceived:(int64_t)br
                  totalBytes:(int64_t)tb
                      ranges:(NSArray<MCByteRange *> *)ranges {
    return [self initWithType:type cacheKey:cacheKey sizeBytes:sb percent:p
                bytesReceived:br totalBytes:tb ranges:ranges
                       reason:nil httpStatus:0 consecutiveFailures:0
                suppressUntil:0];
}
- (instancetype)initWithType:(int)type
                    cacheKey:(NSString *)cacheKey
                   sizeBytes:(int64_t)sb
                     percent:(double)p
               bytesReceived:(int64_t)br
                  totalBytes:(int64_t)tb
                      ranges:(NSArray<MCByteRange *> *)ranges
                      reason:(nullable NSString *)reason
                  httpStatus:(int)httpStatus
         consecutiveFailures:(int)consecutiveFailures
               suppressUntil:(int64_t)suppressUntil {
    self = [super init];
    if (self) {
        _type = type;
        _cacheKey = [cacheKey copy];
        _sizeBytes = sb;
        _percent = p;
        _bytesReceived = br;
        _totalBytes = tb;
        _ranges = [ranges copy] ?: @[];
        _reason = [reason copy];
        _httpStatus = httpStatus;
        _consecutiveFailures = consecutiveFailures;
        _suppressUntil = suppressUntil;
    }
    return self;
}
@end

@implementation MCSignedUrlResult
- (instancetype)initWithUrl:(NSString *)url expiresAt:(int64_t)expiresAt {
    self = [super init];
    if (self) { _url = [url copy]; _expiresAt = expiresAt; }
    return self;
}
@end

@implementation MCGetOptions
- (instancetype)init {
    self = [super init];
    if (self) {
        _ttl = -1; _ignoreServerHeaders = NO; _pinned = NO;
        _includeQueryString = -1;
        _tags = @[]; _headers = @{};
        // Default to Normal (1) - matches the C++ engine's default priority.
        // Mirrors `mediacache::DownloadPriority::Normal`.
        _priority = 1;
        // 0 = unset → C++ StreamingConfig default (10s).
        _fetchAheadSeconds = 0;
        // -1/-1 = whole-resource get (no byte-range slice).
        _fromBytes = -1;
        _toBytes = -1;
        // -1/-1 = no seconds window (progressive-MP4 slice get only).
        _fromSeconds = -1;
        _toSeconds = -1;
    }
    return self;
}
@end

@implementation MCPrefetchItem
- (instancetype)initWithUrl:(NSString *)url options:(MCGetOptions *)options {
    self = [super init];
    if (self) { _url = [url copy]; _options = options; }
    return self;
}
@end

@implementation MCCompositeMemberInfo
- (instancetype)initWithMemberId:(NSString *)memberId
                          offset:(int64_t)offset
                             len:(int64_t)len
                         present:(BOOL)present {
    self = [super init];
    if (self) {
        _memberId = [memberId copy];
        _offset = offset;
        _len = len;
        _present = present;
    }
    return self;
}
@end

@implementation MCVideoMemberStoreConfig
- (instancetype)init {
    self = [super init];
    if (self) {
        _manifestTtl = -1;
        _segmentTtl = -1;
        _keyTtl = -1;
        _headers = @{};
        _includeQueryString = YES;
        _videoEvictionMode = 0;
        _chunkSizeBytes = 0;
    }
    return self;
}
@end

// MARK: - MCStreamingSession

@interface MCStreamingSession ()
@property (nonatomic, assign) std::shared_ptr<mediacache::StreamingSession> *sessionPtr;
@end

@implementation MCStreamingSession
- (instancetype)initWithSession:(std::shared_ptr<mediacache::StreamingSession>)session {
    self = [super init];
    if (self) {
        _sessionPtr = new std::shared_ptr<mediacache::StreamingSession>(session);
    }
    return self;
}
- (void)dealloc {
    delete _sessionPtr;
}
- (void)requestRangeFrom:(int64_t)fromBytes to:(int64_t)toBytes {
    (*_sessionPtr)->requestRange(fromBytes, toBytes);
}
- (void)setTotalSize:(int64_t)totalSize {
    (*_sessionPtr)->setTotalSize(totalSize);
}

- (int64_t)totalSize {
    return (*_sessionPtr)->totalSize();
}
- (void)playerIdle {
    (*_sessionPtr)->playerIdle();
}
- (void)abortSession {
    (*_sessionPtr)->abort();
}
@end

// MARK: - MCVideoMemberStore

namespace {
// (fromBytes < 0) → no range. (toBytes > fromBytes) → closed [fromBytes,toBytes);
// else open-ended.
static std::optional<mediacache::MemberByteRange> mcRangeFromObjC(int64_t fromBytes,
                                                                  int64_t toBytes) {
    if (fromBytes < 0) return std::nullopt;
    mediacache::MemberByteRange r;
    r.fromBytes = fromBytes;
    if (toBytes > fromBytes) { r.toBytes = toBytes; r.hasToBytes = true; }
    return r;
}
}  // namespace

@interface MCVideoMemberStore ()
@property (nonatomic, assign) std::unique_ptr<mediacache::VideoMemberStore> *storePtr;
- (instancetype)initWithStore:(std::unique_ptr<mediacache::VideoMemberStore>)store;
@end

@implementation MCVideoMemberStore
- (instancetype)initWithStore:(std::unique_ptr<mediacache::VideoMemberStore>)store {
    self = [super init];
    if (self) {
        _storePtr = new std::unique_ptr<mediacache::VideoMemberStore>(std::move(store));
    }
    return self;
}
- (void)dealloc {
    delete _storePtr;
}
- (void)note:(NSString *)url isManifest:(BOOL)isManifest {
    (*_storePtr)->note(std::string(url.UTF8String), isManifest);
}
- (NSString *)parentCacheKey {
    return [NSString stringWithUTF8String:(*_storePtr)->parentCacheKey().c_str()];
}
- (NSString *)memberIdForUrl:(NSString *)url
                  fromBytes:(int64_t)fromBytes
                    toBytes:(int64_t)toBytes {
    auto memberId = (*_storePtr)->memberId(std::string(url.UTF8String),
                                           mcRangeFromObjC(fromBytes, toBytes));
    return [NSString stringWithUTF8String:memberId.c_str()];
}
- (NSData *)read:(NSString *)url
      fromBytes:(int64_t)fromBytes
        toBytes:(int64_t)toBytes {
    auto bytes = (*_storePtr)->read(std::string(url.UTF8String),
                                    mcRangeFromObjC(fromBytes, toBytes));
    if (!bytes) return nil;
    return [NSData dataWithBytes:bytes->data() length:bytes->size()];
}
- (void)write:(NSString *)url
         data:(NSData *)data
         kind:(MCMemberKind)kind
   fromBytes:(int64_t)fromBytes
     toBytes:(int64_t)toBytes {
    (*_storePtr)->write(std::string(url.UTF8String),
                        static_cast<const uint8_t*>(data.bytes), data.length,
                        static_cast<mediacache::MemberKind>(kind),
                        mcRangeFromObjC(fromBytes, toBytes));
}
- (NSData *)fetchThrough:(NSString *)url
                    kind:(MCMemberKind)kind
              fromBytes:(int64_t)fromBytes
                toBytes:(int64_t)toBytes
                   error:(NSError **)error {
    mediacache::MemberFetchOptions opts;
    opts.range = mcRangeFromObjC(fromBytes, toBytes);
    try {
        auto bytes = (*_storePtr)->fetchThrough(
            std::string(url.UTF8String),
            static_cast<mediacache::MemberKind>(kind), opts);
        return [NSData dataWithBytes:bytes.data() length:bytes.size()];
    } catch (const mediacache::MemberHttpError& e) {
        if (error) {
            *error = [NSError errorWithDomain:@"MediaCacheVideoMember"
                                         code:e.status
                                     userInfo:@{NSLocalizedDescriptionKey:
                                                    [NSString stringWithUTF8String:e.what()]}];
        }
        return nil;
    } catch (const std::exception& e) {
        if (error) {
            *error = [NSError errorWithDomain:@"MediaCacheVideoMember"
                                         code:-1
                                     userInfo:@{NSLocalizedDescriptionKey:
                                                    [NSString stringWithUTF8String:e.what()]}];
        }
        return nil;
    }
}
- (NSString *)signUrl:(NSString *)url forceRefresh:(BOOL)forceRefresh {
    auto signed_ = (*_storePtr)->signUrl(std::string(url.UTF8String), forceRefresh);
    return [NSString stringWithUTF8String:signed_.c_str()];
}
- (void)invalidateSignedUrl:(NSString *)url {
    (*_storePtr)->invalidateSignedUrl(std::string(url.UTF8String));
}
@end

// MARK: - MCNativeCache

@implementation MCNativeCache {
    mediacache::MediaCache* _cache;
    std::shared_ptr<mediacache::ConnectivityObserver> _connectivity;
    // Kept alive for as long as the cache is: teardown logs, and a download
    // worker may still be inside the sink when `dealloc` runs.
    std::shared_ptr<LogBridge> _logBridge;
    BOOL _ownsCache;
}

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
          resolveSignedUrl:(MCSignedUrlResolverBlock)resolveSignedUrl
                        plugins:(NSArray<NSValue *> *)plugins
              storageAdapterType:(nullable NSString *)storageAdapterType
        storageAdapterConfigJson:(nullable NSString *)storageAdapterConfigJson
                indexAdapterType:(nullable NSString *)indexAdapterType
          indexAdapterConfigJson:(nullable NSString *)indexAdapterConfigJson
                 indexTuningJson:(nullable NSString *)indexTuningJson
               negativeCacheJson:(nullable NSString *)negativeCacheJson
                connectTimeoutMs:(int64_t)connectTimeoutMs
                  stallTimeoutMs:(int64_t)stallTimeoutMs {
    self = [super init];
    if (!self) return nil;

    mediacache::MediaCacheConfig cfg;
    cfg.basePath = basePath.UTF8String;
    if (maxSize > 0) cfg.maxSizeBytes = maxSize;
    if (strategy.length > 0) cfg.strategy = strategy.UTF8String;
    if (strategyConfigJson.length > 0) {
        cfg.strategyConfig = mediacache::scalarConfigFromJson(strategyConfigJson.UTF8String);
    }
    if (strategiesJson.length > 0) {
        cfg.strategies = mediacache::parseStrategyDescriptorsJson(strategiesJson.UTF8String);
    }
    cfg.ttl = ttl;
    cfg.includeQueryString = includeQueryString;
    if ([layout isEqualToString:@"flat"]) cfg.layout = mediacache::StorageLayout::Flat;
    else if ([layout isEqualToString:@"hashed"]) cfg.layout = mediacache::StorageLayout::Hashed;
    else cfg.layout = mediacache::StorageLayout::Mirror;
    if (naming.length > 0) cfg.naming = std::string(naming.UTF8String);
    if (maxDownloads > 0) cfg.maxConcurrentDownloads = maxDownloads;
    if (cleanupMs > 0) cfg.cleanupIntervalMs = cleanupMs;
    if (downloadProgressIntervalMs >= 0) cfg.downloadProgressIntervalMs = downloadProgressIntervalMs;
    if (downloadProgressMinBytes >= 0) cfg.downloadProgressMinBytes = downloadProgressMinBytes;
    if (cacheProgressIntervalMs >= 0) cfg.cacheProgressIntervalMs = cacheProgressIntervalMs;
    if (cacheProgressMinBytes >= 0) cfg.cacheProgressMinBytes = cacheProgressMinBytes;
    // Logging is wired before the cache exists, so that records from
    // construction itself - including a rejected config - have somewhere to go.
    // With no Swift logger the core writes to the unified log directly and never
    // calls back into Swift at all.
    cfg.logLevel = logLevel;
    cfg.redactUrls = redactUrls;
    if (logHandler != nil) {
        _logBridge = std::make_shared<LogBridge>();
        _logBridge->handler = [logHandler copy];
        _logBridge->forwardTrace = forwardTrace;
        cfg.logCallback = &swiftSink;
        cfg.logCallbackUserData = _logBridge.get();
    } else {
        cfg.logCallback = &osLogSink;
    }
    cfg.ignoreServerHeaders = ignoreServerHeaders;
    cfg.http = mediacache::createURLSessionHttp(cookies);

    bool retryJsonRejected = false;
    if (retryConfigJson && retryConfigJson.length > 0) {
        retryJsonRejected = !parseRetryPolicyJsonNS(retryConfigJson, cfg.retryPolicy);
    }
    if (negativeCacheJson && negativeCacheJson.length > 0) {
        parseNegativeCacheJsonNS(negativeCacheJson, cfg.negativeCache);
    }
    if (connectTimeoutMs > 0) cfg.timeouts.connectMs = connectTimeoutMs;
    if (stallTimeoutMs > 0) cfg.timeouts.stallMs = stallTimeoutMs;

    // The C++ engine treats the transport lane as "on" by default, so always
    // seed a ConnectivityObserver when the resolved policy wants it. This
    // lets UI layers call setOnline(...) to integrate with platform monitors.
    if (cfg.retryPolicy.transport.enabled && cfg.retryPolicy.transport.waitForReconnect) {
        _connectivity = std::make_shared<mediacache::ConnectivityObserver>();
        cfg.connectivity = _connectivity;
    }

    if (customEvictionPolicy) {
        auto* sp = static_cast<std::shared_ptr<mediacache::IEvictionPolicy>*>(customEvictionPolicy);
        cfg.evictionPolicy = *sp;
        delete sp;
    } else {
        mediacache::EvictionPolicyType ptype;
        switch (evictionPolicy) {
            case 0: ptype = mediacache::EvictionPolicyType::LRU; break;
            case 1: ptype = mediacache::EvictionPolicyType::LFU; break;
            default: ptype = mediacache::EvictionPolicyType::Decay; break;
        }
        mediacache::DecayConfig dc;
        if (decayHalfLifeMs > 0) dc.decayHalfLifeMs = decayHalfLifeMs;
        dc.sizeWeight = sizeWeight;
        dc.ageWeight = ageWeight;
        cfg.evictionPolicy = mediacache::createEvictionPolicy(ptype, dc);
    }

    if (proactiveSweepEnabled) {
        cfg.proactiveSweep.enabled = true;
        if (proactiveSweepTargetPct > 0) cfg.proactiveSweep.targetPercent = proactiveSweepTargetPct;
        if (proactiveSweepIntervalHours > 0) cfg.proactiveSweep.intervalHours = proactiveSweepIntervalHours;
    }

    if (idleDecayEnabled) {
        cfg.idleCacheDecay.enabled = true;
        if (idleDecayHalfLifeDays > 0) cfg.idleCacheDecay.halfLifeDays = idleDecayHalfLifeDays;
        cfg.idleCacheDecay.minBudgetBytes = idleDecayMinBudgetBytes;
        if (idleDecaySweepIntervalHours > 0) cfg.idleCacheDecay.sweepIntervalHours = idleDecaySweepIntervalHours;
    }

    cfg.videoStorageMode = MCVideoShapeFromABI(videoStorageMode);
    cfg.videoEvictionMode = MCVideoShapeFromABI(videoEvictionMode);
    if (chunkSizeBytes > 0) cfg.chunkSizeBytes = chunkSizeBytes;

    // Cache-level video prefetch defaults. Per-session StreamingSessionOptions
    // override these (resolved in makeStreamingSession). fetchAheadSeconds is in
    // SECONDS; the C++ core works in ms.
    cfg.videoPrefetch.prefetchBytes = videoPrefetchBytes;
    cfg.videoPrefetch.prefetchSeconds = videoPrefetchSeconds;
    if (videoFetchAheadSeconds > 0)
        cfg.videoPrefetch.bufferAheadMs = videoFetchAheadSeconds * 1000;
    cfg.videoPrefetch.downloadMode = (videoDownloadMode == 1)
        ? mediacache::DownloadMode::Full
        : mediacache::DownloadMode::Progressive;

    if (resolveSignedUrl) {
        MCSignedUrlResolverBlock block = [resolveSignedUrl copy];
        cfg.resolveSignedUrl = [block](const std::string& cacheKey) -> mediacache::SignedUrlResult {
            return invokeSignedUrlBlock(block, cacheKey);
        };
    }

    // Consume plugin handles (ownership transferred from Swift).
    // Each NSValue wraps an opaque `shared_ptr<CachePlugin>*` returned by
    // mc_create_cache_plugin_from_factory(_with_dict). We take ownership,
    // copy the shared_ptr into config.plugins, then free the heap handle.
    for (NSValue *v in plugins) {
        void *raw = [v pointerValue];
        if (!raw) continue;
        auto* sp = static_cast<std::shared_ptr<mediacache::CachePlugin>*>(raw);
        if (*sp) cfg.plugins.push_back(*sp);
        delete sp;
    }

    // Pluggable storage/index backends (design §11). Only a type name + a small
    // scalar JSON map cross the bridge; the core injects basePath and builds the
    // adapter (built-in "sqlite" or an app-registered C++ factory).
    if (storageAdapterType.length > 0) {
        cfg.storageAdapterType = storageAdapterType.UTF8String;
        cfg.storageAdapterConfig = mediacache::scalarConfigFromJson(
            storageAdapterConfigJson ? storageAdapterConfigJson.UTF8String : "");
    }
    if (indexAdapterType.length > 0) {
        cfg.indexAdapterType = indexAdapterType.UTF8String;
        cfg.indexAdapterConfig = mediacache::scalarConfigFromJson(
            indexAdapterConfigJson ? indexAdapterConfigJson.UTF8String : "");
    }
    // Index write cadence + cross-realm coherence (index-persistence design
    // §5): a small JSON doc `{"indexPersistence":{...},"indexCoherence":{...}}`
    // applied via the shared C++ parser so Swift stays in lockstep with every
    // other binding's serialization.
    std::string indexTuningError;
    if (indexTuningJson.length > 0) {
        mediacache::parseMediaCacheConfigJson(indexTuningJson.UTF8String, cfg, &indexTuningError);
    }

    _cache = new mediacache::MediaCache(cfg);
    _ownsCache = YES;
    installStoragePressureProvider(_cache, cfg);

    // Reported after construction because that is when a logger exists: a
    // rejected retry policy or tuning document leaves the cache running on
    // defaults, which is exactly the kind of thing that gets mistaken for the
    // setting not working.
    if (retryJsonRejected) {
        MC_WARN(_cache->logger(), MC_LOG_EVENT_CONFIG_OPTION_DOWNGRADED,
                mediacache::log::str(MC_LOG_FIELD_FIELD, "retry"),
                mediacache::log::str(MC_LOG_FIELD_REASON, "unparseable_json"));
    }
    if (!indexTuningError.empty()) {
        MC_WARN(_cache->logger(), MC_LOG_EVENT_CONFIG_OPTION_DOWNGRADED,
                mediacache::log::str(MC_LOG_FIELD_FIELD, "indexTuning"),
                mediacache::log::str(MC_LOG_FIELD_REASON, indexTuningError));
    }
    return self;
}

- (instancetype)initWithConfigJSON:(NSString *)configJSON
                  resolveSignedUrl:(MCSignedUrlResolverBlock)resolveSignedUrl {
    return [self initWithConfigJSON:configJSON
                   resolveSignedUrl:resolveSignedUrl
                         logHandler:nil
                       forwardTrace:NO];
}

- (instancetype)initWithConfigJSON:(NSString *)configJSON
                  resolveSignedUrl:(MCSignedUrlResolverBlock)resolveSignedUrl
                        logHandler:(MCLogHandler)logHandler
                      forwardTrace:(BOOL)forwardTrace {
    self = [super init];
    if (!self) return nil;

    mediacache::MediaCacheConfig cfg;
    std::string parseErr;
    const char* jsonC = configJSON ? configJSON.UTF8String : "";
    if (!mediacache::parseMediaCacheConfigJson(std::string_view(jsonC ? jsonC : ""),
                                               cfg, &parseErr)) {
        // Malformed config → fail construction rather than silently building a
        // default cache the caller never asked for.
        return nil;
    }

    // Platform-owned concerns the shared parser deliberately leaves unset.
    // Logging goes first so that anything construction itself emits has a
    // destination; the parser has already read logLevel and redactUrls out of
    // the JSON, but a sink cannot travel in JSON.
    if (logHandler != nil) {
        _logBridge = std::make_shared<LogBridge>();
        _logBridge->handler = [logHandler copy];
        _logBridge->forwardTrace = forwardTrace;
        cfg.logCallback = &swiftSink;
        cfg.logCallbackUserData = _logBridge.get();
    } else {
        cfg.logCallback = &osLogSink;
    }
    // `cookies` is read here rather than by the shared parser: it selects a
    // *transport*, and the transport is the one part of the config each
    // platform builds for itself. Absent means on, matching every other SDK.
    cfg.http = mediacache::createURLSessionHttp(cookiesEnabledInConfigJSON(configJSON));
    if (cfg.retryPolicy.transport.enabled && cfg.retryPolicy.transport.waitForReconnect) {
        _connectivity = std::make_shared<mediacache::ConnectivityObserver>();
        cfg.connectivity = _connectivity;
    }
    if (resolveSignedUrl) {
        MCSignedUrlResolverBlock block = [resolveSignedUrl copy];
        cfg.resolveSignedUrl = [block](const std::string& cacheKey) -> mediacache::SignedUrlResult {
            return invokeSignedUrlBlock(block, cacheKey);
        };
    }

    _cache = new mediacache::MediaCache(cfg);
    _ownsCache = YES;
    installStoragePressureProvider(_cache, cfg);
    return self;
}

- (instancetype)initAdoptingHandle:(void *)handle {
    self = [super init];
    if (!self) return nil;
    _cache = static_cast<mediacache::MediaCache*>(handle);
    // Ownership transfers to this wrapper: the caller built the C++ cache and
    // hands it over; we free it on dealloc, mirroring the create path.
    _ownsCache = YES;
    return self;
}

- (instancetype)initBorrowingHandle:(void *)handle {
    self = [super init];
    if (!self) return nil;
    _cache = static_cast<mediacache::MediaCache*>(handle);
    // Non-owning: the handle is owned elsewhere (e.g. another plugin). We must
    // NOT free it on dealloc.
    _ownsCache = NO;
    return self;
}

- (void *)cppHandle {
    return _cache;
}

- (int32_t)logLevel {
    const auto& target = _cache->logger().target();
    return (int32_t)(target ? target->level() : mediacache::log::LogTarget::process().level());
}

- (BOOL)redactsUrls {
    const auto& target = _cache->logger().target();
    return target ? target->redactUrls() : YES;
}

- (NSString *)strategy {
    return [NSString stringWithUTF8String:_cache->strategy().c_str()];
}

- (void)dealloc {
    if (_ownsCache) delete _cache;
}

// Shared converter so `get` and `put` populate the same C++ GetOptions
// struct. Mirrors `optsFromC` in libmediacache/src/mediacache_capi.cpp: a nil
// strategy leaves the choice to the entry's stored type, then the cache level.
static mediacache::GetOptions optsFromObjC(MCGetOptions *opts, mediacache::MediaCache* cache) {
    mediacache::GetOptions cOpts;
    if (!opts) return cOpts;
    if (opts.strategy.length > 0) cOpts.strategy = opts.strategy.UTF8String;
    if (opts.strategyConfigJson.length > 0) {
        cOpts.strategyConfig = mediacache::scalarConfigFromJson(opts.strategyConfigJson.UTF8String);
    }
    cOpts.ttl = opts.ttl;
    cOpts.ignoreServerHeaders = opts.ignoreServerHeaders;
    cOpts.ignoreServerHeadersTri = opts.ignoreServerHeaders ? 1 : -1;
    if (opts.cacheKey) cOpts.cacheKey = opts.cacheKey.UTF8String;
    for (NSString *tag in opts.tags) cOpts.tags.push_back(tag.UTF8String);
    for (NSString *hKey in opts.headers) {
        cOpts.headers[std::string(hKey.UTF8String)] = std::string(opts.headers[hKey].UTF8String);
    }
    if (opts.resolveSignedUrl) {
        MCSignedUrlResolverBlock resolver = opts.resolveSignedUrl;
        cOpts.resolveSignedUrl = [resolver](const std::string& cacheKey) -> mediacache::SignedUrlResult {
            return invokeSignedUrlBlock(resolver, cacheKey);
        };
    }
    cOpts.pinned = opts.pinned;
    cOpts.includeQueryString = opts.includeQueryString;
    if (opts.priority >= 0 && opts.priority <= 3) {
        cOpts.priority = static_cast<mediacache::DownloadPriority>(opts.priority);
        cOpts.prioritySet = true;
    } else {
        cOpts.prioritySet = (opts.prioritySet != 0);
    }
    if (opts.connectTimeoutMs > 0) cOpts.timeouts.connectMs = opts.connectTimeoutMs;
    if (opts.stallTimeoutMs > 0) cOpts.timeouts.stallMs = opts.stallTimeoutMs;
    cOpts.maxInMemoryBodyBytes = opts.maxInMemoryBodyBytes;
    if (opts.retryConfigJson && opts.retryConfigJson.length > 0) {
        mediacache::RetryPolicy merged = cache->retryPolicy();
        if (parseRetryPolicyJsonNS(opts.retryConfigJson, merged)) {
            cOpts.retry = merged;
        } else {
            // The request proceeds under the cache-wide policy, so a per-call
            // override that never applied looks like the override being ignored.
            MC_WARN(cache->logger(), MC_LOG_EVENT_CONFIG_OPTION_DOWNGRADED,
                    mediacache::log::str(MC_LOG_FIELD_FIELD, "retry"),
                    mediacache::log::str(MC_LOG_FIELD_REASON, "unparseable_json"));
        }
    }
    if (opts.negativeCacheJson && opts.negativeCacheJson.length > 0) {
        mediacache::NegativeCachePolicy merged = cache->negativeCachePolicy();
        if (parseNegativeCacheJsonNS(opts.negativeCacheJson, merged)) {
            cOpts.negativeCache = merged;
        } else {
            MC_WARN(cache->logger(), MC_LOG_EVENT_CONFIG_OPTION_DOWNGRADED,
                    mediacache::log::str(MC_LOG_FIELD_FIELD, "negativeCache"),
                    mediacache::log::str(MC_LOG_FIELD_REASON, "unparseable_json"));
        }
    }
    if (opts.credentials) cOpts.credentials = opts.credentials.UTF8String;
    if (opts.naming) cOpts.naming = opts.naming.UTF8String;
    if (opts.filename) cOpts.filename = opts.filename.UTF8String;
    if (opts.version) cOpts.version = opts.version.UTF8String;
    // Byte-range slice get(): routes into the composite offset path when a valid
    // window is set (toBytes exclusive, > fromBytes >= 0). Default -1/-1 = whole resource.
    cOpts.fromBytes = opts.fromBytes;
    cOpts.toBytes = opts.toBytes;
    // Seconds window (progressive-MP4 slice get); honoured only when no byte
    // range is given. C++ resolves it against the moov.
    cOpts.fromSeconds = opts.fromSeconds;
    cOpts.toSeconds = opts.toSeconds;
    // Per-call identity for subscriber-aware cancellation; 0 = none.
    cOpts.requestId = opts.requestId;
    return cOpts;
}

- (MCGetResult *)get:(NSString *)url options:(MCGetOptions *)opts {
    mediacache::GetOptions cOpts = optsFromObjC(opts, _cache);
    auto r = _cache->get(std::string(url.UTF8String), cOpts);
    return [[MCGetResult alloc] initWithUri:[NSString stringWithUTF8String:r.uri.c_str()]
                                  fromCache:r.fromCache
                                  sizeBytes:r.sizeBytes
                                   cacheKey:[NSString stringWithUTF8String:r.cacheKey.c_str()]
                                      error:r.error.empty() ? nil : [NSString stringWithUTF8String:r.error.c_str()]
                                  errorCode:r.errorCode.empty() ? nil : [NSString stringWithUTF8String:r.errorCode.c_str()]
                                       body:bodyAsData(r.body)];
}

- (NSString *)put:(NSString *)url data:(NSData *)data options:(MCGetOptions *)opts {
    mediacache::GetOptions cOpts = optsFromObjC(opts, _cache);
    // put() always carries an explicit strategy/priority - the Swift facade
    // mirrors this. Without it, refetches would silently fall back to the
    // cache-level default and surprise users who set per-put options.
    if (cOpts.strategy.empty()) cOpts.strategy = mediacache::CacheStrategy::CacheFirst;
    if (opts && opts.priority >= 0 && opts.priority <= 3) {
        cOpts.prioritySet = true;
    }
    std::string urlStr = url ? std::string(url.UTF8String) : std::string{};
    const uint8_t* bytes = static_cast<const uint8_t*>(data.bytes);
    std::string cacheKey = _cache->put(urlStr, bytes, data.length, cOpts);
    if (cacheKey.empty()) return nil;
    return [NSString stringWithUTF8String:cacheKey.c_str()];
}

- (NSString *)putFromPath:(NSString *)url
                  srcPath:(NSString *)srcPath
                     move:(BOOL)move
                  options:(MCGetOptions *)opts {
    if (srcPath.length == 0) return nil;
    mediacache::GetOptions cOpts = optsFromObjC(opts, _cache);
    if (cOpts.strategy.empty()) cOpts.strategy = mediacache::CacheStrategy::CacheFirst;
    if (opts && opts.priority >= 0 && opts.priority <= 3) {
        cOpts.prioritySet = true;
    }
    std::string urlStr = url ? std::string(url.UTF8String) : std::string{};
    std::string srcStr(srcPath.UTF8String);
    std::string cacheKey = _cache->putFromPath(urlStr, srcStr, cOpts, move ? true : false);
    if (cacheKey.empty()) return nil;
    return [NSString stringWithUTF8String:cacheKey.c_str()];
}

- (BOOL)has:(NSString *)cacheKey {
    return _cache->has(std::string(cacheKey.UTF8String));
}

- (void)prefetch:(NSArray<MCPrefetchItem *> *)items shared:(MCGetOptions *)shared {
    if (items.count == 0) return;
    mediacache::GetOptions sharedOpts = shared ? optsFromObjC(shared, _cache)
                                               : mediacache::GetOptions{};
    std::vector<mediacache::PrefetchItem> list;
    list.reserve(items.count);
    for (MCPrefetchItem *item in items) {
        if (item.url.length == 0) continue;  // skip malformed entries
        mediacache::PrefetchItem cItem;
        cItem.url = std::string(item.url.UTF8String);
        if (item.options) {
            cItem.options = optsFromObjC(item.options, _cache);
            cItem.optionsSet = true;
        }
        list.push_back(std::move(cItem));
    }
    if (list.empty()) return;
    _cache->prefetch(list, sharedOpts);
}

- (void)invalidate:(NSString *)cacheKey {
    _cache->invalidate(std::string(cacheKey.UTF8String));
}

- (int)invalidateMany:(NSArray<NSString *> *)cacheKeys {
    std::vector<std::string> list;
    list.reserve(cacheKeys.count);
    for (NSString *cacheKey in cacheKeys) {
        list.emplace_back(cacheKey.UTF8String);
    }
    return _cache->invalidateMany(list);
}

- (int)invalidateByTag:(NSString *)tag {
    return _cache->invalidateByTag(std::string(tag.UTF8String));
}

static mediacache::InvalidationMode invalidationMode(BOOL soft) {
    return soft ? mediacache::InvalidationMode::Soft : mediacache::InvalidationMode::Hard;
}

- (void)invalidate:(NSString *)cacheKey soft:(BOOL)soft {
    _cache->invalidate(std::string(cacheKey.UTF8String), invalidationMode(soft));
}

- (int)invalidateMany:(NSArray<NSString *> *)cacheKeys soft:(BOOL)soft {
    std::vector<std::string> list;
    list.reserve(cacheKeys.count);
    for (NSString *cacheKey in cacheKeys) {
        list.emplace_back(cacheKey.UTF8String);
    }
    return _cache->invalidateMany(list, invalidationMode(soft));
}

- (int)invalidateByTag:(NSString *)tag soft:(BOOL)soft {
    return _cache->invalidateByTag(std::string(tag.UTF8String), invalidationMode(soft));
}

- (MCRevalidateResult *)revalidate:(NSString *)cacheKey force:(BOOL)force {
    mediacache::RevalidateOptions opts;
    opts.force = force;
    return [[MCRevalidateResult alloc] initWithResult:_cache->revalidate(std::string(cacheKey.UTF8String), opts)];
}

- (void)clear {
    _cache->clear();
}

- (MCCacheStats *)stats {
    return [[MCCacheStats alloc] initWith:_cache->stats()];
}

- (MCCacheMetrics *)metrics {
    return [[MCCacheMetrics alloc] initWith:_cache->getMetrics()];
}

- (int64_t)fetchAheadMs {
    return _cache->videoPrefetchDefaults().bufferAheadMs;
}

- (void)resetMetrics {
    _cache->resetMetrics();
}

// ── Negative cache (docs/negative-caching-design.md) ─────────────────────
- (nullable NSString *)failureJSONFor:(NSString *)urlOrCacheKey {
    auto record = _cache->getFailure(std::string(urlOrCacheKey.UTF8String));
    if (!record) return nil;
    NSDictionary *obj = @{
        @"status": @(record->status),
        @"errorCode": [NSString stringWithUTF8String:record->errorCode.c_str()],
        @"reason": [NSString stringWithUTF8String:record->reason.c_str()],
        @"firstFailedAt": @(record->firstFailedAt),
        @"lastFailedAt": @(record->lastFailedAt),
        @"consecutive": @(record->consecutive),
        @"suppressUntil": @(record->suppressUntil),
        @"suppressedHits": @(record->suppressedHits),
    };
    NSData *data = [NSJSONSerialization dataWithJSONObject:obj options:0 error:nil];
    if (!data) return nil;
    return [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding];
}

- (BOOL)clearFailure:(NSString *)urlOrCacheKey {
    return _cache->clearFailure(std::string(urlOrCacheKey.UTF8String)) ? YES : NO;
}

- (int)clearFailures {
    return _cache->clearFailures();
}

- (NSArray<MCCacheEntryObj *> *)listAll {
    auto entries = _cache->listAll();
    NSMutableArray *arr = [NSMutableArray arrayWithCapacity:entries.size()];
    for (const auto& e : entries) {
        [arr addObject:[[MCCacheEntryObj alloc] initWith:e cache:_cache]];
    }
    return [arr copy];
}

- (MCCacheEntryObj *)getEntry:(NSString *)cacheKey {
    auto opt = _cache->getMetadata(std::string(cacheKey.UTF8String));
    if (!opt.has_value()) return nil;
    return [[MCCacheEntryObj alloc] initWith:*opt cache:_cache];
}

- (MCSyncResult *)sync:(nullable NSNumber *)removeOrphans {
    std::optional<bool> ro;
    if (removeOrphans != nil) ro = removeOrphans.boolValue;
    auto r = _cache->sync(ro);
    return [[MCSyncResult alloc] initWithOrphanedEntries:(int)r.orphanedEntries.size()
                                          orphanedFiles:(int)r.orphanedFiles.size()
                                           removedFiles:r.removedOrphanedFiles
                                        repairedEntries:r.repairedEntries];
}

namespace {
// Wrap a C++ unsubscribe std::function into an Obj-C block that's safe
// to invoke twice (second call is a no-op). Shared between cache-level
// and per-key subscriptions.
MCCancellable wrapUnsubscribe(std::function<void()> unsub) {
    __block auto captured = std::make_shared<std::function<void()>>(std::move(unsub));
    return ^{
        if (*captured) { (*captured)(); *captured = nullptr; }
    };
}

// Build a C++ listener that boxes each `CacheEvent` into an `MCCacheEvent`
// and forwards to the user's Obj-C handler. Used for both `on:` and
// `onForCacheKey:`.
std::function<void(const mediacache::CacheEvent&)>
toNativeListener(MCEventHandler handler) {
    return [handler](const mediacache::CacheEvent& event) {
        NSArray<MCByteRange *> *ranges = @[];
        if (!event.ranges.empty()) {
            NSMutableArray *arr =
                [NSMutableArray arrayWithCapacity:event.ranges.size()];
            for (const auto& r : event.ranges) {
                [arr addObject:[[MCByteRange alloc] initWithFromBytes:r.fromBytes
                                                             toBytes:r.toBytes]];
            }
            ranges = [arr copy];
        }
        // nil rather than @"" where the core left `reason` unset, so callers
        // can test it rather than comparing against an empty string.
        NSString *reasonStr =
            event.reason.empty()
                ? nil
                : [NSString stringWithUTF8String:event.reason.c_str()];
        MCCacheEvent *evt = [[MCCacheEvent alloc]
            initWithType:static_cast<int>(event.type)
                cacheKey:[NSString stringWithUTF8String:event.cacheKey.c_str()]
               sizeBytes:event.sizeBytes
                 percent:event.percent
           bytesReceived:event.bytesReceived
              totalBytes:event.totalBytes
                  ranges:ranges
                  reason:reasonStr
              httpStatus:event.httpStatus
     consecutiveFailures:event.consecutiveFailures
           suppressUntil:event.suppressUntil];
        @try {
            handler(evt);
        } @catch (NSException *e) {
            // The C++ emitter contains a throwing listener and logs
            // listener.threw, but only for C++ exceptions - an ObjC one would
            // unwind straight through it and take the download thread with it.
            // Rethrowing as a C++ exception hands it back to that machinery.
            const char* reason = e.reason.UTF8String;
            throw std::runtime_error(reason ? reason : "ObjC exception from event listener");
        }
    };
}
}  // namespace

- (MCCancellable)on:(int32_t)eventType handler:(MCEventHandler)handler {
    auto unsub = _cache->on(static_cast<mediacache::EventType>(eventType),
                            toNativeListener(handler));
    return wrapUnsubscribe(std::move(unsub));
}

- (MCCancellable)onForCacheKey:(NSString *)cacheKey
                eventType:(int32_t)eventType
              wantsRanges:(BOOL)wantsRanges
                  handler:(MCEventHandler)handler {
    auto unsub = _cache->eventEmitter().onForCacheKey(
        static_cast<mediacache::EventType>(eventType),
        std::string(cacheKey.UTF8String),
        toNativeListener(handler),
        wantsRanges ? true : false);
    return wrapUnsubscribe(std::move(unsub));
}

- (BOOL)hasListenersForCacheKey:(NSString *)cacheKey eventType:(int32_t)eventType {
    return _cache->eventEmitter().hasListenersFor(
        static_cast<mediacache::EventType>(eventType),
        std::string(cacheKey.UTF8String));
}

- (NSString *)cacheKeyForUrl:(NSString *)url options:(MCGetOptions *)opts {
    mediacache::GetOptions cOpts = optsFromObjC(opts, _cache);
    std::string cacheKey = _cache->resolveCacheKey(std::string(url.UTF8String), cOpts);
    return [NSString stringWithUTF8String:cacheKey.c_str()];
}

- (NSArray<MCByteRange *> *)bufferedRangesForCacheKey:(NSString *)cacheKey {
    auto ranges = _cache->getBufferedRanges(std::string(cacheKey.UTF8String));
    NSMutableArray *arr = [NSMutableArray arrayWithCapacity:ranges.size()];
    for (const auto& r : ranges) {
        [arr addObject:[[MCByteRange alloc] initWithFromBytes:r.fromBytes toBytes:r.toBytes]];
    }
    return [arr copy];
}

- (void)enqueueDownloadWithCacheKey:(NSString *)cacheKey url:(NSString *)url
                    fromBytes:(int64_t)fromBytes toBytes:(int64_t)toBytes
                      priority:(int32_t)priority {
    mediacache::DownloadRequest req;
    req.cacheKey = cacheKey.UTF8String;
    req.url = url.UTF8String;
    req.fromBytes = fromBytes;
    req.toBytes = toBytes;
    req.priority = static_cast<mediacache::DownloadPriority>(priority);
    _cache->downloadManager().enqueue(req);
}

- (void)cancelDownload:(NSString *)cacheKey {
    _cache->cancelDownload(std::string(cacheKey.UTF8String));
}

- (void)cancelDownload:(NSString *)cacheKey requestId:(uint64_t)requestId {
    _cache->cancelDownload(std::string(cacheKey.UTF8String), requestId);
}

- (void)setPriority:(NSString *)cacheKey priority:(int32_t)priority {
    _cache->setPriority(std::string(cacheKey.UTF8String),
                        static_cast<mediacache::DownloadPriority>(priority));
}

- (void)setProgressCadence:(int32_t)kind
                  cacheKey:(NSString *)cacheKey
                intervalMs:(int32_t)intervalMs
                  minBytes:(int64_t)minBytes {
    auto k = (kind == 1) ? mediacache::MediaCache::ProgressKind::Cache
                         : mediacache::MediaCache::ProgressKind::Download;
    _cache->setProgressCadence(k, std::string(cacheKey.UTF8String),
                               (int)intervalMs, (int64_t)minBytes);
}

- (void)clearProgressCadence:(int32_t)kind cacheKey:(NSString *)cacheKey {
    auto k = (kind == 1) ? mediacache::MediaCache::ProgressKind::Cache
                         : mediacache::MediaCache::ProgressKind::Download;
    _cache->clearProgressCadence(k, std::string(cacheKey.UTF8String));
}

- (void)cancelAllDownloads {
    _cache->cancelAllDownloads();
}

- (NSData *)readBlockingCacheKey:(NSString *)cacheKey fromBytes:(int64_t)fromBytes toBytes:(int64_t)toBytes {
    return [self readBlockingCacheKey:cacheKey fromBytes:fromBytes toBytes:toBytes timeoutMs:10000];
}

- (NSData *)readBlockingCacheKey:(NSString *)cacheKey fromBytes:(int64_t)fromBytes toBytes:(int64_t)toBytes timeoutMs:(int64_t)timeoutMs {
    int length = (int)(toBytes - fromBytes);
    if (length <= 0) return nil;
    std::vector<uint8_t> buf(length);
    int n = _cache->readBlockingInto(std::string(cacheKey.UTF8String), fromBytes, toBytes, buf.data(), length,
                                     std::chrono::milliseconds(timeoutMs));
    if (n <= 0) return nil;
    return [NSData dataWithBytes:buf.data() length:n];
}

- (NSData *)readBlockingSession:(MCStreamingSession *)session fromBytes:(int64_t)fromBytes toBytes:(int64_t)toBytes {
    int length = (int)(toBytes - fromBytes);
    if (length <= 0) return nil;
    std::shared_ptr<mediacache::StreamingSession> native = *session.sessionPtr;
    std::vector<uint8_t> buf(length);
    int n = _cache->readSessionBlockingInto(*native, fromBytes, toBytes, buf.data(), length);
    if (n <= 0) return nil;
    return [NSData dataWithBytes:buf.data() length:n];
}

- (NSData *)mappedDataForCacheKey:(NSString *)cacheKey {
    auto mf = _cache->mapFile(std::string(cacheKey.UTF8String));
    if (!mf.has_value() || !mf->valid()) return nil;

    auto* heap = new mediacache::MappedFile(std::move(*mf));
    const void* ptr = heap->data();
    NSUInteger len = heap->size();
    return [[NSData alloc] initWithBytesNoCopy:const_cast<void*>(ptr)
                                        length:len
                                   deallocator:^(void* __unused bytes, NSUInteger __unused length) {
        delete heap;
    }];
}

- (int64_t)getTotalSize:(NSString *)cacheKey {
    return _cache->getTotalSize(std::string(cacheKey.UTF8String));
}

- (MCStreamingSession *)createSessionWithCacheKey:(NSString *)cacheKey
                                         url:(NSString *)url
                            downloadMode:(int32_t)downloadMode
                               cacheStrategy:(nullable NSString *)cacheStrategy {
    return [self createSessionWithCacheKey:cacheKey url:url downloadMode:downloadMode
                        cacheStrategy:cacheStrategy options:nil];
}

- (MCStreamingSession *)createSessionWithCacheKey:(NSString *)cacheKey
                                         url:(NSString *)url
                                downloadMode:(int32_t)downloadMode
                               cacheStrategy:(nullable NSString *)cacheStrategy
                                     options:(MCGetOptions *)options {
    mediacache::StreamingConfig sc;
    sc.downloadMode = static_cast<mediacache::DownloadMode>(downloadMode);
    // Reuse the shared get/put marshaller so a streamed video honours the
    // full per-request option set (ttl/tags/headers/credentials/priority/
    // retry/resolveSignedUrl). A strategy in the bundle wins over the
    // positional one.
    if (options) sc.requestOptions = optsFromObjC(options, _cache);
    sc.cacheStrategy = !sc.requestOptions.strategy.empty()
        ? sc.requestOptions.strategy
        : std::string(cacheStrategy.length > 0 ? cacheStrategy.UTF8String : "");
    if (options) {
        sc.prefetchBytes = options.prefetchBytes;
        sc.prefetchSeconds = options.prefetchSeconds;
        sc.videoStorageMode = MCVideoShapeFromABI(options.videoStorageMode);
        sc.videoEvictionMode = MCVideoShapeFromABI(options.videoEvictionMode);
        sc.chunkSizeBytes = options.chunkSizeBytes;
        // Sliding fetch-ahead window. Public unit is SECONDS; the C++
        // StreamingConfig knob is `prefetchWindowMs` (milliseconds), so the
        // seconds→ms conversion happens here at the C++ boundary. 0 = unset →
        // leave the StreamingConfig default (10s).
        if (options.fetchAheadSeconds > 0)
            sc.prefetchWindowMs = options.fetchAheadSeconds * 1000;
    }
    auto session = _cache->createStreamingSession(
        std::string(cacheKey.UTF8String), std::string(url.UTF8String), sc);
    return [[MCStreamingSession alloc] initWithSession:session];
}

- (void)prefetchStreamWithCacheKey:(NSString *)cacheKey
                          url:(NSString *)url
                        bytes:(int64_t)bytes
                      seconds:(int64_t)seconds
                      options:(MCGetOptions *)options
             variantPreference:(int)variantPreference
                    maxBitrate:(int64_t)maxBitrate {
    mediacache::StreamingConfig sc;
    sc.downloadMode = mediacache::DownloadMode::Progressive;  // feed warm
    if (options) {
        sc.requestOptions = optsFromObjC(options, _cache);
        sc.cacheStrategy = sc.requestOptions.strategy;
        sc.prefetchBytes = options.prefetchBytes;
        sc.prefetchSeconds = options.prefetchSeconds;
        sc.videoStorageMode = MCVideoShapeFromABI(options.videoStorageMode);
        sc.videoEvictionMode = MCVideoShapeFromABI(options.videoEvictionMode);
        sc.chunkSizeBytes = options.chunkSizeBytes;
        // Seconds → ms at the C++ boundary; 0 = unset → keep default.
        if (options.fetchAheadSeconds > 0)
            sc.prefetchWindowMs = options.fetchAheadSeconds * 1000;
    }
    _cache->prefetchStream(std::string(cacheKey.UTF8String), std::string(url.UTF8String),
                           bytes, seconds, std::move(sc), variantPreference,
                           maxBitrate);
}

- (void)flushIndex { _cache->flushIndex(); }
- (int64_t)checkStoragePressure:(int64_t)deviceFreeBytes signalled:(BOOL)signalled {
    return _cache->checkStoragePressure(deviceFreeBytes, signalled == YES);
}
- (void)markActive { _cache->markActive(); }
- (int)runProactiveSweep { return _cache->runProactiveSweep(); }
- (int)runIdleSweep { return _cache->runIdleSweep(); }
- (int)runBackgroundSweep { return _cache->runBackgroundSweep(); }

- (void)pin:(NSString *)cacheKey { _cache->pin(std::string(cacheKey.UTF8String)); }
- (void)unpin:(NSString *)cacheKey { _cache->unpin(std::string(cacheKey.UTF8String)); }

- (BOOL)setVideoEvictionMode:(NSString *)cacheKey mode:(int)mode {
    auto shape = MCVideoShapeFromABI(mode);
    if (!shape.has_value()) return NO;
    return _cache->setVideoEvictionMode(std::string(cacheKey.UTF8String), *shape) ? YES : NO;
}

- (NSArray<MCCacheEntryObj *> *)listChunks:(NSString *)cacheKey {
    auto chunks = _cache->listChunks(std::string(cacheKey.UTF8String));
    NSMutableArray *arr = [NSMutableArray arrayWithCapacity:chunks.size()];
    for (const auto& e : chunks) {
        [arr addObject:[[MCCacheEntryObj alloc] initWith:e cache:_cache]];
    }
    return [arr copy];
}

- (size_t)computeTeeCapacity:(int64_t)totalSize durationMs:(double)durationMs {
    return mediacache::computeTeeCapacity(totalSize, durationMs);
}

- (void)resizeTee:(NSString *)cacheKey capacity:(size_t)capacity {
    _cache->teeBuffer().resize(std::string(cacheKey.UTF8String), capacity);
}

- (void)setOnline:(BOOL)online {
    if (_connectivity) _connectivity->setOnline(online);
}

- (BOOL)hasConnectivityObserver {
    return _connectivity != nullptr;
}

// MARK: - Composite members

- (void)compositeWriteMember:(NSString *)parentCacheKey
                    memberId:(NSString *)memberId
                        data:(NSData *)data
                      ttlSec:(int64_t)ttlSec {
    _cache->compositeStore().writeMember(
        std::string(parentCacheKey.UTF8String), std::string(memberId.UTF8String),
        static_cast<const uint8_t*>(data.bytes), data.length, ttlSec);
}

- (NSData *)compositeReadMember:(NSString *)parentCacheKey memberId:(NSString *)memberId {
    auto bytes = _cache->compositeStore().readMember(
        std::string(parentCacheKey.UTF8String), std::string(memberId.UTF8String));
    if (!bytes) return nil;
    return [NSData dataWithBytes:bytes->data() length:bytes->size()];
}

- (BOOL)compositeHasMember:(NSString *)parentCacheKey memberId:(NSString *)memberId {
    return _cache->compositeStore().hasMember(std::string(parentCacheKey.UTF8String),
                                              std::string(memberId.UTF8String));
}

- (NSArray<MCCompositeMemberInfo *> *)compositeListMembers:(NSString *)parentCacheKey {
    auto members = _cache->compositeStore().listMembers(
        std::string(parentCacheKey.UTF8String));
    NSMutableArray<MCCompositeMemberInfo *> *out =
        [NSMutableArray arrayWithCapacity:members.size()];
    for (const auto& m : members) {
        [out addObject:[[MCCompositeMemberInfo alloc]
                           initWithMemberId:[NSString stringWithUTF8String:m.id.c_str()]
                                     offset:m.offset
                                        len:m.len
                                    present:m.present]];
    }
    return out;
}

- (void)compositeEvictMember:(NSString *)parentCacheKey memberId:(NSString *)memberId {
    _cache->compositeStore().evictMember(std::string(parentCacheKey.UTF8String),
                                         std::string(memberId.UTF8String));
}

+ (NSString *)compositeByteRangeMemberIdForUrl:(NSString *)url
                                         fromBytes:(int64_t)fromBytes
                                            toBytes:(int64_t)toBytes {
    auto memberId = mediacache::CompositeStore::byteRangeMemberId(
        std::string(url.UTF8String), fromBytes, toBytes);
    return [NSString stringWithUTF8String:memberId.c_str()];
}

// MARK: - Composite Layer-1 offset chunks

- (void)compositeWriteChunk:(NSString *)cacheKey offset:(int64_t)offset data:(NSData *)data {
    if (!cacheKey || !data || offset < 0 || data.length == 0) return;
    std::string k(cacheKey.UTF8String);
    auto& store = _cache->rangeStore();
    store.writeRange(k, offset, static_cast<const uint8_t*>(data.bytes), data.length);
    store.persistIndex(k);
}

- (NSData *)compositeReadChunk:(NSString *)cacheKey offset:(int64_t)offset length:(int64_t)length {
    if (!cacheKey || offset < 0 || length <= 0) return nil;
    // Non-blocking present-or-nil read (matches the web composite readChunk) -
    // does NOT block on an in-flight streaming download covering the window.
    auto bytes = _cache->rangeStore().readRange(std::string(cacheKey.UTF8String),
                                                offset, offset + length);
    if (!bytes) return nil;
    return [NSData dataWithBytes:bytes->data() length:bytes->size()];
}

- (NSArray<MCByteRange *> *)compositeGetRanges:(NSString *)cacheKey {
    return [self bufferedRangesForCacheKey:cacheKey];
}

- (void)compositeEvictChunk:(NSString *)cacheKey offset:(int64_t)offset length:(int64_t)length {
    if (!cacheKey || offset < 0 || length <= 0) return;
    std::string k(cacheKey.UTF8String);
    auto& store = _cache->rangeStore();
    store.deleteRange(k, offset, offset + length);
    store.persistIndex(k);
}

// MARK: - VideoMemberStore

- (MCVideoMemberStore *)createVideoMemberStore:(MCVideoMemberStoreConfig *)config {
    mediacache::VideoMemberStoreConfig cfg;
    if (config) {
        if (config.strategy.length > 0) cfg.strategy = config.strategy.UTF8String;
        cfg.manifestTtl = config.manifestTtl;
        cfg.segmentTtl = config.segmentTtl;
        cfg.keyTtl = config.keyTtl;
        for (NSString *hKey in config.headers) {
            cfg.headers[std::string(hKey.UTF8String)] =
                std::string(config.headers[hKey].UTF8String);
        }
        cfg.includeQueryString = config.includeQueryString;
        if (config.cacheKey.length > 0) cfg.cacheKey = config.cacheKey.UTF8String;
        // Adaptive members are always segment-stored - the manifest already
        // splits them - so only the eviction unit crosses over.
        cfg.storageMode = mediacache::VideoStorageMode::Segmented;
        cfg.videoEvictionMode = MCVideoShapeFromABI(config.videoEvictionMode);
        cfg.segmentSize = config.chunkSizeBytes;
        if (config.format) cfg.format = config.format.UTF8String;
        // Parent-entry request defaults (mirror MCGetOptions). Straight through,
        // like the three TTLs above: Swift already encoded absent as `-1`
        // (`config.ttl ?? -1`), so a `> 0` test here would fold `0` - "expire
        // immediately" - back into "no TTL set, use server headers".
        cfg.ttl = config.ttl;
        for (NSString *tag in config.tags) {
            cfg.tags.emplace_back(tag.UTF8String);
        }
        cfg.pinned = config.pinned;
        if (config.priority >= 0 && config.priority <= 3) {
            cfg.priority = static_cast<mediacache::DownloadPriority>(config.priority);
            cfg.prioritySet = true;
        }
        if (config.credentials) cfg.credentials = config.credentials.UTF8String;
        if (config.version) cfg.version = config.version.UTF8String;
        cfg.ignoreServerHeadersTri = (config.ignoreServerHeaders != 0) ? 1 : -1;
        if (config.retryConfigJson.length > 0) {
            mediacache::RetryPolicy merged = _cache->retryPolicy();
            if (mediacache::parseRetryPolicyJson(
                    std::string(config.retryConfigJson.UTF8String), merged)) {
                cfg.retry = merged;
            }
        }
        if (config.connectTimeoutMs > 0) cfg.timeouts.connectMs = config.connectTimeoutMs;
        if (config.stallTimeoutMs > 0) cfg.timeouts.stallMs = config.stallTimeoutMs;
        if (config.resolveSignedUrl) {
            MCSignedUrlResolverBlock block = [config.resolveSignedUrl copy];
            cfg.resolveSignedUrl =
                [block](const std::string& cacheKey) -> mediacache::SignedUrlResult {
                    return invokeSignedUrlBlock(block, cacheKey);
                };
        }
        // else: leave empty - createVideoMemberStore inherits the cache-level resolver.
    }
    auto store = _cache->createVideoMemberStore(std::move(cfg));
    return [[MCVideoMemberStore alloc] initWithStore:std::move(store)];
}

- (NSArray<NSNumber *> *)warmVideoSection:(MCVideoMemberStore *)store
                                      url:(NSString *)url
                                  fromSeconds:(double)fromSeconds
                                    toSeconds:(double)toSeconds
                        variantPreference:(int)variantPreference
                               maxBitrate:(int64_t)maxBitrate {
    if (!store || !store.storePtr || !url) return @[ @0, @0 ];
    mediacache::VideoMemberStore& vms = **(store.storePtr);
    mediacache::MediaCache::VariantSelector sel;
    switch (variantPreference) {
        case 1:
            sel.preference = mediacache::MediaCache::VariantPreference::Lowest;
            break;
        case 2:
            sel.preference =
                mediacache::MediaCache::VariantPreference::BitrateCap;
            sel.maxBitrate = maxBitrate;
            break;
        default:
            sel.preference = mediacache::MediaCache::VariantPreference::Highest;
            break;
    }
    auto r = _cache->warmVideoSection(vms, std::string(url.UTF8String), fromSeconds,
                                      toSeconds, sel);
    return @[ @(r.membersWarmed), @(r.membersFailed) ];
}

@end

// MARK: - Custom eviction policy C API

extern "C" {

void* mc_create_custom_eviction_policy(void* raw_shared_ptr) {
    if (!raw_shared_ptr) return nullptr;
    auto* src = static_cast<std::shared_ptr<mediacache::IEvictionPolicy>*>(raw_shared_ptr);
    return new std::shared_ptr<mediacache::IEvictionPolicy>(*src);
}

void mc_destroy_custom_eviction_policy(void* handle) {
    delete static_cast<std::shared_ptr<mediacache::IEvictionPolicy>*>(handle);
}

void* mc_create_eviction_policy_from_factory(const char* type_name) {
    if (!type_name) return nullptr;
    auto sp = mediacache::createEvictionPolicyFromFactory(type_name);
    if (!sp) return nullptr;
    return new std::shared_ptr<mediacache::IEvictionPolicy>(std::move(sp));
}

int mc_has_eviction_policy_factory(const char* type_name) {
    if (!type_name) return 0;
    return mediacache::hasEvictionPolicyFactory(type_name) ? 1 : 0;
}

void* mc_create_eviction_policy_from_factory_with_dict(
    const char* type_name, const void* _Nullable config_dict) {
    if (!type_name) return nullptr;
    NSDictionary *config = (__bridge NSDictionary *)config_dict;
    mediacache::ScalarConfig cfg;
    if (config) {
        for (NSString *key in config) {
            id val = config[key];
            if ([val isKindOfClass:[NSString class]]) {
                cfg[key.UTF8String] = std::string([(NSString *)val UTF8String]);
            } else if (val == (id)kCFBooleanTrue) {
                cfg[key.UTF8String] = true;
            } else if (val == (id)kCFBooleanFalse) {
                cfg[key.UTF8String] = false;
            } else if ([val isKindOfClass:[NSNumber class]]) {
                NSNumber *num = (NSNumber *)val;
                const char *objcType = num.objCType;
                if (objcType[0] == 'f' || objcType[0] == 'd') {
                    cfg[key.UTF8String] = num.doubleValue;
                } else {
                    cfg[key.UTF8String] = static_cast<int64_t>(num.longLongValue);
                }
            }
        }
    }
    auto sp = mediacache::createEvictionPolicyFromFactory(type_name, cfg);
    if (!sp) return nullptr;
    return new std::shared_ptr<mediacache::IEvictionPolicy>(std::move(sp));
}

// ───────────────────────── Cache Plugin Factory ──────────────────────
//
// Mirrors the eviction-policy factory surface. Hybrid SDKs stay off the
// bridge for every hook call - all transforms happen purely in C++.

void* mc_create_cache_plugin_from_factory(const char* type_name) {
    if (!type_name) return nullptr;
    auto sp = mediacache::createCachePluginFromFactory(type_name, {});
    if (!sp) return nullptr;
    return new std::shared_ptr<mediacache::CachePlugin>(std::move(sp));
}

int mc_has_cache_plugin_factory(const char* type_name) {
    if (!type_name) return 0;
    return mediacache::hasCachePluginFactory(type_name) ? 1 : 0;
}

void mc_destroy_cache_plugin_handle(void* handle) {
    if (!handle) return;
    delete static_cast<std::shared_ptr<mediacache::CachePlugin>*>(handle);
}

void* mc_create_cache_plugin_from_factory_with_dict(
    const char* type_name, const void* _Nullable config_dict) {
    if (!type_name) return nullptr;
    NSDictionary *config = (__bridge NSDictionary *)config_dict;
    mediacache::ScalarConfig cfg;
    if (config) {
        for (NSString *key in config) {
            id val = config[key];
            if ([val isKindOfClass:[NSString class]]) {
                cfg[key.UTF8String] = std::string([(NSString *)val UTF8String]);
            } else if (val == (id)kCFBooleanTrue) {
                cfg[key.UTF8String] = true;
            } else if (val == (id)kCFBooleanFalse) {
                cfg[key.UTF8String] = false;
            } else if ([val isKindOfClass:[NSNumber class]]) {
                NSNumber *num = (NSNumber *)val;
                const char *objcType = num.objCType;
                if (objcType[0] == 'f' || objcType[0] == 'd') {
                    cfg[key.UTF8String] = num.doubleValue;
                } else {
                    cfg[key.UTF8String] = static_cast<int64_t>(num.longLongValue);
                }
            }
        }
    }
    auto sp = mediacache::createCachePluginFromFactory(type_name, cfg);
    if (!sp) return nullptr;
    return new std::shared_ptr<mediacache::CachePlugin>(std::move(sp));
}

} // extern "C"
