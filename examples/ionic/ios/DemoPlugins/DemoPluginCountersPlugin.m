// Obj-C registration shim required by Capacitor's plugin discovery.
// Without CAP_PLUGIN, the Capacitor bridge cannot find
// `DemoPluginCountersPlugin` at runtime even though it's an @objc class.
//
// Every method callable from JS must be listed here with
// CAP_PLUGIN_METHOD - the Swift `pluginMethods` array on
// `CAPBridgedPlugin` only advertises the methods, it does not register
// them with the Obj-C method table the bridge actually dispatches
// against. Forgetting to list a method here fails silently at runtime
// (the JS call resolves as a no-op / times out) instead of producing a
// clean "plugin is not implemented" error.

#import <Foundation/Foundation.h>
#import <Capacitor/Capacitor.h>

CAP_PLUGIN(DemoPluginCountersPlugin, "DemoPluginCounters",
    CAP_PLUGIN_METHOD(pluginsLoaded,         CAPPluginReturnPromise);
    CAP_PLUGIN_METHOD(getCounter,            CAPPluginReturnPromise);
    CAP_PLUGIN_METHOD(reset,                 CAPPluginReturnPromise);
    CAP_PLUGIN_METHOD(policiesLoaded,        CAPPluginReturnPromise);
    CAP_PLUGIN_METHOD(policyCreatedCount,    CAPPluginReturnPromise);
    CAP_PLUGIN_METHOD(policyCandidatesCount, CAPPluginReturnPromise);
    CAP_PLUGIN_METHOD(resetPolicyCounters,   CAPPluginReturnPromise);
    CAP_PLUGIN_METHOD(strategiesLoaded,      CAPPluginReturnPromise);
    CAP_PLUGIN_METHOD(strategyCreatedCount,  CAPPluginReturnPromise);
    CAP_PLUGIN_METHOD(strategyHandledCount,  CAPPluginReturnPromise);
    CAP_PLUGIN_METHOD(resetStrategyCounters, CAPPluginReturnPromise);
    CAP_PLUGIN_METHOD(sqliteLoaded,             CAPPluginReturnPromise);
    CAP_PLUGIN_METHOD(sqliteIndexCreatedCount,  CAPPluginReturnPromise);
    CAP_PLUGIN_METHOD(sqliteStorageCreatedCount, CAPPluginReturnPromise);
    CAP_PLUGIN_METHOD(xorFsLoaded,              CAPPluginReturnPromise);
    CAP_PLUGIN_METHOD(xorFsCreatedCount,        CAPPluginReturnPromise);
    CAP_PLUGIN_METHOD(resetXorFsCounters,       CAPPluginReturnPromise);
    CAP_PLUGIN_METHOD(resetSqliteCounters,      CAPPluginReturnPromise);
)
