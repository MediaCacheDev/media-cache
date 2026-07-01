package com.mediacache

import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.After
import org.junit.Assert.*
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File

/**
 * Instrumented tests for the JNI bridge. Verifies that the native library
 * loads and that basic NativeBridge calls round-trip through C++ correctly.
 */
@RunWith(AndroidJUnit4::class)
class NativeBridgeInstrumentedTest {

    private lateinit var basePath: String
    private var cachePtr: Long = 0L

    @Before
    fun setUp() {
        val ctx = InstrumentationRegistry.getInstrumentation().targetContext
        basePath = File(ctx.cacheDir, "test_native_bridge_${System.nanoTime()}").absolutePath
        File(basePath).mkdirs()

        cachePtr = NativeBridge.createCacheWithHttp(
            basePath, 10L * 1024 * 1024,
            0, -1,
            4, 3_600_000,
            0, 0,
            OkHttpExecutor(),
            null, 0L, // retryConfigJson + connectivityPtr (was 6 scalar retry args before JSON refactor)
            2, 604_800_000, 0.0, 0.0, 0L,
            0, 50.0, 24.0,
            0, 7.0, 0L, 12.0,
            0, 2L * 1024 * 1024, "video", // videoChunkingEnabled, chunkSizeBytes, defaultEvictionGranularity
            "sparse", 0L, // videoDefaultStorageMode, videoSegmentSizeBytes
            0L, 0L, 0L, // videoPrefetchBytes, videoPrefetchSeconds, videoFetchAheadSeconds
            0, // videoDefaultDownloadMode (Progressive)
            true, // includeQueryString
            0, "original", // layout=Mirror, defaultNaming=original (cross-platform defaults)
            null,
            LongArray(0),  // no cache plugins
            null, null, null, null  // storage/index adapter type + configJson (FS defaults)
        )
        assertTrue("createCacheWithHttp should return non-zero ptr", cachePtr != 0L)
    }

    @After
    fun tearDown() {
        if (cachePtr != 0L) {
            NativeBridge.destroyCache(cachePtr)
            cachePtr = 0L
        }
        File(basePath).deleteRecursively()
    }

    // ─── Library loading ────────────────────────────────────────

    @Test
    fun nativeLibraryLoads() {
        // If we get here, System.loadLibrary("mediacache_jni") succeeded in NativeBridge init
        assertTrue(true)
    }

    // ─── has / get on empty cache ───────────────────────────────

    @Test
    fun hasReturnsFalseForMissingKey() {
        assertFalse(NativeBridge.has(cachePtr, "https://example.com/nonexistent"))
    }

    @Test
    fun getEntryJSONReturnsNullForMissingKey() {
        val result = NativeBridge.getEntryJSON(cachePtr, "https://example.com/nonexistent")
        assertNull(result)
    }

    @Test
    fun getIndexJSONReturnsEmptyArray() {
        val json = NativeBridge.getIndexJSON(cachePtr)
        assertEquals("[]", json)
    }

    // ─── Stats / Metrics ────────────────────────────────────────

    @Test
    fun statsJSONReturnsValidJSON() {
        val json = NativeBridge.getStatsJSON(cachePtr)
        val obj = org.json.JSONObject(json)
        assertEquals(0L, obj.getLong("totalSize"))
        assertEquals(10L * 1024 * 1024, obj.getLong("maxSize"))
        assertEquals(0, obj.getInt("entryCount"))
    }

    @Test
    fun metricsJSONReturnsValidJSON() {
        val json = NativeBridge.getMetricsJSON(cachePtr)
        val obj = org.json.JSONObject(json)
        assertEquals(0L, obj.getLong("totalRequests"))
        assertEquals(0L, obj.getLong("cacheHits"))
    }

    @Test
    fun resetMetricsDoesNotCrash() {
        NativeBridge.resetMetrics(cachePtr)
    }

    // ─── invalidate / clear on empty cache ──────────────────────

