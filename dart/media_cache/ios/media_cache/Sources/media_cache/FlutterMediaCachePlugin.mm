#import <Flutter/Flutter.h>
#include <CMediaCache/mediacache/media_cache.h>
#include <CMediaCache/mediacache/eviction_policy.h>
#include <CMediaCache/mediacache/cache_plugin.h>
#include <CMediaCache/mediacache/connectivity_observer.h>
#include <CMediaCache/mediacache/retry_policy_json.h>
#include <CMediaCache/mediacache/negative_cache_json.h>
#include <CMediaCache/mediacache/config_json.h>
#include <CMediaCache/mediacache/scalar_config.h>
#include <CMediaCache/mediacache/handle_registry.h>
#include <CMediaCache/URLSessionPlatformHttp.h>
#import <CMediaCache/MCPaths.h>
#include <string_view>
#include <memory>
#include <string>
#include <mutex>
#include <unordered_map>
#include <functional>
#include <optional>
#include <vector>

static std::mutex g_listenerMutex;
static int g_nextListenerId = 1;
static std::unordered_map<int, std::function<void()>> g_unsubscribers;

// Whether each live cache takes part in the app's cookie store, keyed by the
// pointer Dart holds. Read by the cookie bridge below.
static std::mutex g_cookiePolicyMutex;
static std::unordered_map<long long, bool> g_cookiesEnabled;

#import "./include/media_cache/FlutterMediaCachePlugin.h"

#pragma mark - Log forwarding

// Records from the core ride their own channel rather than the event one: a
// different shape, a different cadence, and a host that wants logs rarely wants
// to pay for cache events too.
@interface MCFlutterLogStream : NSObject <FlutterStreamHandler>
@property (nonatomic, copy) FlutterEventSink sink;
@end

@implementation MCFlutterLogStream
- (FlutterError *)onListenWithArguments:(id)arguments eventSink:(FlutterEventSink)events {
    self.sink = events;
    return nil;
}
- (FlutterError *)onCancelWithArguments:(id)arguments {
    self.sink = nil;
    return nil;
}
@end

static MCFlutterLogStream *g_logStream = nil;

// The core calls this from download workers, the index flusher and eviction
// threads. A FlutterEventSink may only be touched on the platform thread, so the
// record is marshalled here - while its pointers are still valid - and the
// resulting dictionary is what hops. That hop is why `forwardTrace` is off by
// default.
static void flutterLogSink(int level, const char* event,
                           const mc_log_field_t* fields, int fieldCount,
                           void* userData) {
    MCFlutterLogStream *stream = g_logStream;
    if (stream == nil || event == nullptr) return;

    NSMutableDictionary *context =
        [NSMutableDictionary dictionaryWithCapacity:(NSUInteger)MAX(fieldCount, 0)];
    for (int i = 0; i < fieldCount; ++i) {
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
            case MC_FIELD_I64:  context[key] = @(f.i); break;
            case MC_FIELD_F64:  context[key] = @(f.d); break;
            case MC_FIELD_BOOL: context[key] = f.i != 0 ? @YES : @NO; break;
            default: break;
        }
    }

    NSDictionary *payload = @{
        @"logStreamId": @((long long)(intptr_t)userData),
        @"level": @(level),
        @"event": [NSString stringWithUTF8String:event] ?: @"",
        @"context": [context copy],
    };
    dispatch_async(dispatch_get_main_queue(), ^{
        FlutterEventSink sink = stream.sink;
        if (sink) sink(payload);
    });
}

@interface FlutterMediaCachePlugin ()
@property (nonatomic, copy) FlutterEventSink eventSink;
// Background lanes for blocking native calls (see `handleGet:` for why they are
// not on Flutter's platform thread). Concurrent, so K parallel `cache.get(url)`
// calls from Dart actually race inside libmediacache instead of being serialized
// behind each other - but bounded, because a `get()` holds its thread for as long
// as the download it is waiting on, and since refcounted cancellation that wait is
// no longer cut short by the caller giving up. A private
// `DISPATCH_QUEUE_CONCURRENT` queue is private in name only: its threads come out
// of the process-wide libdispatch pool, so an unbounded width lets this plugin park
// an unbounded number of the host app's worker threads.
//
// `NSOperationQueue` rather than a dispatch queue for one reason: operations past
// `maxConcurrentOperationCount` wait in the queue's own list and hold no thread,
// which a semaphore inside a dispatched block could not do.
//
// Two lanes, matching the RN modules: a long `warmVideoSection` must not be able to
// fill the lane `get()` needs, and vice versa.
@property (nonatomic, strong) NSOperationQueue *getLane;
@property (nonatomic, strong) NSOperationQueue *videoLane;
@end

@implementation FlutterMediaCachePlugin

static NSOperationQueue* MCFlutterLane(NSString* name, NSInteger width) {
    NSOperationQueue* lane = [NSOperationQueue new];
    lane.name = [@"dev.mediacache.flutter." stringByAppendingString:name];
    lane.maxConcurrentOperationCount = width;
    lane.qualityOfService = NSQualityOfServiceUserInitiated;
    return lane;
}

- (instancetype)init {
    if ((self = [super init])) {
        // Wide enough that ordinary use never reaches the ceiling, and far enough
        // below the ~64 threads libdispatch will hand out that the app keeps most
        // of them. The video control plane needs far less than one player's worth.
        NSInteger cores = (NSInteger)NSProcessInfo.processInfo.activeProcessorCount;
        _getLane = MCFlutterLane(@"get", MIN(MAX(cores * 4, 8), 32));
        _videoLane = MCFlutterLane(@"video", 8);
    }
    return self;
}

#pragma mark - Helpers

static inline long long llArg(NSDictionary *args, NSString *key) {
    id val = args[key];
    if (!val || val == [NSNull null]) return 0;
    return [val longLongValue];
}

// TTLs cannot use llArg: its absent-key answer is 0, which is the real value
// "expire immediately" rather than "not specified". Read them through this.
static inline long long ttlArg(NSDictionary *args, NSString *key) {
    id val = args[key];
    if (!val || val == [NSNull null]) return mediacache::kTtlUnset;
    long long sec = [val longLongValue];
    return sec >= 0 ? sec : mediacache::kTtlUnset;
}

static inline int intArg(NSDictionary *args, NSString *key, int fallback) {
    id val = args[key];
    if (!val || val == [NSNull null]) return fallback;
    return [val intValue];
}

static inline NSString *strArg(NSDictionary *args, NSString *key) {
    id val = args[key];
    if (!val || val == [NSNull null]) return @"";
    return val;
}

// The `strategy` type and its `strategyConfigJson` options; both absent leaves
// the strategy unset.
static void strategyFromArgs(NSDictionary *args, mediacache::GetOptions& opts) {
    if ([args[@"strategy"] isKindOfClass:NSString.class]) {
        opts.strategy = [args[@"strategy"] UTF8String];
    }
    if ([args[@"strategyConfigJson"] isKindOfClass:NSString.class]) {
        opts.strategyConfig = mediacache::scalarConfigFromJson([args[@"strategyConfigJson"] UTF8String]);
    }
}

static inline BOOL boolArg(NSDictionary *args, NSString *key, BOOL fallback) {
    id val = args[key];
    if (!val || val == [NSNull null]) return fallback;
    return [val boolValue];
}

static inline mediacache::InvalidationMode invalidationModeArg(NSDictionary *args) {
    return boolArg(args, @"soft", NO) ? mediacache::InvalidationMode::Soft
                                      : mediacache::InvalidationMode::Hard;
}

// Dart sends video shapes as their wire strings and omits the key entirely when
// the caller did not choose - which the core must be able to tell apart from an
// explicit "whole", since only that one refuses chunk eviction.
static inline std::optional<mediacache::VideoShape> videoShapeFromWire(id val) {
    if (![val isKindOfClass:[NSString class]]) return std::nullopt;
    if ([val isEqualToString:@"whole"]) return mediacache::VideoShape::Whole;
    if ([val isEqualToString:@"chunk"]) return mediacache::VideoShape::Chunk;
    return std::nullopt;
}

// An absent or non-positive value stays unset, so it inherits the cache-level
// timeout inside the core.
static mediacache::TransportTimeouts timeoutsFromArgs(NSDictionary *args) {
    mediacache::TransportTimeouts t;
    id connect = args[@"connectTimeoutMs"];
    if ([connect isKindOfClass:[NSNumber class]] && [connect longLongValue] > 0)
        t.connectMs = [connect longLongValue];
    id stall = args[@"stallTimeoutMs"];
    if ([stall isKindOfClass:[NSNumber class]] && [stall longLongValue] > 0)
        t.stallMs = [stall longLongValue];
    return t;
}

// Absent or non-positive inherits the cache-level cap.
static int64_t maxInMemoryBodyBytesFromArgs(NSDictionary *args) {
    id cap = args[@"maxInMemoryBodyBytes"];
    return [cap isKindOfClass:[NSNumber class]] ? [cap longLongValue] : 0;
}

static NSString *toJSON(id obj) {
    NSData *d = [NSJSONSerialization dataWithJSONObject:obj options:0 error:nil];
    return [[NSString alloc] initWithData:d encoding:NSUTF8StringEncoding];
}

static inline mediacache::MediaCache* toCache(long long ptr) {
    return reinterpret_cast<mediacache::MediaCache*>(static_cast<intptr_t>(ptr));
}

// VideoMemberStore is handed to Dart as a registry id rather than a pointer:
// Dart may close it on the platform thread while a fetch is running on the
// video lane, and that fetch holds its own reference until it returns. Calls on
// a closed id find nothing. The store borrows cache-owned subsystems, so Dart
// MUST `close()` it before the cache. The registry is never destroyed, so a
// store Dart never closed isn't torn down at exit after its cache.
static mediacache::HandleRegistry<mediacache::VideoMemberStore>& vmsRegistry() {
    static auto* registry = new mediacache::HandleRegistry<mediacache::VideoMemberStore>();
    return *registry;
}

static inline std::shared_ptr<mediacache::VideoMemberStore> toVms(long long id) {
    return vmsRegistry().get(static_cast<int64_t>(id));
}

// (fromBytes < 0) → no range. (toBytes > fromBytes) → closed
// [fromBytes,toBytes); else open-ended.
static inline std::optional<mediacache::MemberByteRange> vmsRange(long long fromBytes,
                                                                  long long toBytes) {
    if (fromBytes < 0) return std::nullopt;
    mediacache::MemberByteRange r;
    r.fromBytes = fromBytes;
    if (toBytes > fromBytes) { r.toBytes = toBytes; r.hasToBytes = true; }
    return r;
}

static inline NSData* nsDataArg(NSDictionary *args, NSString *key) {
    id v = args[key];
    if ([v isKindOfClass:[FlutterStandardTypedData class]]) {
        return ((FlutterStandardTypedData *)v).data;
    }
    return [NSData data];
}

