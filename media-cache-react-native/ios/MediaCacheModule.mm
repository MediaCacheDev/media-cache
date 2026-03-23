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
        @"bandwidthSaved": @(m.bandwidth_saved),
        @"avgCacheLatencyMs": @(m.avg_cache_latency_ms),
        @"avgNetworkLatencyMs": @(m.avg_network_latency_ms),
        @"totalErrors": @(m.total_errors),
        @"failedDownloads": @(m.failed_downloads),
    };
}

static NSDictionary* entryToDict(mc_entry_t e) {
    return @{
        @"key": e.key ? [NSString stringWithUTF8String:e.key] : @"",
        @"url": e.url ? [NSString stringWithUTF8String:e.url] : @"",
        @"totalSize": @(e.total_size),
        @"cachedBytes": @(e.cached_bytes),
        @"complete": @(e.complete != 0),
        @"createdAt": @(e.created_at),
        @"lastAccessedAt": @(e.last_accessed_at),
        @"expiresAt": @(e.expires_at),
    };
}

@interface MediaCacheModule : RCTEventEmitter <RCTBridgeModule>
@end

@implementation MediaCacheModule {
    mc_cache_t _cache;
    NSMutableDictionary<NSNumber*, NSNumber*> *_listeners;
    NSMutableDictionary<NSNumber*, NSValue*> *_sessions;
    int _nextListenerId;
    int _nextSessionId;
    BOOL _hasListeners;
}

RCT_EXPORT_MODULE(MediaCacheNative)

+ (BOOL)requiresMainQueueSetup {
    return NO;
}

