#import <UIKit/UIKit.h>
#import <AVFoundation/AVFoundation.h>
#import <React/RCTViewManager.h>
#import <React/RCTBridge.h>
#import <React/UIView+React.h>
#import <React/RCTEventDispatcher.h>
#import <React/RCTUIManager.h>
#import "CachedVideoResourceLoader.h"
#include <mediacache/media_cache.h>
#include "../../MediaCacheKit/Sources/CMediaCache/platform/URLSessionPlatformHttp.h"

@class MediaCacheModule;

@interface MediaCacheModule : NSObject
+ (mediacache::MediaCache*)sharedCacheForInstanceId:(int)instanceId;
@end

@interface CachedVideoView : UIView
@property (nonatomic, strong) AVPlayer *player;
@property (nonatomic, strong) AVPlayerLayer *playerLayer;
@property (nonatomic, strong) id timeObserver;
@property (nonatomic, copy) RCTBubblingEventBlock onLoad;
@property (nonatomic, copy) RCTBubblingEventBlock onProgress;
@property (nonatomic, copy) RCTBubblingEventBlock onEnd;
@property (nonatomic, copy) RCTBubblingEventBlock onPlaybackStateChanged;
@property (nonatomic, assign) mediacache::MediaCache* ownedCache;
@property (nonatomic, strong) CachedVideoResourceLoader *resourceLoader;
@property (nonatomic, assign) int cacheInstanceId;
@end

@implementation CachedVideoView

- (instancetype)init {
    self = [super init];
    if (self) {
        self.backgroundColor = [UIColor blackColor];
        _cacheInstanceId = 0;
        _ownedCache = nullptr;
    }
    return self;
}

- (void)layoutSubviews {
    [super layoutSubviews];
    _playerLayer.frame = self.bounds;
}

- (void)setSourceWithKey:(NSString *)key url:(NSString *)url strategy:(NSString *)strategy cacheStrategy:(NSString *)cacheStrategyStr {
    [self tearDown];

    mediacache::MediaCache* cache = nullptr;
    if (_cacheInstanceId > 0) {
        cache = [MediaCacheModule sharedCacheForInstanceId:_cacheInstanceId];
    }

    if (!cache) {
        NSString *basePath = [NSSearchPathForDirectoriesInDomains(NSCachesDirectory, NSUserDomainMask, YES)
                              firstObject];
        basePath = [basePath stringByAppendingPathComponent:@"mediacache_video"];
        [[NSFileManager defaultManager] createDirectoryAtPath:basePath
                                  withIntermediateDirectories:YES
                                                   attributes:nil
                                                        error:nil];

        mediacache::MediaCacheConfig cfg;
        cfg.basePath = basePath.UTF8String;
        cfg.maxCacheSize = 500 * 1024 * 1024;
        cfg.http = mediacache::createURLSessionHttp();
        cache = new mediacache::MediaCache(cfg);
        _ownedCache = cache;
    }

    int prefetch = [strategy isEqualToString:@"full"]
        ? static_cast<int>(mediacache::PrefetchStrategy::Full)
        : static_cast<int>(mediacache::PrefetchStrategy::Progressive);

    int cacheStrat = 0;
    if ([cacheStrategyStr isEqualToString:@"network-first"]) cacheStrat = 1;
    else if ([cacheStrategyStr isEqualToString:@"stale-while-revalidate"]) cacheStrat = 2;
    else if ([cacheStrategyStr isEqualToString:@"cache-only"]) cacheStrat = 3;
    else if ([cacheStrategyStr isEqualToString:@"network-only"]) cacheStrat = 4;

    NSURL *originalURL = [NSURL URLWithString:url];

    NSURLComponents *components = [NSURLComponents componentsWithURL:originalURL resolvingAgainstBaseURL:NO];
    components.scheme = @"mediacache";
    NSURL *customURL = components.URL;

    _resourceLoader = [[CachedVideoResourceLoader alloc] initWithCache:cache
                                                                   key:key
                                                           originalURL:originalURL
                                                      prefetchStrategy:prefetch
                                                         cacheStrategy:cacheStrat];

    AVURLAsset *asset = [AVURLAsset URLAssetWithURL:customURL options:nil];
    dispatch_queue_t loaderQueue = dispatch_queue_create("com.mediacache.rn.videoloader", DISPATCH_QUEUE_SERIAL);
    [asset.resourceLoader setDelegate:_resourceLoader queue:loaderQueue];

    AVPlayerItem *item = [AVPlayerItem playerItemWithAsset:asset];
    _player = [AVPlayer playerWithPlayerItem:item];
    _playerLayer = [AVPlayerLayer playerLayerWithPlayer:_player];
    _playerLayer.videoGravity = AVLayerVideoGravityResizeAspect;
    _playerLayer.frame = self.bounds;
    [self.layer addSublayer:_playerLayer];

    __weak typeof(self) weakSelf = self;
    _timeObserver = [_player addPeriodicTimeObserverForInterval:CMTimeMakeWithSeconds(0.25, NSEC_PER_SEC)
                                                          queue:dispatch_get_main_queue()
                                                     usingBlock:^(CMTime time) {
        CachedVideoView *strongSelf = weakSelf;
        if (!strongSelf || !strongSelf.onProgress) return;
        double current = CMTimeGetSeconds(time);
        double buffered = 0;
        NSArray *ranges = strongSelf.player.currentItem.loadedTimeRanges;
        if (ranges.count > 0) {
            CMTimeRange r = [ranges.firstObject CMTimeRangeValue];
            buffered = CMTimeGetSeconds(CMTimeAdd(r.start, r.duration));
        }
        strongSelf.onProgress(@{
            @"currentTime": @(current),
            @"playableDuration": @(buffered),
        });
    }];

    [[NSNotificationCenter defaultCenter] addObserver:self
                                             selector:@selector(playerDidFinish:)
                                                 name:AVPlayerItemDidPlayToEndTimeNotification
                                               object:item];

    [item addObserver:self forKeyPath:@"status" options:NSKeyValueObservingOptionNew context:nil];
}

