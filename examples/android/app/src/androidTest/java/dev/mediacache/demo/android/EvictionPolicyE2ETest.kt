package dev.mediacache.demo.android

import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import dev.mediacache.CacheConfig
import dev.mediacache.GetOptions
import dev.mediacache.MediaCache
import dev.mediacache.NativeCustomEvictionPolicy
import kotlinx.coroutines.runBlocking
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okio.Buffer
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
 * End-to-end eviction-policy tests for examples/android.
 *
 * Sibling to [PluginE2ETest] - exercises the SAME shared tester-plugins
 * library (libtester_plugins.so) but through the custom
 * `IEvictionPolicy` factory path instead of the `CachePlugin` one. Three
 * factories (`fifo`, `priority-prefix`, `evict-none`) are registered by
 * the shared `tester-plugins/demo_eviction_policies.cpp`; each test
 * case picks one and asserts its behaviour end-to-end:
 *
 * - Sanity - .so loaded + all three factory names known to the registry.
 * - Priority-prefix - protected-prefix entries survive a forced eviction.
 * - Evict-none - the engine honours an empty candidate list: nothing
 *   gets removed even when the cache budget is exceeded.
 */
@RunWith(AndroidJUnit4::class)
class EvictionPolicyE2ETest {

    private lateinit var server: MockWebServer
    private val caches = mutableListOf<MediaCache>()

    @Before
    fun setUp() {
        DemoEvictionPolicyCounters.reset()
        server = MockWebServer().apply { start() }
    }

    @After
    fun tearDown() {
        caches.forEach { runCatching { it.destroy() } }
        caches.clear()
        server.shutdown()
    }

    // ─── Sanity: library loaded + three factories registered ───────────

    @Test
    fun policiesLibraryLoaded_andAllThreeFactoriesRegistered() {
        assertTrue(
            "libtester_plugins.so is not linked; __attribute__((constructor)) " +
                "in demo_eviction_policies.cpp did not run",
            DemoEvictionPolicyCounters.policiesLoaded()
        )
        for (type in listOf("fifo", "priority-prefix", "evict-none")) {
            assertTrue(
                "expected eviction-policy factory '$type' to be registered",
                NativeCustomEvictionPolicy.isRegistered(type)
            )
        }
    }

    // ─── Priority-prefix: protected entries survive eviction ───────────

    @Test
    fun priorityPrefixPolicyProtectsConfiguredPrefix() = runBlocking {
        // 1 MiB per asset, cache capped at ~3.5 MiB → a fourth asset must
        // push the budget over and force eviction. `priority-prefix` is
        // configured to shield keys beginning with `pinned/`, so the two
        // pinned/* entries must survive while at least one `free/*` entry
        // is evicted first.
        val oneMiB = ByteArray(1024 * 1024) { 'x'.code.toByte() }
        repeat(4) { enqueueBytes(oneMiB) }

        val cache = makeCache(
            maxSizeBytes = 3L * 1024 * 1024 + 512 * 1024,
            evictionPolicy = NativeCustomEvictionPolicy(
                "priority-prefix",
                mapOf("protectedPrefix" to "pinned/")
            ),
        )

        // `cache.get()` returns a [Handle] eagerly - call [Handle.await]
        // to block until the underlying fetch lands so the eviction
        // pass below sees a populated cache. Same shape as Swift's
        // `try await cache.get(...).value`.
        cache.get(server.url("/a").toString(), GetOptions(cacheKey = "pinned/a")).await()
        cache.get(server.url("/b").toString(), GetOptions(cacheKey = "pinned/b")).await()
        cache.get(server.url("/c").toString(), GetOptions(cacheKey = "free/c")).await()
        cache.get(server.url("/d").toString(), GetOptions(cacheKey = "free/d")).await()

        assertTrue("pinned/a should survive eviction", cache.has("pinned/a"))
        assertTrue("pinned/b should survive eviction", cache.has("pinned/b"))
        assertFalse(
            "expected at least one 'free/' key to have been evicted",
            cache.has("free/c") && cache.has("free/d")
        )
        assertTrue(
            "expected the priority-prefix factory to have been invoked at least once " +
                "(createdCount=${DemoEvictionPolicyCounters.createdCount("priority-prefix")})",
            DemoEvictionPolicyCounters.createdCount("priority-prefix") >= 1
        )
        assertTrue(
            "expected priority-prefix to have produced a non-empty candidate list " +
                "(candidatesCount=${DemoEvictionPolicyCounters.candidatesCount("priority-prefix")})",
            DemoEvictionPolicyCounters.candidatesCount("priority-prefix") >= 1
        )
    }

    // ─── Evict-none: engine honours empty candidate list ───────────────

    @Test
    fun evictNonePolicyPreventsAllEviction() = runBlocking {
        val oneMiB = ByteArray(1024 * 1024) { 'y'.code.toByte() }
        repeat(4) { enqueueBytes(oneMiB) }

        val cache = makeCache(
            maxSizeBytes = 2L * 1024 * 1024 + 512 * 1024,  // ~2.5 MiB
            evictionPolicy = NativeCustomEvictionPolicy("evict-none"),
        )

        cache.get(server.url("/a").toString(), GetOptions(cacheKey = "a")).await()
        cache.get(server.url("/b").toString(), GetOptions(cacheKey = "b")).await()
        cache.get(server.url("/c").toString(), GetOptions(cacheKey = "c")).await()
        cache.get(server.url("/d").toString(), GetOptions(cacheKey = "d")).await()

        // All four MUST remain - the policy refuses to surrender any
        // candidate, so the eviction pass has nothing to remove even
        // though we're over budget.
        for (cacheKey in listOf("a", "b", "c", "d")) {
            assertTrue(
                "expected key '$cacheKey' to survive because evict-none returned no candidates",
                cache.has(cacheKey)
            )
        }
        assertEquals(
            "evict-none must never return a non-empty candidate list",
            0, DemoEvictionPolicyCounters.candidatesCount("evict-none")
        )
        assertTrue(
            "expected the evict-none factory to have been invoked at least once",
            DemoEvictionPolicyCounters.createdCount("evict-none") >= 1
        )
    }

    // ─── Helpers ───────────────────────────────────────────────────────

    private fun makeCache(
        maxSizeBytes: Long = 10L * 1024 * 1024,
        evictionPolicy: NativeCustomEvictionPolicy,
    ): MediaCache {
        val tmpDir = File(
            InstrumentationRegistry.getInstrumentation().targetContext.cacheDir,
            "media-cache-demo-policy-tests-${UUID.randomUUID()}"
        )
        tmpDir.mkdirs()
        val cache = MediaCache(
            CacheConfig(
                basePath = tmpDir.absolutePath,
                maxSizeBytes = maxSizeBytes,
                ttl = null,
                evictionPolicy = evictionPolicy,
            )
        )
        caches += cache
        return cache
    }

    private fun enqueueBytes(body: ByteArray) {
        server.enqueue(
            MockResponse()
                .setBody(Buffer().apply { write(body) })
        )
    }
}
