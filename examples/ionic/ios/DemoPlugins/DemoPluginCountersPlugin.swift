// Capacitor plugin that exposes the demo-plugin, demo-eviction-policy and
// demo-strategy counter C APIs (from `tester-plugins/demo_plugins.cpp`,
// `tester-plugins/demo_eviction_policies.cpp` and
// `tester-plugins/demo_strategies.cpp`) to the Ionic web layer.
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

@_silgen_name("mc_demo_strategies_loaded") private func mc_demo_strategies_loaded() -> Int32
@_silgen_name("mc_demo_strategy_created_count") private func mc_demo_strategy_created_count(_ name: UnsafePointer<CChar>) -> Int32
@_silgen_name("mc_demo_strategy_handled_count") private func mc_demo_strategy_handled_count(_ name: UnsafePointer<CChar>) -> Int32
@_silgen_name("mc_demo_strategy_reset_counters") private func mc_demo_strategy_reset_counters()

@_silgen_name("mc_sqlite_example_loaded") private func mc_sqlite_example_loaded() -> Int32
@_silgen_name("mc_sqlite_example_index_created_count") private func mc_sqlite_example_index_created_count() -> Int32
@_silgen_name("mc_sqlite_example_storage_created_count") private func mc_sqlite_example_storage_created_count() -> Int32
@_silgen_name("mc_sqlite_example_reset_counters") private func mc_sqlite_example_reset_counters()

@_silgen_name("mc_xor_fs_example_loaded") private func mc_xor_fs_example_loaded() -> Int32
@_silgen_name("mc_xor_fs_example_created_count") private func mc_xor_fs_example_created_count() -> Int32
@_silgen_name("mc_xor_fs_example_reset_counters") private func mc_xor_fs_example_reset_counters()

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
        CAPPluginMethod(name: "strategiesLoaded", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "strategyCreatedCount", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "strategyHandledCount", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "resetStrategyCounters", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "sqliteLoaded", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "sqliteIndexCreatedCount", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "sqliteStorageCreatedCount", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "resetSqliteCounters", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "xorFsLoaded", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "xorFsCreatedCount", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "resetXorFsCounters", returnType: CAPPluginReturnPromise),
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

    // ─── Cache-strategy counter surface ──────────────────────────────

    @objc func strategiesLoaded(_ call: CAPPluginCall) {
        call.resolve(["loaded": mc_demo_strategies_loaded() == 1])
    }

    @objc func strategyCreatedCount(_ call: CAPPluginCall) {
        guard let type = call.getString("type") else {
            call.reject("type is required")
            return
        }
        let value = type.withCString { mc_demo_strategy_created_count($0) }
        call.resolve(["value": Int(value)])
    }

    @objc func strategyHandledCount(_ call: CAPPluginCall) {
        guard let type = call.getString("type") else {
            call.reject("type is required")
            return
        }
        let value = type.withCString { mc_demo_strategy_handled_count($0) }
        call.resolve(["value": Int(value)])
    }

    @objc func resetStrategyCounters(_ call: CAPPluginCall) {
        mc_demo_strategy_reset_counters()
        call.resolve()
    }

    // ─── Example SQLite storage/index backend surface ────────────────
    // The "sqlite" factories come from tester-plugins/sqlite_adapters_example.cpp
    // (compiled into the DemoPlugins pod), NOT the cache core.

    @objc func sqliteLoaded(_ call: CAPPluginCall) {
        call.resolve(["loaded": mc_sqlite_example_loaded() == 1])
    }

    @objc func sqliteIndexCreatedCount(_ call: CAPPluginCall) {
        call.resolve(["value": Int(mc_sqlite_example_index_created_count())])
    }

    @objc func sqliteStorageCreatedCount(_ call: CAPPluginCall) {
        call.resolve(["value": Int(mc_sqlite_example_storage_created_count())])
    }

    @objc func resetSqliteCounters(_ call: CAPPluginCall) {
        mc_sqlite_example_reset_counters()
        call.resolve()
    }

    // ─── Example "xor-fs" encrypting storage surface ─────────────────
    // From tester-plugins/xor_fs_adapter_example.cpp (compiled into the DemoPlugins pod).

    @objc func xorFsLoaded(_ call: CAPPluginCall) {
        call.resolve(["loaded": mc_xor_fs_example_loaded() == 1])
    }

    @objc func xorFsCreatedCount(_ call: CAPPluginCall) {
        call.resolve(["value": Int(mc_xor_fs_example_created_count())])
    }

    @objc func resetXorFsCounters(_ call: CAPPluginCall) {
        mc_xor_fs_example_reset_counters()
        call.resolve()
    }
}
