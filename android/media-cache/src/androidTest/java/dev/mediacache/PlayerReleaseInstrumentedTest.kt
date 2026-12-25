package dev.mediacache

import android.net.Uri
import androidx.media3.common.C
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.DataSpec
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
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
import java.io.IOException
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference

/**
 * Releasing a player while its loader threads are still fetching.
 *
 * ExoPlayer's release() doesn't wait for loader threads, so a player that
 * closes its data source factory on release can do so while a segment fetch is
 * running (MediaCacheDev/media_cache_video_player#1: a SIGSEGV when HLS players
 * are disposed while scrolling). Closing must never free native state under a
 * running call, and a closed factory must fail or do nothing from then on.
 */
@UnstableApi
@RunWith(AndroidJUnit4::class)
class PlayerReleaseInstrumentedTest {

    private lateinit var server: MockWebServer
    private lateinit var cache: MediaCache
    private lateinit var basePath: String

    private val segment = ByteArray(32 * 1024) { (it % 251).toByte() }
    private val playlist = "#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\nseg0.ts\n#EXT-X-ENDLIST\n"

    // Segment responses wait here until a test lets them go.
    @Volatile private var gate = CountDownLatch(0)
    private val segmentRequests = AtomicInteger(0)
    private val segmentStarted = CountDownLatch(1)

