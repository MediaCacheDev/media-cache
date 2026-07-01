#import <React/RCTBridgeModule.h>
#import <React/RCTEventEmitter.h>
#include <CMediaCache/mediacache/media_cache.h>
#include <CMediaCache/mediacache/video_member_store.h>
#include <CMediaCache/mediacache/eviction_policy.h>
#include <CMediaCache/mediacache/cache_plugin.h>
#include <CMediaCache/mediacache/connectivity_observer.h>
#include <CMediaCache/mediacache/retry_policy_json.h>
#include <CMediaCache/URLSessionPlatformHttp.h>
// MediaCacheKit's @objc facade (MCKitCache). The SDK owns each native cache; the
// module stores the facade and borrows its `cppHandle` for the JSI fast path,
// imperative C++ calls, and the player view. Generated ObjC header for the Swift
// SDK (the podspec already depends on MediaCacheKit).
//
// AVFoundation must be imported textually *before* the generated Swift header:
// this pod builds with Clang modules disabled (C++/folly interop), so the Swift
// header's own `@import AVFoundation;` (guarded by __has_feature(objc_modules))
// is compiled out, leaving `AVAssetResourceLoaderDelegate` undeclared.
#import <AVFoundation/AVFoundation.h>
#import <MediaCacheKit/MediaCacheKit-Swift.h>
#include <jsi/jsi.h>
#include "JSIReadBytesInstaller.h"
#include "JSIWriteBytesInstaller.h"
#include "JSIIndexInstaller.h"
#include "JSICompositeInstaller.h"
#include "MediaCacheInstanceRegistry.h"
#include <memory>
#include <string>
#include <vector>
#include <mutex>
#include <condition_variable>
#include <unordered_map>
#include <functional>

#ifdef RCT_NEW_ARCH_ENABLED
#import <MediaCacheNativeSpec/MediaCacheNativeSpec.h>
#import <ReactCommon/CallInvoker.h>
#endif

// `RCTBridge.runtime` is exposed in `<React/RCTBridge+Private.h>`, but
// importing that header pulls in chunks of React-Core internals not
// shipped by every RN version. The public type is just `void *` (it's
// `jsi::Runtime *` under the hood) — declaring it via a category keeps
// us version-portable and avoids a private-header dependency.
@interface RCTBridge (MediaCachePrivateRuntime)
- (void *)runtime;
@end

static dispatch_queue_t MCBackgroundQueue(void) {
    static dispatch_queue_t queue;
    static dispatch_once_t onceToken;
    dispatch_once(&onceToken, ^{
        queue = dispatch_queue_create("com.mediacache.reactnative.bg",
                                      DISPATCH_QUEUE_SERIAL);
    });
    return queue;
}

// Concurrent queue dedicated to `get()`. We can't make the general
// MCBackgroundQueue concurrent without auditing every handler on it
// (create/destroy/listener registration have ordering requirements), but
// `get()` is the one method that MUST support K parallel calls racing
// into libmediacache's leader gate to satisfy the §P1.5g contract
// ("deduplicate work, not observability"). A serial queue here would
// cause follower callers to arrive after the leader has already written
// to cache, so they'd observe `cacheHit` instead of `cacheMiss` — which
// broke e2e-rn-ios until this separation. libmediacache is internally
// thread-safe (the Swift MediaCacheKit, Flutter iOS, and Capacitor iOS
// bindings all call `cache->get(...)` from concurrent dispatch queues).
static dispatch_queue_t MCGetQueue(void) {
    static dispatch_queue_t queue;
    static dispatch_once_t onceToken;
    dispatch_once(&onceToken, ^{
        queue = dispatch_queue_create("com.mediacache.reactnative.get",
                                      DISPATCH_QUEUE_CONCURRENT);
    });
    return queue;
}

static NSDictionary* statsToDict(const mediacache::MediaCache::CacheStats& s) {
    return @{
        @"totalSize": @(s.totalSize),
        @"maxSize": @(s.maxSize),
        @"entryCount": @(s.entryCount),
        @"usagePercent": @(s.usagePercent),
        @"activeDownloads": @(s.activeDownloads),
        @"queuedDownloads": @(s.queuedDownloads),
    };
}

static NSDictionary* metricsToDict(const mediacache::CacheMetrics& m) {
    return @{
        @"totalRequests": @(m.totalRequests),
        @"cacheHits": @(m.cacheHits),
        @"cacheMisses": @(m.cacheMisses),
        @"hitRate": @(m.hitRate),
        @"totalBytesDownloaded": @(m.totalBytesDownloaded),
        @"totalBytesServedFromCache": @(m.totalBytesServedFromCache),
        @"bandwidthSaved": @(m.bandwidthSaved),
        @"bandwidthSavedPercent": @(m.bandwidthSavedPercent),
        @"avgCacheLatencyMs": @(m.avgCacheLatencyMs),
        @"avgNetworkLatencyMs": @(m.avgNetworkLatencyMs),
        @"totalErrors": @(m.totalErrors),
        @"totalRetries": @(m.totalRetries),
        @"failedDownloads": @(m.failedDownloads),
        @"activeDownloads": @(m.activeDownloads),
        @"queuedDownloads": @(m.queuedDownloads),
        @"completedDownloads": @(m.completedDownloads),
    };
}

// Maps the C++ `CacheStrategy` enum (int) to the wire string the JS layer
// expects on `entry.requestDefaults.strategy`. Mirrors the Android Kotlin
// `strategyToString` helper to keep the JSON shape symmetric across SDKs.
static NSString* strategyIntToString(int s) {
    switch (s) {
        case 0: return @"cache-first";
        case 1: return @"network-first";
        case 2: return @"stale-while-revalidate";
        case 3: return @"cache-only";
        case 4: return @"network-only";
        default: return nil;
    }
}

static NSString* priorityIntToString(int p) {
    switch (p) {
        case 0: return @"high";
        case 1: return @"normal";
        case 2: return @"low";
        case 3: return @"background";
        default: return nil;
    }
}

// Build the JS-facing `requestDefaults` sub-dict from a C++ `CacheEntry`.
// Mirrors the Android Kotlin `entryToMap` block and the Swift `_entryFromObj`
// path — same keys, same omit-when-unset semantics. `refetchable` is
// derived from the entry having a non-empty stored URL (chunk entries
// inherit their parent's URL, so we surface it for them too).
static NSDictionary* requestDefaultsDict(const mediacache::CacheEntry& e) {
    NSMutableDictionary *rd = [NSMutableDictionary dictionary];
    NSString *strategyStr = strategyIntToString(e.strategy);
    if (strategyStr) rd[@"strategy"] = strategyStr;
    NSString *priorityStr = priorityIntToString(e.priority);
    if (priorityStr) rd[@"priority"] = priorityStr;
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
    return [rd copy];
}

static NSDictionary* entryToDict(const mediacache::CacheEntry& e) {
    NSMutableDictionary *dict = [NSMutableDictionary dictionaryWithDictionary:@{
        @"key": [NSString stringWithUTF8String:e.key.c_str()],
        @"url": [NSString stringWithUTF8String:e.url.c_str()],
        @"totalSize": @(e.totalSize),
        @"cachedBytes": @(e.cachedBytes),
        @"complete": @(e.complete),
        @"createdAt": @(e.createdAt),
        @"lastAccessedAt": @(e.lastAccessedAt),
        @"expiresAt": @(e.expiresAt),
        @"pinned": @(e.pinned),
    }];
    dict[@"chunkIndex"] = @(e.chunkIndex);
    if (!e.evictionGranularity.empty()) {
        auto chunks = std::vector<mediacache::CacheEntry>();
        dict[@"evictionGranularity"] = [NSString stringWithUTF8String:e.evictionGranularity.c_str()];
    }
    if (!e.filename.empty()) dict[@"filename"] = [NSString stringWithUTF8String:e.filename.c_str()];
    dict[@"requestDefaults"] = requestDefaultsDict(e);
    return [dict copy];
}

static NSDictionary* entryToDictWithChunks(mediacache::MediaCache* cache, const mediacache::CacheEntry& e) {
    NSMutableDictionary *dict = [NSMutableDictionary dictionaryWithDictionary:@{
        @"key": [NSString stringWithUTF8String:e.key.c_str()],
        @"url": [NSString stringWithUTF8String:e.url.c_str()],
        @"totalSize": @(e.totalSize),
        @"cachedBytes": @(e.cachedBytes),
        @"complete": @(e.complete),
        @"createdAt": @(e.createdAt),
        @"lastAccessedAt": @(e.lastAccessedAt),
        @"expiresAt": @(e.expiresAt),
        @"pinned": @(e.pinned),
    }];
    dict[@"chunkIndex"] = @(e.chunkIndex);
    if (!e.evictionGranularity.empty()) {
        auto chunks = cache->listChunks(e.key);
        dict[@"cachedChunkCount"] = @((int)chunks.size());
        if (e.totalSize > 0 && e.chunkType == "progressive") {
            int64_t chunkSize = 2 * 1024 * 1024;
            dict[@"chunkCount"] = @((int)((e.totalSize + chunkSize - 1) / chunkSize));
        } else {
            dict[@"chunkCount"] = @((int)chunks.size());
        }
        dict[@"evictionGranularity"] = [NSString stringWithUTF8String:e.evictionGranularity.c_str()];
    } else {
        dict[@"chunkCount"] = @(0);
        dict[@"cachedChunkCount"] = @(0);
    }
    if (!e.filename.empty()) dict[@"filename"] = [NSString stringWithUTF8String:e.filename.c_str()];
    dict[@"requestDefaults"] = requestDefaultsDict(e);
    return [dict copy];
}

// Shared marshaller for `mediacache::GetOptions` from the JS bridge's
// NSDictionary. Used by both `get()` (network/refetch path) and `put()`
// (last-write-wins persistence into the entry's `requestDefaults`).
//
// Honours the same tristate / sentinel conventions the C-API uses:
//   - `strategySet` / `prioritySet` flag on the C++ struct so the resolver
//     can distinguish "JS did not set this" from "JS set it to default".
//   - `ignoreServerHeadersTri` / `includeQueryString` map `undefined` to
//     `-1` so the 3-tier merge falls through to entry/cache config.
//
// Per-request retry overrides are shallow-merged onto the cache-level
// policy so any field the caller omits keeps the cache default — same
// rule the C-API and Android JNI follow.
static mediacache::GetOptions optsFromDict(NSDictionary *options, mediacache::MediaCache *cache) {
    mediacache::GetOptions opts;
    if (!options || (id)options == [NSNull null]) return opts;

    if (options[@"strategy"]) {
        opts.strategy = static_cast<mediacache::CacheStrategy>([options[@"strategy"] intValue]);
        opts.strategySet = true;
    }
    opts.ttl = options[@"ttl"] ? [options[@"ttl"] longLongValue] : -1;

    if (options[@"ignoreServerHeaders"]) {
        BOOL b = [options[@"ignoreServerHeaders"] boolValue];
        opts.ignoreServerHeaders = b;
        opts.ignoreServerHeadersTri = b ? 1 : 0;
    }

    NSString *cacheKey = options[@"cacheKey"];
    if ([cacheKey isKindOfClass:[NSString class]]) opts.cacheKey = cacheKey.UTF8String;

    NSArray<NSString *> *tags = options[@"tags"];
    if (tags.count > 0) {
        for (NSString *tag in tags) {
            if ([tag isKindOfClass:[NSString class]]) opts.tags.push_back(tag.UTF8String);
        }
    }

    NSDictionary<NSString *, NSString *> *headers = options[@"headers"];
    if (headers.count > 0) {
        for (NSString *hKey in headers) {
            id v = headers[hKey];
            if ([v isKindOfClass:[NSString class]]) {
                opts.headers[hKey.UTF8String] = ((NSString *)v).UTF8String;
            }
        }
    }

    opts.pinned = options[@"pinned"] ? [options[@"pinned"] boolValue] : false;

    if (options[@"priority"]) {
        int p = [options[@"priority"] intValue];
        if (p >= 0 && p <= 3) {
            opts.priority = static_cast<mediacache::DownloadPriority>(p);
            opts.prioritySet = true;
        }
    }

    if (options[@"includeQueryString"]) {
        opts.includeQueryString = [options[@"includeQueryString"] boolValue] ? 1 : 0;
    }

    // Byte-range slice get → C++ GetOptions.rangeStart/rangeEnd (end EXCLUSIVE;
    // `-1` sentinel = unset, matching the cross-platform `range` mapping). Both
    // must be present to take effect.
    if (options[@"rangeStart"] && options[@"rangeEnd"]) {
        opts.rangeStart = [options[@"rangeStart"] longLongValue];
        opts.rangeEnd = [options[@"rangeEnd"] longLongValue];
    }

    // Seconds window (progressive-MP4 slice get) → C++ GetOptions.rangeFromSec/
    // rangeToSec. Honoured only when no byte range is given; the C++ core
    // resolves it against the moov. Both must be present to take effect.
    if (options[@"rangeFromSec"] && options[@"rangeToSec"]) {
        opts.rangeFromSec = [options[@"rangeFromSec"] doubleValue];
        opts.rangeToSec = [options[@"rangeToSec"] doubleValue];
    }

    {
        NSString *retryJson = options[@"retryConfigJson"];
        if ([retryJson isKindOfClass:[NSString class]] && retryJson.length > 0) {
            mediacache::RetryPolicy merged = cache ? cache->retryPolicy() : mediacache::RetryPolicy{};
            if (mediacache::parseRetryPolicyJson(
                    std::string_view([retryJson UTF8String], retryJson.length),
                    merged)) {
                opts.retry = merged;
            }
        }
    }

    NSString *credentials = options[@"credentials"];
    if ([credentials isKindOfClass:[NSString class]] && credentials.length > 0) {
        opts.credentials = credentials.UTF8String;
    }
    NSString *naming = options[@"naming"];
    if ([naming isKindOfClass:[NSString class]] && naming.length > 0) {
        opts.naming = naming.UTF8String;
    }
    NSString *filename = options[@"filename"];
    if ([filename isKindOfClass:[NSString class]] && filename.length > 0) {
        opts.filename = filename.UTF8String;
    }
    NSString *version = options[@"version"];
    if ([version isKindOfClass:[NSString class]] && version.length > 0) {
        opts.version = version.UTF8String;
    }

    return opts;
}

