package dev.mediacache.demo.android

/**
 * Thin Kotlin wrapper around the `mc_demo_strategy_*` C API exposed by
 * libtester_plugins.so (symlinked from repo-root `tester-plugins/`).
 *
 * Companion to [DemoPluginCounters] - same .so, same library load, routed
 * through the sibling `demo_strategies.cpp`. Its one `ICacheStrategy`
 * factory, `counted-cache-first` (cache-first, option `allowNetwork`,
 * default true), auto-registers via `__attribute__((constructor))`.
 *
 * `createdCount` counts factory calls (a configured instance, or a
 * per-request one built from options); `handledCount` counts requests the
 * strategy resolved, which tells a refusal by the strategy apart from a
 * request that never reached it.
 */
object DemoStrategyCounters {

    init {
        // Accessing DemoPluginCounters forces its class-init, which loads
        // the .so once for every counter surface.
        DemoPluginCounters
    }

    fun strategiesLoaded(): Boolean = nativeStrategiesLoaded()

    fun createdCount(type: String): Int = nativeCreatedCount(type)

    fun handledCount(type: String): Int = nativeHandledCount(type)

    fun reset() { nativeResetCounters() }

    @JvmStatic private external fun nativeStrategiesLoaded(): Boolean
    @JvmStatic private external fun nativeCreatedCount(typeName: String): Int
    @JvmStatic private external fun nativeHandledCount(typeName: String): Int
    @JvmStatic private external fun nativeResetCounters()
}