    @Before
    fun setUp() {
        server = MockWebServer()
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val path = request.path ?: ""
                return when {
                    path.endsWith(".m3u8") -> MockResponse().setBody(playlist)
                    path.contains(".ts") || path.endsWith(".mp4") -> {
                        segmentRequests.incrementAndGet()
                        segmentStarted.countDown()
                        gate.await(10, TimeUnit.SECONDS)
                        MockResponse().setBody(Buffer().write(segment))
                    }
                    else -> MockResponse().setResponseCode(404)
                }
            }
        }
        server.start()

        val ctx = InstrumentationRegistry.getInstrumentation().targetContext
        basePath = File(ctx.cacheDir, "test_release_${System.nanoTime()}").absolutePath
        cache = MediaCache(CacheConfig(basePath = basePath, maxSizeBytes = 50L * 1024 * 1024))
    }

    @After
    fun tearDown() {
        gate.countDown()
        cache.destroy()
        server.shutdown()
        File(basePath).deleteRecursively()
    }

    private fun url(path: String) = server.url(path).toString()

    private fun readAll(source: androidx.media3.datasource.DataSource): ByteArray {
        val out = ByteArrayOutputStream()
        val buf = ByteArray(8192)
        while (true) {
            val n = source.read(buf, 0, buf.size)
            if (n == C.RESULT_END_OF_INPUT) break
            out.write(buf, 0, n)
        }
        return out.toByteArray()
    }

    // ─── Adaptive (VideoMemberDataSourceFactory) ────────────────────────

    @Test
    fun closingTheFactoryMidFetchLetsTheFetchFinish() {
        gate = CountDownLatch(1)
        val factory = cache.videoMemberDataSourceFactory(VideoMemberStoreConfig(format = "hls"))
        factory.createDataSource().apply {
            open(DataSpec(Uri.parse(url("/v/master.m3u8"))))
            close()
        }

        val loader = Executors.newSingleThreadExecutor()
        val bytes = AtomicReference<ByteArray?>()
        val failure = AtomicReference<Throwable?>()
        val done = loader.submit {
            try {
                val source = factory.createDataSource()
                source.open(DataSpec(Uri.parse(url("/v/seg0.ts"))))
                bytes.set(readAll(source))
                source.close()
            } catch (t: Throwable) {
                failure.set(t)
            }
        }

        assertTrue("the segment fetch started", segmentStarted.await(10, TimeUnit.SECONDS))
        factory.close()  // the player's release, on another thread, mid-fetch
        gate.countDown()
        done.get(10, TimeUnit.SECONDS)
        loader.shutdown()

        assertNull("the in-flight fetch must not fail: ${failure.get()}", failure.get())
        assertArrayEquals(segment, bytes.get())
    }

    @Test
    fun aClosedStoreFailsCleanly() {
        val store = cache.createVideoMemberStore(VideoMemberStoreConfig(format = "hls"))
        val master = url("/v/master.m3u8")
        store.note(master, isManifest = true)
        store.write(url("/v/seg0.ts"), segment)
        store.close()

        store.note(master, isManifest = true)
        store.write(url("/v/seg1.ts"), segment)
        store.invalidateSignedUrl(url("/v/seg0.ts"))
        assertEquals("", store.parentCacheKey)
        assertEquals("", store.memberId(url("/v/seg0.ts")))
        assertNull(store.read(url("/v/seg0.ts")))
        assertEquals(url("/v/seg0.ts"), store.signUrl(url("/v/seg0.ts")))
        val e = assertThrows(VideoMemberException::class.java) { store.fetchThrough(url("/v/seg0.ts")) }
        assertTrue(e.message!!.contains("closed"))
        assertEquals(WarmSectionResult(0, 0), cache.warmVideoSection(store, master))
        store.close()  // a second close is a no-op
        assertEquals("a closed store makes no requests", 0, segmentRequests.get())
    }

    @Test
    fun aClosedFactoryFailsOpenWithAnIOException() {
        val factory = cache.videoMemberDataSourceFactory(VideoMemberStoreConfig(format = "hls"))
        val source = factory.createDataSource()
        factory.close()
        assertThrows(IOException::class.java) {
            source.open(DataSpec(Uri.parse(url("/v/master.m3u8"))))
        }
    }

    // The reporter's scenario: several players scrolled past quickly, each
    // released while its loader threads are still fetching segments.
    @Test
    fun releasingManyPlayersWhileTheirSegmentsLoadIsSafe() {
        val loaders = Executors.newFixedThreadPool(8)
        repeat(20) { round ->
            val factory = cache.videoMemberDataSourceFactory(
                VideoMemberStoreConfig(format = "hls", strategy = CacheStrategy.NetworkOnly)
            )
            val started = CountDownLatch(4)
            val jobs = (0 until 4).map { i ->
                loaders.submit {
                    started.countDown()
                    repeat(5) { n ->
                        try {
                            val source = factory.createDataSource()
                            source.open(DataSpec(Uri.parse(url("/r$round/seg$i-$n.ts"))))
                            readAll(source)
                            source.close()
                        } catch (_: IOException) {
                            // expected once the factory is closed
                        }
                    }
                }
            }
            started.await(5, TimeUnit.SECONDS)
            factory.close()
            jobs.forEach { it.get(30, TimeUnit.SECONDS) }
        }
        loaders.shutdown()
        assertTrue(loaders.awaitTermination(10, TimeUnit.SECONDS))
    }

    // ─── Progressive (MediaCacheDataSourceFactory, FULL mode) ───────────

    @Test
    fun closingAProgressiveFactoryStopsItsBackgroundDownloadForGood() {
        val factory = cache.dataSourceFactory(VideoDownloadMode.FULL) as MediaCacheDataSourceFactory
        val source = factory.createDataSource()
        source.open(DataSpec(Uri.parse(url("/video.mp4"))))
        assertArrayEquals(segment, readAll(source))
        assertNotEquals("FULL mode downloads in the background", 0L, factory.bgSessionPtr)

        factory.close()
        assertEquals(0L, factory.bgSessionPtr)
        // A data source the released player still holds can't restart it.
        factory.ensureBackgroundSession(url("/video.mp4"), url("/video.mp4"), segment.size.toLong())
        assertEquals(0L, factory.bgSessionPtr)
        source.close()
        factory.close()  // a second close is a no-op
    }

    @Test
    fun destroyBackgroundSessionStillLetsAReaderRestartIt() {
        val factory = cache.dataSourceFactory(VideoDownloadMode.FULL) as MediaCacheDataSourceFactory
        factory.ensureBackgroundSession(url("/video.mp4"), url("/video.mp4"), segment.size.toLong())
        assertNotEquals(0L, factory.bgSessionPtr)
        factory.destroyBackgroundSession()
        assertEquals(0L, factory.bgSessionPtr)
        factory.ensureBackgroundSession(url("/video.mp4"), url("/video.mp4"), segment.size.toLong())
        assertNotEquals(0L, factory.bgSessionPtr)
        factory.close()
    }

    @Test
    fun closingAProgressiveFactoryWhileItsSourcesOpenIsSafe() {
        val loaders = Executors.newFixedThreadPool(4)
        repeat(5) { round ->
            val factory = cache.dataSourceFactory(VideoDownloadMode.FULL) as MediaCacheDataSourceFactory
            val jobs = (0 until 4).map {
                loaders.submit {
                    try {
                        val source = factory.createDataSource()
                        source.open(DataSpec(Uri.parse(url("/p$round/video.mp4"))))
                        // One read: it can be what starts the background download.
                        source.read(ByteArray(8192), 0, 8192)
                        source.close()
                    } catch (_: IOException) {
                    }
                }
            }
            factory.close()
            jobs.forEach { it.get(30, TimeUnit.SECONDS) }
            assertEquals("no background download survives close()", 0L, factory.bgSessionPtr)
        }
        loaders.shutdown()
    }
}
