#import <Flutter/Flutter.h>
#import <MediaCacheKit/CMediaCache.h>

typedef struct {
    void *plugin;
    long long cachePtr;
} MCFlutterEventContext;

static void mc_flutter_event_callback(int event_type, const char *key,
                                      int64_t size_bytes, double percent,
                                      void *user_data);

@interface FlutterMediaCachePlugin : NSObject <FlutterPlugin, FlutterStreamHandler>
@property (nonatomic, copy) FlutterEventSink eventSink;
@end

@implementation FlutterMediaCachePlugin {
    NSMutableDictionary<NSNumber*, NSValue*> *_eventContexts;
}

#pragma mark - Helpers

static inline long long llArg(NSDictionary *args, NSString *key) {
    id val = args[key];
    if (!val || val == [NSNull null]) return 0;
    return [val longLongValue];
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

static inline BOOL boolArg(NSDictionary *args, NSString *key, BOOL fallback) {
    id val = args[key];
    if (!val || val == [NSNull null]) return fallback;
    return [val boolValue];
}

static NSString *toJSON(id obj) {
    NSData *d = [NSJSONSerialization dataWithJSONObject:obj options:0 error:nil];
    return [[NSString alloc] initWithData:d encoding:NSUTF8StringEncoding];
}

#pragma mark - Registration

+ (void)registerWithRegistrar:(NSObject<FlutterPluginRegistrar> *)registrar {
    FlutterMethodChannel *method =
        [FlutterMethodChannel methodChannelWithName:@"flutter_media_cache"
                                    binaryMessenger:[registrar messenger]];
    FlutterEventChannel *event =
        [FlutterEventChannel eventChannelWithName:@"flutter_media_cache/events"
                                  binaryMessenger:[registrar messenger]];
    FlutterMediaCachePlugin *instance = [[FlutterMediaCachePlugin alloc] init];
    instance->_eventContexts = [NSMutableDictionary new];
    [registrar addMethodCallDelegate:instance channel:method];
    [event setStreamHandler:instance];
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
        else if ([m isEqualToString:@"createConnectivityObserver"]) {
            void *obs = mc_create_connectivity_observer();
            result(@((long long)(intptr_t)obs));
        }
        else if ([m isEqualToString:@"destroyConnectivityObserver"]) {
            mc_destroy_connectivity_observer((void *)(intptr_t)llArg(args, @"ptr"));
            result(nil);
        }
        else if ([m isEqualToString:@"setOnline"]) {
            mc_set_online((void *)(intptr_t)llArg(args, @"ptr"),
                          boolArg(args, @"online", YES) ? 1 : 0);
            result(nil);
        }
        else if ([m isEqualToString:@"get"])                     { [self handleGet:args result:result]; }
        else if ([m isEqualToString:@"has"]) {
            mc_cache_t c = (void *)(intptr_t)llArg(args, @"cachePtr");
            result(@(mc_has(c, [strArg(args, @"key") UTF8String]) != 0));
        }
        else if ([m isEqualToString:@"invalidate"]) {
            mc_invalidate((void *)(intptr_t)llArg(args, @"cachePtr"),
                          [strArg(args, @"key") UTF8String]);
            result(nil);
        }
        else if ([m isEqualToString:@"pin"]) {
            NSString *key = args[@"key"];
            if (!key) {
                result([FlutterError errorWithCode:@"ARG" message:@"key required" details:nil]);
                return;
            }
            mc_pin((void *)(intptr_t)llArg(args, @"cachePtr"), [key UTF8String]);
            result(nil);
        }
        else if ([m isEqualToString:@"unpin"]) {
            NSString *key = args[@"key"];
            if (!key) {
                result([FlutterError errorWithCode:@"ARG" message:@"key required" details:nil]);
                return;
            }
            mc_unpin((void *)(intptr_t)llArg(args, @"cachePtr"), [key UTF8String]);
            result(nil);
        }
        else if ([m isEqualToString:@"setEvictionGranularity"]) {
            NSString *key = args[@"key"];
            NSString *granularity = args[@"granularity"];
            mc_set_video_eviction_granularity((void *)(intptr_t)llArg(args, @"cachePtr"),
                                              key.UTF8String, granularity.UTF8String);
            result(nil);
        }
        else if ([m isEqualToString:@"listChunks"]) {
            NSString *key = args[@"key"];
            mc_cache_t cache = (void *)(intptr_t)llArg(args, @"cachePtr");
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
            result(toJSON(arr));
        }
        else if ([m isEqualToString:@"invalidateByTag"]) {
            result(@(mc_invalidate_by_tag((void *)(intptr_t)llArg(args, @"cachePtr"),
                                          [strArg(args, @"tag") UTF8String])));
        }
        else if ([m isEqualToString:@"clear"]) {
            mc_clear((void *)(intptr_t)llArg(args, @"cachePtr"));
            result(nil);
        }
        else if ([m isEqualToString:@"getStats"])                { [self handleGetStats:args result:result]; }
        else if ([m isEqualToString:@"getMetrics"])              { [self handleGetMetrics:args result:result]; }
        else if ([m isEqualToString:@"resetMetrics"]) {
            mc_reset_metrics((void *)(intptr_t)llArg(args, @"cachePtr"));
            result(nil);
        }
        else if ([m isEqualToString:@"entryCount"]) {
            result(@(mc_entry_count((void *)(intptr_t)llArg(args, @"cachePtr"))));
        }
        else if ([m isEqualToString:@"listAll"])                 { [self handleListAll:args result:result]; }
        else if ([m isEqualToString:@"sync"])                    { [self handleSync:args result:result]; }
        else if ([m isEqualToString:@"enqueueDownload"]) {
            mc_cache_t c = (void *)(intptr_t)llArg(args, @"cachePtr");
            mc_enqueue_download(c,
                                [strArg(args, @"key") UTF8String],
                                [strArg(args, @"url") UTF8String],
                                llArg(args, @"rangeStart"),
                                llArg(args, @"rangeEnd"),
                                intArg(args, @"priority", 1));
            result(nil);
        }
        else if ([m isEqualToString:@"cancelDownload"]) {
            mc_cancel_download((void *)(intptr_t)llArg(args, @"cachePtr"),
                               [strArg(args, @"key") UTF8String]);
            result(nil);
        }
        else if ([m isEqualToString:@"createSession"]) {
            mc_cache_t c = (void *)(intptr_t)llArg(args, @"cachePtr");
            mc_session_t s = mc_create_session(c,
                                               [strArg(args, @"key") UTF8String],
                                               [strArg(args, @"url") UTF8String],
                                               intArg(args, @"prefetchStrategy", 0),
                                               intArg(args, @"cacheStrategy", 0));
            result(@((long long)(intptr_t)s));
        }
        else if ([m isEqualToString:@"destroySession"]) {
            mc_destroy_session((void *)(intptr_t)llArg(args, @"sessionPtr"));
            result(nil);
        }
        else if ([m isEqualToString:@"readBlocking"])            { [self handleReadBlocking:args result:result]; }
        else if ([m isEqualToString:@"requestRange"]) {
            mc_request_range((void *)(intptr_t)llArg(args, @"sessionPtr"),
                             llArg(args, @"start"), llArg(args, @"end"));
            result(nil);
        }
        else if ([m isEqualToString:@"sessionPlayerIdle"]) {
            mc_session_player_idle((void *)(intptr_t)llArg(args, @"sessionPtr"));
            result(nil);
        }
        else if ([m isEqualToString:@"getTotalSize"]) {
            result(@(mc_get_total_size((void *)(intptr_t)llArg(args, @"cachePtr"),
                                       [strArg(args, @"key") UTF8String])));
        }
        else if ([m isEqualToString:@"getBufferedRanges"])       { [self handleGetBufferedRanges:args result:result]; }
        else if ([m isEqualToString:@"onEvent"])                 { [self handleOnEvent:args result:result]; }
        else if ([m isEqualToString:@"removeEvent"]) {
            int lid = intArg(args, @"listenerId", 0);
            mc_remove_event((void *)(intptr_t)llArg(args, @"cachePtr"), lid);
            NSValue *ctxVal = _eventContexts[@(lid)];
            if (ctxVal) {
                free([ctxVal pointerValue]);
                [_eventContexts removeObjectForKey:@(lid)];
            }
            result(nil);
        }
        else { result(FlutterMethodNotImplemented); }
    } @catch (NSException *ex) {
        result([FlutterError errorWithCode:@"NATIVE_ERROR" message:ex.reason details:nil]);
    }
}

