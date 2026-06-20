#import <AVFoundation/AVFoundation.h>
#include <CMediaCache/mediacache/media_cache.h>
#include <memory>

@interface CachedVideoResourceLoader : NSObject <AVAssetResourceLoaderDelegate>

- (instancetype)initWithCache:(mediacache::MediaCache*)cache
                          key:(NSString *)key
                  originalURL:(NSURL *)originalURL
             downloadMode:(int)downloadMode
                cacheStrategy:(int)cacheStrategy;

/// Options-aware initializer: `streamOptionsJson` is the JSON option bundle the
/// JS `<StreamingVideo>` view serialized (ttl/tags/headers/priority/retry/
/// pinned/…), `evictionGranularity` is an optional "chunk"/"video" override.
/// Both make the streamed video a first-class cache entry. Either may be nil.
- (instancetype)initWithCache:(mediacache::MediaCache*)cache
                          key:(NSString *)key
                  originalURL:(NSURL *)originalURL
             downloadMode:(int)downloadMode
                cacheStrategy:(int)cacheStrategy
            streamOptionsJson:(nullable NSString *)streamOptionsJson
          evictionGranularity:(nullable NSString *)evictionGranularity;

@end