static NSDictionary* entryToDictWithChunks(mediacache::MediaCache* cache, const mediacache::CacheEntry& e) {
    NSMutableDictionary *dict = [NSMutableDictionary dictionaryWithDictionary:@{
        @"cacheKey":       [NSString stringWithUTF8String:e.cacheKey.c_str()],
        @"url":            [NSString stringWithUTF8String:e.url.c_str()],
        @"totalSize":      @(e.totalSize),
        @"cachedBytes":    @(e.cachedBytes),
        @"complete":       @(e.complete),
        @"createdAt":      @(e.createdAt),
        @"lastAccessedAt": @(e.lastAccessedAt),
        @"expiresAt":      @(e.expiresAt),
        @"pinned":         @(e.pinned),
    }];
    dict[@"chunkIndex"] = @(e.chunkIndex);
    if (!e.evictionGranularity.empty()) {
        auto chunks = cache->listChunks(e.cacheKey);
        dict[@"cachedChunkCount"] = @((int)chunks.size());
        if (e.totalSize > 0 && e.chunkType == "progressive" && e.segmentSize > 0) {
            dict[@"chunkCount"] = @((int)((e.totalSize + e.segmentSize - 1) / e.segmentSize));
        } else {
            dict[@"chunkCount"] = @((int)chunks.size());
        }
        dict[@"videoEvictionMode"] = [NSString stringWithUTF8String:e.evictionGranularity.c_str()];
    } else {
        dict[@"chunkCount"] = @(0);
        dict[@"cachedChunkCount"] = @(0);
    }
    if (!e.filename.empty()) dict[@"filename"] = [NSString stringWithUTF8String:e.filename.c_str()];

    // ── Persisted request defaults ─────────────────────────────────
    // Mirrors the wire shape emitted by the Android JNI bridge
    // (`appendRequestDefaultsJson`) and the RN bridge so the Dart-side
    // `RequestDefaults.fromMap` parser sees identical keys regardless
    // of platform. `refetchable` is derived from the entry's stored URL
    // - `false` for entries inserted via key-only `put(null, ...)`.
    NSMutableDictionary *rd = [NSMutableDictionary dictionary];
    auto priorityToString = ^NSString*(int p) {
        switch (p) {
            case 0: return @"high";
            case 1: return @"normal";
            case 2: return @"low";
            case 3: return @"background";
            default: return nil;
        }
    };
    if (!e.strategy.empty()) rd[@"strategy"] = [NSString stringWithUTF8String:e.strategy.c_str()];
    NSString *pStr = priorityToString(e.priority);
    if (pStr) rd[@"priority"] = pStr;
    if (e.ignoreServerHeaders == 0) rd[@"ignoreServerHeaders"] = @NO;
    else if (e.ignoreServerHeaders == 1) rd[@"ignoreServerHeaders"] = @YES;
    if (e.includeQueryString == 0) rd[@"includeQueryString"] = @NO;
    else if (e.includeQueryString == 1) rd[@"includeQueryString"] = @YES;
    if (!e.credentials.empty()) rd[@"credentials"] = [NSString stringWithUTF8String:e.credentials.c_str()];
    if (!e.naming.empty()) rd[@"naming"] = [NSString stringWithUTF8String:e.naming.c_str()];
    if (!e.version.empty()) rd[@"version"] = [NSString stringWithUTF8String:e.version.c_str()];
    if (!e.requestHeaders.empty()) {
        NSMutableDictionary *headers = [NSMutableDictionary dictionary];
        for (const auto& kv : e.requestHeaders) {
            headers[[NSString stringWithUTF8String:kv.first.c_str()]] =
                [NSString stringWithUTF8String:kv.second.c_str()];
        }
        rd[@"headers"] = [headers copy];
    }
    rd[@"refetchable"] = @(!e.url.empty());
    dict[@"requestDefaults"] = [rd copy];
    return [dict copy];
}

#pragma mark - Registration

+ (void)registerWithRegistrar:(NSObject<FlutterPluginRegistrar> *)registrar {
    FlutterMethodChannel *method =
        [FlutterMethodChannel methodChannelWithName:@"media_cache"
                                    binaryMessenger:[registrar messenger]];
    FlutterEventChannel *event =
        [FlutterEventChannel eventChannelWithName:@"media_cache/events"
                                  binaryMessenger:[registrar messenger]];
    FlutterEventChannel *logs =
        [FlutterEventChannel eventChannelWithName:@"media_cache/logs"
                                  binaryMessenger:[registrar messenger]];
    FlutterMediaCachePlugin *instance = [[FlutterMediaCachePlugin alloc] init];
    [registrar addMethodCallDelegate:instance channel:method];
    [event setStreamHandler:instance];
    g_logStream = [[MCFlutterLogStream alloc] init];
    [logs setStreamHandler:g_logStream];
}

#pragma mark - FlutterStreamHandler

- (FlutterError *)onListenWithArguments:(id)arguments eventSink:(FlutterEventSink)events {
    self.eventSink = events;
    return nil;
}

- (FlutterError *)onCancelWithArguments:(id)arguments {
    self.eventSink = nil;
    return nil;
}

#pragma mark - Method dispatch

