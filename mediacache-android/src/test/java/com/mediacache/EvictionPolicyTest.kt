package com.mediacache

import org.junit.Assert.*
import org.junit.Test

class EvictionPolicyTest {

    private fun entry(
        key: String,
        score: Double = 0.0,
        accessCount: Long = 0,
        lastAccessedAt: Long = 1000,
        size: Long = 1000,
        createdAt: Long = 1000
    ) = EvictionEntry(key, score, accessCount, lastAccessedAt, size, createdAt)

    // ─── LRU ────────────────────────────────────────────────────

    @Test
    fun `LRU type is lru`() {
        assertEquals("lru", LRUEvictionPolicy().type)
    }

    @Test
    fun `LRU nativeType is 0`() {
        assertEquals(0, (LRUEvictionPolicy() as BuiltInEvictionPolicy).nativeType)
    }

    @Test
    fun `LRU evicts least recently accessed first`() {
        val policy = LRUEvictionPolicy()
        val entries = listOf(
            entry("c", lastAccessedAt = 300),
            entry("a", lastAccessedAt = 100),
            entry("b", lastAccessedAt = 200)
        )

        val candidates = policy.getEvictionCandidates(entries, 2)

        assertEquals(listOf("a", "b"), candidates)
    }

    @Test
    fun `LRU onAccess updates lastAccessedAt and score`() {
        val policy = LRUEvictionPolicy()
        val e = entry("x", score = 0.0, lastAccessedAt = 1000)

        policy.onAccess(e, 2000)

        assertEquals(2000, e.lastAccessedAt)
        assertTrue(e.score > 0.0)
        assertEquals(1, e.accessCount)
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

    @Test
    fun `LFU evicts least frequently accessed first`() {
        val policy = LFUEvictionPolicy()
        val entries = listOf(
            entry("c", accessCount = 30),
            entry("a", accessCount = 10),
            entry("b", accessCount = 20)
        )

        val candidates = policy.getEvictionCandidates(entries, 2)

        assertEquals(listOf("a", "b"), candidates)
    }

    @Test
    fun `LFU onAccess increments accessCount`() {
        val policy = LFUEvictionPolicy()
        val e = entry("x", accessCount = 5, lastAccessedAt = 1000)

        policy.onAccess(e, 2000)

        assertEquals(6, e.accessCount)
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
    fun `Decay onAccess boosts score`() {
        val policy = DecayEvictionPolicy()
        val e = entry("x", score = 1.0, lastAccessedAt = 1000)

        policy.onAccess(e, 2000)

        assertTrue(e.score > 1.0)
    }

    @Test
    fun `Decay with sizeWeight penalizes large entries`() {
        val policy = DecayEvictionPolicy(DecayEvictionConfig(sizeWeight = 1.0))
        val small = entry("small", score = 1.0, size = 1024, lastAccessedAt = System.currentTimeMillis())
        val large = entry("large", score = 1.0, size = 10 * 1024 * 1024, lastAccessedAt = System.currentTimeMillis())

        val candidates = policy.getEvictionCandidates(listOf(small, large), 1)

        // Small entry has lower effective score (less "valuable" due to lower size weight boost)
        assertEquals("small", candidates[0])
    }

    @Test
    fun `Decay with ageWeight penalizes old entries`() {
        val now = System.currentTimeMillis()
        val policy = DecayEvictionPolicy(DecayEvictionConfig(ageWeight = -1.0))
        val recent = entry("recent", score = 1.0, createdAt = now - 1000, lastAccessedAt = now)
        val old = entry("old", score = 1.0, createdAt = now - 30L * 86_400_000, lastAccessedAt = now)

        val candidates = policy.getEvictionCandidates(listOf(recent, old), 1)

        assertEquals("old", candidates[0])
    }

    @Test
    fun `Decay default config uses 7-day halflife`() {
        val config = DecayEvictionConfig()
        assertEquals(604_800_000, config.decayHalfLifeMs)
        assertEquals(0.0, config.sizeWeight, 0.001)
        assertEquals(0.0, config.ageWeight, 0.001)
    }

    @Test
    fun `Decay custom halflife affects scoring`() {
        val fast = DecayEvictionPolicy(DecayEvictionConfig(decayHalfLifeMs = 1000))
        val slow = DecayEvictionPolicy(DecayEvictionConfig(decayHalfLifeMs = 1_000_000_000))

        val eFast = entry("f", score = 10.0, lastAccessedAt = 0)
        val eSlow = entry("s", score = 10.0, lastAccessedAt = 0)

        fast.onAccess(eFast, 100_000)
        slow.onAccess(eSlow, 100_000)

        // Fast decay should have decayed score more before adding 1
        assertTrue(eFast.score < eSlow.score)
    }

    // ─── NativeCustomEvictionPolicy ─────────────────────────────

    @Test
    fun `NativeCustomEvictionPolicy stores type and config`() {
        val policy = NativeCustomEvictionPolicy("fifo", mapOf("threshold" to 42))
        assertEquals("fifo", policy.type)
        assertEquals(42, policy.config["threshold"])
    }

    @Test
    fun `NativeCustomEvictionPolicy onAccess and getEvictionCandidates are no-ops`() {
        val policy = NativeCustomEvictionPolicy("fifo")
        val e = entry("x")

        policy.onAccess(e, 5000)
        assertEquals(0, e.accessCount) // not incremented

        val candidates = policy.getEvictionCandidates(listOf(e), 1)
        assertTrue(candidates.isEmpty())
    }

    // ─── getEvictionCandidates count limiting ───────────────────

    @Test
    fun `getEvictionCandidates respects count limit`() {
        val policy = LRUEvictionPolicy()
        val entries = (1..10).map { entry("e$it", lastAccessedAt = it.toLong()) }

        val candidates = policy.getEvictionCandidates(entries, 3)

        assertEquals(3, candidates.size)
    }

    @Test
    fun `getEvictionCandidates with count larger than entries returns all`() {
        val policy = LRUEvictionPolicy()
        val entries = listOf(entry("a"), entry("b"))

        val candidates = policy.getEvictionCandidates(entries, 10)

        assertEquals(2, candidates.size)
    }

    @Test
    fun `getEvictionCandidates with empty list returns empty`() {
        val policy = LRUEvictionPolicy()
        val candidates = policy.getEvictionCandidates(emptyList(), 5)
        assertTrue(candidates.isEmpty())
    }
}
