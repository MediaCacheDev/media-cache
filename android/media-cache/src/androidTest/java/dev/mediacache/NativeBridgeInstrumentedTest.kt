package dev.mediacache

import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.After
import org.junit.Assert.*
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.json.JSONObject
import java.io.File

/**
 * Instrumented tests for the JNI bridge. Verifies that the native library
 * loads and that basic NativeBridge calls round-trip through C++ correctly.
 */
@RunWith(AndroidJUnit4::class)
class NativeBridgeInstrumentedTest {

    private lateinit var basePath: String
    private var cachePtr: Long = 0L

    // Build the minimal canonical config JSON the shared C++ parser expects,
    // then create a cache via the JSON bridge (no in-process objects).
    private fun createCache(path: String, maxSize: Long, maxConcurrent: Int): Long {
        val json = JSONObject().apply {
            put("basePath", path)
            put("maxSizeBytes", maxSize)
            put("strategy", "cache-first")
            put("ttl", -1L)
            put("maxConcurrentDownloads", maxConcurrent)
            put("cleanupIntervalMs", 3_600_000L)
            put("includeQueryString", true)
            put("layout", "mirror")
            put("naming", "original")
            put("evictionPolicy", "decay")
        }.toString()
        return NativeBridge.createCacheFromJson(
            json, OkHttpExecutor(), 0L, 0L, LongArray(0), null, null, false
        )
    }

    @Before
    fun setUp() {
        val ctx = InstrumentationRegistry.getInstrumentation().targetContext
        basePath = File(ctx.cacheDir, "test_native_bridge_${System.nanoTime()}").absolutePath
        File(basePath).mkdirs()

        cachePtr = createCache(basePath, 10L * 1024 * 1024, 4)
        assertTrue("createCacheFromJson should return non-zero ptr", cachePtr != 0L)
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
        assertEquals(0L, obj.getLong("totalSizeBytes"))
        assertEquals(10L * 1024 * 1024, obj.getLong("maxSizeBytes"))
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
    fun invalidateManyOnEmptyReturnsZero() {
        assertEquals(0, NativeBridge.invalidateMany(cachePtr, arrayOf("nonexistent", "also-gone")))
        assertEquals(0, NativeBridge.invalidateMany(cachePtr, emptyArray()))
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
        val json = NativeBridge.syncCache(cachePtr, 1)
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

    // ─── Cache strategies ───────────────────────────────────────

    @Test
    fun getStrategyReportsTheConfiguredType() {
        assertEquals("cache-first", NativeBridge.getStrategy(cachePtr))
    }

    @Test
    fun isKnownStrategyTypeCoversBuiltInsOnly() {
        assertTrue(CacheStrategy.isKnown("network-first"))
        assertTrue(CacheStrategy.isKnown("stale-while-revalidate"))
        assertFalse(CacheStrategy.isKnown("unknown_strategy_xyz"))
        assertFalse(CacheStrategy.isKnown(""))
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
            val ptr = createCache(File(basePath, "cycle_$it").absolutePath, 5L * 1024 * 1024, 2)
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
        // must not crash - the JNI layer should skip zero entries.
        // Zero-valued plugin handles must be skipped by the JNI layer.
        val json = JSONObject().apply {
            put("basePath", File(basePath, "with_zero_plugins").absolutePath)
            put("maxSizeBytes", 5L * 1024 * 1024)
            put("strategy", "cache-first")
            put("ttl", -1L)
            put("maxConcurrentDownloads", 2)
            put("cleanupIntervalMs", 3_600_000L)
            put("includeQueryString", true)
            put("layout", "mirror")
            put("naming", "original")
            put("evictionPolicy", "decay")
        }.toString()
        val ptr = NativeBridge.createCacheFromJson(
            json, OkHttpExecutor(), 0L, 0L, longArrayOf(0L, 0L, 0L), null, null, false
        )
        assertTrue(ptr != 0L)
        NativeBridge.destroyCache(ptr)
    }
}