static NSString* resolveBasePath(NSString *name, NSString *location) {
    NSString *base;
    if ([location isEqualToString:@"files"]) {
        NSString *lib = [NSSearchPathForDirectoriesInDomains(NSLibraryDirectory, NSUserDomainMask, YES)
                         firstObject];
        base = [lib stringByAppendingPathComponent:@"Files"];
    } else if ([location isEqualToString:@"documents"]) {
        base = [NSSearchPathForDirectoriesInDomains(NSDocumentDirectory, NSUserDomainMask, YES)
                firstObject];
    } else {
        base = [NSSearchPathForDirectoriesInDomains(NSCachesDirectory, NSUserDomainMask, YES)
                firstObject];
    }
    NSString *path = [base stringByAppendingPathComponent:name];
    [[NSFileManager defaultManager] createDirectoryAtPath:path
                              withIntermediateDirectories:YES
                                               attributes:nil
                                                    error:nil];
    return path;
}

// One C++ `on(...)` subscription is installed per (instanceId, eventType) and
// reference-counted across all JS-side subscribers. Without refcounting, each
// JS-side `on()` call would install its own C++ callback, and every real C++
// event would be emitted K times to the RN bridge (K = JS subscribers to that
// type) — every JS handler would then fire K times per real event.
struct SharedEventSub {
    std::function<void()> unsub;
    int refCount;
};
static std::mutex g_listenerMutex;
static int g_nextListenerId = 1;
// instanceId -> (eventType -> shared sub)
static std::unordered_map<int, std::unordered_map<int, SharedEventSub>> g_sharedSubs;
// listenerId -> (instanceId, eventType) so removeListener can find its shared sub
static std::unordered_map<int, std::pair<int, int>> g_listenerToSub;

// ── Per-video member stores (stateful native handles) ──
// One owning map across the module; each handle borrows a cache and MUST be
// released (destroyVideoMemberStore / cache teardown) before its cache.
struct VideoStoreEntry {
    std::unique_ptr<mediacache::VideoMemberStore> store;
    int instanceId;
};
static std::mutex g_videoStoreMutex;
static int g_nextVideoStoreId = 1;
static std::unordered_map<int, VideoStoreEntry> g_videoStores;

// ── Signed-URL resolver round-trip ──
// The native `VideoMemberStore` resolver is synchronous; when it fires we emit
// `MediaCacheSignedUrlRequest` and park the (concurrent-queue) fetch thread on
// this CV until JS calls `resolveSignedUrlReply` / `resolveSignedUrlReplyError`.
struct PendingSignedUrl {
    std::mutex mtx;
    std::condition_variable cv;
    bool done = false;
    bool failed = false;
    std::string url;
    int64_t expiresAt = 0;
};
static std::mutex g_signedUrlMutex;
static int g_nextSignedUrlRequestId = 1;
static std::unordered_map<int, std::shared_ptr<PendingSignedUrl>> g_pendingSignedUrls;

// Registry of SDK-owned caches keyed by instanceId. The facade (MCKitCache)
// owns the native cache; raw `mediacache::MediaCache*` borrowers go through
// `cppHandle`.
static NSMutableDictionary<NSNumber*, MCKitCache*> *sSharedInstances = nil;

@interface MediaCacheModule : RCTEventEmitter <RCTBridgeModule>
// Borrowed raw handle for the player view's progressive path / cache-progress poll.
+ (mediacache::MediaCache*)sharedCacheForInstanceId:(int)instanceId;
// The SDK facade for the player view's MediaCacheKit-backed asset creation
// (progressive + HLS). Stable identity — safe for the refcounted HLS proxy.
+ (MCKitCache *)sharedKitForInstanceId:(int)instanceId;
@end

#ifdef RCT_NEW_ARCH_ENABLED
@interface MediaCacheModule () <NativeMediaCacheSpec>
@end
#endif

@implementation MediaCacheModule {
    NSMutableDictionary<NSNumber*, MCKitCache*> *_instances;
    NSMutableDictionary<NSNumber*, NSMutableArray<NSNumber*>*> *_listenerIds;
    NSMutableDictionary<NSNumber*, NSMutableDictionary<NSNumber*, NSValue*>*> *_sessions;
    int _nextInstanceId;
    int _nextSessionId;
    BOOL _hasListeners;
    BOOL _jsiInstalled;
}

RCT_EXPORT_MODULE(MediaCacheNative)

+ (BOOL)requiresMainQueueSetup {
    return NO;
}

+ (void)initialize {
    if (self == [MediaCacheModule class]) {
        sSharedInstances = [NSMutableDictionary new];
    }
}

+ (mediacache::MediaCache*)sharedCacheForInstanceId:(int)instanceId {
    MCKitCache *kit = sSharedInstances[@(instanceId)];
    return kit ? (mediacache::MediaCache*)[kit cppHandle] : nullptr;
}

+ (MCKitCache *)sharedKitForInstanceId:(int)instanceId {
    return sSharedInstances[@(instanceId)];
}

- (instancetype)init {
    self = [super init];
    if (self) {
        _instances = [NSMutableDictionary new];
        _listenerIds = [NSMutableDictionary new];
        _sessions = [NSMutableDictionary new];
        _nextInstanceId = 1;
        _nextSessionId = 1;
        _hasListeners = NO;
        _jsiInstalled = NO;
    }
    return self;
}

// --- JSI fast-path install for CachedMedia.data()/.text()/.json() ---
//
// Synchronous so JS can observe `globalThis.__mc_readBytes` immediately on
// the very first body-method call. `RCT_EXPORT_BLOCKING_SYNCHRONOUS_METHOD`
// is invoked on the JS thread, so we can install JSI bindings directly.
// We grab the active `jsi::Runtime *` via `self.bridge.runtime` (see the
// category above for the version-portable shim). This works on:
//   - Old arch (Paper).
//   - New arch with the legacy bridge still present (the default for most
//     apps using TurboModules).
//
// In bridgeless new arch, `self.bridge` is nil. The eager install
// scheduled from `getTurboModule:` (see below) handles that case via the
// CallInvoker — this method just returns @NO and JS re-checks
// `globalThis.__mc_readBytes` at body-method call time, by which point
// the async install has run.
RCT_EXPORT_BLOCKING_SYNCHRONOUS_METHOD(installJSI) {
    if (_jsiInstalled) return @YES;

    @try {
        RCTBridge *bridge = self.bridge;
        if (bridge == nil) return @NO;
        void *rawRuntime = [bridge runtime];
        if (rawRuntime == nullptr) return @NO;

        auto& runtime = *(facebook::jsi::Runtime *)rawRuntime;
        mediacache::rn::installReadBytesBinding(runtime);
        // The write-bytes binding mirrors the read fast path: callers
        // get zero-copy `cache.put(url, ArrayBuffer, ...)` without
        // base64-over-bridge. Cache lookups go through
        // `InstanceRegistry`, populated from `create:`/`destroyInstance:`.
        mediacache::rn::installWriteBytesBinding(runtime);
        // Zero-copy index access (`globalThis.__mc_index`). Reads the
        // same C++ metadata index the SDK holds, via the registry —
        // lets `createBackendCacheStore` skip the JS-side mirror.
        mediacache::rn::installIndexBinding(runtime);
        // Zero-copy byte-range read + composite member read/write
        // (`__mc_readRange` / `__mc_composite*`) — fast path for
        // `cache.readRange` and `cache.composite(...)`.
        mediacache::rn::installCompositeBindings(runtime);
        _jsiInstalled = YES;
        return @YES;
    } @catch (NSException *exception) {
        return @NO;
    }
}

- (NSArray<NSString *> *)supportedEvents {
    return @[@"MediaCacheEvent", @"MediaCacheSignedUrlRequest"];
}

- (void)startObserving {
    _hasListeners = YES;
}

- (void)stopObserving {
    _hasListeners = NO;
}

- (mediacache::MediaCache*)cacheForInstance:(int)instanceId {
    MCKitCache *kit = _instances[@(instanceId)];
    if (!kit) return nullptr;
    return (mediacache::MediaCache*)[kit cppHandle];
}

- (void)destroyInstance:(int)instanceId {
    NSMutableDictionary *sessMap = _sessions[@(instanceId)];
    if (sessMap) {
        [sessMap removeAllObjects];
        [_sessions removeObjectForKey:@(instanceId)];
    }

    NSMutableArray *lids = _listenerIds[@(instanceId)];
    if (lids) {
        std::vector<std::function<void()>> toUnsub;
        {
            std::lock_guard<std::mutex> lock(g_listenerMutex);
            for (NSNumber *lid in lids) {
                g_listenerToSub.erase(lid.intValue);
            }
            auto it = g_sharedSubs.find(instanceId);
            if (it != g_sharedSubs.end()) {
                for (auto& kv : it->second) {
                    if (kv.second.unsub) toUnsub.emplace_back(std::move(kv.second.unsub));
                }
                g_sharedSubs.erase(it);
            }
        }
        // Invoke unsubs outside the lock to avoid holding it across
        // potentially expensive C++ teardown that may itself take locks.
        for (auto& fn : toUnsub) {
            if (fn) fn();
        }
        [_listenerIds removeObjectForKey:@(instanceId)];
    }

    // Release any per-video member stores owned by this instance BEFORE the
    // cache is destroyed — they borrow the cache's storage + HTTP client.
    {
        std::lock_guard<std::mutex> lock(g_videoStoreMutex);
        for (auto it = g_videoStores.begin(); it != g_videoStores.end();) {
            if (it->second.instanceId == instanceId) {
                it = g_videoStores.erase(it);
            } else {
                ++it;
            }
        }
    }

    MCKitCache *kit = _instances[@(instanceId)];
    if (kit) {
        // Pull the cache out of the JSI registry *before* releasing so a
        // racing JSI put can never observe a freed pointer. The lookup
        // is mutex-guarded; once unregisterCache returns, no new JSI
        // call can resolve this id.
        mediacache::rn::InstanceRegistry::unregisterCache(instanceId);
        // Dropping the last facade reference frees the native cache (SDK-owns:
        // MCKitCache → MediaCache → MCNativeCache deletes the C++ handle).
        [_instances removeObjectForKey:@(instanceId)];
        [sSharedInstances removeObjectForKey:@(instanceId)];
    }
}

- (void)dealloc {
    for (NSNumber *instanceId in _instances.allKeys.copy) {
        [self destroyInstance:instanceId.intValue];
    }
}

// --- Lifecycle ---

