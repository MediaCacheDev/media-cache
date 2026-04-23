// Obj-C registration shim required by Capacitor's plugin discovery.
// Without CAP_PLUGIN, the Capacitor bridge cannot find
// `DemoPluginCountersPlugin` at runtime even though it's an @objc class.

#import <Foundation/Foundation.h>
#import <Capacitor/Capacitor.h>

CAP_PLUGIN(DemoPluginCountersPlugin, "DemoPluginCounters",
    CAP_PLUGIN_METHOD(pluginsLoaded, CAPPluginReturnPromise);
    CAP_PLUGIN_METHOD(getCounter,    CAPPluginReturnPromise);
    CAP_PLUGIN_METHOD(reset,         CAPPluginReturnPromise);
)
