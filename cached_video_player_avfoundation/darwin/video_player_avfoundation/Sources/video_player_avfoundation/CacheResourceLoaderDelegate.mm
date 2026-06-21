#import "CacheResourceLoaderDelegate.h"
#import <CMediaCache/CMediaCache.h>
#include <os/log.h>

static os_log_t mcLog(void) {
    static os_log_t log = nil;
    static dispatch_once_t onceToken;
    dispatch_once(&onceToken, ^{
        log = os_log_create("com.mediacache", "CachedVideoPlayer");
    });
    return log;
}

@interface CacheResourceLoaderDelegate ()
@property (nonatomic, assign) mc_cache_t cachePtr;
@property (nonatomic, assign) mc_session_t session;
@property (nonatomic, copy) NSString *key;
@property (nonatomic, strong) NSURL *originalURL;
@property (nonatomic, assign) int downloadMode;
@property (nonatomic, assign) BOOL contentLengthResolved;
@property (nonatomic, assign) BOOL fullDownloadStarted;
@end

@implementation CacheResourceLoaderDelegate

- (instancetype)initWithCachePtr:(mc_cache_ptr)cachePtr
                             key:(NSString *)key
                     originalURL:(NSURL *)originalURL
                   contentLength:(int64_t)contentLength
                     contentType:(NSString *)contentType
                downloadMode:(int)downloadMode
                   cacheStrategy:(int)cacheStrategy
               streamOptionsJson:(nullable NSString *)streamOptionsJson
             evictionGranularity:(nullable NSString *)evictionGranularity {
    self = [super init];
    if (self) {
        _cachePtr = (mc_cache_t)cachePtr;
        _key = [key copy];
        _originalURL = originalURL;
        _contentLength = contentLength;
        _contentType = [contentType copy];
        _downloadMode = downloadMode;
        _contentLengthResolved = NO;
        _fullDownloadStarted = NO;

        const char *keyC = key.UTF8String;
        const char *urlC = originalURL.absoluteString.UTF8String;

        BOOL hasOpts = (streamOptionsJson.length > 0) || (evictionGranularity.length > 0);
        if (!hasOpts) {
            _session = mc_create_session(_cachePtr, keyC, urlC, downloadMode, cacheStrategy);
        } else {
            _session = [self createSessionWithOptionsJson:streamOptionsJson
                                      evictionGranularity:evictionGranularity
                                             downloadMode:downloadMode
                                            cacheStrategy:cacheStrategy
                                                    keyC:keyC
                                                    urlC:urlC];
        }
    }
    return self;
}

