package dev.mediacache

import android.net.Uri
import androidx.media3.common.C
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.DataSpec
import androidx.media3.datasource.TransferListener
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okio.Buffer
import org.junit.After
import org.junit.Assert.*
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import kotlinx.coroutines.runBlocking
import java.io.ByteArrayOutputStream
import java.io.File

@UnstableApi
@RunWith(AndroidJUnit4::class)
class MediaCacheDataSourceInstrumentedTest {

    private lateinit var server: MockWebServer
    private lateinit var cache: MediaCache
    private lateinit var basePath: String

    private val smallBody = "Hello-MediaCacheDataSource-Test-Body!"  // 32 bytes
    private val mediumBody = ByteArray(64 * 1024) { (it % 256).toByte() }  // 64KB deterministic

    @Before
    fun setUp() {
        server = MockWebServer()
        server.start()

        val ctx = InstrumentationRegistry.getInstrumentation().targetContext
        basePath = File(ctx.cacheDir, "test_ds_${System.nanoTime()}").absolutePath

        cache = MediaCache(CacheConfig(
            basePath = basePath,
            maxSizeBytes = 50L * 1024 * 1024,
            defaultStrategy = CacheStrategy.CACHE_FIRST,
        ))
    }

    @After
    fun tearDown() {
        cache.destroy()
        server.shutdown()
        File(basePath).deleteRecursively()
    }

    private fun url(path: String = "/video.mp4"): String = server.url(path).toString()

    private fun enqueueBody(body: ByteArray) {
        val buf = Buffer().write(body)
        server.enqueue(MockResponse().setBody(buf).setResponseCode(200))
    }

    private fun enqueueBody(body: String) {
        server.enqueue(MockResponse().setBody(body).setResponseCode(200))
    }

    private fun readAll(ds: MediaCacheDataSource, bufSize: Int = 8192): ByteArray {
        val out = ByteArrayOutputStream()
        val buf = ByteArray(bufSize)
        while (true) {
            val n = ds.read(buf, 0, buf.size)
            if (n == C.RESULT_END_OF_INPUT) break
            assertTrue("read() returned unexpected value: $n", n > 0)
            out.write(buf, 0, n)
        }
        return out.toByteArray()
    }

    // ─── Basic open / read / close - FULL prefetch ──────────────

    @Test
    fun openReadCloseFullPrefetch() {
        enqueueBody(mediumBody)
        val factory = cache.dataSourceFactory(
            downloadMode = VideoDownloadMode.FULL
        ) as MediaCacheDataSourceFactory
        val ds = factory.createDataSource() as MediaCacheDataSource

        val uri = Uri.parse(url())
        val spec = DataSpec(uri)
        val returned = ds.open(spec)

        val data = readAll(ds)
        ds.close()

        assertArrayEquals("Read data must match server body", mediumBody, data)
        factory.destroyBackgroundSession()
    }

    // ─── Basic open / read / close - PROGRESSIVE prefetch ───────

    @Test
    fun openReadCloseProgressivePrefetch() {
        enqueueBody(mediumBody)
        val factory = cache.dataSourceFactory(
            downloadMode = VideoDownloadMode.PROGRESSIVE
        ) as MediaCacheDataSourceFactory
        val ds = factory.createDataSource() as MediaCacheDataSource

        val spec = DataSpec(Uri.parse(url()))
        ds.open(spec)

        val data = readAll(ds)
        ds.close()

        assertArrayEquals("Read data must match server body", mediumBody, data)
    }

    // ─── EOF detection ──────────────────────────────────────────

    @Test
    fun readReturnsEndOfInputAtEof() {
        enqueueBody(smallBody)
        val factory = cache.dataSourceFactory(
            downloadMode = VideoDownloadMode.FULL
        ) as MediaCacheDataSourceFactory
        val ds = factory.createDataSource() as MediaCacheDataSource

        ds.open(DataSpec(Uri.parse(url())))
        readAll(ds) // consume everything

        val buf = ByteArray(16)
        val eof = ds.read(buf, 0, buf.size)
        assertEquals("Should return END_OF_INPUT after EOF", C.RESULT_END_OF_INPUT, eof)

        ds.close()
        factory.destroyBackgroundSession()
    }

    // ─── getUri ─────────────────────────────────────────────────