RCT_EXPORT_METHOD(create:(NSDictionary *)config
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject) {
    dispatch_async(MCBackgroundQueue(), ^{
        @try {
            NSString *name = config[@"name"] ?: @"mediacache";
            NSString *location = config[@"location"] ?: @"cache";
            NSString *basePath = config[@"basePath"];
            if (!basePath || [basePath isKindOfClass:[NSNull class]]) {
                basePath = resolveBasePath(name, location);
            }

            mediacache::MediaCacheConfig cfg;
            cfg.basePath = basePath.UTF8String;
            cfg.maxCacheSize = config[@"maxSizeBytes"] ? [config[@"maxSizeBytes"] longLongValue] : 500LL * 1024 * 1024;

            int strategyInt = config[@"defaultStrategy"] ? [config[@"defaultStrategy"] intValue] : 0;
            cfg.defaultStrategy = static_cast<mediacache::CacheStrategy>(strategyInt);

            cfg.defaultTTL = config[@"defaultTTL"] ? [config[@"defaultTTL"] longLongValue] : -1;
            if (config[@"maxConcurrentDownloads"]) {
                int v = [config[@"maxConcurrentDownloads"] intValue];
                if (v > 0) cfg.maxConcurrentDownloads = v;
            }
            if (config[@"cleanupIntervalMs"]) {
                int64_t v = [config[@"cleanupIntervalMs"] longLongValue];
                if (v > 0) cfg.cleanupIntervalMs = v;
            }
            cfg.debug = config[@"debug"] ? [config[@"debug"] boolValue] : false;
            cfg.ignoreServerHeaders = config[@"ignoreServerHeaders"] ? [config[@"ignoreServerHeaders"] boolValue] : false;
            cfg.includeQueryString = config[@"includeQueryString"] ? [config[@"includeQueryString"] boolValue] : true;

            // Storage layout — string from JS maps to the C++ enum.
            // Falls back to Mirror (the new default) when absent / unknown
            // so older JS callers transparently pick up the new shape.
            NSString* layoutStr = config[@"layout"] ?: @"mirror";
            if ([layoutStr isEqualToString:@"flat"]) cfg.layout = mediacache::StorageLayout::Flat;
            else if ([layoutStr isEqualToString:@"hashed"]) cfg.layout = mediacache::StorageLayout::Hashed;
            else cfg.layout = mediacache::StorageLayout::Mirror;

            NSString* defaultNamingStr = config[@"defaultNaming"];
            if (defaultNamingStr.length > 0) {
                cfg.defaultNaming = std::string([defaultNamingStr UTF8String]);
            }

            cfg.http = mediacache::createURLSessionHttp();

            // Eviction policy
            {
                mediacache::DecayConfig dc;
                int64_t halfLife = config[@"decayHalfLifeMs"] ? [config[@"decayHalfLifeMs"] longLongValue] : 0;
                if (halfLife > 0) dc.decayHalfLifeMs = halfLife;
                dc.sizeWeight = config[@"sizeWeight"] ? [config[@"sizeWeight"] doubleValue] : 0.0;
                dc.ageWeight = config[@"ageWeight"] ? [config[@"ageWeight"] doubleValue] : 0.0;

                std::string policyName;
                mediacache::ScalarConfig policyConfig;

                id epRaw = config[@"evictionPolicy"];
                if ([epRaw isKindOfClass:[NSDictionary class]]) {
                    NSDictionary *epDict = (NSDictionary *)epRaw;
                    policyName = epDict[@"type"] ? [epDict[@"type"] UTF8String] : "decay";
                    for (NSString *key in epDict) {
                        if ([key isEqualToString:@"type"]) continue;
                        id val = epDict[key];
                        if ([val isKindOfClass:[NSString class]]) {
                            policyConfig[[key UTF8String]] = std::string([(NSString *)val UTF8String]);
                        } else if (val == (id)kCFBooleanTrue) {
                            policyConfig[[key UTF8String]] = true;
                        } else if (val == (id)kCFBooleanFalse) {
                            policyConfig[[key UTF8String]] = false;
                        } else if ([val isKindOfClass:[NSNumber class]]) {
                            NSNumber *num = (NSNumber *)val;
                            const char *t = num.objCType;
                            if (t[0] == 'f' || t[0] == 'd') {
                                policyConfig[[key UTF8String]] = [num doubleValue];
                            } else {
                                policyConfig[[key UTF8String]] = static_cast<int64_t>([num longLongValue]);
                            }
                        }
                    }
                    if (policyName == "decay") {
                        if (policyConfig.count("decayHalfLifeMs")) dc.decayHalfLifeMs = mediacache::configInt(policyConfig, "decayHalfLifeMs", dc.decayHalfLifeMs);
                        if (policyConfig.count("sizeWeight")) dc.sizeWeight = mediacache::configDouble(policyConfig, "sizeWeight", dc.sizeWeight);
                        if (policyConfig.count("ageWeight")) dc.ageWeight = mediacache::configDouble(policyConfig, "ageWeight", dc.ageWeight);
                    }
                } else {
                    NSString *policyStr = [epRaw isKindOfClass:[NSString class]] ? (NSString *)epRaw : nil;
                    policyName = policyStr ? [policyStr UTF8String] : "decay";
                }

                if (policyName == "lru") {
                    cfg.evictionPolicy = mediacache::createEvictionPolicy(mediacache::EvictionPolicyType::LRU, dc);
                } else if (policyName == "lfu") {
                    cfg.evictionPolicy = mediacache::createEvictionPolicy(mediacache::EvictionPolicyType::LFU, dc);
                } else if (policyName == "decay") {
                    cfg.evictionPolicy = mediacache::createEvictionPolicy(mediacache::EvictionPolicyType::Decay, dc);
                } else {
                    auto custom = mediacache::createEvictionPolicyFromFactory(policyName, policyConfig);
                    cfg.evictionPolicy = custom ? custom : mediacache::createEvictionPolicy(mediacache::EvictionPolicyType::Decay, dc);
                }
            }

            // Proactive sweep
            if ([config[@"proactiveSweepEnabled"] boolValue]) {
                cfg.proactiveSweep.enabled = true;
                double pct = config[@"proactiveSweepTargetPct"] ? [config[@"proactiveSweepTargetPct"] doubleValue] : 0;
                if (pct > 0) cfg.proactiveSweep.targetPercent = pct;
                double hrs = config[@"proactiveSweepIntervalHours"] ? [config[@"proactiveSweepIntervalHours"] doubleValue] : 0;
                if (hrs > 0) cfg.proactiveSweep.intervalHours = hrs;
            }

            // Idle cache decay
            if ([config[@"idleDecayEnabled"] boolValue]) {
                cfg.idleCacheDecay.enabled = true;
                double days = config[@"idleDecayHalfLifeDays"] ? [config[@"idleDecayHalfLifeDays"] doubleValue] : 0;
                if (days > 0) cfg.idleCacheDecay.halfLifeDays = days;
                cfg.idleCacheDecay.minBudgetBytes = config[@"idleDecayMinBudgetBytes"]
                    ? [config[@"idleDecayMinBudgetBytes"] longLongValue] : 0;
                double sweepHrs = config[@"idleDecaySweepIntervalHours"] ? [config[@"idleDecaySweepIntervalHours"] doubleValue] : 0;
                if (sweepHrs > 0) cfg.idleCacheDecay.sweepIntervalHours = sweepHrs;
            }

            // Cache plugins (native C++ implementations registered via
            // `mediacache::registerCachePluginFactory(...)` in app code).
            // Only the factory type name + scalar config cross the JS bridge;
            // plugin hook execution stays entirely in C++.
            {
                id pluginsRaw = config[@"plugins"];
                if ([pluginsRaw isKindOfClass:[NSArray class]]) {
                    NSArray *pluginsArr = (NSArray *)pluginsRaw;
                    for (id pEntry in pluginsArr) {
                        if (![pEntry isKindOfClass:[NSDictionary class]]) continue;
                        NSDictionary *pDict = (NSDictionary *)pEntry;
                        id typeVal = pDict[@"type"];
                        if (![typeVal isKindOfClass:[NSString class]]) continue;
                        std::string typeName = [(NSString *)typeVal UTF8String];
                        if (typeName.empty()) continue;
                        mediacache::ScalarConfig pCfg;
                        for (NSString *key in pDict) {
                            if ([key isEqualToString:@"type"]) continue;
                            id val = pDict[key];
                            if ([val isKindOfClass:[NSString class]]) {
                                pCfg[[key UTF8String]] = std::string([(NSString *)val UTF8String]);
                            } else if (val == (id)kCFBooleanTrue) {
                                pCfg[[key UTF8String]] = true;
                            } else if (val == (id)kCFBooleanFalse) {
                                pCfg[[key UTF8String]] = false;
                            } else if ([val isKindOfClass:[NSNumber class]]) {
                                NSNumber *num = (NSNumber *)val;
                                const char *t = num.objCType;
                                if (t[0] == 'f' || t[0] == 'd') {
                                    pCfg[[key UTF8String]] = [num doubleValue];
                                } else {
                                    pCfg[[key UTF8String]] = static_cast<int64_t>([num longLongValue]);
                                }
                            }
                        }
                        auto plugin = mediacache::createCachePluginFromFactory(typeName, pCfg);
                        if (plugin) cfg.plugins.push_back(std::move(plugin));
                    }
                }
            }

            // Pluggable storage/index backends (design §11). A type name +
            // scalar JSON map cross the bridge; the core injects basePath and
            // builds the adapter ("sqlite" or an app-registered C++ factory).
            {
                NSString *sType = config[@"storageAdapterType"];
                if ([sType isKindOfClass:[NSString class]] && sType.length > 0) {
                    cfg.storageAdapterType = [sType UTF8String];
                    NSString *sCfg = config[@"storageAdapterConfigJson"];
                    cfg.storageAdapterConfig = mediacache::scalarConfigFromJson(
                        [sCfg isKindOfClass:[NSString class]] ? [sCfg UTF8String] : "");
                }
                NSString *iType = config[@"indexAdapterType"];
                if ([iType isKindOfClass:[NSString class]] && iType.length > 0) {
                    cfg.indexAdapterType = [iType UTF8String];
                    NSString *iCfg = config[@"indexAdapterConfigJson"];
                    cfg.indexAdapterConfig = mediacache::scalarConfigFromJson(
                        [iCfg isKindOfClass:[NSString class]] ? [iCfg UTF8String] : "");
                }
            }

            // Retry policy (JSON string from JS; shallow-merged into cache defaults)
            {
                NSString *retryJson = config[@"retryConfigJson"];
                if ([retryJson isKindOfClass:[NSString class]] && retryJson.length > 0) {
                    mediacache::parseRetryPolicyJson(
                        std::string_view([retryJson UTF8String], retryJson.length),
                        cfg.retryPolicy);
                }
            }

            // Connectivity observer — wired whenever the transport lane may wait.
            if (cfg.retryPolicy.retryOnReconnect) {
                cfg.connectivity = std::make_shared<mediacache::ConnectivityObserver>();
            }

            // Video chunking
            if ([config[@"videoChunkingEnabled"] boolValue]) {
                cfg.videoChunking.enabled = true;
                int64_t cs = [config[@"videoChunkSizeBytes"] longLongValue];
                if (cs > 0) cfg.videoChunking.chunkSizeBytes = cs;
                if (config[@"videoChunkDefaultEvictionGranularity"]) {
                    cfg.videoChunking.defaultEvictionGranularity =
                        [config[@"videoChunkDefaultEvictionGranularity"] UTF8String];
                }
            }
            {
                NSString *vsm = config[@"videoDefaultStorageMode"];
                if ([vsm isKindOfClass:[NSString class]] && vsm.length > 0)
                    cfg.videoChunking.defaultStorageMode = [vsm UTF8String];
                int64_t segSz = [config[@"videoSegmentSizeBytes"] longLongValue];
                if (segSz > 0) cfg.videoChunking.segmentSizeBytes = segSz;
            }

            // Cache-level video prefetch defaults. Per-session options override
            // these (resolved in makeStreamingSession). fetchAheadSeconds is in
            // SECONDS; the C++ core works in ms.
            {
                cfg.videoPrefetch.prefetchBytes = [config[@"videoPrefetchBytes"] longLongValue];
                cfg.videoPrefetch.prefetchSeconds = [config[@"videoPrefetchSeconds"] longLongValue];
                int64_t fas = [config[@"videoFetchAheadSeconds"] longLongValue];
                if (fas > 0) cfg.videoPrefetch.bufferAheadMs = fas * 1000;
                NSString *dm = config[@"videoDefaultDownloadMode"];
                cfg.videoPrefetch.downloadMode =
                    ([dm isKindOfClass:[NSString class]] && [dm isEqualToString:@"full"])
                        ? mediacache::DownloadMode::Full
                        : mediacache::DownloadMode::Progressive;
            }

            auto* cache = new mediacache::MediaCache(cfg);
            int instanceId = self->_nextInstanceId++;
            // SDK-owns model (Android parity): transfer ownership of the C++ cache
            // to a MediaCacheKit facade. The module keeps its rich ObjC++ config
            // logic above, but MediaCacheKit now owns the handle; every consumer
            // (JSI fast path, imperative calls, player) borrows `kit.cppHandle`.
            MCKitCache *kit = [[MCKitCache alloc] initWithAdoptingHandle:cache
                                                        defaultStrategy:static_cast<int32_t>(cfg.defaultStrategy)];
            self->_instances[@(instanceId)] = kit;
            sSharedInstances[@(instanceId)] = kit;
            self->_listenerIds[@(instanceId)] = [NSMutableArray new];
            self->_sessions[@(instanceId)] = [NSMutableDictionary new];
            // Publish the (id → cache*) mapping to the JSI fast-path
            // registry. Must happen *before* `resolve(...)` returns so
            // a JS caller invoking `cache.put(...)` immediately after
            // `await MediaCache.create(...)` can hit the JSI host fn
            // without racing against an unregistered id. Paired with
            // `unregisterCache` in `destroyInstance:` below.
            mediacache::rn::InstanceRegistry::registerCache(instanceId, cache);
            resolve(@(instanceId));
        } @catch (NSException *exception) {
            reject(@"CREATE_ERROR", exception.reason, nil);
        }
    });
}

