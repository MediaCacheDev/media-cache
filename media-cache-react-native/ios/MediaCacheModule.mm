#import <React/RCTBridgeModule.h>
#import <React/RCTEventEmitter.h>
#include <mediacache/mediacache.h>
#include <memory>
#include <string>
#include <vector>

static NSDictionary* statsToDict(mc_stats_t s) {
    return @{
        @"totalSize": @(s.total_size),
        @"maxSize": @(s.max_size),
        @"entryCount": @(s.entry_count),
        @"usagePercent": @(s.max_size > 0
            ? (double)s.total_size / (double)s.max_size * 100.0 : 0.0),
        @"activeDownloads": @(s.active_downloads),
        @"queuedDownloads": @(s.queued_downloads),
    };
}

static NSDictionary* metricsToDict(mc_metrics_t m) {
    return @{
        @"totalRequests": @(m.total_requests),
        @"cacheHits": @(m.cache_hits),
        @"cacheMisses": @(m.cache_misses),
        @"hitRate": @(m.hit_rate),
        @"totalBytesDownloaded": @(m.total_bytes_downloaded),
        @"totalBytesServedFromCache": @(m.total_bytes_served_from_cache),
        @"bandwidthSaved": @(m.bandwidth_saved),
        @"bandwidthSavedPercent": @(m.bandwidth_saved_percent),
        @"avgCacheLatencyMs": @(m.avg_cache_latency_ms),
        @"avgNetworkLatencyMs": @(m.avg_network_latency_ms),
        @"totalErrors": @(m.total_errors),
        @"totalRetries": @(m.total_retries),
        @"failedDownloads": @(m.failed_downloads),
        @"activeDownloads": @(m.active_downloads),
        @"queuedDownloads": @(m.queued_downloads),
        @"completedDownloads": @(m.completed_downloads),
    };
}

