#import <UIKit/UIKit.h>
#import <AVFoundation/AVFoundation.h>
#import <AVKit/AVKit.h>
#import <React/RCTViewManager.h>
#import <React/RCTBridge.h>
#import <React/UIView+React.h>
#import <React/RCTEventDispatcher.h>
#import <React/RCTUIManager.h>
// MCNativeCache.h first: the generated `MediaCacheKit-Swift.h` names ObjC types
// declared there (`MCLogHandler`) but only imports the CMediaCache module behind
// `__has_feature(objc_modules)`, which is off for this translation unit.
#import <CMediaCache/MCNativeCache.h>
#import <MediaCacheKit/MediaCacheKit-Swift.h>
#include <CMediaCache/mediacache/media_cache.h>
#include <CMediaCache/URLSessionPlatformHttp.h>

@class MediaCacheModule;

@interface MediaCacheModule : NSObject
+ (mediacache::MediaCache*)sharedCacheForInstanceId:(int)instanceId;
+ (MCKitCache *)sharedKitForInstanceId:(int)instanceId;
@end

@interface CachedVideoView : UIView
@property (nonatomic, strong) AVPlayer *player;
@property (nonatomic, strong) AVPlayerLayer *playerLayer;
@property (nonatomic, strong) AVPlayerViewController *playerVC;
@property (nonatomic, strong) id timeObserver;
@property (nonatomic, copy) RCTDirectEventBlock onLoad;
@property (nonatomic, copy) RCTDirectEventBlock onProgress;
@property (nonatomic, copy) RCTDirectEventBlock onCacheProgress;
@property (nonatomic, copy) RCTDirectEventBlock onEnd;
@property (nonatomic, copy) RCTDirectEventBlock onPlaybackStateChanged;
// SDK facade for a view-owned fallback cache (used only when no cacheInstanceId
// is supplied). Owns its native cache; released on teardown.
@property (nonatomic, strong) MCKitCache *ownedKit;
// Cache backing the active stream session (null in "file" mode) + its key,
// used to subscribe to the core CacheProgress push event for buffered ranges.
@property (nonatomic, assign) mediacache::MediaCache* streamCache;
@property (nonatomic, copy) NSString *streamKey;
@property (nonatomic, assign) BOOL reportCacheProgress;
// SDK facade that produced the active player item + whether it's HLS, so
// teardown can balance the refcounted HLS proxy acquire.
@property (nonatomic, strong) MCKitCache *streamKit;
@property (nonatomic, assign) BOOL streamIsHLS;
@property (nonatomic, assign) int cacheInstanceId;
@property (nonatomic, strong) NSDictionary *pendingSource;
@property (nonatomic, assign) BOOL cacheInstanceIdSet;
@property (nonatomic, assign) BOOL isPaused;
@property (nonatomic, assign) BOOL showControls;
@property (nonatomic, copy) NSString *playbackMode;
@property (nonatomic, assign) BOOL setupScheduled;
@property (nonatomic, assign) BOOL isMuted;
@property (nonatomic, assign) BOOL loopMode;
@property (nonatomic, assign) float videoVolume;
@property (nonatomic, assign) float playbackRate;
- (void)trySetupIfReady;
- (void)setMuted:(BOOL)muted;
- (void)setLoopMode:(BOOL)loop;
- (void)setVideoVolume:(float)volume;
- (void)setPlaybackRate:(float)rate;
@end

@implementation CachedVideoView {
    // Unsubscribe handle for the push-based core CacheProgress subscription
    // (no polling - the core pushes coalesced progress as bytes land). Invoked
    // before the backing cache is released.
    std::function<void()> _cacheProgressUnsub;
}

- (instancetype)init {
    self = [super init];
    if (self) {
        self.backgroundColor = [UIColor blackColor];
        _cacheInstanceId = 0;
        _ownedKit = nil;
        _streamKit = nil;
        _streamIsHLS = NO;
        _cacheInstanceIdSet = NO;
        _pendingSource = nil;
        _isPaused = YES;
        _showControls = YES;
        _playbackMode = @"stream";
        _setupScheduled = NO;
        _isMuted = NO;
        _loopMode = NO;
        _videoVolume = 1.0f;
        _playbackRate = 1.0f;
        _streamCache = nullptr;
        _streamKey = nil;
        _reportCacheProgress = NO;
    }
    return self;
}

