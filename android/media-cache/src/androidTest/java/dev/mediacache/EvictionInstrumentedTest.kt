package dev.mediacache

import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.After
import org.junit.Assert.*
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File

@RunWith(AndroidJUnit4::class)
class EvictionInstrumentedTest {

    private lateinit var server: MockWebServer
    private lateinit var cache: MediaCache
    private lateinit var basePath: String

    @Before
    fun setUp() {
        server = MockWebServer()
        server.start()

        val ctx = InstrumentationRegistry.getInstrumentation().targetContext
        basePath = File(ctx.cacheDir, "test_eviction_${System.nanoTime()}").absolutePath
    }

    @After
    fun tearDown() {
        cache.destroy()
        server.shutdown()
        File(basePath).deleteRecursively()
    }

    private fun url(path: String): String = server.url(path).toString()

    private fun body(size: Int = 2000): String = "x".repeat(size)

    private fun fetchAssertOk(urlPath: String, options: GetOptions = GetOptions()): CachedMedia {
        val result = cache.getBlocking(url(urlPath), options)
        assertNotNull("getBlocking($urlPath) returned null - fetch likely failed", result)
        return result!!
    }

    private fun createEvictionCache(
        maxSizeBytes: Long = 8000,
        proactiveSweepEnabled: Boolean = true,
        proactiveSweepTarget: Double = 50.0,
        idleDecayEnabled: Boolean = false,
        idleDecayHalfLifeDays: Double = 7.0,
    ): MediaCache {
        return MediaCache(CacheConfig(
            basePath = basePath,
            maxSizeBytes = maxSizeBytes,
            defaultStrategy = CacheStrategy.CACHE_FIRST,
            evictionPolicy = LRUEvictionPolicy(),
            proactiveSweep = ProactiveSweepConfig(
                enabled = proactiveSweepEnabled,
                targetPercent = proactiveSweepTarget,
            ),
            idleCacheDecay = IdleCacheDecayConfig(
                enabled = idleDecayEnabled,
                halfLifeDays = idleDecayHalfLifeDays,
            ),
        ))
    }

    // ─── Proactive sweep reduces cache size ──────────────────────

    @Test
    fun proactiveSweepReducesCacheSize() {
        cache = createEvictionCache(maxSizeBytes = 8000, proactiveSweepTarget = 50.0)
        val b = body(2000)
        repeat(5) { server.enqueue(MockResponse().setBody(b).setResponseCode(200)) }

        repeat(5) { i -> fetchAssertOk("/file$i.txt") }
        // Inline eviction caps at maxSize; proactive target is 50% = 4000
        assertTrue("Cache should exceed proactive target before sweep", cache.stats().totalSizeBytes > 4000)

        val evicted = cache.runProactiveSweep()

        assertTrue("Expected entries to be evicted", evicted > 0)
        assertTrue("Cache should be <= 50% of max", cache.stats().totalSizeBytes <= 4000)
    }

    // ─── Pinned entry survives eviction ──────────────────────────

    @Test
    fun pinnedEntrySurvivesEviction() {
        cache = createEvictionCache(maxSizeBytes = 8000, proactiveSweepTarget = 50.0)
        val b = body(2000)
        repeat(5) { server.enqueue(MockResponse().setBody(b).setResponseCode(200)) }

        // Pin item 0 at fetch time so inline eviction skips it
        fetchAssertOk("/pf0.txt", GetOptions(pinned = true))
        for (i in 1..4) fetchAssertOk("/pf$i.txt")

        cache.runProactiveSweep()

        assertTrue("Pinned entry should survive eviction", cache.has(url("/pf0.txt")))
        val entry = cache.getEntry(url("/pf0.txt"))
        assertNotNull(entry)
        assertTrue(entry!!.pinned)
    }

    // ─── Sweep returns evicted count ─────────────────────────────

    @Test
    fun proactiveSweepReturnsEvictedCount() {
        cache = createEvictionCache(maxSizeBytes = 8000, proactiveSweepTarget = 50.0)
        val b = body(2000)
        repeat(5) { server.enqueue(MockResponse().setBody(b).setResponseCode(200)) }

        repeat(5) { i -> fetchAssertOk("/cnt$i.txt") }

        val evicted = cache.runProactiveSweep()
        assertTrue("Sweep should return > 0", evicted > 0)
    }

    // ─── Idle sweep evicts when idle ─────────────────────────────

    @Test
    fun idleSweepEvictsWhenIdle() {
        cache = createEvictionCache(
            maxSizeBytes = 8000,
            proactiveSweepEnabled = false,
            idleDecayEnabled = true,
            idleDecayHalfLifeDays = 0.00000001,
        )
        val b = body(2000)
        repeat(3) { server.enqueue(MockResponse().setBody(b).setResponseCode(200)) }

        repeat(3) { i -> fetchAssertOk("/idle$i.txt") }

        Thread.sleep(50)

        val evicted = cache.runIdleSweep()
        assertTrue("Idle sweep should evict entries", evicted > 0)
    }

    // ─── Background sweep combines proactive + idle ──────────────

    @Test
    fun backgroundSweepEvicts() {
        cache = createEvictionCache(maxSizeBytes = 8000, proactiveSweepTarget = 50.0)
        val b = body(2000)
        repeat(5) { server.enqueue(MockResponse().setBody(b).setResponseCode(200)) }

        repeat(5) { i -> fetchAssertOk("/bg$i.txt") }

        val evicted = cache.runBackgroundSweep()
        assertTrue("Background sweep should evict", evicted > 0)
    }

