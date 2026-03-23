#import <React/RCTBridge+Private.h>
#import <React/RCTCxxBridgeDelegate.h>
#import <React/RCTBridgeModule.h>
#include "MediaCacheHostObject.h"
#include <mediacache/platform_http.h>

extern "C" void* mc_create_urlsession_http(void);

@interface MediaCacheJSIInstaller : NSObject <RCTBridgeModule>
@end

@implementation MediaCacheJSIInstaller

RCT_EXPORT_MODULE(MediaCacheJSIInstaller)

+ (BOOL)requiresMainQueueSetup { return YES; }

- (void)setBridge:(RCTBridge *)bridge {
    [super setValue:bridge forKey:@"bridge"];

    __weak RCTBridge *weakBridge = bridge;
    dispatch_async(dispatch_get_main_queue(), ^{
        RCTBridge *strongBridge = weakBridge;
        if (!strongBridge) return;

        RCTCxxBridge *cxxBridge = (RCTCxxBridge *)strongBridge;
        if (!cxxBridge.runtime) return;

        auto &rt = *(facebook::jsi::Runtime *)cxxBridge.runtime;

        NSString *basePath = [NSSearchPathForDirectoriesInDomains(NSCachesDirectory, NSUserDomainMask, YES)
                              firstObject];
        basePath = [basePath stringByAppendingPathComponent:@"mediacache"];
        [[NSFileManager defaultManager] createDirectoryAtPath:basePath
                                  withIntermediateDirectories:YES
                                                   attributes:nil
                                                        error:nil];

        auto *httpPtr = static_cast<std::shared_ptr<mediacache::PlatformHttp> *>(
            mc_create_urlsession_http());
        auto http = *httpPtr;
        delete httpPtr;

        mediacachern::installMediaCache(
            rt,
            std::string(basePath.UTF8String),
            500LL * 1024 * 1024,
            std::move(http));
    });
}

@end