- (void)trySetupIfReady {
    if (!_cacheInstanceIdSet || !_pendingSource) return;
    // Defer to the next runloop tick so every prop in the current React update
    // (source, cacheInstanceId, playbackMode …) is applied before we build the
    // player - prop-set order is not deterministic.
    if (_setupScheduled) return;
    _setupScheduled = YES;
    __weak CachedVideoView *weakSelf = self;
    dispatch_async(dispatch_get_main_queue(), ^{
        CachedVideoView *strongSelf = weakSelf;
        if (!strongSelf) return;
        strongSelf.setupScheduled = NO;
        if (!strongSelf.cacheInstanceIdSet || !strongSelf.pendingSource) return;
        NSDictionary *src = strongSelf.pendingSource;
        NSString *key = src[@"key"];
        NSString *url = src[@"url"];
        NSString *strategy = src[@"downloadMode"] ?: @"progressive";
        NSString *cacheStrategy = src[@"cacheStrategy"] ?: @"cache-first";
        NSString *streamOptionsJson = [src[@"streamOptionsJson"] isKindOfClass:[NSString class]]
            ? src[@"streamOptionsJson"] : nil;
        NSString *videoEvictionMode = [src[@"videoEvictionMode"] isKindOfClass:[NSString class]]
            ? src[@"videoEvictionMode"] : nil;
        // Explicit adaptive format ("hls"|"dash") - overrides URL-extension sniffing
        // for signed / extensionless manifest URLs.
        NSString *format = [src[@"format"] isKindOfClass:[NSString class]]
            ? src[@"format"] : nil;
        strongSelf.pendingSource = nil;
        if (key && url) {
            [strongSelf setSourceWithKey:key url:url strategy:strategy cacheStrategy:cacheStrategy
                       streamOptionsJson:streamOptionsJson videoEvictionMode:videoEvictionMode
                                  format:format];
        }
    });
}

- (void)layoutSubviews {
    [super layoutSubviews];
    _playerLayer.frame = self.bounds;
    _playerVC.view.frame = self.bounds;
}

- (void)setSourceWithKey:(NSString *)key url:(NSString *)url strategy:(NSString *)strategy cacheStrategy:(NSString *)cacheStrategyStr {
    [self setSourceWithKey:key url:url strategy:strategy cacheStrategy:cacheStrategyStr
         streamOptionsJson:nil videoEvictionMode:nil format:nil];
}

