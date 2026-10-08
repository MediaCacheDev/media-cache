package dev.mediacache.demo.android

import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import dev.mediacache.CacheConfig
import dev.mediacache.CacheEvent
import dev.mediacache.GetOptions
import dev.mediacache.MediaCache
import dev.mediacache.MediaCache.EventType
import dev.mediacache.PutOptions
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File
import java.util.UUID
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/**
 * E2E coverage for the Kotlin `Handle` facade - the per-item event
 * surface that bundles a resolved cache key with the originating cache.
 *
 * Driven by `cache.put()` (which emits `CACHE_STORED`) rather than HTTP
 * so these tests stay hermetic. Full download-lifecycle parity is
 * already covered by the C++ `DownloadProgressTest` suite.
 *
 * Sibling suites (kept in lockstep so a contract change here flags
 * cross-platform):
 *   • iOS:     `MediaCacheKit/Tests/MediaCacheKitTests/HandleTests.swift`
 *   • Flutter: TODO once the Dart facade lands.
 */
@RunWith(AndroidJUnit4::class)
class HandleE2ETest {

    private val caches = mutableListOf<Pair<MediaCache, File>>()

    @After
    fun tearDown() {
        caches.forEach { (cache, root) ->
            runCatching { cache.destroy() }
            runCatching { root.deleteRecursively() }
        }
        caches.clear()
    }

    // ─── cacheKey resolver matches put/get internals ─────────────────────

    @Test
    fun cacheKeyResolver_matchesPutResult() = runBlocking {
        val cache = makeCache()
        val url = "https://example.com/match.bin"
        val resolved = cache.cacheKey(url)
        assertFalse("resolved key empty", resolved.isEmpty())
        val stored = cache.put(url = url, data = byteArrayOf(1, 2, 3))
        assertEquals("cacheKey() must match put()'s key", resolved, stored)
    }

    @Test
    fun cacheKeyResolver_respectsExplicitCacheKey() = runBlocking {
        val cache = makeCache()
        val url = "https://example.com/x.bin"
        val opts = GetOptions(cacheKey = "my-explicit-key")
        assertEquals("my-explicit-key", cache.cacheKey(url, opts))
    }

    // ─── End-to-end round-trip with explicit cacheKey (user's case) ──────
    //
    // Mirrors the iOS test of the same name. Proves that when a user
    // provides BOTH a URL and an explicit `cacheKey`, the Handle's `cacheKey`,
    // the listener routing, and the put-time storage key all agree on
    // the explicit key - never the URL-derived one.

    @Test
    fun handle_withExplicitCacheKey_routesEventsCorrectly() = runBlocking {
        val cache = makeCache()
        val url = "https://example.com/round-trip.bin"

        val handleExplicit = cache.handle(url, GetOptions(cacheKey = "mykey"))
        val handleUrlDerived = cache.handle(url)

        assertEquals("mykey", handleExplicit.cacheKey)
        assertNotEquals(
            "URL-derived key must differ from the explicit one",
            "mykey", handleUrlDerived.cacheKey,
        )

        val explicitEvents = CopyOnWriteArrayList<CacheEvent>()
        val urlEvents = CopyOnWriteArrayList<CacheEvent>()
        // `Handle.on` now returns the unsubscribe lambda directly -
        // mirrors the JS `const off = handle.on(...)` shape so the
        // cleanup pattern is identical across platforms.
        val off1 = handleExplicit.on(EventType.CACHE_STORED) { explicitEvents += it }
        val off2 = handleUrlDerived.on(EventType.CACHE_STORED) { urlEvents += it }

        try {
            cache.put(url, data = byteArrayOf(1, 2, 3),
                      options = PutOptions(cacheKey = "mykey"))
            // Tiny pause for the JNI thread to deliver the event.
            Thread.sleep(50)

            assertEquals(1, explicitEvents.size)
            assertEquals("mykey", explicitEvents[0].cacheKey)
            assertEquals(
                "URL-derived Handle wrongly received the explicit-key event",
                0, urlEvents.size,
            )
        } finally {
            off1()
            off2()
        }
    }

    // ─── Handle.on per-key fan-out ───────────────────────────────────────

    @Test
    fun handleOn_receivesPerKeyEvents() = runBlocking {
        val cache = makeCache()
        val url = "https://example.com/handle.bin"
        val handle = cache.handle(url)

        val latch = CountDownLatch(1)
        val received = CopyOnWriteArrayList<CacheEvent>()
        val off = handle.on(EventType.CACHE_STORED) {
            received += it
            latch.countDown()
        }

        try {
            cache.put(url, data = ByteArray(1024) { 0xAB.toByte() })
            assertTrue("CACHE_STORED never arrived", latch.await(5, TimeUnit.SECONDS))
            assertEquals(1, received.size)
            assertEquals(handle.cacheKey, received[0].cacheKey)
        } finally {
            off()
        }
    }

