// React Native native module that exposes the `mc_demo_*` C API defined
// in tester-plugins/demo_plugins.h to the JS Detox test runner.
//
// The sibling `demo_plugins.cpp` compiled into the same pod target
// auto-registers four demo `CachePlugin` factories
// (size-guard / hook-counter / key-prefix / evict-veto) via
// `__attribute__((constructor))` when the app binary loads, so the JS
// `MediaCache.create({ plugins: [...] })` call finds them ready to go.

#import <React/RCTBridgeModule.h>

#import "demo_plugins.h"
#import "demo_eviction_policies.h"
#import "demo_strategies.h"
#import "sqlite_adapters_example.h"
#import "xor_fs_adapter_example.h"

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

// ─── Cache-strategy counter surface ──────────────────────────────────

RCT_EXPORT_METHOD(strategiesLoaded:(RCTPromiseResolveBlock)resolve
                            reject:(RCTPromiseRejectBlock)reject)
{
    resolve(@(mc_demo_strategies_loaded() == 1));
}

RCT_EXPORT_METHOD(strategyCreatedCount:(NSString *)typeName
                               resolve:(RCTPromiseResolveBlock)resolve
                                reject:(RCTPromiseRejectBlock)reject)
{
    resolve(@(mc_demo_strategy_created_count(typeName.UTF8String)));
}

RCT_EXPORT_METHOD(strategyHandledCount:(NSString *)typeName
                               resolve:(RCTPromiseResolveBlock)resolve
                                reject:(RCTPromiseRejectBlock)reject)
{
    resolve(@(mc_demo_strategy_handled_count(typeName.UTF8String)));
}

RCT_EXPORT_METHOD(resetStrategyCounters:(RCTPromiseResolveBlock)resolve
                                 reject:(RCTPromiseRejectBlock)reject)
{
    mc_demo_strategy_reset_counters();
    resolve(@(YES));
}

// ─── Example SQLite-adapter counter surface ──────────────────────────
//
// Proves the RN app can drive a CUSTOM C++ storage/index backend: the
// "sqlite" factories come from tester-plugins/sqlite_adapters_example.cpp
// (compiled into this pod), NOT from the cache core.

RCT_EXPORT_METHOD(sqliteLoaded:(RCTPromiseResolveBlock)resolve
                        reject:(RCTPromiseRejectBlock)reject)
{
    resolve(@(mc_sqlite_example_loaded() == 1));
}

RCT_EXPORT_METHOD(sqliteIndexCreatedCount:(RCTPromiseResolveBlock)resolve
                                   reject:(RCTPromiseRejectBlock)reject)
{
    resolve(@(mc_sqlite_example_index_created_count()));
}

RCT_EXPORT_METHOD(sqliteStorageCreatedCount:(RCTPromiseResolveBlock)resolve
                                     reject:(RCTPromiseRejectBlock)reject)
{
    resolve(@(mc_sqlite_example_storage_created_count()));
}

RCT_EXPORT_METHOD(resetSqliteCounters:(RCTPromiseResolveBlock)resolve
                               reject:(RCTPromiseRejectBlock)reject)
{
    mc_sqlite_example_reset_counters();
    resolve(@(YES));
}

// ─── Example "xor-fs" encrypting storage counter surface ─────────────
// From tester-plugins/xor_fs_adapter_example.cpp (compiled into this pod).

RCT_EXPORT_METHOD(xorFsLoaded:(RCTPromiseResolveBlock)resolve
                       reject:(RCTPromiseRejectBlock)reject)
{
    resolve(@(mc_xor_fs_example_loaded() == 1));
}

RCT_EXPORT_METHOD(xorFsCreatedCount:(RCTPromiseResolveBlock)resolve
                             reject:(RCTPromiseRejectBlock)reject)
{
    resolve(@(mc_xor_fs_example_created_count()));
}

RCT_EXPORT_METHOD(resetXorFsCounters:(RCTPromiseResolveBlock)resolve
                              reject:(RCTPromiseRejectBlock)reject)
{
    mc_xor_fs_example_reset_counters();
    resolve(@(YES));
}

@end
