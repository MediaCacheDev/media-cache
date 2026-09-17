package dev.mediacache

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
 * Sibling suites (kept in lockstep - a contract change here flags
 * cross-platform):
 *   • iOS Swift: `MediaCacheKit/.../MediaCacheTests.swift`
 *                (`testProgressThrottle_*`,
 *                 `testTerminalEventsBypassThrottle`)
 *   • Flutter:   `examples/flutter/integration_test/handle_test.dart`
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

    // ─── everyMs - time-based gate ──────────────────────────────────────

    /**
     * `everyMs = 100` against a paced 32 KiB download (8 chunks at
     * 50 ms intervals ≈ 400 ms total) MUST cap the rate of
     * `DOWNLOAD_PROGRESS` deliveries. The leading edge fires
     * immediately; every subsequent delivery must be ≥ `everyMs`
     * apart.
     *
     * Body sizes / throttle rates are sized to keep the whole download
     * under ~500 ms - enough chunks to exercise the throttle wrapper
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

    // ─── deltaPercent - percent-jump gate ───────────────────────────────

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

    // ─── deltaBytes - byte-jump gate ────────────────────────────────────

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
     * event - consumers rendering a progress bar would otherwise miss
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
                    "throttle - terminal-bypass rule is broken",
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
     * - which made it impossible to throttle them and diverged from
     * the Swift / JS contract. After the harmonisation the
     * terminal-bypass list is just `DOWNLOAD_COMPLETED / FAILED /
     * CANCELLED`, so an absurd `everyMs` MUST collapse rapid
     * `CACHE_STORED` emissions down to (at most) the leading edge.
     *
     * Driven via `cache.put()` so the test stays hermetic - no HTTP.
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
                    "5 s - JNI event bridge likely broken (this is NOT a " +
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

    // ─── Subscription-driven producer cadence (retune / relax) ──────────
    //
    // The cases above prove a *subscription* filters its own view. The two
    // below prove the *native producer* itself retunes: a coarse cache-wide
    // default (10 s) is tightened by a fine `handle.on(everyMs)` subscription,
    // and the effect is visible to a RAW sibling listener that requested no
    // cadence of its own - so the extra ticks can only come from the source
    // emit rate, not consumer-side filtering. Exercised through the full
    // Kotlin facade → JNI → native `DownloadManager` bridge.
    //
    // Sibling suites: C++ `test_download_progress.cpp` (PerKeyCadence_* /
    // ClearCadence_*), iOS `MediaCacheTests.swift`
    // (`testProgressCadence_*`), JS `progress-cadence-e2e.test.ts`.

    /**
     * A fine per-key `everyMs` retunes the native producer finer; a raw
     * unthrottled sibling on the same key sees ~one tick per chunk, where
     * the coarse 10 s default alone would yield only leading + terminal.
     */
    @Test
    fun handleCadence_fineSubscriberRetunesNativeProducer() = runBlocking {
        val body = ByteArray(64 * 1024) { (it and 0xFF).toByte() }
        server.enqueue(
            MockResponse()
                .setHeader("Content-Length", body.size.toString())
                .setBody(Buffer().apply { write(body) })
                .throttleBody(4 * 1024L, 30L, TimeUnit.MILLISECONDS),
        )

        val cache = makeCoarseCache()
        val handle = cache.get(server.url("/cadence-fine.bin").toString())

        // Raw sibling: no options ⇒ no throttle AND no cadence request - a
        // pure window onto the producer's emit rate.
        val raw = CopyOnWriteArrayList<Long>()
        val offRaw = handle.on(MediaCache.EventType.DOWNLOAD_PROGRESS) {
            raw += it.bytesReceived
        }
        // Fine subscriber on the same key retunes the producer to ~1 ms.
        val offFine = handle.on(
            MediaCache.EventType.DOWNLOAD_PROGRESS,
            SubscribeOptions(everyMs = 1L),
        ) { }

        try {
            handle.await()
            Thread.sleep(50)
        } finally {
            offFine()
            offRaw()
        }

        assertTrue(
            "fine everyMs should retune the native producer so the raw " +
                "sibling sees per-chunk ticks (got ${raw.size})",
            raw.size >= 6,
        )
        assertTrue(
            "terminal tick must carry the final byte count (got ${raw.lastOrNull()})",
            raw.lastOrNull() == body.size.toLong(),
        )
    }

    /**
     * Once the fine subscriber unsubscribes, the native producer relaxes
     * back to the coarse default: a fresh download observed only by a raw
     * sibling collapses to leading + terminal again.
     */
    @Test
    fun handleCadence_relaxesToDefaultAfterFineSubscriberLeaves() = runBlocking {
        val cache = makeCoarseCache()

        // Phase 1 - fine subscriber live during the first download.
        val body1 = ByteArray(64 * 1024) { (it and 0xFF).toByte() }
        server.enqueue(
            MockResponse()
                .setHeader("Content-Length", body1.size.toString())
                .setBody(Buffer().apply { write(body1) })
                .throttleBody(4 * 1024L, 30L, TimeUnit.MILLISECONDS),
        )
        val h1 = cache.get(server.url("/cadence-relax-1.bin").toString())
        val fine = CopyOnWriteArrayList<Long>()
        val offFine = h1.on(
            MediaCache.EventType.DOWNLOAD_PROGRESS,
            SubscribeOptions(everyMs = 1L),
        ) { fine += it.bytesReceived }
        h1.await()
        Thread.sleep(50)
        offFine() // fine observer leaves → its cadence request is withdrawn
        assertTrue(
            "sanity: the fine subscriber saw per-chunk ticks in phase 1 " +
                "(got ${fine.size})",
            fine.size >= 6,
        )

        // Phase 2 - fresh key, only a raw observer. Producer has relaxed.
        val body2 = ByteArray(64 * 1024) { (it and 0xFF).toByte() }
        server.enqueue(
            MockResponse()
                .setHeader("Content-Length", body2.size.toString())
                .setBody(Buffer().apply { write(body2) })
                .throttleBody(4 * 1024L, 30L, TimeUnit.MILLISECONDS),
        )
        val h2 = cache.get(server.url("/cadence-relax-2.bin").toString())
        val raw = CopyOnWriteArrayList<Long>()
        val offRaw = h2.on(MediaCache.EventType.DOWNLOAD_PROGRESS) {
            raw += it.bytesReceived
        }

        try {
            h2.await()
            Thread.sleep(50)
        } finally {
            offRaw()
        }

        assertTrue(
            "after the fine subscriber left, the producer must relax to the " +
                "10 s default (got ${raw.size})",
            raw.size <= 4,
        )
        assertTrue(raw.lastOrNull() == body2.size.toLong())
    }

    // ─── helpers ────────────────────────────────────────────────────────

    private fun makeCache(): MediaCache = makeCache(downloadProgressIntervalMs = 100)

    /** Coarse producer default (10 s) so a fine subscriber can tighten it. */
    private fun makeCoarseCache(): MediaCache =
        makeCache(downloadProgressIntervalMs = 10_000)

    private fun makeCache(downloadProgressIntervalMs: Int): MediaCache {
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
                downloadProgressIntervalMs = downloadProgressIntervalMs,
            ),
        )
        caches += cache to root
        return cache
    }
}
