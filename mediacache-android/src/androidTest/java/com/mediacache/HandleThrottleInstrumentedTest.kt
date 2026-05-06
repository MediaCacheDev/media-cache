package com.mediacache

import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.runBlocking
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okio.Buffer
import org.junit.After
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File
import java.util.UUID
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/**
 * Instrumented coverage for [Handle.on] [SubscribeOptions]-driven
 * throttling. Drives real `DOWNLOAD_PROGRESS` events from the C++
 * `DownloadManager` via [MockWebServer.throttleBody], so this is the
 * single source of truth that the Kotlin throttle wrapper actually
 * coalesces emissions on a live download.
 *
 * Sibling suites (kept in lockstep — a contract change here flags
 * cross-platform):
 *   • iOS Swift: `MediaCacheKit/.../MediaCacheTests.swift`
 *                (`testProgressThrottle_*`,
 *                 `testTerminalEventsBypassThrottle`)
 *   • Flutter:   `test-app-flutter/integration_test/handle_test.dart`
 *                (`every:200 caps the rate of progress deliveries`)
 *   • JS:        `packages/media-cache/e2e/handle-events.spec.ts`
 *                (`every: ms coalesces rapid progress emissions`,
 *                 `terminal events bypass throttle`)
 *
 * The cross-binding `SubscribeOptions` field names are now identical
 * (`everyMs`, `deltaPercent`, `deltaBytes`, `leading`, `trailing`),
 * so the same harness shape is used on all four bindings.
 */
@RunWith(AndroidJUnit4::class)
class HandleThrottleInstrumentedTest {

    private lateinit var server: MockWebServer
    private val caches = mutableListOf<Pair<MediaCache, File>>()

    @Before
    fun setUp() {
        server = MockWebServer().apply { start() }
    }

    @After
    fun tearDown() {
        caches.forEach { (cache, root) ->
            runCatching { cache.destroy() }
            runCatching { root.deleteRecursively() }
        }
        caches.clear()
        server.shutdown()
    }

    // ─── everyMs — time-based gate ──────────────────────────────────────

    /**
     * `everyMs = 100` against a paced 32 KiB download (8 chunks at
     * 50 ms intervals ≈ 400 ms total) MUST cap the rate of
     * `DOWNLOAD_PROGRESS` deliveries. The leading edge fires
     * immediately; every subsequent delivery must be ≥ `everyMs`
     * apart.
     *
     * Body sizes / throttle rates are sized to keep the whole download
     * under ~500 ms — enough chunks to exercise the throttle wrapper
     * meaningfully, but quick enough not to bloat the suite. Earlier
     * iterations used 256 KiB at 32 KiB/s (~8 s each) which made the
     * SDK androidTest run unusably slow on the emulator.
     */
    @Test
    fun handleOnThrottle_everyMs_capsProgressRate() = runBlocking {
        val body = ByteArray(32 * 1024) { (it and 0xFF).toByte() }
        server.enqueue(
            MockResponse()
                .setHeader("Content-Length", body.size.toString())
                .setBody(Buffer().apply { write(body) })
                .throttleBody(4 * 1024L, 50L, TimeUnit.MILLISECONDS),
        )

        val cache = makeCache()
        val handle = cache.get(server.url("/throttle-every.bin").toString())

        val timestamps = CopyOnWriteArrayList<Long>()
        val off = handle.on(
            MediaCache.EventType.DOWNLOAD_PROGRESS,
            SubscribeOptions(everyMs = 100L),
        ) { timestamps += System.currentTimeMillis() }

        try {
            handle.await()
            // Drain any post-await ticks before snapshotting timestamps.
            Thread.sleep(30)
        } finally {
            off()
        }

        assertTrue(
            "expected at least one progress delivery (leading edge always fires)",
            timestamps.isNotEmpty(),
        )
        // Hard contract: every successive delivery must be ≥ everyMs
        // apart. 5 ms slack absorbs millisecond scheduler jitter.
        for (i in 1 until timestamps.size) {
            val gap = timestamps[i] - timestamps[i - 1]
            assertTrue(
                "successive progress gap=${gap}ms violates everyMs=100 " +
                    "(timestamps=$timestamps)",
                gap >= 95L,
            )
        }
    }

