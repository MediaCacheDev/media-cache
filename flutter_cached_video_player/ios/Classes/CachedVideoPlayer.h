#import <Flutter/Flutter.h>
#import <AVFoundation/AVFoundation.h>

@interface CachedVideoPlayer : NSObject <FlutterTexture>

- (instancetype)initWithCachePtr:(void *)cachePtr
                             url:(NSString *)url
                        cacheKey:(NSString *)cacheKey
                prefetchStrategy:(int)prefetchStrategy
                        registry:(NSObject<FlutterTextureRegistry> *)registry
                  viewController:(UIViewController *)viewController
                       eventSink:(void (^)(NSDictionary *))eventSink;

@property (nonatomic, readonly) int64_t textureId;

- (NSDictionary *)initialInfo;
- (void)play;
- (void)pause;
- (void)seekTo:(int64_t)positionMs;
- (void)dispose;

@end