    @Test
    fun invalidateOnMissingKeyDoesNotCrash() {
        NativeBridge.invalidate(cachePtr, "nonexistent")
    }

    @Test
    fun invalidateByTagOnEmptyReturnsZero() {
        val count = NativeBridge.invalidateByTag(cachePtr, "tagX")
        assertEquals(0, count)
    }

    @Test
    fun deleteAllOnEmptyDoesNotCrash() {
        NativeBridge.deleteAll(cachePtr)
    }

    // ─── Sync ───────────────────────────────────────────────────

    @Test
    fun syncCacheOnEmptyReturnsClean() {
        val json = NativeBridge.syncCache(cachePtr, true)
        val obj = org.json.JSONObject(json)
        assertEquals(0, obj.getInt("orphanedEntries"))
        assertEquals(0, obj.getInt("orphanedFiles"))
    }

    // ─── Pin / Unpin on missing key ─────────────────────────────

    @Test
    fun pinOnMissingKeyDoesNotCrash() {
        NativeBridge.pin(cachePtr, "nonexistent")
    }

    @Test
    fun unpinOnMissingKeyDoesNotCrash() {
        NativeBridge.unpin(cachePtr, "nonexistent")
    }

    // ─── markActive ─────────────────────────────────────────────

    @Test
    fun markActiveDoesNotCrash() {
        NativeBridge.markActive(cachePtr)
    }

    // ─── Sweep on empty cache ───────────────────────────────────

    @Test
    fun runProactiveSweepReturnsZero() {
        assertEquals(0, NativeBridge.runProactiveSweep(cachePtr))
    }

    @Test
    fun runIdleSweepReturnsZero() {
        assertEquals(0, NativeBridge.runIdleSweep(cachePtr))
    }

    @Test
    fun runBackgroundSweepReturnsZero() {
        assertEquals(0, NativeBridge.runBackgroundSweep(cachePtr))
    }

    // ─── Range queries on missing key ───────────────────────────

    @Test
    fun getBufferedRangesReturnsEmptyForMissingKey() {
        val ranges = NativeBridge.getBufferedRanges(cachePtr, "nonexistent")
        assertEquals(0, ranges.size)
    }

    @Test
    fun getCachedBytesReturnsZeroForMissingKey() {
        assertEquals(0L, NativeBridge.getCachedBytes(cachePtr, "nonexistent"))
    }

    @Test
    fun isCompleteReturnsFalseForMissingKey() {
        assertFalse(NativeBridge.isComplete(cachePtr, "nonexistent", 1000L))
    }

    // ─── Connectivity observer ──────────────────────────────────

    @Test
    fun connectivityObserverRoundTrip() {
        val ptr = NativeBridge.createConnectivityObserver()
        assertTrue(ptr != 0L)
        NativeBridge.setOnline(ptr, true)
        NativeBridge.setOnline(ptr, false)
        NativeBridge.destroyConnectivityObserver(ptr)
    }

    // ─── Tee buffer ─────────────────────────────────────────────

    @Test
    fun computeTeeCapacityReturnsPositive() {
        val capacity = NativeBridge.computeTeeCapacity(10_000_000L, 60_000.0)
        assertTrue("tee capacity should be positive", capacity > 0)
    }

    // ─── Eviction policy factory ────────────────────────────────

    @Test
    fun hasEvictionPolicyFactoryReturnsFalseForUnknown() {
        assertFalse(NativeBridge.hasEvictionPolicyFactory("unknown_policy_xyz"))
    }

    // ─── Download cancel on empty ───────────────────────────────

    @Test
    fun cancelDownloadOnMissingKeyDoesNotCrash() {
        NativeBridge.cancelDownload(cachePtr, "nonexistent")
    }

    @Test
    fun cancelAllDownloadsOnEmptyCacheDoesNotCrash() {
        NativeBridge.cancelAllDownloads(cachePtr)
    }

    // ─── listChunksJSON on missing key ──────────────────────────

