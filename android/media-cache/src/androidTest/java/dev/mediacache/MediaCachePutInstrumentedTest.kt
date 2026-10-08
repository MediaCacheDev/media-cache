package dev.mediacache

import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File

/**
 * Instrumented coverage for the cross-platform `MediaCache.put` API. Each
 * test mirrors a row from the cross-SDK plan's "put" matrix:
 *
 *  - put with URL → entry refetchable on expire
 *  - put without URL → entry served once from cache, then evicted (no refetch)
 *  - put persists every CacheRequestOptions field as request defaults
 *  - subsequent get() last-wins-merges new options onto the entry
 *  - put requires cacheKey when url is null
 */
@RunWith(AndroidJUnit4::class)
class MediaCachePutInstrumentedTest {

    private lateinit var server: MockWebServer
    private lateinit var cache: MediaCache
    private lateinit var basePath: String

    @Before
    fun setUp() {
        server = MockWebServer()
        server.start()
        val ctx = InstrumentationRegistry.getInstrumentation().targetContext
        basePath = File(ctx.cacheDir, "test_put_${System.nanoTime()}").absolutePath
        cache = MediaCache(CacheConfig(
            basePath = basePath,
            maxSizeBytes = 10L * 1024 * 1024,
            strategy = CacheStrategy.CacheFirst,
        ))
    }

    @After
    fun tearDown() {
        cache.destroy()
        server.shutdown()
        File(basePath).deleteRecursively()
    }

    @Test
    fun putWithUrl_storesAndExposesEntry() {
        val url = server.url("/blob.bin").toString()
        val data = "hello-put".toByteArray()

        val cacheKey = cache.putBlocking(url, data)
        assertEquals(url, cacheKey)
        assertTrue(cache.has(cacheKey))

        val entry = cache.getEntry(cacheKey)
        assertNotNull(entry)
        assertEquals(data.size.toLong(), entry!!.totalSize)
        assertEquals(url, entry.url)
        assertTrue(entry.requestDefaults.refetchable)
    }

    @Test
    fun putWithoutUrl_requiresCacheKey() {
        try {
            cache.putBlocking(null, ByteArray(8))
            fail("expected IllegalArgumentException")
        } catch (e: IllegalArgumentException) {
            // expected
        }
    }

    @Test
    fun putWithoutUrl_storesAndIsNonRefetchable() {
        val data = "url-less".toByteArray()
        val cacheKey = cache.putBlocking(null, data, PutOptions(cacheKey = "https://urlless.test/k1"))
        assertEquals("https://urlless.test/k1", cacheKey)

        val entry = cache.getEntry(cacheKey)
        assertNotNull(entry)
        assertEquals("", entry!!.url)
        assertFalse(entry.requestDefaults.refetchable)
    }

    @Test
    fun putPersistsRequestDefaultsOnEntry() {
        val url = server.url("/withopts.bin").toString()
        val cacheKey = cache.putBlocking(
            url, "x".toByteArray(),
            PutOptions(
                strategy = CacheStrategy.StaleWhileRevalidate,
                priority = DownloadPriority.LOW,
                ignoreServerHeaders = true,
                includeQueryString = false,
                headers = mapOf("X-Auth" to "tok"),
                credentials = "include",
                naming = "uuid",
            )
        )
        val entry = cache.getEntry(cacheKey)
        assertNotNull(entry)
        val rd = entry!!.requestDefaults
        assertEquals(CacheStrategy.StaleWhileRevalidate, rd.strategy)
        assertEquals(DownloadPriority.LOW, rd.priority)
        assertEquals(true, rd.ignoreServerHeaders)
        assertEquals(false, rd.includeQueryString)
        assertEquals("include", rd.credentials)
        assertEquals("uuid", rd.naming)
        assertEquals("tok", rd.headers?.get("X-Auth"))
        assertTrue(rd.refetchable)
    }

    @Test
    fun putThenGet_servesCachedBlobWithoutNetwork() {
        val url = server.url("/served.bin").toString()
        val data = "cached-blob".toByteArray()
        cache.putBlocking(url, data)

        val r = cache.getBlocking(url, GetOptions(strategy = CacheStrategy.CacheFirst))
        assertNotNull(r)
        assertTrue(r!!.fromCache)
        assertEquals(0, server.requestCount)
    }