- (void)setSourceWithKey:(NSString *)key url:(NSString *)url strategy:(NSString *)strategy cacheStrategy:(NSString *)cacheStrategyStr
       streamOptionsJson:(NSString *)streamOptionsJson videoEvictionMode:(NSString *)videoEvictionMode
                  format:(NSString *)format {
    [self tearDown];

    AVPlayerItem *item = nil;
    if ([_playbackMode isEqualToString:@"file"]) {
        // Download-then-play: `url` is an already-cached local file. Play it
        // directly - no cache routing.
        NSURL *fileURL = [url hasPrefix:@"file:"]
            ? [NSURL URLWithString:url]
            : [NSURL fileURLWithPath:url];
        AVURLAsset *asset = [AVURLAsset URLAssetWithURL:fileURL options:nil];
        item = [AVPlayerItem playerItemWithAsset:asset];
        _streamCache = nullptr;
        _streamKey = nil;
    } else {
        // SDK-owns model (Android parity): borrow the shared MediaCacheKit facade
        // for this instance (or build a view-owned fallback), then let the SDK
        // create the AVPlayerItem - progressive via the resource loader, HLS via
        // the local proxy + per-video VideoMemberStore. This is what gives RN iOS
        // an HLS path on both the old and new RN architectures.
        MCKitCache *kit = nil;
        if (_cacheInstanceId > 0) {
            kit = [MediaCacheModule sharedKitForInstanceId:_cacheInstanceId];
        }

        if (!kit) {
            NSString *basePath = [NSSearchPathForDirectoriesInDomains(NSCachesDirectory, NSUserDomainMask, YES)
                                  firstObject];
            basePath = [basePath stringByAppendingPathComponent:@"mediacache_video"];
            [[NSFileManager defaultManager] createDirectoryAtPath:basePath
                                      withIntermediateDirectories:YES
                                                       attributes:nil
                                                            error:nil];

            mediacache::MediaCacheConfig cfg;
            cfg.basePath = basePath.UTF8String;
            cfg.maxSizeBytes = 500 * 1024 * 1024;
            cfg.http = mediacache::createURLSessionHttp();
            auto* c = new mediacache::MediaCache(cfg);
            _ownedKit = [[MCKitCache alloc] initWithAdoptingHandle:c
                                                          strategy:mediacache::legacyIntFromStrategyType(cfg.strategy)];
            kit = _ownedKit;
        }

        int cacheStrat = 0;
        if ([cacheStrategyStr isEqualToString:@"network-first"]) cacheStrat = 1;
        else if ([cacheStrategyStr isEqualToString:@"stale-while-revalidate"]) cacheStrat = 2;
        else if ([cacheStrategyStr isEqualToString:@"cache-only"]) cacheStrat = 3;
        else if ([cacheStrategyStr isEqualToString:@"network-only"]) cacheStrat = 4;

        NSURL *originalURL = [NSURL URLWithString:url];
        // DASH isn't supported on iOS; only HLS playlists go the proxy route.
        // An explicit `format` from JS wins over URL-extension sniffing (signed /
        // extensionless manifests): "hls" → proxy route; "dash" → unsupported here,
        // so treat as non-HLS (progressive fallback). Absent → sniff the extension
        // (query/fragment stripped by pathExtension).
        BOOL isHLS;
        if ([format isEqualToString:@"hls"]) {
            isHLS = YES;
        } else if ([format isEqualToString:@"dash"]) {
            isHLS = NO;
        } else {
            NSString *ext = originalURL.pathExtension.lowercaseString;
            isHLS = [ext isEqualToString:@"m3u8"] || [ext isEqualToString:@"m3u"];
        }

        item = [kit makePlayerItemForURL:originalURL
                                     key:key
                                   isHLS:isHLS
                                strategy:static_cast<int32_t>(cacheStrat)
                            downloadMode:strategy
                       videoEvictionMode:videoEvictionMode
                             optionsJSON:streamOptionsJson];

        // Retain for teardown (proxy refcount balance) + cache-progress
        // subscription (keyed by the resolved `key`, matching the write path).
        _streamKit = kit;
        _streamIsHLS = isHLS;
        _streamCache = (mediacache::MediaCache*)[kit cppHandle];
        _streamKey = key;
    }

    _player = [AVPlayer playerWithPlayerItem:item];

    if (_showControls) {
        _playerVC = [[AVPlayerViewController alloc] init];
        _playerVC.player = _player;
        _playerVC.showsPlaybackControls = YES;
        _playerVC.view.frame = self.bounds;
        _playerVC.view.autoresizingMask = UIViewAutoresizingFlexibleWidth | UIViewAutoresizingFlexibleHeight;
        [self addSubview:_playerVC.view];
    } else {
        _playerLayer = [AVPlayerLayer playerLayerWithPlayer:_player];
        _playerLayer.videoGravity = AVLayerVideoGravityResizeAspect;
        _playerLayer.frame = self.bounds;
        [self.layer addSublayer:_playerLayer];
    }

    __weak CachedVideoView *weakSelf = self;
    _timeObserver = [_player addPeriodicTimeObserverForInterval:CMTimeMakeWithSeconds(0.25, NSEC_PER_SEC)
                                                          queue:dispatch_get_main_queue()
                                                     usingBlock:^(CMTime time) {
        CachedVideoView *strongSelf = weakSelf;
        if (!strongSelf) return;
        if (strongSelf.onProgress) {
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
        }
    }];

    [[NSNotificationCenter defaultCenter] addObserver:self
                                             selector:@selector(playerDidFinish:)
                                                 name:AVPlayerItemDidPlayToEndTimeNotification
                                               object:item];

    [item addObserver:self forKeyPath:@"status" options:NSKeyValueObservingOptionNew context:nil];
    // Play/pause push event (Android parity): AVPlayer.timeControlStatus flips to
    // Playing once playback actually starts and to Paused/WaitingToPlay when it
    // stalls or is paused - a real KVO signal, no polling.
    [_player addObserver:self forKeyPath:@"timeControlStatus" options:NSKeyValueObservingOptionNew context:nil];

    _player.muted = _isMuted;
    _player.volume = _videoVolume;

    if (!_isPaused) {
        if (_playbackRate > 0) {
            _player.rate = _playbackRate;
        } else {
            [_player play];
        }
    }

    [self updateCacheProgressSubscription];
}

- (void)setReportCacheProgress:(BOOL)report {
    if (_reportCacheProgress == report) return;
    _reportCacheProgress = report;
    // Toggle the live subscription so a listener attached/detached after the
    // player was built takes effect immediately.
    [self updateCacheProgressSubscription];
}