#pragma mark - create / destroy

- (void)handleCreate:(NSDictionary *)args result:(FlutterResult)result {
    mc_config_t cfg;
    memset(&cfg, 0, sizeof(cfg));

    NSString *basePath = strArg(args, @"basePath");
    cfg.base_path               = [basePath UTF8String];
    cfg.max_size_bytes          = llArg(args, @"maxSizeBytes");
    cfg.default_strategy        = intArg(args, @"defaultStrategy", 0);
    cfg.default_ttl             = llArg(args, @"defaultTTL");
    cfg.max_concurrent_downloads = intArg(args, @"maxConcurrentDownloads", 6);
    cfg.cleanup_interval_ms     = llArg(args, @"cleanupIntervalMs");
    cfg.debug                   = intArg(args, @"debug", 0);
    cfg.http                    = NULL;

    cfg.retry.enabled            = intArg(args, @"retryEnabled", 0);
    cfg.retry.max_retries        = intArg(args, @"retryMaxRetries", 3);
    cfg.retry.backoff            = intArg(args, @"retryBackoff", 1);
    cfg.retry.backoff_delay_ms   = llArg(args, @"retryBackoffDelayMs");
    cfg.retry.retry_on_reconnect = intArg(args, @"retryOnReconnect", 0);

    cfg.eviction_policy     = intArg(args, @"evictionPolicy", 2);
    cfg.decay_half_life_ms  = llArg(args, @"decayHalfLifeMs");
    if (cfg.decay_half_life_ms <= 0) cfg.decay_half_life_ms = 604800000;
    cfg.size_weight         = [args[@"sizeWeight"] doubleValue];
    cfg.age_weight          = [args[@"ageWeight"] doubleValue];

    cfg.proactive_sweep_enabled        = intArg(args, @"proactiveSweepEnabled", 0);
    cfg.proactive_sweep_target_pct     = [args[@"proactiveSweepTargetPct"] doubleValue];
    cfg.proactive_sweep_interval_hours = [args[@"proactiveSweepIntervalHours"] doubleValue];
    cfg.idle_decay_enabled             = intArg(args, @"idleDecayEnabled", 0);
    cfg.idle_decay_half_life_days      = [args[@"idleDecayHalfLifeDays"] doubleValue];
    cfg.idle_decay_min_budget_bytes    = llArg(args, @"idleDecayMinBudgetBytes");
    cfg.idle_decay_sweep_interval_hours = [args[@"idleDecaySweepIntervalHours"] doubleValue];

    cfg.video_chunking_enabled = [args[@"videoChunkingEnabled"] boolValue] ? 1 : 0;
    cfg.video_chunk_size_bytes = [args[@"videoChunkSizeBytes"] longLongValue];
    if (args[@"videoChunkDefaultEvictionGranularity"]) {
        cfg.video_chunk_default_eviction_granularity = [args[@"videoChunkDefaultEvictionGranularity"] UTF8String];
    }

    void *connectivityPtr = NULL;
    if (cfg.retry.enabled && cfg.retry.retry_on_reconnect) {
        connectivityPtr = mc_create_connectivity_observer();
        cfg.connectivity = connectivityPtr;
    }

    mc_cache_t cache = mc_create_with_urlsession(&cfg);

    result(@{
        @"cachePtr": @((long long)(intptr_t)cache),
        @"connectivityPtr": @((long long)(intptr_t)connectivityPtr),
    });
}