    @Test
    fun putWithoutUrl_thenCacheOnlyGet_returnsHit() {
        val cacheKey = "https://urlless.test/cache-only"
        cache.putBlocking(null, "abc".toByteArray(), PutOptions(cacheKey = cacheKey))

        val r = cache.getBlocking(cacheKey, GetOptions(strategy = CacheStrategy.CacheOnly))
        assertNotNull(r)
        assertTrue(r!!.fromCache)
    }

    // ─── putFile (file-path put) ──────────────────────────────────────────
    //
    // Same option-persistence + key-resolution semantics as `put`, but the
    // bytes never enter user space - the JNI shim either renames or copies
    // the source file directly into the cache's storage tree.

    private fun makeSourceFile(name: String, contents: String): File {
        val ctx = InstrumentationRegistry.getInstrumentation().targetContext
        // Sources live OUTSIDE the cache base path so the C++ guard
        // (rejects sources inside the cache tree) doesn't trip.
        val srcDir = File(ctx.cacheDir, "put_file_src")
        srcDir.mkdirs()
        val f = File(srcDir, "${System.nanoTime()}_$name")
        f.writeText(contents)
        return f
    }

    @Test
    fun putFile_copyMode_storesAndLeavesSourceInPlace() {
        val src = makeSourceFile("src.bin", "file-payload-bytes")
        val url = server.url("/file-copy.bin").toString()

        val cacheKey = cache.putFileBlocking(url, src.absolutePath, move = false)
        assertEquals(url, cacheKey)
        assertTrue("source must survive copy", src.exists())

        val entry = cache.getEntry(cacheKey)
        assertNotNull(entry)
        assertEquals(18L, entry!!.totalSize)
        assertEquals(src.name, entry.filename)
        assertTrue(entry.requestDefaults.refetchable)
        src.delete()
    }

    @Test
    fun putFile_moveMode_unlinksSource() {
        val src = makeSourceFile("src.bin", "move-me")
        val url = server.url("/file-move.bin").toString()

        val cacheKey = cache.putFileBlocking(url, src.absolutePath, move = true)
        assertEquals(url, cacheKey)
        assertFalse("source must be removed on move", src.exists())

        val entry = cache.getEntry(cacheKey)
        assertNotNull(entry)
        assertEquals(7L, entry!!.totalSize)
    }

    @Test
    fun putFile_filenameOverride_winsOverBasename() {
        val src = makeSourceFile("from.bin", "xy")
        val url = server.url("/named.bin").toString()

        val cacheKey = cache.putFileBlocking(
            url, src.absolutePath, move = false,
            options = PutOptions(filename = "renamed.dat"),
        )
        assertEquals(url, cacheKey)
        val entry = cache.getEntry(cacheKey)
        assertEquals("renamed.dat", entry!!.filename)
        src.delete()
    }

    @Test
    fun putFile_missingSource_throws() {
        try {
            cache.putFileBlocking(
                server.url("/missing.bin").toString(),
                "/data/local/tmp/this-does-not-exist-xyz.bin",
            )
            fail("expected IllegalStateException")
        } catch (e: IllegalStateException) {
            // expected
        }
    }

    @Test
    fun putFile_urlLessRequiresCacheKey() {
        val src = makeSourceFile("src.bin", "payload")
        try {
            cache.putFileBlocking(null, src.absolutePath)
            fail("expected IllegalArgumentException")
        } catch (e: IllegalArgumentException) {
            // expected
        }
        src.delete()
    }

    @Test
    fun putFile_urlLessWithCacheKey_servesFromCache() {
        val src = makeSourceFile("src.bin", "local-asset-bytes")
        val cacheKey = cache.putFileBlocking(
            null, src.absolutePath, move = true,
            options = PutOptions(cacheKey = "local:asset/42"),
        )
        assertEquals("local:asset/42", cacheKey)

        val r = cache.getBlocking(cacheKey, GetOptions(strategy = CacheStrategy.CacheOnly))
        assertNotNull(r)
        assertTrue(r!!.fromCache)
        assertEquals(17L, r.sizeBytes)
    }
}
