#import "CachedVideoPlayerPlugin.h"
#import "CachedVideoPlayer.h"

@interface CachedVideoPlayerPlugin () <FlutterStreamHandler>
@property (nonatomic, strong) NSMutableDictionary<NSNumber *, CachedVideoPlayer *> *players;
@property (nonatomic, assign) int nextPlayerId;
@property (nonatomic, strong) FlutterEventSink flutterEventSink;
@property (nonatomic, weak) NSObject<FlutterTextureRegistry> *textureRegistry;
@property (nonatomic, weak) UIViewController *viewController;
@end

@implementation CachedVideoPlayerPlugin

+ (void)registerWithRegistrar:(NSObject<FlutterPluginRegistrar> *)registrar {
    FlutterMethodChannel *channel = [FlutterMethodChannel
        methodChannelWithName:@"cached_video_player"
              binaryMessenger:[registrar messenger]];
    FlutterEventChannel *eventChannel = [FlutterEventChannel
        eventChannelWithName:@"cached_video_player/events"
             binaryMessenger:[registrar messenger]];

    CachedVideoPlayerPlugin *instance = [[CachedVideoPlayerPlugin alloc] init];
    instance.textureRegistry = [registrar textures];
    instance.players = [NSMutableDictionary dictionary];
    instance.nextPlayerId = 1;

    // Get the root view controller for the hidden AVPlayerLayer
    UIViewController *vc = nil;
    UIApplication *app = [UIApplication sharedApplication];
    for (UIScene *scene in app.connectedScenes) {
        if ([scene isKindOfClass:[UIWindowScene class]]) {
            UIWindowScene *windowScene = (UIWindowScene *)scene;
            for (UIWindow *window in windowScene.windows) {
                if (window.isKeyWindow) {
                    vc = window.rootViewController;
                    break;
                }
            }
            if (vc) break;
        }
    }
    instance.viewController = vc;

    [registrar addMethodCallDelegate:instance channel:channel];
    [eventChannel setStreamHandler:instance];
}

- (FlutterError *)onListenWithArguments:(id)arguments eventSink:(FlutterEventSink)eventSink {
    self.flutterEventSink = eventSink;
    return nil;
}

- (FlutterError *)onCancelWithArguments:(id)arguments {
    self.flutterEventSink = nil;
    return nil;
}

- (void)handleMethodCall:(FlutterMethodCall *)call result:(FlutterResult)result {
    if ([@"create" isEqualToString:call.method]) {
        [self handleCreate:call.arguments result:result];
    } else if ([@"play" isEqualToString:call.method]) {
        [self handleCommand:call.arguments action:^(CachedVideoPlayer *p) { [p play]; }];
        result(nil);
    } else if ([@"pause" isEqualToString:call.method]) {
        [self handleCommand:call.arguments action:^(CachedVideoPlayer *p) { [p pause]; }];
        result(nil);
    } else if ([@"seekTo" isEqualToString:call.method]) {
        NSNumber *playerId = call.arguments[@"playerId"];
        CachedVideoPlayer *player = self.players[playerId];
        if (player) {
            int64_t positionMs = [call.arguments[@"positionMs"] longLongValue];
            [player seekTo:positionMs];
        }
        result(nil);
    } else if ([@"dispose" isEqualToString:call.method]) {
        NSNumber *playerId = call.arguments[@"playerId"];
        CachedVideoPlayer *player = self.players[playerId];
        if (player) {
            [player dispose];
            [self.players removeObjectForKey:playerId];
        }
        result(nil);
    } else {
        result(FlutterMethodNotImplemented);
    }
}

- (void)handleCreate:(NSDictionary *)args result:(FlutterResult)result {
    NSString *url = args[@"url"];
    NSString *cacheKey = args[@"cacheKey"] ?: url;
    int64_t cachePtr = [args[@"cachePtr"] longLongValue];
    int prefetchStrategy = [args[@"prefetchStrategy"] intValue];

    int playerId = self.nextPlayerId++;
    NSNumber *playerIdNum = @(playerId);

    __weak __typeof(self) weakSelf = self;
    CachedVideoPlayer *player = [[CachedVideoPlayer alloc]
        initWithCachePtr:(void *)cachePtr
                     url:url
                cacheKey:cacheKey
        prefetchStrategy:prefetchStrategy
                registry:self.textureRegistry
          viewController:self.viewController
               eventSink:^(NSDictionary *event) {
                   __strong __typeof(self) strongSelf = weakSelf;
                   if (!strongSelf || !strongSelf.flutterEventSink) return;
                   NSMutableDictionary *eventWithId = [event mutableCopy];
                   eventWithId[@"playerId"] = playerIdNum;
                   strongSelf.flutterEventSink(eventWithId);
               }];

    self.players[playerIdNum] = player;

    NSDictionary *info = [player initialInfo];
    result(@{
        @"playerId": playerIdNum,
        @"textureId": @(player.textureId),
        @"durationMs": info[@"durationMs"] ?: @0,
        @"width": info[@"width"] ?: @0,
        @"height": info[@"height"] ?: @0,
    });
}

- (void)handleCommand:(NSDictionary *)args action:(void (^)(CachedVideoPlayer *))action {
    NSNumber *playerId = args[@"playerId"];
    CachedVideoPlayer *player = self.players[playerId];
    if (player) {
        action(player);
    }
}

@end
