package com.mediacache.demo.android

/**
 * Thin Kotlin wrapper around the `mc_demo_*` C API exposed by
 * libtester_plugins.so (symlinked from repo-root `tester-plugins/`).
 *
 * libtester_plugins.so auto-registers four demo `CachePlugin` factories
 * (`xor-encrypt`, `hook-counter`, `key-prefix`, `evict-veto`) via
 * `__attribute__((constructor))` when loaded. These counters let the
 * instrumented test suite assert hook invocation counts without any
 * Kotlin-side bookkeeping.
 */
object DemoPluginCounters {

    init {
        // Force mediacache_jni to load first so the dynamic linker resolves
        // registerCachePluginFactory against it when libtester_plugins.so
        // loads and its static constructors fire.
        com.mediacache.NativeBridge
        System.loadLibrary("tester_plugins")
    }

    fun pluginsLoaded(): Boolean = nativePluginsLoaded()

    fun get(hook: String): Int = nativeGetCounter(hook)

    fun reset() { nativeResetCounters() }

    @JvmStatic private external fun nativePluginsLoaded(): Boolean
    @JvmStatic private external fun nativeGetCounter(hookName: String): Int
    @JvmStatic private external fun nativeResetCounters()
}
