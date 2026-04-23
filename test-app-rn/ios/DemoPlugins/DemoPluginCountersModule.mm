// React Native native module that exposes the `mc_demo_*` C API defined
// in tester-plugins/demo_plugins.h to the JS Detox test runner.
//
// The sibling `demo_plugins.cpp` compiled into the same pod target
// auto-registers four demo `CachePlugin` factories
// (xor-encrypt / hook-counter / key-prefix / evict-veto) via
// `__attribute__((constructor))` when the app binary loads, so the JS
// `MediaCache.create({ plugins: [...] })` call finds them ready to go.

#import <React/RCTBridgeModule.h>

#import "demo_plugins.h"
#import "demo_eviction_policies.h"

@interface DemoPluginCounters : NSObject <RCTBridgeModule>
@end

@implementation DemoPluginCounters

RCT_EXPORT_MODULE();

+ (BOOL)requiresMainQueueSetup { return NO; }

RCT_EXPORT_METHOD(pluginsLoaded:(RCTPromiseResolveBlock)resolve
                         reject:(RCTPromiseRejectBlock)reject)
{
    resolve(@(mc_demo_plugins_loaded() == 1));
}

RCT_EXPORT_METHOD(getCounter:(NSString *)hookName
                     resolve:(RCTPromiseResolveBlock)resolve
                      reject:(RCTPromiseRejectBlock)reject)
{
    resolve(@(mc_demo_get_counter(hookName.UTF8String)));
}

RCT_EXPORT_METHOD(reset:(RCTPromiseResolveBlock)resolve
                 reject:(RCTPromiseRejectBlock)reject)
{
    mc_demo_reset_counters();
    resolve(@(YES));
}

// ─── Eviction-policy counter surface ─────────────────────────────────

RCT_EXPORT_METHOD(policiesLoaded:(RCTPromiseResolveBlock)resolve
                          reject:(RCTPromiseRejectBlock)reject)
{
    resolve(@(mc_demo_policies_loaded() == 1));
}

RCT_EXPORT_METHOD(policyCreatedCount:(NSString *)typeName
                             resolve:(RCTPromiseResolveBlock)resolve
                              reject:(RCTPromiseRejectBlock)reject)
{
    resolve(@(mc_demo_policy_created_count(typeName.UTF8String)));
}

RCT_EXPORT_METHOD(policyCandidatesCount:(NSString *)typeName
                                resolve:(RCTPromiseResolveBlock)resolve
                                 reject:(RCTPromiseRejectBlock)reject)
{
    resolve(@(mc_demo_policy_candidates_count(typeName.UTF8String)));
}

RCT_EXPORT_METHOD(resetPolicyCounters:(RCTPromiseResolveBlock)resolve
                               reject:(RCTPromiseRejectBlock)reject)
{
    mc_demo_policy_reset_counters();
    resolve(@(YES));
}

@end
