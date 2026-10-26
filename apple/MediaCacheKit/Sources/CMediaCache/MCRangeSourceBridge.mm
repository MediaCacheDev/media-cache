#import "MCRangeSourceBridge.h"
#import <objc/message.h>

@implementation MCRangeSourceBridge

+ (BOOL)isAvailable {
    return NSClassFromString(@"RangeDataSources") != nil && NSClassFromString(@"RangeDataInfo") != nil;
}

+ (BOOL)registerDataSource:(id)dataSource name:(NSString *)name {
    Class registry = NSClassFromString(@"RangeDataSources");
    SEL sel = NSSelectorFromString(@"registerDataSource:name:");
    if (![registry respondsToSelector:sel]) return NO;
    ((void (*)(id, SEL, id, NSString *))objc_msgSend)(registry, sel, dataSource, name);
    return YES;
}

+ (void)unregisterDataSource:(id)dataSource name:(NSString *)name {
    Class registry = NSClassFromString(@"RangeDataSources");
    SEL lookup = NSSelectorFromString(@"dataSourceNamed:");
    SEL unregister = NSSelectorFromString(@"unregisterName:");
    if (![registry respondsToSelector:lookup] || ![registry respondsToSelector:unregister]) return;
    id current = ((id (*)(id, SEL, NSString *))objc_msgSend)(registry, lookup, name);
    if (current != dataSource) return;
    ((void (*)(id, SEL, NSString *))objc_msgSend)(registry, unregister, name);
}

+ (id)dataInfoWithSize:(int64_t)size etag:(NSString *)etag lastModified:(NSString *)lastModified {
    Class cls = NSClassFromString(@"RangeDataInfo");
    SEL init = NSSelectorFromString(@"initWithSize:etag:lastModified:");
    if (![cls instancesRespondToSelector:init]) return nil;
    return ((id (*)(id, SEL, int64_t, NSString *, NSString *))objc_msgSend)([cls alloc], init, size, etag, lastModified);
}

@end
