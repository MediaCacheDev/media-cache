#import <AVFoundation/AVFoundation.h>

typedef void *mc_cache_ptr;
typedef void *mc_session_ptr;

@interface CacheResourceLoaderDelegate : NSObject <AVAssetResourceLoaderDelegate>

- (instancetype)initWithCachePtr:(mc_cache_ptr)cachePtr
                             key:(NSString *)key
                     originalURL:(NSURL *)originalURL
                   contentLength:(int64_t)contentLength
                     contentType:(NSString *)contentType
                downloadMode:(int)downloadMode
                   cacheStrategy:(int)cacheStrategy
               streamOptionsJson:(nullable NSString *)streamOptionsJson
             evictionGranularity:(nullable NSString *)evictionGranularity;

@property (nonatomic, assign) int64_t contentLength;
@property (nonatomic, copy) NSString *contentType;

@end