RCT_EXPORT_METHOD(destroy:(double)instanceId
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject) {
    dispatch_async(MCBackgroundQueue(), ^{
        @try {
            [self destroyInstance:(int)instanceId];
            resolve(nil);
        } @catch (NSException *exception) {
            reject(@"DESTROY_ERROR", exception.reason, nil);
        }
    });
}

// --- Core API ---

RCT_EXPORT_METHOD(has:(double)instanceId
                  key:(NSString *)key
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject) {
    dispatch_async(MCBackgroundQueue(), ^{
        @try {
            auto* cache = [self cacheForInstance:(int)instanceId];
            if (!cache) {
                resolve(@(NO));
                return;
            }
            resolve(@(cache->has(std::string(key.UTF8String))));
        } @catch (NSException *exception) {
            reject(@"HAS_ERROR", exception.reason, nil);
        }
    });
}

RCT_EXPORT_METHOD(get:(double)instanceId
                  url:(NSString *)url
                  options:(NSDictionary *)options
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject) {
    auto* cache = [self cacheForInstance:(int)instanceId];
    if (!cache) {
        reject(@"CACHE_ERROR", @"Invalid instance", nil);
        return;
    }
    // Intentionally on the CONCURRENT get-queue (not the serial
    // MCBackgroundQueue). See `MCGetQueue()` comment: K parallel `get()`
    // calls from JS must actually race at the C++ layer to satisfy §P1.5g
    // ("deduplicate work, not observability"). A serial queue here would
    // serialise followers behind the leader → follower callers would
    // observe `cacheHit` instead of `cacheMiss`.
    dispatch_async(MCGetQueue(), ^{
        @try {
            mediacache::GetOptions opts = optsFromDict(options, cache);
            auto r = cache->get(std::string(url.UTF8String), opts);

            if (r.uri.empty() && !r.fromCache && r.sizeBytes == 0) {
                resolve([NSNull null]);
            } else {
                resolve(@{
                    @"src": [NSString stringWithUTF8String:r.uri.c_str()],
                    @"fromCache": @(r.fromCache),
                    @"sizeBytes": @(r.sizeBytes),
                    @"key": [NSString stringWithUTF8String:r.key.c_str()],
                });
            }
        } @catch (NSException *exception) {
            reject(@"CACHE_ERROR", exception.reason, nil);
        }
    });
}

RCT_EXPORT_METHOD(put:(double)instanceId
                  url:(NSString *)url
                  dataBase64:(NSString *)dataBase64
                  options:(NSDictionary *)options
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject) {
    auto* cache = [self cacheForInstance:(int)instanceId];
    if (!cache) {
        reject(@"PUT_ERROR", @"Invalid instance", nil);
        return;
    }
    // Same `MCGetQueue` rationale as `get()` — `put()` shares the leader
    // gate (a leader put can fan a single fetch out to multiple followers
    // arriving via concurrent JS calls) and we want followers to actually
    // race the leader at the C++ layer rather than serialise behind it.
    dispatch_async(MCGetQueue(), ^{
        @try {
            // URL nullability matches the cross-SDK `put(url|null, ...)`
            // contract: null/empty means "key-only entry" — no refetch URL
            // is persisted, and `cacheKey` is mandatory in `options` (the
            // C++ core enforces this and returns an empty key on failure).
            BOOL hasUrl = [url isKindOfClass:[NSString class]] && url.length > 0;
            NSString *cacheKey = options[@"cacheKey"];
            BOOL hasCacheKey = [cacheKey isKindOfClass:[NSString class]] && cacheKey.length > 0;
            if (!hasUrl && !hasCacheKey) {
                reject(@"PUT_INVALID",
                       @"put() requires either a url or options.cacheKey", nil);
                return;
            }

            NSData *bytes = [[NSData alloc] initWithBase64EncodedString:dataBase64
                                                                options:NSDataBase64DecodingIgnoreUnknownCharacters];
            if (!bytes) {
                reject(@"PUT_INVALID", @"data base64 decoding failed", nil);
                return;
            }

            mediacache::GetOptions opts = optsFromDict(options, cache);
            std::string urlStr = hasUrl ? std::string(url.UTF8String) : std::string();
            std::string key = cache->put(
                urlStr,
                static_cast<const uint8_t*>(bytes.bytes),
                static_cast<size_t>(bytes.length),
                opts);
            if (key.empty()) {
                reject(@"PUT_FAILED", @"put() returned empty key", nil);
                return;
            }
            resolve([NSString stringWithUTF8String:key.c_str()]);
        } @catch (NSException *exception) {
            reject(@"PUT_ERROR", exception.reason, nil);
        }
    });
}

RCT_EXPORT_METHOD(putFromPath:(double)instanceId
                  url:(NSString *)url
                  srcPath:(NSString *)srcPath
                  move:(BOOL)move
                  options:(NSDictionary *)options
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject) {
    auto* cache = [self cacheForInstance:(int)instanceId];
    if (!cache) {
        reject(@"PUT_ERROR", @"Invalid instance", nil);
        return;
    }
    // Same `MCGetQueue` rationale as `put` — file install also wants to
    // race against any in-flight leader fetch / put for the same key.
    dispatch_async(MCGetQueue(), ^{
        @try {
            BOOL hasUrl = [url isKindOfClass:[NSString class]] && url.length > 0;
            NSString *cacheKey = options[@"cacheKey"];
            BOOL hasCacheKey = [cacheKey isKindOfClass:[NSString class]] && cacheKey.length > 0;
            if (!hasUrl && !hasCacheKey) {
                reject(@"PUT_INVALID",
                       @"putFromPath() requires either a url or options.cacheKey", nil);
                return;
            }
            if (![srcPath isKindOfClass:[NSString class]] || srcPath.length == 0) {
                reject(@"PUT_INVALID", @"putFromPath() requires a non-empty srcPath", nil);
                return;
            }

            mediacache::GetOptions opts = optsFromDict(options, cache);
            std::string urlStr = hasUrl ? std::string(url.UTF8String) : std::string();
            std::string srcStr(srcPath.UTF8String);
            std::string key = cache->putFromPath(urlStr, srcStr, opts, move ? true : false);
            if (key.empty()) {
                reject(@"PUT_FAILED",
                       @"putFromPath() failed (source missing/unreadable, "
                        "inside cache tree, or write error)", nil);
                return;
            }
            resolve([NSString stringWithUTF8String:key.c_str()]);
        } @catch (NSException *exception) {
            reject(@"PUT_ERROR", exception.reason, nil);
        }
    });
}

RCT_EXPORT_METHOD(invalidate:(double)instanceId
                  key:(NSString *)key
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject) {
    dispatch_async(MCBackgroundQueue(), ^{
        @try {
            auto* cache = [self cacheForInstance:(int)instanceId];
            if (cache) cache->invalidate(std::string(key.UTF8String));
            resolve(nil);
        } @catch (NSException *exception) {
            reject(@"INVALIDATE_ERROR", exception.reason, nil);
        }
    });
}

RCT_EXPORT_METHOD(pin:(double)instanceId
                  key:(NSString *)key
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject)
{
    dispatch_async(MCBackgroundQueue(), ^{
        @try {
            auto* cache = [self cacheForInstance:(int)instanceId];
            if (!cache) {
                reject(@"NOT_FOUND", @"Cache not found", nil);
                return;
            }
            cache->pin(std::string(key.UTF8String));
            resolve(nil);
        } @catch (NSException *exception) {
            reject(@"PIN_ERROR", exception.reason, nil);
        }
    });
}

RCT_EXPORT_METHOD(unpin:(double)instanceId
                  key:(NSString *)key
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject)
{
    dispatch_async(MCBackgroundQueue(), ^{
        @try {
            auto* cache = [self cacheForInstance:(int)instanceId];
            if (!cache) {
                reject(@"NOT_FOUND", @"Cache not found", nil);
                return;
            }
            cache->unpin(std::string(key.UTF8String));
            resolve(nil);
        } @catch (NSException *exception) {
            reject(@"UNPIN_ERROR", exception.reason, nil);
        }
    });
}

RCT_EXPORT_METHOD(setEvictionGranularity:(double)instanceId
                  key:(NSString *)key
                  granularity:(NSString *)granularity
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject) {
    dispatch_async(MCBackgroundQueue(), ^{
        @try {
            auto* cache = [self cacheForInstance:(int)instanceId];
            if (!cache) {
                reject(@"ERR_NOT_FOUND", @"Instance not found", nil);
                return;
            }
            cache->setEvictionGranularity(std::string(key.UTF8String), std::string(granularity.UTF8String));
            resolve(nil);
        } @catch (NSException *exception) {
            reject(@"ERR_SET_EVICTION_GRANULARITY", exception.reason, nil);
        }
    });
}

