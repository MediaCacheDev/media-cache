#import <AVFoundation/AVFoundation.h>
#include <CMediaCache/mediacache/media_cache.h>
#include <memory>

@interface CachedVideoResourceLoader : NSObject <AVAssetResourceLoaderDelegate>

- (instancetype)initWithCache:(mediacache::MediaCache*)cache
                          key:(NSString *)key
                  originalURL:(NSURL *)originalURL
             downloadMode:(int)downloadMode
                cacheStrategy:(int)cacheStrategy;

@end