- (void)observeValueForKeyPath:(NSString *)keyPath ofObject:(id)object
                        change:(NSDictionary *)change context:(void *)context {
    if ([keyPath isEqualToString:@"status"]) {
        AVPlayerItem *item = (AVPlayerItem *)object;
        if (item.status == AVPlayerItemStatusReadyToPlay && self.onLoad) {
            double dur = CMTimeGetSeconds(item.duration);
            self.onLoad(@{@"duration": @(dur)});
        }
    }
}

- (void)playerDidFinish:(NSNotification *)notif {
    if (self.onEnd) self.onEnd(@{});
}

- (void)seekTo:(double)seconds {
    CMTime time = CMTimeMakeWithSeconds(seconds, NSEC_PER_SEC);
    [_player seekToTime:time toleranceBefore:kCMTimeZero toleranceAfter:kCMTimeZero];
}

- (void)setPaused:(BOOL)paused {
    if (paused) {
        [_player pause];
    } else {
        [_player play];
    }
}

- (void)setResizeMode:(NSString *)mode {
    if ([mode isEqualToString:@"cover"]) {
        _playerLayer.videoGravity = AVLayerVideoGravityResizeAspectFill;
    } else if ([mode isEqualToString:@"stretch"]) {
        _playerLayer.videoGravity = AVLayerVideoGravityResize;
    } else {
        _playerLayer.videoGravity = AVLayerVideoGravityResizeAspect;
    }
}

- (void)tearDown {
    [[NSNotificationCenter defaultCenter] removeObserver:self];
    if (_player && _timeObserver) {
        [_player removeTimeObserver:_timeObserver];
        _timeObserver = nil;
    }
    if (_player.currentItem) {
        @try { [_player.currentItem removeObserver:self forKeyPath:@"status"]; }
        @catch (NSException *e) {}
    }
    [_playerLayer removeFromSuperlayer];
    _playerLayer = nil;
    _player = nil;
    _resourceLoader = nil;
    if (_ownedCache) { delete _ownedCache; _ownedCache = nullptr; }
}

- (void)removeFromSuperview {
    [self tearDown];
    [super removeFromSuperview];
}

@end

@interface CachedVideoViewManager : RCTViewManager
@end

@implementation CachedVideoViewManager

RCT_EXPORT_MODULE(CachedVideoView)

- (UIView *)view {
    return [[CachedVideoView alloc] init];
}

RCT_CUSTOM_VIEW_PROPERTY(cacheInstanceId, int, CachedVideoView) {
    view.cacheInstanceId = [RCTConvert int:json];
}

RCT_CUSTOM_VIEW_PROPERTY(source, NSDictionary, CachedVideoView) {
    NSDictionary *src = [RCTConvert NSDictionary:json];
    NSString *key = src[@"key"];
    NSString *url = src[@"url"];
    NSString *strategy = src[@"prefetchStrategy"] ?: @"progressive";
    NSString *cacheStrategy = src[@"cacheStrategy"] ?: @"cache-first";
    if (key && url) {
        [view setSourceWithKey:key url:url strategy:strategy cacheStrategy:cacheStrategy];
    }
}

RCT_CUSTOM_VIEW_PROPERTY(paused, BOOL, CachedVideoView) {
    [view setPaused:[RCTConvert BOOL:json]];
}

RCT_CUSTOM_VIEW_PROPERTY(controls, BOOL, CachedVideoView) {
}

RCT_CUSTOM_VIEW_PROPERTY(resizeMode, NSString, CachedVideoView) {
    [view setResizeMode:[RCTConvert NSString:json]];
}

RCT_EXPORT_VIEW_PROPERTY(onLoad, RCTBubblingEventBlock)
RCT_EXPORT_VIEW_PROPERTY(onProgress, RCTBubblingEventBlock)
RCT_EXPORT_VIEW_PROPERTY(onEnd, RCTBubblingEventBlock)
RCT_EXPORT_VIEW_PROPERTY(onPlaybackStateChanged, RCTBubblingEventBlock)

- (NSDictionary<NSString *, NSNumber *> *)commandsMap {
    return @{@"seekTo": @1};
}

RCT_EXPORT_METHOD(seekTo:(nonnull NSNumber *)reactTag seconds:(double)seconds) {
    [self.bridge.uiManager addUIBlock:^(RCTUIManager *uiManager, NSDictionary<NSNumber *, UIView *> *viewRegistry) {
        CachedVideoView *view = (CachedVideoView *)viewRegistry[reactTag];
        if ([view isKindOfClass:[CachedVideoView class]]) {
            [view seekTo:seconds];
        }
    }];
}

@end
