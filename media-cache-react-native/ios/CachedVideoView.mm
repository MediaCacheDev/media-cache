#import <UIKit/UIKit.h>
#import <AVFoundation/AVFoundation.h>
#import <React/RCTViewManager.h>
#import <React/RCTBridge.h>
#import <React/UIView+React.h>
#import <React/RCTEventDispatcher.h>
#include <mediacache/mediacache.h>

@interface CachedVideoView : UIView
@property (nonatomic, strong) AVPlayer *player;
@property (nonatomic, strong) AVPlayerLayer *playerLayer;
@property (nonatomic, strong) id timeObserver;
@property (nonatomic, copy) RCTBubblingEventBlock onLoad;
@property (nonatomic, copy) RCTBubblingEventBlock onProgress;
@property (nonatomic, copy) RCTBubblingEventBlock onEnd;
@property (nonatomic, copy) RCTBubblingEventBlock onPlaybackStateChanged;
@property (nonatomic, assign) mc_cache_t cache;
@property (nonatomic, assign) mc_session_t session;
@end

@implementation CachedVideoView

- (instancetype)init {
    self = [super init];
    if (self) {
        self.backgroundColor = [UIColor blackColor];
    }
    return self;
}

- (void)layoutSubviews {
    [super layoutSubviews];
    _playerLayer.frame = self.bounds;
}

- (void)setSourceWithKey:(NSString *)key url:(NSString *)url strategy:(NSString *)strategy {
    [self tearDown];

    NSString *basePath = [NSSearchPathForDirectoriesInDomains(NSCachesDirectory, NSUserDomainMask, YES)
                          firstObject];
    basePath = [basePath stringByAppendingPathComponent:@"mediacache_video"];
    [[NSFileManager defaultManager] createDirectoryAtPath:basePath
                              withIntermediateDirectories:YES
                                               attributes:nil
                                                    error:nil];

    mc_config_t cfg = {};
    cfg.base_path = basePath.UTF8String;
    cfg.max_size_bytes = 500 * 1024 * 1024;
    _cache = mc_create_with_urlsession(&cfg);

    int prefetch = [strategy isEqualToString:@"full"] ? MC_PREFETCH_FULL : MC_PREFETCH_PROGRESSIVE;
    _session = mc_create_session(_cache, key.UTF8String, url.UTF8String, prefetch);

    NSURL *videoURL = [NSURL URLWithString:url];
    AVPlayerItem *item = [AVPlayerItem playerItemWithURL:videoURL];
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
    if (_session) { mc_destroy_session(_session); _session = NULL; }
    if (_cache) { mc_destroy(_cache); _cache = NULL; }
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

RCT_CUSTOM_VIEW_PROPERTY(source, NSDictionary, CachedVideoView) {
    NSDictionary *src = [RCTConvert NSDictionary:json];
    NSString *key = src[@"key"];
    NSString *url = src[@"url"];
    NSString *strategy = src[@"prefetchStrategy"] ?: @"progressive";
    if (key && url) {
        [view setSourceWithKey:key url:url strategy:strategy];
    }
}

RCT_CUSTOM_VIEW_PROPERTY(paused, BOOL, CachedVideoView) {
    [view setPaused:[RCTConvert BOOL:json]];
}

RCT_CUSTOM_VIEW_PROPERTY(controls, BOOL, CachedVideoView) {
    // AVPlayer doesn't have built-in controls like ExoPlayer
}

RCT_CUSTOM_VIEW_PROPERTY(resizeMode, NSString, CachedVideoView) {
    [view setResizeMode:[RCTConvert NSString:json]];
}

RCT_EXPORT_VIEW_PROPERTY(onLoad, RCTBubblingEventBlock)
RCT_EXPORT_VIEW_PROPERTY(onProgress, RCTBubblingEventBlock)
RCT_EXPORT_VIEW_PROPERTY(onEnd, RCTBubblingEventBlock)
RCT_EXPORT_VIEW_PROPERTY(onPlaybackStateChanged, RCTBubblingEventBlock)

@end
