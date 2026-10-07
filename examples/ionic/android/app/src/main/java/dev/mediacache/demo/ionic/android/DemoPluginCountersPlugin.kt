package dev.mediacache.demo.ionic.android

import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin

/**
 * Capacitor plugin that exposes the C++ demo-plugin counter API from
 * `tester-plugins/demo_plugins.cpp` to the Ionic web layer.
 *
 * Mirrors DemoPluginCounters on test-app-ios / test-app-android /
 * test-app-rn / test-app-flutter so the Maestro flows can stay
 * bit-identical with the XCTest / Detox / integration_test matrices.
 *
 * Usage from JS:
 * ```ts
 * import { registerPlugin } from '@capacitor/core';
 * const DemoPluginCounters = registerPlugin<{
 *   pluginsLoaded(): Promise<{ loaded: boolean }>;
 *   getCounter(opts: { hook: string }): Promise<{ value: number }>;
 *   reset(): Promise<void>;
 * }>('DemoPluginCounters');
 * ```
 */
@CapacitorPlugin(name = "DemoPluginCounters")
class DemoPluginCountersPlugin : Plugin() {

    companion object {
        @Volatile private var loaded = false

        @Synchronized
        internal fun ensureLoaded() {
            if (loaded) return
            // :media-cache-capacitor loads libmediacache_jni.so via its
            // own plugin class - which in turn owns the singleton
            // CachePluginRegistry that our factories register into.
            // Force it up here so libtester_plugins.so's static
            // constructors land in a populated registry.
            try {
                System.loadLibrary("mediacache_jni")
            } catch (_: Throwable) {
                // Already loaded - ignore.
            }
            System.loadLibrary("tester_plugins")
            loaded = true
        }

        @JvmStatic external fun nativePluginsLoaded(): Boolean
        @JvmStatic external fun nativeGetCounter(hook: String): Int
        @JvmStatic external fun nativeResetCounters()

        @JvmStatic external fun nativePoliciesLoaded(): Boolean
        @JvmStatic external fun nativePolicyCreatedCount(type: String): Int
        @JvmStatic external fun nativePolicyCandidatesCount(type: String): Int
        @JvmStatic external fun nativeResetPolicyCounters()

        @JvmStatic external fun nativeStrategiesLoaded(): Boolean
        @JvmStatic external fun nativeStrategyCreatedCount(type: String): Int
        @JvmStatic external fun nativeStrategyHandledCount(type: String): Int
        @JvmStatic external fun nativeResetStrategyCounters()

        @JvmStatic external fun nativeSqliteLoaded(): Boolean
        @JvmStatic external fun nativeSqliteIndexCreatedCount(): Int
        @JvmStatic external fun nativeSqliteStorageCreatedCount(): Int
        @JvmStatic external fun nativeResetSqliteCounters()

        @JvmStatic external fun nativeXorFsLoaded(): Boolean
        @JvmStatic external fun nativeXorFsCreatedCount(): Int
        @JvmStatic external fun nativeResetXorFsCounters()
    }

    override fun load() {
        super.load()
        ensureLoaded()
    }

    @PluginMethod
    fun pluginsLoaded(call: PluginCall) {
        val ret = JSObject()
        ret.put("loaded", nativePluginsLoaded())
        call.resolve(ret)
    }

    @PluginMethod
    fun getCounter(call: PluginCall) {
        val hook = call.getString("hook")
        if (hook == null) {
            call.reject("hook is required")
            return
        }
        val ret = JSObject()
        ret.put("value", nativeGetCounter(hook))
        call.resolve(ret)
    }

    @PluginMethod
    fun reset(call: PluginCall) {
        nativeResetCounters()
        call.resolve()
    }

    // ─── Eviction-policy counter surface ─────────────────────────────

    @PluginMethod
    fun policiesLoaded(call: PluginCall) {
        val ret = JSObject()
        ret.put("loaded", nativePoliciesLoaded())
        call.resolve(ret)
    }

    @PluginMethod
    fun policyCreatedCount(call: PluginCall) {
        val type = call.getString("type")
        if (type == null) {
            call.reject("type is required")
            return
        }
        val ret = JSObject()
        ret.put("value", nativePolicyCreatedCount(type))
        call.resolve(ret)
    }

    @PluginMethod
    fun policyCandidatesCount(call: PluginCall) {
        val type = call.getString("type")
        if (type == null) {
            call.reject("type is required")
            return
        }
        val ret = JSObject()
        ret.put("value", nativePolicyCandidatesCount(type))
        call.resolve(ret)
    }

    @PluginMethod
    fun resetPolicyCounters(call: PluginCall) {
        nativeResetPolicyCounters()
        call.resolve()
    }

    // ─── Cache-strategy counter surface ──────────────────────────────

    @PluginMethod
    fun strategiesLoaded(call: PluginCall) {
        val ret = JSObject()
        ret.put("loaded", nativeStrategiesLoaded())
        call.resolve(ret)
    }

    @PluginMethod
    fun strategyCreatedCount(call: PluginCall) {
        val type = call.getString("type")
        if (type == null) {
            call.reject("type is required")
            return
        }
        val ret = JSObject()
        ret.put("value", nativeStrategyCreatedCount(type))
        call.resolve(ret)
    }

    @PluginMethod
    fun strategyHandledCount(call: PluginCall) {
        val type = call.getString("type")
        if (type == null) {
            call.reject("type is required")
            return
        }
        val ret = JSObject()
        ret.put("value", nativeStrategyHandledCount(type))
        call.resolve(ret)
    }

    @PluginMethod
    fun resetStrategyCounters(call: PluginCall) {
        nativeResetStrategyCounters()
        call.resolve()
    }

    // ─── Example SQLite storage/index backend surface ────────────────
    // The "sqlite" factories come from tester-plugins/sqlite_adapters_example.cpp
    // (compiled into libtester_plugins.so), NOT the cache core.

    @PluginMethod
    fun sqliteLoaded(call: PluginCall) {
        val ret = JSObject()
        ret.put("loaded", nativeSqliteLoaded())
        call.resolve(ret)
    }

    @PluginMethod
    fun sqliteIndexCreatedCount(call: PluginCall) {
        val ret = JSObject()
        ret.put("value", nativeSqliteIndexCreatedCount())
        call.resolve(ret)
    }

    @PluginMethod
    fun sqliteStorageCreatedCount(call: PluginCall) {
        val ret = JSObject()
        ret.put("value", nativeSqliteStorageCreatedCount())
        call.resolve(ret)
    }

    @PluginMethod
    fun resetSqliteCounters(call: PluginCall) {
        nativeResetSqliteCounters()
        call.resolve()
    }

    // ─── Example "xor-fs" encrypting storage surface ─────────────────
    // From tester-plugins/xor_fs_adapter_example.cpp (compiled into libtester_plugins.so).

    @PluginMethod
    fun xorFsLoaded(call: PluginCall) {
        val ret = JSObject()
        ret.put("loaded", nativeXorFsLoaded())
        call.resolve(ret)
    }

    @PluginMethod
    fun xorFsCreatedCount(call: PluginCall) {
        val ret = JSObject()
        ret.put("value", nativeXorFsCreatedCount())
        call.resolve(ret)
    }

    @PluginMethod
    fun resetXorFsCounters(call: PluginCall) {
        nativeResetXorFsCounters()
        call.resolve()
    }
}
