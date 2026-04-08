#import <React/RCTBridgeModule.h>
#import <React/RCTEventEmitter.h>
#include <mediacache/media_cache.h>
#include <mediacache/eviction_policy.h>
#include "vendor/platform/URLSessionPlatformHttp.h"
#include <memory>
#include <string>
#include <vector>
#include <mutex>
#include <unordered_map>
#include <functional>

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
        auto chunks = std::vector<mediacache::CacheEntry>(); // chunk count deferred to caller
        dict[@"evictionGranularity"] = [NSString stringWithUTF8String:e.evictionGranularity.c_str()];
    }
    if (!e.filename.empty()) dict[@"filename"] = [NSString stringWithUTF8String:e.filename.c_str()];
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
    return [dict copy];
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

static std::mutex g_listenerMutex;
static int g_nextListenerId = 1;
static std::unordered_map<int, std::function<void()>> g_unsubscribers;

static NSMutableDictionary<NSNumber*, NSValue*> *sSharedInstances = nil;

@interface MediaCacheModule : RCTEventEmitter <RCTBridgeModule>
+ (mediacache::MediaCache*)sharedCacheForInstanceId:(int)instanceId;
@end

@implementation MediaCacheModule {
    NSMutableDictionary<NSNumber*, NSValue*> *_instances;  // instanceId -> MediaCache* wrapped
    NSMutableDictionary<NSNumber*, NSMutableArray<NSNumber*>*> *_listenerIds;
    NSMutableDictionary<NSNumber*, NSMutableDictionary<NSNumber*, NSValue*>*> *_sessions;
    int _nextInstanceId;
    int _nextSessionId;
    BOOL _hasListeners;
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
    NSValue *val = sSharedInstances[@(instanceId)];
    return val ? (mediacache::MediaCache*)[val pointerValue] : nullptr;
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
    }
    return self;
}

- (NSArray<NSString *> *)supportedEvents {
    return @[@"MediaCacheEvent"];
}

- (void)startObserving {
    _hasListeners = YES;
}

- (void)stopObserving {
    _hasListeners = NO;
}

- (mediacache::MediaCache*)cacheForInstance:(int)instanceId {
    NSValue *val = _instances[@(instanceId)];
    if (!val) return nullptr;
    return (mediacache::MediaCache*)[val pointerValue];
}

