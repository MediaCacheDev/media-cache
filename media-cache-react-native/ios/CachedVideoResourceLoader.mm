#import "CachedVideoResourceLoader.h"

static const int64_t kChunkSize = 256 * 1024;

@implementation CachedVideoResourceLoader {
    mc_cache_t _cachePtr;
    mc_session_t _session;
    NSString *_key;
    NSURL *_originalURL;
    int _prefetchStrategy;
    int64_t _contentLength;
    BOOL _contentLengthResolved;
    BOOL _fullDownloadStarted;
    dispatch_queue_t _resolveQueue;
}

- (instancetype)initWithCachePtr:(mc_cache_t)cachePtr
                             key:(NSString *)key
                     originalURL:(NSURL *)originalURL
                prefetchStrategy:(int)prefetchStrategy
                   cacheStrategy:(int)cacheStrategy {
    self = [super init];
    if (self) {
        _cachePtr = cachePtr;
        _key = [key copy];
        _originalURL = [originalURL copy];
        _prefetchStrategy = prefetchStrategy;
        _contentLength = -1;
        _contentLengthResolved = NO;
        _fullDownloadStarted = NO;
        _resolveQueue = dispatch_queue_create("com.mediacache.rn.resolve", DISPATCH_QUEUE_SERIAL);
        _session = mc_create_session(cachePtr, key.UTF8String, originalURL.absoluteString.UTF8String, prefetchStrategy, cacheStrategy);
    }
    return self;
}

- (void)dealloc {
    if (_session) {
        mc_destroy_session(_session);
        _session = NULL;
    }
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
    mc_session_player_idle(_session);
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

    mc_request_range(_session, offset, end);

    int64_t currentOffset = offset;
    uint8_t buffer[kChunkSize];

    while (currentOffset < end) {
        if (loadingRequest.isCancelled) return;

        int64_t chunkEnd = MIN(currentOffset + kChunkSize, end);
        int thisLength = (int)(chunkEnd - currentOffset);

        int bytesRead = mc_read_blocking(_cachePtr, _key.UTF8String,
                                         currentOffset, chunkEnd,
                                         buffer, thisLength);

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
    if (_prefetchStrategy != MC_PREFETCH_FULL) return;
    if (_contentLength <= 0) return;
    if (_fullDownloadStarted) return;
    _fullDownloadStarted = YES;
    mc_request_range(_session, 0, _contentLength);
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
