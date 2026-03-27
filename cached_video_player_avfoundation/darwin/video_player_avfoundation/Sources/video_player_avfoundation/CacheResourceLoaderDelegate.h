#import <AVFoundation/AVFoundation.h>

typedef void *mc_cache_ptr;
typedef void *mc_session_ptr;

@interface CacheResourceLoaderDelegate : NSObject <AVAssetResourceLoaderDelegate>

- (instancetype)initWithCachePtr:(mc_cache_ptr)cachePtr
                             key:(NSString *)key
                     originalURL:(NSURL *)originalURL
                   contentLength:(int64_t)contentLength
                     contentType:(NSString *)contentType
                prefetchStrategy:(int)prefetchStrategy
                   cacheStrategy:(int)cacheStrategy;

@property (nonatomic, assign) int64_t contentLength;
@property (nonatomic, copy) NSString *contentType;

@end
