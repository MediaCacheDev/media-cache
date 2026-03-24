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

        NSString *cachesDir = [NSSearchPathForDirectoriesInDomains(NSCachesDirectory, NSUserDomainMask, YES)
                               firstObject];
        NSString *docsDir = [NSSearchPathForDirectoriesInDomains(NSDocumentDirectory, NSUserDomainMask, YES)
                             firstObject];
        NSString *libDir = [NSSearchPathForDirectoriesInDomains(NSLibraryDirectory, NSUserDomainMask, YES)
                            firstObject];

        std::string cachesDirStr = std::string(cachesDir.UTF8String);
        std::string docsDirStr = std::string(docsDir.UTF8String);
        std::string filesDirStr = std::string(libDir.UTF8String) + "/Files";

        auto *httpPtr = static_cast<std::shared_ptr<mediacache::PlatformHttp> *>(
            mc_create_urlsession_http());
        auto http = *httpPtr;
        delete httpPtr;

        mediacachern::PathResolver resolver =
            [cachesDirStr, filesDirStr, docsDirStr](
                const std::string& name, const std::string& location) -> std::string {
            std::string base;
            if (location == "files") base = filesDirStr;
            else if (location == "documents") base = docsDirStr;
            else base = cachesDirStr;

            std::string path = base + "/" + name;
            [[NSFileManager defaultManager]
                createDirectoryAtPath:[NSString stringWithUTF8String:path.c_str()]
              withIntermediateDirectories:YES
                               attributes:nil
                                    error:nil];
            return path;
        };

        mediacachern::installMediaCacheFactory(rt, std::move(resolver), std::move(http));
    });
}

@end
