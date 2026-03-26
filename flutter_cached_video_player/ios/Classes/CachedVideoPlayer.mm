#import "CachedVideoPlayer.h"
#import "CacheResourceLoaderDelegate.h"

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
@property (nonatomic, strong) id timeObserver;
@end

@implementation CachedVideoPlayer

- (instancetype)initWithCachePtr:(void *)cachePtr
                             url:(NSString *)url
                        cacheKey:(NSString *)cacheKey
                prefetchStrategy:(int)prefetchStrategy
                        registry:(NSObject<FlutterTextureRegistry> *)registry
                       eventSink:(void (^)(NSDictionary *))eventSink {
    self = [super init];
    if (self) {
        _registry = registry;
        _eventSink = eventSink;
        _disposed = NO;

        NSURL *originalURL = [NSURL URLWithString:url];
        _resourceDelegate = [[CacheResourceLoaderDelegate alloc]
            initWithCachePtr:cachePtr
                         key:cacheKey
                 originalURL:originalURL
               contentLength:-1
                 contentType:@"public.mpeg-4"
            prefetchStrategy:prefetchStrategy];

        // Build mediacache:// URL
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

        NSDictionary *pixelBufferAttrs = @{
            (id)kCVPixelBufferPixelFormatTypeKey: @(kCVPixelFormatType_32BGRA),
        };
        _videoOutput = [[AVPlayerItemVideoOutput alloc]
            initWithPixelBufferAttributes:pixelBufferAttrs];
        [_playerItem addOutput:_videoOutput];

        _texId = [registry registerTexture:self];

        // Display link for frame delivery
        _displayLink = [CADisplayLink displayLinkWithTarget:self selector:@selector(displayLinkFired:)];
        [_displayLink addToRunLoop:[NSRunLoop mainRunLoop] forMode:NSRunLoopCommonModes];
        _displayLink.paused = NO;

        // KVO for state changes
        [_playerItem addObserver:self forKeyPath:@"status" options:NSKeyValueObservingOptionNew context:nil];
        [_player addObserver:self forKeyPath:@"rate" options:NSKeyValueObservingOptionNew context:nil];

        // Position timer
        __weak typeof(self) weakSelf = self;
        _positionTimer = [NSTimer scheduledTimerWithTimeInterval:0.25 repeats:YES block:^(NSTimer *timer) {
            typeof(self) strongSelf = weakSelf;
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

        // End notification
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
    [_player play];
}

- (void)pause {
    [_player pause];
}

- (void)seekTo:(int64_t)positionMs {
    CMTime target = CMTimeMake(positionMs, 1000);
    [_player seekToTime:target toleranceBefore:kCMTimeZero toleranceAfter:kCMTimeZero];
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
        [_player removeObserver:self forKeyPath:@"rate"];
    } @catch (NSException *e) {}

    [_player pause];
    [_playerItem removeOutput:_videoOutput];

    [_registry unregisterTexture:_texId];
}

#pragma mark - FlutterTexture

- (CVPixelBufferRef)copyPixelBuffer {
    CMTime outputTime = [_videoOutput itemTimeForHostTime:CACurrentMediaTime()];
    if ([_videoOutput hasNewPixelBufferForItemTime:outputTime]) {
        CVPixelBufferRef buffer = [_videoOutput copyPixelBufferForItemTime:outputTime
                                                       itemTimeForDisplay:NULL];
        if (buffer) {
            CVBufferRelease(_latestPixelBuffer);
            _latestPixelBuffer = buffer;
        }
    }
    return CVBufferRetain(_latestPixelBuffer);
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

    if ([keyPath isEqualToString:@"status"] && object == _playerItem) {
        dispatch_async(dispatch_get_main_queue(), ^{
            if (self.disposed) return;
            switch (self.playerItem.status) {
                case AVPlayerItemStatusReadyToPlay: {
                    CMTime dur = self.playerItem.duration;
                    if (CMTIME_IS_VALID(dur) && !CMTIME_IS_INDEFINITE(dur)) {
                        int durationMs = (int)(CMTimeGetSeconds(dur) * 1000.0);
                        self.eventSink(@{@"event": @"durationChanged", @"durationMs": @(durationMs)});
                    }
                    CGSize size = self.playerItem.presentationSize;
                    if (size.width > 0 && size.height > 0) {
                        self.eventSink(@{@"event": @"videoSizeChanged",
                                        @"width": @((int)size.width),
                                        @"height": @((int)size.height)});
                    }
                    self.eventSink(@{@"event": @"stateChanged", @"state": @"ready"});
                    break;
                }
                case AVPlayerItemStatusFailed:
                    self.eventSink(@{@"event": @"error",
                                    @"message": self.playerItem.error.localizedDescription ?: @"Unknown error"});
                    break;
                default:
                    break;
            }
        });
    } else if ([keyPath isEqualToString:@"rate"] && object == _player) {
        dispatch_async(dispatch_get_main_queue(), ^{
            if (self.disposed) return;
            BOOL isPlaying = self.player.rate > 0;
            self.eventSink(@{@"event": @"stateChanged",
                            @"state": isPlaying ? @"playing" : @"paused"});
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