/**
 * (Re)wire the push-based cache-progress subscription. Subscribes to the
 * first-class core `CacheProgress` event for the resolved key - no polling: the
 * core pushes coalesced progress (cachedBytes / totalSize) as streamed bytes
 * land, and we pull the current `ranges` per push for the buffer bar. Gated on
 * `reportCacheProgress` so nothing runs unless JS attached an `onCacheProgress`
 * listener. Idempotent: any prior subscription is torn down first.
 */
- (void)updateCacheProgressSubscription {
    if (_cacheProgressUnsub) { _cacheProgressUnsub(); _cacheProgressUnsub = nullptr; }
    if (!_reportCacheProgress) return;
    mediacache::MediaCache *cache = _streamCache;
    NSString *key = _streamKey;
    if (cache == nullptr || key == nil) return;
    std::string k = key.UTF8String;
    __weak CachedVideoView *weakSelf = self;
    try {
        _cacheProgressUnsub = cache->eventEmitter().onForKey(
            mediacache::EventType::CacheProgress, k,
            [weakSelf, cache, k](const mediacache::CacheEvent &ev) {
                // The core callback may fire off the main thread. Pull ranges +
                // totals here, then hop to main to emit to JS.
                int64_t cached = ev.bytesReceived;
                int64_t total = ev.totalBytes;
                if (total <= 0) {
                    try {
                        auto meta = cache->getMetadata(k);
                        if (meta) total = meta->totalSize;
                    } catch (...) {}
                }
                NSMutableArray *rangesArray = [NSMutableArray array];
                try {
                    std::vector<mediacache::ByteRange> ranges = cache->getBufferedRanges(k);
                    for (const auto &r : ranges) {
                        [rangesArray addObject:@{ @"fromBytes": @(r.fromBytes), @"toBytes": @(r.toBytes) }];
                    }
                } catch (...) {}
                double percent = total > 0 ? ((double)cached / (double)total) * 100.0 : 0.0;
                dispatch_async(dispatch_get_main_queue(), ^{
                    CachedVideoView *strongSelf = weakSelf;
                    if (!strongSelf || !strongSelf.onCacheProgress) return;
                    strongSelf.onCacheProgress(@{
                        @"cachedBytes": @(cached),
                        @"totalSize": @(total),
                        @"percent": @(percent),
                        @"ranges": rangesArray,
                    });
                });
            });
    } catch (...) {
        // best-effort: a destroyed cache / missing entry just skips wiring
    }
}

- (void)observeValueForKeyPath:(NSString *)keyPath ofObject:(id)object
                        change:(NSDictionary *)change context:(void *)context {
    if ([keyPath isEqualToString:@"status"]) {
        AVPlayerItem *item = (AVPlayerItem *)object;
        if (item.status == AVPlayerItemStatusReadyToPlay && self.onLoad) {
            double dur = CMTimeGetSeconds(item.duration);
            self.onLoad(@{@"duration": @(dur)});
        }
    } else if ([keyPath isEqualToString:@"timeControlStatus"]) {
        if (self.onPlaybackStateChanged) {
            BOOL isPlaying = _player.timeControlStatus == AVPlayerTimeControlStatusPlaying;
            self.onPlaybackStateChanged(@{@"isPlaying": @(isPlaying)});
        }
    }
}

- (void)playerDidFinish:(NSNotification *)notif {
    if (_loopMode) {
        [_player seekToTime:kCMTimeZero];
        if (_playbackRate > 0) {
            _player.rate = _playbackRate;
        } else {
            [_player play];
        }
        return;
    }
    if (self.onEnd) self.onEnd(@{});
}

- (void)seekTo:(double)seconds {
    CMTime time = CMTimeMakeWithSeconds(seconds, NSEC_PER_SEC);
    [_player seekToTime:time toleranceBefore:kCMTimeZero toleranceAfter:kCMTimeZero];
}

- (void)setPaused:(BOOL)paused {
    _isPaused = paused;
    if (!_player) return;
    if (paused) {
        [_player pause];
    } else if (_playbackRate > 0) {
        _player.rate = _playbackRate;
    } else {
        [_player play];
    }
}

- (void)setMuted:(BOOL)muted {
    _isMuted = muted;
    _player.muted = muted;
}

- (void)setLoopMode:(BOOL)loop {
    _loopMode = loop;
}

- (void)setVideoVolume:(float)volume {
    _videoVolume = volume;
    _player.volume = volume;
}

- (void)setPlaybackRate:(float)rate {
    _playbackRate = rate > 0 ? rate : 1.0f;
    if (_player && !_isPaused) {
        _player.rate = _playbackRate;
    }
}