    // ─── deltaPercent — percent-jump gate ───────────────────────────────

    /**
     * `deltaPercent = 50` with `everyMs` blocked (60 s window over a
     * sub-second download) and `leading = false` MUST gate every
     * non-terminal delivery on a ≥ 50 pct jump in `event.percent`.
     */
    @Test
    fun handleOnThrottle_deltaPercent_lets50PctJumpsThrough() = runBlocking {
        val body = ByteArray(32 * 1024) { (it and 0xFF).toByte() }
        server.enqueue(
            MockResponse()
                .setHeader("Content-Length", body.size.toString())
                .setBody(Buffer().apply { write(body) })
                .throttleBody(4 * 1024L, 50L, TimeUnit.MILLISECONDS),
        )

        val cache = makeCache()
        val handle = cache.get(server.url("/throttle-delta-pct.bin").toString())

        val percents = CopyOnWriteArrayList<Double>()
        val off = handle.on(
            MediaCache.EventType.DOWNLOAD_PROGRESS,
            SubscribeOptions(
                everyMs = 60_000L,
                deltaPercent = 50.0,
                leading = false,
            ),
        ) { event -> percents += event.percent }

        try {
            handle.await()
            Thread.sleep(30)
        } finally {
            off()
        }

        for (i in 1 until percents.size) {
            val jump = kotlin.math.abs(percents[i] - percents[i - 1])
            assertTrue(
                "successive percent delta=$jump violates deltaPercent=50 " +
                    "(percents=$percents)",
                jump >= 50.0 - 1e-9,
            )
        }
    }

    // ─── deltaBytes — byte-jump gate ────────────────────────────────────

    /**
     * `deltaBytes = 16384` with `everyMs` blocked and `leading = false`
     * MUST gate every non-terminal delivery on a ≥ 16 KiB jump in
     * `event.bytesReceived`.
     */
    @Test
    fun handleOnThrottle_deltaBytes_lets16KbJumpsThrough() = runBlocking {
        val body = ByteArray(32 * 1024) { (it and 0xFF).toByte() }
        server.enqueue(
            MockResponse()
                .setHeader("Content-Length", body.size.toString())
                .setBody(Buffer().apply { write(body) })
                .throttleBody(4 * 1024L, 50L, TimeUnit.MILLISECONDS),
        )

        val cache = makeCache()
        val handle = cache.get(server.url("/throttle-delta-bytes.bin").toString())

        val bytes = CopyOnWriteArrayList<Long>()
        val off = handle.on(
            MediaCache.EventType.DOWNLOAD_PROGRESS,
            SubscribeOptions(
                everyMs = 60_000L,
                deltaBytes = 16L * 1024,
                leading = false,
            ),
        ) { event -> bytes += event.bytesReceived }

        try {
            handle.await()
            Thread.sleep(30)
        } finally {
            off()
        }

        for (i in 1 until bytes.size) {
            val jump = kotlin.math.abs(bytes[i] - bytes[i - 1])
            assertTrue(
                "successive bytes delta=$jump violates deltaBytes=16384 " +
                    "(bytes=$bytes)",
                jump >= 16L * 1024,
            )
        }
    }

    // ─── Terminal-event bypass ──────────────────────────────────────────

