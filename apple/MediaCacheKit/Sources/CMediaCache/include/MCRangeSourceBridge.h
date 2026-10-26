#import <Foundation/Foundation.h>

NS_ASSUME_NONNULL_BEGIN

/// range-source, found at runtime: MediaCacheKit doesn't depend on it. The players that read
/// through it (alpha-video, alpha-video-gpu) bring it, and its registry only sends a data
/// source `readURL:offset:length:headers:response:data:completion:`, so no protocol is needed.
@interface MCRangeSourceBridge : NSObject

/// Whether the app has range-source.
@property (class, nonatomic, readonly) BOOL isAvailable;

/// Registers `dataSource` under `name` in range-source's `RangeDataSources`; NO without range-source.
+ (BOOL)registerDataSource:(id)dataSource name:(NSString *)name;

/// Unregisters `name` if `dataSource` is still the source registered under it.
+ (void)unregisterDataSource:(id)dataSource name:(NSString *)name;

/// A range-source `RangeDataInfo`, or nil without range-source.
+ (nullable id)dataInfoWithSize:(int64_t)size
                           etag:(nullable NSString *)etag
                   lastModified:(nullable NSString *)lastModified;

@end

NS_ASSUME_NONNULL_END
