package dev.mediacache.demo.flutter.android

import io.flutter.embedding.engine.FlutterEngine
import io.flutter.plugin.common.MethodChannel

/**
 * Flutter MethodChannel wrapper around the C API exposed by the tester
 * plugin library (libtester_plugins.so).
 *
 * Registered from [MainActivity.configureFlutterEngine]. Mirrors
 * DemoPluginCounters on examples/ios / examples/android / examples/rn so
 * the e2e tests can query + reset the per-hook counters that the shared
 * `tester-plugins/demo_plugins.cpp` maintains.
 */
object DemoPluginCountersPlugin {
    private const val CHANNEL = "dev.mediacache.demo.flutter/plugin_counters"

    private var loaded = false

    private fun ensureNativeLoaded() {
        if (loaded) return
        // Force the MediaCache JNI library to load FIRST so its singleton
        // CachePluginRegistry exists before libtester_plugins.so's static
        // constructors run and try to register factories into it.
        try {
            System.loadLibrary("mediacache_jni")
        } catch (_: Throwable) {
            // Already loaded by media_cache - ignore.
        }
        System.loadLibrary("tester_plugins")
        loaded = true
    }

    fun register(engine: FlutterEngine) {
        ensureNativeLoaded()
        MethodChannel(engine.dartExecutor.binaryMessenger, CHANNEL)
            .setMethodCallHandler { call, result ->
                when (call.method) {
                    "pluginsLoaded" -> result.success(nativePluginsLoaded())
                    "getCounter" -> {
                        val hook = call.argument<String>("hook")
                        if (hook == null) {
                            result.error("bad_args", "hook is required", null)
                        } else {
                            result.success(nativeGetCounter(hook))
                        }
                    }
                    "reset" -> {
                        nativeResetCounters()
                        result.success(true)
                    }
                    "policiesLoaded" -> result.success(nativePoliciesLoaded())
                    "policyCreatedCount" -> {
                        val type = call.argument<String>("type")
                        if (type == null) {
                            result.error("bad_args", "type is required", null)
                        } else {
                            result.success(nativePolicyCreatedCount(type))
                        }
                    }
                    "policyCandidatesCount" -> {
                        val type = call.argument<String>("type")
                        if (type == null) {
                            result.error("bad_args", "type is required", null)
                        } else {
                            result.success(nativePolicyCandidatesCount(type))
                        }
                    }
                    "resetPolicyCounters" -> {
                        nativeResetPolicyCounters()
                        result.success(true)
                    }
                    "strategiesLoaded" -> result.success(nativeStrategiesLoaded())
                    "strategyCreatedCount" -> {
                        val type = call.argument<String>("type")
                        if (type == null) {
                            result.error("bad_args", "type is required", null)
                        } else {
                            result.success(nativeStrategyCreatedCount(type))
                        }
                    }
                    "strategyHandledCount" -> {
                        val type = call.argument<String>("type")
                        if (type == null) {
                            result.error("bad_args", "type is required", null)
                        } else {
                            result.success(nativeStrategyHandledCount(type))
                        }
                    }
                    "resetStrategyCounters" -> {
                        nativeResetStrategyCounters()
                        result.success(true)
                    }
                    "sqliteLoaded" -> result.success(nativeSqliteLoaded())
                    "sqliteIndexCreatedCount" ->
                        result.success(nativeSqliteIndexCreatedCount())
                    "sqliteStorageCreatedCount" ->
                        result.success(nativeSqliteStorageCreatedCount())
                    "resetSqliteCounters" -> {
                        nativeResetSqliteCounters()
                        result.success(true)
                    }
                    "xorFsLoaded" -> result.success(nativeXorFsLoaded())
                    "xorFsCreatedCount" -> result.success(nativeXorFsCreatedCount())
                    "resetXorFsCounters" -> {
                        nativeResetXorFsCounters()
                        result.success(true)
                    }
                    else -> result.notImplemented()
                }
            }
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
