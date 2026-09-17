import Foundation
import Capacitor
import DemoPlugins

// Custom CAPBridgeViewController that registers tester-only plugins the
// Capacitor CLI can't auto-discover via `npx cap sync`.
//
// Why this file exists
// --------------------
// `cap sync ios` auto-generates `capacitor.config.json` → `packageClassList`
// from the `@capacitor/*` entries in `package.json`, and CapacitorBridge only
// instantiates plugins whose class name appears in that list. `DemoPlugins`
// is a *local* Podfile pod (see `test-app-ionic/DemoPlugins.podspec`) and
// never makes it into `node_modules`, so its `DemoPluginCountersPlugin`
// class is linked into the app binary but never registered with the bridge -
// JS calls land in `CapacitorException: "DemoPluginCounters" plugin is not
// implemented on ios`.
//
// Mirrors the Android fix in `MainActivity.kt`:
//
//     override fun onCreate(savedInstanceState: Bundle?) {
//         registerPlugin(DemoPluginCountersPlugin::class.java)
//         super.onCreate(savedInstanceState)
//     }
//
// On iOS the equivalent hook is `capacitorDidLoad()`, called once the
// bridge exists but before the web view starts loading - the right moment
// to splice in plugins that aren't autolinked.
class MainViewController: CAPBridgeViewController {
    override open func capacitorDidLoad() {
        bridge?.registerPluginInstance(DemoPluginCountersPlugin())
    }
}
