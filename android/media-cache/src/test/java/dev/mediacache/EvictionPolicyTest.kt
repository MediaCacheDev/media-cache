package dev.mediacache

import org.junit.Assert.*
import org.junit.Test

class EvictionPolicyTest {

    // ─── LRU ────────────────────────────────────────────────────

    @Test
    fun `LRU type is lru`() {
        assertEquals("lru", LRUEvictionPolicy().type)
    }

    @Test
    fun `LRU nativeType is 0`() {
        assertEquals(0, (LRUEvictionPolicy() as BuiltInEvictionPolicy).nativeType)
    }

    // ─── LFU ────────────────────────────────────────────────────

    @Test
    fun `LFU type is lfu`() {
        assertEquals("lfu", LFUEvictionPolicy().type)
    }

    @Test
    fun `LFU nativeType is 1`() {
        assertEquals(1, (LFUEvictionPolicy() as BuiltInEvictionPolicy).nativeType)
    }

    // ─── Decay ──────────────────────────────────────────────────

    @Test
    fun `Decay type is decay`() {
        assertEquals("decay", DecayEvictionPolicy().type)
    }

    @Test
    fun `Decay nativeType is 2`() {
        assertEquals(2, (DecayEvictionPolicy() as BuiltInEvictionPolicy).nativeType)
    }

    @Test
    fun `Decay default config uses 7-day halflife`() {
        val config = DecayEvictionConfig()
        assertEquals(604_800_000, config.decayHalfLifeMs)
        assertEquals(0.0, config.sizeWeight, 0.001)
        assertEquals(0.0, config.ageWeight, 0.001)
    }

    @Test
    fun `Decay forwards its config to the native policy`() {
        val policy: BuiltInEvictionPolicy = DecayEvictionPolicy(
            DecayEvictionConfig(decayHalfLifeMs = 1000, sizeWeight = 0.5, ageWeight = -1.0)
        )
        assertEquals(1000, policy.decayHalfLifeMs)
        assertEquals(0.5, policy.sizeWeight, 0.001)
        assertEquals(-1.0, policy.ageWeight, 0.001)
    }

    @Test
    fun `LRU and LFU send the default decay parameters`() {
        for (policy in listOf<BuiltInEvictionPolicy>(LRUEvictionPolicy(), LFUEvictionPolicy())) {
            assertEquals(604_800_000, policy.decayHalfLifeMs)
            assertEquals(0.0, policy.sizeWeight, 0.001)
            assertEquals(0.0, policy.ageWeight, 0.001)
        }
    }

    // ─── NativeCustomEvictionPolicy ─────────────────────────────

    @Test
    fun `NativeCustomEvictionPolicy stores type and config`() {
        val policy = NativeCustomEvictionPolicy("fifo", mapOf("threshold" to 42))
        assertEquals("fifo", policy.type)
        assertEquals(42, policy.config["threshold"])
    }
}