    @Test
    fun listChunksJSONReturnsEmptyArray() {
        val json = NativeBridge.listChunksJSON(cachePtr, "nonexistent")
        assertEquals("[]", json)
    }

    // ─── Multiple create/destroy cycles ─────────────────────────

    @Test
    fun multipleCreateDestroyCycles() {
        repeat(3) {
            val ptr = NativeBridge.createCacheWithHttp(
                File(basePath, "cycle_$it").absolutePath,
                5L * 1024 * 1024,
                0, -1,
                2, 3_600_000,
                0, 0,
                OkHttpExecutor(),
                null, 0L, // retryConfigJson + connectivityPtr (was 6 scalar retry args before JSON refactor)
                2, 604_800_000, 0.0, 0.0, 0L,
                0, 50.0, 24.0,
                0, 7.0, 0L, 12.0,
                0, 2L * 1024 * 1024, "video", // videoChunkingEnabled, chunkSizeBytes, defaultEvictionGranularity
                "sparse", 0L, // videoDefaultStorageMode, videoSegmentSizeBytes
                0L, 0L, 0L, // videoPrefetchBytes, videoPrefetchSeconds, videoFetchAheadSeconds
                0, // videoDefaultDownloadMode (Progressive)
                true, // includeQueryString
                0, "original", // layout=Mirror, defaultNaming=original
                null,
                LongArray(0),
                null, null, null, null  // storage/index adapter type + configJson (FS defaults)
            )
            assertTrue(ptr != 0L)
            NativeBridge.destroyCache(ptr)
        }
    }

    // ─── Cache plugin factory ───────────────────────────────────

    @Test
    fun hasCachePluginFactoryReturnsFalseForUnknown() {
        assertFalse(NativeBridge.hasCachePluginFactory("no_such_cache_plugin"))
    }

    @Test
    fun createCachePluginFromFactoryUnknownReturnsZero() {
        val handle = NativeBridge.createCachePluginFromFactory("no_such_cache_plugin")
        assertEquals(0L, handle)
    }

    @Test
    fun createCachePluginFromFactoryUnknownWithConfigReturnsZero() {
        val handle = NativeBridge.createCachePluginFromFactory(
            "no_such_cache_plugin", "{\"key\":42}"
        )
        assertEquals(0L, handle)
    }

    @Test
    fun destroyCachePluginHandleOnZeroIsNoOp() {
        NativeBridge.destroyCachePluginHandle(0L)
    }

    @Test
    fun createCacheWithUnknownPluginHandlesIsTolerant() {
        // Passing a LongArray whose entries are all zero (unregistered factories)
        // must not crash — the JNI layer should skip zero entries.
        val ptr = NativeBridge.createCacheWithHttp(
            File(basePath, "with_zero_plugins").absolutePath,
            5L * 1024 * 1024,
            0, -1,
            2, 3_600_000,
            0, 0,
            OkHttpExecutor(),
            null, 0L, // retryConfigJson + connectivityPtr (was 6 scalar retry args before JSON refactor)
            2, 604_800_000, 0.0, 0.0, 0L,
            0, 50.0, 24.0,
            0, 7.0, 0L, 12.0,
            0, 2L * 1024 * 1024, "video", // videoChunkingEnabled, chunkSizeBytes, defaultEvictionGranularity
            "sparse", 0L, // videoDefaultStorageMode, videoSegmentSizeBytes
            0L, 0L, 0L, // videoPrefetchBytes, videoPrefetchSeconds, videoFetchAheadSeconds
            0, // videoDefaultDownloadMode (Progressive)
            true, // includeQueryString
            0, "original", // layout=Mirror, defaultNaming=original
            null,
            longArrayOf(0L, 0L, 0L),
            null, null, null, null  // storage/index adapter type + configJson (FS defaults)
        )
        assertTrue(ptr != 0L)
        NativeBridge.destroyCache(ptr)
    }
}
