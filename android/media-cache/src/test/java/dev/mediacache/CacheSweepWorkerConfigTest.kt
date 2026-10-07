package dev.mediacache

import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

/**
 * Tests for the input the CacheSweepWorker reopens the cache from. The worker
 * must see the same storage as the app's own cache - a narrower config would
 * sweep a different index or delete the wrong paths.
 */
class CacheSweepWorkerConfigTest {

    private fun configJson(config: CacheConfig, basePath: String = "/data/cache"): JSONObject =
        JSONObject(CacheSweepWorker.inputData(config, basePath).getString(CacheSweepWorker.KEY_CONFIG_JSON)!!)

    @Test
    fun `key constants are unique`() {
        val keys = listOf(
            CacheSweepWorker.KEY_CONFIG_JSON,
            CacheSweepWorker.KEY_PLUGINS,
            CacheSweepWorker.KEY_CUSTOM_POLICY_TYPE,
            CacheSweepWorker.KEY_CUSTOM_POLICY_CONFIG,
        )
        assertEquals(keys.size, keys.toSet().size)
    }

    @Test
    fun `input carries the same config JSON the app's cache is built from`() {
        val config = CacheConfig(
            basePath = "/data/cache",
            maxSizeBytes = 100_000_000,
            evictionPolicy = LRUEvictionPolicy(),
            proactiveSweep = ProactiveSweepConfig(enabled = true, targetPercent = 60.0, intervalHours = 6.0),
            storageAdapterType = "encrypted-fs",
            storageAdapterConfig = mapOf("keyId" to "k1"),
            indexAdapterType = "sqlite",
            layout = "flat",
            naming = "uuid",
            videoStorageMode = VideoShape.CHUNK,
            chunkSizeBytes = 1024L * 1024,
            indexCoherence = IndexCoherenceConfig(shared = true),
        )

        assertEquals(
            MediaCache.nativeConfigJson(config, "/resolved/cache").toString(),
            CacheSweepWorker.inputData(config, "/resolved/cache").getString(CacheSweepWorker.KEY_CONFIG_JSON),
        )

        val json = configJson(config, basePath = "/resolved/cache")
        assertEquals("/resolved/cache", json.getString("basePath"))
        assertEquals("encrypted-fs", json.getString("storageAdapterType"))
        assertEquals("k1", JSONObject(json.getString("storageAdapterConfigJson")).getString("keyId"))
        assertEquals("sqlite", json.getString("indexAdapterType"))
        assertEquals("flat", json.getString("layout"))
        assertEquals("uuid", json.getString("naming"))
        assertEquals("chunk", json.getString("videoStorageMode"))
        assertEquals(1024L * 1024, json.getLong("chunkSizeBytes"))
        assertTrue(json.getJSONObject("indexCoherence").getBoolean("shared"))
        assertEquals("lru", json.getString("evictionPolicy"))
        assertEquals(60.0, json.getDouble("proactiveSweepTargetPct"), 0.01)
    }

    @Test
    fun `custom eviction policy travels as a factory reference, not as eviction keys`() {
        val config = CacheConfig(
            basePath = "/data/cache",
            evictionPolicy = NativeCustomEvictionPolicy("fifo", mapOf("threshold" to 42)),
        )

        val data = CacheSweepWorker.inputData(config, "/data/cache")

        assertEquals("fifo", data.getString(CacheSweepWorker.KEY_CUSTOM_POLICY_TYPE))
        assertEquals(42, JSONObject(data.getString(CacheSweepWorker.KEY_CUSTOM_POLICY_CONFIG)!!).getInt("threshold"))
        assertFalse(configJson(config).has("evictionPolicy"))
    }

    @Test
    fun `built-in eviction policy leaves the custom policy keys unset`() {
        val data = CacheSweepWorker.inputData(CacheConfig(basePath = "/data/cache"), "/data/cache")

        assertNull(data.getString(CacheSweepWorker.KEY_CUSTOM_POLICY_TYPE))
        assertNull(data.getString(CacheSweepWorker.KEY_CUSTOM_POLICY_CONFIG))
    }

    @Test
    fun `plugins round-trip so an eviction veto also holds in the background`() {
        val config = CacheConfig(
            basePath = "/data/cache",
            plugins = listOf(
                NativeCustomCachePlugin("evict-veto", mapOf("protectedPrefix" to "keep/")),
                NativeCustomCachePlugin("hook-counter"),
            ),
        )

        val plugins = CacheSweepWorker.parsePlugins(
            CacheSweepWorker.inputData(config, "/data/cache").getString(CacheSweepWorker.KEY_PLUGINS)
        )

        assertEquals(listOf("evict-veto", "hook-counter"), plugins.map { it.type })
        assertEquals(mapOf("protectedPrefix" to "keep/"), plugins[0].config)
        assertTrue(plugins[1].config.isEmpty())
    }

    @Test
    fun `no plugins stores nothing`() {
        val data = CacheSweepWorker.inputData(CacheConfig(basePath = "/data/cache"), "/data/cache")

        assertNull(data.getString(CacheSweepWorker.KEY_PLUGINS))
        assertTrue(CacheSweepWorker.parsePlugins(null).isEmpty())
    }

    @Test
    fun `idle decay config defaults`() {
        val config = IdleCacheDecayConfig()
        assertFalse(config.enabled)
        assertEquals(7.0, config.halfLifeDays, 0.01)
        assertEquals(0L, config.minBudgetBytes)
        assertEquals(12.0, config.sweepIntervalHours, 0.01)
    }

    @Test
    fun `proactive sweep config defaults`() {
        val config = ProactiveSweepConfig()
        assertFalse(config.enabled)
        assertEquals(50.0, config.targetPercent, 0.01)
        assertEquals(24.0, config.intervalHours, 0.01)
    }

    @Test
    fun `video shape defaults leave both knobs unset`() {
        val config = CacheConfig(basePath = "/tmp/mc")
        // Unset, not `WHOLE`: the core has to tell "the caller didn't choose"
        // from an explicit whole, because only the latter refuses a chunk
        // eviction request instead of promoting storage to satisfy it.
        assertNull(config.videoStorageMode)
        assertNull(config.videoEvictionMode)
        assertEquals(4L * 1024 * 1024, config.chunkSizeBytes)
    }
}