- (void)handleDestroy:(NSDictionary *)args result:(FlutterResult)result {
    mc_cache_t cache = (void *)(intptr_t)llArg(args, @"cachePtr");
    long long connPtr = llArg(args, @"connectivityPtr");
    mc_destroy(cache);
    if (connPtr != 0) {
        mc_destroy_connectivity_observer((void *)(intptr_t)connPtr);
    }
    result(nil);
}

#pragma mark - get

- (void)handleGet:(NSDictionary *)args result:(FlutterResult)result {
    mc_cache_t cache = (void *)(intptr_t)llArg(args, @"cachePtr");
    NSString *url = strArg(args, @"url");

    mc_get_options_t opts;
    memset(&opts, 0, sizeof(opts));
    opts.strategy               = intArg(args, @"strategy", 0);
    opts.ttl                    = llArg(args, @"ttl");
    opts.ignore_server_headers  = intArg(args, @"ignoreServerHeaders", 0);

    id ckVal = args[@"cacheKey"];
    NSString *ckStr = (ckVal && ckVal != [NSNull null]) ? ckVal : nil;
    opts.cache_key = ckStr ? [ckStr UTF8String] : NULL;

    id intVal = args[@"integrity"];
    NSString *intStr = (intVal && intVal != [NSNull null]) ? intVal : nil;
    opts.integrity = intStr ? [intStr UTF8String] : NULL;

    NSArray *tags = args[@"tags"];
    const char **tagPtrs = NULL;
    if ([tags isKindOfClass:[NSArray class]] && tags.count > 0) {
        opts.tag_count = (int)tags.count;
        tagPtrs = malloc(sizeof(char *) * opts.tag_count);
        for (int i = 0; i < opts.tag_count; i++) tagPtrs[i] = [tags[i] UTF8String];
        opts.tags = tagPtrs;
    }

    NSArray *hk = args[@"headerKeys"];
    NSArray *hv = args[@"headerValues"];
    const char **hkPtrs = NULL, **hvPtrs = NULL;
    if ([hk isKindOfClass:[NSArray class]] && hk.count > 0) {
        opts.header_count = (int)hk.count;
        hkPtrs = malloc(sizeof(char *) * opts.header_count);
        hvPtrs = malloc(sizeof(char *) * opts.header_count);
        for (int i = 0; i < opts.header_count; i++) {
            hkPtrs[i] = [hk[i] UTF8String];
            hvPtrs[i] = [hv[i] UTF8String];
        }
        opts.header_keys   = hkPtrs;
        opts.header_values = hvPtrs;
    }

    mc_get_result_t r = mc_get(cache, [url UTF8String], &opts);

    free(tagPtrs);
    free(hkPtrs);
    free(hvPtrs);

    NSDictionary *dict = @{
        @"uri":       r.uri  ? [NSString stringWithUTF8String:r.uri]  : @"",
        @"fromCache": r.from_cache ? @YES : @NO,
        @"sizeBytes": @(r.size_bytes),
        @"key":       r.key  ? [NSString stringWithUTF8String:r.key]  : @"",
        @"error":     r.error ? [NSString stringWithUTF8String:r.error] : [NSNull null],
    };
    result(toJSON(dict));
}

