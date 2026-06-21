#import "CachedVideoResourceLoader.h"
#include <CMediaCache/mediacache/retry_policy_json.h>

static const int64_t kChunkSize = 256 * 1024;

/// Build a `mediacache::GetOptions` from the JSON bundle the JS view serialized
/// (wire keys mirror the imperative streaming path). `resolveSignedUrl` is
/// intentionally unrepresented — resolve signed URLs in JS and pass the
/// resolved `url`.
static mediacache::GetOptions MCGetOptionsFromJson(NSString *json,
                                                   int cacheStrategy,
                                                   const mediacache::RetryPolicy &cacheRetry) {
    mediacache::GetOptions opts;
    opts.strategy = static_cast<mediacache::CacheStrategy>(cacheStrategy);
    opts.strategySet = true;
    if (json.length == 0) return opts;

    NSData *data = [json dataUsingEncoding:NSUTF8StringEncoding];
    id obj = [NSJSONSerialization JSONObjectWithData:data options:0 error:nil];
    if (![obj isKindOfClass:[NSDictionary class]]) return opts;
    NSDictionary *d = obj;

    id v;
    if ((v = d[@"strategy"]) && [v isKindOfClass:[NSNumber class]]) {
        opts.strategy = static_cast<mediacache::CacheStrategy>([v intValue]);
    }
    if ((v = d[@"ttl"]) && [v isKindOfClass:[NSNumber class]]) opts.ttl = [v longLongValue];
    if ((v = d[@"cacheKey"]) && [v isKindOfClass:[NSString class]]) opts.cacheKey = [v UTF8String];
    if ((v = d[@"ignoreServerHeaders"]) && [v isKindOfClass:[NSNumber class]]) {
        opts.ignoreServerHeaders = [v intValue] != 0;
        opts.ignoreServerHeadersTri = [v intValue] != 0 ? 1 : 0;
    }
    if ((v = d[@"pinned"]) && [v isKindOfClass:[NSNumber class]]) opts.pinned = [v boolValue];
    if ((v = d[@"includeQueryString"]) && [v isKindOfClass:[NSNumber class]]) {
        opts.includeQueryString = [v boolValue] ? 1 : 0;
    }
    if ((v = d[@"priority"]) && [v isKindOfClass:[NSNumber class]]) {
        int p = [v intValue];
        if (p >= 0 && p <= 3) {
            opts.priority = static_cast<mediacache::DownloadPriority>(p);
            opts.prioritySet = true;
        }
    }
    if ((v = d[@"tags"]) && [v isKindOfClass:[NSArray class]]) {
        for (id t in (NSArray *)v) {
            if ([t isKindOfClass:[NSString class]]) opts.tags.push_back([t UTF8String]);
        }
    }
    id hk = d[@"headerKeys"];
    id hv = d[@"headerValues"];
    if ([hk isKindOfClass:[NSArray class]] && [hv isKindOfClass:[NSArray class]]) {
        NSUInteger n = MIN([(NSArray *)hk count], [(NSArray *)hv count]);
        for (NSUInteger i = 0; i < n; i++) {
            opts.headers[std::string([hk[i] UTF8String])] = std::string([hv[i] UTF8String]);
        }
    }
    if ((v = d[@"retryConfigJson"]) && [v isKindOfClass:[NSString class]] && [v length] > 0) {
        mediacache::RetryPolicy merged = cacheRetry;
        if (mediacache::parseRetryPolicyJson(
                std::string_view([v UTF8String], [(NSString *)v length]), merged)) {
            opts.retry = merged;
        }
    }
    return opts;
}

@implementation CachedVideoResourceLoader {
    mediacache::MediaCache* _cache;
    std::shared_ptr<mediacache::StreamingSession> _session;
    NSString *_key;
    NSURL *_originalURL;
    int _downloadMode;
    int64_t _contentLength;
    BOOL _contentLengthResolved;
    BOOL _fullDownloadStarted;
    dispatch_queue_t _resolveQueue;
}

- (instancetype)initWithCache:(mediacache::MediaCache*)cache
                          key:(NSString *)key
                  originalURL:(NSURL *)originalURL
             downloadMode:(int)downloadMode
                cacheStrategy:(int)cacheStrategy {
    return [self initWithCache:cache key:key originalURL:originalURL
                  downloadMode:downloadMode cacheStrategy:cacheStrategy
             streamOptionsJson:nil evictionGranularity:nil];
}