    @Test
    fun getUriReturnsDataSpecUri() {
        enqueueBody(smallBody)
        val factory = cache.dataSourceFactory(
            downloadMode = VideoDownloadMode.FULL
        ) as MediaCacheDataSourceFactory
        val ds = factory.createDataSource() as MediaCacheDataSource

        val uri = Uri.parse(url("/asset.mp4"))
        ds.open(DataSpec(uri))

        assertEquals(uri, ds.uri)

        ds.close()
        factory.destroyBackgroundSession()
    }

    // ─── read after close ───────────────────────────────────────

    @Test
    fun closedDataSourceReturnsEndOfInput() {
        enqueueBody(smallBody)
        val factory = cache.dataSourceFactory(
            downloadMode = VideoDownloadMode.FULL
        ) as MediaCacheDataSourceFactory
        val ds = factory.createDataSource() as MediaCacheDataSource

        ds.open(DataSpec(Uri.parse(url())))
        ds.close()

        val buf = ByteArray(16)
        val result = ds.read(buf, 0, buf.size)
        assertEquals(C.RESULT_END_OF_INPUT, result)

        factory.destroyBackgroundSession()
    }

    // ─── open at non-zero position (seek simulation) ────────────

    @Test
    fun openAtNonZeroPositionReadsFromOffset() {
        enqueueBody(mediumBody)
        // First, cache the full file
        val factory = cache.dataSourceFactory(
            downloadMode = VideoDownloadMode.FULL
        ) as MediaCacheDataSourceFactory
        val ds1 = factory.createDataSource() as MediaCacheDataSource
        ds1.open(DataSpec(Uri.parse(url())))
        readAll(ds1)
        ds1.close()

        // Now open at offset 1024 - should read from cached data
        val ds2 = factory.createDataSource() as MediaCacheDataSource
        val offset = 1024L
        val spec = DataSpec(Uri.parse(url()), offset, C.LENGTH_UNSET.toLong())
        val returned = ds2.open(spec)

        val data = readAll(ds2)
        ds2.close()
        factory.destroyBackgroundSession()

        val expected = mediumBody.copyOfRange(offset.toInt(), mediumBody.size)
        assertArrayEquals("Data from offset must match tail of body", expected, data)
    }

    // ─── open with explicit length ──────────────────────────────

    @Test
    fun openWithLengthReadsExactBytes() {
        enqueueBody(mediumBody)
        val factory = cache.dataSourceFactory(
            downloadMode = VideoDownloadMode.FULL
        ) as MediaCacheDataSourceFactory
        val ds = factory.createDataSource() as MediaCacheDataSource

        val wantLen = 4096L
        val spec = DataSpec(Uri.parse(url()), 0, wantLen)
        val returned = ds.open(spec)

        assertEquals("open() should return requested length", wantLen, returned)

        val data = readAll(ds)
        ds.close()
        factory.destroyBackgroundSession()

        assertEquals("Should read exactly $wantLen bytes", wantLen.toInt(), data.size)
        assertArrayEquals(mediumBody.copyOfRange(0, wantLen.toInt()), data)
    }

    // ─── sequential open/close cycles (seek simulation) ─────────

    @Test
    fun sequentialOpenCloseCycles() {
        enqueueBody(mediumBody)
        val factory = cache.dataSourceFactory(
            downloadMode = VideoDownloadMode.FULL
        ) as MediaCacheDataSourceFactory

        // First open: cache the file
        val ds1 = factory.createDataSource() as MediaCacheDataSource
        ds1.open(DataSpec(Uri.parse(url())))
        readAll(ds1)
        ds1.close()

        // Second open at different offset - no new server response needed
        val ds2 = factory.createDataSource() as MediaCacheDataSource
        ds2.open(DataSpec(Uri.parse(url()), 2048, 1024))
        val data2 = readAll(ds2)
        ds2.close()

        // Third open at yet another offset
        val ds3 = factory.createDataSource() as MediaCacheDataSource
        ds3.open(DataSpec(Uri.parse(url()), 0, 512))
        val data3 = readAll(ds3)
        ds3.close()

        factory.destroyBackgroundSession()

        assertArrayEquals(mediumBody.copyOfRange(2048, 3072), data2)
        assertArrayEquals(mediumBody.copyOfRange(0, 512), data3)
    }