- (void)handleMethodCall:(FlutterMethodCall *)call result:(FlutterResult)result {
    @try {
        NSDictionary *args = call.arguments;
        NSString *m = call.method;

        if ([m isEqualToString:@"create"])                       { [self handleCreate:args result:result]; }
        else if ([m isEqualToString:@"destroy"])                 { [self handleDestroy:args result:result]; }
        else if ([m isEqualToString:@"cookiesLoad"])             { [self handleCookiesLoad:args result:result]; }
        else if ([m isEqualToString:@"cookiesStore"])            { [self handleCookiesStore:args result:result]; }
        else if ([m isEqualToString:@"createConnectivityObserver"]) {
            auto* obs = new mediacache::ConnectivityObserver();
            result(@((long long)(intptr_t)obs));
        }
        else if ([m isEqualToString:@"destroyConnectivityObserver"]) {
            auto* obs = reinterpret_cast<mediacache::ConnectivityObserver*>(static_cast<intptr_t>(llArg(args, @"ptr")));
            delete obs;
            result(nil);
        }
        else if ([m isEqualToString:@"setOnline"]) {
            auto* obs = reinterpret_cast<mediacache::ConnectivityObserver*>(static_cast<intptr_t>(llArg(args, @"ptr")));
            obs->setOnline(boolArg(args, @"online", YES));
            result(nil);
        }
        else if ([m isEqualToString:@"get"])                     { [self handleGet:args result:result]; }
        else if ([m isEqualToString:@"put"])                     { [self handlePut:args result:result]; }
        else if ([m isEqualToString:@"putFromPath"])             { [self handlePutFromPath:args result:result]; }
        else if ([m isEqualToString:@"has"]) {
            auto* cache = toCache(llArg(args, @"cachePtr"));
            result(@(cache->has(std::string([strArg(args, @"cacheKey") UTF8String]))));
        }
        else if ([m isEqualToString:@"invalidate"]) {
            auto* cache = toCache(llArg(args, @"cachePtr"));
            cache->invalidate(std::string([strArg(args, @"cacheKey") UTF8String]),
                              invalidationModeArg(args));
            result(nil);
        }
        else if ([m isEqualToString:@"revalidate"]) { [self handleRevalidate:args result:result]; }
        else if ([m isEqualToString:@"pin"]) {
            NSString *cacheKey = args[@"cacheKey"];
            if (!cacheKey) {
                result([FlutterError errorWithCode:@"ARG" message:@"cacheKey required" details:nil]);
                return;
            }
            toCache(llArg(args, @"cachePtr"))->pin(std::string(cacheKey.UTF8String));
            result(nil);
        }
        else if ([m isEqualToString:@"unpin"]) {
            NSString *cacheKey = args[@"cacheKey"];
            if (!cacheKey) {
                result([FlutterError errorWithCode:@"ARG" message:@"cacheKey required" details:nil]);
                return;
            }
            toCache(llArg(args, @"cachePtr"))->unpin(std::string(cacheKey.UTF8String));
            result(nil);
        }
        else if ([m isEqualToString:@"setVideoEvictionMode"]) {
            NSString *cacheKey = args[@"cacheKey"];
            auto mode = videoShapeFromWire(args[@"mode"]);
            if (!cacheKey || !mode) {
                result([FlutterError errorWithCode:@"ARG" message:@"cacheKey + mode required" details:nil]);
                return;
            }
            result(@(toCache(llArg(args, @"cachePtr"))->setVideoEvictionMode(
                std::string(cacheKey.UTF8String), *mode)));
        }
        else if ([m isEqualToString:@"markActive"]) {
            toCache(llArg(args, @"cachePtr"))->markActive();
            result(nil);
        }
        else if ([m isEqualToString:@"flushIndex"]) {
            toCache(llArg(args, @"cachePtr"))->flushIndex();
            result(nil);
        }
        else if ([m isEqualToString:@"checkStoragePressure"]) {
            // deviceFreeBytes < 0 delegates the probe to the installed
            // provider (volumeAvailableCapacityForImportantUsage).
            int64_t freeBytes = llArg(args, @"deviceFreeBytes");
            BOOL signalled = boolArg(args, @"signalled", NO);
            result(@((long long)toCache(llArg(args, @"cachePtr"))
                        ->checkStoragePressure(freeBytes, signalled == YES)));
        }
        else if ([m isEqualToString:@"cancelAllDownloads"]) {
            toCache(llArg(args, @"cachePtr"))->cancelAllDownloads();
            result(nil);
        }
        else if ([m isEqualToString:@"runProactiveSweep"]) {
            result(@(toCache(llArg(args, @"cachePtr"))->runProactiveSweep()));
        }
        else if ([m isEqualToString:@"runIdleSweep"]) {
            result(@(toCache(llArg(args, @"cachePtr"))->runIdleSweep()));
        }
        else if ([m isEqualToString:@"runBackgroundSweep"]) {
            result(@(toCache(llArg(args, @"cachePtr"))->runBackgroundSweep()));
        }
        else if ([m isEqualToString:@"listChunks"]) {
            NSString *cacheKey = args[@"cacheKey"];
            auto* cache = toCache(llArg(args, @"cachePtr"));
            auto chunks = cache->listChunks(std::string(cacheKey.UTF8String));
            NSMutableArray *arr = [NSMutableArray arrayWithCapacity:chunks.size()];
            for (const auto& e : chunks) {
                NSMutableDictionary *dict = [NSMutableDictionary dictionary];
                dict[@"cacheKey"] = [NSString stringWithUTF8String:e.cacheKey.c_str()];
                dict[@"url"] = [NSString stringWithUTF8String:e.url.c_str()];
                dict[@"totalSize"] = @(e.totalSize);
                dict[@"cachedBytes"] = @(e.cachedBytes);
                dict[@"complete"] = @(e.complete);
                dict[@"createdAt"] = @(e.createdAt);
                dict[@"lastAccessedAt"] = @(e.lastAccessedAt);
                dict[@"expiresAt"] = @(e.expiresAt);
                dict[@"pinned"] = @(e.pinned);
                dict[@"chunkIndex"] = @(e.chunkIndex);
                if (!e.filename.empty()) dict[@"filename"] = [NSString stringWithUTF8String:e.filename.c_str()];
                [arr addObject:dict];
            }
            result(toJSON(arr));
        }
        else if ([m isEqualToString:@"invalidateMany"]) {
            auto* cache = toCache(llArg(args, @"cachePtr"));
            std::vector<std::string> cacheKeys;
            id raw = args[@"cacheKeys"];
            if ([raw isKindOfClass:[NSArray class]]) {
                for (NSString *cacheKey in (NSArray *)raw) {
                    if ([cacheKey isKindOfClass:[NSString class]]) cacheKeys.emplace_back(cacheKey.UTF8String);
                }
            }
            result(@(cache->invalidateMany(cacheKeys, invalidationModeArg(args))));
        }
        else if ([m isEqualToString:@"invalidateByTag"]) {
            auto* cache = toCache(llArg(args, @"cachePtr"));
            result(@(cache->invalidateByTag(std::string([strArg(args, @"tag") UTF8String]),
                                            invalidationModeArg(args))));
        }
        else if ([m isEqualToString:@"clear"]) {
            toCache(llArg(args, @"cachePtr"))->clear();
            result(nil);
        }
        else if ([m isEqualToString:@"getStats"])                { [self handleGetStats:args result:result]; }
        else if ([m isEqualToString:@"getMetrics"])              { [self handleGetMetrics:args result:result]; }
        else if ([m isEqualToString:@"resetMetrics"]) {
            toCache(llArg(args, @"cachePtr"))->resetMetrics();
            result(nil);
        }
        else if ([m isEqualToString:@"entryCount"]) {
            result(@((int)toCache(llArg(args, @"cachePtr"))->listAll().size()));
        }
        // Negative cache. `urlOrCacheKey` takes
        // either form - the core normalises before lookup.
        else if ([m isEqualToString:@"getFailure"])              { [self handleGetFailure:args result:result]; }
        else if ([m isEqualToString:@"clearFailure"]) {
            NSString *urlOrCacheKey = args[@"urlOrCacheKey"];
            if (!urlOrCacheKey) { result([FlutterError errorWithCode:@"ARG" message:@"urlOrCacheKey required" details:nil]); return; }
            result(@(toCache(llArg(args, @"cachePtr"))->clearFailure(std::string(urlOrCacheKey.UTF8String))));
        }
        else if ([m isEqualToString:@"clearFailures"]) {
            result(@(toCache(llArg(args, @"cachePtr"))->clearFailures()));
        }
        else if ([m isEqualToString:@"listAll"])                 { [self handleListAll:args result:result]; }
        else if ([m isEqualToString:@"getEntry"]) {
            auto* cache = toCache(llArg(args, @"cachePtr"));
            NSString *cacheKey = args[@"cacheKey"];
            if (!cacheKey) { result([FlutterError errorWithCode:@"ARG" message:@"cacheKey required" details:nil]); return; }
            auto opt = cache->getMetadata(std::string(cacheKey.UTF8String));
            if (!opt.has_value()) { result(nil); return; }
            result(toJSON(entryToDictWithChunks(cache, *opt)));
        }
        else if ([m isEqualToString:@"sync"])                    { [self handleSync:args result:result]; }
        else if ([m isEqualToString:@"enqueueDownload"]) {
            auto* cache = toCache(llArg(args, @"cachePtr"));
            mediacache::DownloadRequest req;
            req.cacheKey = [strArg(args, @"cacheKey") UTF8String];
            req.url = [strArg(args, @"url") UTF8String];
            req.fromBytes = llArg(args, @"fromBytes");
            req.toBytes = llArg(args, @"toBytes");
            req.priority = static_cast<mediacache::DownloadPriority>(intArg(args, @"priority", 1));
            cache->downloadManager().enqueue(req);
            result(nil);
        }
        // `requestId` present ⇒ one caller withdrawing (a handle's `cancel()`),
        // which stops the download only if nobody else is waiting on it. Absent
        // or 0 ⇒ the unconditional `cancelDownload(cacheKey)`.
        else if ([m isEqualToString:@"cancelDownload"]) {
            auto *cache = toCache(llArg(args, @"cachePtr"));
            std::string cacheKey = std::string([strArg(args, @"cacheKey") UTF8String]);
            id ridVal = args[@"requestId"];
            uint64_t requestId = (ridVal && ridVal != [NSNull null])
                ? static_cast<uint64_t>([ridVal unsignedLongLongValue]) : 0;
            if (requestId != 0) {
                cache->cancelDownload(cacheKey, requestId);
            } else {
                cache->cancelDownload(cacheKey);
            }
            result(nil);
        }
        else if ([m isEqualToString:@"setPriority"]) {
            // Reprioritise an in-flight download. Args:
            //   cachePtr - Long
            //   cacheKey - String
            //   priority - Int (high=0, normal=1, low=2, background=3)
            // No-op when the key has no in-flight download (engine-side guard).
            toCache(llArg(args, @"cachePtr"))->setPriority(
                std::string([strArg(args, @"cacheKey") UTF8String]),
                static_cast<mediacache::DownloadPriority>(intArg(args, @"priority", 1)));
            result(nil);
        }
        else if ([m isEqualToString:@"setProgressCadence"]) {
            // Subscription-driven producer cadence (design §10). The Dart
            // aggregator computed the finest everyMs across live subscribers
            // of (kind, cacheKey); forward the resolved value to the C++ coalescer.
            // kind: 0=downloadProgress, 1=cacheProgress; cacheKey = cache key or
            // "*"; a negative interval/minBytes inherits the configured default.
            auto kind = (intArg(args, @"kind", 0) == 1)
                            ? mediacache::MediaCache::ProgressKind::Cache
                            : mediacache::MediaCache::ProgressKind::Download;
            toCache(llArg(args, @"cachePtr"))->setProgressCadence(
                kind,
                std::string([strArg(args, @"cacheKey") UTF8String]),
                intArg(args, @"intervalMs", -1),
                (int64_t)llArg(args, @"minBytes"));
            result(nil);
        }
        else if ([m isEqualToString:@"clearProgressCadence"]) {
            auto kind = (intArg(args, @"kind", 0) == 1)
                            ? mediacache::MediaCache::ProgressKind::Cache
                            : mediacache::MediaCache::ProgressKind::Download;
            toCache(llArg(args, @"cachePtr"))->clearProgressCadence(
                kind, std::string([strArg(args, @"cacheKey") UTF8String]));
            result(nil);
        }
        else if ([m isEqualToString:@"resolveCacheKey"]) {
            // Resolve the cache key for `(url, options)` *without* dispatching
            // a fetch. Lets `Handle` install per-key listeners *before*
            // calling `get()` so a fast cache-hit can't fire events between
            // the two calls. Honours the explicit-cacheKey precedence and
            // the `includeQueryString` cache-default fallback exactly as
            // `cache->get(...)` does.
            mediacache::GetOptions opts;
            NSString *explicitKey = strArg(args, @"cacheKey");
            if (explicitKey != nil && explicitKey.length > 0) {
                opts.cacheKey = std::string([explicitKey UTF8String]);
            }
            // includeQueryString tri-state on the C++ side: -1 = inherit
            // cache default, 0 = false, 1 = true. Dart sends the same
            // values directly so we can forward without remapping.
            opts.includeQueryString = intArg(args, @"includeQueryString", -1);
            std::string resolved = toCache(llArg(args, @"cachePtr"))->resolveCacheKey(
                std::string([strArg(args, @"url") UTF8String]), opts);
            result([NSString stringWithUTF8String:resolved.c_str()]);
        }
        else if ([m isEqualToString:@"createSession"]) {
            auto* cache = toCache(llArg(args, @"cachePtr"));
            mediacache::StreamingConfig sc;
            sc.downloadMode = static_cast<mediacache::DownloadMode>(intArg(args, @"downloadMode", 0));
            sc.cacheStrategy = [strArg(args, @"cacheStrategy") UTF8String];
            auto session = cache->createStreamingSession(
                std::string([strArg(args, @"cacheKey") UTF8String]),
                std::string([strArg(args, @"url") UTF8String]), sc);
            auto* ptr = new std::shared_ptr<mediacache::StreamingSession>(session);
            result(@((long long)(intptr_t)ptr));
        }
        else if ([m isEqualToString:@"createSessionWithOptions"]) {
            // Full per-request option bundle, serialized like get() - makes the
            // streamed video a first-class cache entry. Signed-URL resolution
            // ran in Dart; the resolved url is passed here. The wire `strategy`
            // is always explicit.
            auto* cache = toCache(llArg(args, @"cachePtr"));
            mediacache::StreamingConfig sc;
            sc.downloadMode = static_cast<mediacache::DownloadMode>(intArg(args, @"downloadMode", 0));

            mediacache::GetOptions opts;
            strategyFromArgs(args, opts);
            {
                id ttlVal = args[@"ttl"];
                opts.ttl = (ttlVal && ttlVal != [NSNull null]) ? [ttlVal longLongValue] : -1;
            }
            opts.ignoreServerHeaders = intArg(args, @"ignoreServerHeaders", 0) != 0;
            id ckVal = args[@"optionsCacheKey"];
            if (ckVal && ckVal != [NSNull null]) opts.cacheKey = [ckVal UTF8String];
            NSArray *tags = args[@"tags"];
            if ([tags isKindOfClass:[NSArray class]]) {
                for (NSString *tag in tags) opts.tags.push_back(tag.UTF8String);
            }
            NSArray *hk = args[@"headerKeys"];
            NSArray *hv = args[@"headerValues"];
            if ([hk isKindOfClass:[NSArray class]] && hk.count > 0) {
                for (NSUInteger i = 0; i < hk.count; i++) {
                    opts.headers[std::string([hk[i] UTF8String])] = std::string([hv[i] UTF8String]);
                }
            }
            id pinnedVal = args[@"pinned"];
            if (pinnedVal && pinnedVal != [NSNull null]) opts.pinned = [pinnedVal boolValue];
            id priorityVal = args[@"priority"];
            if (priorityVal && priorityVal != [NSNull null]) {
                int p = [priorityVal intValue];
                if (p >= 0 && p <= 3) opts.priority = static_cast<mediacache::DownloadPriority>(p);
            }
            id iqsVal = args[@"includeQueryString"];
            if (iqsVal && iqsVal != [NSNull null]) opts.includeQueryString = [iqsVal boolValue] ? 1 : 0;
            {
                NSString *retryJson = args[@"retryConfigJson"];
                if ([retryJson isKindOfClass:[NSString class]] && retryJson.length > 0) {
                    mediacache::RetryPolicy merged = cache->retryPolicy();
                    if (mediacache::parseRetryPolicyJson(
                            std::string_view([retryJson UTF8String], retryJson.length), merged)) {
                        opts.retry = merged;
                    }
                }
            }
            opts.timeouts = timeoutsFromArgs(args);
            opts.maxInMemoryBodyBytes = maxInMemoryBodyBytesFromArgs(args);
            sc.requestOptions = opts;
            sc.cacheStrategy = opts.strategy;
            sc.videoStorageMode = videoShapeFromWire(args[@"videoStorageMode"]);
            sc.videoEvictionMode = videoShapeFromWire(args[@"videoEvictionMode"]);
            id csVal = args[@"chunkSizeBytes"];
            if ([csVal isKindOfClass:[NSNumber class]]) sc.chunkSizeBytes = [csVal longLongValue];
            id pbVal = args[@"prefetchBytes"];
            if ([pbVal isKindOfClass:[NSNumber class]]) sc.prefetchBytes = [pbVal longLongValue];
            id psVal = args[@"prefetchSeconds"];
            if ([psVal isKindOfClass:[NSNumber class]]) sc.prefetchSeconds = [psVal longLongValue];
            // `fetchAheadSeconds` arrives in SECONDS over the wire. This plugin
            // builds a C++ StreamingConfig directly (ms-native) instead of going
            // through the C-API, so we replicate the C-API's seconds→ms
            // conversion (mediacache_capi.cpp) onto prefetchWindowMs. 0 = unset →
            // leave the StreamingConfig default (10s).
            id faVal = args[@"fetchAheadSeconds"];
            if ([faVal isKindOfClass:[NSNumber class]] && [faVal longLongValue] > 0) {
                sc.prefetchWindowMs = [faVal longLongValue] * 1000;
            }

            auto session = cache->createStreamingSession(
                std::string([strArg(args, @"cacheKey") UTF8String]),
                std::string([strArg(args, @"url") UTF8String]), sc);
            auto* ptr = new std::shared_ptr<mediacache::StreamingSession>(session);
            result(@((long long)(intptr_t)ptr));
        }
        else if ([m isEqualToString:@"prefetchStream"]) {
            // Detached feed-warm: registers the entry + warms the head, no
            // handle. Same option marshalling as createSessionWithOptions.
            auto* cache = toCache(llArg(args, @"cachePtr"));
            mediacache::StreamingConfig sc;
            sc.downloadMode = mediacache::DownloadMode::Progressive;  // feed warm

            mediacache::GetOptions opts;
            strategyFromArgs(args, opts);
            {
                id ttlVal = args[@"ttl"];
                opts.ttl = (ttlVal && ttlVal != [NSNull null]) ? [ttlVal longLongValue] : -1;
            }
            opts.ignoreServerHeaders = intArg(args, @"ignoreServerHeaders", 0) != 0;
            id ckVal = args[@"optionsCacheKey"];
            if (ckVal && ckVal != [NSNull null]) opts.cacheKey = [ckVal UTF8String];
            NSArray *tags = args[@"tags"];
            if ([tags isKindOfClass:[NSArray class]]) {
                for (NSString *tag in tags) opts.tags.push_back(tag.UTF8String);
            }
            NSArray *hk = args[@"headerKeys"];
            NSArray *hv = args[@"headerValues"];
            if ([hk isKindOfClass:[NSArray class]] && hk.count > 0) {
                for (NSUInteger i = 0; i < hk.count; i++) {
                    opts.headers[std::string([hk[i] UTF8String])] = std::string([hv[i] UTF8String]);
                }
            }
            id pinnedVal = args[@"pinned"];
            if (pinnedVal && pinnedVal != [NSNull null]) opts.pinned = [pinnedVal boolValue];
            id priorityVal = args[@"priority"];
            if (priorityVal && priorityVal != [NSNull null]) {
                int p = [priorityVal intValue];
                if (p >= 0 && p <= 3) opts.priority = static_cast<mediacache::DownloadPriority>(p);
            }
            id iqsVal = args[@"includeQueryString"];
            if (iqsVal && iqsVal != [NSNull null]) opts.includeQueryString = [iqsVal boolValue] ? 1 : 0;
            {
                NSString *retryJson = args[@"retryConfigJson"];
                if ([retryJson isKindOfClass:[NSString class]] && retryJson.length > 0) {
                    mediacache::RetryPolicy merged = cache->retryPolicy();
                    if (mediacache::parseRetryPolicyJson(
                            std::string_view([retryJson UTF8String], retryJson.length), merged)) {
                        opts.retry = merged;
                    }
                }
            }
            opts.timeouts = timeoutsFromArgs(args);
            opts.maxInMemoryBodyBytes = maxInMemoryBodyBytesFromArgs(args);
            sc.requestOptions = opts;
            sc.cacheStrategy = opts.strategy;
            sc.videoStorageMode = videoShapeFromWire(args[@"videoStorageMode"]);
            sc.videoEvictionMode = videoShapeFromWire(args[@"videoEvictionMode"]);
            id csVal = args[@"chunkSizeBytes"];
            if ([csVal isKindOfClass:[NSNumber class]]) sc.chunkSizeBytes = [csVal longLongValue];
            id pbVal = args[@"prefetchBytes"];
            if ([pbVal isKindOfClass:[NSNumber class]]) sc.prefetchBytes = [pbVal longLongValue];
            id psVal = args[@"prefetchSeconds"];
            if ([psVal isKindOfClass:[NSNumber class]]) sc.prefetchSeconds = [psVal longLongValue];
            // `fetchAheadSeconds` arrives in SECONDS over the wire. This plugin
            // builds a C++ StreamingConfig directly (ms-native) instead of going
            // through the C-API, so we replicate the C-API's seconds→ms
            // conversion (mediacache_capi.cpp) onto prefetchWindowMs. 0 = unset →
            // leave the StreamingConfig default (10s).
            id faVal = args[@"fetchAheadSeconds"];
            if ([faVal isKindOfClass:[NSNumber class]] && [faVal longLongValue] > 0) {
                sc.prefetchWindowMs = [faVal longLongValue] * 1000;
            }

            int64_t bytes = 0, seconds = 0;
            id bVal = args[@"bytes"];
            if ([bVal isKindOfClass:[NSNumber class]]) bytes = [bVal longLongValue];
            id sVal = args[@"seconds"];
            if ([sVal isKindOfClass:[NSNumber class]]) seconds = [sVal longLongValue];

            // Adaptive (HLS/DASH) URLs warm the rendition the player's ABR cap
            // selects - parse `bitrate` to the native (preference, maxBitrate)
            // wire pair. No-op for progressive URLs (the core ignores it).
            int variantPreference = 0;
            int64_t maxBitrate = -1;
            id brVal = args[@"bitrate"];
            if ([brVal isKindOfClass:[NSString class]] && [brVal length] > 0) {
                NSString *s = [[(NSString *)brVal stringByTrimmingCharactersInSet:
                    [NSCharacterSet whitespaceCharacterSet]] lowercaseString];
                if ([s isEqualToString:@"lowest"]) {
                    variantPreference = 1;
                } else if (![s isEqualToString:@"highest"] &&
                           ![s isEqualToString:@"auto"] && s.length > 0) {
                    double mult = 1.0;
                    unichar last = [s characterAtIndex:s.length - 1];
                    if (last == 'k') { mult = 1e3; s = [s substringToIndex:s.length - 1]; }
                    else if (last == 'm') { mult = 1e6; s = [s substringToIndex:s.length - 1]; }
                    else if (last == 'g') { mult = 1e9; s = [s substringToIndex:s.length - 1]; }
                    double n = [s doubleValue];
                    if (n > 0) { variantPreference = 2; maxBitrate = (int64_t)(n * mult); }
                }
            }

            cache->prefetchStream(
                std::string([strArg(args, @"cacheKey") UTF8String]),
                std::string([strArg(args, @"url") UTF8String]),
                bytes, seconds, sc, variantPreference, maxBitrate);
            result(nil);
        }
        else if ([m isEqualToString:@"destroySession"]) {
            auto* ptr = reinterpret_cast<std::shared_ptr<mediacache::StreamingSession>*>(
                static_cast<intptr_t>(llArg(args, @"sessionPtr")));
            delete ptr;
            result(nil);
        }
        else if ([m isEqualToString:@"readBlocking"])            { [self handleReadBlocking:args result:result]; }
        else if ([m isEqualToString:@"sessionReadBlocking"])     { [self handleSessionReadBlocking:args result:result]; }
        else if ([m isEqualToString:@"sessionTotalSize"]) {
            auto* ptr = reinterpret_cast<std::shared_ptr<mediacache::StreamingSession>*>(
                static_cast<intptr_t>(llArg(args, @"sessionPtr")));
            result(@((*ptr)->totalSize()));
        }
        else if ([m isEqualToString:@"requestRange"]) {
            auto* ptr = reinterpret_cast<std::shared_ptr<mediacache::StreamingSession>*>(
                static_cast<intptr_t>(llArg(args, @"sessionPtr")));
            (*ptr)->requestRange(llArg(args, @"fromBytes"), llArg(args, @"toBytes"));
            result(nil);
        }
        else if ([m isEqualToString:@"sessionPlayerIdle"]) {
            auto* ptr = reinterpret_cast<std::shared_ptr<mediacache::StreamingSession>*>(
                static_cast<intptr_t>(llArg(args, @"sessionPtr")));
            (*ptr)->playerIdle();
            result(nil);
        }
        else if ([m isEqualToString:@"getTotalSize"]) {
            auto* cache = toCache(llArg(args, @"cachePtr"));
            result(@(cache->getTotalSize(std::string([strArg(args, @"cacheKey") UTF8String]))));
        }
        else if ([m isEqualToString:@"getBufferedRanges"])       { [self handleGetBufferedRanges:args result:result]; }
        else if ([m isEqualToString:@"onEvent"])                 { [self handleOnEvent:args result:result]; }
        else if ([m isEqualToString:@"removeEvent"]) {
            int lid = intArg(args, @"listenerId", 0);
            {
                std::lock_guard<std::mutex> lock(g_listenerMutex);
                auto it = g_unsubscribers.find(lid);
                if (it != g_unsubscribers.end()) {
                    it->second();
                    g_unsubscribers.erase(it);
                }
            }
            result(nil);
        }

        // ── Composite Layer-2 members (control-plane + opt-in bytes) ──────
        else if ([m isEqualToString:@"compositeWriteMember"]) {
            auto* cache = toCache(llArg(args, @"cachePtr"));
            NSData *bytes = nsDataArg(args, @"data");
            cache->compositeStore().writeMember(
                std::string(strArg(args, @"parentCacheKey").UTF8String),
                std::string(strArg(args, @"memberId").UTF8String),
                static_cast<const uint8_t*>(bytes.bytes),
                static_cast<size_t>(bytes.length),
                llArg(args, @"ttlSec"));
            result(nil);
        }
        else if ([m isEqualToString:@"compositeReadMember"]) {
            auto* cache = toCache(llArg(args, @"cachePtr"));
            auto b = cache->compositeStore().readMember(
                std::string(strArg(args, @"parentCacheKey").UTF8String),
                std::string(strArg(args, @"memberId").UTF8String));
            if (!b) { result(nil); }
            else {
                result([FlutterStandardTypedData typedDataWithBytes:
                    [NSData dataWithBytes:b->data() length:b->size()]]);
            }
        }
        else if ([m isEqualToString:@"compositeHasMember"]) {
            auto* cache = toCache(llArg(args, @"cachePtr"));
            result(@(cache->compositeStore().hasMember(
                std::string(strArg(args, @"parentCacheKey").UTF8String),
                std::string(strArg(args, @"memberId").UTF8String))));
        }
        else if ([m isEqualToString:@"compositeListMembers"]) {
            auto* cache = toCache(llArg(args, @"cachePtr"));
            auto members = cache->compositeStore().listMembers(
                std::string(strArg(args, @"parentCacheKey").UTF8String));
            NSMutableArray *arr = [NSMutableArray arrayWithCapacity:members.size()];
            for (const auto& mem : members) {
                [arr addObject:@{
                    @"id":      [NSString stringWithUTF8String:mem.id.c_str()],
                    @"offset":  @(mem.offset),
                    @"len":     @(mem.len),
                    @"present": @(mem.present),
                }];
            }
            result(toJSON(arr));
        }
        else if ([m isEqualToString:@"compositeEvictMember"]) {
            auto* cache = toCache(llArg(args, @"cachePtr"));
            cache->compositeStore().evictMember(
                std::string(strArg(args, @"parentCacheKey").UTF8String),
                std::string(strArg(args, @"memberId").UTF8String));
            result(nil);
        }

        // ── Composite Layer-1 offset chunks (opt-in bytes) ────────────────
        else if ([m isEqualToString:@"compositeWriteChunk"]) {
            auto* cache = toCache(llArg(args, @"cachePtr"));
            NSData *bytes = nsDataArg(args, @"data");
            int64_t offset = llArg(args, @"offset");
            if (bytes.length > 0 && offset >= 0) {
                std::string k = strArg(args, @"cacheKey").UTF8String;
                cache->rangeStore().writeRange(k, offset,
                    static_cast<const uint8_t*>(bytes.bytes),
                    static_cast<size_t>(bytes.length));
                cache->rangeStore().persistIndex(k);
            }
            result(nil);
        }
        else if ([m isEqualToString:@"compositeReadChunk"]) {
            auto* cache = toCache(llArg(args, @"cachePtr"));
            int64_t offset = llArg(args, @"offset");
            int64_t length = llArg(args, @"length");
            if (offset < 0 || length <= 0) { result(nil); }
            else {
                auto b = cache->rangeStore().readRange(
                    std::string(strArg(args, @"cacheKey").UTF8String), offset, offset + length);
                if (!b) { result(nil); }
                else {
                    result([FlutterStandardTypedData typedDataWithBytes:
                        [NSData dataWithBytes:b->data() length:b->size()]]);
                }
            }
        }
        else if ([m isEqualToString:@"compositeGetRanges"]) {
            auto* cache = toCache(llArg(args, @"cachePtr"));
            auto ranges = cache->getBufferedRanges(
                std::string(strArg(args, @"cacheKey").UTF8String));
            NSMutableArray *arr = [NSMutableArray arrayWithCapacity:ranges.size() * 2];
            for (const auto& r : ranges) { [arr addObject:@(r.fromBytes)]; [arr addObject:@(r.toBytes)]; }
            result(arr);
        }
        else if ([m isEqualToString:@"compositeEvictChunk"]) {
            auto* cache = toCache(llArg(args, @"cachePtr"));
            int64_t offset = llArg(args, @"offset");
            int64_t length = llArg(args, @"length");
            if (offset >= 0 && length > 0) {
                std::string k = strArg(args, @"cacheKey").UTF8String;
                cache->rangeStore().deleteRange(k, offset, offset + length);
                cache->rangeStore().persistIndex(k);
            }
            result(nil);
        }

        // ── VideoMemberStore (per-video control-plane) ────────────────────
        // Resolver inherits the cache-level signed-URL resolver (no per-store
        // resolver on the channel path - that's an FFI/JSI-only follow-up).
        else if ([m isEqualToString:@"createVideoMemberStore"]) {
            auto* cache = toCache(llArg(args, @"cachePtr"));
            mediacache::VideoMemberStoreConfig cfg;
            cfg.strategy = [strArg(args, @"strategy") UTF8String];
            cfg.manifestTtl = ttlArg(args, @"manifestTtl");
            cfg.segmentTtl  = ttlArg(args, @"segmentTtl");
            cfg.keyTtl      = ttlArg(args, @"keyTtl");
            {
                NSArray *hk = [args[@"headerKeys"] isKindOfClass:[NSArray class]] ? args[@"headerKeys"] : @[];
                NSArray *hv = [args[@"headerValues"] isKindOfClass:[NSArray class]] ? args[@"headerValues"] : @[];
                NSUInteger n = MIN(hk.count, hv.count);
                for (NSUInteger i = 0; i < n; i++) {
                    cfg.headers[std::string([hk[i] UTF8String])] = std::string([hv[i] UTF8String]);
                }
            }
            cfg.includeQueryString = intArg(args, @"includeQueryString", 0) != 0;
            {
                NSString *ck = args[@"cacheKey"];
                if ([ck isKindOfClass:[NSString class]] && ck.length > 0)
                    cfg.cacheKey = std::string(ck.UTF8String);
            }
            // Adaptive members are already separate objects at manifest sizes,
            // so an adaptive parent is always chunk-stored; only the eviction
            // unit and the chunk size are a caller choice here.
            cfg.storageMode = mediacache::VideoStorageMode::Segmented;
            cfg.videoEvictionMode = videoShapeFromWire(args[@"videoEvictionMode"]);
            cfg.segmentSize = llArg(args, @"chunkSizeBytes");
            {
                NSString *fmt = args[@"format"];
                if ([fmt isKindOfClass:[NSString class]] && fmt.length > 0)
                    cfg.format = std::string(fmt.UTF8String);
            }
            // Parent-entry request defaults. 0 stays 0 ("expire immediately"),
            // as it does on get(); only absent means inherit.
            cfg.ttl = ttlArg(args, @"ttl");
            {
                NSArray *tags = [args[@"tags"] isKindOfClass:[NSArray class]] ? args[@"tags"] : @[];
                for (id tag in tags) {
                    if ([tag isKindOfClass:[NSString class]])
                        cfg.tags.emplace_back([tag UTF8String]);
                }
            }
            cfg.pinned = intArg(args, @"pinned", 0) != 0;
            {
                int p = intArg(args, @"priority", -1);
                if (p >= 0 && p <= 3) {
                    cfg.priority = static_cast<mediacache::DownloadPriority>(p);
                    cfg.prioritySet = true;
                }
            }
            {
                NSString *cred = args[@"credentials"];
                if ([cred isKindOfClass:[NSString class]] && cred.length > 0)
                    cfg.credentials = std::string(cred.UTF8String);
            }
            {
                NSString *ver = args[@"version"];
                if ([ver isKindOfClass:[NSString class]] && ver.length > 0)
                    cfg.version = std::string(ver.UTF8String);
            }
            cfg.ignoreServerHeadersTri = (intArg(args, @"ignoreServerHeaders", -1) > 0) ? 1 : -1;
            {
                NSString *retryJson = args[@"retryConfigJson"];
                if ([retryJson isKindOfClass:[NSString class]] && retryJson.length > 0) {
                    mediacache::RetryPolicy merged = cache->retryPolicy();
                    if (mediacache::parseRetryPolicyJson(
                            std::string_view([retryJson UTF8String], retryJson.length),
                            merged)) {
                        cfg.retry = merged;
                    }
                }
            }
            cfg.timeouts = timeoutsFromArgs(args);
            const int64_t storeId = vmsRegistry().add(
                std::shared_ptr<mediacache::VideoMemberStore>(
                    cache->createVideoMemberStore(std::move(cfg))));
            result(@(storeId));
        }
        else if ([m isEqualToString:@"destroyVideoMemberStore"]) {
            vmsRegistry().release(llArg(args, @"storePtr"));
            result(nil);
        }
        else if ([m isEqualToString:@"videoMemberNote"]) {
            if (auto vms = toVms(llArg(args, @"storePtr"))) {
                vms->note(std::string(strArg(args, @"url").UTF8String),
                          boolArg(args, @"isManifest", NO));
            }
            result(nil);
        }
        else if ([m isEqualToString:@"videoMemberParentCacheKey"]) {
            auto vms = toVms(llArg(args, @"storePtr"));
            result(vms ? [NSString stringWithUTF8String:vms->parentCacheKey().c_str()] : @"");
        }
        else if ([m isEqualToString:@"videoMemberId"]) {
            auto vms = toVms(llArg(args, @"storePtr"));
            if (!vms) { result(@""); return; }
            auto id = vms->memberId(
                std::string(strArg(args, @"url").UTF8String),
                vmsRange(llArg(args, @"fromBytes"), llArg(args, @"toBytes")));
            result([NSString stringWithUTF8String:id.c_str()]);
        }
        else if ([m isEqualToString:@"videoMemberRead"]) {
            auto vms = toVms(llArg(args, @"storePtr"));
            if (!vms) { result(nil); return; }
            auto b = vms->read(
                std::string(strArg(args, @"url").UTF8String),
                vmsRange(llArg(args, @"fromBytes"), llArg(args, @"toBytes")));
            if (!b) { result(nil); }
            else {
                result([FlutterStandardTypedData typedDataWithBytes:
                    [NSData dataWithBytes:b->data() length:b->size()]]);
            }
        }
        else if ([m isEqualToString:@"videoMemberWrite"]) {
            auto vms = toVms(llArg(args, @"storePtr"));
            if (!vms) { result(nil); return; }
            NSData *bytes = nsDataArg(args, @"data");
            vms->write(
                std::string(strArg(args, @"url").UTF8String),
                static_cast<const uint8_t*>(bytes.bytes),
                static_cast<size_t>(bytes.length),
                static_cast<mediacache::MemberKind>(intArg(args, @"kind", 1)),
                vmsRange(llArg(args, @"fromBytes"), llArg(args, @"toBytes")));
            result(nil);
        }
        else if ([m isEqualToString:@"videoMemberFetchThrough"]) {
            // Network op → run off the platform thread (mirrors handleGet).
            auto vms = toVms(llArg(args, @"storePtr"));
            if (!vms) { result(nil); return; }
            std::string url = strArg(args, @"url").UTF8String;
            auto kind = static_cast<mediacache::MemberKind>(intArg(args, @"kind", 1));
            mediacache::MemberFetchOptions opts;
            opts.range = vmsRange(llArg(args, @"fromBytes"), llArg(args, @"toBytes"));
            [self.videoLane addOperationWithBlock:^{
                // Objective-C++ forbids mixing an ObjC @catch and a C++ catch on
                // the same @try, so nest them: the outer C++ try/catch(...) swallows
                // the VideoMemberException fetchThrough throws on a soft-miss; the
                // inner @catch stays as defensive cover for any ObjC exception.
                try {
                    @try {
                        auto bytes = vms->fetchThrough(url, kind, opts);
                        NSData *d = [NSData dataWithBytes:bytes.data() length:bytes.size()];
                        dispatch_async(dispatch_get_main_queue(), ^{
                            result([FlutterStandardTypedData typedDataWithBytes:d]);
                        });
                    } @catch (NSException *ex) {
                        dispatch_async(dispatch_get_main_queue(), ^{ result(nil); });
                    }
                } catch (...) {
                    dispatch_async(dispatch_get_main_queue(), ^{ result(nil); });
                }
            }];
        }
        else if ([m isEqualToString:@"videoMemberSignUrl"]) {
            auto vms = toVms(llArg(args, @"storePtr"));
            if (!vms) { result(strArg(args, @"url")); return; }
            auto s = vms->signUrl(
                std::string(strArg(args, @"url").UTF8String),
                boolArg(args, @"forceRefresh", NO));
            result([NSString stringWithUTF8String:s.c_str()]);
        }
        else if ([m isEqualToString:@"videoMemberInvalidateSignedUrl"]) {
            if (auto vms = toVms(llArg(args, @"storePtr"))) {
                vms->invalidateSignedUrl(std::string(strArg(args, @"url").UTF8String));
            }
            result(nil);
        }
        // Warm a SECTION of an HLS/DASH video into the store's composite entry.
        // Network op → run off the platform thread (mirrors fetchThrough).
        else if ([m isEqualToString:@"warmVideoSection"]) {
            auto* cache = toCache(llArg(args, @"cachePtr"));
            auto vms = toVms(llArg(args, @"storePtr"));
            if (!vms) { result(@{@"membersWarmed": @0, @"membersFailed": @0}); return; }
            std::string url = strArg(args, @"manifestUrl").UTF8String;
            double fromSeconds = args[@"fromSeconds"] ? [args[@"fromSeconds"] doubleValue] : -1.0;
            double toSeconds = args[@"toSeconds"] ? [args[@"toSeconds"] doubleValue] : -1.0;
            int variantPreference = args[@"variantPreference"]
                ? [args[@"variantPreference"] intValue] : 0;
            int64_t maxBitrate = args[@"maxBitrate"]
                ? [args[@"maxBitrate"] longLongValue] : -1;
            mediacache::MediaCache::VariantSelector sel;
            switch (variantPreference) {
                case 1:
                    sel.preference =
                        mediacache::MediaCache::VariantPreference::Lowest;
                    break;
                case 2:
                    sel.preference =
                        mediacache::MediaCache::VariantPreference::BitrateCap;
                    sel.maxBitrate = maxBitrate;
                    break;
                default:
                    sel.preference =
                        mediacache::MediaCache::VariantPreference::Highest;
                    break;
            }
            [self.videoLane addOperationWithBlock:^{
                // Nested try/@try: Objective-C++ can't mix a C++ catch and an ObjC
                // @catch on one @try. Outer C++ catch(...) swallows any core
                // exception from warmVideoSection; inner @catch covers ObjC.
                try {
                    @try {
                        auto r = cache->warmVideoSection(*vms, url, fromSeconds, toSeconds,
                                                         sel);
                        dispatch_async(dispatch_get_main_queue(), ^{
                            result(@{@"membersWarmed": @(r.membersWarmed),
                                     @"membersFailed": @(r.membersFailed)});
                        });
                    } @catch (NSException *ex) {
                        dispatch_async(dispatch_get_main_queue(), ^{
                            result(@{@"membersWarmed": @0, @"membersFailed": @0});
                        });
                    }
                } catch (...) {
                    dispatch_async(dispatch_get_main_queue(), ^{
                        result(@{@"membersWarmed": @0, @"membersFailed": @0});
                    });
                }
            }];
        }

        else { result(FlutterMethodNotImplemented); }
    } @catch (NSException *ex) {
        result([FlutterError errorWithCode:@"NATIVE_ERROR" message:ex.reason details:nil]);
    }
}

