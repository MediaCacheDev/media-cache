import Flutter
import UIKit

// The demo-plugin-counters Obj-C++ bridge lives in the DemoPlugins pod
// and is registered per-engine via a plain C entry point - declared
// here so Swift can reach it without a bridging header entry.
@_silgen_name("DemoPluginCountersChannelRegister")
private func _DemoPluginCountersChannelRegister(_ messenger: NSObject)

@main
@objc class AppDelegate: FlutterAppDelegate, FlutterImplicitEngineDelegate {
  override func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?
  ) -> Bool {
    return super.application(application, didFinishLaunchingWithOptions: launchOptions)
  }

  func didInitializeImplicitFlutterEngine(_ engineBridge: FlutterImplicitEngineBridge) {
    GeneratedPluginRegistrant.register(with: engineBridge.pluginRegistry)

    // Register the tester plugin-counter MethodChannel so integration_test
    // can query and reset the per-hook counters that demo_plugins.cpp
    // maintains. We go via a registrar so we get a binary messenger
    // scoped to this engine.
    if let registrar = engineBridge.pluginRegistry.registrar(
      forPlugin: "DemoPluginCountersChannel"
    ) {
      _DemoPluginCountersChannelRegister(registrar.messenger() as! NSObject)
    }
  }
}