    // ─── Factory background session - FULL mode ─────────────────

    @Test
    fun factoryCreatesBackgroundSessionForFull() {
        enqueueBody(mediumBody)
        val factory = cache.dataSourceFactory(
            downloadMode = VideoDownloadMode.FULL
        ) as MediaCacheDataSourceFactory

        assertEquals("bgSessionPtr should be 0 before open", 0L, factory.bgSessionPtr)

        val ds = factory.createDataSource() as MediaCacheDataSource
        ds.open(DataSpec(Uri.parse(url())))

        assertTrue("bgSessionPtr should be non-zero after open", factory.bgSessionPtr != 0L)
        assertEquals(url(), factory.bgKey)

        ds.close()
        factory.destroyBackgroundSession()
    }

    @Test
    fun factoryReusesBgSessionOnReopen() {
        enqueueBody(mediumBody)
        val factory = cache.dataSourceFactory(
            downloadMode = VideoDownloadMode.FULL
        ) as MediaCacheDataSourceFactory

        val ds1 = factory.createDataSource() as MediaCacheDataSource
        ds1.open(DataSpec(Uri.parse(url())))
        val ptr1 = factory.bgSessionPtr
        ds1.close()

        // Reopen same key - bg session should be reused
        val ds2 = factory.createDataSource() as MediaCacheDataSource
        ds2.open(DataSpec(Uri.parse(url())))
        val ptr2 = factory.bgSessionPtr
        ds2.close()

        assertEquals("Background session should be reused for same key", ptr1, ptr2)
        factory.destroyBackgroundSession()
    }

    @Test
    fun factoryDestroyBackgroundSessionResets() {
        enqueueBody(mediumBody)
        val factory = cache.dataSourceFactory(
            downloadMode = VideoDownloadMode.FULL
        ) as MediaCacheDataSourceFactory
        val ds = factory.createDataSource() as MediaCacheDataSource
        ds.open(DataSpec(Uri.parse(url())))
        assertTrue(factory.bgSessionPtr != 0L)
        ds.close()

        factory.destroyBackgroundSession()

        assertEquals("bgSessionPtr should be 0 after destroy", 0L, factory.bgSessionPtr)
        assertEquals("bgKey should be empty after destroy", "", factory.bgKey)
        assertEquals("bgTotalSize should be 0 after destroy", 0L, factory.bgTotalSize)
    }

    // ─── Content caching verification ───────────────────────────

    @Test
    fun secondReadServesFromCache() {
        enqueueBody(mediumBody)
        val factory = cache.dataSourceFactory(
            downloadMode = VideoDownloadMode.FULL
        ) as MediaCacheDataSourceFactory

        // First read - fetches from network
        val ds1 = factory.createDataSource() as MediaCacheDataSource
        ds1.open(DataSpec(Uri.parse(url())))
        val data1 = readAll(ds1)
        ds1.close()
        factory.destroyBackgroundSession()

        // Verify server received exactly one request
        assertEquals("Should have made exactly 1 request", 1, server.requestCount)

        // Second read - no response enqueued, must come from cache
        val ds2 = factory.createDataSource() as MediaCacheDataSource
        ds2.open(DataSpec(Uri.parse(url())))
        val data2 = readAll(ds2)
        ds2.close()
        factory.destroyBackgroundSession()

        assertArrayEquals("Second read must match first", data1, data2)
        assertArrayEquals("Cached data must match original", mediumBody, data2)
    }

    @Test
    fun readMatchesMockServerBody() {
        val body = ByteArray(8192) { (it xor 0xAB).toByte() }
        enqueueBody(body)

        val factory = cache.dataSourceFactory(
            downloadMode = VideoDownloadMode.FULL
        ) as MediaCacheDataSourceFactory
        val ds = factory.createDataSource() as MediaCacheDataSource

        ds.open(DataSpec(Uri.parse(url("/exact.bin"))))
        val data = readAll(ds)
        ds.close()
        factory.destroyBackgroundSession()

        assertArrayEquals("Byte-for-byte match required", body, data)
    }

    // ─── Progressive window extension on large file ─────────────