#pragma mark - create / destroy

- (void)handleCreate:(NSDictionary *)args result:(FlutterResult)result {
    // Single shared parser (iOS/Android parity): hand the Dart config (already a
    // JSON-shaped map) to the C++ `parseMediaCacheConfigJson` instead of
    // re-implementing the mapping here. Flutter keeps its ownership model - this
    // plugin owns the raw `cachePtr` (freed in handleDestroy) and the player
    // plugin *borrows* it - so we build the C++ cache directly rather than via
    // the SDK-owning MCKitCache facade.
    NSMutableDictionary *cfgDict = [args mutableCopy];
    // Dart sends `configIgnoreServerHeaders`; the parser uses the canonical
    // `ignoreServerHeaders` key.
    id ignoreHdrs = cfgDict[@"configIgnoreServerHeaders"];
    if (ignoreHdrs != nil && ignoreHdrs != [NSNull null] && cfgDict[@"ignoreServerHeaders"] == nil) {
        cfgDict[@"ignoreServerHeaders"] = ignoreHdrs;
    }
    // `location` + `name` → an absolute path, through the same MediaCacheKit
    // resolver React Native and Capacitor use. Only when the caller did not name
    // a path outright: `basePath` is the escape hatch and wins. The C++ parser
    // takes `basePath` verbatim and rejects anything relative, so this is the
    // only place a Flutter cache on iOS gets a directory that works - and it is
    // what applies the backup exclusion.
    id rawBasePath = cfgDict[@"basePath"];
    NSString *explicitBasePath = [rawBasePath isKindOfClass:[NSString class]] ? rawBasePath : nil;
    if (explicitBasePath.length == 0) {
        id rawName = cfgDict[@"name"];
        NSString *name = [rawName isKindOfClass:[NSString class]] && [rawName length] > 0
                             ? rawName
                             : MCDefaultCacheName;
        id rawLocation = cfgDict[@"location"];
        NSString *location = [rawLocation isKindOfClass:[NSString class]] ? rawLocation : @"cache";
        cfgDict[@"basePath"] = [MCPaths resolveBasePathWithLocation:location name:name];
    }

    NSError *jsonErr = nil;
    NSData *jsonData = [NSJSONSerialization dataWithJSONObject:cfgDict options:0 error:&jsonErr];
    if (!jsonData) {
        result([FlutterError errorWithCode:@"CREATE_ERROR"
                                   message:(jsonErr.localizedDescription ?: @"config not JSON-serializable")
                                   details:nil]);
        return;
    }
    NSString *configJSON = [[NSString alloc] initWithData:jsonData encoding:NSUTF8StringEncoding];

    mediacache::MediaCacheConfig cfg;
    std::string parseErr;
    if (!mediacache::parseMediaCacheConfigJson(std::string_view(configJSON.UTF8String), cfg, &parseErr)) {
        result([FlutterError errorWithCode:@"CREATE_ERROR"
                                   message:@"invalid cache config"
                                   details:nil]);
        return;
    }

    // Platform-owned bits the shared parser deliberately leaves unset.
    // `cookies` is one of them: it picks a transport, and the transport is
    // built here rather than by the shared parser. Absent means on.
    BOOL cookies = YES;
    id cookiesArg = cfgDict[@"cookies"];
    if ([cookiesArg isKindOfClass:NSNumber.class]) cookies = [cookiesArg boolValue];
    cfg.http = mediacache::createURLSessionHttp(cookies);

    // Log forwarding, when Dart installed a sink. With none, the core writes to
    // os_log itself and nothing crosses the channel. Wired before construction
    // so the records construction emits have somewhere to go. `forwardTrace`
    // decides whether chunk-frequency records are worth the hop.
    if ([args[@"forwardLogs"] boolValue]) {
        const long long streamId = llArg(args, @"logStreamId");
        cfg.logCallback = &flutterLogSink;
        cfg.logCallbackUserData = (void*)(intptr_t)streamId;
        if (cfg.logLevel == MC_LOG_TRACE && ![args[@"forwardTrace"] boolValue]) {
            cfg.logLevel = MC_LOG_DEBUG;
        }
    }
    // Connectivity observer - returned to Dart so it can call setOnline(...).
    // Created only when the resolved retry policy waits for reconnect.
    mediacache::ConnectivityObserver* connectivityPtr = nullptr;
    if (cfg.retryPolicy.transport.enabled && cfg.retryPolicy.transport.waitForReconnect) {
        connectivityPtr = new mediacache::ConnectivityObserver();
        cfg.connectivity = std::shared_ptr<mediacache::ConnectivityObserver>(connectivityPtr, [](mediacache::ConnectivityObserver*){});
    }

    auto* cache = new mediacache::MediaCache(cfg);

    // Storage pressure (storage-pressure design §5.2): replace the core's
    // std::filesystem::space probe with volumeAvailableCapacityForImportant-
    // Usage, which includes space the system could reclaim by purging other
    // apps' caches - matching what the OS would actually give us.
    if (cfg.storagePressure.enabled) {
        std::string basePath = cfg.basePath;
        cache->setDeviceFreeBytesProvider([basePath]() -> int64_t {
            @autoreleasepool {
                NSURL *url = [NSURL fileURLWithPath:
                    [NSString stringWithUTF8String:basePath.c_str()]];
                NSNumber *capacity = nil;
                if ([url getResourceValue:&capacity
                                   forKey:NSURLVolumeAvailableCapacityForImportantUsageKey
                                    error:nil] && capacity != nil) {
                    return capacity.longLongValue;
                }
                return INT64_MAX;  // unknown → report "no pressure"
            }
        });
    }

    // Remembered so the cookie bridge answers for this cache the way its own
    // requests behave: a cache that opted out of the store must not become a
    // way to read or write it either.
    {
        std::lock_guard<std::mutex> lock(g_cookiePolicyMutex);
        g_cookiesEnabled[(long long)(intptr_t)cache] = cookies;
    }

    result(@{
        @"cachePtr": @((long long)(intptr_t)cache),
        @"connectivityPtr": @((long long)(intptr_t)connectivityPtr),
        @"strategy": [NSString stringWithUTF8String:cache->strategy().c_str()],
    });
}

