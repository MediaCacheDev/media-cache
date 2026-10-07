package dev.mediacache.demo.android

/**
 * Thin Kotlin wrapper around the `mc_xor_fs_example_*` C API exposed by
 * libtester_plugins.so, routed through `tester-plugins/xor_fs_adapter_example.cpp`.
 * That example self-registers the `"xor-fs"` encrypting storage factory when the
 * library loads; the counters prove `storageAdapterType = "xor-fs"` reached it.
 */
object DemoXorFsAdapterCounters {

    init {
        // Piggy-back on DemoPluginCounters' System.loadLibrary("tester_plugins").
        DemoPluginCounters
    }

    fun loaded(): Boolean = nativeLoaded()

    fun createdCount(): Int = nativeCreatedCount()

    fun reset() { nativeResetCounters() }

    @JvmStatic private external fun nativeLoaded(): Boolean
    @JvmStatic private external fun nativeCreatedCount(): Int
    @JvmStatic private external fun nativeResetCounters()
}