    @Test
    fun progressiveReadsLargeFileBeyondInitialWindow() {
        // Create a body larger than DEFAULT_WINDOW_BYTES (5MB)
        val largeBody = ByteArray(6 * 1024 * 1024) { (it % 251).toByte() }
        enqueueBody(largeBody)

        val factory = cache.dataSourceFactory(
            downloadMode = VideoDownloadMode.PROGRESSIVE
        ) as MediaCacheDataSourceFactory
        val ds = factory.createDataSource() as MediaCacheDataSource

        ds.open(DataSpec(Uri.parse(url("/large.bin"))))
        val data = readAll(ds)
        ds.close()

        assertEquals("Should read entire large file", largeBody.size, data.size)
        assertArrayEquals("Large file content must match", largeBody, data)
    }

    // ─── Transfer listener callbacks ────────────────────────────

    @Test
    fun transferListenerReceivesCallbacks() {
        enqueueBody(mediumBody)

        var initCount = 0
        var startCount = 0
        var bytesTotal = 0L
        var endCount = 0

        val listener = object : TransferListener {
            override fun onTransferInitializing(
                source: androidx.media3.datasource.DataSource,
                dataSpec: DataSpec,
                isNetwork: Boolean
            ) { initCount++ }

            override fun onTransferStart(
                source: androidx.media3.datasource.DataSource,
                dataSpec: DataSpec,
                isNetwork: Boolean
            ) { startCount++ }

            override fun onBytesTransferred(
                source: androidx.media3.datasource.DataSource,
                dataSpec: DataSpec,
                isNetwork: Boolean,
                bytesTransferred: Int
            ) { bytesTotal += bytesTransferred }

            override fun onTransferEnd(
                source: androidx.media3.datasource.DataSource,
                dataSpec: DataSpec,
                isNetwork: Boolean
            ) { endCount++ }
        }

        val factory = cache.dataSourceFactory(
            downloadMode = VideoDownloadMode.FULL
        ) as MediaCacheDataSourceFactory
        val ds = factory.createDataSource() as MediaCacheDataSource
        ds.addTransferListener(listener)

        ds.open(DataSpec(Uri.parse(url())))
        readAll(ds)
        ds.close()
        factory.destroyBackgroundSession()

        assertEquals("onTransferInitializing called once", 1, initCount)
        assertEquals("onTransferStart called once", 1, startCount)
        assertEquals("Total bytes transferred must match body size",
            mediumBody.size.toLong(), bytesTotal)
        assertEquals("onTransferEnd called once", 1, endCount)
    }

    // ─── Eviction: cache stays within maxSize ──────────────────

    @Test
    fun evictionEnforcesSizeLimitAfterGet() {
        val ctx = InstrumentationRegistry.getInstrumentation().targetContext
        val evictionPath = File(ctx.cacheDir, "test_eviction_${System.nanoTime()}").absolutePath
        val body30k = ByteArray(30 * 1024) { (it % 256).toByte() }

        // Enqueue 3 responses of 30KB each = 90KB total
        repeat(3) { enqueueBody(body30k) }

        val smallCache = MediaCache(CacheConfig(
            basePath = evictionPath,
            maxSizeBytes = 50L * 1024,
            defaultStrategy = CacheStrategy.CACHE_FIRST,
        ))

        try {
            runBlocking {
                smallCache.get(url("/evict_a.bin"))
                smallCache.get(url("/evict_b.bin"))
                smallCache.get(url("/evict_c.bin"))
            }

            val stats = smallCache.stats()
            assertTrue(
                "Cache totalSizeBytes (${stats.totalSizeBytes}) should be <= maxSizeBytes (${50 * 1024})",
                stats.totalSizeBytes <= 50L * 1024
            )
        } finally {
            smallCache.destroy()
            File(evictionPath).deleteRecursively()
        }
    }

    // ─── Progressive does not create background session ─────────

    @Test
    fun progressiveDoesNotCreateBackgroundSession() {
        enqueueBody(mediumBody)
        val factory = cache.dataSourceFactory(
            downloadMode = VideoDownloadMode.PROGRESSIVE
        ) as MediaCacheDataSourceFactory

        val ds = factory.createDataSource() as MediaCacheDataSource
        ds.open(DataSpec(Uri.parse(url())))

        assertEquals("PROGRESSIVE should not create bg session", 0L, factory.bgSessionPtr)

        readAll(ds)
        ds.close()
    }
}