- (void)handleDestroy:(NSDictionary *)args result:(FlutterResult)result {
    auto* cache = toCache(llArg(args, @"cachePtr"));
    long long connPtr = llArg(args, @"connectivityPtr");
    {
        std::lock_guard<std::mutex> lock(g_cookiePolicyMutex);
        g_cookiesEnabled.erase(llArg(args, @"cachePtr"));
    }
    delete cache;
    if (connPtr != 0) {
        delete reinterpret_cast<mediacache::ConnectivityObserver*>(static_cast<intptr_t>(connPtr));
    }
    result(nil);
}

#pragma mark - cookie bridge

// `URLSession` here runs on `HTTPCookieStorage.shared`, so an app that logs in
// with `URLSession` is already recognised. Dart's `HttpClient` is not: it keeps
// cookies inside the VM, and a Flutter app that logs in through it would find
// every cache request unauthorised. These two calls let Dart deposit what it
// was given and read back what would be sent - see `lib/src/cookies.dart`.

- (BOOL)cookiesEnabledFor:(long long)cachePtr {
    std::lock_guard<std::mutex> lock(g_cookiePolicyMutex);
    auto it = g_cookiesEnabled.find(cachePtr);
    return it == g_cookiesEnabled.end() ? YES : it->second;
}

- (void)handleCookiesLoad:(NSDictionary *)args result:(FlutterResult)result {
    NSURL *url = [NSURL URLWithString:strArg(args, @"url")];
    if (!url || ![self cookiesEnabledFor:llArg(args, @"cachePtr")]) {
        result(@"");
        return;
    }
    NSArray<NSHTTPCookie *> *cookies =
        [NSHTTPCookieStorage.sharedHTTPCookieStorage cookiesForURL:url];
    NSDictionary *fields = [NSHTTPCookie requestHeaderFieldsWithCookies:cookies ?: @[]];
    result(fields[@"Cookie"] ?: @"");
}

