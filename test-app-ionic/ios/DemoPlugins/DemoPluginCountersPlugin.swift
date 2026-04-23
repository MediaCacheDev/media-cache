// Capacitor plugin that exposes the demo-plugin and demo-eviction-policy
// counter C APIs (from `tester-plugins/demo_plugins.cpp` and
// `tester-plugins/demo_eviction_policies.cpp`) to the Ionic web layer.
//
// Mirrors DemoPluginCounters on test-app-ios / test-app-android /
// test-app-rn / test-app-flutter so the Maestro flows stay bit-identical
// with the XCTest / Detox / integration_test matrices.

import Foundation
import Capacitor

@_silgen_name("mc_demo_plugins_loaded") private func mc_demo_plugins_loaded() -> Int32
@_silgen_name("mc_demo_get_counter") private func mc_demo_get_counter(_ name: UnsafePointer<CChar>) -> Int32
@_silgen_name("mc_demo_reset_counters") private func mc_demo_reset_counters()

@_silgen_name("mc_demo_policies_loaded") private func mc_demo_policies_loaded() -> Int32
@_silgen_name("mc_demo_policy_created_count") private func mc_demo_policy_created_count(_ name: UnsafePointer<CChar>) -> Int32
@_silgen_name("mc_demo_policy_candidates_count") private func mc_demo_policy_candidates_count(_ name: UnsafePointer<CChar>) -> Int32
@_silgen_name("mc_demo_policy_reset_counters") private func mc_demo_policy_reset_counters()

@objc(DemoPluginCountersPlugin)
public class DemoPluginCountersPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "DemoPluginCountersPlugin"
    public let jsName = "DemoPluginCounters"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "pluginsLoaded", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getCounter", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "reset", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "policiesLoaded", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "policyCreatedCount", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "policyCandidatesCount", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "resetPolicyCounters", returnType: CAPPluginReturnPromise),
    ]

    @objc func pluginsLoaded(_ call: CAPPluginCall) {
        call.resolve(["loaded": mc_demo_plugins_loaded() == 1])
    }

    @objc func getCounter(_ call: CAPPluginCall) {
        guard let hook = call.getString("hook") else {
            call.reject("hook is required")
            return
        }
        let value = hook.withCString { mc_demo_get_counter($0) }
        call.resolve(["value": Int(value)])
    }

    @objc func reset(_ call: CAPPluginCall) {
        mc_demo_reset_counters()
        call.resolve()
    }

    // ─── Eviction-policy counter surface ─────────────────────────────

    @objc func policiesLoaded(_ call: CAPPluginCall) {
        call.resolve(["loaded": mc_demo_policies_loaded() == 1])
    }

    @objc func policyCreatedCount(_ call: CAPPluginCall) {
        guard let type = call.getString("type") else {
            call.reject("type is required")
            return
        }
        let value = type.withCString { mc_demo_policy_created_count($0) }
        call.resolve(["value": Int(value)])
    }

    @objc func policyCandidatesCount(_ call: CAPPluginCall) {
        guard let type = call.getString("type") else {
            call.reject("type is required")
            return
        }
        let value = type.withCString { mc_demo_policy_candidates_count($0) }
        call.resolve(["value": Int(value)])
    }

    @objc func resetPolicyCounters(_ call: CAPPluginCall) {
        mc_demo_policy_reset_counters()
        call.resolve()
    }
}