    /**
     * An absurd `everyMs` MUST NOT swallow a `DOWNLOAD_COMPLETED`
     * event — consumers rendering a progress bar would otherwise miss
     * the final tick. Mirrors iOS `testTerminalEventsBypassThrottle`
     * and the JS `terminal events bypass throttle` Playwright case.
     */
    @Test
    fun handleOnThrottle_terminalDownloadEventsBypassEveryMs() = runBlocking {
        val body = ByteArray(8 * 1024) { 0x42.toByte() }
        server.enqueue(
            MockResponse()
                .setHeader("Content-Length", body.size.toString())
                .setBody(Buffer().apply { write(body) }),
        )

        val cache = makeCache()
        val handle = cache.get(server.url("/terminal.bin").toString())

        val completed = CountDownLatch(1)
        val off = handle.on(
            MediaCache.EventType.DOWNLOAD_COMPLETED,
            SubscribeOptions(everyMs = 60_000L),
        ) { completed.countDown() }

        try {
            handle.await()
            assertTrue(
                "DOWNLOAD_COMPLETED was swallowed by an absurd everyMs " +
                    "throttle — terminal-bypass rule is broken",
                completed.await(5, TimeUnit.SECONDS),
            )
        } finally {
            off()
        }
    }

    // ─── Regression: CACHE_STORED / CACHE_HIT are throttle-able ─────────

    /**
     * Pre-harmonisation, the Kotlin throttle wrapper lumped
     * `CACHE_STORED` and `CACHE_HIT` into the terminal-bypass list
     * — which made it impossible to throttle them and diverged from
     * the Swift / JS contract. After the harmonisation the
     * terminal-bypass list is just `DOWNLOAD_COMPLETED / FAILED /
     * CANCELLED`, so an absurd `everyMs` MUST collapse rapid
     * `CACHE_STORED` emissions down to (at most) the leading edge.
     *
     * Driven via `cache.put()` so the test stays hermetic — no HTTP.
     */
    @Test
    fun handleOnThrottle_cacheStoredIsThrottleable() = runBlocking {
        val cache = makeCache()
        val url = "https://example.com/throttle-cache-stored.bin"
        val handle = cache.handle(url)

        // Latch on the first delivery: the JNI event bridge dispatches
        // `CACHE_STORED` from the engine thread to the JVM listener
        // asynchronously, and on a stressed emulator (after the rest
        // of the SDK androidTest suite has run) that hop can take
        // hundreds of milliseconds. Sleeping for a fixed window after
        // `cache.put(...)` flakes; awaiting the leading-edge delivery
        // is the deterministic thing to do.
        val firstDelivery = CountDownLatch(1)
        val deliveries = CopyOnWriteArrayList<CacheEvent>()
        val off = handle.on(
            MediaCache.EventType.CACHE_STORED,
            SubscribeOptions(everyMs = 60_000L),
        ) {
            deliveries += it
            firstDelivery.countDown()
        }

        try {
            // Five rapid puts under the same key → five `CACHE_STORED`
            // emissions from the engine. A 1-minute throttle window
            // should collapse all but the leading edge.
            repeat(5) { i ->
                cache.put(url, data = ByteArray(8) { i.toByte() })
                Thread.sleep(20)
            }
            assertTrue(
                "CACHE_STORED leading-edge delivery never arrived within " +
                    "5 s — JNI event bridge likely broken (this is NOT a " +
                    "throttle assertion; firstDelivery.countDown() runs " +
                    "before the throttle gate is consulted)",
                firstDelivery.await(5, TimeUnit.SECONDS),
            )
            // Drain any trailing emissions that arrived after the latch
            // tripped. 100 ms is empirically enough on the slowest CI
            // emulators we've seen; if a future regression slips a
            // trailing-edge delivery past the throttle this catches it.
            Thread.sleep(100)

            assertTrue(
                "everyMs=60_000 should swallow rapid CACHE_STORED puts " +
                    "(got ${deliveries.size}/5)",
                deliveries.size < 5,
            )
        } finally {
            off()
        }
    }

    // ─── helpers ────────────────────────────────────────────────────────

    private fun makeCache(): MediaCache {
        val root = File(
            InstrumentationRegistry.getInstrumentation().targetContext.cacheDir,
            "media-cache-handle-throttle-${UUID.randomUUID()}",
        )
        root.mkdirs()
        val cache = MediaCache(
            CacheConfig(
                basePath = root.absolutePath,
                maxSizeBytes = 50L * 1024 * 1024,
                defaultTTL = null,
            ),
        )
        caches += cache to root
        return cache
    }
}
