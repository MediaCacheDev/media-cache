#import "CachedVideoPlayer.h"
#import "CacheResourceLoaderDelegate.h"
#include <os/log.h>

static os_log_t cvpLog(void) {
    static os_log_t log = nil;
    static dispatch_once_t onceToken;
    dispatch_once(&onceToken, ^{
        log = os_log_create("com.mediacache", "CachedVideoPlayer");
    });
    return log;
}

static void *statusContext = &statusContext;
static void *rateContext = &rateContext;
static void *playbackLikelyToKeepUpContext = &playbackLikelyToKeepUpContext;

@interface CachedVideoPlayer ()
@property (nonatomic, strong) AVPlayer *player;
@property (nonatomic, strong) AVPlayerItem *playerItem;
@property (nonatomic, strong) AVPlayerItemVideoOutput *videoOutput;
@property (nonatomic, strong) CacheResourceLoaderDelegate *resourceDelegate;
@property (nonatomic, weak) NSObject<FlutterTextureRegistry> *registry;
@property (nonatomic, copy) void (^eventSink)(NSDictionary *);
@property (nonatomic, assign) int64_t texId;
@property (nonatomic, assign) CVPixelBufferRef latestPixelBuffer;
@property (nonatomic, strong) CADisplayLink *displayLink;
@property (nonatomic, strong) NSTimer *positionTimer;
@property (nonatomic, assign) BOOL disposed;
@property (nonatomic, assign) BOOL isInitialized;
@property (nonatomic, assign) BOOL isPlaying;
@property (nonatomic, assign) BOOL waitingForFrame;
@property (nonatomic, strong) AVPlayerLayer *playerLayer;
@property (nonatomic, assign) CFTimeInterval targetTime;
@end

@implementation CachedVideoPlayer

- (instancetype)initWithCachePtr:(void *)cachePtr
                             url:(NSString *)url
                        cacheKey:(NSString *)cacheKey
                prefetchStrategy:(int)prefetchStrategy
                        registry:(NSObject<FlutterTextureRegistry> *)registry
                  viewController:(UIViewController *)viewController
                       eventSink:(void (^)(NSDictionary *))eventSink {
    self = [super init];
    if (self) {
        _registry = registry;
        _eventSink = eventSink;
        _disposed = NO;
        _isInitialized = NO;
        _isPlaying = NO;
        _waitingForFrame = NO;

        NSURL *originalURL = [NSURL URLWithString:url];
        _resourceDelegate = [[CacheResourceLoaderDelegate alloc]
            initWithCachePtr:cachePtr
                         key:cacheKey
                 originalURL:originalURL
               contentLength:-1
                 contentType:@"public.mpeg-4"
            prefetchStrategy:prefetchStrategy];

        NSURLComponents *components = [NSURLComponents componentsWithURL:originalURL
                                                resolvingAgainstBaseURL:NO];
        components.scheme = @"mediacache";
        NSURL *customURL = components.URL;

        AVURLAsset *asset = [AVURLAsset URLAssetWithURL:customURL options:nil];
        dispatch_queue_t loaderQueue = dispatch_queue_create("com.mediacache.resourceloader", DISPATCH_QUEUE_SERIAL);
        [asset.resourceLoader setDelegate:_resourceDelegate queue:loaderQueue];

        _playerItem = [AVPlayerItem playerItemWithAsset:asset];
        _player = [AVPlayer playerWithPlayerItem:_playerItem];
        _player.actionAtItemEnd = AVPlayerActionAtItemEndNone;

        // IOSurface-backed pixel buffers for Metal/GPU access (matches official video_player)
        NSDictionary *pixelBufferAttrs = @{
            (id)kCVPixelBufferPixelFormatTypeKey : @(kCVPixelFormatType_32BGRA),
            (id)kCVPixelBufferIOSurfacePropertiesKey : @{},
        };
        _videoOutput = [[AVPlayerItemVideoOutput alloc]
            initWithPixelBufferAttributes:pixelBufferAttrs];

        _texId = [registry registerTexture:self];

        // Hidden AVPlayerLayer — unlocks the video decoding pipeline on iOS 16+
        // (fixes blank pixel buffers from AVPlayerItemVideoOutput)
        _playerLayer = [AVPlayerLayer playerLayerWithPlayer:_player];
        if (viewController.view.layer) {
            [viewController.view.layer addSublayer:_playerLayer];
        }

        // Display link for frame delivery
        _displayLink = [CADisplayLink displayLinkWithTarget:self selector:@selector(displayLinkFired:)];
        [_displayLink addToRunLoop:[NSRunLoop mainRunLoop] forMode:NSRunLoopCommonModes];
        _displayLink.paused = YES;

        // KVO observers
        [_playerItem addObserver:self forKeyPath:@"status" options:NSKeyValueObservingOptionNew context:statusContext];
        [_playerItem addObserver:self forKeyPath:@"playbackLikelyToKeepUp" options:NSKeyValueObservingOptionNew context:playbackLikelyToKeepUpContext];
        [_player addObserver:self forKeyPath:@"rate" options:NSKeyValueObservingOptionNew context:rateContext];

        __weak __typeof(self) weakSelf = self;
        _positionTimer = [NSTimer scheduledTimerWithTimeInterval:0.25 repeats:YES block:^(NSTimer *timer) {
            __strong __typeof(self) strongSelf = weakSelf;
            if (!strongSelf || strongSelf.disposed) {
                [timer invalidate];
                return;
            }
            CMTime time = strongSelf.player.currentTime;
            if (CMTIME_IS_VALID(time)) {
                int posMs = (int)(CMTimeGetSeconds(time) * 1000.0);
                strongSelf.eventSink(@{@"event": @"positionChanged", @"positionMs": @(posMs)});
            }
        }];

        [[NSNotificationCenter defaultCenter] addObserver:self
            selector:@selector(playerItemDidReachEnd:)
            name:AVPlayerItemDidPlayToEndTimeNotification
            object:_playerItem];
    }
    return self;
}