- (instancetype)initWithCache:(mediacache::MediaCache*)cache
                          key:(NSString *)key
                  originalURL:(NSURL *)originalURL
             downloadMode:(int)downloadMode
                cacheStrategy:(int)cacheStrategy
            streamOptionsJson:(nullable NSString *)streamOptionsJson
          evictionGranularity:(nullable NSString *)evictionGranularity {
    self = [super init];
    if (self) {
        _cache = cache;
        _key = [key copy];
        _originalURL = [originalURL copy];
        _downloadMode = downloadMode;
        _contentLength = -1;
        _contentLengthResolved = NO;
        _fullDownloadStarted = NO;
        _resolveQueue = dispatch_queue_create("com.mediacache.rn.resolve", DISPATCH_QUEUE_SERIAL);

        mediacache::StreamingConfig sc;
        sc.downloadMode = static_cast<mediacache::DownloadMode>(downloadMode);
        sc.cacheStrategy = static_cast<mediacache::CacheStrategy>(cacheStrategy);
        // Full per-request option bundle → first-class cache entry. The bundle
        // carries an explicit strategy, so it also drives `sc.cacheStrategy`.
        if (streamOptionsJson.length > 0 || evictionGranularity.length > 0) {
            sc.requestOptions = MCGetOptionsFromJson(streamOptionsJson, cacheStrategy,
                                                     cache->retryPolicy());
            sc.cacheStrategy = sc.requestOptions.strategy;
            if (evictionGranularity.length > 0) {
                sc.evictionGranularity = std::string(evictionGranularity.UTF8String);
            }
            // Per-session head-prefetch (mirrors web cache.stream()'s prefetchBytes/
            // prefetchSeconds). Parsed off the same bundle and set on StreamingConfig.
            if (streamOptionsJson.length > 0) {
                NSData *d = [streamOptionsJson dataUsingEncoding:NSUTF8StringEncoding];
                id obj = d ? [NSJSONSerialization JSONObjectWithData:d options:0 error:nil] : nil;
                if ([obj isKindOfClass:[NSDictionary class]]) {
                    NSNumber *pb = obj[@"prefetchBytes"];
                    if ([pb isKindOfClass:[NSNumber class]]) sc.prefetchBytes = pb.longLongValue;
                    NSNumber *ps = obj[@"prefetchSeconds"];
                    if ([ps isKindOfClass:[NSNumber class]]) sc.prefetchSeconds = ps.longLongValue;
                    NSString *vsm = obj[@"videoStorageMode"];
                    if ([vsm isKindOfClass:[NSString class]] && vsm.length > 0)
                        sc.videoStorageMode = std::string(vsm.UTF8String);
                }
            }
        }
        _session = cache->createStreamingSession(
            std::string(key.UTF8String), std::string(originalURL.absoluteString.UTF8String), sc);
    }
    return self;
}

- (void)dealloc {
    _session.reset();
}

#pragma mark - AVAssetResourceLoaderDelegate

- (BOOL)resourceLoader:(AVAssetResourceLoader *)resourceLoader
shouldWaitForLoadingOfRequestedResource:(AVAssetResourceLoadingRequest *)loadingRequest {
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
        [self handleLoadingRequest:loadingRequest];
    });
    return YES;
}

- (void)resourceLoader:(AVAssetResourceLoader *)resourceLoader
didCancelLoadingRequest:(AVAssetResourceLoadingRequest *)loadingRequest {
    if (_session) _session->playerIdle();
}

#pragma mark - Private

