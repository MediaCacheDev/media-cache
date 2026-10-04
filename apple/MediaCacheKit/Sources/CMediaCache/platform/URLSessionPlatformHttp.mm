#import <Foundation/Foundation.h>
#include <mediacache/media_cache.h>
#include <mediacache/platform_http.h>
#include <mediacache/strategy_engine.h>
#include <mediacache/mediacache.h>
#include <mediacache/boundary.h>
#include <algorithm>
#include <functional>
#include <mutex>

// Delegate that forwards each received NSData chunk to a C++ callback,
// keeping zero bytes buffered in memory beyond the current chunk.
@interface MCStreamingDelegate : NSObject <NSURLSessionDataDelegate>
@property (nonatomic, assign) int statusCode;
@property (nonatomic, strong) NSDictionary* responseHeaders;
@property (nonatomic, strong) NSError* completionError;
@property (nonatomic, strong) dispatch_semaphore_t completionSemaphore;
@property (nonatomic, copy) void (^chunkHandler)(const uint8_t*, size_t);
@property (nonatomic, copy) void (^headersHandler)(int statusCode, NSDictionary* headers);
@end

@implementation MCStreamingDelegate

- (void)URLSession:(NSURLSession *)session
          dataTask:(NSURLSessionDataTask *)dataTask
didReceiveResponse:(NSURLResponse *)response
 completionHandler:(void (^)(NSURLSessionResponseDisposition))completionHandler
{
    if (auto* httpResp = (NSHTTPURLResponse*)response) {
        self.statusCode = (int)httpResp.statusCode;
        self.responseHeaders = httpResp.allHeaderFields;
        // Report the real status up-front (before any body chunk) for every
        // response so the DownloadManager's write gate can reject a non-2xx
        // error body before it lands in the cached range.
        if (self.headersHandler) {
            self.headersHandler(self.statusCode, self.responseHeaders);
        }
    }
    completionHandler(NSURLSessionResponseAllow);
}

- (void)URLSession:(NSURLSession *)session
          dataTask:(NSURLSessionDataTask *)dataTask
    didReceiveData:(NSData *)data
{
    if (self.chunkHandler && data.length > 0) {
        self.chunkHandler(static_cast<const uint8_t*>(data.bytes), data.length);
    }
}

- (void)URLSession:(NSURLSession *)session
              task:(NSURLSessionTask *)task
didCompleteWithError:(NSError *)error
{
    self.completionError = error;
    dispatch_semaphore_signal(self.completionSemaphore);
}

@end

namespace mediacache {

class URLSessionPlatformHttp : public PlatformHttp {
    NSURLSession* session_;
    // Every in-flight task, retained from before `[task resume]` until it
    // completes. This is what makes cancel reliable: the streaming path below
    // runs each download on its OWN per-call NSURLSession (needed for the
    // delegate-based chunk callback), so `session_` never owns the streaming
    // task and cannot cancel it. Holding the task directly lets `cancel(url)`
    // reach it regardless of which session it belongs to.
    NSMutableSet<NSURLSessionTask*>* activeTasks_;
    std::mutex tasksMutex_;

    void trackTask(NSURLSessionTask* task) {
        std::lock_guard<std::mutex> lk(tasksMutex_);
        [activeTasks_ addObject:task];
    }
    void untrackTask(NSURLSessionTask* task) {
        std::lock_guard<std::mutex> lk(tasksMutex_);
        [activeTasks_ removeObject:task];
    }

    // Whether this cache takes part in the app's shared cookie storage. The
    // cache never keeps a cookie itself: storage is `URLSession`'s, shared with
    // everything else in the process, which is how a session established by a
    // `WKWebView` login or another client is one these requests already have.
    bool cookies_ = true;

    void applyCookiePolicy(NSURLSessionConfiguration* config) const {
        if (cookies_) return;
        config.HTTPCookieStorage = nil;
        config.HTTPShouldSetCookies = NO;
    }

    // A caller who names a cookie has decided. `URLSession` would otherwise
    // overwrite the header from storage, so that request opts out entirely -
    // nothing substituted going out, nothing learned coming back.
    static void applyRequestCookiePolicy(NSMutableURLRequest* req, const HttpRequest& request) {
        for (const auto& [key, value] : request.headers) {
            if (key.size() == 6 && strcasecmp(key.c_str(), "cookie") == 0) {
                req.HTTPShouldHandleCookies = NO;
                return;
            }
        }
    }