- (void)dealloc {
    CVBufferRelease(_latestPixelBuffer);
}

- (int64_t)textureId {
    return _texId;
}

- (NSDictionary *)initialInfo {
    CMTime duration = _playerItem.duration;
    int durationMs = 0;
    if (CMTIME_IS_VALID(duration) && !CMTIME_IS_INDEFINITE(duration)) {
        durationMs = (int)(CMTimeGetSeconds(duration) * 1000.0);
    }
    CGSize size = _playerItem.presentationSize;
    return @{
        @"durationMs": @(durationMs),
        @"width": @((int)size.width),
        @"height": @((int)size.height),
    };
}

- (void)play {
    _isPlaying = YES;
    [self updatePlayingState];
}

- (void)pause {
    _isPlaying = NO;
    [self updatePlayingState];
}

- (void)updatePlayingState {
    if (!_isInitialized) return;
    if (_isPlaying) {
        [_player play];
    } else {
        [_player pause];
    }
    _displayLink.paused = !(_isPlaying || _waitingForFrame);
}

- (void)expectFrame {
    _waitingForFrame = YES;
    _displayLink.paused = NO;
}

- (void)seekTo:(int64_t)positionMs {
    CMTime target = CMTimeMake(positionMs, 1000);
    CMTime previous = _player.currentTime;
    [_player seekToTime:target toleranceBefore:kCMTimeZero toleranceAfter:kCMTimeZero
      completionHandler:^(BOOL finished) {
        if (CMTimeCompare(self.player.currentTime, previous) != 0) {
            dispatch_async(dispatch_get_main_queue(), ^{
                [self expectFrame];
            });
        }
    }];
}

- (void)dispose {
    if (_disposed) return;
    _disposed = YES;

    [[NSNotificationCenter defaultCenter] removeObserver:self];
    [_positionTimer invalidate];
    _positionTimer = nil;

    [_displayLink invalidate];
    _displayLink = nil;

    @try {
        [_playerItem removeObserver:self forKeyPath:@"status"];
        [_playerItem removeObserver:self forKeyPath:@"playbackLikelyToKeepUp"];
        [_player removeObserver:self forKeyPath:@"rate"];
    } @catch (NSException *e) {}

    [_player pause];
    if (_videoOutput) {
        [_playerItem removeOutput:_videoOutput];
    }
    [_playerLayer removeFromSuperlayer];
    [_registry unregisterTexture:_texId];
}

#pragma mark - FlutterTexture

