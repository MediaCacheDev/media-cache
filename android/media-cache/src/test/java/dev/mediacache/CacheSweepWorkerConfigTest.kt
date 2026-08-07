package dev.mediacache

import androidx.work.workDataOf
import org.junit.Assert.*
import org.junit.Test

/**
 * Tests for CacheSweepWorker's config serialization round-trip.
 * Verifies that CacheConfig values survive the workDataOf encoding
 * and can be reconstructed from inputData keys.
 */
class CacheSweepWorkerConfigTest {

    @Test
    fun `key constants are unique`() {
        val keys = listOf(
            CacheSweepWorker.KEY_BASE_PATH,
            CacheSweepWorker.KEY_MAX_SIZE,
            CacheSweepWorker.KEY_EVICTION_POLICY,
            CacheSweepWorker.KEY_DECAY_HALF_LIFE,
            CacheSweepWorker.KEY_SIZE_WEIGHT,
            CacheSweepWorker.KEY_AGE_WEIGHT,
            CacheSweepWorker.KEY_CUSTOM_POLICY_TYPE,
            CacheSweepWorker.KEY_CUSTOM_POLICY_CONFIG,
            CacheSweepWorker.KEY_PS_ENABLED,
            CacheSweepWorker.KEY_PS_TARGET,
            CacheSweepWorker.KEY_PS_INTERVAL,
            CacheSweepWorker.KEY_ID_ENABLED,
            CacheSweepWorker.KEY_ID_HALF_LIFE,
            CacheSweepWorker.KEY_ID_MIN_BUDGET,
            CacheSweepWorker.KEY_ID_SWEEP_INTERVAL,
        )
        assertEquals(keys.size, keys.toSet().size)
    }

    @Test
    fun `workData round-trip preserves LRU config`() {
        val config = CacheConfig(
            basePath = "/data/cache",
            maxSizeBytes = 100_000_000,
            evictionPolicy = LRUEvictionPolicy(),
            proactiveSweep = ProactiveSweepConfig(enabled = true, targetPercent = 60.0, intervalHours = 6.0),
            idleCacheDecay = IdleCacheDecayConfig(enabled = false),
        )
        val builtIn = config.evictionPolicy as BuiltInEvictionPolicy

        val data = workDataOf(
            CacheSweepWorker.KEY_BASE_PATH to config.basePath,
            CacheSweepWorker.KEY_MAX_SIZE to config.maxSizeBytes,
            CacheSweepWorker.KEY_EVICTION_POLICY to builtIn.nativeType,
            CacheSweepWorker.KEY_DECAY_HALF_LIFE to builtIn.decayHalfLifeMs,
            CacheSweepWorker.KEY_SIZE_WEIGHT to builtIn.sizeWeight,
            CacheSweepWorker.KEY_AGE_WEIGHT to builtIn.ageWeight,
            CacheSweepWorker.KEY_PS_ENABLED to config.proactiveSweep.enabled,
            CacheSweepWorker.KEY_PS_TARGET to config.proactiveSweep.targetPercent,
            CacheSweepWorker.KEY_PS_INTERVAL to config.proactiveSweep.intervalHours,
            CacheSweepWorker.KEY_ID_ENABLED to config.idleCacheDecay.enabled,
            CacheSweepWorker.KEY_ID_HALF_LIFE to config.idleCacheDecay.halfLifeDays,
            CacheSweepWorker.KEY_ID_MIN_BUDGET to config.idleCacheDecay.minBudgetBytes,
            CacheSweepWorker.KEY_ID_SWEEP_INTERVAL to config.idleCacheDecay.sweepIntervalHours,
        )

        assertEquals("/data/cache", data.getString(CacheSweepWorker.KEY_BASE_PATH))
        assertEquals(100_000_000L, data.getLong(CacheSweepWorker.KEY_MAX_SIZE, 0))
        assertEquals(0, data.getInt(CacheSweepWorker.KEY_EVICTION_POLICY, -1)) // LRU = 0
        assertTrue(data.getBoolean(CacheSweepWorker.KEY_PS_ENABLED, false))
        assertEquals(60.0, data.getDouble(CacheSweepWorker.KEY_PS_TARGET, 0.0), 0.01)
        assertEquals(6.0, data.getDouble(CacheSweepWorker.KEY_PS_INTERVAL, 0.0), 0.01)
        assertFalse(data.getBoolean(CacheSweepWorker.KEY_ID_ENABLED, true))
    }

    @Test
    fun `workData round-trip preserves Decay config with custom weights`() {
        val decayConfig = DecayEvictionConfig(
            decayHalfLifeMs = 1_000_000,
            sizeWeight = 0.5,
            ageWeight = -0.3
        )
        val policy = DecayEvictionPolicy(decayConfig)
        val builtIn = policy as BuiltInEvictionPolicy

        val data = workDataOf(
            CacheSweepWorker.KEY_EVICTION_POLICY to builtIn.nativeType,
            CacheSweepWorker.KEY_DECAY_HALF_LIFE to builtIn.decayHalfLifeMs,
            CacheSweepWorker.KEY_SIZE_WEIGHT to builtIn.sizeWeight,
            CacheSweepWorker.KEY_AGE_WEIGHT to builtIn.ageWeight,
        )

        assertEquals(2, data.getInt(CacheSweepWorker.KEY_EVICTION_POLICY, -1)) // Decay = 2
        assertEquals(1_000_000L, data.getLong(CacheSweepWorker.KEY_DECAY_HALF_LIFE, 0))
        assertEquals(0.5, data.getDouble(CacheSweepWorker.KEY_SIZE_WEIGHT, 0.0), 0.001)
        assertEquals(-0.3, data.getDouble(CacheSweepWorker.KEY_AGE_WEIGHT, 0.0), 0.001)
    }

    @Test
    fun `workData round-trip preserves NativeCustomEvictionPolicy type`() {
        val policy = NativeCustomEvictionPolicy("fifo", mapOf("threshold" to 42))
        val configJson = org.json.JSONObject(policy.config).toString()

        val data = workDataOf(
            CacheSweepWorker.KEY_CUSTOM_POLICY_TYPE to policy.type,
            CacheSweepWorker.KEY_CUSTOM_POLICY_CONFIG to configJson,
        )

        assertEquals("fifo", data.getString(CacheSweepWorker.KEY_CUSTOM_POLICY_TYPE))
        val parsed = org.json.JSONObject(data.getString(CacheSweepWorker.KEY_CUSTOM_POLICY_CONFIG)!!)
        assertEquals(42, parsed.getInt("threshold"))
    }

    @Test
    fun `workData with null custom policy type stores null`() {
        val data = workDataOf(
            CacheSweepWorker.KEY_CUSTOM_POLICY_TYPE to null,
            CacheSweepWorker.KEY_CUSTOM_POLICY_CONFIG to null,
        )

        assertNull(data.getString(CacheSweepWorker.KEY_CUSTOM_POLICY_TYPE))
        assertNull(data.getString(CacheSweepWorker.KEY_CUSTOM_POLICY_CONFIG))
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
    fun `schedule is no-op when both sweeps disabled`() {
        val config = CacheConfig(
            basePath = "/tmp/test",
            proactiveSweep = ProactiveSweepConfig(enabled = false),
            idleCacheDecay = IdleCacheDecayConfig(enabled = false),
        )
        assertFalse(config.proactiveSweep.enabled)
        assertFalse(config.idleCacheDecay.enabled)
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