    // URLSession has no separate connect timeout: the request interval bounds
    // every wait for bytes, the handshake included, so it carries the stall
    // limit. The resource interval is left at its 7-day default - a total cap
    // kills a large download on a slow link, and a failed download restarts
    // from zero.
    static void applyTimeouts(NSMutableURLRequest* req, const HttpRequest& request) {
        const int64_t stallMs = request.stallTimeoutMs > 0
            ? request.stallTimeoutMs : mediacache::kDefaultStallTimeoutMs;
        req.timeoutInterval = stallMs / 1000.0;
    }

public:
    explicit URLSessionPlatformHttp(bool cookies) : cookies_(cookies) {
        NSURLSessionConfiguration* config = [NSURLSessionConfiguration defaultSessionConfiguration];
        config.timeoutIntervalForRequest = mediacache::kDefaultStallTimeoutMs / 1000.0;
        config.requestCachePolicy = NSURLRequestReloadIgnoringLocalCacheData;
        config.URLCache = nil;
        applyCookiePolicy(config);
        session_ = [NSURLSession sessionWithConfiguration:config];
        activeTasks_ = [NSMutableSet set];
    }

    ~URLSessionPlatformHttp() override {
        [session_ invalidateAndCancel];
    }

    HttpResponse execute(const HttpRequest& request) override {
        @autoreleasepool {
            __block HttpResponse response;
            dispatch_semaphore_t sem = dispatch_semaphore_create(0);

            NSURL* nsUrl = [NSURL URLWithString:@(request.url.c_str())];
            if (!nsUrl) {
                response.error = "Invalid URL: " + request.url;
                return response;
            }

            NSMutableURLRequest* req = [NSMutableURLRequest requestWithURL:nsUrl];
            req.HTTPMethod = @(request.method.c_str());
            req.cachePolicy = NSURLRequestReloadIgnoringLocalCacheData;
            for (const auto& [key, value] : request.headers) {
                [req setValue:@(value.c_str()) forHTTPHeaderField:@(key.c_str())];
            }
            applyRequestCookiePolicy(req, request);
            applyTimeouts(req, request);

            NSURLSessionDataTask* task = [session_ dataTaskWithRequest:req
                completionHandler:^(NSData* data, NSURLResponse* urlResponse, NSError* error) {
                    if (error) {
                        response.error = error.localizedDescription.UTF8String ?: "Unknown error";
                        response.statusCode = static_cast<int>(error.code);
                    } else if (auto* httpResp = static_cast<NSHTTPURLResponse*>(urlResponse)) {
                        response.statusCode = static_cast<int>(httpResp.statusCode);
                        if (data.length > 0) {
                            const auto* bytes = static_cast<const uint8_t*>(data.bytes);
                            response.body.assign(bytes, bytes + data.length);
                        }
                        for (NSString* hdrKey in httpResp.allHeaderFields) {
                            NSString* val = [httpResp.allHeaderFields[hdrKey] description];
                            std::string lowKey = hdrKey.UTF8String;
                            std::transform(lowKey.begin(), lowKey.end(), lowKey.begin(),
                                [](unsigned char c) { return std::tolower(c); });
                            response.headers[lowKey] = val.UTF8String;
                        }
                    }
                    dispatch_semaphore_signal(sem);
                }];
            trackTask(task);
            [task resume];
            dispatch_semaphore_wait(sem, DISPATCH_TIME_FOREVER);
            untrackTask(task);

            return response;
        }
    }

