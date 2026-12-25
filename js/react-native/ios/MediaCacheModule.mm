#import <React/RCTBridgeModule.h>
#import <React/RCTEventEmitter.h>
#import <React/RCTLog.h>
#include <CMediaCache/mediacache/media_cache.h>
#include <CMediaCache/mediacache/video_member_store.h>
#include <CMediaCache/mediacache/eviction_policy.h>
#include <CMediaCache/mediacache/cache_plugin.h>
#include <CMediaCache/mediacache/connectivity_observer.h>
#include <CMediaCache/mediacache/retry_policy_json.h>
#include <CMediaCache/mediacache/negative_cache_json.h>
#include <CMediaCache/URLSessionPlatformHttp.h>
// MediaCacheKit's @objc facade (MCKitCache). The SDK owns each native cache; the
// module stores the facade and borrows its `cppHandle` for the JSI fast path,
// imperative C++ calls, and the player view. Generated ObjC header for the Swift
// SDK (the podspec already depends on MediaCacheKit).
//
// AVFoundation and MCNativeCache.h must be imported textually *before* the
// generated Swift header: this pod builds with Clang modules disabled
// (C++/folly interop), so the Swift header's own `@import` lines (guarded by
// __has_feature(objc_modules)) are compiled out, leaving
// `AVAssetResourceLoaderDelegate` and `MCLogHandler` undeclared.
#import <AVFoundation/AVFoundation.h>
#import <CMediaCache/MCNativeCache.h>
#import <CMediaCache/MCPaths.h>
#import <MediaCacheKit/MediaCacheKit-Swift.h>
#include <jsi/jsi.h>
#include "JSIReadBytesInstaller.h"
#include "JSIWriteBytesInstaller.h"
#include "JSIIndexInstaller.h"
#include "JSICompositeInstaller.h"
#include "JSIHeldBodyInstaller.h"
#include "MediaCacheInstanceRegistry.h"
#include <cmath>
#include <memory>
#include <optional>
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
// `jsi::Runtime *` under the hood) - declaring it via a category keeps
// us version-portable and avoids a private-header dependency.
@interface RCTBridge (MediaCachePrivateRuntime)
- (void *)runtime;
@end

static mediacache::InvalidationMode MCInvalidationMode(BOOL soft) {
    return soft ? mediacache::InvalidationMode::Soft : mediacache::InvalidationMode::Hard;
}

static dispatch_queue_t MCBackgroundQueue(void) {
    static dispatch_queue_t queue;
    static dispatch_once_t onceToken;
    dispatch_once(&onceToken, ^{
        queue = dispatch_queue_create("dev.mediacache.reactnative.bg",
                                      DISPATCH_QUEUE_SERIAL);
    });
    return queue;
}

// Concurrent lanes for the calls that block inside libmediacache. We can't make
// the general MCBackgroundQueue concurrent without auditing every handler on it
// (create/destroy/listener registration have ordering requirements), but `get()`
// is the one method that MUST support K parallel calls racing into
// libmediacache's leader gate to satisfy the §P1.5g contract ("deduplicate work,
// not observability"). A serial queue here would cause follower callers to arrive
// after the leader has already written to cache, so they'd observe `cacheHit`
// instead of `cacheMiss` - which broke e2e-rn-ios until this separation.
// libmediacache is internally thread-safe (the Swift MediaCacheKit, Flutter iOS,
// and Capacitor iOS bindings all call `cache->get(...)` from concurrent queues).
//
// Concurrent, but not unlimited. A private `DISPATCH_QUEUE_CONCURRENT` queue is
// private in name only: its threads come out of the process-wide libdispatch
// pool, so an unbounded width lets this module park an unbounded number of the
// host app's worker threads - and a `get()` parks for as long as the download it
// is waiting on, a wait that since refcounted cancellation is no longer cut short
// by the caller giving up.
// `NSOperationQueue` rather than a dispatch queue for one reason: operations past
// `maxConcurrentOperationCount` wait in the queue's own list and hold no thread,
// which a semaphore inside a dispatched block could not do.
//
// Two lanes rather than one, because a long `warmVideoSection` must not be able
// to fill the lane `get()` needs, and a burst of `get()`s must not stall
// playback's control plane. MediaCacheKit's `NativeCallQueue` splits them the
// same way.

// `get()`, `put()`, `installFile()`. Wide enough that parallel callers still race
// into the leader gate - §P1.5g uses K=5, comfortably under the floor of 8 - and
// far enough below the ~64 threads libdispatch will hand out that the app keeps
// most of them.
static NSOperationQueue* MCGetLane(void) {
    static NSOperationQueue* lane;
    static dispatch_once_t onceToken;
    dispatch_once(&onceToken, ^{
        lane = [NSOperationQueue new];
        lane.name = @"dev.mediacache.reactnative.get";
        NSInteger cores = (NSInteger)NSProcessInfo.processInfo.activeProcessorCount;
        lane.maxConcurrentOperationCount = MIN(MAX(cores * 4, 8), 32);
        lane.qualityOfService = NSQualityOfServiceUserInitiated;
    });
    return lane;
}

// The video-store control plane (`videoMemberFetchThrough`, `videoMemberSignUrl`,
// `warmVideoSection`), which parks on signed-URL resolver round-trips and on long
// warms. Narrower on purpose: one player's control plane never needs more, so the
// two ceilings together stay a modest share of the pool.
static NSOperationQueue* MCVideoLane(void) {
    static NSOperationQueue* lane;
    static dispatch_once_t onceToken;
    dispatch_once(&onceToken, ^{
        lane = [NSOperationQueue new];
        lane.name = @"dev.mediacache.reactnative.video";
        lane.maxConcurrentOperationCount = 8;
        lane.qualityOfService = NSQualityOfServiceUserInitiated;
    });
    return lane;
}