#pragma mark - stats / metrics

- (void)handleGetStats:(NSDictionary *)args result:(FlutterResult)result {
    mc_stats_t s = mc_get_stats((void *)(intptr_t)llArg(args, @"cachePtr"));
    double usage = s.max_size > 0 ? (double)s.total_size / (double)s.max_size * 100.0 : 0;
    result(toJSON(@{
        @"totalSize":        @(s.total_size),
        @"maxSize":          @(s.max_size),
        @"entryCount":       @(s.entry_count),
        @"usagePercent":     @(usage),
        @"activeDownloads":  @(s.active_downloads),
        @"queuedDownloads":  @(s.queued_downloads),
    }));
}

- (void)handleGetMetrics:(NSDictionary *)args result:(FlutterResult)result {
    mc_metrics_t mt = mc_get_metrics((void *)(intptr_t)llArg(args, @"cachePtr"));
    result(toJSON(@{
        @"totalRequests":              @(mt.total_requests),
        @"cacheHits":                  @(mt.cache_hits),
        @"cacheMisses":                @(mt.cache_misses),
        @"hitRate":                    @(mt.hit_rate),
        @"totalBytesDownloaded":       @(mt.total_bytes_downloaded),
        @"totalBytesServedFromCache":  @(mt.total_bytes_served_from_cache),
        @"bandwidthSaved":             @(mt.bandwidth_saved),
        @"bandwidthSavedPercent":      @(mt.bandwidth_saved_percent),
        @"avgCacheLatencyMs":          @(mt.avg_cache_latency_ms),
        @"avgNetworkLatencyMs":        @(mt.avg_network_latency_ms),
        @"totalErrors":                @(mt.total_errors),
        @"failedDownloads":            @(mt.failed_downloads),
        @"activeDownloads":            @(mt.active_downloads),
        @"completedDownloads":         @(mt.completed_downloads),
    }));
}

#pragma mark - listAll / sync

- (void)handleListAll:(NSDictionary *)args result:(FlutterResult)result {
    mc_cache_t cache = (void *)(intptr_t)llArg(args, @"cachePtr");
    int count = mc_entry_count(cache);
    if (count <= 0) { result(@"[]"); return; }

    mc_entry_t *entries = calloc(count, sizeof(mc_entry_t));
    int actual = mc_list_all(cache, entries, count);

    NSMutableArray *arr = [NSMutableArray arrayWithCapacity:actual];
    for (int i = 0; i < actual; i++) {
        mc_entry_t e = entries[i];
        NSMutableDictionary *dict = [NSMutableDictionary dictionaryWithDictionary:@{
            @"key":            e.key ? [NSString stringWithUTF8String:e.key] : @"",
            @"url":            e.url ? [NSString stringWithUTF8String:e.url] : @"",
            @"totalSize":      @(e.total_size),
            @"cachedBytes":    @(e.cached_bytes),
            @"complete":       e.complete ? @YES : @NO,
            @"createdAt":      @(e.created_at),
            @"lastAccessedAt": @(e.last_accessed_at),
            @"expiresAt":      @(e.expires_at),
            @"pinned":         e.pinned ? @YES : @NO,
        }];
        dict[@"chunkIndex"] = @(e.chunk_index);
        dict[@"chunkCount"] = @(e.chunk_count);
        dict[@"cachedChunkCount"] = @(e.cached_chunk_count);
        if (e.eviction_granularity) dict[@"evictionGranularity"] = [NSString stringWithUTF8String:e.eviction_granularity];
        if (e.filename) dict[@"filename"] = [NSString stringWithUTF8String:e.filename];
        [arr addObject:dict];
    }
    free(entries);
    result(toJSON(arr));
}