    void executeStreaming(
        const HttpRequest& request,
        std::function<void(const uint8_t*, size_t)> onChunk,
        std::function<void(const HttpResponse&)> onComplete,
        HeadersCallback onHeaders = nullptr) override
    {
        @autoreleasepool {
            NSURL* nsUrl = [NSURL URLWithString:@(request.url.c_str())];
            if (!nsUrl) {
                HttpResponse response;
                response.error = "Invalid URL: " + request.url;
                if (onComplete) onComplete(response);
                return;
            }

            NSMutableURLRequest* req = [NSMutableURLRequest requestWithURL:nsUrl];
            req.HTTPMethod = @(request.method.c_str());
            req.cachePolicy = NSURLRequestReloadIgnoringLocalCacheData;
            for (const auto& [key, value] : request.headers) {
                [req setValue:@(value.c_str()) forHTTPHeaderField:@(key.c_str())];
            }
            applyRequestCookiePolicy(req, request);
            applyTimeouts(req, request);

            MCStreamingDelegate* delegate = [[MCStreamingDelegate alloc] init];
            delegate.completionSemaphore = dispatch_semaphore_create(0);
            delegate.chunkHandler = ^(const uint8_t* data, size_t length) {
                if (onChunk) onChunk(data, length);
            };
            if (onHeaders) {
                delegate.headersHandler = ^(int statusCode, NSDictionary* headers) {
                    std::unordered_map<std::string, std::string> cppHeaders;
                    for (NSString* hdrKey in headers) {
                        NSString* val = [headers[hdrKey] description];
                        std::string lowKey = hdrKey.UTF8String;
                        std::transform(lowKey.begin(), lowKey.end(), lowKey.begin(),
                            [](unsigned char c) { return std::tolower(c); });
                        cppHeaders[lowKey] = val.UTF8String;
                    }
                    onHeaders(statusCode, cppHeaders);
                };
            }

            NSURLSessionConfiguration* streamConfig = [NSURLSessionConfiguration defaultSessionConfiguration];
            streamConfig.timeoutIntervalForRequest = req.timeoutInterval;
            applyCookiePolicy(streamConfig);
            streamConfig.requestCachePolicy = NSURLRequestReloadIgnoringLocalCacheData;
            streamConfig.URLCache = nil;
            NSOperationQueue* delegateQueue = [[NSOperationQueue alloc] init];
            delegateQueue.maxConcurrentOperationCount = 1;
            NSURLSession* streamSession = [NSURLSession sessionWithConfiguration:streamConfig
                                                                        delegate:delegate
                                                                   delegateQueue:delegateQueue];

            NSURLSessionDataTask* task = [streamSession dataTaskWithRequest:req];
            trackTask(task);
            [task resume];
            dispatch_semaphore_wait(delegate.completionSemaphore, DISPATCH_TIME_FOREVER);
            untrackTask(task);

            HttpResponse finalResponse;
            finalResponse.statusCode = delegate.statusCode;

            if (delegate.completionError) {
                finalResponse.error = delegate.completionError.localizedDescription.UTF8String ?: "Unknown error";
            }

            if (delegate.responseHeaders) {
                for (NSString* hdrKey in delegate.responseHeaders) {
                    NSString* val = [delegate.responseHeaders[hdrKey] description];
                    std::string lowKey = hdrKey.UTF8String;
                    std::transform(lowKey.begin(), lowKey.end(), lowKey.begin(),
                        [](unsigned char c) { return std::tolower(c); });
                    finalResponse.headers[lowKey] = val.UTF8String;
                }
            }

            [streamSession finishTasksAndInvalidate];

            if (onComplete) onComplete(finalResponse);
        }
    }

    void cancel(const std::string& url) override {
        NSString* nsUrl = @(url.c_str());
        // Primary path: cancel the retained task(s) for this URL directly.
        // Covers BOTH the shared-session `execute()` tasks and the per-call
        // streaming sessions used by downloads - a plain `getTasksWith...` on
        // `session_` would miss every streaming task (they live on their own
        // session) and is async/best-effort besides. Snapshot under the lock,
        // then cancel outside it (`-cancel` is non-blocking).
        NSArray<NSURLSessionTask*>* snapshot;
        {
            std::lock_guard<std::mutex> lk(tasksMutex_);
            snapshot = [activeTasks_ allObjects];
        }
        for (NSURLSessionTask* task in snapshot) {
            if ([task.originalRequest.URL.absoluteString isEqualToString:nsUrl]) {
                [task cancel];
            }
        }
    }
};

std::shared_ptr<PlatformHttp> createURLSessionHttp(bool cookies) {
    return std::make_shared<URLSessionPlatformHttp>(cookies);
}

} // namespace mediacache

static mediacache::CacheStrategy intToStrategy(int s) {
    switch (s) {
        case 1:  return mediacache::CacheStrategy::NetworkFirst;
        case 2:  return mediacache::CacheStrategy::StaleWhileRevalidate;
        case 3:  return mediacache::CacheStrategy::CacheOnly;
        case 4:  return mediacache::CacheStrategy::NetworkOnly;
        default: return mediacache::CacheStrategy::CacheFirst;
    }
}

extern "C"
mc_cache_t mc_create_with_urlsession(const mc_config_t* c) {
    MC_CAPI_ENTER();
    mediacache::MediaCacheConfig cfg;
    if (c->base_path) cfg.basePath = c->base_path;
    if (c->max_size_bytes > 0) cfg.maxSizeBytes = c->max_size_bytes;
    cfg.strategy = intToStrategy(c->strategy);
    cfg.ttl = c->ttl;
    if (c->max_concurrent_downloads > 0) cfg.maxConcurrentDownloads = c->max_concurrent_downloads;
    if (c->cleanup_interval_ms > 0) cfg.cleanupIntervalMs = c->cleanup_interval_ms;
    cfg.logLevel = c->log_level;
    cfg.logCallback = c->log_callback;
    cfg.logCallbackUserData = c->log_user_data;
    if (c->name) cfg.name = c->name;
    // The C config has no cookie field, so this path takes the default the SDKs
    // take: the app's shared cookie storage, as URLSession would anyway.
    cfg.http = mediacache::createURLSessionHttp(true);
    return static_cast<mc_cache_t>(new mediacache::MediaCache(cfg));
    MC_CAPI_EXIT("mc_create_with_urlsession", nullptr);
}