- (void)handleCookiesStore:(NSDictionary *)args result:(FlutterResult)result {
    NSURL *url = [NSURL URLWithString:strArg(args, @"url")];
    NSArray *lines = args[@"setCookie"];
    if (!url || ![lines isKindOfClass:NSArray.class] ||
        ![self cookiesEnabledFor:llArg(args, @"cachePtr")]) {
        result(nil);
        return;
    }
    // One header line at a time: `cookiesWithResponseHeaderFields:` splits a
    // joined value on commas, and an `Expires` date has a comma in it.
    for (id line in lines) {
        if (![line isKindOfClass:NSString.class]) continue;
        NSArray<NSHTTPCookie *> *parsed =
            [NSHTTPCookie cookiesWithResponseHeaderFields:@{@"Set-Cookie": line} forURL:url];
        for (NSHTTPCookie *cookie in parsed) {
            [NSHTTPCookieStorage.sharedHTTPCookieStorage setCookie:cookie];
        }
    }
    result(nil);
}

#pragma mark - get

- (void)handleGet:(NSDictionary *)args result:(FlutterResult)result {
    // Flutter's iOS MethodChannel delivers `handleMethodCall:` on the main
    // thread. Calling `cache->get(...)` synchronously here would block the
    // main thread inside the C++ leader-gate and serialize K "parallel"
    // `cache.get(url)` calls from Dart - defeating the §P1.5g "deduplicate
    // work, not observability" semantics (followers would observe cacheHit
    // because the leader had already stored before the follower's main-
    // thread slot ran). Dispatch onto a concurrent background queue so K
    // gets actually race inside libmediacache, matching what the Swift
    // MediaCacheKit (GCD) and RN/JSI bindings already do.
    auto* cache = toCache(llArg(args, @"cachePtr"));
    NSString *url = strArg(args, @"url");

    mediacache::GetOptions opts;
    // Absent ⇒ unset: the engine uses the entry's strategy, then the cache default.
    strategyFromArgs(args, opts);
    {
        id ttlVal = args[@"ttl"];
        opts.ttl = (ttlVal && ttlVal != [NSNull null]) ? [ttlVal longLongValue] : -1;
    }
    opts.ignoreServerHeaders = intArg(args, @"ignoreServerHeaders", 0) != 0;

    id ckVal = args[@"cacheKey"];
    if (ckVal && ckVal != [NSNull null]) opts.cacheKey = [ckVal UTF8String];

    NSArray *tags = args[@"tags"];
    if ([tags isKindOfClass:[NSArray class]]) {
        for (NSString *tag in tags) opts.tags.push_back(tag.UTF8String);
    }

    NSArray *hk = args[@"headerKeys"];
    NSArray *hv = args[@"headerValues"];
    if ([hk isKindOfClass:[NSArray class]] && hk.count > 0) {
        for (NSUInteger i = 0; i < hk.count; i++) {
            opts.headers[std::string([hk[i] UTF8String])] = std::string([hv[i] UTF8String]);
        }
    }

    id pinnedVal = args[@"pinned"];
    if (pinnedVal && pinnedVal != [NSNull null]) opts.pinned = [pinnedVal boolValue];

    // Per-request download priority - Bucket B5 channel-path gap fix.
    // The Dart side now sends `priority: opts.priority.value` over the
    // MethodChannel; we map it onto the C++ DownloadPriority enum
    // (`0..3` map to High/Normal/Low/Background). Anything outside that
    // range falls through to the engine's default (Normal), matching
    // FlutterMediaCachePlugin.kt's `priority ?: -1` sentinel.
    id priorityVal = args[@"priority"];
    if (priorityVal && priorityVal != [NSNull null]) {
        int p = [priorityVal intValue];
        if (p >= 0 && p <= 3) {
            opts.priority = static_cast<mediacache::DownloadPriority>(p);
        }
    }

    id iqsVal = args[@"includeQueryString"];
    if (iqsVal && iqsVal != [NSNull null]) opts.includeQueryString = [iqsVal boolValue] ? 1 : 0;

    // Byte-range slice get() - half-open [fromBytes, toBytes). Omitted ⇒ both
    // stay at the -1 default (whole resource). When set, the C++ core routes
    // into the composite offset path. Mirrors media_cache_io.dart's FFI path.
    {
        id rsVal = args[@"fromBytes"];
        id reVal = args[@"toBytes"];
        if (rsVal && rsVal != [NSNull null] && reVal && reVal != [NSNull null]) {
            opts.fromBytes = [rsVal longLongValue];
            opts.toBytes = [reVal longLongValue];
        }
    }
    // Seconds window (progressive-MP4 slice get) - half-open [fromSeconds, toSeconds).
    // Omitted ⇒ -1/-1 (unset). Honoured only when no byte range is given; the
    // C++ core resolves it against the moov, proportional to track duration.
    {
        id fsVal = args[@"fromSeconds"];
        id tsVal = args[@"toSeconds"];
        if (fsVal && fsVal != [NSNull null] && tsVal && tsVal != [NSNull null]) {
            opts.fromSeconds = [fsVal doubleValue];
            opts.toSeconds = [tsVal doubleValue];
        }
    }
    // Change-detection re-render stamp - accepted on get() for full parity
    // with put(). The C++ core writes it onto the entry on every resolve; not
    // a cache-key discriminator. Omitted ⇒ unset.
    if ([args[@"version"] isKindOfClass:[NSString class]] &&
        [(NSString *)args[@"version"] length] > 0) {
        opts.version = std::string([(NSString *)args[@"version"] UTF8String]);
    }
    // Per-call identity, minted by the Dart handle, so its `cancel()` can
    // withdraw just this caller instead of stopping a download that sibling
    // handles on the same key are still waiting for. Omitted ⇒ 0 ⇒ no identity.
    {
        id ridVal = args[@"requestId"];
        if (ridVal && ridVal != [NSNull null]) {
            opts.requestId = static_cast<uint64_t>([ridVal unsignedLongLongValue]);
        }
    }

    // Per-request retry override - shallow-merge cache-level policy with the
    // caller's JSON so missing fields fall through to the cache default.
    {
        NSString *retryJson = args[@"retryConfigJson"];
        if ([retryJson isKindOfClass:[NSString class]] && retryJson.length > 0) {
            mediacache::RetryPolicy merged = cache->retryPolicy();
            if (mediacache::parseRetryPolicyJson(
                    std::string_view([retryJson UTF8String], retryJson.length),
                    merged)) {
                opts.retry = merged;
            }
        }
    }
    opts.timeouts = timeoutsFromArgs(args);
    opts.maxInMemoryBodyBytes = maxInMemoryBodyBytesFromArgs(args);

    // Per-request negative cache override - same shallow-merge shape as retry
    // above, so a caller passing only `enabled` keeps the cache's TTLs.
    {
        NSString *negJson = args[@"negativeCacheJson"];
        if ([negJson isKindOfClass:[NSString class]] && negJson.length > 0) {
            mediacache::NegativeCachePolicy merged = cache->negativeCachePolicy();
            if (mediacache::parseNegativeCachePolicyJson(
                    std::string_view([negJson UTF8String], negJson.length),
                    merged)) {
                opts.negativeCache = merged;
            }
        }
    }

    std::string urlCxx = std::string(url.UTF8String);

    [self.getLane addOperationWithBlock:^{
        @try {
            auto r = cache->get(urlCxx, opts);
            NSDictionary *dict = @{
                // Wire-format key is `src` for cross-platform parity with
                // the Android JNI bridge (`jni_bridge.cpp` writes `obj["src"]`)
                // and the JS / TS / Swift / Kotlin `CachedMedia.src` field.
                // The C++ struct field is still `uri` (historical) - we only
                // rename it on the bridge boundary.
                @"src":       [NSString stringWithUTF8String:r.uri.c_str()],
                @"fromCache": @(r.fromCache),
                @"fromFallback": @(r.fromFallback),
                @"sizeBytes": @(r.sizeBytes),
                @"cacheKey":       [NSString stringWithUTF8String:r.cacheKey.c_str()],
                @"error":     r.error.empty() ? (id)[NSNull null] : [NSString stringWithUTF8String:r.error.c_str()],
            };
            // `{json, body}`: a network-only body crosses as a Uint8List
            // beside the JSON, so it is copied once rather than encoded into it.
            NSMutableDictionary *reply = [@{@"json": toJSON(dict)} mutableCopy];
            if (r.body) {
                auto owner = r.body;
                NSData *bytes = owner->empty()
                    ? [NSData data]
                    : [[NSData alloc] initWithBytesNoCopy:const_cast<uint8_t *>(owner->data())
                                                   length:owner->size()
                                              deallocator:^(void *, NSUInteger) { (void)owner; }];
                reply[@"body"] = [FlutterStandardTypedData typedDataWithBytes:bytes];
            }
            dispatch_async(dispatch_get_main_queue(), ^{
                result(reply);
            });
        } @catch (NSException *ex) {
            dispatch_async(dispatch_get_main_queue(), ^{
                result([FlutterError errorWithCode:@"NATIVE_ERROR"
                                           message:ex.reason
                                           details:nil]);
            });
        }
    }];
}