/// Build the full per-request `mc_get_options_t` from the JSON bundle the Dart
/// controller serialized (mirrors the MethodChannel `get()` wire keys) and open
/// the streaming session via `mc_create_session_opts` so the streamed video is
/// a first-class cache entry. The C++ side copies all fields synchronously, so
/// the temporary C strings/arrays are freed right after the call. A callback
/// (`resolveSignedUrl`) can't be serialized — resolve signed URLs in Dart and
/// pass the resolved `url`.
- (mc_session_t)createSessionWithOptionsJson:(nullable NSString *)json
                         evictionGranularity:(nullable NSString *)eg
                                downloadMode:(int)downloadMode
                               cacheStrategy:(int)cacheStrategy
                                        keyC:(const char *)keyC
                                        urlC:(const char *)urlC {
    mc_get_options_t opts;
    memset(&opts, 0, sizeof(opts));
    opts.ttl = MC_TTL_UNSET;
    opts.include_query_string = -1;
    opts.priority = 1;            // Normal (memset leaves 0 = High)
    opts.strategy = cacheStrategy;
    opts.strategy_set = 1;
    opts.priority_set = 1;

    NSDictionary *dict = nil;
    if (json.length > 0) {
        NSData *data = [json dataUsingEncoding:NSUTF8StringEncoding];
        id obj = [NSJSONSerialization JSONObjectWithData:data options:0 error:nil];
        if ([obj isKindOfClass:[NSDictionary class]]) {
            dict = obj;
        }
    }

    // Keep NSStrings alive so their UTF8String buffers stay valid for the call.
    NSMutableArray<NSString *> *hold = [NSMutableArray array];
    const char **tags = NULL;
    const char **headerKeys = NULL;
    const char **headerValues = NULL;

    if (dict) {
        NSNumber *strategy = dict[@"strategy"];
        if ([strategy isKindOfClass:[NSNumber class]]) opts.strategy = strategy.intValue;
        NSNumber *ttl = dict[@"ttl"];
        if ([ttl isKindOfClass:[NSNumber class]]) opts.ttl = ttl.longLongValue;
        NSString *cacheKey = dict[@"cacheKey"];
        if ([cacheKey isKindOfClass:[NSString class]]) {
            [hold addObject:cacheKey];
            opts.cache_key = cacheKey.UTF8String;
        }
        NSNumber *ish = dict[@"ignoreServerHeaders"];
        if ([ish isKindOfClass:[NSNumber class]]) opts.ignore_server_headers = ish.intValue != 0 ? 1 : 0;
        NSNumber *pinned = dict[@"pinned"];
        if ([pinned isKindOfClass:[NSNumber class]]) opts.pinned = pinned.boolValue ? 1 : 0;
        NSNumber *iqs = dict[@"includeQueryString"];
        if ([iqs isKindOfClass:[NSNumber class]]) opts.include_query_string = iqs.boolValue ? 1 : 0;
        NSNumber *priority = dict[@"priority"];
        if ([priority isKindOfClass:[NSNumber class]]) opts.priority = priority.intValue;
        NSString *retry = dict[@"retryConfigJson"];
        if ([retry isKindOfClass:[NSString class]] && retry.length > 0) {
            [hold addObject:retry];
            opts.retry_config_json = retry.UTF8String;
        }

        NSArray *tagArr = dict[@"tags"];
        if ([tagArr isKindOfClass:[NSArray class]] && tagArr.count > 0) {
            int n = (int)tagArr.count;
            tags = (const char **)malloc(sizeof(char *) * n);
            for (int i = 0; i < n; i++) {
                NSString *t = tagArr[i];
                [hold addObject:t];
                tags[i] = t.UTF8String;
            }
            opts.tags = tags;
            opts.tag_count = n;
        }

        NSArray *hk = dict[@"headerKeys"];
        NSArray *hv = dict[@"headerValues"];
        if ([hk isKindOfClass:[NSArray class]] && [hv isKindOfClass:[NSArray class]] && hk.count > 0) {
            int n = (int)MIN(hk.count, hv.count);
            headerKeys = (const char **)malloc(sizeof(char *) * n);
            headerValues = (const char **)malloc(sizeof(char *) * n);
            for (int i = 0; i < n; i++) {
                NSString *k = hk[i];
                NSString *v = hv[i];
                [hold addObject:k];
                [hold addObject:v];
                headerKeys[i] = k.UTF8String;
                headerValues[i] = v.UTF8String;
            }
            opts.header_keys = headerKeys;
            opts.header_values = headerValues;
            opts.header_count = n;
        }
        NSNumber *pfBytes = dict[@"prefetchBytes"];
        if ([pfBytes isKindOfClass:[NSNumber class]]) opts.prefetch_bytes = pfBytes.longLongValue;
        NSNumber *pfSeconds = dict[@"prefetchSeconds"];
        if ([pfSeconds isKindOfClass:[NSNumber class]]) opts.prefetch_seconds = pfSeconds.longLongValue;
        NSString *vsm = dict[@"videoStorageMode"];
        if ([vsm isKindOfClass:[NSString class]] && vsm.length > 0) {
            [hold addObject:vsm];
            opts.video_storage_mode = vsm.UTF8String;
        }
    }

    const char *egC = (eg.length > 0) ? eg.UTF8String : NULL;
    mc_session_t session = mc_create_session_opts(_cachePtr, keyC, urlC,
                                                  downloadMode, cacheStrategy, &opts, egC);

    if (tags) free(tags);
    if (headerKeys) free(headerKeys);
    if (headerValues) free(headerValues);
    (void)hold; // referenced through the call above
    return session;
}

- (void)dealloc {
    if (_session) {
        mc_destroy_session(_session);
    }
}

#pragma mark - AVAssetResourceLoaderDelegate

- (BOOL)resourceLoader:(AVAssetResourceLoader *)resourceLoader
shouldWaitForLoadingOfRequestedResource:(AVAssetResourceLoadingRequest *)loadingRequest {
    AVAssetResourceLoadingDataRequest *dr = loadingRequest.dataRequest;
    os_log_info(mcLog(), "shouldWait: offset=%lld length=%lld allToEnd=%d hasContentInfo=%d",
                dr ? dr.requestedOffset : -1,
                dr ? (long long)dr.requestedLength : -1,
                dr ? dr.requestsAllDataToEndOfResource : 0,
                loadingRequest.contentInformationRequest != nil);
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
        [self handleLoadingRequest:loadingRequest];
    });
    return YES;
}

- (void)resourceLoader:(AVAssetResourceLoader *)resourceLoader
didCancelLoadingRequest:(AVAssetResourceLoadingRequest *)loadingRequest {
    if (_session) {
        mc_session_player_idle(_session);
    }
}

