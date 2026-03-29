#import <AVFoundation/AVFoundation.h>
#include <mediacache/media_cache.h>
#include <memory>

@interface CachedVideoResourceLoader : NSObject <AVAssetResourceLoaderDelegate>

- (instancetype)initWithCache:(mediacache::MediaCache*)cache
                          key:(NSString *)key
                  originalURL:(NSURL *)originalURL
             prefetchStrategy:(int)prefetchStrategy
                cacheStrategy:(int)cacheStrategy;

@end