#pragma mark - revalidate

// Blocks for as long as the fetch it may start, so it takes the same lane as `get`.
- (void)handleRevalidate:(NSDictionary *)args result:(FlutterResult)result {
    auto* cache = toCache(llArg(args, @"cachePtr"));
    std::string cacheKey = std::string([strArg(args, @"cacheKey") UTF8String]);
    mediacache::RevalidateOptions opts;
    opts.force = boolArg(args, @"force", NO) == YES;

    [self.getLane addOperationWithBlock:^{
        auto r = cache->revalidate(cacheKey, opts);
        NSMutableDictionary *dict = [@{
            @"status":    @(mediacache::revalidateStatusName(r.status)),
            @"cacheKey":  [NSString stringWithUTF8String:r.cacheKey.c_str()],
            @"sizeBytes": @(r.sizeBytes),
            @"uri":       [NSString stringWithUTF8String:r.uri.c_str()],
        } mutableCopy];
        if (r.status == mediacache::RevalidateStatus::Failed) {
            dict[@"error"] = [NSString stringWithUTF8String:r.error.c_str()];
        }
        if (!r.errorCode.empty()) dict[@"errorCode"] = [NSString stringWithUTF8String:r.errorCode.c_str()];
        if (!r.reason.empty()) dict[@"reason"] = [NSString stringWithUTF8String:r.reason.c_str()];
        NSString *json = toJSON(dict);
        dispatch_async(dispatch_get_main_queue(), ^{
            result(json);
        });
    }];
}

#pragma mark - put

// Shared marshaller for put + putFromPath. Pulls every persistable
// CacheRequestOptions field out of the MethodChannel `args` dict into a
// C++ GetOptions, with the same "always treat strategy/priority as
// explicit" semantics as the JS / Kotlin / Swift bridges (`put`-flavoured
// calls always carry deliberate intent - an unset strategy would let the
// 3-tier resolver silently override with the cache-level default).
static mediacache::GetOptions optsFromPutDict(NSDictionary *args,
                                              mediacache::MediaCache* cache) {
    mediacache::GetOptions opts;
    strategyFromArgs(args, opts);
    if (opts.strategy.empty()) opts.strategy = mediacache::CacheStrategy::CacheFirst;
    {
        id ttlVal = args[@"ttl"];
        opts.ttl = (ttlVal && ttlVal != [NSNull null]) ? [ttlVal longLongValue] : -1;
    }
    opts.ignoreServerHeaders = intArg(args, @"ignoreServerHeaders", 0) != 0;
    opts.ignoreServerHeadersTri = opts.ignoreServerHeaders ? 1 : 0;

    if ([args[@"cacheKey"] isKindOfClass:[NSString class]]) {
        opts.cacheKey = [(NSString *)args[@"cacheKey"] UTF8String];
    }

    NSArray *tags = args[@"tags"];
    if ([tags isKindOfClass:[NSArray class]]) {
        for (NSString *tag in tags) {
            if ([tag isKindOfClass:[NSString class]]) opts.tags.push_back(tag.UTF8String);
        }
    }

    NSArray *hk = args[@"headerKeys"];
    NSArray *hv = args[@"headerValues"];
    if ([hk isKindOfClass:[NSArray class]] && [hv isKindOfClass:[NSArray class]]
            && hk.count == hv.count) {
        for (NSUInteger i = 0; i < hk.count; i++) {
            opts.headers[std::string([hk[i] UTF8String])] = std::string([hv[i] UTF8String]);
        }
    }

    id pinnedVal = args[@"pinned"];
    if (pinnedVal && pinnedVal != [NSNull null]) opts.pinned = [pinnedVal boolValue];

    id priorityVal = args[@"priority"];
    if (priorityVal && priorityVal != [NSNull null]) {
        int p = [priorityVal intValue];
        if (p >= 0 && p <= 3) {
            opts.priority = static_cast<mediacache::DownloadPriority>(p);
            opts.prioritySet = intArg(args, @"prioritySet", 1) != 0;
        }
    } else {
        opts.prioritySet = false;
    }

    id iqsVal = args[@"includeQueryString"];
    if (iqsVal && iqsVal != [NSNull null]) {
        opts.includeQueryString = [iqsVal boolValue] ? 1 : 0;
    }

    NSString *retryJson = args[@"retryConfigJson"];
    if ([retryJson isKindOfClass:[NSString class]] && retryJson.length > 0) {
        mediacache::RetryPolicy merged = cache->retryPolicy();
        if (mediacache::parseRetryPolicyJson(
                std::string_view([retryJson UTF8String], retryJson.length),
                merged)) {
            opts.retry = merged;
        }
    }

    if ([args[@"credentials"] isKindOfClass:[NSString class]])
        opts.credentials = [(NSString *)args[@"credentials"] UTF8String];
    if ([args[@"naming"] isKindOfClass:[NSString class]])
        opts.naming = [(NSString *)args[@"naming"] UTF8String];
    if ([args[@"filename"] isKindOfClass:[NSString class]])
        opts.filename = [(NSString *)args[@"filename"] UTF8String];
    if ([args[@"version"] isKindOfClass:[NSString class]])
        opts.version = [(NSString *)args[@"version"] UTF8String];

    return opts;
}

- (void)handlePut:(NSDictionary *)args result:(FlutterResult)result {
    auto* cache = toCache(llArg(args, @"cachePtr"));

    // `url` may be NSNull / nil - that signals a key-only put. The Dart
    // facade already enforces `cacheKey` in that case, but we re-check
    // here so any future caller bypassing the Dart facade still gets a
    // structured error rather than a silent empty-key result.
    id urlObj = args[@"url"];
    NSString *url = ([urlObj isKindOfClass:[NSString class]]) ? (NSString *)urlObj : nil;
    NSString *cacheKey = nil;
    if ([args[@"cacheKey"] isKindOfClass:[NSString class]]) {
        cacheKey = (NSString *)args[@"cacheKey"];
    }
    if ((url == nil || url.length == 0) && (cacheKey == nil || cacheKey.length == 0)) {
        result([FlutterError errorWithCode:@"PUT_INVALID"
                                   message:@"put() requires either a url or options.cacheKey"
                                   details:nil]);
        return;
    }

    // Flutter's standard codec carries `Uint8List` as `FlutterStandardTypedData`
    // on the iOS side, with the bytes living in `.data` (NSData). May be
    // empty for metadata-only entries.
    FlutterStandardTypedData *blob = nil;
    if ([args[@"data"] isKindOfClass:[FlutterStandardTypedData class]]) {
        blob = (FlutterStandardTypedData *)args[@"data"];
    }
    NSData *bytes = blob ? blob.data : [NSData data];

    mediacache::GetOptions opts = optsFromPutDict(args, cache);
    std::string urlCxx = (url && url.length > 0) ? std::string(url.UTF8String) : std::string();

    // Same lane rationale as `handleGet:` - `put()` shares the leader gate so let
    // the C++ core race concurrent inserts on a background lane rather than
    // serialising on Flutter's main thread.
    [self.getLane addOperationWithBlock:^{
        @try {
            std::string resolvedCacheKey = cache->put(
                urlCxx,
                static_cast<const uint8_t*>(bytes.bytes),
                static_cast<size_t>(bytes.length),
                opts);
            dispatch_async(dispatch_get_main_queue(), ^{
                if (resolvedCacheKey.empty()) {
                    result([FlutterError errorWithCode:@"PUT_FAILED"
                                               message:@"put() returned empty key"
                                               details:nil]);
                } else {
                    result([NSString stringWithUTF8String:resolvedCacheKey.c_str()]);
                }
            });
        } @catch (NSException *ex) {
            dispatch_async(dispatch_get_main_queue(), ^{
                result([FlutterError errorWithCode:@"PUT_ERROR"
                                           message:ex.reason
                                           details:nil]);
            });
        }
    }];
}

