#import "MCPaths.h"

NSString * const MCDefaultCacheName = @"mediacache";

@implementation MCPaths

+ (NSString *)resolveBasePathWithLocation:(NSString *)location name:(NSString *)name {
    NSSearchPathDirectory searchPath;
    BOOL persistent;
    if ([location isEqualToString:@"files"]) {
        searchPath = NSApplicationSupportDirectory;
        persistent = YES;
    } else if ([location isEqualToString:@"documents"]) {
        searchPath = NSDocumentDirectory;
        persistent = YES;
    } else {
        searchPath = NSCachesDirectory;
        persistent = NO;
    }

    NSFileManager *fm = NSFileManager.defaultManager;
    // Application Support is the one that may genuinely not exist yet, so this
    // cannot assume the parent is there. Falling back to the temporary
    // directory rather than trapping on an empty result: a container missing
    // its standard directories is broken in a way that should surface as failed
    // reads and writes with a path in them, not as a crash inside init.
    NSArray<NSURL *> *candidates = [fm URLsForDirectory:searchPath inDomains:NSUserDomainMask];
    NSURL *base = candidates.firstObject
        ?: [NSURL fileURLWithPath:NSTemporaryDirectory() isDirectory:YES];

    NSURL *dir = [base URLByAppendingPathComponent:name isDirectory:YES];
    [fm createDirectoryAtURL:dir withIntermediateDirectories:YES attributes:nil error:nil];

    if (persistent) {
        // Errors ignored on purpose: failing to set the flag is worth neither
        // refusing to start nor a log line on every launch. The consequence is
        // a larger backup, not a broken cache.
        [dir setResourceValue:@YES forKey:NSURLIsExcludedFromBackupKey error:nil];
    }
    return dir.path;
}

@end