#pragma mark - Private

- (void)handleLoadingRequest:(AVAssetResourceLoadingRequest *)loadingRequest {
    [self resolveContentLengthIfNeeded];
    [self startFullDownloadIfNeeded];

    os_log_info(mcLog(), "handleLoading: contentLength=%lld", _contentLength);

    AVAssetResourceLoadingContentInformationRequest *info = loadingRequest.contentInformationRequest;
    if (info) {
        info.byteRangeAccessSupported = YES;
        info.contentType = _contentType;
        if (_contentLength > 0) {
            info.contentLength = _contentLength;
        }
        os_log_info(mcLog(), "contentInfo: type=%{public}@ length=%lld", _contentType, _contentLength);
    }

    AVAssetResourceLoadingDataRequest *dataRequest = loadingRequest.dataRequest;
    if (!dataRequest) {
        os_log_info(mcLog(), "no dataRequest, finishing");
        [loadingRequest finishLoading];
        return;
    }

    int64_t offset = dataRequest.requestedOffset;
    int64_t end;

    if (dataRequest.requestsAllDataToEndOfResource && _contentLength > 0) {
        end = _contentLength;
    } else {
        end = offset + (int64_t)dataRequest.requestedLength;
    }

    if (_contentLength > 0) {
        end = MIN(end, _contentLength);
    }
    if (end <= offset) {
        os_log_info(mcLog(), "empty range, finishing");
        [loadingRequest finishLoading];
        return;
    }

    os_log_info(mcLog(), "dataRequest: [%lld, %lld) (%lld bytes)", offset, end, end - offset);

    if (_session) {
        mc_request_range(_session, offset, end);
    }

    const int64_t chunkSize = 256 * 1024;
    int64_t currentOffset = offset;
    uint8_t *buffer = (uint8_t *)malloc(chunkSize);

    while (currentOffset < end) {
        if (loadingRequest.isCancelled) {
            os_log_info(mcLog(), "request cancelled at offset=%lld", currentOffset);
            free(buffer);
            return;
        }

        int64_t chunkEnd = MIN(currentOffset + chunkSize, end);
        int thisLength = (int)(chunkEnd - currentOffset);

        int bytesRead = mc_read_blocking(_cachePtr, _key.UTF8String,
                                         currentOffset, chunkEnd,
                                         buffer, thisLength);

        if (bytesRead > 0) {
            [dataRequest respondWithData:[NSData dataWithBytes:buffer length:bytesRead]];
            currentOffset += bytesRead;
        } else {
            os_log_error(mcLog(), "readBlocking returned %d at offset=%lld", bytesRead, currentOffset);
            free(buffer);
            [loadingRequest finishLoadingWithError:
                [NSError errorWithDomain:@"CachedVideoPlayer" code:-1
                                userInfo:@{NSLocalizedDescriptionKey: @"Read timeout"}]];
            return;
        }
    }

    os_log_info(mcLog(), "finished loading [%lld, %lld)", offset, end);
    free(buffer);
    [loadingRequest finishLoading];
}

- (void)startFullDownloadIfNeeded {
    if (_downloadMode != 1) return;
    if (_contentLength <= 0) return;
    if (_fullDownloadStarted) return;
    _fullDownloadStarted = YES;
    if (_session) {
        mc_request_range(_session, 0, _contentLength);
    }
}

- (void)resolveContentLengthIfNeeded {
    @synchronized(self) {
        if (_contentLengthResolved) return;
        _contentLengthResolved = YES;
    }

    if (_contentLength > 0) return;

    if (_cachePtr) {
        int64_t ts = mc_get_total_size(_cachePtr, _key.UTF8String);
        if (ts > 0) {
            _contentLength = ts;
            return;
        }
    }

    NSMutableURLRequest *request = [NSMutableURLRequest requestWithURL:_originalURL];
    request.HTTPMethod = @"HEAD";

    dispatch_semaphore_t sem = dispatch_semaphore_create(0);
    __block int64_t resolved = -1;

    NSURLSessionDataTask *task =
        [[NSURLSession sharedSession] dataTaskWithRequest:request
            completionHandler:^(NSData *data, NSURLResponse *response, NSError *error) {
                if ([response isKindOfClass:[NSHTTPURLResponse class]]) {
                    resolved = ((NSHTTPURLResponse *)response).expectedContentLength;
                }
                dispatch_semaphore_signal(sem);
            }];
    [task resume];
    dispatch_semaphore_wait(sem, DISPATCH_TIME_FOREVER);

    if (resolved > 0) {
        _contentLength = resolved;
    }
}

@end