static NSDictionary* statsToDict(const mediacache::MediaCache::CacheStats& s) {
    return @{
        @"totalSizeBytes": @(s.totalSizeBytes),
        @"maxSizeBytes": @(s.maxSizeBytes),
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
        @"suppressedRequests": @(m.suppressedRequests),
        @"activeFailures": @(m.activeFailures),
    };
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

// A missing key, a null, or an unrecognised word all read as "not specified".
// That is distinct from an explicit `whole`: only the latter refuses chunk
// eviction, where an unset shape is promoted to honour it.
static std::optional<mediacache::VideoShape> videoShapeFromWire(id value) {
    if (![value isKindOfClass:[NSString class]]) return std::nullopt;
    if ([value isEqualToString:@"whole"]) return mediacache::VideoShape::Whole;
    if ([value isEqualToString:@"chunk"]) return mediacache::VideoShape::Chunk;
    return std::nullopt;
}

// Build the JS-facing `requestDefaults` sub-dict from a C++ `CacheEntry`.
// Mirrors the Android Kotlin `entryToMap` block and the Swift `_entryFromObj`
// path - same keys, same omit-when-unset semantics. `refetchable` is
// derived from the entry having a non-empty stored URL (chunk entries
// inherit their parent's URL, so we surface it for them too).
static NSDictionary* requestDefaultsDict(const mediacache::CacheEntry& e) {
    NSMutableDictionary *rd = [NSMutableDictionary dictionary];
    if (!e.strategy.empty()) rd[@"strategy"] = [NSString stringWithUTF8String:e.strategy.c_str()];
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
    // Sent as an object, not the JSON string the C ABI keeps it as, so JS
    // receives the same `RetryConfig` shape it passes in. Uses the one shared
    // serializer in retry_policy_json.cpp.
    if (e.retry.has_value()) {
        std::string js = mediacache::retryPolicyToJsonString(*e.retry);
        NSData *data = [NSData dataWithBytes:js.data() length:js.size()];
        id parsed = [NSJSONSerialization JSONObjectWithData:data options:0 error:nil];
        if ([parsed isKindOfClass:[NSDictionary class]]) rd[@"retry"] = parsed;
    }
    rd[@"refetchable"] = @(!e.url.empty());
    return [rd copy];
}

// Tags live on the entry, not in the requestDefaults envelope: an item carries
// them regardless of what request shape created it.
static NSArray<NSString *>* tagsArray(const mediacache::CacheEntry& e) {
    NSMutableArray<NSString *> *tags = [NSMutableArray arrayWithCapacity:e.tags.size()];
    for (const auto& t : e.tags) [tags addObject:[NSString stringWithUTF8String:t.c_str()]];
    return [tags copy];
}

static NSDictionary* entryToDict(const mediacache::CacheEntry& e) {
    NSMutableDictionary *dict = [NSMutableDictionary dictionaryWithDictionary:@{
        @"cacheKey": [NSString stringWithUTF8String:e.cacheKey.c_str()],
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
        dict[@"videoEvictionMode"] = [NSString stringWithUTF8String:e.evictionGranularity.c_str()];
    }
    if (!e.filename.empty()) dict[@"filename"] = [NSString stringWithUTF8String:e.filename.c_str()];
    dict[@"tags"] = tagsArray(e);
    dict[@"requestDefaults"] = requestDefaultsDict(e);
    return [dict copy];
}

static NSDictionary* entryToDictWithChunks(mediacache::MediaCache* cache, const mediacache::CacheEntry& e) {
    NSMutableDictionary *dict = [NSMutableDictionary dictionaryWithDictionary:@{
        @"cacheKey": [NSString stringWithUTF8String:e.cacheKey.c_str()],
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
        auto chunks = cache->listChunks(e.cacheKey);
        dict[@"cachedChunkCount"] = @((int)chunks.size());
        if (e.totalSize > 0 && e.chunkType == "progressive") {
            // The entry records the unit its bytes were actually laid out in;
            // a whole-stored video has none, so fall back to the default.
            int64_t chunkSize = e.segmentSize > 0 ? e.segmentSize : 4 * 1024 * 1024;
            dict[@"chunkCount"] = @((int)((e.totalSize + chunkSize - 1) / chunkSize));
        } else {
            dict[@"chunkCount"] = @((int)chunks.size());
        }
        dict[@"videoEvictionMode"] = [NSString stringWithUTF8String:e.evictionGranularity.c_str()];
    } else {
        dict[@"chunkCount"] = @(0);
        dict[@"cachedChunkCount"] = @(0);
    }
    if (!e.filename.empty()) dict[@"filename"] = [NSString stringWithUTF8String:e.filename.c_str()];
    dict[@"tags"] = tagsArray(e);
    dict[@"requestDefaults"] = requestDefaultsDict(e);
    return [dict copy];
}

// Shared marshaller for `mediacache::GetOptions` from the JS bridge's
// NSDictionary. Used by both `get()` (network/refetch path) and `put()`
// (last-write-wins persistence into the entry's `requestDefaults`).
//
// Honours the same tristate / sentinel conventions the C-API uses:
//   - a present `strategy` key becomes an explicit type, and `prioritySet`
//     flags priority, so the resolver can distinguish "JS did not set this"
//     from "JS set it to default".
//   - `ignoreServerHeadersTri` / `includeQueryString` map `undefined` to
//     `-1` so the 3-tier merge falls through to entry/cache config.
//
// Per-request retry overrides are shallow-merged onto the cache-level
// policy so any field the caller omits keeps the cache default - same
// rule the C-API and Android JNI follow.
// TTLs get their own reader: absent and JS `null` both mean "not specified",
// while 0 is the real value "expire immediately", so neither a nil check nor a
// truthiness check is enough on its own. Any other negative folds to unset.
static inline int64_t ttlFromDict(NSDictionary *dict, NSString *key) {
    id val = dict[key];
    if (!val || val == [NSNull null]) return mediacache::kTtlUnset;
    int64_t sec = [val longLongValue];
    return sec >= 0 ? sec : mediacache::kTtlUnset;
}

// `timeouts: {connectMs, stallMs}`. A missing or non-positive field stays unset
// and inherits the cache-level value inside the core.
static mediacache::TransportTimeouts timeoutsFromDict(NSDictionary *dict) {
    mediacache::TransportTimeouts t;
    NSDictionary *src = dict[@"timeouts"];
    if (![src isKindOfClass:[NSDictionary class]]) return t;
    id connect = src[@"connectMs"];
    if ([connect isKindOfClass:[NSNumber class]] && [connect longLongValue] > 0)
        t.connectMs = [connect longLongValue];
    id stall = src[@"stallMs"];
    if ([stall isKindOfClass:[NSNumber class]] && [stall longLongValue] > 0)
        t.stallMs = [stall longLongValue];
    return t;
}

// `strategy` as the JS layer sends it: a type string, or `{type, ...options}`.
// Anything else leaves both outputs alone. JS numbers arrive as doubles; an
// integral one is kept as an int, as the JSON config parser would read it.
static void strategyFromWire(id value, std::string& type, mediacache::ScalarConfig& config) {
    if ([value isKindOfClass:[NSString class]]) {
        type = [value UTF8String];
        return;
    }
    if (![value isKindOfClass:[NSDictionary class]]) return;
    NSDictionary *descriptor = value;
    if (![descriptor[@"type"] isKindOfClass:[NSString class]]) return;
    type = [descriptor[@"type"] UTF8String];
    for (NSString *key in descriptor) {
        if ([key isEqualToString:@"type"]) continue;
        id v = descriptor[key];
        if ([v isKindOfClass:[NSString class]]) {
            config[key.UTF8String] = std::string([v UTF8String]);
        } else if (v == (id)kCFBooleanTrue || v == (id)kCFBooleanFalse) {
            config[key.UTF8String] = (bool)[v boolValue];
        } else if ([v isKindOfClass:[NSNumber class]]) {
            double n = [v doubleValue];
            if (std::trunc(n) == n && std::fabs(n) < 9.0e15) {
                config[key.UTF8String] = (int64_t)n;
            } else {
                config[key.UTF8String] = n;
            }
        }
    }
}

static mediacache::GetOptions optsFromDict(NSDictionary *options, mediacache::MediaCache *cache) {
    mediacache::GetOptions opts;
    if (!options || (id)options == [NSNull null]) return opts;

    strategyFromWire(options[@"strategy"], opts.strategy, opts.strategyConfig);
    opts.ttl = ttlFromDict(options, @"ttl");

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

    // Byte-range slice get → C++ GetOptions.fromBytes/toBytes (end EXCLUSIVE;
    // `-1` sentinel = unset, matching the cross-platform `range` mapping). Both
    // must be present to take effect.
    if (options[@"fromBytes"] && options[@"toBytes"]) {
        opts.fromBytes = [options[@"fromBytes"] longLongValue];
        opts.toBytes = [options[@"toBytes"] longLongValue];
    }

    // Seconds window (progressive-MP4 slice get) → C++ GetOptions.fromSeconds/
    // toSeconds. Honoured only when no byte range is given; the C++ core
    // resolves it against the moov. Both must be present to take effect.
    if (options[@"fromSeconds"] && options[@"toSeconds"]) {
        opts.fromSeconds = [options[@"fromSeconds"] doubleValue];
        opts.toSeconds = [options[@"toSeconds"] doubleValue];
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
    opts.timeouts = timeoutsFromDict(options);
    id maxInMemory = options[@"maxInMemoryBodyBytes"];
    if ([maxInMemory isKindOfClass:[NSNumber class]]) {
        opts.maxInMemoryBodyBytes = [maxInMemory longLongValue];
    }

    {
        NSString *negJson = options[@"negativeCacheJson"];
        if ([negJson isKindOfClass:[NSString class]] && negJson.length > 0) {
            mediacache::NegativeCachePolicy merged =
                cache ? cache->negativeCachePolicy() : mediacache::NegativeCachePolicy{};
            if (mediacache::parseNegativeCachePolicyJson(
                    std::string_view([negJson UTF8String], negJson.length),
                    merged)) {
                opts.negativeCache = merged;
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
    // Identity of the JS handle behind this fetch, so its `cancel()` withdraws
    // one caller instead of stopping a download sibling handles are still
    // waiting for. Absent ⇒ 0 ⇒ no identity.
    id requestId = options[@"requestId"];
    if ([requestId isKindOfClass:[NSNumber class]]) {
        opts.requestId = [requestId unsignedLongLongValue];
    }

    return opts;
}

// Delegated to MediaCacheKit so that React Native, Capacitor and Flutter cannot
// drift. They already had: this resolved `files` to `Library/Files`, which is
// not a directory iOS has - invented here, and working only because creating it
// succeeded. `Library/Application Support` is the actual counterpart of
// Android's private files directory, and the SDK also excludes both persistent
// locations from backup, which nothing did before.
static NSString* resolveBasePath(NSString *name, NSString *location) {
    return [MCPaths resolveBasePathWithLocation:location name:name];
}

// One C++ `on(...)` subscription is installed per (instanceId, eventType) and
// reference-counted across all JS-side subscribers. Without refcounting, each
// JS-side `on()` call would install its own C++ callback, and every real C++
// event would be emitted K times to the RN bridge (K = JS subscribers to that
// type) - every JS handler would then fire K times per real event.
struct SharedEventSub {
    std::function<void()> unsub;
    int refCount;
};
static std::mutex g_listenerMutex;
static int g_nextListenerId = 1;
// instanceId -> (subKey -> shared sub), where subKey names an event type for a
// cache-wide subscription and an (event type, cache key) pair for a per-key
// one. Both kinds refcount and tear down through the same code.
static std::unordered_map<int, std::unordered_map<std::string, SharedEventSub>> g_sharedSubs;
// listenerId -> (instanceId, subKey) so removeListener can find its shared sub
static std::unordered_map<int, std::pair<int, std::string>> g_listenerToSub;

// `cacheKey == nil` means "every key". The separator is a unit separator so it
// cannot collide with a cache key's own characters.
static std::string subKeyFor(int eventType, NSString *cacheKey) {
    if (cacheKey == nil) return std::to_string(eventType);
    return std::to_string(eventType) + "\x1f" + std::string(cacheKey.UTF8String);
}

// ── Per-video member stores (stateful native handles) ──
// One owning map across the module; each handle borrows a cache and MUST be
// released (destroyVideoMemberStore / cache teardown) before its cache.
// Shared ownership: a call on the video lane keeps its store alive when JS
// destroys the handle mid-fetch, and the store is freed when that call returns.
struct VideoStoreEntry {
    std::shared_ptr<mediacache::VideoMemberStore> store;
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

// The two RCTBlobManager methods we use, declared here so the pod needs no
// React-RCTBlob dependency; the module is looked up by name at runtime.
@protocol MCBlobStore <NSObject>
- (NSString *)store:(NSData *)data;
- (void)remove:(NSString *)blobId;
@end

// Bodies with no file (network-only, or stored by an adapter that keeps no
// files) handed to JS, by the token `get` returned as `heldBody`.
// Each is also in RN's blob store, so its `blob:` src loads in <Image>.
// Static rather than per-module: the JSI keepers that release them can outlive
// the module (runtime teardown runs their destructors).
namespace {
struct MCHeldBody {
    int instanceId;
    std::string cacheKey;
    std::shared_ptr<const std::vector<uint8_t>> bytes;
    NSString *blobId;
    __weak id<MCBlobStore> blobStore;
};
std::mutex g_heldBodiesMutex;
std::unordered_map<std::string, MCHeldBody> g_heldBodies;
}

static void MCDropBlob(const MCHeldBody& held) {
    if (held.blobId) [held.blobStore remove:held.blobId];
}

static void MCReleaseHeldBody(const std::string& token) {
    MCHeldBody held;
    {
        std::lock_guard<std::mutex> lock(g_heldBodiesMutex);
        auto it = g_heldBodies.find(token);
        if (it == g_heldBodies.end()) return;
        held = std::move(it->second);
        g_heldBodies.erase(it);
    }
    MCDropBlob(held);
}

// Every body `instanceId` handed out for `cacheKey`, or for any key when `cacheKey` is null.
static void MCReleaseHeldBodies(int instanceId, const std::string* cacheKey) {
    std::vector<MCHeldBody> released;
    {
        std::lock_guard<std::mutex> lock(g_heldBodiesMutex);
        for (auto it = g_heldBodies.begin(); it != g_heldBodies.end();) {
            if (it->second.instanceId == instanceId && (!cacheKey || it->second.cacheKey == *cacheKey)) {
                released.push_back(std::move(it->second));
                it = g_heldBodies.erase(it);
            } else {
                ++it;
            }
        }
    }
    for (const auto& held : released) MCDropBlob(held);
}

static std::shared_ptr<const std::vector<uint8_t>> MCHeldBodyBytes(const std::string& token) {
    std::lock_guard<std::mutex> lock(g_heldBodiesMutex);
    auto it = g_heldBodies.find(token);
    return it == g_heldBodies.end() ? nullptr : it->second.bytes;
}

// The body of a whole-file result whose storage adapter keeps no file (SQLite,
// an encrypting store), read through the cache so it can be held like a
// network-only one. Null for a result with a file, a ranged result (a window,
// not the body), or a body over `maxInMemoryBodyBytes`; `data()` then reads
// it through `readBytes` instead.
static std::shared_ptr<const std::vector<uint8_t>> MCStoredBodyWithoutFile(
    mediacache::MediaCache* cache, const mediacache::GetResult& r,
    const mediacache::GetOptions& opts) {
    bool ranged = opts.fromBytes >= 0 || opts.fromSeconds >= 0;
    if (!r.uri.empty() || ranged) return nullptr;
    int64_t size = cache->getTotalSize(r.cacheKey);
    if (size < 0 || size > cache->maxInMemoryBodyBytes(opts)) return nullptr;
    if (size == 0) return std::make_shared<const std::vector<uint8_t>>();
    auto bytes = cache->readBlocking(r.cacheKey, 0, size, std::chrono::milliseconds(0));
    if (!bytes || static_cast<int64_t>(bytes->size()) != size) return nullptr;
    return std::make_shared<const std::vector<uint8_t>>(std::move(*bytes));
}

static std::shared_ptr<mediacache::rn::HeldBodyHooks> MCHeldBodyHooks() {
    static auto hooks = [] {
        auto h = std::make_shared<mediacache::rn::HeldBodyHooks>();
        h->read = [](const std::string& token) -> std::optional<std::vector<uint8_t>> {
            auto bytes = MCHeldBodyBytes(token);
            if (!bytes) return std::nullopt;
            return *bytes;
        };
        h->release = MCReleaseHeldBody;
        return h;
    }();
    return hooks;
}

static void MCInstallJSIBindings(facebook::jsi::Runtime& runtime) {
    mediacache::rn::installReadBytesBinding(runtime);
    // The write-bytes binding mirrors the read fast path: callers
    // get zero-copy `cache.put(url, ArrayBuffer, ...)` without
    // base64-over-bridge. Cache lookups go through
    // `InstanceRegistry`, populated from `create:`/`destroyInstance:`.
    mediacache::rn::installWriteBytesBinding(runtime);
    // Zero-copy index access (`globalThis.__mc_index`). Reads the
    // same C++ metadata index the SDK holds, via the registry -
    // lets `createBackendCacheStore` skip the JS-side mirror.
    mediacache::rn::installIndexBinding(runtime);
    // Zero-copy byte-range read + composite member read/write
    // (`__mc_readRange` / `__mc_composite*`) - fast path for
    // `cache.readRange` and `cache.composite(...)`.
    mediacache::rn::installCompositeBindings(runtime);
    // Network-only bodies: read, and release when JS collects the result.
    mediacache::rn::installHeldBodyBindings(runtime, MCHeldBodyHooks());
}

@interface MediaCacheModule : RCTEventEmitter <RCTBridgeModule>
// Borrowed raw handle for the player view's progressive path / cache-progress poll.
+ (mediacache::MediaCache*)sharedCacheForInstanceId:(int)instanceId;
// The SDK facade for the player view's MediaCacheKit-backed asset creation
// (progressive + HLS). Stable identity - safe for the refcounted HLS proxy.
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
// CallInvoker - this method just returns @NO and JS re-checks
// `globalThis.__mc_readBytes` at body-method call time, by which point
// the async install has run.
RCT_EXPORT_BLOCKING_SYNCHRONOUS_METHOD(installJSI) {
    if (_jsiInstalled) return @YES;

    @try {
        RCTBridge *bridge = self.bridge;
        if (bridge == nil) return @NO;
        void *rawRuntime = [bridge runtime];
        if (rawRuntime == nullptr) return @NO;

        MCInstallJSIBindings(*(facebook::jsi::Runtime *)rawRuntime);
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
    MCReleaseHeldBodies(instanceId, nullptr);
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
    // cache is destroyed - they borrow the cache's storage + HTTP client.
    {
        std::vector<std::shared_ptr<mediacache::VideoMemberStore>> released;
        std::lock_guard<std::mutex> lock(g_videoStoreMutex);
        for (auto it = g_videoStores.begin(); it != g_videoStores.end();) {
            if (it->second.instanceId == instanceId) {
                released.push_back(std::move(it->second.store));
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
        [kit unregisterRangeDataSources];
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
            NSString *name = config[@"name"] ?: MCDefaultCacheName;
            NSString *location = config[@"location"] ?: @"cache";
            NSString *basePath = config[@"basePath"];
            if (!basePath || [basePath isKindOfClass:[NSNull class]]) {
                basePath = resolveBasePath(name, location);
            }

            // SDK-owns-AND-creates model (Android parity, purest form): the
            // module no longer hand-builds a `MediaCacheConfig` in ObjC++. It
            // forwards the JS config (already a JSON-shaped dict) - with the
            // resolved basePath injected - to MediaCacheKit, which parses it via
            // the single shared C++ parser (`parseMediaCacheConfigJson`), creates
            // the platform HTTP client + connectivity observer, and OWNS the C++
            // cache. Every consumer (JSI fast path, imperative calls, player)
            // borrows `kit.cppHandle`. The cache-level signed-URL resolver was
            // never set here (RN signs per VideoMemberStore), so pass nil.
            NSMutableDictionary *cfgDict = [config mutableCopy];
            cfgDict[@"basePath"] = basePath;
            NSError *jsonErr = nil;
            NSData *jsonData = [NSJSONSerialization dataWithJSONObject:cfgDict
                                                              options:0
                                                                error:&jsonErr];
            if (!jsonData) {
                reject(@"CREATE_ERROR",
                       jsonErr.localizedDescription ?: @"config is not JSON-serializable", nil);
                return;
            }
            NSString *configJSON = [[NSString alloc] initWithData:jsonData
                                                         encoding:NSUTF8StringEncoding];

            MCKitCache *kit = [[MCKitCache alloc] initWithConfigJSON:configJSON];
            if (!kit) {
                reject(@"CREATE_ERROR", @"invalid cache config", nil);
                return;
            }
            int instanceId = self->_nextInstanceId++;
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
            mediacache::rn::InstanceRegistry::registerCache(
                instanceId, (mediacache::MediaCache*)[kit cppHandle]);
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
                 cacheKey:(NSString *)cacheKey
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject) {
    dispatch_async(MCBackgroundQueue(), ^{
        @try {
            auto* cache = [self cacheForInstance:(int)instanceId];
            if (!cache) {
                resolve(@(NO));
                return;
            }
            resolve(@(cache->has(std::string(cacheKey.UTF8String))));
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
    // Intentionally on the CONCURRENT get-lane (not the serial
    // MCBackgroundQueue). See `MCGetLane()` comment: K parallel `get()`
    // calls from JS must actually race at the C++ layer to satisfy §P1.5g
    // ("deduplicate work, not observability"). A serial queue here would
    // serialise followers behind the leader → follower callers would
    // observe `cacheHit` instead of `cacheMiss`.
    [MCGetLane() addOperationWithBlock:^{
        @try {
            mediacache::GetOptions opts = optsFromDict(options, cache);
            auto r = cache->get(std::string(url.UTF8String), opts);

            // The C++ core reports failures on `GetResult.error` (download
            // failure, cache-only miss, range fetch failure). Reject with the
            // real cause - aligns the RN promise with the JS core's rejection
            // contract ("response or throw").
            if (!r.error.empty()) {
                NSString *msg = [NSString stringWithUTF8String:r.error.c_str()];
                BOOL isMiss = [msg hasPrefix:@"cache-only"];
                reject(isMiss ? @"CACHE_ONLY_MISS" : @"GET_FAILED", msg, nil);
            } else if (r.body) {
                resolve([self holdBody:r.body result:r instanceId:(int)instanceId]);
            } else if (r.uri.empty() && !r.fromCache && r.sizeBytes == 0) {
                // Soft miss (no error) - e.g. an unresolvable seconds-range window.
                resolve([NSNull null]);
            } else if (auto stored = MCStoredBodyWithoutFile(cache, r, opts)) {
                resolve([self holdBody:stored result:r instanceId:(int)instanceId]);
            } else {
                resolve(@{
                    @"src": [NSString stringWithUTF8String:r.uri.c_str()],
                    @"fromCache": @(r.fromCache),
                    @"sizeBytes": @(r.sizeBytes),
                    @"cacheKey": [NSString stringWithUTF8String:r.cacheKey.c_str()],
                });
            }
        } @catch (NSException *exception) {
            reject(@"CACHE_ERROR", exception.reason, nil);
        }
    }];
}

// A result with no file: the body goes into RN's blob store, so `src` is a
// `blob:` URL <Image> loads, and into the held table until JS releases it.
// Without a blob store `src` is empty and `data()` still works.
- (NSDictionary *)holdBody:(std::shared_ptr<const std::vector<uint8_t>>)owner
                    result:(const mediacache::GetResult&)r
                instanceId:(int)instanceId {
    NSData *bytes = owner->empty()
        ? [NSData data]
        : [[NSData alloc] initWithBytesNoCopy:const_cast<uint8_t *>(owner->data())
                                       length:owner->size()
                                  deallocator:^(void *, NSUInteger) { (void)owner; }];
    id<MCBlobStore> blobStore = [self.moduleRegistry moduleForName:"BlobModule"];
    if (![blobStore respondsToSelector:@selector(store:)]) blobStore = nil;
    NSString *blobId = [blobStore store:bytes];
    NSString *token = [NSUUID UUID].UUIDString;
    {
        std::lock_guard<std::mutex> lock(g_heldBodiesMutex);
        g_heldBodies[std::string(token.UTF8String)] = MCHeldBody{instanceId, r.cacheKey, owner, blobId, blobStore};
    }
    NSString *src = blobId
        ? [NSString stringWithFormat:@"blob:%@?offset=0&size=%lu", blobId, (unsigned long)bytes.length]
        : @"";
    return @{
        @"src": src,
        @"fromCache": @(r.fromCache),
        @"sizeBytes": @(r.sizeBytes),
        @"cacheKey": [NSString stringWithUTF8String:r.cacheKey.c_str()],
        @"heldBody": token,
    };
}

RCT_EXPORT_METHOD(readHeldBody:(NSString *)token
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject) {
    auto bytes = MCHeldBodyBytes(std::string(token.UTF8String));
    if (!bytes) {
        reject(@"BODY_RELEASED", [NSString stringWithFormat:@"body was released: %@", token], nil);
        return;
    }
    NSData *data = [[NSData alloc] initWithBytesNoCopy:const_cast<uint8_t *>(bytes->data())
                                                length:bytes->size()
                                          freeWhenDone:NO];
    resolve([data base64EncodedStringWithOptions:0]);
}

// Both release on the JS thread, before the call returns: a `data()` right
// after one reads through `__mc_readHeldBody` on that thread, and must find
// the body gone.
RCT_EXPORT_BLOCKING_SYNCHRONOUS_METHOD(releaseHeldBody:(NSString *)token) {
    MCReleaseHeldBody(std::string(token.UTF8String));
    return @YES;
}

RCT_EXPORT_BLOCKING_SYNCHRONOUS_METHOD(releaseHeldBodies:(double)instanceId cacheKey:(NSString *)cacheKey) {
    std::string k(cacheKey.UTF8String);
    MCReleaseHeldBodies((int)instanceId, &k);
    return @YES;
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
    // Same `MCGetLane` rationale as `get()` - `put()` shares the leader
    // gate (a leader put can fan a single fetch out to multiple followers
    // arriving via concurrent JS calls) and we want followers to actually
    // race the leader at the C++ layer rather than serialise behind it.
    [MCGetLane() addOperationWithBlock:^{
        @try {
            // URL nullability matches the cross-SDK `put(url|null, ...)`
            // contract: null/empty means "key-only entry" - no refetch URL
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
            std::string resolvedCacheKey = cache->put(
                urlStr,
                static_cast<const uint8_t*>(bytes.bytes),
                static_cast<size_t>(bytes.length),
                opts);
            if (resolvedCacheKey.empty()) {
                reject(@"PUT_FAILED", @"put() returned empty key", nil);
                return;
            }
            resolve([NSString stringWithUTF8String:resolvedCacheKey.c_str()]);
        } @catch (NSException *exception) {
            reject(@"PUT_ERROR", exception.reason, nil);
        }
    }];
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
    // Same `MCGetLane` rationale as `put` - file install also wants to
    // race against any in-flight leader fetch / put for the same key.
    [MCGetLane() addOperationWithBlock:^{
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
            std::string resolvedCacheKey = cache->putFromPath(urlStr, srcStr, opts, move ? true : false);
            if (resolvedCacheKey.empty()) {
                reject(@"PUT_FAILED",
                       @"putFromPath() failed (source missing/unreadable, "
                        "inside cache tree, or write error)", nil);
                return;
            }
            resolve([NSString stringWithUTF8String:resolvedCacheKey.c_str()]);
        } @catch (NSException *exception) {
            reject(@"PUT_ERROR", exception.reason, nil);
        }
    }];
}

RCT_EXPORT_METHOD(invalidate:(double)instanceId
                 cacheKey:(NSString *)cacheKey
                     soft:(BOOL)soft
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject) {
    dispatch_async(MCBackgroundQueue(), ^{
        @try {
            auto* cache = [self cacheForInstance:(int)instanceId];
            if (cache) cache->invalidate(std::string(cacheKey.UTF8String), MCInvalidationMode(soft));
            resolve(nil);
        } @catch (NSException *exception) {
            reject(@"INVALIDATE_ERROR", exception.reason, nil);
        }
    });
}

// On the get lane rather than MCBackgroundQueue: it blocks for as long as the
// fetch it may start, and a call for a key already downloading has to reach
// the core's leader gate to join that download.
RCT_EXPORT_METHOD(revalidate:(double)instanceId
                    cacheKey:(NSString *)cacheKey
                       force:(BOOL)force
                     resolve:(RCTPromiseResolveBlock)resolve
                      reject:(RCTPromiseRejectBlock)reject) {
    auto* cache = [self cacheForInstance:(int)instanceId];
    if (!cache) {
        reject(@"CACHE_ERROR", @"Invalid instance", nil);
        return;
    }
    std::string key(cacheKey.UTF8String);
    [MCGetLane() addOperationWithBlock:^{
        @try {
            mediacache::RevalidateOptions opts;
            opts.force = force;
            auto r = cache->revalidate(key, opts);
            NSMutableDictionary *out = [@{
                @"status": @(mediacache::revalidateStatusName(r.status)),
                @"cacheKey": [NSString stringWithUTF8String:r.cacheKey.c_str()],
            } mutableCopy];
            if (r.status == mediacache::RevalidateStatus::Failed) {
                out[@"error"] = [NSString stringWithUTF8String:r.error.c_str()];
            }
            if (!r.errorCode.empty()) out[@"errorCode"] = [NSString stringWithUTF8String:r.errorCode.c_str()];
            if (!r.reason.empty()) out[@"reason"] = [NSString stringWithUTF8String:r.reason.c_str()];
            resolve(out);
        } @catch (NSException *exception) {
            reject(@"REVALIDATE_ERROR", exception.reason, nil);
        }
    }];
}

RCT_EXPORT_METHOD(pin:(double)instanceId
                 cacheKey:(NSString *)cacheKey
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
            cache->pin(std::string(cacheKey.UTF8String));
            resolve(nil);
        } @catch (NSException *exception) {
            reject(@"PIN_ERROR", exception.reason, nil);
        }
    });
}

RCT_EXPORT_METHOD(unpin:(double)instanceId
                 cacheKey:(NSString *)cacheKey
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
            cache->unpin(std::string(cacheKey.UTF8String));
            resolve(nil);
        } @catch (NSException *exception) {
            reject(@"UNPIN_ERROR", exception.reason, nil);
        }
    });
}

RCT_EXPORT_METHOD(flushIndex:(double)instanceId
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
            cache->flushIndex();
            resolve(nil);
        } @catch (NSException *exception) {
            reject(@"FLUSH_INDEX_ERROR", exception.reason, nil);
        }
    });
}

RCT_EXPORT_METHOD(checkStoragePressure:(double)instanceId
                  deviceFreeBytes:(double)deviceFreeBytes
                  signalled:(BOOL)signalled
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
            // Negative = delegate the free-space probe to the installed
            // provider (volumeAvailableCapacityForImportantUsage).
            int64_t evicted = cache->checkStoragePressure(
                (int64_t)deviceFreeBytes, signalled == YES);
            resolve(@((double)evicted));
        } @catch (NSException *exception) {
            reject(@"STORAGE_PRESSURE_ERROR", exception.reason, nil);
        }
    });
}

RCT_EXPORT_METHOD(setVideoEvictionMode:(double)instanceId
              cacheKey:(NSString *)cacheKey
                  mode:(NSString *)mode
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject) {
    dispatch_async(MCBackgroundQueue(), ^{
        @try {
            auto* cache = [self cacheForInstance:(int)instanceId];
            if (!cache) {
                reject(@"ERR_NOT_FOUND", @"Instance not found", nil);
                return;
            }
            auto shape = videoShapeFromWire(mode);
            if (!shape) {
                reject(@"ERR_SET_VIDEO_EVICTION_MODE",
                       [NSString stringWithFormat:@"unknown video eviction mode \"%@\"", mode], nil);
                return;
            }
            resolve(@(cache->setVideoEvictionMode(std::string(cacheKey.UTF8String), *shape)));
        } @catch (NSException *exception) {
            reject(@"ERR_SET_VIDEO_EVICTION_MODE", exception.reason, nil);
        }
    });
}

RCT_EXPORT_METHOD(listChunks:(double)instanceId
                 cacheKey:(NSString *)cacheKey
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject) {
    dispatch_async(MCBackgroundQueue(), ^{
        @try {
            auto* cache = [self cacheForInstance:(int)instanceId];
            if (!cache) {
                reject(@"ERR_NOT_FOUND", @"Instance not found", nil);
                return;
            }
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
            resolve(arr);
        } @catch (NSException *exception) {
            reject(@"ERR_LIST_CHUNKS", exception.reason, nil);
        }
    });
}

RCT_EXPORT_METHOD(invalidateMany:(double)instanceId
                  cacheKeys:(NSArray *)cacheKeys
                       soft:(BOOL)soft
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject) {
    dispatch_async(MCBackgroundQueue(), ^{
        @try {
            auto* cache = [self cacheForInstance:(int)instanceId];
            if (!cache) {
                resolve(@(0));
                return;
            }
            std::vector<std::string> list;
            list.reserve(cacheKeys.count);
            for (id cacheKey in cacheKeys) {
                if ([cacheKey isKindOfClass:[NSString class]]) list.emplace_back([cacheKey UTF8String]);
            }
            resolve(@(cache->invalidateMany(list, MCInvalidationMode(soft))));
        } @catch (NSException *exception) {
            reject(@"INVALIDATE_MANY_ERROR", exception.reason, nil);
        }
    });
}

RCT_EXPORT_METHOD(invalidateByTag:(double)instanceId
                  tag:(NSString *)tag
                 soft:(BOOL)soft
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject) {
    dispatch_async(MCBackgroundQueue(), ^{
        @try {
            auto* cache = [self cacheForInstance:(int)instanceId];
            if (!cache) {
                resolve(@(0));
                return;
            }
            resolve(@(cache->invalidateByTag(std::string(tag.UTF8String), MCInvalidationMode(soft))));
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
                 cacheKey:(NSString *)cacheKey
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject) {
    // Bridge fallback for `CachedMedia.data()/.text()/.json()` when the JSI
    // host fn isn't installed. Returns base64; JS decodes to ArrayBuffer.
    //
    // We mmap the complete cached file (zero-copy on the native side),
    // wrap it in NSData without copying, then ask Foundation to produce
    // the base64 string. The +33% string overhead is unavoidable on the
    // JSON bridge - see jsi-bridge.ts for the priority chain.
    dispatch_async(MCBackgroundQueue(), ^{
        @try {
            auto* cache = [self cacheForInstance:(int)instanceId];
            if (!cache) {
                reject(@"READ_BYTES_ERROR", @"Invalid instance", nil);
                return;
            }
            std::string k(cacheKey.UTF8String);
            auto mapped = cache->mapFile(k);
            if (!mapped.has_value() || !mapped->valid()) {
                // No file: an adapter that keeps none stores the body anyway,
                // so read it through the cache.
                int64_t size = cache->getTotalSize(k);
                std::optional<std::vector<uint8_t>> stored;
                if (size > 0) stored = cache->readBlocking(k, 0, size, std::chrono::milliseconds(0));
                if (stored && static_cast<int64_t>(stored->size()) == size) {
                    NSData *bytes = [[NSData alloc] initWithBytesNoCopy:stored->data()
                                                                 length:stored->size()
                                                           freeWhenDone:NO];
                    resolve([bytes base64EncodedStringWithOptions:0]);
                    return;
                }
                reject(@"READ_BYTES_NOT_FOUND",
                       [NSString stringWithFormat:@"No complete cached entry for key '%@'", cacheKey],
                       nil);
                return;
            }
            // NSData with `freeWhenDone:NO` - the MappedFile owns the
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
// --- range-source data source (alpha-video, alpha-video-gpu) ---

RCT_EXPORT_METHOD(registerRangeDataSource:(double)instanceId
                  name:(NSString *)name
                  downloadMode:(NSString *)downloadMode
                  optionsJson:(NSString *)optionsJson
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject) {
    dispatch_async(MCBackgroundQueue(), ^{
        MCKitCache *kit = self->_instances[@((int)instanceId)];
        if (!kit) {
            reject(@"RANGE_DATA_SOURCE_ERROR", @"Invalid instance", nil);
            return;
        }
        BOOL registered = [kit registerRangeDataSourceWithName:name downloadMode:downloadMode optionsJSON:optionsJson];
        resolve(@(registered));
    });
}

RCT_EXPORT_METHOD(unregisterRangeDataSource:(double)instanceId
                  name:(NSString *)name
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject) {
    dispatch_async(MCBackgroundQueue(), ^{
        [self->_instances[@((int)instanceId)] unregisterRangeDataSourceWithName:name];
        resolve(nil);
    });
}

// These back the old-arch path of `cache.readRange` / `cache.composite(...)`.
// The new-arch zero-copy fast path is the JSI host fns installed by
// JSIReadBytesInstaller / the composite installers; JS prefers those and only
// falls through to these when the host fns aren't present.

RCT_EXPORT_METHOD(readRange:(double)instanceId
               cacheKey:(NSString *)cacheKey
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
            // Resolves to "" when the slice isn't fully present - JS maps that
            // to `null` (no implicit network fetch; gap-fill via get({range})).
            auto buf = cache->readBlocking(std::string(cacheKey.UTF8String),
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
            parentCacheKey:(NSString *)parentCacheKey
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
                std::string(parentCacheKey.UTF8String),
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
            parentCacheKey:(NSString *)parentCacheKey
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
                std::string(parentCacheKey.UTF8String),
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
            parentCacheKey:(NSString *)parentCacheKey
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
                std::string(parentCacheKey.UTF8String),
                std::string(memberId.UTF8String));
            resolve(@(has));
        } @catch (NSException *exception) {
            reject(@"COMPOSITE_ERROR", exception.reason, nil);
        }
    });
}

RCT_EXPORT_METHOD(compositeListMembers:(double)instanceId
           parentCacheKey:(NSString *)parentCacheKey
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
                std::string(parentCacheKey.UTF8String));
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
            parentCacheKey:(NSString *)parentCacheKey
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
                std::string(parentCacheKey.UTF8String),
                std::string(memberId.UTF8String));
            resolve([NSNull null]);
        } @catch (NSException *exception) {
            reject(@"COMPOSITE_ERROR", exception.reason, nil);
        }
    });
}

// ── Composite Layer-1 offset chunks ─────────────────────────────────
// Offset-addressed mirror of the web composite writeChunk/readChunk/ranges/
// evictChunk - operate directly on the parent key's RangeStore coverage.

RCT_EXPORT_METHOD(compositeWriteChunk:(double)instanceId
                cacheKey:(NSString *)cacheKey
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
            std::string k(cacheKey.UTF8String);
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
                cacheKey:(NSString *)cacheKey
                  offset:(double)offset
                  length:(double)length
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject) {
    dispatch_async(MCBackgroundQueue(), ^{
        @try {
            auto* cache = [self cacheForInstance:(int)instanceId];
            if (!cache || offset < 0 || length <= 0) { resolve(@""); return; }
            auto buf = cache->rangeStore().readRange(std::string(cacheKey.UTF8String),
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
                 cacheKey:(NSString *)cacheKey
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject) {
    dispatch_async(MCBackgroundQueue(), ^{
        @try {
            auto* cache = [self cacheForInstance:(int)instanceId];
            if (!cache) { resolve(@[]); return; }
            auto ranges = cache->getBufferedRanges(std::string(cacheKey.UTF8String));
            NSMutableArray *out = [NSMutableArray arrayWithCapacity:ranges.size() * 2];
            for (const auto& r : ranges) {
                [out addObject:@(r.fromBytes)];
                [out addObject:@(r.toBytes)];
            }
            resolve(out);
        } @catch (NSException *exception) {
            reject(@"COMPOSITE_ERROR", exception.reason, nil);
        }
    });
}

RCT_EXPORT_METHOD(compositeEvictChunk:(double)instanceId
                cacheKey:(NSString *)cacheKey
                  offset:(double)offset
                  length:(double)length
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject) {
    dispatch_async(MCBackgroundQueue(), ^{
        @try {
            auto* cache = [self cacheForInstance:(int)instanceId];
            if (!cache || offset < 0 || length <= 0) { resolve([NSNull null]); return; }
            std::string k(cacheKey.UTF8String);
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

static std::shared_ptr<mediacache::VideoMemberStore> videoStoreForId(int storeId) {
    std::lock_guard<std::mutex> lock(g_videoStoreMutex);
    auto it = g_videoStores.find(storeId);
    return it != g_videoStores.end() ? it->second.store : nullptr;
}

// `(fromBytes, toBytes)` from JS → optional `MemberByteRange`. `fromBytes < 0`
// means "no range"; `toBytes` is exclusive (open-ended when < 0).
static std::optional<mediacache::MemberByteRange> memberRangeFromArgs(double fromBytes,
                                                                      double toBytes) {
    if (fromBytes < 0) return std::nullopt;
    mediacache::MemberByteRange r;
    r.fromBytes = (int64_t)fromBytes;
    r.hasToBytes = toBytes >= 0;
    r.toBytes = r.hasToBytes ? (int64_t)toBytes : 0;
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
            // Members follow the type's streaming behaviour; its options don't reach them.
            mediacache::ScalarConfig unusedStrategyConfig;
            strategyFromWire(config[@"strategy"], cfg.strategy, unusedStrategyConfig);
            cfg.manifestTtl = ttlFromDict(config, @"manifestTtl");
            cfg.segmentTtl = ttlFromDict(config, @"segmentTtl");
            cfg.keyTtl = ttlFromDict(config, @"keyTtl");
            if (config[@"includeQueryString"]) cfg.includeQueryString = [config[@"includeQueryString"] boolValue];
            NSString *vmsCacheKey = config[@"cacheKey"];
            if ([vmsCacheKey isKindOfClass:[NSString class]] && vmsCacheKey.length > 0) {
                cfg.cacheKey = vmsCacheKey.UTF8String;
            }
            if (config[@"chunkSizeBytes"]) cfg.segmentSize = [config[@"chunkSizeBytes"] longLongValue];
            if (config[@"format"] && ![config[@"format"] isKindOfClass:[NSNull class]]) {
                cfg.format = [config[@"format"] UTF8String];
            }
            // Adaptive members arrive as separate objects at manifest-defined
            // sizes, so the parent is always chunk-stored and only the eviction
            // unit is a choice here.
            cfg.storageMode = mediacache::VideoStorageMode::Segmented;
            cfg.videoEvictionMode = videoShapeFromWire(config[@"videoEvictionMode"]);
            NSArray *headerKeys = config[@"headerKeys"];
            NSArray *headerValues = config[@"headerValues"];
            if ([headerKeys isKindOfClass:[NSArray class]] && [headerValues isKindOfClass:[NSArray class]]) {
                NSUInteger n = MIN(headerKeys.count, headerValues.count);
                for (NSUInteger i = 0; i < n; i++) {
                    cfg.headers[std::string([headerKeys[i] UTF8String])] =
                        std::string([headerValues[i] UTF8String]);
                }
            }
            // Parent-entry request defaults (mirror the get() options bundle),
            // 0 included: an expired parent is what makes the next read
            // revalidate the manifest.
            cfg.ttl = ttlFromDict(config, @"ttl");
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
            cfg.timeouts = timeoutsFromDict(config);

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
                    [weakSelf, capturedInstanceId, storeId](const std::string& cacheKey)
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
                        return mediacache::SignedUrlResult{cacheKey, 0};  // degrade: unsigned
                    }
                    [strongSelf sendEventWithName:@"MediaCacheSignedUrlRequest" body:@{
                        @"instanceId": @(capturedInstanceId),
                        @"storeId": @(storeId),
                        @"requestId": @(requestId),
                        @"cacheKey": [NSString stringWithUTF8String:cacheKey.c_str()],
                    }];
                    // Park the (concurrent-queue) fetch thread until JS replies.
                    // Bounded so a missing reply can't hang the fetch forever.
                    bool got;
                    {
                        std::unique_lock<std::mutex> lk(pending->mtx);
                        got = pending->cv.wait_for(lk, std::chrono::seconds(30),
                                                   [&] { return pending->done; });
                    }
                    mediacache::SignedUrlResult result{cacheKey, 0};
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

            std::shared_ptr<mediacache::VideoMemberStore> store =
                cache->createVideoMemberStore(std::move(cfg));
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
        std::shared_ptr<mediacache::VideoMemberStore> released;
        {
            std::lock_guard<std::mutex> lock(g_videoStoreMutex);
            auto it = g_videoStores.find((int)storeId);
            if (it != g_videoStores.end()) {
                released = std::move(it->second.store);
                g_videoStores.erase(it);
            }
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
            auto store = videoStoreForId((int)storeId);
            if (!store) { reject(@"VMS_ERROR", @"Invalid store", nil); return; }
            store->note(std::string(url.UTF8String), isManifest);
            resolve([NSNull null]);
        } @catch (NSException *exception) {
            reject(@"VMS_ERROR", exception.reason, nil);
        }
    });
}

RCT_EXPORT_METHOD(videoMemberParentCacheKey:(double)instanceId
                  storeId:(double)storeId
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject) {
    dispatch_async(MCBackgroundQueue(), ^{
        @try {
            auto store = videoStoreForId((int)storeId);
            if (!store) { resolve(@""); return; }
            resolve([NSString stringWithUTF8String:store->parentCacheKey().c_str()]);
        } @catch (NSException *exception) {
            reject(@"VMS_ERROR", exception.reason, nil);
        }
    });
}

RCT_EXPORT_METHOD(videoMemberMemberId:(double)instanceId
                  storeId:(double)storeId
                  url:(NSString *)url
                  fromBytes:(double)fromBytes
                  toBytes:(double)toBytes
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject) {
    dispatch_async(MCBackgroundQueue(), ^{
        @try {
            auto store = videoStoreForId((int)storeId);
            if (!store) { resolve(@""); return; }
            auto mid = store->memberId(std::string(url.UTF8String),
                                       memberRangeFromArgs(fromBytes, toBytes));
            resolve([NSString stringWithUTF8String:mid.c_str()]);
        } @catch (NSException *exception) {
            reject(@"VMS_ERROR", exception.reason, nil);
        }
    });
}

RCT_EXPORT_METHOD(videoMemberRead:(double)instanceId
                  storeId:(double)storeId
                  url:(NSString *)url
                  fromBytes:(double)fromBytes
                  toBytes:(double)toBytes
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject) {
    dispatch_async(MCBackgroundQueue(), ^{
        @try {
            auto store = videoStoreForId((int)storeId);
            if (!store) { resolve(@""); return; }
            auto buf = store->read(std::string(url.UTF8String),
                                   memberRangeFromArgs(fromBytes, toBytes));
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
                  fromBytes:(double)fromBytes
                  toBytes:(double)toBytes
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject) {
    dispatch_async(MCBackgroundQueue(), ^{
        @try {
            auto store = videoStoreForId((int)storeId);
            if (!store) { reject(@"VMS_ERROR", @"Invalid store", nil); return; }
            NSData *bytes = [[NSData alloc] initWithBase64EncodedString:dataBase64
                                                                options:NSDataBase64DecodingIgnoreUnknownCharacters];
            if (!bytes) { reject(@"VMS_INVALID", @"data base64 decoding failed", nil); return; }
            store->write(std::string(url.UTF8String),
                         static_cast<const uint8_t*>(bytes.bytes),
                         static_cast<size_t>(bytes.length),
                         static_cast<mediacache::MemberKind>((int)kind),
                         memberRangeFromArgs(fromBytes, toBytes));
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
                  fromBytes:(double)fromBytes
                  toBytes:(double)toBytes
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject) {
    // Video lane: `fetchThrough` may park on the signed-URL resolver
    // round-trip, so it must NOT serialise behind other background work.
    [MCVideoLane() addOperationWithBlock:^{
        @try {
            auto store = videoStoreForId((int)storeId);
            if (!store) { reject(@"VMS_ERROR", @"Invalid store", nil); return; }
            mediacache::MemberFetchOptions opts;
            opts.range = memberRangeFromArgs(fromBytes, toBytes);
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
    }];
}

RCT_EXPORT_METHOD(videoMemberSignUrl:(double)instanceId
                  storeId:(double)storeId
                  url:(NSString *)url
                  forceRefresh:(BOOL)forceRefresh
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject) {
    // Video lane: `signUrl` may park on the resolver round-trip too.
    [MCVideoLane() addOperationWithBlock:^{
        @try {
            auto store = videoStoreForId((int)storeId);
            if (!store) { resolve(url); return; }
            auto signed_ = store->signUrl(std::string(url.UTF8String), forceRefresh);
            resolve([NSString stringWithUTF8String:signed_.c_str()]);
        } @catch (NSException *exception) {
            reject(@"VMS_ERROR", exception.reason, nil);
        }
    }];
}

RCT_EXPORT_METHOD(videoMemberInvalidateSignedUrl:(double)instanceId
                  storeId:(double)storeId
                  url:(NSString *)url
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject) {
    dispatch_async(MCBackgroundQueue(), ^{
        @try {
            auto store = videoStoreForId((int)storeId);
            if (store) store->invalidateSignedUrl(std::string(url.UTF8String));
            resolve([NSNull null]);
        } @catch (NSException *exception) {
            reject(@"VMS_ERROR", exception.reason, nil);
        }
    });
}

// Warm a SECTION of an HLS/DASH video into the store's composite entry - the
// native control-plane. Bytes never cross the bridge. Video lane: the warm runs
// many network fetches (+ may park on the resolver), and holding a slot there for
// that long must not cost `get()` one.
RCT_EXPORT_METHOD(warmVideoSection:(double)instanceId
                  storeId:(double)storeId
                  manifestUrl:(NSString *)manifestUrl
                  fromSeconds:(double)fromSeconds
                  toSeconds:(double)toSeconds
                  variantPreference:(double)variantPreference
                  maxBitrate:(double)maxBitrate
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject) {
    int instId = (int)instanceId;
    [MCVideoLane() addOperationWithBlock:^{
        @try {
            auto* cache = [self cacheForInstance:instId];
            auto store = videoStoreForId((int)storeId);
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
                                             fromSeconds, toSeconds, sel);
            resolve(@{@"membersWarmed": @(r.membersWarmed),
                      @"membersFailed": @(r.membersFailed)});
        } @catch (NSException *exception) {
            reject(@"VMS_ERROR", exception.reason, nil);
        }
    }];
}

// Signed-URL resolver replies - run inline (no queue) so they can never be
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

RCT_EXPORT_METHOD(getFailure:(double)instanceId
            urlOrCacheKey:(NSString *)urlOrCacheKey
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject) {
    dispatch_async(MCBackgroundQueue(), ^{
        @try {
            auto* cache = [self cacheForInstance:(int)instanceId];
            if (!cache) {
                resolve([NSNull null]);
                return;
            }
            auto rec = cache->getFailure(std::string(urlOrCacheKey.UTF8String));
            if (!rec.has_value()) {
                resolve([NSNull null]);
                return;
            }
            resolve(@{
                @"status": @(rec->status),
                @"errorCode": @(rec->errorCode.c_str()),
                @"reason": @(rec->reason.c_str()),
                @"firstFailedAt": @(rec->firstFailedAt),
                @"lastFailedAt": @(rec->lastFailedAt),
                @"consecutive": @(rec->consecutive),
                @"suppressUntil": @(rec->suppressUntil),
                @"suppressedHits": @(rec->suppressedHits),
            });
        } @catch (NSException *exception) {
            reject(@"GET_FAILURE_ERROR", exception.reason, nil);
        }
    });
}

RCT_EXPORT_METHOD(clearFailure:(double)instanceId
            urlOrCacheKey:(NSString *)urlOrCacheKey
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject) {
    dispatch_async(MCBackgroundQueue(), ^{
        @try {
            auto* cache = [self cacheForInstance:(int)instanceId];
            resolve(@(cache ? cache->clearFailure(std::string(urlOrCacheKey.UTF8String)) : NO));
        } @catch (NSException *exception) {
            reject(@"CLEAR_FAILURE_ERROR", exception.reason, nil);
        }
    });
}

RCT_EXPORT_METHOD(clearFailures:(double)instanceId
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject) {
    dispatch_async(MCBackgroundQueue(), ^{
        @try {
            auto* cache = [self cacheForInstance:(int)instanceId];
            resolve(@(cache ? cache->clearFailures() : 0));
        } @catch (NSException *exception) {
            reject(@"CLEAR_FAILURES_ERROR", exception.reason, nil);
        }
    });
}

RCT_EXPORT_METHOD(getEntry:(double)instanceId
                 cacheKey:(NSString *)cacheKey
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject) {
    dispatch_async(MCBackgroundQueue(), ^{
        @try {
            auto* cache = [self cacheForInstance:(int)instanceId];
            if (!cache) {
                resolve([NSNull null]);
                return;
            }
            auto opt = cache->getMetadata(std::string(cacheKey.UTF8String));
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

// The fallback behind `cache.getEntrySync` where `__mc_index` is not
// installed. Runs on the JS thread and holds it: one in-memory index lookup,
// the same one the JSI index makes. JSON rather than a dictionary because a
// string is the sync return both bridges and codegen agree on. The cache comes
// from `InstanceRegistry`, as it does for the JSI index, because `_instances`
// is written on the background queue.
RCT_EXPORT_BLOCKING_SYNCHRONOUS_METHOD(getEntrySync:(double)instanceId
                                       cacheKey:(NSString *)cacheKey) {
    auto* cache = mediacache::rn::InstanceRegistry::lookup((int)instanceId);
    if (!cache) return @"null";
    auto opt = cache->getMetadata(std::string(cacheKey.UTF8String));
    if (!opt.has_value()) return @"null";
    NSError *error = nil;
    NSData *json = [NSJSONSerialization dataWithJSONObject:entryToDictWithChunks(cache, *opt)
                                                   options:0
                                                     error:&error];
    if (json == nil) {
        RCTLogError(@"getEntrySync: entry for %@ is not serialisable: %@", cacheKey, error);
        return @"null";
    }
    return [[NSString alloc] initWithData:json encoding:NSUTF8StringEncoding];
}

// `removeOrphans` is three-state: the bridge has no nullable boolean, so
// negative means "unspecified" and the core falls back to the configured
// `sync.removeOrphanedFiles`.
RCT_EXPORT_METHOD(sync:(double)instanceId
                  removeOrphans:(double)removeOrphans
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject) {
    dispatch_async(MCBackgroundQueue(), ^{
        @try {
            auto* cache = [self cacheForInstance:(int)instanceId];
            if (!cache) {
                resolve(@{});
                return;
            }
            std::optional<bool> orphans;
            if (removeOrphans >= 0) orphans = (removeOrphans >= 1);
            auto r = cache->sync(orphans);
            resolve(@{
                @"orphanedEntries": @((int)r.orphanedEntries.size()),
                @"orphanedFiles": @((int)r.orphanedFiles.size()),
                @"removedFiles": @(r.removedOrphanedFiles),
                @"repairedEntries": @(r.repairedEntries),
            });
        } @catch (NSException *exception) {
            reject(@"SYNC_ERROR", exception.reason, nil);
        }
    });
}

RCT_EXPORT_METHOD(cancelDownload:(double)instanceId
                 cacheKey:(NSString *)cacheKey
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject) {
    dispatch_async(MCBackgroundQueue(), ^{
        @try {
            auto* cache = [self cacheForInstance:(int)instanceId];
            if (cache) cache->cancelDownload(std::string(cacheKey.UTF8String));
            resolve(nil);
        } @catch (NSException *exception) {
            reject(@"CANCEL_DOWNLOAD_ERROR", exception.reason, nil);
        }
    });
}

// Withdraw one caller's interest, stopping the download only if nobody else is
// waiting on it. Backs `handle.cancel()`; `cancelDownload` above is the
// unconditional form used by `cache.cancelDownload(cacheKey)`.
RCT_EXPORT_METHOD(cancelDownloadRequest:(double)instanceId
                   cacheKey:(NSString *)cacheKey
                  requestId:(double)requestId
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject) {
    dispatch_async(MCBackgroundQueue(), ^{
        @try {
            auto* cache = [self cacheForInstance:(int)instanceId];
            if (cache) {
                cache->cancelDownload(std::string(cacheKey.UTF8String),
                                      static_cast<uint64_t>(requestId));
            }
            resolve(nil);
        } @catch (NSException *exception) {
            reject(@"CANCEL_DOWNLOAD_ERROR", exception.reason, nil);
        }
    });
}

// Reprioritise an in-flight download. Mirrors `MediaCache::setPriority`
// on the C++ side - the engine clamps `priority` into its valid
// `DownloadPriority` range so any out-of-range int is safe. Used by
// `Handle.setPriority(...)` from the JS side; no-op when the key
// has no in-flight download.
RCT_EXPORT_METHOD(setPriority:(double)instanceId
                  cacheKey:(NSString *)cacheKey
                  priority:(double)priority
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject) {
    dispatch_async(MCBackgroundQueue(), ^{
        @try {
            auto* cache = [self cacheForInstance:(int)instanceId];
            if (cache) {
                cache->setPriority(std::string(cacheKey.UTF8String),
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
             cacheKey:(NSString *)cacheKey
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
    [self subscribeInstance:(int)instanceId
                  eventType:(int)eventType
                   cacheKey:nil
                    resolve:resolve
                     reject:reject];
}

// Per-key sibling of `on`. Registers against the C++ core's per-key listener
// index (`EventEmitter::onForCacheKey`) instead of the cache-wide one, which is
// what Swift and Kotlin have always done.
//
// The gain is in the core, not on the wire: `hasListenersFor(type, cacheKey)`
// decides whether an event is computed at all, and a cache-wide registration
// answers yes for *every* key. One `downloadProgress` subscriber therefore made
// every concurrent download produce and ship progress, all of it discarded by
// the key filter in JS. Scoped to a key, the others do no work.
RCT_EXPORT_METHOD(onForCacheKey:(double)instanceId
                  eventType:(double)eventType
                 cacheKey:(NSString *)cacheKey
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject) {
    if (cacheKey == nil) {
        reject(@"ON_ERROR", @"onForCacheKey requires a cacheKey", nil);
        return;
    }
    [self subscribeInstance:(int)instanceId
                  eventType:(int)eventType
                   cacheKey:cacheKey
                    resolve:resolve
                     reject:reject];
}

// Shared body of `on` / `onForCacheKey`. `cacheKey == nil` subscribes cache-wide.
- (void)subscribeInstance:(int)instanceId
                eventType:(int)eventType
                 cacheKey:(NSString *)cacheKey
                  resolve:(RCTPromiseResolveBlock)resolve
                   reject:(RCTPromiseRejectBlock)reject {
    // IMPORTANT: listener registration runs SYNCHRONOUSLY on the RN method
    // queue (no `dispatch_async`). If we punted this to `MCBackgroundQueue`
    // it would race with `get()` calls on `MCGetLane` (they're separate
    // queues - see MCGetLane comment). A follower `get()` dispatched
    // immediately after a JS-side `backend.on(...)` could reach the C++
    // layer and emit `mediaRequested` / `cacheMiss` before the C++ event
    // callback was registered - silently dropping events. libmediacache's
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
        // this (instance, type[, key]) tuple. Only the first subscriber
        // installs a C++-level callback; subsequent subscribers bump the
        // refcount and share it. This keeps every real C++ event to a single
        // `sendEventWithName:@"MediaCacheEvent"` regardless of how many
        // JS listeners are attached - the JS-side `NativeEventEmitter`
        // filter fans back out to each subscriber exactly once.
        const std::string subKey = subKeyFor(typeInt, cacheKey);
        int listenerId;
        bool needsRegister = false;
        {
            std::lock_guard<std::mutex> lock(g_listenerMutex);
            listenerId = g_nextListenerId++;
            auto& typeMap = g_sharedSubs[instId];
            auto it = typeMap.find(subKey);
            if (it != typeMap.end()) {
                it->second.refCount++;
            } else {
                needsRegister = true;
            }
            g_listenerToSub[listenerId] = std::make_pair(instId, subKey);
        }

        if (needsRegister) {
            __weak MediaCacheModule *weakSelf = self;
            int capturedInstanceId = instId;

            auto listener =
                [weakSelf, capturedInstanceId, cache](const mediacache::CacheEvent& event) {
                    MediaCacheModule *strongSelf = weakSelf;
                    if (!strongSelf || !strongSelf->_hasListeners) return;
                    NSString *eventCacheKey = [NSString stringWithUTF8String:event.cacheKey.c_str()];
                    NSMutableDictionary *body = [@{
                        @"instanceId": @(capturedInstanceId),
                        @"type": @(static_cast<int>(event.type)),
                        @"cacheKey": eventCacheKey,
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
                    } mutableCopy];
                    // Attach the merged byte ranges on cacheProgress so a JS
                    // buffer bar renders straight from the single bridge event
                    // (no JS→native `getBufferedRanges` round-trip). Resolved
                    // natively here; cheap RangeStore read. (The cache-level
                    // `on()` subscription doesn't opt into payload ranges, so
                    // we fetch them here rather than relying on `event.ranges`.)
                    if (event.type == mediacache::EventType::CacheProgress) {
                        auto ranges = cache->getBufferedRanges(event.cacheKey);
                        NSMutableArray *arr =
                            [NSMutableArray arrayWithCapacity:ranges.size()];
                        for (const auto& r : ranges) {
                            [arr addObject:@{ @"fromBytes": @((double)r.fromBytes),
                                              @"toBytes": @((double)r.toBytes) }];
                        }
                        body[@"ranges"] = arr;
                    }
                    // Set only on the event types that carry them - JS
                    // zero-defaults what is absent, so the common progress
                    // payload keeps its old wire shape. `reason` is the
                    // failure discriminant on the negative-cache types and
                    // the cause on an eviction; the trio is negative-cache
                    // only.
                    if (!event.reason.empty()) {
                        body[@"reason"] =
                            [NSString stringWithUTF8String:event.reason.c_str()];
                    }
                    if (event.httpStatus != 0) {
                        body[@"httpStatus"] = @(event.httpStatus);
                    }
                    if (event.consecutiveFailures != 0) {
                        body[@"consecutiveFailures"] = @(event.consecutiveFailures);
                    }
                    if (event.suppressUntil != 0) {
                        body[@"suppressUntil"] = @((double)event.suppressUntil);
                    }
                    [strongSelf sendEventWithName:@"MediaCacheEvent" body:body];
                };

            auto unsub = (cacheKey == nil)
                ? cache->on(static_cast<mediacache::EventType>(typeInt), listener)
                : cache->eventEmitter().onForCacheKey(
                      static_cast<mediacache::EventType>(typeInt),
                      std::string(cacheKey.UTF8String), listener);

            std::function<void()> losingRaceUnsub;
            {
                std::lock_guard<std::mutex> lock(g_listenerMutex);
                auto& typeMap = g_sharedSubs[instId];
                auto it = typeMap.find(subKey);
                if (it == typeMap.end()) {
                    typeMap[subKey] = SharedEventSub{std::move(unsub), 1};
                } else {
                    // Another thread beat us - bump the existing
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
            const std::string subKey = lit->second.second;
            g_listenerToSub.erase(lit);

            // One path for both kinds - the subKey already distinguishes a
            // cache-wide subscription from a per-key one.
            auto instIt = g_sharedSubs.find(instId);
            if (instIt != g_sharedSubs.end()) {
                auto subIt = instIt->second.find(subKey);
                if (subIt != instIt->second.end()) {
                    subIt->second.refCount--;
                    if (subIt->second.refCount <= 0) {
                        unsubToCall = std::move(subIt->second.unsub);
                        instIt->second.erase(subIt);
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
             cacheKey:(NSString *)cacheKey
                  url:(NSString *)url
                  downloadMode:(double)downloadMode
                  cacheStrategy:(NSString *)cacheStrategy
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
            // Empty = the cache-level strategy.
            if ([cacheStrategy isKindOfClass:[NSString class]]) sc.cacheStrategy = cacheStrategy.UTF8String;

            auto session = cache->createStreamingSession(
                std::string(cacheKey.UTF8String), std::string(url.UTF8String), sc);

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
// retry/...) plus the per-call video shape. Makes the streamed video a
// first-class cache entry. Signed-URL resolution runs in JS (the resolved URL
// is passed as `url`), matching the `get()` path.
RCT_EXPORT_METHOD(createStreamingSessionWithOptions:(double)instanceId
             cacheKey:(NSString *)cacheKey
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
            // An absent `strategy` leaves the cache-level one in charge.
            sc.cacheStrategy = sc.requestOptions.strategy;

            NSNumber *pb = options[@"prefetchBytes"];
            if ([pb isKindOfClass:[NSNumber class]]) sc.prefetchBytes = pb.longLongValue;
            NSNumber *ps = options[@"prefetchSeconds"];
            if ([ps isKindOfClass:[NSNumber class]]) sc.prefetchSeconds = ps.longLongValue;
            // JS omits a shape it was not given, so both stay nullopt and
            // inherit rather than asserting `whole`.
            sc.videoStorageMode = videoShapeFromWire(options[@"videoStorageMode"]);
            sc.videoEvictionMode = videoShapeFromWire(options[@"videoEvictionMode"]);
            NSNumber *csb = options[@"chunkSizeBytes"];
            if ([csb isKindOfClass:[NSNumber class]]) sc.chunkSizeBytes = csb.longLongValue;
            NSNumber *fas = options[@"fetchAheadSeconds"];
            if ([fas isKindOfClass:[NSNumber class]] && fas.longLongValue > 0)
                sc.prefetchWindowMs = fas.longLongValue * 1000;

            auto session = cache->createStreamingSession(
                std::string(cacheKey.UTF8String), std::string(url.UTF8String), sc);

            int sessionId = self->_nextSessionId++;
            self->_sessions[@(instId)][@(sessionId)] = [NSValue valueWithPointer:new std::shared_ptr<mediacache::StreamingSession>(session)];
            resolve(@(sessionId));
        } @catch (NSException *exception) {
            reject(@"SESSION_ERROR", exception.reason, nil);
        }
    });
}

RCT_EXPORT_METHOD(prefetchStream:(double)instanceId
             cacheKey:(NSString *)cacheKey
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
            sc.cacheStrategy = sc.requestOptions.strategy;

            NSNumber *pb = options[@"prefetchBytes"];
            if ([pb isKindOfClass:[NSNumber class]]) sc.prefetchBytes = pb.longLongValue;
            NSNumber *ps = options[@"prefetchSeconds"];
            if ([ps isKindOfClass:[NSNumber class]]) sc.prefetchSeconds = ps.longLongValue;
            sc.videoStorageMode = videoShapeFromWire(options[@"videoStorageMode"]);
            sc.videoEvictionMode = videoShapeFromWire(options[@"videoEvictionMode"]);
            NSNumber *csb = options[@"chunkSizeBytes"];
            if ([csb isKindOfClass:[NSNumber class]]) sc.chunkSizeBytes = csb.longLongValue;
            NSNumber *fas = options[@"fetchAheadSeconds"];
            if ([fas isKindOfClass:[NSNumber class]] && fas.longLongValue > 0)
                sc.prefetchWindowMs = fas.longLongValue * 1000;

            // Adaptive (HLS/DASH) URLs warm the rendition the player's ABR cap
            // selects - parse `bitrate` to the native (preference, maxBitrate)
            // wire pair. No-op for progressive URLs (the core ignores it).
            int variantPreference = 0;
            int64_t maxBitrate = -1;
            NSString *br = options[@"bitrate"];
            if ([br isKindOfClass:[NSString class]] && br.length > 0) {
                NSString *s = [[br stringByTrimmingCharactersInSet:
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

            cache->prefetchStream(std::string(cacheKey.UTF8String), std::string(url.UTF8String),
                                  (int64_t)bytes, (int64_t)seconds, sc,
                                  variantPreference, maxBitrate);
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
                 cacheKey:(NSString *)cacheKey
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject) {
    dispatch_async(MCBackgroundQueue(), ^{
        @try {
            auto* cache = [self cacheForInstance:(int)instanceId];
            if (!cache) {
                resolve(@[]);
                return;
            }
            auto ranges = cache->getBufferedRanges(std::string(cacheKey.UTF8String));
            NSMutableArray *result = [NSMutableArray arrayWithCapacity:ranges.size()];
            for (const auto& r : ranges) {
                [result addObject:@{
                    @"fromBytes": @((double)r.fromBytes),
                    @"toBytes": @((double)r.toBytes),
                }];
            }
            resolve([result copy]);
        } @catch (NSException *exception) {
            reject(@"BUFFERED_RANGES_ERROR", exception.reason, nil);
        }
    });
}

RCT_EXPORT_METHOD(getTotalSize:(double)instanceId
                 cacheKey:(NSString *)cacheKey
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject) {
    dispatch_async(MCBackgroundQueue(), ^{
        @try {
            auto* cache = [self cacheForInstance:(int)instanceId];
            if (!cache) {
                resolve(@(-1));
                return;
            }
            resolve(@((double)cache->getTotalSize(std::string(cacheKey.UTF8String))));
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

// Subscription-driven producer cadence (design §10). `kind` 0=download,
// 1=cache; `cacheKey` is the cache key or "*" for a global floor; -1 fields inherit
// the configured default. Fire-and-forget - the JS layer already computed the
// resolved min across live subscribers.
RCT_EXPORT_METHOD(setProgressCadence:(double)instanceId
                  kind:(double)kind
                    cacheKey:(NSString *)cacheKey
                  intervalMs:(double)intervalMs
                  minBytes:(double)minBytes) {
    auto* cache = [self cacheForInstance:(int)instanceId];
    if (!cache) return;
    auto k = ((int)kind == 1) ? mediacache::MediaCache::ProgressKind::Cache
                              : mediacache::MediaCache::ProgressKind::Download;
    cache->setProgressCadence(k, std::string(cacheKey.UTF8String),
                              (int)intervalMs, (int64_t)minBytes);
}

RCT_EXPORT_METHOD(clearProgressCadence:(double)instanceId
                  kind:(double)kind
              cacheKey:(NSString *)cacheKey) {
    auto* cache = [self cacheForInstance:(int)instanceId];
    if (!cache) return;
    auto k = ((int)kind == 1) ? mediacache::MediaCache::ProgressKind::Cache
                              : mediacache::MediaCache::ProgressKind::Download;
    cache->clearProgressCadence(k, std::string(cacheKey.UTF8String));
}

#ifdef RCT_NEW_ARCH_ENABLED
- (std::shared_ptr<facebook::react::TurboModule>)getTurboModule:(const facebook::react::ObjCTurboModule::InitParams &)params {
    // Eagerly install the JSI fast-path on the JS thread via the
    // CallInvoker. This is the only mechanism that works in **bridgeless**
    // new arch - `self.bridge` is nil there, so the blocking-sync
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
            MCInstallJSIBindings(rt);
            strongSelf->_jsiInstalled = YES;
        } @catch (NSException *) {
            // Swallow - JS will fall back to the Tier-2 native bridge
            // (`readBytes` / `put` returning + accepting base64) on
            // the next body-method or put call.
        }
    });
    return std::make_shared<facebook::react::NativeMediaCacheSpecJSI>(params);
}
#endif

@end