- (void)setResizeMode:(NSString *)mode {
    AVLayerVideoGravity gravity = AVLayerVideoGravityResizeAspect;
    if ([mode isEqualToString:@"cover"]) {
        gravity = AVLayerVideoGravityResizeAspectFill;
    } else if ([mode isEqualToString:@"stretch"]) {
        gravity = AVLayerVideoGravityResize;
    }
    _playerLayer.videoGravity = gravity;
    if (_playerVC) {
        _playerVC.videoGravity = gravity;
    }
}

- (void)tearDown {
    // Drop the push subscription before releasing the cache it targets.
    if (_cacheProgressUnsub) { _cacheProgressUnsub(); _cacheProgressUnsub = nullptr; }
    [[NSNotificationCenter defaultCenter] removeObserver:self];
    if (_player && _timeObserver) {
        [_player removeTimeObserver:_timeObserver];
        _timeObserver = nil;
    }
    if (_player.currentItem) {
        @try { [_player.currentItem removeObserver:self forKeyPath:@"status"]; }
        @catch (NSException *e) {}
    }
    if (_player) {
        @try { [_player removeObserver:self forKeyPath:@"timeControlStatus"]; }
        @catch (NSException *e) {}
    }
    if (_playerVC) {
        [_playerVC.view removeFromSuperview];
        _playerVC.player = nil;
        _playerVC = nil;
    }
    [_playerLayer removeFromSuperlayer];
    _playerLayer = nil;
    _player = nil;
    // Balance the refcounted HLS proxy acquire from makePlayerItem (no-op for
    // progressive). Release the proxy *before* dropping cache refs so the proxy
    // singleton can't outlive a view-owned cache.
    if (_streamIsHLS) { [_streamKit releaseHlsProxy]; }
    _streamKit = nil;
    _streamIsHLS = NO;
    _streamCache = nullptr;
    _streamKey = nil;
    // Dropping the facade frees the view-owned fallback cache (SDK-owns).
    _ownedKit = nil;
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
    view.cacheInstanceIdSet = YES;
    [view trySetupIfReady];
}

RCT_CUSTOM_VIEW_PROPERTY(playbackMode, NSString, CachedVideoView) {
    view.playbackMode = json ? [RCTConvert NSString:json] : @"stream";
}

RCT_CUSTOM_VIEW_PROPERTY(source, NSDictionary, CachedVideoView) {
    view.pendingSource = [RCTConvert NSDictionary:json];
    [view trySetupIfReady];
}

RCT_CUSTOM_VIEW_PROPERTY(paused, BOOL, CachedVideoView) {
    [view setPaused:[RCTConvert BOOL:json]];
}

RCT_CUSTOM_VIEW_PROPERTY(controls, BOOL, CachedVideoView) {
    view.showControls = [RCTConvert BOOL:json];
}

RCT_CUSTOM_VIEW_PROPERTY(resizeMode, NSString, CachedVideoView) {
    [view setResizeMode:[RCTConvert NSString:json]];
}

RCT_CUSTOM_VIEW_PROPERTY(muted, BOOL, CachedVideoView) {
    [view setMuted:[RCTConvert BOOL:json]];
}

RCT_CUSTOM_VIEW_PROPERTY(loop, BOOL, CachedVideoView) {
    [view setLoopMode:[RCTConvert BOOL:json]];
}

RCT_CUSTOM_VIEW_PROPERTY(volume, float, CachedVideoView) {
    [view setVideoVolume:json ? [RCTConvert float:json] : 1.0f];
}

RCT_CUSTOM_VIEW_PROPERTY(rate, float, CachedVideoView) {
    [view setPlaybackRate:json ? [RCTConvert float:json] : 1.0f];
}

RCT_CUSTOM_VIEW_PROPERTY(reportCacheProgress, BOOL, CachedVideoView) {
    view.reportCacheProgress = [RCTConvert BOOL:json];
}

RCT_EXPORT_VIEW_PROPERTY(onLoad, RCTDirectEventBlock)
RCT_EXPORT_VIEW_PROPERTY(onProgress, RCTDirectEventBlock)
RCT_EXPORT_VIEW_PROPERTY(onCacheProgress, RCTDirectEventBlock)
RCT_EXPORT_VIEW_PROPERTY(onEnd, RCTDirectEventBlock)
RCT_EXPORT_VIEW_PROPERTY(onPlaybackStateChanged, RCTDirectEventBlock)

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
