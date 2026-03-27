#import <AVFoundation/AVFoundation.h>
#include <mediacache/mediacache.h>

@interface CachedVideoResourceLoader : NSObject <AVAssetResourceLoaderDelegate>

- (instancetype)initWithCachePtr:(mc_cache_t)cachePtr
                             key:(NSString *)key
                     originalURL:(NSURL *)originalURL
                prefetchStrategy:(int)prefetchStrategy
                   cacheStrategy:(int)cacheStrategy;

@end