    @Test
    fun handleOn_doesNotReceiveEventsForOtherKeys() = runBlocking {
        val cache = makeCache()
        val urlA = "https://example.com/a"
        val urlB = "https://example.com/b"
        val handleA = cache.handle(urlA)

        val aEvents = CopyOnWriteArrayList<CacheEvent>()
        val off = handleA.on(EventType.CACHE_STORED) { aEvents += it }

        try {
            cache.put(urlA, data = byteArrayOf(1))
            cache.put(urlB, data = byteArrayOf(2))
            Thread.sleep(50)

            assertEquals(1, aEvents.size)
            assertEquals(handleA.cacheKey, aEvents[0].cacheKey)
        } finally {
            off()
        }
    }

    @Test
    fun handleOff_stopsEventDelivery() = runBlocking {
        val cache = makeCache()
        val url = "https://example.com/unsub.bin"
        val handle = cache.handle(url)

        val received = CopyOnWriteArrayList<CacheEvent>()
        val off = handle.on(EventType.CACHE_STORED) { received += it }

        cache.put(url, data = byteArrayOf(1))
        Thread.sleep(50)
        assertEquals(1, received.size)

        off()
        cache.put(url, data = byteArrayOf(2))
        Thread.sleep(50)
        assertEquals("Cancelled listener still fired", 1, received.size)
    }

    // ─── Handle.once async one-shot ──────────────────────────────────────

    @Test
    fun handleOnce_resolvesWithFirstMatchingEvent() = runBlocking {
        val cache = makeCache()
        val url = "https://example.com/once.bin"
        val handle = cache.handle(url)

        // Drive the `put` from a sibling coroutine so the suspending
        // `once()` is already parked on the listener when the event
        // fires. `coroutineScope` keeps both children inside the same
        // structured-concurrency boundary.
        val event = coroutineScope {
            val deferred = async {
                handle.once(EventType.CACHE_STORED, timeoutMs = 5_000)
            }
            launch {
                delay(50)
                cache.put(url, data = byteArrayOf(1, 2, 3))
            }
            deferred.await()
        }

        assertEquals(EventType.CACHE_STORED, event.type)
        assertEquals(handle.cacheKey, event.cacheKey)
    }

    // ─── hasListenersFor gate ────────────────────────────────────────────

    @Test
    fun hasListenersFor_reflectsBothTiers() = runBlocking {
        val cache = makeCache()
        val cacheKey = cache.cacheKey("https://example.com/has.bin")

        assertFalse(cache.hasListeners(cacheKey, EventType.DOWNLOAD_PROGRESS))

        val perCacheKeyId = cache.onForCacheKey(cacheKey, EventType.DOWNLOAD_PROGRESS,
            object : dev.mediacache.KeyedEventCallback {
                override fun onEvent(
                    type: Int, cacheKey: String, sizeBytes: Long, percent: Double,
                    bytesReceived: Long, totalBytes: Long
                ) {}
            })
        assertTrue(cache.hasListeners(cacheKey, EventType.DOWNLOAD_PROGRESS))
        cache.removeEventListener(perCacheKeyId)
        assertFalse(cache.hasListeners(cacheKey, EventType.DOWNLOAD_PROGRESS))

        // Cache-level listener wins for any key.
        val cacheLevelId = cache.on(EventType.DOWNLOAD_PROGRESS,
            object : dev.mediacache.EventCallback {
                override fun onEvent(type: Int, cacheKey: String, sizeBytes: Long, percent: Double) {}
            })
        assertTrue(cache.hasListeners(cacheKey, EventType.DOWNLOAD_PROGRESS))
        assertTrue(cache.hasListeners("anything-else", EventType.DOWNLOAD_PROGRESS))
        cache.removeEventListener(cacheLevelId)
    }

    // ─── Throttling - SubscribeOptions ───────────────────────────────────
    //
    // The throttle / `SubscribeOptions` suite lives in the SDK's own
    // instrumented tests
    // (`media-cache-android/src/androidTest/java/dev/mediacache/
    //   HandleThrottleInstrumentedTest.kt`) so it runs via
    // `make e2e-native-android` against the same `MockWebServer`-based
    // harness as the rest of the SDK suite - keeps the demo-app
    // androidTest target focused on prefab / plugin / Handle-routing
    // contracts and avoids re-uploading the test APK just to exercise
    // a pure-SDK feature.

    // ─── helpers ─────────────────────────────────────────────────────────

    private fun makeCache(): MediaCache {
        val root = File(
            InstrumentationRegistry.getInstrumentation().targetContext.cacheDir,
            "media-cache-handle-tests-${UUID.randomUUID()}",
        )
        root.mkdirs()
        val cache = MediaCache(
            CacheConfig(
                basePath = root.absolutePath,
                maxSizeBytes = 50L * 1024 * 1024,
                ttl = null,
            ),
        )
        caches += cache to root
        return cache
    }
}