RCT_EXPORT_METHOD(listChunks:(double)instanceId
                  key:(NSString *)key
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject) {
    dispatch_async(MCBackgroundQueue(), ^{
        @try {
            auto* cache = [self cacheForInstance:(int)instanceId];
            if (!cache) {
                reject(@"ERR_NOT_FOUND", @"Instance not found", nil);
                return;
            }
            auto chunks = cache->listChunks(std::string(key.UTF8String));
            NSMutableArray *arr = [NSMutableArray arrayWithCapacity:chunks.size()];
            for (const auto& e : chunks) {
                NSMutableDictionary *dict = [NSMutableDictionary dictionary];
                dict[@"key"] = [NSString stringWithUTF8String:e.key.c_str()];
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
            resolve(arr);
        } @catch (NSException *exception) {
            reject(@"ERR_LIST_CHUNKS", exception.reason, nil);
        }
    });
}

RCT_EXPORT_METHOD(invalidateByTag:(double)instanceId
                  tag:(NSString *)tag
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject) {
    dispatch_async(MCBackgroundQueue(), ^{
        @try {
            auto* cache = [self cacheForInstance:(int)instanceId];
            if (!cache) {
                resolve(@(0));
                return;
            }
            resolve(@(cache->invalidateByTag(std::string(tag.UTF8String))));
        } @catch (NSException *exception) {
            reject(@"INVALIDATE_TAG_ERROR", exception.reason, nil);
        }
    });
}

RCT_EXPORT_METHOD(clear:(double)instanceId
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject) {
    dispatch_async(MCBackgroundQueue(), ^{
        @try {
            auto* cache = [self cacheForInstance:(int)instanceId];
            if (cache) cache->clear();
            resolve(nil);
        } @catch (NSException *exception) {
            reject(@"CLEAR_ERROR", exception.reason, nil);
        }
    });
}

RCT_EXPORT_METHOD(stats:(double)instanceId
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject) {
    dispatch_async(MCBackgroundQueue(), ^{
        @try {
            auto* cache = [self cacheForInstance:(int)instanceId];
            if (!cache) {
                resolve(@{});
                return;
            }
            resolve(statsToDict(cache->stats()));
        } @catch (NSException *exception) {
            reject(@"STATS_ERROR", exception.reason, nil);
        }
    });
}

RCT_EXPORT_METHOD(metrics:(double)instanceId
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject) {
    dispatch_async(MCBackgroundQueue(), ^{
        @try {
            auto* cache = [self cacheForInstance:(int)instanceId];
            if (!cache) {
                resolve(@{});
                return;
            }
            resolve(metricsToDict(cache->getMetrics()));
        } @catch (NSException *exception) {
            reject(@"METRICS_ERROR", exception.reason, nil);
        }
    });
}

RCT_EXPORT_METHOD(resetMetrics:(double)instanceId
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject) {
    dispatch_async(MCBackgroundQueue(), ^{
        @try {
            auto* cache = [self cacheForInstance:(int)instanceId];
            if (cache) cache->resetMetrics();
            resolve(nil);
        } @catch (NSException *exception) {
            reject(@"RESET_METRICS_ERROR", exception.reason, nil);
        }
    });
}

RCT_EXPORT_METHOD(listAll:(double)instanceId
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject) {
    dispatch_async(MCBackgroundQueue(), ^{
        @try {
            auto* cache = [self cacheForInstance:(int)instanceId];
            if (!cache) {
                resolve(@[]);
                return;
            }
            auto entries = cache->listAll();
            if (entries.empty()) {
                resolve(@[]);
                return;
            }
            NSMutableArray *result = [NSMutableArray arrayWithCapacity:entries.size()];
            for (const auto& e : entries) {
                [result addObject:entryToDictWithChunks(cache, e)];
            }
            resolve([result copy]);
        } @catch (NSException *exception) {
            reject(@"LIST_ALL_ERROR", exception.reason, nil);
        }
    });
}

RCT_EXPORT_METHOD(readBytes:(double)instanceId
                  key:(NSString *)key
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject) {
    // Bridge fallback for `CachedMedia.data()/.text()/.json()` when the JSI
    // host fn isn't installed. Returns base64; JS decodes to ArrayBuffer.
    //
    // We mmap the complete cached file (zero-copy on the native side),
    // wrap it in NSData without copying, then ask Foundation to produce
    // the base64 string. The +33% string overhead is unavoidable on the
    // JSON bridge — see jsi-bridge.ts for the priority chain.
    dispatch_async(MCBackgroundQueue(), ^{
        @try {
            auto* cache = [self cacheForInstance:(int)instanceId];
            if (!cache) {
                reject(@"READ_BYTES_ERROR", @"Invalid instance", nil);
                return;
            }
            auto mapped = cache->mapFile(std::string(key.UTF8String));
            if (!mapped.has_value() || !mapped->valid()) {
                reject(@"READ_BYTES_NOT_FOUND",
                       [NSString stringWithFormat:@"No complete cached entry for key '%@'", key],
                       nil);
                return;
            }
            // NSData with `freeWhenDone:NO` — the MappedFile owns the
            // mmap and tears it down at scope exit; NSData borrows the
            // bytes for the duration of the base64 encode below.
            NSData *bytes = [[NSData alloc] initWithBytesNoCopy:(void *)mapped->data()
                                                         length:mapped->size()
                                                   freeWhenDone:NO];
            NSString *b64 = [bytes base64EncodedStringWithOptions:0];
            resolve(b64);
        } @catch (NSException *exception) {
            reject(@"READ_BYTES_ERROR", exception.reason, nil);
        }
    });
}

// ── Byte-range read + composite members (base64 bridge fallback) ─────
// These back the old-arch path of `cache.readRange` / `cache.composite(...)`.
// The new-arch zero-copy fast path is the JSI host fns installed by
// JSIReadBytesInstaller / the composite installers; JS prefers those and only
// falls through to these when the host fns aren't present.

RCT_EXPORT_METHOD(readRange:(double)instanceId
                  key:(NSString *)key
                  start:(double)start
                  end:(double)end
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject) {
    dispatch_async(MCBackgroundQueue(), ^{
        @try {
            auto* cache = [self cacheForInstance:(int)instanceId];
            if (!cache) {
                reject(@"READ_RANGE_ERROR", @"Invalid instance", nil);
                return;
            }
            // Canonical cross-mode read (spans segments in Segmented storage).
            // Resolves to "" when the slice isn't fully present — JS maps that
            // to `null` (no implicit network fetch; gap-fill via get({range})).
            auto buf = cache->readBlocking(std::string(key.UTF8String),
                                           (int64_t)start, (int64_t)end);
            if (!buf.has_value() || buf->empty()) {
                resolve(@"");
                return;
            }
            NSData *bytes = [[NSData alloc] initWithBytesNoCopy:(void *)buf->data()
                                                         length:buf->size()
                                                   freeWhenDone:NO];
            resolve([bytes base64EncodedStringWithOptions:0]);
        } @catch (NSException *exception) {
            reject(@"READ_RANGE_ERROR", exception.reason, nil);
        }
    });
}

RCT_EXPORT_METHOD(compositeWriteMember:(double)instanceId
                  parentKey:(NSString *)parentKey
                  memberId:(NSString *)memberId
                  dataBase64:(NSString *)dataBase64
                  ttlSec:(double)ttlSec
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject) {
    dispatch_async(MCBackgroundQueue(), ^{
        @try {
            auto* cache = [self cacheForInstance:(int)instanceId];
            if (!cache) {
                reject(@"COMPOSITE_ERROR", @"Invalid instance", nil);
                return;
            }
            NSData *bytes = [[NSData alloc] initWithBase64EncodedString:dataBase64
                                                                options:NSDataBase64DecodingIgnoreUnknownCharacters];
            if (!bytes) {
                reject(@"COMPOSITE_INVALID", @"data base64 decoding failed", nil);
                return;
            }
            cache->compositeStore().writeMember(
                std::string(parentKey.UTF8String),
                std::string(memberId.UTF8String),
                static_cast<const uint8_t*>(bytes.bytes),
                static_cast<size_t>(bytes.length),
                (int64_t)ttlSec);
            resolve([NSNull null]);
        } @catch (NSException *exception) {
            reject(@"COMPOSITE_ERROR", exception.reason, nil);
        }
    });
}

RCT_EXPORT_METHOD(compositeReadMember:(double)instanceId
                  parentKey:(NSString *)parentKey
                  memberId:(NSString *)memberId
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject) {
    dispatch_async(MCBackgroundQueue(), ^{
        @try {
            auto* cache = [self cacheForInstance:(int)instanceId];
            if (!cache) {
                reject(@"COMPOSITE_ERROR", @"Invalid instance", nil);
                return;
            }
            auto buf = cache->compositeStore().readMember(
                std::string(parentKey.UTF8String),
                std::string(memberId.UTF8String));
            if (!buf.has_value() || buf->empty()) {
                resolve(@"");
                return;
            }
            NSData *bytes = [[NSData alloc] initWithBytesNoCopy:(void *)buf->data()
                                                         length:buf->size()
                                                   freeWhenDone:NO];
            resolve([bytes base64EncodedStringWithOptions:0]);
        } @catch (NSException *exception) {
            reject(@"COMPOSITE_ERROR", exception.reason, nil);
        }
    });
}

RCT_EXPORT_METHOD(compositeHasMember:(double)instanceId
                  parentKey:(NSString *)parentKey
                  memberId:(NSString *)memberId
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject) {
    dispatch_async(MCBackgroundQueue(), ^{
        @try {
            auto* cache = [self cacheForInstance:(int)instanceId];
            if (!cache) {
                resolve(@(NO));
                return;
            }
            bool has = cache->compositeStore().hasMember(
                std::string(parentKey.UTF8String),
                std::string(memberId.UTF8String));
            resolve(@(has));
        } @catch (NSException *exception) {
            reject(@"COMPOSITE_ERROR", exception.reason, nil);
        }
    });
}

RCT_EXPORT_METHOD(compositeListMembers:(double)instanceId
                  parentKey:(NSString *)parentKey
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject) {
    dispatch_async(MCBackgroundQueue(), ^{
        @try {
            auto* cache = [self cacheForInstance:(int)instanceId];
            if (!cache) {
                resolve(@[]);
                return;
            }
            auto members = cache->compositeStore().listMembers(
                std::string(parentKey.UTF8String));
            NSMutableArray *out = [NSMutableArray arrayWithCapacity:members.size()];
            for (const auto& m : members) {
                [out addObject:@{
                    @"id": [NSString stringWithUTF8String:m.id.c_str()],
                    @"offset": @(m.offset),
                    @"length": @(m.len),
                    @"present": @(m.present),
                }];
            }
            resolve(out);
        } @catch (NSException *exception) {
            reject(@"COMPOSITE_ERROR", exception.reason, nil);
        }
    });
}

RCT_EXPORT_METHOD(compositeEvictMember:(double)instanceId
                  parentKey:(NSString *)parentKey
                  memberId:(NSString *)memberId
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject) {
    dispatch_async(MCBackgroundQueue(), ^{
        @try {
            auto* cache = [self cacheForInstance:(int)instanceId];
            if (!cache) {
                reject(@"COMPOSITE_ERROR", @"Invalid instance", nil);
                return;
            }
            cache->compositeStore().evictMember(
                std::string(parentKey.UTF8String),
                std::string(memberId.UTF8String));
            resolve([NSNull null]);
        } @catch (NSException *exception) {
            reject(@"COMPOSITE_ERROR", exception.reason, nil);
        }
    });
}

// ── Composite Layer-1 offset chunks ─────────────────────────────────
// Offset-addressed mirror of the web composite writeChunk/readChunk/ranges/
// evictChunk — operate directly on the parent key's RangeStore coverage.

RCT_EXPORT_METHOD(compositeWriteChunk:(double)instanceId
                  key:(NSString *)key
                  offset:(double)offset
                  dataBase64:(NSString *)dataBase64
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject) {
    dispatch_async(MCBackgroundQueue(), ^{
        @try {
            auto* cache = [self cacheForInstance:(int)instanceId];
            if (!cache) { reject(@"COMPOSITE_ERROR", @"Invalid instance", nil); return; }
            NSData *bytes = [[NSData alloc] initWithBase64EncodedString:dataBase64
                                                                options:NSDataBase64DecodingIgnoreUnknownCharacters];
            if (!bytes || bytes.length == 0 || offset < 0) {
                reject(@"COMPOSITE_INVALID", @"data base64 decoding failed / bad offset", nil);
                return;
            }
            std::string k(key.UTF8String);
            auto& store = cache->rangeStore();
            store.writeRange(k, (int64_t)offset,
                             static_cast<const uint8_t*>(bytes.bytes), bytes.length);
            store.persistIndex(k);
            resolve([NSNull null]);
        } @catch (NSException *exception) {
            reject(@"COMPOSITE_ERROR", exception.reason, nil);
        }
    });
}

RCT_EXPORT_METHOD(compositeReadChunk:(double)instanceId
                  key:(NSString *)key
                  offset:(double)offset
                  length:(double)length
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject) {
    dispatch_async(MCBackgroundQueue(), ^{
        @try {
            auto* cache = [self cacheForInstance:(int)instanceId];
            if (!cache || offset < 0 || length <= 0) { resolve(@""); return; }
            auto buf = cache->rangeStore().readRange(std::string(key.UTF8String),
                                                     (int64_t)offset, (int64_t)offset + (int64_t)length);
            if (!buf.has_value() || buf->empty()) { resolve(@""); return; }
            NSData *bytes = [[NSData alloc] initWithBytesNoCopy:(void *)buf->data()
                                                         length:buf->size()
                                                   freeWhenDone:NO];
            resolve([bytes base64EncodedStringWithOptions:0]);
        } @catch (NSException *exception) {
            reject(@"COMPOSITE_ERROR", exception.reason, nil);
        }
    });
}

RCT_EXPORT_METHOD(compositeGetRanges:(double)instanceId
                  key:(NSString *)key
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject) {
    dispatch_async(MCBackgroundQueue(), ^{
        @try {
            auto* cache = [self cacheForInstance:(int)instanceId];
            if (!cache) { resolve(@[]); return; }
            auto ranges = cache->getBufferedRanges(std::string(key.UTF8String));
            NSMutableArray *out = [NSMutableArray arrayWithCapacity:ranges.size() * 2];
            for (const auto& r : ranges) {
                [out addObject:@(r.start)];
                [out addObject:@(r.end)];
            }
            resolve(out);
        } @catch (NSException *exception) {
            reject(@"COMPOSITE_ERROR", exception.reason, nil);
        }
    });
}

RCT_EXPORT_METHOD(compositeEvictChunk:(double)instanceId
                  key:(NSString *)key
                  offset:(double)offset
                  length:(double)length
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject) {
    dispatch_async(MCBackgroundQueue(), ^{
        @try {
            auto* cache = [self cacheForInstance:(int)instanceId];
            if (!cache || offset < 0 || length <= 0) { resolve([NSNull null]); return; }
            std::string k(key.UTF8String);
            auto& store = cache->rangeStore();
            store.deleteRange(k, (int64_t)offset, (int64_t)offset + (int64_t)length);
            store.persistIndex(k);
            resolve([NSNull null]);
        } @catch (NSException *exception) {
            reject(@"COMPOSITE_ERROR", exception.reason, nil);
        }
    });
}

// ── Per-video member store ──────────────────────────────────────────

static mediacache::VideoMemberStore* videoStoreForId(int storeId) {
    std::lock_guard<std::mutex> lock(g_videoStoreMutex);
    auto it = g_videoStores.find(storeId);
    return it != g_videoStores.end() ? it->second.store.get() : nullptr;
}

// `(rangeStart, rangeEnd)` from JS → optional `MemberByteRange`. `rangeStart < 0`
// means "no range"; `rangeEnd` is exclusive (open-ended when < 0).
static std::optional<mediacache::MemberByteRange> memberRangeFromArgs(double rangeStart,
                                                                      double rangeEnd) {
    if (rangeStart < 0) return std::nullopt;
    mediacache::MemberByteRange r;
    r.start = (int64_t)rangeStart;
    r.hasEnd = rangeEnd >= 0;
    r.end = r.hasEnd ? (int64_t)rangeEnd : 0;
    return r;
}

RCT_EXPORT_METHOD(createVideoMemberStore:(double)instanceId
                  config:(NSDictionary *)config
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject) {
    int instId = (int)instanceId;
    dispatch_async(MCBackgroundQueue(), ^{
        @try {
            auto* cache = [self cacheForInstance:instId];
            if (!cache) {
                reject(@"VMS_ERROR", @"Invalid instance", nil);
                return;
            }

            mediacache::VideoMemberStoreConfig cfg;
            if (config[@"strategy"]) {
                cfg.strategy = static_cast<mediacache::CacheStrategy>([config[@"strategy"] intValue]);
            }
            if (config[@"manifestTtl"]) cfg.manifestTtl = [config[@"manifestTtl"] longLongValue];
            if (config[@"segmentTtl"]) cfg.segmentTtl = [config[@"segmentTtl"] longLongValue];
            if (config[@"keyTtl"]) cfg.keyTtl = [config[@"keyTtl"] longLongValue];
            if (config[@"includeQueryString"]) cfg.includeQueryString = [config[@"includeQueryString"] boolValue];
            if (config[@"segmentSize"]) cfg.segmentSize = [config[@"segmentSize"] longLongValue];
            if (config[@"format"] && ![config[@"format"] isKindOfClass:[NSNull class]]) {
                cfg.format = [config[@"format"] UTF8String];
            }
            NSString *storageMode = config[@"storageMode"];
            if ([storageMode isKindOfClass:[NSString class]]) {
                cfg.storageMode = [storageMode isEqualToString:@"segmented"]
                    ? mediacache::VideoStorageMode::Segmented
                    : mediacache::VideoStorageMode::Sparse;
            }
            NSArray *headerKeys = config[@"headerKeys"];
            NSArray *headerValues = config[@"headerValues"];
            if ([headerKeys isKindOfClass:[NSArray class]] && [headerValues isKindOfClass:[NSArray class]]) {
                NSUInteger n = MIN(headerKeys.count, headerValues.count);
                for (NSUInteger i = 0; i < n; i++) {
                    cfg.headers[std::string([headerKeys[i] UTF8String])] =
                        std::string([headerValues[i] UTF8String]);
                }
            }
            // Parent-entry request defaults (mirror the get() options bundle).
            if (config[@"ttl"]) {
                int64_t t = [config[@"ttl"] longLongValue];
                cfg.ttl = t > 0 ? t : -1;
            }
            NSArray *tags = config[@"tags"];
            if ([tags isKindOfClass:[NSArray class]]) {
                for (id tag in tags) {
                    if ([tag isKindOfClass:[NSString class]]) {
                        cfg.tags.emplace_back([tag UTF8String]);
                    }
                }
            }
            if (config[@"pinned"]) cfg.pinned = [config[@"pinned"] boolValue];
            if (config[@"priority"]) {
                int p = [config[@"priority"] intValue];
                if (p >= 0 && p <= 3) {
                    cfg.priority = static_cast<mediacache::DownloadPriority>(p);
                    cfg.prioritySet = true;
                }
            }
            if ([config[@"credentials"] isKindOfClass:[NSString class]]) {
                cfg.credentials = [config[@"credentials"] UTF8String];
            }
            if ([config[@"version"] isKindOfClass:[NSString class]]) {
                cfg.version = [config[@"version"] UTF8String];
            }
            if (config[@"ignoreServerHeaders"]) {
                cfg.ignoreServerHeadersTri =
                    [config[@"ignoreServerHeaders"] boolValue] ? 1 : -1;
            }
            NSString *vmsRetryJson = config[@"retryConfigJson"];
            if ([vmsRetryJson isKindOfClass:[NSString class]] && vmsRetryJson.length > 0) {
                mediacache::RetryPolicy merged = cache->retryPolicy();
                if (mediacache::parseRetryPolicyJson(
                        std::string_view([vmsRetryJson UTF8String], vmsRetryJson.length),
                        merged)) {
                    cfg.retry = merged;
                }
            }

            // Reserve the id BEFORE building the resolver so the round-trip
            // event can carry it (the resolver only fires after creation).
            int storeId;
            {
                std::lock_guard<std::mutex> lock(g_videoStoreMutex);
                storeId = g_nextVideoStoreId++;
            }

            if ([config[@"hasResolver"] boolValue]) {
                __weak MediaCacheModule *weakSelf = self;
                int capturedInstanceId = instId;
                cfg.resolveSignedUrl =
                    [weakSelf, capturedInstanceId, storeId](const std::string& key)
                        -> mediacache::SignedUrlResult {
                    auto pending = std::make_shared<PendingSignedUrl>();
                    int requestId;
                    {
                        std::lock_guard<std::mutex> lock(g_signedUrlMutex);
                        requestId = g_nextSignedUrlRequestId++;
                        g_pendingSignedUrls[requestId] = pending;
                    }
                    MediaCacheModule *strongSelf = weakSelf;
                    if (!strongSelf || !strongSelf->_hasListeners) {
                        std::lock_guard<std::mutex> lock(g_signedUrlMutex);
                        g_pendingSignedUrls.erase(requestId);
                        return mediacache::SignedUrlResult{key, 0};  // degrade: unsigned
                    }
                    [strongSelf sendEventWithName:@"MediaCacheSignedUrlRequest" body:@{
                        @"instanceId": @(capturedInstanceId),
                        @"storeId": @(storeId),
                        @"requestId": @(requestId),
                        @"key": [NSString stringWithUTF8String:key.c_str()],
                    }];
                    // Park the (concurrent-queue) fetch thread until JS replies.
                    // Bounded so a missing reply can't hang the fetch forever.
                    bool got;
                    {
                        std::unique_lock<std::mutex> lk(pending->mtx);
                        got = pending->cv.wait_for(lk, std::chrono::seconds(30),
                                                   [&] { return pending->done; });
                    }
                    mediacache::SignedUrlResult result{key, 0};
                    if (got && !pending->failed) {
                        result.url = pending->url;
                        result.expiresAt = pending->expiresAt;
                    }
                    {
                        std::lock_guard<std::mutex> lock(g_signedUrlMutex);
                        g_pendingSignedUrls.erase(requestId);
                    }
                    return result;
                };
            }

            auto store = cache->createVideoMemberStore(std::move(cfg));
            {
                std::lock_guard<std::mutex> lock(g_videoStoreMutex);
                g_videoStores[storeId] = VideoStoreEntry{std::move(store), instId};
            }
            resolve(@(storeId));
        } @catch (NSException *exception) {
            reject(@"VMS_ERROR", exception.reason, nil);
        }
    });
}

RCT_EXPORT_METHOD(destroyVideoMemberStore:(double)instanceId
                  storeId:(double)storeId
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject) {
    dispatch_async(MCBackgroundQueue(), ^{
        {
            std::lock_guard<std::mutex> lock(g_videoStoreMutex);
            g_videoStores.erase((int)storeId);
        }
        resolve([NSNull null]);
    });
}

RCT_EXPORT_METHOD(videoMemberNote:(double)instanceId
                  storeId:(double)storeId
                  url:(NSString *)url
                  isManifest:(BOOL)isManifest
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject) {
    dispatch_async(MCBackgroundQueue(), ^{
        @try {
            auto* store = videoStoreForId((int)storeId);
            if (!store) { reject(@"VMS_ERROR", @"Invalid store", nil); return; }
            store->note(std::string(url.UTF8String), isManifest);
            resolve([NSNull null]);
        } @catch (NSException *exception) {
            reject(@"VMS_ERROR", exception.reason, nil);
        }
    });
}

RCT_EXPORT_METHOD(videoMemberParentKey:(double)instanceId
                  storeId:(double)storeId
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject) {
    dispatch_async(MCBackgroundQueue(), ^{
        @try {
            auto* store = videoStoreForId((int)storeId);
            if (!store) { resolve(@""); return; }
            resolve([NSString stringWithUTF8String:store->parentKey().c_str()]);
        } @catch (NSException *exception) {
            reject(@"VMS_ERROR", exception.reason, nil);
        }
    });
}

RCT_EXPORT_METHOD(videoMemberMemberId:(double)instanceId
                  storeId:(double)storeId
                  url:(NSString *)url
                  rangeStart:(double)rangeStart
                  rangeEnd:(double)rangeEnd
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject) {
    dispatch_async(MCBackgroundQueue(), ^{
        @try {
            auto* store = videoStoreForId((int)storeId);
            if (!store) { resolve(@""); return; }
            auto mid = store->memberId(std::string(url.UTF8String),
                                       memberRangeFromArgs(rangeStart, rangeEnd));
            resolve([NSString stringWithUTF8String:mid.c_str()]);
        } @catch (NSException *exception) {
            reject(@"VMS_ERROR", exception.reason, nil);
        }
    });
}

RCT_EXPORT_METHOD(videoMemberRead:(double)instanceId
                  storeId:(double)storeId
                  url:(NSString *)url
                  rangeStart:(double)rangeStart
                  rangeEnd:(double)rangeEnd
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject) {
    dispatch_async(MCBackgroundQueue(), ^{
        @try {
            auto* store = videoStoreForId((int)storeId);
            if (!store) { resolve(@""); return; }
            auto buf = store->read(std::string(url.UTF8String),
                                   memberRangeFromArgs(rangeStart, rangeEnd));
            if (!buf.has_value() || buf->empty()) { resolve(@""); return; }
            NSData *bytes = [[NSData alloc] initWithBytesNoCopy:(void *)buf->data()
                                                         length:buf->size()
                                                   freeWhenDone:NO];
            resolve([bytes base64EncodedStringWithOptions:0]);
        } @catch (NSException *exception) {
            reject(@"VMS_ERROR", exception.reason, nil);
        }
    });
}

RCT_EXPORT_METHOD(videoMemberWrite:(double)instanceId
                  storeId:(double)storeId
                  url:(NSString *)url
                  dataBase64:(NSString *)dataBase64
                  kind:(double)kind
                  rangeStart:(double)rangeStart
                  rangeEnd:(double)rangeEnd
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject) {
    dispatch_async(MCBackgroundQueue(), ^{
        @try {
            auto* store = videoStoreForId((int)storeId);
            if (!store) { reject(@"VMS_ERROR", @"Invalid store", nil); return; }
            NSData *bytes = [[NSData alloc] initWithBase64EncodedString:dataBase64
                                                                options:NSDataBase64DecodingIgnoreUnknownCharacters];
            if (!bytes) { reject(@"VMS_INVALID", @"data base64 decoding failed", nil); return; }
            store->write(std::string(url.UTF8String),
                         static_cast<const uint8_t*>(bytes.bytes),
                         static_cast<size_t>(bytes.length),
                         static_cast<mediacache::MemberKind>((int)kind),
                         memberRangeFromArgs(rangeStart, rangeEnd));
            resolve([NSNull null]);
        } @catch (NSException *exception) {
            reject(@"VMS_ERROR", exception.reason, nil);
        }
    });
}

RCT_EXPORT_METHOD(videoMemberFetchThrough:(double)instanceId
                  storeId:(double)storeId
                  url:(NSString *)url
                  kind:(double)kind
                  rangeStart:(double)rangeStart
                  rangeEnd:(double)rangeEnd
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject) {
    // Concurrent queue: `fetchThrough` may park on the signed-URL resolver
    // round-trip, so it must NOT serialise behind other background work.
    dispatch_async(MCGetQueue(), ^{
        @try {
            auto* store = videoStoreForId((int)storeId);
            if (!store) { reject(@"VMS_ERROR", @"Invalid store", nil); return; }
            mediacache::MemberFetchOptions opts;
            opts.range = memberRangeFromArgs(rangeStart, rangeEnd);
            try {
                auto buf = store->fetchThrough(std::string(url.UTF8String),
                                               static_cast<mediacache::MemberKind>((int)kind),
                                               opts);
                if (buf.empty()) { resolve(@""); return; }
                NSData *bytes = [[NSData alloc] initWithBytesNoCopy:(void *)buf.data()
                                                             length:buf.size()
                                                       freeWhenDone:NO];
                resolve([bytes base64EncodedStringWithOptions:0]);
            } catch (const mediacache::MemberHttpError& e) {
                reject([NSString stringWithFormat:@"%d", e.status],
                       [NSString stringWithUTF8String:e.what()], nil);
            } catch (const std::exception& e) {
                reject(@"VMS_FETCH_ERROR", [NSString stringWithUTF8String:e.what()], nil);
            }
        } @catch (NSException *exception) {
            reject(@"VMS_ERROR", exception.reason, nil);
        }
    });
}

RCT_EXPORT_METHOD(videoMemberSignUrl:(double)instanceId
                  storeId:(double)storeId
                  url:(NSString *)url
                  forceRefresh:(BOOL)forceRefresh
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject) {
    // Concurrent queue: `signUrl` may park on the resolver round-trip too.
    dispatch_async(MCGetQueue(), ^{
        @try {
            auto* store = videoStoreForId((int)storeId);
            if (!store) { resolve(url); return; }
            auto signed_ = store->signUrl(std::string(url.UTF8String), forceRefresh);
            resolve([NSString stringWithUTF8String:signed_.c_str()]);
        } @catch (NSException *exception) {
            reject(@"VMS_ERROR", exception.reason, nil);
        }
    });
}

RCT_EXPORT_METHOD(videoMemberInvalidateSignedUrl:(double)instanceId
                  storeId:(double)storeId
                  url:(NSString *)url
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject) {
    dispatch_async(MCBackgroundQueue(), ^{
        @try {
            auto* store = videoStoreForId((int)storeId);
            if (store) store->invalidateSignedUrl(std::string(url.UTF8String));
            resolve([NSNull null]);
        } @catch (NSException *exception) {
            reject(@"VMS_ERROR", exception.reason, nil);
        }
    });
}

// Warm a SECTION of an HLS/DASH video into the store's composite entry — the
// native control-plane. Bytes never cross the bridge. Concurrent queue: the
// warm runs many network fetches (+ may park on the resolver).
RCT_EXPORT_METHOD(warmVideoSection:(double)instanceId
                  storeId:(double)storeId
                  manifestUrl:(NSString *)manifestUrl
                  fromSec:(double)fromSec
                  toSec:(double)toSec
                  variantPreference:(double)variantPreference
                  maxBitrate:(double)maxBitrate
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject) {
    int instId = (int)instanceId;
    dispatch_async(MCGetQueue(), ^{
        @try {
            auto* cache = [self cacheForInstance:instId];
            auto* store = videoStoreForId((int)storeId);
            if (!cache || !store) {
                reject(@"VMS_ERROR", @"Invalid instance/store", nil);
                return;
            }
            mediacache::MediaCache::VariantSelector sel;
            switch ((int)variantPreference) {
                case 1:
                    sel.preference =
                        mediacache::MediaCache::VariantPreference::Lowest;
                    break;
                case 2:
                    sel.preference =
                        mediacache::MediaCache::VariantPreference::BitrateCap;
                    sel.maxBitrate = (int64_t)maxBitrate;
                    break;
                default:
                    sel.preference =
                        mediacache::MediaCache::VariantPreference::Highest;
                    break;
            }
            auto r = cache->warmVideoSection(*store,
                                             std::string(manifestUrl.UTF8String),
                                             fromSec, toSec, sel);
            resolve(@{@"membersWarmed": @(r.membersWarmed),
                      @"membersFailed": @(r.membersFailed)});
        } @catch (NSException *exception) {
            reject(@"VMS_ERROR", exception.reason, nil);
        }
    });
}

// Signed-URL resolver replies — run inline (no queue) so they can never be
// serialised behind a parked `fetchThrough`/`signUrl`; they just signal the CV.
RCT_EXPORT_METHOD(resolveSignedUrlReply:(double)instanceId
                  requestId:(double)requestId
                  url:(NSString *)url
                  expiresAtMs:(double)expiresAtMs) {
    std::shared_ptr<PendingSignedUrl> pending;
    {
        std::lock_guard<std::mutex> lock(g_signedUrlMutex);
        auto it = g_pendingSignedUrls.find((int)requestId);
        if (it != g_pendingSignedUrls.end()) pending = it->second;
    }
    if (!pending) return;
    {
        std::lock_guard<std::mutex> lk(pending->mtx);
        pending->url = url ? std::string(url.UTF8String) : std::string();
        pending->expiresAt = (int64_t)expiresAtMs;
        pending->done = true;
    }
    pending->cv.notify_all();
}

RCT_EXPORT_METHOD(resolveSignedUrlReplyError:(double)instanceId
                  requestId:(double)requestId
                  message:(NSString *)message) {
    std::shared_ptr<PendingSignedUrl> pending;
    {
        std::lock_guard<std::mutex> lock(g_signedUrlMutex);
        auto it = g_pendingSignedUrls.find((int)requestId);
        if (it != g_pendingSignedUrls.end()) pending = it->second;
    }
    if (!pending) return;
    {
        std::lock_guard<std::mutex> lk(pending->mtx);
        pending->failed = true;
        pending->done = true;
    }
    pending->cv.notify_all();
}

RCT_EXPORT_METHOD(getEntry:(double)instanceId
                  key:(NSString *)key
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject) {
    dispatch_async(MCBackgroundQueue(), ^{
        @try {
            auto* cache = [self cacheForInstance:(int)instanceId];
            if (!cache) {
                resolve([NSNull null]);
                return;
            }
            auto opt = cache->getMetadata(std::string(key.UTF8String));
            if (!opt.has_value()) {
                resolve([NSNull null]);
                return;
            }
            resolve(entryToDictWithChunks(cache, *opt));
        } @catch (NSException *exception) {
            reject(@"GET_ENTRY_ERROR", exception.reason, nil);
        }
    });
}

RCT_EXPORT_METHOD(sync:(double)instanceId
                  removeOrphans:(BOOL)removeOrphans
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject) {
    dispatch_async(MCBackgroundQueue(), ^{
        @try {
            auto* cache = [self cacheForInstance:(int)instanceId];
            if (!cache) {
                resolve(@{});
                return;
            }
            auto r = cache->sync(removeOrphans);
            resolve(@{
                @"orphanedEntries": @((int)r.orphanedEntries.size()),
                @"orphanedFiles": @((int)r.orphanedFiles.size()),
                @"removedFiles": @(r.removedOrphanedFiles),
            });
        } @catch (NSException *exception) {
            reject(@"SYNC_ERROR", exception.reason, nil);
        }
    });
}

RCT_EXPORT_METHOD(cancelDownload:(double)instanceId
                  key:(NSString *)key
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject) {
    dispatch_async(MCBackgroundQueue(), ^{
        @try {
            auto* cache = [self cacheForInstance:(int)instanceId];
            if (cache) cache->cancelDownload(std::string(key.UTF8String));
            resolve(nil);
        } @catch (NSException *exception) {
            reject(@"CANCEL_DOWNLOAD_ERROR", exception.reason, nil);
        }
    });
}

// Reprioritise an in-flight download. Mirrors `MediaCache::setPriority`
// on the C++ side — the engine clamps `priority` into its valid
// `DownloadPriority` range so any out-of-range int is safe. Used by
// `Handle.setPriority(...)` from the JS side; no-op when the key
// has no in-flight download.
RCT_EXPORT_METHOD(setPriority:(double)instanceId
                  key:(NSString *)key
                  priority:(double)priority
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject) {
    dispatch_async(MCBackgroundQueue(), ^{
        @try {
            auto* cache = [self cacheForInstance:(int)instanceId];
            if (cache) {
                cache->setPriority(std::string(key.UTF8String),
                                   static_cast<mediacache::DownloadPriority>((int)priority));
            }
            resolve(nil);
        } @catch (NSException *exception) {
            reject(@"SET_PRIORITY_ERROR", exception.reason, nil);
        }
    });
}

// Resolve the cache key for `(url, options)` *without* dispatching a
// fetch. `options.cacheKey` (when set) wins; otherwise the URL is
// normalised, honouring `options.includeQueryString` (with the
// cache-level default as fallback). Lets the JS `Handle` install
// per-key listeners *before* calling `get()` so a fast cache-hit
// can't fire events between the two calls.
RCT_EXPORT_METHOD(resolveCacheKey:(double)instanceId
                  url:(NSString *)url
                  options:(NSDictionary *)options
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject) {
    dispatch_async(MCBackgroundQueue(), ^{
        @try {
            auto* cache = [self cacheForInstance:(int)instanceId];
            if (!cache) {
                resolve(url ?: @"");
                return;
            }
            // Reuse `optsFromDict` so the precedence rules (explicit
            // `cacheKey` wins, then URL normalisation honouring
            // `includeQueryString`, falling back to the cache-level
            // default) match `cache->get(...)` exactly.
            mediacache::GetOptions opts = optsFromDict(options, cache);
            std::string resolved = cache->resolveCacheKey(
                std::string(url.UTF8String), opts);
            resolve([NSString stringWithUTF8String:resolved.c_str()]);
        } @catch (NSException *exception) {
            reject(@"RESOLVE_CACHE_KEY_ERROR", exception.reason, nil);
        }
    });
}

RCT_EXPORT_METHOD(cancelAllDownloads:(double)instanceId
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject) {
    dispatch_async(MCBackgroundQueue(), ^{
        @try {
            auto* cache = [self cacheForInstance:(int)instanceId];
            if (cache) cache->cancelAllDownloads();
            resolve(nil);
        } @catch (NSException *exception) {
            reject(@"CANCEL_ALL_DOWNLOADS_ERROR", exception.reason, nil);
        }
    });
}

RCT_EXPORT_METHOD(createVideoSource:(double)instanceId
                  key:(NSString *)key
                  url:(NSString *)url
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject) {
    dispatch_async(MCBackgroundQueue(), ^{
        @try {
            auto* cache = [self cacheForInstance:(int)instanceId];
            if (!cache) {
                reject(@"VIDEO_SOURCE_ERROR", @"Invalid instance", nil);
                return;
            }
            auto r = cache->get(std::string(url.UTF8String));
            NSString *uri = [NSString stringWithUTF8String:r.uri.c_str()];
            NSMutableDictionary *result = [NSMutableDictionary dictionaryWithDictionary:@{@"uri": uri}];

            NSString *ext = uri.pathExtension.lowercaseString;
            if ([ext isEqualToString:@"mp4"] || [ext isEqualToString:@"m4v"]) {
                result[@"type"] = @"video/mp4";
            } else if ([ext isEqualToString:@"webm"]) {
                result[@"type"] = @"video/webm";
            }
            resolve([result copy]);
        } @catch (NSException *exception) {
            reject(@"VIDEO_SOURCE_ERROR", exception.reason, nil);
        }
    });
}

// --- Events ---

RCT_EXPORT_METHOD(on:(double)instanceId
                  eventType:(double)eventType
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject) {
    // IMPORTANT: listener registration runs SYNCHRONOUSLY on the RN method
    // queue (no `dispatch_async`). If we punted this to `MCBackgroundQueue`
    // it would race with `get()` calls on `MCGetQueue` (they're separate
    // queues — see MCGetQueue comment). A follower `get()` dispatched
    // immediately after a JS-side `backend.on(...)` could reach the C++
    // layer and emit `mediaRequested` / `cacheMiss` before the C++ event
    // callback was registered — silently dropping events. libmediacache's
    // `cache->on(...)` is an in-memory listener-map insert, cheap enough
    // to block the method queue on. This mirrors the same fix applied to
    // RN Android's `MediaCacheModule.on()`.
    @try {
        int instId = (int)instanceId;
        int typeInt = (int)eventType;
        auto* cache = [self cacheForInstance:instId];
        if (!cache) {
            reject(@"ON_ERROR", @"Invalid instance", nil);
            return;
        }

        // Decide under the lock whether we're the first subscriber for
        // this (instance, type) pair. Only the first subscriber installs
        // a C++-level callback; subsequent subscribers bump the refcount
        // and share it. This keeps every real C++ event to a single
        // `sendEventWithName:@"MediaCacheEvent"` regardless of how many
        // JS listeners are attached — the JS-side `NativeEventEmitter`
        // filter fans back out to each subscriber exactly once.
        int listenerId;
        bool needsRegister = false;
        {
            std::lock_guard<std::mutex> lock(g_listenerMutex);
            listenerId = g_nextListenerId++;
            auto& typeMap = g_sharedSubs[instId];
            auto it = typeMap.find(typeInt);
            if (it != typeMap.end()) {
                it->second.refCount++;
            } else {
                needsRegister = true;
            }
            g_listenerToSub[listenerId] = std::make_pair(instId, typeInt);
        }

        if (needsRegister) {
            __weak MediaCacheModule *weakSelf = self;
            int capturedInstanceId = instId;

            auto unsub = cache->on(static_cast<mediacache::EventType>(typeInt),
                [weakSelf, capturedInstanceId](const mediacache::CacheEvent& event) {
                    MediaCacheModule *strongSelf = weakSelf;
                    if (!strongSelf || !strongSelf->_hasListeners) return;
                    NSString *key = [NSString stringWithUTF8String:event.key.c_str()];
                    NSDictionary *body = @{
                        @"instanceId": @(capturedInstanceId),
                        @"type": @(static_cast<int>(event.type)),
                        @"key": key,
                        @"sizeBytes": @((double)event.sizeBytes),
                        @"percent": @(event.percent),
                        // `bytesReceived` and `totalBytes` are populated for
                        // `downloadProgress` events; zero on every other type
                        // (the C++ `CacheEvent` zero-initialises them, so it's
                        // safe to forward unconditionally). Carries the raw
                        // bytes so JS `Handle.on(...)` and the throttler can
                        // do byte-delta gating without a second round-trip.
                        @"bytesReceived": @((double)event.bytesReceived),
                        @"totalBytes": @((double)event.totalBytes),
                    };
                    [strongSelf sendEventWithName:@"MediaCacheEvent" body:body];
                });

            std::function<void()> losingRaceUnsub;
            {
                std::lock_guard<std::mutex> lock(g_listenerMutex);
                auto& typeMap = g_sharedSubs[instId];
                auto it = typeMap.find(typeInt);
                if (it == typeMap.end()) {
                    typeMap[typeInt] = SharedEventSub{std::move(unsub), 1};
                } else {
                    // Another thread beat us — bump the existing
                    // refcount instead and discard our fresh sub.
                    it->second.refCount++;
                    losingRaceUnsub = std::move(unsub);
                }
            }
            if (losingRaceUnsub) losingRaceUnsub();
        }

        if (!self->_listenerIds[@(instId)]) {
            self->_listenerIds[@(instId)] = [NSMutableArray new];
        }
        [self->_listenerIds[@(instId)] addObject:@(listenerId)];

        resolve(@(listenerId));
    } @catch (NSException *exception) {
        reject(@"ON_ERROR", exception.reason, nil);
    }
}

RCT_EXPORT_METHOD(removeListener:(double)instanceId id:(double)listenerId) {
    int lid = (int)listenerId;
    std::function<void()> unsubToCall;
    {
        std::lock_guard<std::mutex> lock(g_listenerMutex);
        auto lit = g_listenerToSub.find(lid);
        if (lit != g_listenerToSub.end()) {
            int instId = lit->second.first;
            int typeInt = lit->second.second;
            g_listenerToSub.erase(lit);

            auto instIt = g_sharedSubs.find(instId);
            if (instIt != g_sharedSubs.end()) {
                auto typeIt = instIt->second.find(typeInt);
                if (typeIt != instIt->second.end()) {
                    typeIt->second.refCount--;
                    if (typeIt->second.refCount <= 0) {
                        unsubToCall = std::move(typeIt->second.unsub);
                        instIt->second.erase(typeIt);
                    }
                }
            }
        }
    }
    // Invoke outside the lock: C++ unsub may take internal core locks.
    if (unsubToCall) unsubToCall();

    NSMutableArray *lids = _listenerIds[@((int)instanceId)];
    if (lids) {
        [lids removeObject:@(lid)];
    }
}

// --- Streaming sessions ---

RCT_EXPORT_METHOD(createStreamingSession:(double)instanceId
                  key:(NSString *)key
                  url:(NSString *)url
                  downloadMode:(double)downloadMode
                  cacheStrategy:(double)cacheStrategy
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject) {
    dispatch_async(MCBackgroundQueue(), ^{
        @try {
            int instId = (int)instanceId;
            auto* cache = [self cacheForInstance:instId];
            if (!cache) {
                reject(@"SESSION_ERROR", @"Invalid instance", nil);
                return;
            }

            mediacache::StreamingConfig sc;
            sc.downloadMode = static_cast<mediacache::DownloadMode>((int)downloadMode);
            sc.cacheStrategy = static_cast<mediacache::CacheStrategy>((int)cacheStrategy);

            auto session = cache->createStreamingSession(
                std::string(key.UTF8String), std::string(url.UTF8String), sc);

            int sessionId = self->_nextSessionId++;
            self->_sessions[@(instId)][@(sessionId)] = [NSValue valueWithPointer:new std::shared_ptr<mediacache::StreamingSession>(session)];
            resolve(@(sessionId));
        } @catch (NSException *exception) {
            reject(@"SESSION_ERROR", exception.reason, nil);
        }
    });
}

// Streaming with the full per-request option bundle. `options` carries the same
// serialized fields as `get()` (strategy/ttl/tags/headers/credentials/priority/
// retry/...) plus an optional `evictionGranularity` ("chunk" | "video"). Makes
// the streamed video a first-class cache entry. Signed-URL resolution runs in
// JS (the resolved URL is passed as `url`), matching the `get()` path.
RCT_EXPORT_METHOD(createStreamingSessionWithOptions:(double)instanceId
                  key:(NSString *)key
                  url:(NSString *)url
                  downloadMode:(double)downloadMode
                  options:(NSDictionary *)options
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject) {
    dispatch_async(MCBackgroundQueue(), ^{
        @try {
            int instId = (int)instanceId;
            auto* cache = [self cacheForInstance:instId];
            if (!cache) {
                reject(@"SESSION_ERROR", @"Invalid instance", nil);
                return;
            }

            mediacache::StreamingConfig sc;
            sc.downloadMode = static_cast<mediacache::DownloadMode>((int)downloadMode);
            sc.requestOptions = optsFromDict(options, cache);
            // TS always serializes a resolved `strategy` for streaming, so
            // `strategySet` is normally true; fall back to CacheFirst otherwise.
            sc.cacheStrategy = sc.requestOptions.strategySet
                ? sc.requestOptions.strategy
                : mediacache::CacheStrategy::CacheFirst;

            NSString *eg = options[@"evictionGranularity"];
            if ([eg isKindOfClass:[NSString class]] && eg.length > 0) {
                sc.evictionGranularity = eg.UTF8String;
            }

            NSNumber *pb = options[@"prefetchBytes"];
            if ([pb isKindOfClass:[NSNumber class]]) sc.prefetchBytes = pb.longLongValue;
            NSNumber *ps = options[@"prefetchSeconds"];
            if ([ps isKindOfClass:[NSNumber class]]) sc.prefetchSeconds = ps.longLongValue;
            NSString *vsm = options[@"videoStorageMode"];
            if ([vsm isKindOfClass:[NSString class]] && vsm.length > 0)
                sc.videoStorageMode = vsm.UTF8String;
            NSNumber *fas = options[@"fetchAheadSeconds"];
            if ([fas isKindOfClass:[NSNumber class]] && fas.longLongValue > 0)
                sc.prefetchWindowMs = fas.longLongValue * 1000;

            auto session = cache->createStreamingSession(
                std::string(key.UTF8String), std::string(url.UTF8String), sc);

            int sessionId = self->_nextSessionId++;
            self->_sessions[@(instId)][@(sessionId)] = [NSValue valueWithPointer:new std::shared_ptr<mediacache::StreamingSession>(session)];
            resolve(@(sessionId));
        } @catch (NSException *exception) {
            reject(@"SESSION_ERROR", exception.reason, nil);
        }
    });
}

RCT_EXPORT_METHOD(prefetchStream:(double)instanceId
                  key:(NSString *)key
                  url:(NSString *)url
                  bytes:(double)bytes
                  seconds:(double)seconds
                  options:(NSDictionary *)options
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject) {
    dispatch_async(MCBackgroundQueue(), ^{
        @try {
            int instId = (int)instanceId;
            auto* cache = [self cacheForInstance:instId];
            if (!cache) {
                reject(@"PREFETCH_STREAM_ERROR", @"Invalid instance", nil);
                return;
            }

            mediacache::StreamingConfig sc;
            sc.downloadMode = mediacache::DownloadMode::Progressive;  // feed warm
            sc.requestOptions = optsFromDict(options, cache);
            sc.cacheStrategy = sc.requestOptions.strategySet
                ? sc.requestOptions.strategy
                : mediacache::CacheStrategy::CacheFirst;

            NSString *eg = options[@"evictionGranularity"];
            if ([eg isKindOfClass:[NSString class]] && eg.length > 0) {
                sc.evictionGranularity = eg.UTF8String;
            }
            NSNumber *pb = options[@"prefetchBytes"];
            if ([pb isKindOfClass:[NSNumber class]]) sc.prefetchBytes = pb.longLongValue;
            NSNumber *ps = options[@"prefetchSeconds"];
            if ([ps isKindOfClass:[NSNumber class]]) sc.prefetchSeconds = ps.longLongValue;
            NSString *vsm = options[@"videoStorageMode"];
            if ([vsm isKindOfClass:[NSString class]] && vsm.length > 0)
                sc.videoStorageMode = vsm.UTF8String;
            NSNumber *fas = options[@"fetchAheadSeconds"];
            if ([fas isKindOfClass:[NSNumber class]] && fas.longLongValue > 0)
                sc.prefetchWindowMs = fas.longLongValue * 1000;

            cache->prefetchStream(std::string(key.UTF8String), std::string(url.UTF8String),
                                  (int64_t)bytes, (int64_t)seconds, sc);
            resolve(nil);
        } @catch (NSException *exception) {
            reject(@"PREFETCH_STREAM_ERROR", exception.reason, nil);
        }
    });
}

RCT_EXPORT_METHOD(destroyStreamingSession:(double)instanceId
                  sessionId:(double)sessionId
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject) {
    dispatch_async(MCBackgroundQueue(), ^{
        @try {
            NSValue *val = self->_sessions[@((int)instanceId)][@((int)sessionId)];
            if (val) {
                auto* ptr = (std::shared_ptr<mediacache::StreamingSession>*)[val pointerValue];
                delete ptr;
                [self->_sessions[@((int)instanceId)] removeObjectForKey:@((int)sessionId)];
            }
            resolve(nil);
        } @catch (NSException *exception) {
            reject(@"DESTROY_SESSION_ERROR", exception.reason, nil);
        }
    });
}

RCT_EXPORT_METHOD(getBufferedRanges:(double)instanceId
                  key:(NSString *)key
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject) {
    dispatch_async(MCBackgroundQueue(), ^{
        @try {
            auto* cache = [self cacheForInstance:(int)instanceId];
            if (!cache) {
                resolve(@[]);
                return;
            }
            auto ranges = cache->getBufferedRanges(std::string(key.UTF8String));
            NSMutableArray *result = [NSMutableArray arrayWithCapacity:ranges.size()];
            for (const auto& r : ranges) {
                [result addObject:@{
                    @"start": @((double)r.start),
                    @"end": @((double)r.end),
                }];
            }
            resolve([result copy]);
        } @catch (NSException *exception) {
            reject(@"BUFFERED_RANGES_ERROR", exception.reason, nil);
        }
    });
}

RCT_EXPORT_METHOD(getTotalSize:(double)instanceId
                  key:(NSString *)key
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject) {
    dispatch_async(MCBackgroundQueue(), ^{
        @try {
            auto* cache = [self cacheForInstance:(int)instanceId];
            if (!cache) {
                resolve(@(-1));
                return;
            }
            auto opt = cache->getMetadata(std::string(key.UTF8String));
            if (!opt.has_value()) {
                resolve(@(-1));
                return;
            }
            resolve(@((double)opt->totalSize));
        } @catch (NSException *exception) {
            reject(@"TOTAL_SIZE_ERROR", exception.reason, nil);
        }
    });
}

RCT_EXPORT_METHOD(requestRange:(double)instanceId sessionId:(double)sessionId start:(double)start end:(double)end) {
    NSValue *val = _sessions[@((int)instanceId)][@((int)sessionId)];
    if (val) {
        auto* ptr = (std::shared_ptr<mediacache::StreamingSession>*)[val pointerValue];
        (*ptr)->requestRange((int64_t)start, (int64_t)end);
    }
}

RCT_EXPORT_METHOD(sessionPlayerIdle:(double)instanceId sessionId:(double)sessionId) {
    NSValue *val = _sessions[@((int)instanceId)][@((int)sessionId)];
    if (val) {
        auto* ptr = (std::shared_ptr<mediacache::StreamingSession>*)[val pointerValue];
        (*ptr)->playerIdle();
    }
}

#ifdef RCT_NEW_ARCH_ENABLED
- (std::shared_ptr<facebook::react::TurboModule>)getTurboModule:(const facebook::react::ObjCTurboModule::InitParams &)params {
    // Eagerly install the JSI fast-path on the JS thread via the
    // CallInvoker. This is the only mechanism that works in **bridgeless**
    // new arch — `self.bridge` is nil there, so the blocking-sync
    // `installJSI()` would return @NO, but `params.jsInvoker` is always
    // present in TurboModules (`std::shared_ptr<CallInvoker>`), and its
    // `invokeAsync(CallFunc&&)` overload (`CallFunc = void(jsi::Runtime&)`)
    // delivers a live runtime reference on the JS thread.
    //
    // `getTurboModule:` is called the first time JS reads the module via
    // `TurboModuleRegistry.get('MediaCache')`, well before any user code
    // hits a body method. The lambda below is queued as a regular JS-thread
    // task; it runs at the next JS yield (typically before the `await` on
    // `cache.get(...)` resolves), so by the time `media.data()` reaches
    // `readCachedBytes`, `globalThis.__mc_readBytes` is in place and the
    // base64 bridge fallback (Tier 2) is bypassed. On new arch *with*
    // bridge, this runs in addition to (and is idempotent with) the
    // synchronous `installJSI()` path.
    __weak MediaCacheModule *weakSelf = self;
    params.jsInvoker->invokeAsync([weakSelf](facebook::jsi::Runtime& rt) {
        MediaCacheModule *strongSelf = weakSelf;
        if (!strongSelf || strongSelf->_jsiInstalled) return;
        @try {
            mediacache::rn::installReadBytesBinding(rt);
            mediacache::rn::installWriteBytesBinding(rt);
            mediacache::rn::installIndexBinding(rt);
            mediacache::rn::installCompositeBindings(rt);
            strongSelf->_jsiInstalled = YES;
        } @catch (NSException *) {
            // Swallow — JS will fall back to the Tier-2 native bridge
            // (`readBytes` / `put` returning + accepting base64) on
            // the next body-method or put call.
        }
    });
    return std::make_shared<facebook::react::NativeMediaCacheSpecJSI>(params);
}
#endif

@end