- (void)handleSync:(NSDictionary *)args result:(FlutterResult)result {
    mc_cache_t cache = (void *)(intptr_t)llArg(args, @"cachePtr");
    mc_sync_result_t r = mc_sync(cache, boolArg(args, @"removeOrphans", YES) ? 1 : 0);
    result(toJSON(@{
        @"orphanedEntries": @(r.orphaned_entries),
        @"orphanedFiles":   @(r.orphaned_files),
        @"removedFiles":    @(r.removed_files),
    }));
}

#pragma mark - readBlocking

- (void)handleReadBlocking:(NSDictionary *)args result:(FlutterResult)result {
    mc_cache_t cache = (void *)(intptr_t)llArg(args, @"cachePtr");
    NSString *key    = strArg(args, @"key");
    int64_t offset   = llArg(args, @"offset");
    int length       = intArg(args, @"length", 0);

    if (length <= 0) {
        result([FlutterStandardTypedData typedDataWithBytes:[NSData data]]);
        return;
    }

    uint8_t *buf = malloc((size_t)length);
    int bytesRead = mc_read_blocking(cache, [key UTF8String],
                                     offset, offset + length,
                                     buf, (size_t)length);
    if (bytesRead > 0) {
        NSData *data = [NSData dataWithBytes:buf length:(NSUInteger)bytesRead];
        free(buf);
        result([FlutterStandardTypedData typedDataWithBytes:data]);
    } else {
        free(buf);
        result([FlutterStandardTypedData typedDataWithBytes:[NSData data]]);
    }
}

#pragma mark - getBufferedRanges

- (void)handleGetBufferedRanges:(NSDictionary *)args result:(FlutterResult)result {
    mc_cache_t cache = (void *)(intptr_t)llArg(args, @"cachePtr");
    NSString *key    = strArg(args, @"key");

    enum { kMaxRanges = 256 };
    int64_t raw[kMaxRanges * 2];
    int count = mc_get_buffered_ranges(cache, [key UTF8String], raw, kMaxRanges);

    NSMutableArray *arr = [NSMutableArray arrayWithCapacity:count * 2];
    for (int i = 0; i < count; i++) {
        [arr addObject:@(raw[i * 2])];
        [arr addObject:@(raw[i * 2 + 1])];
    }
    result(arr);
}

#pragma mark - events

- (void)handleOnEvent:(NSDictionary *)args result:(FlutterResult)result {
    mc_cache_t cache = (void *)(intptr_t)llArg(args, @"cachePtr");
    long long cachePtr = llArg(args, @"cachePtr");
    int eventType    = intArg(args, @"eventType", 0);

    MCFlutterEventContext *ctx = (MCFlutterEventContext *)malloc(sizeof(MCFlutterEventContext));
    ctx->plugin = (__bridge void *)self;
    ctx->cachePtr = cachePtr;

    int lid = mc_on_event(cache, eventType, mc_flutter_event_callback, ctx);
    _eventContexts[@(lid)] = [NSValue valueWithPointer:ctx];
    result(@(lid));
}

@end

#pragma mark - C event callback

static void mc_flutter_event_callback(int event_type, const char *key,
                                      int64_t size_bytes, double percent,
                                      void *user_data) {
    MCFlutterEventContext *ctx = (MCFlutterEventContext *)user_data;
    FlutterMediaCachePlugin *plugin = (__bridge FlutterMediaCachePlugin *)ctx->plugin;
    long long cachePtr = ctx->cachePtr;
    NSString *k = key ? [NSString stringWithUTF8String:key] : @"";
    NSDictionary *evt = @{
        @"cachePtr":  @(cachePtr),
        @"type":      @(event_type),
        @"key":       k,
        @"sizeBytes": @(size_bytes),
        @"percent":   @(percent),
    };
    dispatch_async(dispatch_get_main_queue(), ^{
        FlutterEventSink sink = plugin.eventSink;
        if (sink) sink(evt);
    });
}