- (CVPixelBufferRef)copyPixelBuffer {
    if (!_videoOutput) return CVBufferRetain(_latestPixelBuffer);

    const float resetThreshold = 0.5;
    CFTimeInterval currentTime = CACurrentMediaTime();
    CFTimeInterval duration = _displayLink.duration > 0 ? _displayLink.duration : (1.0 / 60.0);

    if (fabs(_targetTime - currentTime) > duration * resetThreshold) {
        _targetTime = currentTime;
    }
    _targetTime += duration;

    CMTime outputItemTime = [_videoOutput itemTimeForHostTime:_targetTime];
    if ([_videoOutput hasNewPixelBufferForItemTime:outputItemTime]) {
        CVPixelBufferRef buffer = [_videoOutput copyPixelBufferForItemTime:outputItemTime
                                                       itemTimeForDisplay:NULL];
        if (buffer) {
            CVBufferRelease(_latestPixelBuffer);
            _latestPixelBuffer = buffer;
        }
    }

    if (_waitingForFrame && _latestPixelBuffer) {
        _waitingForFrame = NO;
        if (!_isPlaying) {
            _displayLink.paused = YES;
        }
    }

    // Self-refresh: trigger another textureFrameAvailable from within copyPixelBuffer
    // (matches official video_player_avfoundation pattern)
    if (!_displayLink.paused) {
        dispatch_async(dispatch_get_main_queue(), ^{
            if (!self.disposed) {
                [self.registry textureFrameAvailable:self.texId];
            }
        });
    }

    if (_latestPixelBuffer) {
        return CVBufferRetain(_latestPixelBuffer);
    }
    return nil;
}

#pragma mark - Display Link

- (void)displayLinkFired:(CADisplayLink *)link {
    if (_disposed) return;
    [_registry textureFrameAvailable:_texId];
}

#pragma mark - KVO

- (void)observeValueForKeyPath:(NSString *)keyPath
                      ofObject:(id)object
                        change:(NSDictionary *)change
                       context:(void *)context {
    if (_disposed) return;

    if (context == statusContext) {
        dispatch_async(dispatch_get_main_queue(), ^{
            if (self.disposed) return;
            AVPlayerItemStatus status = self.playerItem.status;
            os_log_info(cvpLog(), "playerItem status=%ld", (long)status);

            if (status == AVPlayerItemStatusReadyToPlay && !self.isInitialized) {
                self.isInitialized = YES;

                // Attach video output NOW (after readyToPlay — same as official video_player)
                [self.playerItem addOutput:self.videoOutput];

                CMTime dur = self.playerItem.duration;
                if (CMTIME_IS_VALID(dur) && !CMTIME_IS_INDEFINITE(dur)) {
                    int durationMs = (int)(CMTimeGetSeconds(dur) * 1000.0);
                    os_log_info(cvpLog(), "duration=%dms", durationMs);
                    self.eventSink(@{@"event": @"durationChanged", @"durationMs": @(durationMs)});
                }
                CGSize size = self.playerItem.presentationSize;
                os_log_info(cvpLog(), "size=%.0fx%.0f", size.width, size.height);
                if (size.width > 0 && size.height > 0) {
                    self.eventSink(@{@"event": @"videoSizeChanged",
                                    @"width": @((int)size.width),
                                    @"height": @((int)size.height)});
                }
                self.eventSink(@{@"event": @"stateChanged", @"state": @"ready"});

                // Start playback if play was called before readyToPlay
                [self updatePlayingState];

                // Ensure first frame renders
                [self expectFrame];

            } else if (status == AVPlayerItemStatusFailed) {
                os_log_error(cvpLog(), "playerItem FAILED: %{public}@",
                             self.playerItem.error.localizedDescription ?: @"Unknown");
                self.eventSink(@{@"event": @"error",
                                @"message": self.playerItem.error.localizedDescription ?: @"Unknown error"});
            }
        });
    } else if (context == rateContext) {
        dispatch_async(dispatch_get_main_queue(), ^{
            if (self.disposed) return;
            BOOL playing = self.player.rate > 0;
            os_log_info(cvpLog(), "rate=%f isPlaying=%d", self.player.rate, playing);
            self.eventSink(@{@"event": @"stateChanged",
                            @"state": playing ? @"playing" : @"paused"});
        });
    } else if (context == playbackLikelyToKeepUpContext) {
        dispatch_async(dispatch_get_main_queue(), ^{
            if (self.disposed) return;
            BOOL likelyToKeepUp = self.playerItem.playbackLikelyToKeepUp;
            if (likelyToKeepUp) {
                [self updatePlayingState];
            }
            self.eventSink(@{@"event": @"stateChanged",
                            @"state": likelyToKeepUp ? @"ready" : @"buffering"});
        });
    }
}

#pragma mark - Notifications

- (void)playerItemDidReachEnd:(NSNotification *)notification {
    if (_disposed) return;
    dispatch_async(dispatch_get_main_queue(), ^{
        self.eventSink(@{@"event": @"stateChanged", @"state": @"ended"});
    });
}

@end
