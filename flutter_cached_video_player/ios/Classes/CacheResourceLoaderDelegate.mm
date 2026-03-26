#import "CacheResourceLoaderDelegate.h"
#include <dlfcn.h>
#include <os/log.h>

// C API function pointers resolved at runtime from flutter_media_cache's libmediacache
static void *(*fn_create_session)(void *, const char *, const char *, int) = NULL;
static void (*fn_destroy_session)(void *) = NULL;
static int (*fn_read_blocking)(void *, const char *, int64_t, int64_t, uint8_t *, size_t) = NULL;
static void (*fn_request_range)(void *, int64_t, int64_t) = NULL;
static void (*fn_session_player_idle)(void *) = NULL;
static int64_t (*fn_get_total_size)(void *, const char *) = NULL;

static os_log_t mcLog(void) {
    static os_log_t log = nil;
    static dispatch_once_t onceToken;
    dispatch_once(&onceToken, ^{
        log = os_log_create("com.mediacache", "CachedVideoPlayer");
    });
    return log;
}

static void resolveSymbols(void) {
    static dispatch_once_t onceToken;
    dispatch_once(&onceToken, ^{
        fn_create_session = (decltype(fn_create_session))dlsym(RTLD_DEFAULT, "mc_create_session");
        fn_destroy_session = (decltype(fn_destroy_session))dlsym(RTLD_DEFAULT, "mc_destroy_session");
        fn_read_blocking = (decltype(fn_read_blocking))dlsym(RTLD_DEFAULT, "mc_read_blocking");
        fn_request_range = (decltype(fn_request_range))dlsym(RTLD_DEFAULT, "mc_request_range");
        fn_session_player_idle = (decltype(fn_session_player_idle))dlsym(RTLD_DEFAULT, "mc_session_player_idle");
        fn_get_total_size = (decltype(fn_get_total_size))dlsym(RTLD_DEFAULT, "mc_get_total_size");
        os_log_info(mcLog(), "symbols: session=%p read=%p range=%p idle=%p total=%p",
                    fn_create_session, fn_read_blocking, fn_request_range,
                    fn_session_player_idle, fn_get_total_size);
    });
}

@interface CacheResourceLoaderDelegate ()
@property (nonatomic, assign) mc_cache_ptr cachePtr;
@property (nonatomic, assign) mc_session_ptr session;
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
                prefetchStrategy:(int)prefetchStrategy {
    self = [super init];
    if (self) {
        resolveSymbols();
        _cachePtr = cachePtr;
        _key = [key copy];
        _originalURL = originalURL;
        _contentLength = contentLength;
        _contentType = [contentType copy];
        _prefetchStrategy = prefetchStrategy;
        _contentLengthResolved = NO;
        _fullDownloadStarted = NO;

        if (fn_create_session) {
            _session = fn_create_session(cachePtr, key.UTF8String,
                                         originalURL.absoluteString.UTF8String,
                                         prefetchStrategy);
        }
    }
    return self;
}

- (void)dealloc {
    if (_session && fn_destroy_session) {
        fn_destroy_session(_session);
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
    if (_session && fn_session_player_idle) {
        fn_session_player_idle(_session);
    }
}

#pragma mark - Private

- (void)handleLoadingRequest:(AVAssetResourceLoadingRequest *)loadingRequest {
    [self resolveContentLengthIfNeeded];
    [self startFullDownloadIfNeeded];

    AVAssetResourceLoadingContentInformationRequest *info = loadingRequest.contentInformationRequest;
    if (info) {
        info.byteRangeAccessSupported = YES;
        info.contentType = _contentType;
        if (_contentLength > 0) {
            info.contentLength = _contentLength;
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

    if (_session && fn_request_range) {
        fn_request_range(_session, offset, end);
    }

    const int64_t chunkSize = 256 * 1024;
    int64_t currentOffset = offset;
    uint8_t *buffer = (uint8_t *)malloc(chunkSize);

    while (currentOffset < end) {
        if (loadingRequest.isCancelled) {
            free(buffer);
            return;
        }

        int64_t chunkEnd = MIN(currentOffset + chunkSize, end);
        int thisLength = (int)(chunkEnd - currentOffset);

        int bytesRead = 0;
        if (fn_read_blocking) {
            bytesRead = fn_read_blocking(_cachePtr, _key.UTF8String,
                                         currentOffset, chunkEnd,
                                         buffer, thisLength);
        }

        if (bytesRead > 0) {
            [dataRequest respondWithData:[NSData dataWithBytes:buffer length:bytesRead]];
            currentOffset += bytesRead;
        } else {
            free(buffer);
            [loadingRequest finishLoadingWithError:
                [NSError errorWithDomain:@"CachedVideoPlayer" code:-1
                                userInfo:@{NSLocalizedDescriptionKey: @"Read timeout"}]];
            return;
        }
    }

    free(buffer);
    [loadingRequest finishLoading];
}

- (void)startFullDownloadIfNeeded {
    if (_prefetchStrategy != 1) return; // not FULL
    if (_contentLength <= 0) return;
    if (_fullDownloadStarted) return;
    _fullDownloadStarted = YES;
    if (_session && fn_request_range) {
        fn_request_range(_session, 0, _contentLength);
    }
}

- (void)resolveContentLengthIfNeeded {
    @synchronized(self) {
        if (_contentLengthResolved) return;
        _contentLengthResolved = YES;
    }

    if (_contentLength > 0) return;

    // Try getting from cache metadata first
    if (fn_get_total_size) {
        int64_t ts = fn_get_total_size(_cachePtr, _key.UTF8String);
        if (ts > 0) {
            _contentLength = ts;
            return;
        }
    }

    // Fall back to HEAD request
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
