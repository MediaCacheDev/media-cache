package dev.mediacache

import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File
import java.util.concurrent.ConcurrentLinkedQueue
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/**
 * Instrumented tests for the native → Kotlin logging bridge (design §6, §10).
 *
 * The unit suite covers the Kotlin facade in isolation; this is the half that
 * needs a device, because the thing being tested is records crossing JNI from
 * C++ threads into a Kotlin lambda — the attach, the marshalling, the level
 * gate, and the lifetime of the global refs at teardown.
 */
@RunWith(AndroidJUnit4::class)
class LoggingInstrumentedTest {

    private class Recorder : MediaCacheLogger {
        data class Record(val level: LogLevel, val event: String, val context: Map<String, Any?>)

        val records = ConcurrentLinkedQueue<Record>()
        @Volatile var latch = CountDownLatch(1)

        override fun log(level: LogLevel, event: String, context: Map<String, Any?>) {
            records.add(Record(level, event, context))
            latch.countDown()
        }

        fun await(event: String, timeoutMs: Long = 5_000): Record? {
            val deadline = System.currentTimeMillis() + timeoutMs
            while (System.currentTimeMillis() < deadline) {
                records.find { it.event == event }?.let { return it }
                Thread.sleep(25)
            }
            return null
        }

        fun find(event: String): Record? = records.find { it.event == event }
    }

    private lateinit var basePath: String
    private var cache: MediaCache? = null

    @Before
    fun setUp() {
        val ctx = InstrumentationRegistry.getInstrumentation().targetContext
        basePath = File(ctx.cacheDir, "test_logging_${System.nanoTime()}").absolutePath
        File(basePath).mkdirs()
    }

    @After
    fun tearDown() {
        cache?.destroy()
        cache = null
        File(basePath).deleteRecursively()
    }

    private fun cacheWith(
        recorder: Recorder?,
        level: LogLevel = LogLevel.DEBUG,
        forwardTrace: Boolean = false,
    ): MediaCache = MediaCache(
        CacheConfig(
            basePath = basePath,
            logLevel = level,
            logger = recorder,
            forwardTrace = forwardTrace,
        )
    ).also { cache = it }

    @Test
    fun nativeLifecycleRecordsReachTheKotlinLogger() {
        val recorder = Recorder()
        val created = cacheWith(recorder)

        // The sink is installed before construction, so the record describing
        // construction itself is not lost — which is exactly the record that
        // matters when a config is rejected.
        val record = recorder.await(LogEvents.LIFECYCLE_CREATED)
        assertNotNull("lifecycle.created should cross the bridge", record)
        assertEquals(LogLevel.INFO, record!!.level)
        assertEquals(basePath, record.context[LogFields.BASE_PATH])

        created.destroy()
        cache = null
        assertNotNull(
            "lifecycle.destroyed should arrive before the bridge is freed",
            recorder.await(LogEvents.LIFECYCLE_DESTROYED),
        )
    }

    @Test
    fun typedFieldsSurviveTheCrossing() {
        val recorder = Recorder()
        cacheWith(recorder)

        val record = recorder.await(LogEvents.LIFECYCLE_CREATED)!!
        // Marshalling is per-type, so a string arriving as a String is not
        // evidence that a long arrives as a Long.
        assertTrue(record.context[LogFields.BASE_PATH] is String)
        assertTrue(
            "maxSizeBytes should arrive as a boxed long, not a string",
            record.context[LogFields.MAX_SIZE_BYTES] is Long,
        )
        assertTrue("every record carries its origin thread", record.context[LogFields.THREAD] is String)
    }

    @Test
    fun theLevelGateIsHonouredNativeSide() {
        val recorder = Recorder()
        cacheWith(recorder, level = LogLevel.ERROR)

        Thread.sleep(500)
        // lifecycle.created is info; at error nothing should have been built,
        // marshalled or delivered.
        assertNull(recorder.find(LogEvents.LIFECYCLE_CREATED))
    }

    @Test
    fun traceStaysOffTheBridgeUnlessAskedFor() {
        val recorder = Recorder()
        val instance = cacheWith(recorder, level = LogLevel.TRACE)

        try {
            instance.getBlocking("https://example.invalid/never-resolves.bin")
        } catch (_: Throwable) {
            // The request is expected to fail; what is under test is what was
            // logged on the way, not the result.
        }

        // Trace records go to logcat instead of the bridge, so nothing at trace
        // should appear here even with the level turned all the way up.
        assertTrue(
            "trace must not cross the bridge by default",
            recorder.records.none { it.level == LogLevel.TRACE },
        )
    }

    @Test
    fun aThrowingLoggerDoesNotBreakTheCache() {
        var calls = 0
        val exploding = MediaCacheLogger { _, _, _ ->
            calls++
            throw IllegalStateException("sink is broken")
        }
        val instance = MediaCache(
            CacheConfig(basePath = basePath, logLevel = LogLevel.DEBUG, logger = exploding)
        ).also { cache = it }

        // The exception must be cleared native-side; if it were left pending,
        // the next JNI call on this thread would fail in an unrelated place.
        assertEquals(0L, instance.stats().totalSizeBytes)
        assertTrue("the logger should have been called at least once", calls > 0)
    }

    @Test
    fun urlsAreRedactedBeforeTheyReachTheSink() {
        val recorder = Recorder()
        val instance = cacheWith(recorder, level = LogLevel.DEBUG)

        val signed = "https://cdn.example.invalid/v/a.mp4?X-Amz-Signature=deadbeef"
        try {
            instance.getBlocking(signed)
        } catch (_: Throwable) {
            // Expected: the host does not resolve.
        }

        // Redaction happens in the core, before the callback, so no sink — ours
        // or a host's — can ever see the signature.
        val leaked = recorder.records.flatMap { record ->
            record.context.entries
                .filter { (_, value) -> value is String && value.contains("deadbeef") }
                .map { (key, value) -> "${record.event}.$key=$value" }
        }
        assertTrue("a signature reached the sink: $leaked", leaked.isEmpty())
    }

    @Test
    fun installingNoLoggerIsSafeAndSilent() {
        // Null logger means the core writes to logcat itself and never touches
        // the JVM; the interesting property is that create/destroy still work
        // with no bridge registered at all.
        val instance = cacheWith(null, level = LogLevel.DEBUG)
        assertEquals(0L, instance.stats().totalSizeBytes)
        instance.destroy()
        cache = null
    }
}