- (void)handleLoadingRequest:(AVAssetResourceLoadingRequest *)loadingRequest {
    [self resolveContentLengthIfNeeded];
    [self startFullDownloadIfNeeded];

    if (loadingRequest.contentInformationRequest) {
        loadingRequest.contentInformationRequest.byteRangeAccessSupported = YES;
        loadingRequest.contentInformationRequest.contentType = @"public.mpeg-4";
        if (_contentLength > 0) {
            loadingRequest.contentInformationRequest.contentLength = _contentLength;
        }
    }

    AVAssetResourceLoadingDataRequest *dataRequest = loadingRequest.dataRequest;
    if (!dataRequest) {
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
        [loadingRequest finishLoading];
        return;
    }

    _session->requestRange(offset, end);

    int64_t currentOffset = offset;
    uint8_t buffer[kChunkSize];

    while (currentOffset < end) {
        if (loadingRequest.isCancelled) return;

        int64_t chunkEnd = MIN(currentOffset + kChunkSize, end);
        int thisLength = (int)(chunkEnd - currentOffset);

        int bytesRead = _cache->readBlockingInto(
            std::string(_key.UTF8String), currentOffset, chunkEnd, buffer, thisLength);

        if (bytesRead > 0) {
            [dataRequest respondWithData:[NSData dataWithBytes:buffer length:bytesRead]];
            currentOffset += bytesRead;
        } else {
            NSError *error = [NSError errorWithDomain:@"MediaCacheRN" code:-1
                                             userInfo:@{NSLocalizedDescriptionKey: @"Read timeout"}];
            [loadingRequest finishLoadingWithError:error];
            return;
        }
    }

    [loadingRequest finishLoading];
}

- (void)startFullDownloadIfNeeded {
    if (_downloadMode != static_cast<int>(mediacache::DownloadMode::Full)) return;
    if (_contentLength <= 0) return;
    if (_fullDownloadStarted) return;
    _fullDownloadStarted = YES;
    _session->requestRange(0, _contentLength);
}

- (void)resolveContentLengthIfNeeded {
    __block BOOL shouldResolve = NO;
    dispatch_sync(_resolveQueue, ^{
        if (!self->_contentLengthResolved) {
            self->_contentLengthResolved = YES;
            shouldResolve = YES;
        }
    });
    if (!shouldResolve) return;
    if (_contentLength > 0) return;

    NSMutableURLRequest *headReq = [NSMutableURLRequest requestWithURL:_originalURL];
    headReq.HTTPMethod = @"HEAD";
    headReq.timeoutInterval = 10;

    dispatch_semaphore_t sem = dispatch_semaphore_create(0);
    __block int64_t resolved = -1;

    NSURLSessionDataTask *task =
        [[NSURLSession sharedSession] dataTaskWithRequest:headReq
                                        completionHandler:^(NSData *data, NSURLResponse *response, NSError *error) {
            if ([response isKindOfClass:[NSHTTPURLResponse class]]) {
                resolved = ((NSHTTPURLResponse *)response).expectedContentLength;
            }
            dispatch_semaphore_signal(sem);
        }];
    [task resume];
    dispatch_semaphore_wait(sem, DISPATCH_TIME_FOREVER);

    if (resolved <= 0) {
        NSMutableURLRequest *rangeReq = [NSMutableURLRequest requestWithURL:_originalURL];
        rangeReq.HTTPMethod = @"GET";
        [rangeReq setValue:@"bytes=0-0" forHTTPHeaderField:@"Range"];
        rangeReq.timeoutInterval = 10;

        dispatch_semaphore_t sem2 = dispatch_semaphore_create(0);
        NSURLSessionDataTask *rangeTask =
            [[NSURLSession sharedSession] dataTaskWithRequest:rangeReq
                                            completionHandler:^(NSData *data, NSURLResponse *response, NSError *error) {
                if ([response isKindOfClass:[NSHTTPURLResponse class]]) {
                    NSHTTPURLResponse *httpResp = (NSHTTPURLResponse *)response;
                    NSString *contentRange = httpResp.allHeaderFields[@"Content-Range"];
                    if (contentRange) {
                        NSRange slashRange = [contentRange rangeOfString:@"/"];
                        if (slashRange.location != NSNotFound) {
                            NSString *totalStr = [contentRange substringFromIndex:slashRange.location + 1];
                            if (![totalStr isEqualToString:@"*"]) {
                                resolved = [totalStr longLongValue];
                            }
                        }
                    }
                }
                dispatch_semaphore_signal(sem2);
            }];
        [rangeTask resume];
        dispatch_semaphore_wait(sem2, DISPATCH_TIME_FOREVER);
    }

    if (resolved > 0) {
        _contentLength = resolved;
        _session->setTotalSize(resolved);

        auto entry = _cache->getMetadata(std::string(_key.UTF8String));
        if (entry.has_value() && entry->totalSize <= 0) {
            entry->totalSize = resolved;
            _cache->index().put(*entry);
        }
    }
}

@end
