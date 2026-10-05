package dev.mediacache.demo.android

import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import dev.mediacache.CacheConfig
import dev.mediacache.CacheStrategy
import dev.mediacache.GetOptions
import dev.mediacache.MediaCache
import kotlinx.coroutines.runBlocking
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File
import java.util.UUID

/**
 * End-to-end custom cache-strategy tests for test-app-android.
 *
 * Sibling to [EvictionPolicyE2ETest] - the same shared libtester_plugins.so,
 * through the `ICacheStrategy` factory registry. The strategy is
 * `counted-cache-first` from `tester-plugins/demo_strategies.cpp`, and the
 * scenarios match the RN / Ionic `strategy-custom-*` ops:
 *
 * - By type - a per-request type resolves, and so does the type stored on
 *   the entry when the next request names none.
 * - Configured - a `strategies` entry's options reach a bare-type request.
 * - Request options - options on one request build a one-off instance and
 *   leave the configured one in place.
 */
@RunWith(AndroidJUnit4::class)
class StrategyE2ETest {

    private lateinit var server: MockWebServer
    private val caches = mutableListOf<MediaCache>()

    @Before
    fun setUp() {
        DemoStrategyCounters.reset()
        server = MockWebServer().apply { start() }
    }

    @After
    fun tearDown() {
        caches.forEach { runCatching { it.destroy() } }
        caches.clear()
        server.shutdown()
    }

    @Test
    fun strategiesLibraryLoaded() {
        assertTrue(
            "libtester_plugins.so is not linked; __attribute__((constructor)) " +
                "in demo_strategies.cpp did not run",
            DemoStrategyCounters.strategiesLoaded()
        )
    }

    @Test
    fun customTypeResolvesPerRequestAndFromStoredEntry() = runBlocking {
        server.enqueue(MockResponse().setBody("by-type"))
        val cache = makeCache(listOf(CacheStrategy.Custom(TYPE)))
        val url = server.url("/by-type").toString()

        val first = cache.get(url, GetOptions(strategy = CacheStrategy.Custom(TYPE))).await()
        // No strategy: the entry's stored type picks the strategy again.
        val second = cache.get(url, GetOptions()).await()

        assertEquals("first get should fetch", false, first?.fromCache)
        assertEquals("second get should hit through the stored type", true, second?.fromCache)
        assertEquals("only the configured instance should exist", 1, DemoStrategyCounters.createdCount(TYPE))
        assertEquals("both gets should run through the strategy", 2, DemoStrategyCounters.handledCount(TYPE))
    }

    @Test
    fun configuredOptionsReachBareTypeRequest() = runBlocking {
        server.enqueue(MockResponse().setBody("configured"))
        val cache = makeCache(listOf(CacheStrategy.Custom(TYPE, mapOf("allowNetwork" to false))))
        val url = server.url("/configured").toString()

        assertTrue(
            "allowNetwork=false should refuse an uncached URL",
            refused(cache, url, CacheStrategy.Custom(TYPE))
        )
        assertFalse(cache.has(url))
        assertEquals(0, server.requestCount)
        assertEquals(1, DemoStrategyCounters.createdCount(TYPE))
        assertEquals(
            "the refusal must come from the strategy, not a lookup failure",
            1, DemoStrategyCounters.handledCount(TYPE)
        )
    }

    @Test
    fun requestOptionsBuildOneOffInstance() = runBlocking {
        server.enqueue(MockResponse().setBody("request-options"))
        val cache = makeCache(listOf(CacheStrategy.Custom(TYPE)))
        val url = server.url("/request-options").toString()

        assertTrue(
            "the per-request allowNetwork=false should refuse",
            refused(cache, url, CacheStrategy.Custom(TYPE, mapOf("allowNetwork" to false)))
        )
        val after = cache.get(url, GetOptions(strategy = CacheStrategy.Custom(TYPE))).await()

        assertEquals("the registered instance should still fetch", false, after?.fromCache)
        assertEquals("configured + one per-request instance", 2, DemoStrategyCounters.createdCount(TYPE))
        assertEquals(2, DemoStrategyCounters.handledCount(TYPE))
    }

    // ─── Helpers ───────────────────────────────────────────────────────

    /** A refusal surfaces as a null result or a thrown error, depending on the path. */
    private suspend fun refused(cache: MediaCache, url: String, strategy: CacheStrategy): Boolean =
        runCatching { cache.get(url, GetOptions(strategy = strategy)).await() }
            .fold(onSuccess = { it == null }, onFailure = { true })

    private fun makeCache(strategies: List<CacheStrategy>): MediaCache {
        val tmpDir = File(
            InstrumentationRegistry.getInstrumentation().targetContext.cacheDir,
            "media-cache-demo-strategy-tests-${UUID.randomUUID()}"
        )
        tmpDir.mkdirs()
        val cache = MediaCache(
            CacheConfig(
                basePath = tmpDir.absolutePath,
                ttl = null,
                strategies = strategies,
            )
        )
        caches += cache
        return cache
    }

    private companion object {
        const val TYPE = "counted-cache-first"
    }
}
