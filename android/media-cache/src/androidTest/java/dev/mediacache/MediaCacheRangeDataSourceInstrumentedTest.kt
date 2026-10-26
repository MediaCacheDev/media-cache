package dev.mediacache

import android.net.Uri
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import dev.mediacache.rangesource.RangeDataSource
import dev.mediacache.rangesource.RangeDataSources
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import okio.Buffer
import org.junit.After
import org.junit.Assert.*
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.InterruptedIOException
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference

@RunWith(AndroidJUnit4::class)
class MediaCacheRangeDataSourceInstrumentedTest {

    private lateinit var server: MockWebServer
    private lateinit var cache: MediaCache
    private lateinit var basePath: String
    private val requests = CopyOnWriteArrayList<RecordedRequest>()
    @Volatile private var stallBody = false
    @Volatile private var slowBody = false

    private val body = ByteArray(300 * 1024) { (it * 31 % 251).toByte() }

    @Before
    fun setUp() {
        server = MockWebServer()
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                requests += request
                val total = body.size
                val range = Regex("""bytes=(\d+)-(\d*)""").find(request.getHeader("Range") ?: "")
                val start = range?.groupValues?.get(1)?.toInt() ?: 0
                val end = range?.groupValues?.get(2)?.takeIf { it.isNotEmpty() }?.toInt()?.coerceAtMost(total - 1) ?: (total - 1)
                val response = MockResponse()
                    .setResponseCode(if (range != null) 206 else 200)
                    .setHeader("Accept-Ranges", "bytes")
                    .setBody(Buffer().write(body, start, end - start + 1))
                if (range != null) response.setHeader("Content-Range", "bytes $start-$end/$total")
                if (stallBody) response.throttleBody(1, 1, TimeUnit.SECONDS)
                if (slowBody) response.throttleBody(16 * 1024, 100, TimeUnit.MILLISECONDS)
                return response
            }
        }
        server.start()
        val ctx = InstrumentationRegistry.getInstrumentation().targetContext
        basePath = File(ctx.cacheDir, "test_rs_${System.nanoTime()}").absolutePath
        cache = MediaCache(CacheConfig(basePath = basePath, maxSizeBytes = 50L * 1024 * 1024))
    }

    @After
    fun tearDown() {
        server.shutdown()
        cache.destroy()
        File(basePath).deleteRecursively()
    }

    private fun url() = Uri.parse(server.url("/clip.webm").toString())

    private fun source(): RangeDataSource {
        assertTrue(cache.registerRangeDataSource())
        return RangeDataSources.get("mediacache").create()
    }

    private fun readToEnd(source: RangeDataSource): ByteArray {
        val out = ByteArrayOutputStream()
        val buf = ByteArray(64 * 1024)
        while (true) {
            val n = source.read(buf, 0, buf.size)
            if (n == -1) break
            assertTrue("read returned $n", n > 0)
            out.write(buf, 0, n)
        }
        return out.toByteArray()
    }

    @Test
    fun readsTheWholeFileWithItsSize() {
        val source = source()
        val info = source.open(url(), 0, emptyMap())
        assertEquals(body.size.toLong(), info.size)
        assertArrayEquals(body, readToEnd(source))
        source.close()
    }

    @Test
    fun readsFromAPosition() {
        val source = source()
        val position = 200_000L
        val info = source.open(url(), position, emptyMap())
        assertEquals(body.size.toLong(), info.size)
        assertArrayEquals(body.copyOfRange(position.toInt(), body.size), readToEnd(source))
        source.close()
    }

    @Test
    fun openingAtTheEndEndsAtOnce() {
        val source = source()
        source.open(url(), 0, emptyMap()).also { readToEnd(source) }
        source.open(url(), body.size.toLong(), emptyMap())
        assertEquals(-1, source.read(ByteArray(16), 0, 16))
        source.close()
    }

    @Test
    fun aSecondReadComesFromTheCache() {
        val source = source()
        source.open(url(), 0, emptyMap())
        readToEnd(source)
        source.close()
        val fetched = requests.size

        val again = RangeDataSources.get("mediacache").create()
        again.open(url(), 0, emptyMap())
        assertArrayEquals(body, readToEnd(again))
        again.close()
        assertEquals(fetched, requests.size)
    }

    @Test
    fun sendsThePlayersHeaders() {
        val source = source()
        source.open(url(), 0, mapOf("X-Player" to "alpha-video"))
        readToEnd(source)
        source.close()
        assertTrue(requests.any { it.getHeader("X-Player") == "alpha-video" })
    }

    @Test
    fun cancelFailsAWaitingRead() {
        stallBody = true
        val source = source()
        val failure = AtomicReference<Throwable?>()
        val reader = Thread {
            try {
                source.open(url(), 0, emptyMap())
                readToEnd(source)
            } catch (t: Throwable) {
                failure.set(t)
            }
        }
        reader.start()
        Thread.sleep(500)
        source.cancel()
        reader.join(15_000)
        assertFalse("the read is still waiting", reader.isAlive)
        assertTrue("got ${failure.get()}", failure.get() is InterruptedIOException)
        source.close()
    }

    // A remounted player opens its reader before the old one closes, and two views can
    // show one clip. The reader closing must leave the other's download running.
    @Test
    fun closingOneReaderLeavesAnotherReaderOfTheFileItsBytes() {
        slowBody = true
        val first = source()
        first.open(url(), 0, emptyMap())
        assertTrue(first.read(ByteArray(16 * 1024), 0, 16 * 1024) > 0)

        val position = 200_000
        val second = RangeDataSources.get("mediacache").create()
        val read = AtomicReference<ByteArray?>()
        val failure = AtomicReference<Throwable?>()
        val reader = Thread {
            try {
                second.open(url(), position.toLong(), emptyMap())
                read.set(readToEnd(second))
            } catch (t: Throwable) {
                failure.set(t)
            }
        }
        reader.start()
        Thread.sleep(300)
        first.close()

        reader.join(20_000)
        assertFalse("the second reader is still waiting for bytes", reader.isAlive)
        assertNull(failure.get())
        assertArrayEquals(body.copyOfRange(position, body.size), read.get())
        second.close()
    }

    @Test
    fun unregisterAndDestroyRemoveTheName() {
        assertTrue(cache.registerRangeDataSource("first"))
        assertTrue(cache.registerRangeDataSource("second"))
        cache.unregisterRangeDataSource("first")
        assertNull(RangeDataSources.get("first"))
        assertNotNull(RangeDataSources.get("second"))
        cache.destroy()
        assertNull(RangeDataSources.get("second"))
        cache = MediaCache(CacheConfig(basePath = basePath, maxSizeBytes = 50L * 1024 * 1024))
    }
}
