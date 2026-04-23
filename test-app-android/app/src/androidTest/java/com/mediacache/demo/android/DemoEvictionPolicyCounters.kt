package com.mediacache.demo.android

/**
 * Thin Kotlin wrapper around the `mc_demo_policy_*` C API exposed by
 * libtester_plugins.so (symlinked from repo-root `tester-plugins/`).
 *
 * Companion to [DemoPluginCounters] — same .so, same library load, just
 * routed through the sibling `demo_eviction_policies.cpp`. Three custom
 * `IEvictionPolicy` factories (`fifo`, `priority-prefix`, `evict-none`)
 * auto-register via `__attribute__((constructor))` when the library
 * loads, so the instrumented test can immediately build a
 * `NativeCustomEvictionPolicy("fifo")` and the factory registry will
 * know how to fulfil it.
 *
 * The counters assert that the factory path was actually traversed —
 * e.g. `createdCount("priority-prefix") >= 1` after the first
 * `MediaCache(config)` call — which complements the behavioral
 * assertions (which entries survived, which didn't).
 */
object DemoEvictionPolicyCounters {

    init {
        // Piggy-back on DemoPluginCounters' System.loadLibrary("tester_plugins")
        // — accessing the object forces its class-init, which in turn loads
        // the .so once for both counter surfaces.
        DemoPluginCounters
    }

    fun policiesLoaded(): Boolean = nativePoliciesLoaded()

    fun createdCount(type: String): Int = nativeCreatedCount(type)

    fun candidatesCount(type: String): Int = nativeCandidatesCount(type)

    fun reset() { nativeResetCounters() }

    @JvmStatic private external fun nativePoliciesLoaded(): Boolean
    @JvmStatic private external fun nativeCreatedCount(typeName: String): Int
    @JvmStatic private external fun nativeCandidatesCount(typeName: String): Int
    @JvmStatic private external fun nativeResetCounters()
}