    // ─── LRU evicts least recently accessed first ────────────────

    @Test
    fun lruEvictsLeastRecentlyAccessed() {
        cache = createEvictionCache(maxSizeBytes = 8000, proactiveSweepTarget = 50.0)
        val b = body(2000)
        repeat(5) { server.enqueue(MockResponse().setBody(b).setResponseCode(200)) }

        repeat(5) { i -> fetchAssertOk("/lru$i.txt") }

        // Re-access entries 3 and 4 to refresh their LRU timestamp
        fetchAssertOk("/lru3.txt")
        fetchAssertOk("/lru4.txt")

        cache.runProactiveSweep()

        assertTrue("Recently accessed entry 3 should survive", cache.has(url("/lru3.txt")))
        assertTrue("Recently accessed entry 4 should survive", cache.has(url("/lru4.txt")))
    }

    // ─── Multiple pinned entries survive ─────────────────────────

    @Test
    fun multiplePinnedEntriesSurviveEviction() {
        cache = createEvictionCache(maxSizeBytes = 8000, proactiveSweepTarget = 50.0)
        val b = body(2000)
        repeat(5) { server.enqueue(MockResponse().setBody(b).setResponseCode(200)) }

        // Pin items 0 and 1 at fetch time so inline eviction skips them
        fetchAssertOk("/mp0.txt", GetOptions(pinned = true))
        fetchAssertOk("/mp1.txt", GetOptions(pinned = true))
        for (i in 2..4) fetchAssertOk("/mp$i.txt")

        cache.runProactiveSweep()

        assertTrue("Pinned entry 0 should survive", cache.has(url("/mp0.txt")))
        assertTrue("Pinned entry 1 should survive", cache.has(url("/mp1.txt")))
    }

    // ─── Eviction reduces totalSize below target ─────────────────

    @Test
    fun evictionReducesTotalSizeBelowTarget() {
        cache = createEvictionCache(maxSizeBytes = 8000, proactiveSweepTarget = 50.0)
        val b = body(2000)
        repeat(6) { server.enqueue(MockResponse().setBody(b).setResponseCode(200)) }

        repeat(6) { i -> fetchAssertOk("/sz$i.txt") }

        // Inline eviction caps at maxSize; still above proactive target of 4000
        val before = cache.stats().totalSizeBytes
        assertTrue("Should exceed proactive target before sweep", before > 4000)

        cache.runProactiveSweep()

        val after = cache.stats().totalSizeBytes
        assertTrue("Size should decrease", after < before)
        assertTrue("Size should be <= 50% target (4000)", after <= 4000)
    }

    // ─── Sweep on empty cache evicts nothing ─────────────────────

    @Test
    fun sweepOnEmptyCacheReturnsZero() {
        cache = createEvictionCache()
        assertEquals(0, cache.runProactiveSweep())
    }

    @Test
    fun idleSweepOnEmptyCacheReturnsZero() {
        cache = createEvictionCache(
            proactiveSweepEnabled = false,
            idleDecayEnabled = true,
            idleDecayHalfLifeDays = 0.00000001,
        )
        Thread.sleep(20)
        assertEquals(0, cache.runIdleSweep())
    }

    // ─── Clear then sweep ────────────────────────────────────────

    @Test
    fun clearFollowedBySweepEvictsNothing() {
        cache = createEvictionCache(maxSizeBytes = 8000, proactiveSweepTarget = 50.0)
        val b = body(2000)
        repeat(3) { server.enqueue(MockResponse().setBody(b).setResponseCode(200)) }

        repeat(3) { i -> fetchAssertOk("/clr$i.txt") }
        cache.clear()

        val evicted = cache.runProactiveSweep()
        assertEquals("No entries to evict after clear", 0, evicted)
        assertEquals(0, cache.stats().entryCount)
    }

    // ─── Unpin makes entry eligible for eviction ─────────────────

    @Test
    fun unpinnedEntryBecomesEvictable() {
        cache = createEvictionCache(maxSizeBytes = 8000, proactiveSweepTarget = 50.0)
        val b = body(2000)
        repeat(5) { server.enqueue(MockResponse().setBody(b).setResponseCode(200)) }

        // Pin item 0 at fetch time, then unpin after filling cache
        fetchAssertOk("/unp0.txt", GetOptions(pinned = true))
        for (i in 1..4) fetchAssertOk("/unp$i.txt")
        cache.unpin(url("/unp0.txt"))

        cache.runProactiveSweep()

        assertTrue("Cache should be under target after sweep", cache.stats().totalSizeBytes <= 4000)
    }

    // ─── Stats entryCount decreases after eviction ───────────────

    @Test
    fun entryCountDecreasesAfterEviction() {
        cache = createEvictionCache(maxSizeBytes = 8000, proactiveSweepTarget = 50.0)
        val b = body(2000)
        repeat(5) { server.enqueue(MockResponse().setBody(b).setResponseCode(200)) }

        repeat(5) { i -> fetchAssertOk("/ec$i.txt") }
        // Inline eviction may have already removed 1 entry; at least 4 remain
        val countBefore = cache.stats().entryCount
        assertTrue("Should have at least 4 entries", countBefore >= 4)

        cache.runProactiveSweep()

        val countAfter = cache.stats().entryCount
        assertTrue("Entry count should decrease", countAfter < countBefore)
    }
}
