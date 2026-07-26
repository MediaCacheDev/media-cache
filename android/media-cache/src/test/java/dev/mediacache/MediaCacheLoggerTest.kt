package dev.mediacache

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/**
 * Unit tests for the Kotlin logging facade (design §6, §9).
 *
 * Robolectric only because the fallback paths touch `android.util.Log`; nothing
 * here needs a device or the native library. Assertions are on `(level, event,
 * fields)` and never on message text, so wording stays free to change.
 */
@RunWith(RobolectricTestRunner::class)
class MediaCacheLoggerTest {

    private class Recorder : MediaCacheLogger {
        data class Record(val level: LogLevel, val event: String, val context: Map<String, Any?>)

        val records = mutableListOf<Record>()

        override fun log(level: LogLevel, event: String, context: Map<String, Any?>) {
            synchronized(records) { records.add(Record(level, event, context)) }
        }

        fun find(event: String): Record? = synchronized(records) { records.find { it.event == event } }
    }

    @Test
    fun `records at or above the level reach the sink`() {
        val recorder = Recorder()
        val log = MediaCacheLog(recorder, LogLevel.WARN)

        log.trace(LogEvents.DOWNLOAD_PROGRESS)
        log.debug(LogEvents.CACHE_HIT)
        log.info(LogEvents.LIFECYCLE_CREATED)
        log.warn(LogEvents.DOWNLOAD_FAILED)
        log.error(LogEvents.LISTENER_THREW)

        assertEquals(
            listOf(LogEvents.DOWNLOAD_FAILED, LogEvents.LISTENER_THREW),
            recorder.records.map { it.event },
        )
    }

    @Test
    fun `a disabled level never builds its context`() {
        val recorder = Recorder()
        val log = MediaCacheLog(recorder, LogLevel.WARN)
        var built = 0

        // The whole point of the lambda: at warn, a trace call site in the read
        // loop must cost a comparison, not a map.
        log.trace(LogEvents.DOWNLOAD_PROGRESS) {
            built++
            mapOf(LogFields.BYTES to 1L)
        }
        assertEquals(0, built)

        log.warn(LogEvents.DOWNLOAD_FAILED) {
            built++
            mapOf(LogFields.BYTES to 1L)
        }
        assertEquals(1, built)
    }

    @Test
    fun `silent emits nothing at all`() {
        val recorder = Recorder()
        val log = MediaCacheLog(recorder, LogLevel.SILENT)

        log.error(LogEvents.LISTENER_THREW)

        assertTrue(recorder.records.isEmpty())
    }

    @Test
    fun `bound fields ride on every record`() {
        val recorder = Recorder()
        val log = MediaCacheLog(recorder, LogLevel.DEBUG)
            .with(LogFields.SESSION_ID to "s-1")

        log.debug(LogEvents.VIDEO_READ_STALLED) { mapOf(LogFields.RANGE_START to 4096L) }

        val record = recorder.find(LogEvents.VIDEO_READ_STALLED)!!
        assertEquals("s-1", record.context[LogFields.SESSION_ID])
        assertEquals(4096L, record.context[LogFields.RANGE_START])
    }

    @Test
    fun `a throwing sink does not take the caller with it`() {
        val log = MediaCacheLog(
            { _, _, _ -> throw IllegalStateException("sink is broken") },
            LogLevel.DEBUG,
        )

        // A logger that throws must not abort the playback thread that logged.
        log.warn(LogEvents.DOWNLOAD_FAILED)
    }

    @Test
    fun `signed urls lose their signature before the sink`() {
        val recorder = Recorder()
        val log = MediaCacheLog(recorder, LogLevel.DEBUG)

        log.warn(LogEvents.DOWNLOAD_FAILED) {
            mapOf(
                LogFields.URL to
                    "https://cdn.example.com/v/a.mp4?X-Amz-Signature=deadbeef&X-Amz-Expires=900",
                LogFields.CACHE_KEY to "video?id=7",
            )
        }

        val record = recorder.find(LogEvents.DOWNLOAD_FAILED)!!
        assertEquals("https://cdn.example.com/v/a.mp4?…", record.context[LogFields.URL])
        // Keyed off the field name, not the content: an app-authored cache key
        // may legitimately contain a query string.
        assertEquals("video?id=7", record.context[LogFields.CACHE_KEY])
    }

    @Test
    fun `a signed url used as a cache key is redacted too`() {
        val recorder = Recorder()
        val log = MediaCacheLog(recorder, LogLevel.DEBUG)

        // The default cache key is the request URL, so a rule that only looked
        // at field names would leak the signature on the first signed request.
        log.warn(LogEvents.DOWNLOAD_FAILED) {
            mapOf(LogFields.CACHE_KEY to "https://cdn.example.com/a.mp4?X-Amz-Signature=deadbeef")
        }

        assertEquals(
            "https://cdn.example.com/a.mp4?…",
            recorder.find(LogEvents.DOWNLOAD_FAILED)!!.context[LogFields.CACHE_KEY],
        )
    }

    @Test
    fun `credentials in userinfo go too`() {
        assertEquals(
            "https://cdn.example.com/v/a.mp4",
            MediaCacheRedaction.redactUrl("https://user:hunter2@cdn.example.com/v/a.mp4"),
        )
    }

    @Test
    fun `a record with nothing to redact is passed through untouched`() {
        val context = mapOf(LogFields.URL to "https://cdn.example.com/a.mp4")
        assertSame(context, MediaCacheRedaction.apply(context))
    }

    @Test
    fun `serialized hands records to one thread at a time`() {
        val executor = Executors.newSingleThreadExecutor()
        val seen = mutableListOf<String>()
        val done = CountDownLatch(50)
        val sink = MediaCacheLogger { _, event, _ ->
            seen.add(event)  // Unsynchronised on purpose: the wrapper is the lock.
            done.countDown()
        }.serialized(executor)

        val threads = (0 until 5).map { t ->
            Thread {
                repeat(10) { i -> sink.log(LogLevel.WARN, "e-$t-$i", emptyMap()) }
            }.apply { start() }
        }
        threads.forEach { it.join() }

        assertTrue(done.await(5, TimeUnit.SECONDS))
        executor.shutdown()
        assertEquals(50, seen.size)
        assertEquals(50, seen.toSet().size)
    }

    @Test
    fun `levels map onto native values in both directions`() {
        // The int is the wire format shared with C++, so a drift here would show
        // up as records arriving at the wrong severity rather than as a failure.
        for (level in LogLevel.entries) {
            assertEquals(level, LogLevel.fromValue(level.value))
        }
        assertNull(LogLevel.fromValue(37))
    }

    @Test
    fun `the default config is quiet but not silent`() {
        val config = CacheConfig(basePath = "/tmp/mediacache-test")

        assertEquals(LogLevel.WARN, config.logLevel)
        assertNull(config.logger)
        // Trace forwarding stays off on every platform, deliberately: a
        // platform-divergent default would be a support trap.
        assertFalse(config.forwardTrace)
        assertTrue(config.redactUrls)
    }
}
