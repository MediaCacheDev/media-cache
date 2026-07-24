package dev.mediacache.demo.android

/**
 * Thin Kotlin wrapper around the `mc_sqlite_example_*` C API exposed by
 * libtester_plugins.so (symlinked from repo-root `tester-plugins/`).
 *
 * Companion to [DemoPluginCounters] / [DemoEvictionPolicyCounters] — same .so,
 * same library load, routed through `tester-plugins/sqlite_adapters_example.cpp`.
 * That example implements `IStorageAdapter` + `IIndexAdapter` over a fetched
 * SQLite amalgamation and self-registers both factories under the type name
 * `"sqlite"` via `__attribute__((constructor))` when the library loads — so the
 * instrumented test can build a cache with `indexAdapterType = "sqlite"` /
 * `storageAdapterType = "sqlite"` and the factory registry fulfils it.
 *
 * The counters assert the factory path was actually traversed (e.g.
 * `indexCreatedCount() >= 1` after the first `MediaCache(config)` that selects
 * the SQLite index) — proving persistence routed through THIS example and not
 * the filesystem default.
 *
 * NOTE: counters are test-only instrumentation living in the example .cpp; a
 * real app copying the adapters drops them entirely (see the file's header).
 */
object DemoSqliteAdapterCounters {

    init {
        // Piggy-back on DemoPluginCounters' System.loadLibrary("tester_plugins").
        DemoPluginCounters
    }

    fun loaded(): Boolean = nativeLoaded()

    fun indexCreatedCount(): Int = nativeIndexCreatedCount()

    fun storageCreatedCount(): Int = nativeStorageCreatedCount()

    fun reset() { nativeResetCounters() }

    @JvmStatic private external fun nativeLoaded(): Boolean
    @JvmStatic private external fun nativeIndexCreatedCount(): Int
    @JvmStatic private external fun nativeStorageCreatedCount(): Int
    @JvmStatic private external fun nativeResetCounters()
}