- (void)handlePutFromPath:(NSDictionary *)args result:(FlutterResult)result {
    auto* cache = toCache(llArg(args, @"cachePtr"));

    id urlObj = args[@"url"];
    NSString *url = ([urlObj isKindOfClass:[NSString class]]) ? (NSString *)urlObj : nil;
    NSString *cacheKey = nil;
    if ([args[@"cacheKey"] isKindOfClass:[NSString class]]) {
        cacheKey = (NSString *)args[@"cacheKey"];
    }
    if ((url == nil || url.length == 0) && (cacheKey == nil || cacheKey.length == 0)) {
        result([FlutterError errorWithCode:@"PUT_INVALID"
                                   message:@"putFromPath() requires either a url or options.cacheKey"
                                   details:nil]);
        return;
    }

    NSString *srcPath = ([args[@"srcPath"] isKindOfClass:[NSString class]])
        ? (NSString *)args[@"srcPath"] : nil;
    if (!srcPath || srcPath.length == 0) {
        result([FlutterError errorWithCode:@"PUT_INVALID"
                                   message:@"putFromPath() requires a non-empty srcPath"
                                   details:nil]);
        return;
    }
    BOOL move = NO;
    id moveVal = args[@"move"];
    if (moveVal && moveVal != [NSNull null]) move = [moveVal boolValue];

    mediacache::GetOptions opts = optsFromPutDict(args, cache);
    std::string urlCxx = (url && url.length > 0) ? std::string(url.UTF8String) : std::string();
    std::string srcCxx(srcPath.UTF8String);

    [self.getLane addOperationWithBlock:^{
        @try {
            std::string resolvedCacheKey = cache->putFromPath(urlCxx, srcCxx, opts, move ? true : false);
            dispatch_async(dispatch_get_main_queue(), ^{
                if (resolvedCacheKey.empty()) {
                    result([FlutterError errorWithCode:@"PUT_FAILED"
                                               message:@"putFromPath() failed (source missing/unreadable, "
                                                       "inside cache tree, or write error)"
                                               details:nil]);
                } else {
                    result([NSString stringWithUTF8String:resolvedCacheKey.c_str()]);
                }
            });
        } @catch (NSException *ex) {
            dispatch_async(dispatch_get_main_queue(), ^{
                result([FlutterError errorWithCode:@"PUT_ERROR"
                                           message:ex.reason
                                           details:nil]);
            });
        }
    }];
}

#pragma mark - stats / metrics

- (void)handleGetStats:(NSDictionary *)args result:(FlutterResult)result {
    auto s = toCache(llArg(args, @"cachePtr"))->stats();
    result(toJSON(@{
        @"totalSizeBytes":   @(s.totalSizeBytes),
        @"maxSizeBytes":     @(s.maxSizeBytes),
        @"entryCount":       @(s.entryCount),
        @"usagePercent":     @(s.usagePercent),
        @"activeDownloads":  @(s.activeDownloads),
        @"queuedDownloads":  @(s.queuedDownloads),
    }));
}

- (void)handleGetMetrics:(NSDictionary *)args result:(FlutterResult)result {
    auto m = toCache(llArg(args, @"cachePtr"))->getMetrics();
    result(toJSON(@{
        @"totalRequests":              @(m.totalRequests),
        @"cacheHits":                  @(m.cacheHits),
        @"cacheMisses":                @(m.cacheMisses),
        @"hitRate":                    @(m.hitRate),
        @"totalBytesDownloaded":       @(m.totalBytesDownloaded),
        @"totalBytesServedFromCache":  @(m.totalBytesServedFromCache),
        @"bandwidthSaved":             @(m.bandwidthSaved),
        @"bandwidthSavedPercent":      @(m.bandwidthSavedPercent),
        @"avgCacheLatencyMs":          @(m.avgCacheLatencyMs),
        @"avgNetworkLatencyMs":        @(m.avgNetworkLatencyMs),
        @"totalErrors":                @(m.totalErrors),
        @"totalRetries":               @(m.totalRetries),
        @"failedDownloads":            @(m.failedDownloads),
        @"activeDownloads":            @(m.activeDownloads),
        @"queuedDownloads":            @(m.queuedDownloads),
        @"completedDownloads":         @(m.completedDownloads),
    }));
}

// Keys match `FailureRecord.fromJson` on the Dart side and the same
// serialisation in `MCNativeCache.failureJSONFor:`.
- (void)handleGetFailure:(NSDictionary *)args result:(FlutterResult)result {
    NSString *urlOrCacheKey = args[@"urlOrCacheKey"];
    if (!urlOrCacheKey) {
        result([FlutterError errorWithCode:@"ARG" message:@"urlOrCacheKey required" details:nil]);
        return;
    }
    auto record = toCache(llArg(args, @"cachePtr"))
                      ->getFailure(std::string(urlOrCacheKey.UTF8String));
    if (!record) { result(nil); return; }
    result(toJSON(@{
        @"status":         @(record->status),
        @"errorCode":      [NSString stringWithUTF8String:record->errorCode.c_str()],
        @"reason":         [NSString stringWithUTF8String:record->reason.c_str()],
        @"firstFailedAt":  @(record->firstFailedAt),
        @"lastFailedAt":   @(record->lastFailedAt),
        @"consecutive":    @(record->consecutive),
        @"suppressUntil":  @(record->suppressUntil),
        @"suppressedHits": @(record->suppressedHits),
    }));
}

#pragma mark - listAll / sync

- (void)handleListAll:(NSDictionary *)args result:(FlutterResult)result {
    auto* cache = toCache(llArg(args, @"cachePtr"));
    auto entries = cache->listAll();
    if (entries.empty()) { result(@"[]"); return; }

    NSMutableArray *arr = [NSMutableArray arrayWithCapacity:entries.size()];
    for (const auto& e : entries) {
        [arr addObject:entryToDictWithChunks(cache, e)];
    }
    result(toJSON(arr));
}

- (void)handleSync:(NSDictionary *)args result:(FlutterResult)result {
    auto* cache = toCache(llArg(args, @"cachePtr"));
    // Absent stays absent, so the cache's own removeOrphanedFiles decides.
    std::optional<bool> removeOrphans;
    id ro = args[@"removeOrphans"];
    if (ro && ro != [NSNull null]) removeOrphans = [ro boolValue];
    auto r = cache->sync(removeOrphans);
    result(toJSON(@{
        @"orphanedEntries": @((int)r.orphanedEntries.size()),
        @"orphanedFiles":   @((int)r.orphanedFiles.size()),
        @"removedFiles":    @(r.removedOrphanedFiles),
        @"repairedEntries": @(r.repairedEntries),
    }));
}

#pragma mark - readBlocking

- (void)handleReadBlocking:(NSDictionary *)args result:(FlutterResult)result {
    auto* cache = toCache(llArg(args, @"cachePtr"));
    NSString *cacheKey    = strArg(args, @"cacheKey");
    int64_t offset   = llArg(args, @"offset");
    int length       = intArg(args, @"length", 0);

    if (length <= 0) {
        result([FlutterStandardTypedData typedDataWithBytes:[NSData data]]);
        return;
    }

    uint8_t *buf = (uint8_t*)malloc((size_t)length);
    int bytesRead = cache->readBlockingInto(
        std::string(cacheKey.UTF8String), offset, offset + length, buf, (size_t)length);
    if (bytesRead > 0) {
        NSData *data = [NSData dataWithBytes:buf length:(NSUInteger)bytesRead];
        free(buf);
        result([FlutterStandardTypedData typedDataWithBytes:data]);
    } else {
        free(buf);
        result([FlutterStandardTypedData typedDataWithBytes:[NSData data]]);
    }
}

- (void)handleSessionReadBlocking:(NSDictionary *)args result:(FlutterResult)result {
    auto* cache = toCache(llArg(args, @"cachePtr"));
    auto* ptr = reinterpret_cast<std::shared_ptr<mediacache::StreamingSession>*>(
        static_cast<intptr_t>(llArg(args, @"sessionPtr")));
    int64_t offset = llArg(args, @"offset");
    int length     = intArg(args, @"length", 0);

    if (length <= 0) {
        result([FlutterStandardTypedData typedDataWithBytes:[NSData data]]);
        return;
    }

    // Held for the whole wait so a concurrent destroySession can't free it.
    std::shared_ptr<mediacache::StreamingSession> session = *ptr;
    std::vector<uint8_t> buf((size_t)length);
    int bytesRead = cache->readSessionBlockingInto(
        *session, offset, offset + length, buf.data(), buf.size());
    NSData *data = bytesRead > 0
        ? [NSData dataWithBytes:buf.data() length:(NSUInteger)bytesRead]
        : [NSData data];
    result([FlutterStandardTypedData typedDataWithBytes:data]);
}

#pragma mark - getBufferedRanges

- (void)handleGetBufferedRanges:(NSDictionary *)args result:(FlutterResult)result {
    auto* cache = toCache(llArg(args, @"cachePtr"));
    NSString *cacheKey = strArg(args, @"cacheKey");
    auto ranges = cache->getBufferedRanges(std::string(cacheKey.UTF8String));
    NSMutableArray *arr = [NSMutableArray arrayWithCapacity:ranges.size() * 2];
    for (const auto& r : ranges) {
        [arr addObject:@(r.fromBytes)];
        [arr addObject:@(r.toBytes)];
    }
    result(arr);
}

#pragma mark - events

- (void)handleOnEvent:(NSDictionary *)args result:(FlutterResult)result {
    auto* cache = toCache(llArg(args, @"cachePtr"));
    long long cachePtr = llArg(args, @"cachePtr");
    int eventType = intArg(args, @"eventType", 0);

    int listenerId;
    {
        std::lock_guard<std::mutex> lock(g_listenerMutex);
        listenerId = g_nextListenerId++;
    }

    __weak FlutterMediaCachePlugin *weakSelf = self;
    long long capturedCachePtr = cachePtr;

    auto unsub = cache->on(static_cast<mediacache::EventType>(eventType),
        [weakSelf, capturedCachePtr, cache](const mediacache::CacheEvent& event) {
            FlutterMediaCachePlugin *strongSelf = weakSelf;
            if (!strongSelf) return;
            NSString *k = [NSString stringWithUTF8String:event.cacheKey.c_str()];
            NSMutableDictionary *evt = [@{
                @"cachePtr":      @(capturedCachePtr),
                @"type":          @(static_cast<int>(event.type)),
                @"cacheKey":           k,
                @"sizeBytes":     @(event.sizeBytes),
                @"percent":       @(event.percent),
                // `bytesReceived` / `totalBytes` are populated for
                // `downloadProgress` and `cacheProgress` (cachedBytes /
                // totalSize); zero on other event types. Carried so Dart
                // `Handle.on(...)` / `cacheProgressStream` can do
                // byte-level updates without a second round-trip.
                @"bytesReceived": @(event.bytesReceived),
                @"totalBytes":    @(event.totalBytes),
            } mutableCopy];
            // For cacheProgress, ride the merged buffered ranges on the payload
            // so `cacheProgressStream` avoids a per-event round-trip (mirrors the
            // web/native `cacheProgress` shape).
            if (event.type == mediacache::EventType::CacheProgress) {
                auto ranges = cache->getBufferedRanges(event.cacheKey);
                NSMutableArray *arr = [NSMutableArray arrayWithCapacity:ranges.size() * 2];
                for (const auto& r : ranges) {
                    [arr addObject:@(r.fromBytes)];
                    [arr addObject:@(r.toBytes)];
                }
                evt[@"ranges"] = arr;
            }
            // Set only on the event types that carry them - Dart zero-defaults
            // what is absent, so the common progress payload keeps its old
            // shape and its old size on the wire. `reason` is the failure
            // discriminant on the negative-cache types and the cause on an
            // eviction; the trio below is negative-cache only.
            if (!event.reason.empty()) {
                evt[@"reason"] = [NSString stringWithUTF8String:event.reason.c_str()];
            }
            if (event.httpStatus != 0) evt[@"httpStatus"] = @(event.httpStatus);
            if (event.consecutiveFailures != 0) {
                evt[@"consecutiveFailures"] = @(event.consecutiveFailures);
            }
            if (event.suppressUntil != 0) evt[@"suppressUntil"] = @(event.suppressUntil);
            dispatch_async(dispatch_get_main_queue(), ^{
                FlutterEventSink sink = strongSelf.eventSink;
                if (sink) sink(evt);
            });
        });

    {
        std::lock_guard<std::mutex> lock(g_listenerMutex);
        g_unsubscribers[listenerId] = std::move(unsub);
    }

    result(@(listenerId));
}

@end
