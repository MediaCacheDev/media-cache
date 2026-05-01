package com.mediacache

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
            defaultStrategy = CacheStrategy.CACHE_FIRST,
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

        val key = cache.putBlocking(url, data)
        assertEquals(url, key)
        assertTrue(cache.has(key))

        val entry = cache.getEntry(key)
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
        val key = cache.putBlocking(null, data, PutOptions(cacheKey = "https://urlless.test/k1"))
        assertEquals("https://urlless.test/k1", key)

        val entry = cache.getEntry(key)
        assertNotNull(entry)
        assertEquals("", entry!!.url)
        assertFalse(entry.requestDefaults.refetchable)
    }

    @Test
    fun putPersistsRequestDefaultsOnEntry() {
        val url = server.url("/withopts.bin").toString()
        val key = cache.putBlocking(
            url, "x".toByteArray(),
            PutOptions(
                strategy = CacheStrategy.STALE_WHILE_REVALIDATE,
                priority = DownloadPriority.LOW,
                ignoreServerHeaders = true,
                includeQueryString = false,
                headers = mapOf("X-Auth" to "tok"),
                credentials = "include",
                naming = "uuid",
            )
        )
        val entry = cache.getEntry(key)
        assertNotNull(entry)
        val rd = entry!!.requestDefaults
        assertEquals(CacheStrategy.STALE_WHILE_REVALIDATE, rd.strategy)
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

        val r = cache.getBlocking(url, GetOptions(strategy = CacheStrategy.CACHE_FIRST))
        assertNotNull(r)
        assertTrue(r!!.fromCache)
        assertEquals(0, server.requestCount)
    }

    @Test
    fun putWithoutUrl_thenCacheOnlyGet_returnsHit() {
        val key = "https://urlless.test/cache-only"
        cache.putBlocking(null, "abc".toByteArray(), PutOptions(cacheKey = key))

        val r = cache.getBlocking(key, GetOptions(strategy = CacheStrategy.CACHE_ONLY))
        assertNotNull(r)
        assertTrue(r!!.fromCache)
    }
}
