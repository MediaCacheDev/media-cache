package dev.mediacache.demo.rn.android

import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import dev.mediacache.NativeBridge

/**
 * React Native native module that exposes the `mc_demo_*` C API (from
 * tester-plugins/demo_plugins.h) to the JS Detox test runner.
 *
 * `libtester_plugins.so` is compiled by this app's own CMake build
 * (see app/src/main/cpp/CMakeLists.txt) and links against
 * `libmediacache_jni.so` via prefab so the C++ factory registry is
 * singleton across both .so files.
 */
class DemoPluginCountersModule(reactContext: ReactApplicationContext) :
    ReactContextBaseJavaModule(reactContext) {

    init {
        // Force mediacache_jni to load first so the dynamic linker can
        // resolve registerCachePluginFactory when tester_plugins's static
        // constructors fire.
        NativeBridge
        System.loadLibrary("tester_plugins")
    }

    override fun getName(): String = "DemoPluginCounters"

    @ReactMethod
    fun pluginsLoaded(promise: Promise) {
        promise.resolve(nativePluginsLoaded())
    }

    @ReactMethod
    fun getCounter(hookName: String, promise: Promise) {
        promise.resolve(nativeGetCounter(hookName))
    }

    @ReactMethod
    fun reset(promise: Promise) {
        nativeResetCounters()
        promise.resolve(true)
    }

    // ─── Eviction-policy counter surface (same .so, same module) ───────

    @ReactMethod
    fun policiesLoaded(promise: Promise) {
        promise.resolve(nativePoliciesLoaded())
    }

    @ReactMethod
    fun policyCreatedCount(typeName: String, promise: Promise) {
        promise.resolve(nativePolicyCreatedCount(typeName))
    }

    @ReactMethod
    fun policyCandidatesCount(typeName: String, promise: Promise) {
        promise.resolve(nativePolicyCandidatesCount(typeName))
    }

    @ReactMethod
    fun resetPolicyCounters(promise: Promise) {
        nativeResetPolicyCounters()
        promise.resolve(true)
    }

    // ─── Cache-strategy counter surface (same .so, same module) ────────

    @ReactMethod
    fun strategiesLoaded(promise: Promise) {
        promise.resolve(nativeStrategiesLoaded())
    }

    @ReactMethod
    fun strategyCreatedCount(typeName: String, promise: Promise) {
        promise.resolve(nativeStrategyCreatedCount(typeName))
    }

    @ReactMethod
    fun strategyHandledCount(typeName: String, promise: Promise) {
        promise.resolve(nativeStrategyHandledCount(typeName))
    }

    @ReactMethod
    fun resetStrategyCounters(promise: Promise) {
        nativeResetStrategyCounters()
        promise.resolve(true)
    }

    // ─── Example SQLite-adapter counter surface (same .so, same module) ───
    // Proves the RN app can drive a custom C++ storage/index backend from
    // tester-plugins/sqlite_adapters_example.cpp (not the cache core).

    @ReactMethod
    fun sqliteLoaded(promise: Promise) {
        promise.resolve(nativeSqliteLoaded())
    }

    @ReactMethod
    fun sqliteIndexCreatedCount(promise: Promise) {
        promise.resolve(nativeSqliteIndexCreatedCount())
    }

    @ReactMethod
    fun sqliteStorageCreatedCount(promise: Promise) {
        promise.resolve(nativeSqliteStorageCreatedCount())
    }

    @ReactMethod
    fun resetSqliteCounters(promise: Promise) {
        nativeResetSqliteCounters()
        promise.resolve(true)
    }

    // ─── Example "xor-fs" encrypting storage counter surface ───
    // From tester-plugins/xor_fs_adapter_example.cpp.

    @ReactMethod
    fun xorFsLoaded(promise: Promise) {
        promise.resolve(nativeXorFsLoaded())
    }

    @ReactMethod
    fun xorFsCreatedCount(promise: Promise) {
        promise.resolve(nativeXorFsCreatedCount())
    }

    @ReactMethod
    fun resetXorFsCounters(promise: Promise) {
        nativeResetXorFsCounters()
        promise.resolve(true)
    }

    companion object {
        @JvmStatic external fun nativePluginsLoaded(): Boolean
        @JvmStatic external fun nativeGetCounter(hookName: String): Int
        @JvmStatic external fun nativeResetCounters()

        @JvmStatic external fun nativePoliciesLoaded(): Boolean
        @JvmStatic external fun nativePolicyCreatedCount(typeName: String): Int
        @JvmStatic external fun nativePolicyCandidatesCount(typeName: String): Int
        @JvmStatic external fun nativeResetPolicyCounters()

        @JvmStatic external fun nativeStrategiesLoaded(): Boolean
        @JvmStatic external fun nativeStrategyCreatedCount(typeName: String): Int
        @JvmStatic external fun nativeStrategyHandledCount(typeName: String): Int
        @JvmStatic external fun nativeResetStrategyCounters()

        @JvmStatic external fun nativeSqliteLoaded(): Boolean
        @JvmStatic external fun nativeSqliteIndexCreatedCount(): Int
        @JvmStatic external fun nativeSqliteStorageCreatedCount(): Int
        @JvmStatic external fun nativeResetSqliteCounters()

        @JvmStatic external fun nativeXorFsLoaded(): Boolean
        @JvmStatic external fun nativeXorFsCreatedCount(): Int
        @JvmStatic external fun nativeResetXorFsCounters()
    }
}