- (instancetype)init {
    self = [super init];
    if (self) {
        _cache = NULL;
        _listeners = [NSMutableDictionary new];
        _sessions = [NSMutableDictionary new];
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

- (mc_cache_t)getCache {
    if (!_cache) {
        NSString *basePath = [NSSearchPathForDirectoriesInDomains(NSCachesDirectory, NSUserDomainMask, YES)
                              firstObject];
        basePath = [basePath stringByAppendingPathComponent:@"mediacache"];

        [[NSFileManager defaultManager] createDirectoryAtPath:basePath
                                  withIntermediateDirectories:YES
                                                   attributes:nil
                                                        error:nil];

        _cache = mc_create_with_urlsession(basePath.UTF8String, 500 * 1024 * 1024);
    }
    return _cache;
}

- (void)dealloc {
    for (NSValue *val in _sessions.allValues) {
        mc_session_t session = (mc_session_t)[val pointerValue];
        mc_destroy_session(session);
    }
    [_sessions removeAllObjects];

    if (_cache) {
        for (NSNumber *lid in _listeners.allValues) {
            mc_remove_event(_cache, lid.intValue);
        }
        mc_destroy(_cache);
        _cache = NULL;
    }
}

RCT_EXPORT_BLOCKING_SYNCHRONOUS_METHOD(has:(NSString *)key) {
    return @(mc_has([self getCache], key.UTF8String) != 0);
}

RCT_EXPORT_METHOD(get:(NSString *)url
                  strategy:(int)strategy
                  ttl:(double)ttl
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject) {
    dispatch_async(dispatch_get_global_queue(DISPATCH_QUEUE_PRIORITY_DEFAULT, 0), ^{
        @try {
            mc_get_result_t r = mc_get([self getCache], url.UTF8String, strategy, (int64_t)ttl);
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

RCT_EXPORT_METHOD(invalidate:(NSString *)key) {
    mc_invalidate([self getCache], key.UTF8String);
}

RCT_EXPORT_BLOCKING_SYNCHRONOUS_METHOD(invalidateByTag:(NSString *)tag) {
    return @(mc_invalidate_by_tag([self getCache], tag.UTF8String));
}

RCT_EXPORT_METHOD(clear) {
    mc_clear([self getCache]);
}

RCT_EXPORT_BLOCKING_SYNCHRONOUS_METHOD(stats) {
    return statsToDict(mc_get_stats([self getCache]));
}

RCT_EXPORT_BLOCKING_SYNCHRONOUS_METHOD(metrics) {
    return metricsToDict(mc_get_metrics([self getCache]));
}

RCT_EXPORT_METHOD(resetMetrics) {
    mc_reset_metrics([self getCache]);
}

RCT_EXPORT_BLOCKING_SYNCHRONOUS_METHOD(listAll) {
    mc_cache_t cache = [self getCache];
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

RCT_EXPORT_BLOCKING_SYNCHRONOUS_METHOD(sync:(BOOL)removeOrphans) {
    mc_sync_result_t r = mc_sync([self getCache], removeOrphans ? 1 : 0);
    return @{
        @"orphanedEntries": @(r.orphaned_entries),
        @"orphanedFiles": @(r.orphaned_files),
        @"removedFiles": @(r.removed_files),
    };
}

RCT_EXPORT_METHOD(cancelDownload:(NSString *)key) {
    mc_cancel_download([self getCache], key.UTF8String);
}

RCT_EXPORT_METHOD(cancelAllDownloads) {
    mc_cancel_download([self getCache], "");
}

RCT_EXPORT_BLOCKING_SYNCHRONOUS_METHOD(createVideoSource:(NSString *)key url:(NSString *)url) {
    mc_get_result_t r = mc_get([self getCache], url.UTF8String, 0, 0);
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

RCT_EXPORT_BLOCKING_SYNCHRONOUS_METHOD(on:(int)eventType) {
    int listenerId = _nextListenerId++;

    __weak typeof(self) weakSelf = self;
    int nativeId = mc_on_event([self getCache], eventType,
        [](int rawType, const char* keyPtr, int64_t sizeBytes, double percent, void* userData) {
            MediaCacheModule *strongSelf = (__bridge MediaCacheModule *)userData;
            if (!strongSelf || !strongSelf->_hasListeners) return;
            NSString *key = keyPtr ? [NSString stringWithUTF8String:keyPtr] : @"";
            NSDictionary *body = @{
                @"type": @(rawType),
                @"key": key,
                @"sizeBytes": @((double)sizeBytes),
                @"percent": @(percent),
            };
            [strongSelf sendEventWithName:@"MediaCacheEvent" body:body];
        },
        (__bridge void *)weakSelf);

    _listeners[@(listenerId)] = @(nativeId);
    return @(listenerId);
}

RCT_EXPORT_METHOD(removeListener:(int)listenerId) {
    NSNumber *nativeId = _listeners[@(listenerId)];
    if (nativeId) {
        mc_remove_event([self getCache], nativeId.intValue);
        [_listeners removeObjectForKey:@(listenerId)];
    }
}

// Streaming session API

RCT_EXPORT_BLOCKING_SYNCHRONOUS_METHOD(createStreamingSession:(NSString *)key
                                       url:(NSString *)url
                                       prefetchStrategy:(int)prefetchStrategy) {
    int sessionId = _nextSessionId++;
    mc_session_t session = mc_create_session_ex([self getCache], key.UTF8String,
                                                 url.UTF8String, prefetchStrategy);
    _sessions[@(sessionId)] = [NSValue valueWithPointer:session];
    return @(sessionId);
}

RCT_EXPORT_METHOD(destroyStreamingSession:(int)sessionId) {
    NSValue *val = _sessions[@(sessionId)];
    if (val) {
        mc_session_t session = (mc_session_t)[val pointerValue];
        mc_destroy_session(session);
        [_sessions removeObjectForKey:@(sessionId)];
    }
}

RCT_EXPORT_BLOCKING_SYNCHRONOUS_METHOD(getBufferedRanges:(NSString *)key) {
    int64_t ranges[256];
    int count = mc_get_buffered_ranges([self getCache], key.UTF8String, ranges, 128);
    NSMutableArray *result = [NSMutableArray arrayWithCapacity:count];
    for (int i = 0; i < count; i++) {
        [result addObject:@{
            @"start": @((double)ranges[i * 2]),
            @"end": @((double)ranges[i * 2 + 1]),
        }];
    }
    return [result copy];
}

RCT_EXPORT_BLOCKING_SYNCHRONOUS_METHOD(getTotalSize:(NSString *)key) {
    mc_cache_t cache = [self getCache];
    mc_entry_t entries[1];
    int count = mc_list_all(cache, entries, 1);
    // Search all entries for the matching key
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

RCT_EXPORT_METHOD(requestRange:(int)sessionId start:(double)start end:(double)end) {
    NSValue *val = _sessions[@(sessionId)];
    if (val) {
        mc_session_t session = (mc_session_t)[val pointerValue];
        mc_request_range(session, (int64_t)start, (int64_t)end);
    }
}

RCT_EXPORT_METHOD(sessionPlayerIdle:(int)sessionId) {
    NSValue *val = _sessions[@(sessionId)];
    if (val) {
        mc_session_t session = (mc_session_t)[val pointerValue];
        mc_session_player_idle(session);
    }
}

@end
