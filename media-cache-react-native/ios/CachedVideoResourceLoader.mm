#import "CachedVideoResourceLoader.h"

static const int64_t kChunkSize = 256 * 1024;

@implementation CachedVideoResourceLoader {
    mediacache::MediaCache* _cache;
    std::shared_ptr<mediacache::StreamingSession> _session;
    NSString *_key;
    NSURL *_originalURL;
    int _prefetchStrategy;
    int64_t _contentLength;
    BOOL _contentLengthResolved;
    BOOL _fullDownloadStarted;
    dispatch_queue_t _resolveQueue;
}

- (instancetype)initWithCache:(mediacache::MediaCache*)cache
                          key:(NSString *)key
                  originalURL:(NSURL *)originalURL
             prefetchStrategy:(int)prefetchStrategy
                cacheStrategy:(int)cacheStrategy {
    self = [super init];
    if (self) {
        _cache = cache;
        _key = [key copy];
        _originalURL = [originalURL copy];
        _prefetchStrategy = prefetchStrategy;
        _contentLength = -1;
        _contentLengthResolved = NO;
        _fullDownloadStarted = NO;
        _resolveQueue = dispatch_queue_create("com.mediacache.rn.resolve", DISPATCH_QUEUE_SERIAL);

        mediacache::StreamingConfig sc;
        sc.prefetchStrategy = static_cast<mediacache::PrefetchStrategy>(prefetchStrategy);
        sc.cacheStrategy = static_cast<mediacache::CacheStrategy>(cacheStrategy);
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
    if (_prefetchStrategy != static_cast<int>(mediacache::PrefetchStrategy::Full)) return;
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
