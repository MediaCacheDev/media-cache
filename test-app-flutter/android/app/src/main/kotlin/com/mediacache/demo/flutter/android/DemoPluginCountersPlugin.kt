package com.mediacache.demo.flutter.android

import io.flutter.embedding.engine.FlutterEngine
import io.flutter.plugin.common.MethodChannel

/**
 * Flutter MethodChannel wrapper around the C API exposed by the tester
 * plugin library (libtester_plugins.so).
 *
 * Registered from [MainActivity.configureFlutterEngine]. Mirrors
 * DemoPluginCounters on test-app-ios / test-app-android / test-app-rn so
 * the e2e tests can query + reset the per-hook counters that the shared
 * `tester-plugins/demo_plugins.cpp` maintains.
 */
object DemoPluginCountersPlugin {
    private const val CHANNEL = "com.mediacache.demo.flutter/plugin_counters"

    private var loaded = false

    private fun ensureNativeLoaded() {
        if (loaded) return
        // Force the MediaCache JNI library to load FIRST so its singleton
        // CachePluginRegistry exists before libtester_plugins.so's static
        // constructors run and try to register factories into it.
        try {
            System.loadLibrary("mediacache_jni")
        } catch (_: Throwable) {
            // Already loaded by flutter_media_cache — ignore.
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
                    else -> result.notImplemented()
                }
            }
    }

    @JvmStatic external fun nativePluginsLoaded(): Boolean
    @JvmStatic external fun nativeGetCounter(hook: String): Int
    @JvmStatic external fun nativeResetCounters()
}