static NSDictionary* entryToDict(mc_entry_t e) {
    NSMutableDictionary *dict = [NSMutableDictionary dictionaryWithDictionary:@{
        @"key": e.key ? [NSString stringWithUTF8String:e.key] : @"",
        @"url": e.url ? [NSString stringWithUTF8String:e.url] : @"",
        @"totalSize": @(e.total_size),
        @"cachedBytes": @(e.cached_bytes),
        @"complete": @(e.complete != 0),
        @"createdAt": @(e.created_at),
        @"lastAccessedAt": @(e.last_accessed_at),
        @"expiresAt": @(e.expires_at),
        @"pinned": @(e.pinned != 0),
    }];
    dict[@"chunkIndex"] = @(e.chunk_index);
    dict[@"chunkCount"] = @(e.chunk_count);
    dict[@"cachedChunkCount"] = @(e.cached_chunk_count);
    if (e.eviction_granularity) dict[@"evictionGranularity"] = [NSString stringWithUTF8String:e.eviction_granularity];
    if (e.filename) dict[@"filename"] = [NSString stringWithUTF8String:e.filename];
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

typedef struct {
    void *module;
    int instanceId;
} MCRNEventContext;

static NSMutableDictionary<NSNumber*, NSValue*> *sSharedInstances = nil;

@interface MediaCacheModule : RCTEventEmitter <RCTBridgeModule>
+ (mc_cache_t)sharedCacheForInstanceId:(int)instanceId;
@end

@implementation MediaCacheModule {
    NSMutableDictionary<NSNumber*, NSValue*> *_instances;   // instanceId -> mc_cache_t (wrapped)
    NSMutableDictionary<NSNumber*, NSMutableDictionary<NSNumber*, NSNumber*>*> *_listeners;
    NSMutableDictionary<NSNumber*, NSMutableDictionary<NSNumber*, NSValue*>*> *_sessions;
    NSMutableDictionary<NSNumber*, NSValue*> *_eventContexts; // listenerId -> MCRNEventContext*
    int _nextInstanceId;
    int _nextListenerId;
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

+ (mc_cache_t)sharedCacheForInstanceId:(int)instanceId {
    NSValue *val = sSharedInstances[@(instanceId)];
    return val ? (mc_cache_t)[val pointerValue] : NULL;
}

- (instancetype)init {
    self = [super init];
    if (self) {
        _instances = [NSMutableDictionary new];
        _listeners = [NSMutableDictionary new];
        _sessions = [NSMutableDictionary new];
        _eventContexts = [NSMutableDictionary new];
        _nextInstanceId = 1;
        _nextListenerId = 1;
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

- (mc_cache_t)cacheForInstance:(int)instanceId {
    NSValue *val = _instances[@(instanceId)];
    if (!val) return NULL;
    return (mc_cache_t)[val pointerValue];
}

- (void)destroyInstance:(int)instanceId {
    // Clean up sessions
    NSMutableDictionary *sessMap = _sessions[@(instanceId)];
    if (sessMap) {
        for (NSValue *val in sessMap.allValues) {
            mc_session_t session = (mc_session_t)[val pointerValue];
            mc_destroy_session(session);
        }
        [_sessions removeObjectForKey:@(instanceId)];
    }

    // Clean up listeners, event contexts, and cache
    mc_cache_t cache = [self cacheForInstance:instanceId];
    if (cache) {
        NSMutableDictionary *listMap = _listeners[@(instanceId)];
        if (listMap) {
            for (NSNumber *lid in listMap.allKeys) {
                NSNumber *nativeId = listMap[lid];
                mc_remove_event(cache, nativeId.intValue);
                NSValue *ctxVal = _eventContexts[lid];
                if (ctxVal) {
                    free([ctxVal pointerValue]);
                    [_eventContexts removeObjectForKey:lid];
                }
            }
            [_listeners removeObjectForKey:@(instanceId)];
        }
        mc_destroy(cache);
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

    mc_config_t c = {};
    c.base_path = basePath.UTF8String;
    c.max_size_bytes = config[@"maxSizeBytes"] ? [config[@"maxSizeBytes"] longLongValue] : 500LL * 1024 * 1024;
    c.default_strategy = config[@"defaultStrategy"] ? [config[@"defaultStrategy"] intValue] : 0;
    c.default_ttl = config[@"defaultTTL"] ? [config[@"defaultTTL"] longLongValue] : 0;
    c.max_concurrent_downloads = config[@"maxConcurrentDownloads"] ? [config[@"maxConcurrentDownloads"] intValue] : 0;
    c.cleanup_interval_ms = config[@"cleanupIntervalMs"] ? [config[@"cleanupIntervalMs"] longLongValue] : 0;
    c.debug = config[@"debug"] ? [config[@"debug"] boolValue] : 0;
    c.http = NULL;

    c.eviction_policy = config[@"evictionPolicy"] ? [config[@"evictionPolicy"] intValue] : 2;
    c.decay_half_life_ms = config[@"decayHalfLifeMs"] ? [config[@"decayHalfLifeMs"] longLongValue] : 604800000;
    c.size_weight = config[@"sizeWeight"] ? [config[@"sizeWeight"] doubleValue] : 0.0;
    c.age_weight = config[@"ageWeight"] ? [config[@"ageWeight"] doubleValue] : 0.0;

    c.proactive_sweep_enabled = config[@"proactiveSweepEnabled"] ? [config[@"proactiveSweepEnabled"] intValue] : 0;
    c.proactive_sweep_target_pct = config[@"proactiveSweepTargetPct"] ? [config[@"proactiveSweepTargetPct"] doubleValue] : 50.0;
    c.proactive_sweep_interval_hours = config[@"proactiveSweepIntervalHours"] ? [config[@"proactiveSweepIntervalHours"] doubleValue] : 24.0;
    c.idle_decay_enabled = config[@"idleDecayEnabled"] ? [config[@"idleDecayEnabled"] intValue] : 0;
    c.idle_decay_half_life_days = config[@"idleDecayHalfLifeDays"] ? [config[@"idleDecayHalfLifeDays"] doubleValue] : 7.0;
    c.idle_decay_min_budget_bytes = config[@"idleDecayMinBudgetBytes"] ? [config[@"idleDecayMinBudgetBytes"] longLongValue] : 0;
    c.idle_decay_sweep_interval_hours = config[@"idleDecaySweepIntervalHours"] ? [config[@"idleDecaySweepIntervalHours"] doubleValue] : 12.0;

    c.video_chunking_enabled = [config[@"videoChunkingEnabled"] boolValue] ? 1 : 0;
    c.video_chunk_size_bytes = [config[@"videoChunkSizeBytes"] longLongValue];
    if (config[@"videoChunkDefaultEvictionGranularity"]) {
        c.video_chunk_default_eviction_granularity = [config[@"videoChunkDefaultEvictionGranularity"] UTF8String];
    }

    mc_cache_t cache = mc_create_with_urlsession(&c);
    int instanceId = _nextInstanceId++;
    NSValue *cacheVal = [NSValue valueWithPointer:cache];
    _instances[@(instanceId)] = cacheVal;
    sSharedInstances[@(instanceId)] = cacheVal;
    _listeners[@(instanceId)] = [NSMutableDictionary new];
    _sessions[@(instanceId)] = [NSMutableDictionary new];
    return @(instanceId);
}

RCT_EXPORT_METHOD(destroy:(int)instanceId) {
    [self destroyInstance:instanceId];
}

// --- Core API ---

RCT_EXPORT_BLOCKING_SYNCHRONOUS_METHOD(has:(int)instanceId key:(NSString *)key) {
    mc_cache_t cache = [self cacheForInstance:instanceId];
    if (!cache) return @(NO);
    return @(mc_has(cache, key.UTF8String) != 0);
}

RCT_EXPORT_METHOD(get:(int)instanceId
                  url:(NSString *)url
                  options:(NSDictionary *)options
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject) {
    mc_cache_t cache = [self cacheForInstance:instanceId];
    if (!cache) {
        reject(@"CACHE_ERROR", @"Invalid instance", nil);
        return;
    }
    dispatch_async(dispatch_get_global_queue(DISPATCH_QUEUE_PRIORITY_DEFAULT, 0), ^{
        @try {
            mc_get_options_t opts = {};
            opts.strategy = options[@"strategy"] ? [options[@"strategy"] intValue] : 0;
            opts.ttl = options[@"ttl"] ? [options[@"ttl"] longLongValue] : 0;
            opts.ignore_server_headers = options[@"ignoreServerHeaders"] ? [options[@"ignoreServerHeaders"] boolValue] : 0;

            NSString *cacheKey = options[@"cacheKey"];
            opts.cache_key = cacheKey ? cacheKey.UTF8String : NULL;

            NSString *integrity = options[@"integrity"];
            opts.integrity = integrity ? integrity.UTF8String : NULL;

            NSArray<NSString *> *tags = options[@"tags"];
            NSMutableArray<NSValue *> *tagStorage = [NSMutableArray array];
            const char **tagPtrs = NULL;
            if (tags.count > 0) {
                tagPtrs = (const char **)calloc(tags.count, sizeof(const char *));
                for (NSUInteger i = 0; i < tags.count; i++) {
                    tagPtrs[i] = tags[i].UTF8String;
                }
                opts.tags = tagPtrs;
                opts.tag_count = (int)tags.count;
            }

            NSDictionary<NSString *, NSString *> *headers = options[@"headers"];
            const char **hKeys = NULL, **hVals = NULL;
            if (headers.count > 0) {
                NSArray<NSString *> *allKeys = headers.allKeys;
                hKeys = (const char **)calloc(allKeys.count, sizeof(const char *));
                hVals = (const char **)calloc(allKeys.count, sizeof(const char *));
                for (NSUInteger i = 0; i < allKeys.count; i++) {
                    hKeys[i] = allKeys[i].UTF8String;
                    hVals[i] = headers[allKeys[i]].UTF8String;
                }
                opts.header_keys = hKeys;
                opts.header_values = hVals;
                opts.header_count = (int)allKeys.count;
            }

            mc_get_result_t r = mc_get(cache, url.UTF8String, &opts);

            if (tagPtrs) free(tagPtrs);
            if (hKeys) free(hKeys);
            if (hVals) free(hVals);

            resolve(@{
                @"uri": r.uri ? [NSString stringWithUTF8String:r.uri] : @"",
                @"fromCache": @(r.from_cache != 0),
                @"sizeBytes": @(r.size_bytes),
                @"key": r.key ? [NSString stringWithUTF8String:r.key] : @"",
            });
        } @catch (NSException *exception) {
            reject(@"CACHE_ERROR", exception.reason, nil);
        }
    });
}

RCT_EXPORT_METHOD(invalidate:(int)instanceId key:(NSString *)key) {
    mc_cache_t cache = [self cacheForInstance:instanceId];
    if (cache) mc_invalidate(cache, key.UTF8String);
}

RCT_EXPORT_METHOD(pin:(int)instanceId
                  key:(NSString *)key
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)
{
    mc_cache_t cache = [self cacheForInstance:instanceId];
    if (!cache) {
        reject(@"NOT_FOUND", @"Cache not found", nil);
        return;
    }
    mc_pin(cache, key.UTF8String);
    resolve(nil);
}

RCT_EXPORT_METHOD(unpin:(int)instanceId
                  key:(NSString *)key
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)
{
    mc_cache_t cache = [self cacheForInstance:instanceId];
    if (!cache) {
        reject(@"NOT_FOUND", @"Cache not found", nil);
        return;
    }
    mc_unpin(cache, key.UTF8String);
    resolve(nil);
}

RCT_EXPORT_METHOD(setEvictionGranularity:(double)instanceId
                  key:(NSString *)key
                  granularity:(NSString *)granularity
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject) {
    mc_cache_t cache = [self cacheForInstance:(int)instanceId];
    if (!cache) {
        reject(@"ERR_NOT_FOUND", @"Instance not found", nil);
        return;
    }
    mc_set_video_eviction_granularity(cache, key.UTF8String, granularity.UTF8String);
    resolve(nil);
}

RCT_EXPORT_METHOD(listChunks:(double)instanceId
                  key:(NSString *)key
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject) {
    mc_cache_t cache = [self cacheForInstance:(int)instanceId];
    if (!cache) {
        reject(@"ERR_NOT_FOUND", @"Instance not found", nil);
        return;
    }
    mc_entry_t entries[500];
    int count = mc_list_chunks(cache, key.UTF8String, entries, 500);
    NSMutableArray *arr = [NSMutableArray array];
    for (int i = 0; i < count; i++) {
        mc_entry_t e = entries[i];
        NSMutableDictionary *dict = [NSMutableDictionary dictionary];
        dict[@"key"] = [NSString stringWithUTF8String:e.key];
        dict[@"url"] = [NSString stringWithUTF8String:e.url];
        dict[@"totalSize"] = @(e.total_size);
        dict[@"cachedBytes"] = @(e.cached_bytes);
        dict[@"complete"] = @(e.complete != 0);
        dict[@"createdAt"] = @(e.created_at);
        dict[@"lastAccessedAt"] = @(e.last_accessed_at);
        dict[@"expiresAt"] = @(e.expires_at);
        dict[@"pinned"] = @(e.pinned != 0);
        dict[@"chunkIndex"] = @(e.chunk_index);
        if (e.filename) dict[@"filename"] = [NSString stringWithUTF8String:e.filename];
        [arr addObject:dict];
    }
    resolve(arr);
}

RCT_EXPORT_BLOCKING_SYNCHRONOUS_METHOD(invalidateByTag:(int)instanceId tag:(NSString *)tag) {
    mc_cache_t cache = [self cacheForInstance:instanceId];
    if (!cache) return @(0);
    return @(mc_invalidate_by_tag(cache, tag.UTF8String));
}

RCT_EXPORT_METHOD(clear:(int)instanceId) {
    mc_cache_t cache = [self cacheForInstance:instanceId];
    if (cache) mc_clear(cache);
}

RCT_EXPORT_BLOCKING_SYNCHRONOUS_METHOD(stats:(int)instanceId) {
    mc_cache_t cache = [self cacheForInstance:instanceId];
    if (!cache) return @{};
    return statsToDict(mc_get_stats(cache));
}

RCT_EXPORT_BLOCKING_SYNCHRONOUS_METHOD(metrics:(int)instanceId) {
    mc_cache_t cache = [self cacheForInstance:instanceId];
    if (!cache) return @{};
    return metricsToDict(mc_get_metrics(cache));
}

RCT_EXPORT_METHOD(resetMetrics:(int)instanceId) {
    mc_cache_t cache = [self cacheForInstance:instanceId];
    if (cache) mc_reset_metrics(cache);
}

RCT_EXPORT_BLOCKING_SYNCHRONOUS_METHOD(listAll:(int)instanceId) {
    mc_cache_t cache = [self cacheForInstance:instanceId];
    if (!cache) return @[];

    int count = mc_entry_count(cache);
    if (count <= 0) return @[];

    int bufSize = count + 16;
    std::vector<mc_entry_t> raw(bufSize);
    int actual = mc_list_all(cache, raw.data(), bufSize);

    NSMutableArray *result = [NSMutableArray arrayWithCapacity:actual];
    for (int i = 0; i < actual; i++) {
        [result addObject:entryToDict(raw[i])];
    }
    return [result copy];
}

RCT_EXPORT_BLOCKING_SYNCHRONOUS_METHOD(getEntry:(int)instanceId key:(NSString*)key) {
    mc_cache_t cache = [self cacheForInstance:instanceId];
    if (!cache) return [NSNull null];

    mc_entry_t raw;
    int found = mc_get_entry(cache, [key UTF8String], &raw);
    if (!found) return [NSNull null];

    return entryToDict(raw);
}

RCT_EXPORT_BLOCKING_SYNCHRONOUS_METHOD(sync:(int)instanceId removeOrphans:(BOOL)removeOrphans) {
    mc_cache_t cache = [self cacheForInstance:instanceId];
    if (!cache) return @{};
    mc_sync_result_t r = mc_sync(cache, removeOrphans ? 1 : 0);
    return @{
        @"orphanedEntries": @(r.orphaned_entries),
        @"orphanedFiles": @(r.orphaned_files),
        @"removedFiles": @(r.removed_files),
    };
}

RCT_EXPORT_METHOD(cancelDownload:(int)instanceId key:(NSString *)key) {
    mc_cache_t cache = [self cacheForInstance:instanceId];
    if (cache) mc_cancel_download(cache, key.UTF8String);
}

RCT_EXPORT_METHOD(cancelAllDownloads:(int)instanceId) {
    mc_cache_t cache = [self cacheForInstance:instanceId];
    if (cache) mc_cancel_download(cache, "");
}

RCT_EXPORT_BLOCKING_SYNCHRONOUS_METHOD(createVideoSource:(int)instanceId key:(NSString *)key url:(NSString *)url) {
    mc_cache_t cache = [self cacheForInstance:instanceId];
    if (!cache) return @{};
    mc_get_result_t r = mc_get(cache, url.UTF8String, NULL);
    NSString *uri = r.uri ? [NSString stringWithUTF8String:r.uri] : @"";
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
    mc_cache_t cache = [self cacheForInstance:instanceId];
    if (!cache) return @(-1);

    int listenerId = _nextListenerId++;

    MCRNEventContext *ctx = (MCRNEventContext *)malloc(sizeof(MCRNEventContext));
    ctx->module = (__bridge void *)self;
    ctx->instanceId = instanceId;

    int nativeId = mc_on_event(cache, eventType,
        [](int rawType, const char* keyPtr, int64_t sizeBytes, double percent, void* userData) {
            MCRNEventContext *ctx = (MCRNEventContext *)userData;
            MediaCacheModule *strongSelf = (__bridge MediaCacheModule *)ctx->module;
            if (!strongSelf || !strongSelf->_hasListeners) return;
            NSString *key = keyPtr ? [NSString stringWithUTF8String:keyPtr] : @"";
            NSDictionary *body = @{
                @"instanceId": @(ctx->instanceId),
                @"type": @(rawType),
                @"key": key,
                @"sizeBytes": @((double)sizeBytes),
                @"percent": @(percent),
            };
            [strongSelf sendEventWithName:@"MediaCacheEvent" body:body];
        },
        ctx);

    _eventContexts[@(listenerId)] = [NSValue valueWithPointer:ctx];
    _listeners[@(instanceId)][@(listenerId)] = @(nativeId);
    return @(listenerId);
}

RCT_EXPORT_METHOD(removeListener:(int)instanceId listenerId:(int)listenerId) {
    mc_cache_t cache = [self cacheForInstance:instanceId];
    if (!cache) return;
    NSNumber *nativeId = _listeners[@(instanceId)][@(listenerId)];
    if (nativeId) {
        mc_remove_event(cache, nativeId.intValue);
        [_listeners[@(instanceId)] removeObjectForKey:@(listenerId)];
    }
    NSValue *ctxVal = _eventContexts[@(listenerId)];
    if (ctxVal) {
        free([ctxVal pointerValue]);
        [_eventContexts removeObjectForKey:@(listenerId)];
    }
}

// --- Streaming sessions ---

RCT_EXPORT_BLOCKING_SYNCHRONOUS_METHOD(createStreamingSession:(int)instanceId
                                       key:(NSString *)key
                                       url:(NSString *)url
                                       prefetchStrategy:(int)prefetchStrategy
                                       cacheStrategy:(int)cacheStrategy) {
    mc_cache_t cache = [self cacheForInstance:instanceId];
    if (!cache) return @(-1);
    int sessionId = _nextSessionId++;
    mc_session_t session = mc_create_session(cache, key.UTF8String,
                                                url.UTF8String, prefetchStrategy, cacheStrategy);
    _sessions[@(instanceId)][@(sessionId)] = [NSValue valueWithPointer:session];
    return @(sessionId);
}

RCT_EXPORT_METHOD(destroyStreamingSession:(int)instanceId sessionId:(int)sessionId) {
    NSValue *val = _sessions[@(instanceId)][@(sessionId)];
    if (val) {
        mc_session_t session = (mc_session_t)[val pointerValue];
        mc_destroy_session(session);
        [_sessions[@(instanceId)] removeObjectForKey:@(sessionId)];
    }
}

RCT_EXPORT_BLOCKING_SYNCHRONOUS_METHOD(getBufferedRanges:(int)instanceId key:(NSString *)key) {
    mc_cache_t cache = [self cacheForInstance:instanceId];
    if (!cache) return @[];
    int64_t ranges[256];
    int count = mc_get_buffered_ranges(cache, key.UTF8String, ranges, 128);
    NSMutableArray *result = [NSMutableArray arrayWithCapacity:count];
    for (int i = 0; i < count; i++) {
        [result addObject:@{
            @"start": @((double)ranges[i * 2]),
            @"end": @((double)ranges[i * 2 + 1]),
        }];
    }
    return [result copy];
}

RCT_EXPORT_BLOCKING_SYNCHRONOUS_METHOD(getTotalSize:(int)instanceId key:(NSString *)key) {
    mc_cache_t cache = [self cacheForInstance:instanceId];
    if (!cache) return @(-1);
    int totalCount = mc_entry_count(cache);
    if (totalCount <= 0) return @(-1);
    std::vector<mc_entry_t> all(totalCount + 4);
    int actual = mc_list_all(cache, all.data(), totalCount + 4);
    std::string keyStr = key.UTF8String;
    for (int i = 0; i < actual; i++) {
        if (all[i].key && keyStr == all[i].key) {
            return @((double)all[i].total_size);
        }
    }
    return @(-1);
}

RCT_EXPORT_METHOD(requestRange:(int)instanceId sessionId:(int)sessionId start:(double)start end:(double)end) {
    NSValue *val = _sessions[@(instanceId)][@(sessionId)];
    if (val) {
        mc_session_t session = (mc_session_t)[val pointerValue];
        mc_request_range(session, (int64_t)start, (int64_t)end);
    }
}

RCT_EXPORT_METHOD(sessionPlayerIdle:(int)instanceId sessionId:(int)sessionId) {
    NSValue *val = _sessions[@(instanceId)][@(sessionId)];
    if (val) {
        mc_session_t session = (mc_session_t)[val pointerValue];
        mc_session_player_idle(session);
    }
}

@end
