#import "CacheResourceLoaderDelegate.h"
#import <MediaCacheKit/CMediaCache.h>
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
@property (nonatomic, assign) int prefetchStrategy;
@property (nonatomic, assign) BOOL contentLengthResolved;
@property (nonatomic, assign) BOOL fullDownloadStarted;
@end

@implementation CacheResourceLoaderDelegate

- (instancetype)initWithCachePtr:(mc_cache_ptr)cachePtr
                             key:(NSString *)key
                     originalURL:(NSURL *)originalURL
                   contentLength:(int64_t)contentLength
                     contentType:(NSString *)contentType
                prefetchStrategy:(int)prefetchStrategy
                   cacheStrategy:(int)cacheStrategy {
    self = [super init];
    if (self) {
        _cachePtr = (mc_cache_t)cachePtr;
        _key = [key copy];
        _originalURL = originalURL;
        _contentLength = contentLength;
        _contentType = [contentType copy];
        _prefetchStrategy = prefetchStrategy;
        _contentLengthResolved = NO;
        _fullDownloadStarted = NO;

        _session = mc_create_session(_cachePtr, key.UTF8String,
                                     originalURL.absoluteString.UTF8String,
                                     prefetchStrategy, cacheStrategy);
    }
    return self;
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
    if (_prefetchStrategy != 1) return;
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
