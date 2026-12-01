// Flutter MethodChannel bridge for the examples/flutter demo plugin
// counters. A Flutter plugin, so the generated registrant registers it on
// every engine, and Flutter links it through SwiftPM or CocoaPods the same
// way it links media_cache - which keeps one copy of the C++ core in the app.
//
// Symmetric with examples/ios/DemoPluginsE2ETests + examples/rn/Detox +
// examples/android/PluginE2ETest - the three methods (pluginsLoaded,
// getCounter, reset) are the public surface every tester app exposes on
// top of the shared `tester-plugins/demo_plugins.cpp`.

#import "./include/demo_plugins/DemoPluginsPlugin.h"
#import "demo_plugins.h"
#import "demo_eviction_policies.h"
#import "demo_strategies.h"
#import "sqlite_adapters_example.h"
#import "xor_fs_adapter_example.h"

@implementation DemoPluginsPlugin

+ (void)registerWithRegistrar:(NSObject<FlutterPluginRegistrar> *)registrar {
    FlutterMethodChannel *channel = [FlutterMethodChannel
        methodChannelWithName:@"dev.mediacache.demo.flutter/plugin_counters"
              binaryMessenger:[registrar messenger]];
    [channel setMethodCallHandler:^(
        FlutterMethodCall *call, FlutterResult result) {
        if ([@"pluginsLoaded" isEqualToString:call.method]) {
            result(@(mc_demo_plugins_loaded() == 1));
        } else if ([@"getCounter" isEqualToString:call.method]) {
            NSString *hook = call.arguments[@"hook"];
            if (hook == nil) {
                result([FlutterError errorWithCode:@"bad_args"
                                           message:@"hook is required"
                                           details:nil]);
                return;
            }
            result(@(mc_demo_get_counter([hook UTF8String])));
        } else if ([@"reset" isEqualToString:call.method]) {
            mc_demo_reset_counters();
            result(@(YES));
        } else if ([@"policiesLoaded" isEqualToString:call.method]) {
            result(@(mc_demo_policies_loaded() == 1));
        } else if ([@"policyCreatedCount" isEqualToString:call.method]) {
            NSString *type = call.arguments[@"type"];
            if (type == nil) {
                result([FlutterError errorWithCode:@"bad_args"
                                           message:@"type is required"
                                           details:nil]);
                return;
            }
            result(@(mc_demo_policy_created_count([type UTF8String])));
        } else if ([@"policyCandidatesCount" isEqualToString:call.method]) {
            NSString *type = call.arguments[@"type"];
            if (type == nil) {
                result([FlutterError errorWithCode:@"bad_args"
                                           message:@"type is required"
                                           details:nil]);
                return;
            }
            result(@(mc_demo_policy_candidates_count([type UTF8String])));
        } else if ([@"resetPolicyCounters" isEqualToString:call.method]) {
            mc_demo_policy_reset_counters();
            result(@(YES));
        } else if ([@"strategiesLoaded" isEqualToString:call.method]) {
            result(@(mc_demo_strategies_loaded() == 1));
        } else if ([@"strategyCreatedCount" isEqualToString:call.method]) {
            NSString *type = call.arguments[@"type"];
            if (type == nil) {
                result([FlutterError errorWithCode:@"bad_args"
                                           message:@"type is required"
                                           details:nil]);
                return;
            }
            result(@(mc_demo_strategy_created_count([type UTF8String])));
        } else if ([@"strategyHandledCount" isEqualToString:call.method]) {
            NSString *type = call.arguments[@"type"];
            if (type == nil) {
                result([FlutterError errorWithCode:@"bad_args"
                                           message:@"type is required"
                                           details:nil]);
                return;
            }
            result(@(mc_demo_strategy_handled_count([type UTF8String])));
        } else if ([@"resetStrategyCounters" isEqualToString:call.method]) {
            mc_demo_strategy_reset_counters();
            result(@(YES));
        } else if ([@"sqliteLoaded" isEqualToString:call.method]) {
            result(@(mc_sqlite_example_loaded() == 1));
        } else if ([@"sqliteIndexCreatedCount" isEqualToString:call.method]) {
            result(@(mc_sqlite_example_index_created_count()));
        } else if ([@"sqliteStorageCreatedCount" isEqualToString:call.method]) {
            result(@(mc_sqlite_example_storage_created_count()));
        } else if ([@"resetSqliteCounters" isEqualToString:call.method]) {
            mc_sqlite_example_reset_counters();
            result(@(YES));
        } else if ([@"xorFsLoaded" isEqualToString:call.method]) {
            result(@(mc_xor_fs_example_loaded() == 1));
        } else if ([@"xorFsCreatedCount" isEqualToString:call.method]) {
            result(@(mc_xor_fs_example_created_count()));
        } else if ([@"resetXorFsCounters" isEqualToString:call.method]) {
            mc_xor_fs_example_reset_counters();
            result(@(YES));
        } else {
            result(FlutterMethodNotImplemented);
        }
    }];
}

@end