- (void)destroyInstance:(int)instanceId {
    // Clean up sessions
    NSMutableDictionary *sessMap = _sessions[@(instanceId)];
    if (sessMap) {
        [sessMap removeAllObjects];
        [_sessions removeObjectForKey:@(instanceId)];
    }

    // Clean up listeners
    NSMutableArray *lids = _listenerIds[@(instanceId)];
    if (lids) {
        std::lock_guard<std::mutex> lock(g_listenerMutex);
        for (NSNumber *lid in lids) {
            auto it = g_unsubscribers.find(lid.intValue);
            if (it != g_unsubscribers.end()) {
                it->second();
                g_unsubscribers.erase(it);
            }
        }
        [_listenerIds removeObjectForKey:@(instanceId)];
    }

    mediacache::MediaCache* cache = [self cacheForInstance:instanceId];
    if (cache) {
        delete cache;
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

RCT_EXPORT_BLOCKING_SYNCHRONOUS_METHOD(create:(NSDictionary *)config) {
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
    cfg.http = mediacache::createURLSessionHttp();

    // Eviction policy
    {
        mediacache::DecayConfig dc;
        int64_t halfLife = config[@"decayHalfLifeMs"] ? [config[@"decayHalfLifeMs"] longLongValue] : 0;
        if (halfLife > 0) dc.decayHalfLifeMs = halfLife;
        dc.sizeWeight = config[@"sizeWeight"] ? [config[@"sizeWeight"] doubleValue] : 0.0;
        dc.ageWeight = config[@"ageWeight"] ? [config[@"ageWeight"] doubleValue] : 0.0;

        std::string policyName;
        mediacache::EvictionPolicyConfig policyConfig;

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

    auto* cache = new mediacache::MediaCache(cfg);
    int instanceId = _nextInstanceId++;
    NSValue *cacheVal = [NSValue valueWithPointer:cache];
    _instances[@(instanceId)] = cacheVal;
    sSharedInstances[@(instanceId)] = cacheVal;
    _listenerIds[@(instanceId)] = [NSMutableArray new];
    _sessions[@(instanceId)] = [NSMutableDictionary new];
    return @(instanceId);
}

RCT_EXPORT_METHOD(destroy:(int)instanceId) {
    [self destroyInstance:instanceId];
}

// --- Core API ---

RCT_EXPORT_BLOCKING_SYNCHRONOUS_METHOD(has:(int)instanceId key:(NSString *)key) {
    auto* cache = [self cacheForInstance:instanceId];
    if (!cache) return @(NO);
    return @(cache->has(std::string(key.UTF8String)));
}

RCT_EXPORT_METHOD(get:(int)instanceId
                  url:(NSString *)url
                  options:(NSDictionary *)options
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject) {
    auto* cache = [self cacheForInstance:instanceId];
    if (!cache) {
        reject(@"CACHE_ERROR", @"Invalid instance", nil);
        return;
    }
    dispatch_async(dispatch_get_global_queue(DISPATCH_QUEUE_PRIORITY_DEFAULT, 0), ^{
        @try {
            mediacache::GetOptions opts;
            opts.strategy = static_cast<mediacache::CacheStrategy>(
                options[@"strategy"] ? [options[@"strategy"] intValue] : 0);
            opts.ttl = options[@"ttl"] ? [options[@"ttl"] longLongValue] : -1;
            opts.ignoreServerHeaders = options[@"ignoreServerHeaders"]
                ? [options[@"ignoreServerHeaders"] boolValue] : false;

            NSString *cacheKey = options[@"cacheKey"];
            if (cacheKey) opts.cacheKey = cacheKey.UTF8String;

            NSString *integrity = options[@"integrity"];
            if (integrity) opts.integrity = integrity.UTF8String;

            NSArray<NSString *> *tags = options[@"tags"];
            if (tags.count > 0) {
                for (NSString *tag in tags) {
                    opts.tags.push_back(tag.UTF8String);
                }
            }

            NSDictionary<NSString *, NSString *> *headers = options[@"headers"];
            if (headers.count > 0) {
                for (NSString *hKey in headers) {
                    opts.headers[hKey.UTF8String] = headers[hKey].UTF8String;
                }
            }

            opts.pinned = options[@"pinned"] ? [options[@"pinned"] boolValue] : false;

            auto r = cache->get(std::string(url.UTF8String), opts);

            if (r.uri.empty() && !r.fromCache && r.sizeBytes == 0) {
                resolve([NSNull null]);
            } else {
                resolve(@{
                    @"uri": [NSString stringWithUTF8String:r.uri.c_str()],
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

RCT_EXPORT_METHOD(invalidate:(int)instanceId key:(NSString *)key) {
    auto* cache = [self cacheForInstance:instanceId];
    if (cache) cache->invalidate(std::string(key.UTF8String));
}

RCT_EXPORT_METHOD(pin:(int)instanceId
                  key:(NSString *)key
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)
{
    auto* cache = [self cacheForInstance:instanceId];
    if (!cache) {
        reject(@"NOT_FOUND", @"Cache not found", nil);
        return;
    }
    cache->pin(std::string(key.UTF8String));
    resolve(nil);
}

RCT_EXPORT_METHOD(unpin:(int)instanceId
                  key:(NSString *)key
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)
{
    auto* cache = [self cacheForInstance:instanceId];
    if (!cache) {
        reject(@"NOT_FOUND", @"Cache not found", nil);
        return;
    }
    cache->unpin(std::string(key.UTF8String));
    resolve(nil);
}

RCT_EXPORT_METHOD(setEvictionGranularity:(double)instanceId
                  key:(NSString *)key
                  granularity:(NSString *)granularity
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject) {
    auto* cache = [self cacheForInstance:(int)instanceId];
    if (!cache) {
        reject(@"ERR_NOT_FOUND", @"Instance not found", nil);
        return;
    }
    cache->setEvictionGranularity(std::string(key.UTF8String), std::string(granularity.UTF8String));
    resolve(nil);
}

RCT_EXPORT_METHOD(listChunks:(double)instanceId
                  key:(NSString *)key
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject) {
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
}

RCT_EXPORT_BLOCKING_SYNCHRONOUS_METHOD(invalidateByTag:(int)instanceId tag:(NSString *)tag) {
    auto* cache = [self cacheForInstance:instanceId];
    if (!cache) return @(0);
    return @(cache->invalidateByTag(std::string(tag.UTF8String)));
}

RCT_EXPORT_METHOD(clear:(int)instanceId) {
    auto* cache = [self cacheForInstance:instanceId];
    if (cache) cache->clear();
}

RCT_EXPORT_BLOCKING_SYNCHRONOUS_METHOD(stats:(int)instanceId) {
    auto* cache = [self cacheForInstance:instanceId];
    if (!cache) return @{};
    return statsToDict(cache->stats());
}

RCT_EXPORT_BLOCKING_SYNCHRONOUS_METHOD(metrics:(int)instanceId) {
    auto* cache = [self cacheForInstance:instanceId];
    if (!cache) return @{};
    return metricsToDict(cache->getMetrics());
}

RCT_EXPORT_METHOD(resetMetrics:(int)instanceId) {
    auto* cache = [self cacheForInstance:instanceId];
    if (cache) cache->resetMetrics();
}

RCT_EXPORT_BLOCKING_SYNCHRONOUS_METHOD(listAll:(int)instanceId) {
    auto* cache = [self cacheForInstance:instanceId];
    if (!cache) return @[];

    auto entries = cache->listAll();
    if (entries.empty()) return @[];

    NSMutableArray *result = [NSMutableArray arrayWithCapacity:entries.size()];
    for (const auto& e : entries) {
        [result addObject:entryToDictWithChunks(cache, e)];
    }
    return [result copy];
}

RCT_EXPORT_BLOCKING_SYNCHRONOUS_METHOD(getEntry:(int)instanceId key:(NSString*)key) {
    auto* cache = [self cacheForInstance:instanceId];
    if (!cache) return [NSNull null];

    auto opt = cache->getMetadata(std::string(key.UTF8String));
    if (!opt.has_value()) return [NSNull null];

    return entryToDictWithChunks(cache, *opt);
}

RCT_EXPORT_BLOCKING_SYNCHRONOUS_METHOD(sync:(int)instanceId removeOrphans:(BOOL)removeOrphans) {
    auto* cache = [self cacheForInstance:instanceId];
    if (!cache) return @{};
    auto r = cache->sync(removeOrphans);
    return @{
        @"orphanedEntries": @((int)r.orphanedEntries.size()),
        @"orphanedFiles": @((int)r.orphanedFiles.size()),
        @"removedFiles": @(r.removedOrphanedFiles),
    };
}

RCT_EXPORT_METHOD(cancelDownload:(int)instanceId key:(NSString *)key) {
    auto* cache = [self cacheForInstance:instanceId];
    if (cache) cache->cancelDownload(std::string(key.UTF8String));
}

RCT_EXPORT_METHOD(cancelAllDownloads:(int)instanceId) {
    auto* cache = [self cacheForInstance:instanceId];
    if (cache) cache->cancelAllDownloads();
}

RCT_EXPORT_BLOCKING_SYNCHRONOUS_METHOD(createVideoSource:(int)instanceId key:(NSString *)key url:(NSString *)url) {
    auto* cache = [self cacheForInstance:instanceId];
    if (!cache) return @{};
    auto r = cache->get(std::string(url.UTF8String));
    NSString *uri = [NSString stringWithUTF8String:r.uri.c_str()];
    NSMutableDictionary *result = [NSMutableDictionary dictionaryWithDictionary:@{@"uri": uri}];

    NSString *ext = uri.pathExtension.lowercaseString;
    if ([ext isEqualToString:@"mp4"] || [ext isEqualToString:@"m4v"]) {
        result[@"type"] = @"video/mp4";
    } else if ([ext isEqualToString:@"webm"]) {
        result[@"type"] = @"video/webm";
    }

    return [result copy];
}

// --- Events ---

RCT_EXPORT_BLOCKING_SYNCHRONOUS_METHOD(on:(int)instanceId eventType:(int)eventType) {
    auto* cache = [self cacheForInstance:instanceId];
    if (!cache) return @(-1);

    int listenerId;
    {
        std::lock_guard<std::mutex> lock(g_listenerMutex);
        listenerId = g_nextListenerId++;
    }

    __weak MediaCacheModule *weakSelf = self;
    int capturedInstanceId = instanceId;

    auto unsub = cache->on(static_cast<mediacache::EventType>(eventType),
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
            };
            [strongSelf sendEventWithName:@"MediaCacheEvent" body:body];
        });

    {
        std::lock_guard<std::mutex> lock(g_listenerMutex);
        g_unsubscribers[listenerId] = std::move(unsub);
    }

    if (!_listenerIds[@(instanceId)]) {
        _listenerIds[@(instanceId)] = [NSMutableArray new];
    }
    [_listenerIds[@(instanceId)] addObject:@(listenerId)];

    return @(listenerId);
}

RCT_EXPORT_METHOD(removeListener:(int)instanceId listenerId:(int)listenerId) {
    {
        std::lock_guard<std::mutex> lock(g_listenerMutex);
        auto it = g_unsubscribers.find(listenerId);
        if (it != g_unsubscribers.end()) {
            it->second();
            g_unsubscribers.erase(it);
        }
    }
    NSMutableArray *lids = _listenerIds[@(instanceId)];
    if (lids) {
        [lids removeObject:@(listenerId)];
    }
}

// --- Streaming sessions ---

RCT_EXPORT_BLOCKING_SYNCHRONOUS_METHOD(createStreamingSession:(int)instanceId
                                       key:(NSString *)key
                                       url:(NSString *)url
                                       prefetchStrategy:(int)prefetchStrategy
                                       cacheStrategy:(int)cacheStrategy) {
    auto* cache = [self cacheForInstance:instanceId];
    if (!cache) return @(-1);

    mediacache::StreamingConfig sc;
    sc.prefetchStrategy = static_cast<mediacache::PrefetchStrategy>(prefetchStrategy);
    sc.cacheStrategy = static_cast<mediacache::CacheStrategy>(cacheStrategy);

    auto session = cache->createStreamingSession(
        std::string(key.UTF8String), std::string(url.UTF8String), sc);

    int sessionId = _nextSessionId++;
    _sessions[@(instanceId)][@(sessionId)] = [NSValue valueWithPointer:new std::shared_ptr<mediacache::StreamingSession>(session)];
    return @(sessionId);
}

RCT_EXPORT_METHOD(destroyStreamingSession:(int)instanceId sessionId:(int)sessionId) {
    NSValue *val = _sessions[@(instanceId)][@(sessionId)];
    if (val) {
        auto* ptr = (std::shared_ptr<mediacache::StreamingSession>*)[val pointerValue];
        delete ptr;
        [_sessions[@(instanceId)] removeObjectForKey:@(sessionId)];
    }
}

RCT_EXPORT_BLOCKING_SYNCHRONOUS_METHOD(getBufferedRanges:(int)instanceId key:(NSString *)key) {
    auto* cache = [self cacheForInstance:instanceId];
    if (!cache) return @[];
    auto ranges = cache->getBufferedRanges(std::string(key.UTF8String));
    NSMutableArray *result = [NSMutableArray arrayWithCapacity:ranges.size()];
    for (const auto& r : ranges) {
        [result addObject:@{
            @"start": @((double)r.start),
            @"end": @((double)r.end),
        }];
    }
    return [result copy];
}

RCT_EXPORT_BLOCKING_SYNCHRONOUS_METHOD(getTotalSize:(int)instanceId key:(NSString *)key) {
    auto* cache = [self cacheForInstance:instanceId];
    if (!cache) return @(-1);
    auto opt = cache->getMetadata(std::string(key.UTF8String));
    if (!opt.has_value()) return @(-1);
    return @((double)opt->totalSize);
}

RCT_EXPORT_METHOD(requestRange:(int)instanceId sessionId:(int)sessionId start:(double)start end:(double)end) {
    NSValue *val = _sessions[@(instanceId)][@(sessionId)];
    if (val) {
        auto* ptr = (std::shared_ptr<mediacache::StreamingSession>*)[val pointerValue];
        (*ptr)->requestRange((int64_t)start, (int64_t)end);
    }
}

RCT_EXPORT_METHOD(sessionPlayerIdle:(int)instanceId sessionId:(int)sessionId) {
    NSValue *val = _sessions[@(instanceId)][@(sessionId)];
    if (val) {
        auto* ptr = (std::shared_ptr<mediacache::StreamingSession>*)[val pointerValue];
        (*ptr)->playerIdle();
    }
}

@end
