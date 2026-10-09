package dev.mediacache

import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.async
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.runTest
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.After
import org.junit.Assert.*
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File
import java.util.concurrent.TimeUnit

@RunWith(AndroidJUnit4::class)
class MediaCacheInstrumentedTest {

    private lateinit var server: MockWebServer
    private lateinit var cache: MediaCache
    private lateinit var basePath: String

    @Before
    fun setUp() {
        server = MockWebServer()
        server.start()

        val ctx = InstrumentationRegistry.getInstrumentation().targetContext
        basePath = File(ctx.cacheDir, "test_mc_${System.nanoTime()}").absolutePath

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

    private fun url(path: String = "/data"): String = server.url(path).toString()

    /**
     * Poll until [pred] holds, and report whether it ever did.
     *
     * For a test whose subject is queue behaviour, the queue's own counters
     * are the only honest way to know a request has reached the engine: the
     * blocking `get` returns far too late to observe, and a fixed sleep is a
     * guess about the device it runs on. On a CI emulator the equivalent
     * guess in the Capacitor twin of the priority test was wrong, and it
     * reported a priority bug that did not exist.
     */
    private fun waitUntil(timeoutMs: Long = 5000, pred: () -> Boolean): Boolean {
        val deadline = System.currentTimeMillis() + timeoutMs
        while (System.currentTimeMillis() < deadline) {
            if (pred()) return true
            Thread.sleep(25)
        }
        return pred()
    }

    private fun fetchAssertOk(urlPath: String, options: GetOptions = GetOptions()): CachedMedia {
        val result = cache.getBlocking(url(urlPath), options)
        assertNotNull("getBlocking($urlPath) returned null - HTTP fetch likely failed", result)
        return result!!
    }

    // ─── video member store: custom cacheKey ────────────────────

    @Test
    fun videoMemberStoreExplicitCacheKeyOverridesUrlDerivedParent() {
        val store = cache.createVideoMemberStore(
            VideoMemberStoreConfig(cacheKey = "my-video-id")
        )
        try {
            store.note("https://cdn.example.com/hls/master.m3u8?token=abc", isManifest = true)
            assertEquals("my-video-id", store.parentCacheKey)
            assertEquals("manifest",
                store.memberId("https://cdn.example.com/hls/master.m3u8?token=abc"))
        } finally {
            store.close()
        }
    }

    @Test
    fun videoMemberStoreExplicitCacheKeyGroupsDistinctManifestUrls() {
        // Two stores over DIFFERENT manifest URLs sharing one cacheKey resolve to
        // the same composite parent, so a segment written via URL A reads via B.
        val seg = "https://cdn.example.com/hls/seg_00001.ts"
        val bytes = ByteArray(2048) { 0x5A }

        val a = cache.createVideoMemberStore(VideoMemberStoreConfig(cacheKey = "shared-key"))
        a.note("https://cdn.example.com/hls/master.m3u8", isManifest = true)
        a.write(seg, bytes, MemberKind.SEGMENT)
        assertEquals("shared-key", a.parentCacheKey)
        a.close()

        val b = cache.createVideoMemberStore(VideoMemberStoreConfig(cacheKey = "shared-key"))
        try {
            b.note("https://cdn.example.com/hls/master.m3u8?token=other", isManifest = true)
            assertEquals("shared-key", b.parentCacheKey)
            assertArrayEquals(bytes, b.read(seg))
        } finally {
            b.close()
        }
    }

    // ─── get + has round-trip ───────────────────────────────────

    @Test
    fun getBlockingFetchesAndCaches() {
        server.enqueue(MockResponse().setBody("hello-world").setResponseCode(200))

        val result = fetchAssertOk("/file.txt")

        assertTrue(result.sizeBytes > 0)
        assertTrue(cache.has(url("/file.txt")))
    }

    @Test
    fun getBlockingServesFromCacheOnSecondCall() {
        server.enqueue(MockResponse().setBody("data-one").setResponseCode(200))

        val r1 = fetchAssertOk("/cached.txt")
        assertFalse(r1.fromCache)

        val r2 = fetchAssertOk("/cached.txt")
        assertTrue(r2.fromCache)

        assertEquals(1, server.requestCount)
    }

    @Test
    fun explicitCacheFirstOverridesNetworkFirstDefault() {
        val nfPath = "${basePath}_nf_cf"
        val nfCache = MediaCache(CacheConfig(
            basePath = nfPath,
            maxSizeBytes = 10L * 1024 * 1024,
            strategy = CacheStrategy.NetworkFirst(),
        ))
        try {
            repeat(2) {
                server.enqueue(MockResponse().setBody("cf").setResponseCode(200)
                    .setHeader("Cache-Control", "max-age=3600"))
            }
            val u = url("/nf-explicit-cf.txt")
            assertNotNull(nfCache.getBlocking(u))
            val second = nfCache.getBlocking(u, GetOptions(strategy = CacheStrategy.CacheFirst))

            assertEquals("explicit cache-first must beat the network-first default", 1, server.requestCount)
            assertTrue(second!!.fromCache)
        } finally {
            nfCache.destroy()
            File(nfPath).deleteRecursively()
        }
    }

    @Test
    fun getHandleAwaitFetchesAndCaches() = runTest {
        server.enqueue(MockResponse().setBody("async-data").setResponseCode(200))

        // `cache.get(...)` returns a [Handle] eagerly - call
        // [Handle.await] to block until the fetch resolves. Same shape
        // as `try await cache.get(url).value` in Swift.
        val handle = cache.get(url("/async.txt"))
        val result = handle.await()

        assertNotNull("handle.await() returned null", result)
        assertTrue(cache.has(url("/async.txt")))
    }

    // ─── has ────────────────────────────────────────────────────

    @Test
    fun hasReturnsFalseForUncachedKey() {
        assertFalse(cache.has("https://example.com/never-fetched"))
    }

    // ─── invalidate ─────────────────────────────────────────────

    @Test
    fun invalidateRemovesEntry() {
        server.enqueue(MockResponse().setBody("to-delete").setResponseCode(200))

        fetchAssertOk("/deleteme.txt")
        assertTrue(cache.has(url("/deleteme.txt")))

        cache.invalidate(url("/deleteme.txt"))
        assertFalse(cache.has(url("/deleteme.txt")))
    }

    @Test
    fun invalidateManyRemovesEveryKeyItIsGiven() {
        server.enqueue(MockResponse().setBody("one").setResponseCode(200))
        server.enqueue(MockResponse().setBody("two").setResponseCode(200))
        server.enqueue(MockResponse().setBody("three").setResponseCode(200))

        fetchAssertOk("/m1.txt")
        fetchAssertOk("/m2.txt")
        fetchAssertOk("/m3.txt")

        val removed = cache.invalidateMany(listOf(url("/m1.txt"), url("/m2.txt")))

        assertEquals(2, removed)
        assertFalse(cache.has(url("/m1.txt")))
        assertFalse(cache.has(url("/m2.txt")))
        assertTrue(cache.has(url("/m3.txt")))
    }

    @Test
    fun invalidateManyCountsOnlyTheKeysThatWereThere() {
        server.enqueue(MockResponse().setBody("only-one").setResponseCode(200))
        fetchAssertOk("/m4.txt")

        assertEquals(1, cache.invalidateMany(listOf(url("/m4.txt"), "https://example.com/never-cached")))
        assertEquals(0, cache.invalidateMany(emptyList()))
    }

    @Test
    fun invalidateByTagRemovesTaggedEntries() {
        server.enqueue(MockResponse().setBody("tagged1").setResponseCode(200))
        server.enqueue(MockResponse().setBody("tagged2").setResponseCode(200))
        server.enqueue(MockResponse().setBody("untagged").setResponseCode(200))

        fetchAssertOk("/t1.txt", GetOptions(tags = listOf("campaign")))
        fetchAssertOk("/t2.txt", GetOptions(tags = listOf("campaign")))
        fetchAssertOk("/u1.txt", GetOptions(tags = listOf("other")))

        val removed = cache.invalidateByTag("campaign")

        assertEquals(2, removed)
        assertFalse(cache.has(url("/t1.txt")))
        assertFalse(cache.has(url("/t2.txt")))
        assertTrue(cache.has(url("/u1.txt")))
    }

    @Test
    fun softInvalidateKeepsTheBytes() {
        server.enqueue(MockResponse().setBody("soft-one").setResponseCode(200))
        server.enqueue(MockResponse().setBody("soft-two").setResponseCode(200))
        fetchAssertOk("/s1.txt", GetOptions(tags = listOf("soft")))
        fetchAssertOk("/s2.txt")

        cache.invalidate(url("/s2.txt"), InvalidationMode.SOFT)
        assertEquals(1, cache.invalidateByTag("soft", InvalidationMode.SOFT))
        assertTrue(cache.has(url("/s1.txt")))
        assertTrue(cache.has(url("/s2.txt")))
    }

    // ─── revalidate ─────────────────────────────────────────────

    @Test
    fun revalidateNotModifiedKeepsTheEntry() = runBlocking {
        server.enqueue(MockResponse().setBody("v1").setHeader("ETag", "\"v1\"").setResponseCode(200))
        server.enqueue(MockResponse().setHeader("ETag", "\"v1\"").setResponseCode(304))
        fetchAssertOk("/rv-304.txt")

        val r = cache.revalidate(url("/rv-304.txt"))

        assertEquals(RevalidateStatus.NOT_MODIFIED, r.status)
        assertEquals(2L, r.entry?.cachedBytes)
        assertNull(r.error)
        server.takeRequest()  // the seeding get
        assertEquals("\"v1\"", server.takeRequest().getHeader("If-None-Match"))
    }

    @Test
    fun revalidateReplacesAChangedBody() = runBlocking {
        server.enqueue(MockResponse().setBody("v1").setHeader("ETag", "\"v1\"").setResponseCode(200))
        server.enqueue(MockResponse().setBody("version-2").setHeader("ETag", "\"v2\"").setResponseCode(200))
        fetchAssertOk("/rv-200.txt")

        val r = cache.revalidate(url("/rv-200.txt"))

        assertEquals(RevalidateStatus.UPDATED, r.status)
        assertEquals(9L, r.entry?.cachedBytes)
    }

    @Test
    fun revalidateForceSkipsTheConditionalRequest() = runBlocking {
        server.enqueue(MockResponse().setBody("v1").setHeader("ETag", "\"v1\"").setResponseCode(200))
        server.enqueue(MockResponse().setBody("v1-again").setHeader("ETag", "\"v1\"").setResponseCode(200))
        fetchAssertOk("/rv-force.txt")

        val r = cache.revalidate(url("/rv-force.txt"), force = true)

        assertEquals(RevalidateStatus.UPDATED, r.status)
        server.takeRequest()  // the seeding get
        assertNull(server.takeRequest().getHeader("If-None-Match"))
    }

    @Test
    fun revalidateUnknownKeyFails() = runBlocking {
        val r = cache.revalidate("https://example.com/never-cached")

        assertEquals(RevalidateStatus.FAILED, r.status)
        assertEquals("ENTRY_NOT_FOUND", r.errorCode)
        assertNotNull(r.error)
        assertNull(r.entry)
    }

    // ─── clear ──────────────────────────────────────────────────

    @Test
    fun clearRemovesAllEntries() {
        server.enqueue(MockResponse().setBody("a").setResponseCode(200))
        server.enqueue(MockResponse().setBody("b").setResponseCode(200))

        fetchAssertOk("/a.txt")
        fetchAssertOk("/b.txt")
        assertEquals(2, cache.listAll().size)

        cache.clear()

        assertEquals(0, cache.listAll().size)
        assertFalse(cache.has(url("/a.txt")))
    }

    // ─── stats / metrics ────────────────────────────────────────

    @Test
    fun statsReflectCachedData() {
        server.enqueue(MockResponse().setBody("stats-data").setResponseCode(200))

        fetchAssertOk("/stats.txt")

        val stats = cache.stats()
        assertEquals(1, stats.entryCount)
        assertTrue(stats.totalSizeBytes > 0)
        assertEquals(10L * 1024 * 1024, stats.maxSizeBytes)
    }

    @Test
    fun metricsTrackRequests() {
        server.enqueue(MockResponse().setBody("m1").setResponseCode(200))

        fetchAssertOk("/m1.txt")
        fetchAssertOk("/m1.txt") // cache hit

        val metrics = cache.metrics()
        assertEquals(2, metrics.totalRequests)
        assertTrue(metrics.cacheHits >= 1)
    }

    @Test
    fun resetMetricsClearsCounters() {
        server.enqueue(MockResponse().setBody("rm").setResponseCode(200))

        fetchAssertOk("/rm.txt")
        cache.resetMetrics()

        val metrics = cache.metrics()
        assertEquals(0, metrics.totalRequests)
    }

    // ─── listAll / getEntry ─────────────────────────────────────

    @Test
    fun listAllReturnsAllEntries() {
        server.enqueue(MockResponse().setBody("e1").setResponseCode(200))
        server.enqueue(MockResponse().setBody("e2").setResponseCode(200))

        fetchAssertOk("/e1.txt")
        fetchAssertOk("/e2.txt")

        val entries = cache.listAll()
        assertEquals(2, entries.size)
    }

    @Test
    fun getEntryReturnsMetadata() {
        server.enqueue(MockResponse().setBody("entry-data").setResponseCode(200))

        fetchAssertOk("/entry.txt")

        val entry = cache.getEntry(url("/entry.txt"))
        assertNotNull(entry)
        assertEquals(url("/entry.txt"), entry!!.cacheKey)
        assertTrue(entry.createdAt > 0)
        assertTrue(entry.lastAccessedAt > 0)
    }

    @Test
    fun getEntryReturnsNullForMissing() {
        assertNull(cache.getEntry("https://example.com/missing"))
    }

    // ─── pin / unpin ────────────────────────────────────────────

    @Test
    fun pinAndUnpinRoundTrip() {
        server.enqueue(MockResponse().setBody("pinned").setResponseCode(200))

        fetchAssertOk("/pin.txt")
        cache.pin(url("/pin.txt"))

        val entry = cache.getEntry(url("/pin.txt"))
        assertTrue(entry!!.pinned)

        cache.unpin(url("/pin.txt"))
        val entry2 = cache.getEntry(url("/pin.txt"))
        assertFalse(entry2!!.pinned)
    }

    @Test
    fun getPinnedOptionPinsEntry() {
        server.enqueue(MockResponse().setBody("pinopt").setResponseCode(200))

        fetchAssertOk("/pinopt.txt", GetOptions(pinned = true))

        val entry = cache.getEntry(url("/pinopt.txt"))
        assertTrue(entry!!.pinned)
    }

    // ─── sync ───────────────────────────────────────────────────

    @Test
    fun syncOnCleanCacheReturnsZeroes() {
        server.enqueue(MockResponse().setBody("sync").setResponseCode(200))
        fetchAssertOk("/sync.txt")

        val result = cache.sync()

        assertEquals(0, result.orphanedEntries)
        assertEquals(0, result.orphanedFiles)
    }

    // ─── strategies ─────────────────────────────────────────────

    @Test
    fun networkOnlyDoesNotCache() {
        server.enqueue(MockResponse().setBody("netonly").setResponseCode(200))

        val result = fetchAssertOk("/netonly.txt", GetOptions(strategy = CacheStrategy.NetworkOnly))

        assertFalse(result.fromCache)
        assertFalse(cache.has(url("/netonly.txt")))
    }

    @Test
    fun networkOnlyRequestCapOverridesTheCacheCap() {
        val capped = MediaCache(CacheConfig(
            basePath = File(basePath, "tmp_capped").absolutePath,
            maxInMemoryBodyBytes = 4,
        ))
        try {
            server.enqueue(MockResponse().setBody("more than four bytes").setResponseCode(200))
            server.enqueue(MockResponse().setBody("more than four bytes").setResponseCode(200))

            try {
                capped.getBlocking(url("/capped.txt"), GetOptions(strategy = CacheStrategy.NetworkOnly))
                fail("a body over maxInMemoryBodyBytes must fail")
            } catch (e: MediaCacheException) {
                assertEquals("BODY_TOO_LARGE", e.code)
            }

            val raised = capped.getBlocking(url("/capped.txt"), GetOptions(
                strategy = CacheStrategy.NetworkOnly,
                maxInMemoryBodyBytes = 1024,
            ))
            assertEquals("more than four bytes", raised!!.text())
        } finally {
            capped.destroy()
        }
    }

    @Test
    fun cacheOnlyThrowsOnMiss() {
        // Parity with the JS core's CacheOnlyMissError: a cache-only miss is a
        // terminal failure ("response or throw"), not a null success.
        try {
            cache.getBlocking(url("/cacheonly.txt"), GetOptions(strategy = CacheStrategy.CacheOnly))
            fail("cache-only miss must throw MediaCacheException")
        } catch (e: MediaCacheException) {
            assertEquals("CACHE_ONLY_MISS", e.code)
        }
    }

    @Test
    fun networkFirstAlwaysHitsNetwork() {
        server.enqueue(MockResponse().setBody("nf1").setResponseCode(200))
        server.enqueue(MockResponse().setBody("nf2").setResponseCode(200))

        fetchAssertOk("/nf.txt", GetOptions(strategy = CacheStrategy.NetworkFirst()))
        fetchAssertOk("/nf.txt", GetOptions(strategy = CacheStrategy.NetworkFirst()))

        assertEquals(2, server.requestCount)
    }

    // ─── TTL ────────────────────────────────────────────────────

    @Test
    fun explicitTtlZeroExpiresImmediately() {
        server.enqueue(MockResponse().setBody("ttl0-1").setResponseCode(200))
        server.enqueue(MockResponse().setBody("ttl0-2").setResponseCode(200))

        fetchAssertOk("/ttl0.txt", GetOptions(ttl = 0))
        fetchAssertOk("/ttl0.txt")

        assertEquals(2, server.requestCount)
    }

    // ─── custom headers ─────────────────────────────────────────

    @Test
    fun customHeadersSentToServer() {
        server.enqueue(MockResponse().setBody("auth-ok").setResponseCode(200))

        fetchAssertOk("/auth.txt", GetOptions(
            headers = mapOf("Authorization" to "Bearer test-token"),
            strategy = CacheStrategy.NetworkOnly
        ))

        val request = server.takeRequest(5, TimeUnit.SECONDS)
        assertNotNull("Expected HTTP request to arrive at MockWebServer", request)
        assertEquals("Bearer test-token", request!!.getHeader("Authorization"))
    }

    // ─── destroy prevents further use ───────────────────────────

    @Test
    fun destroyedCacheThrowsOnUse() {
        val tmpCache = MediaCache(CacheConfig(
            basePath = File(basePath, "tmp_destroy").absolutePath,
        ))
        tmpCache.destroy()

        try {
            tmpCache.has("key")
            fail("Expected IllegalStateException")
        } catch (e: IllegalStateException) {
            assertTrue(e.message!!.contains("destroyed"))
        }
    }

    @Test
    fun doubleDestroyIsSafe() {
        val tmpCache = MediaCache(CacheConfig(
            basePath = File(basePath, "tmp_double").absolutePath,
        ))
        tmpCache.destroy()
        tmpCache.destroy()
    }

    // ─── bufferedRanges / cachedBytes / isComplete ──────────────

    @Test
    fun bufferedRangesAndCachedBytesWork() {
        server.enqueue(MockResponse().setBody("range-test-data").setResponseCode(200))

        fetchAssertOk("/range.txt")

        cache.bufferedRanges(url("/range.txt"))
        val bytes = cache.cachedBytes(url("/range.txt"))
        assertTrue(bytes > 0)
    }

    // ─── Context constructor ────────────────────────────────────

    @Test
    fun contextConstructorCreatesCache() {
        val ctx = InstrumentationRegistry.getInstrumentation().targetContext
        val contextCache = MediaCache(ctx, maxSizeBytes = 5L * 1024 * 1024)

        val stats = contextCache.stats()
        assertEquals(5L * 1024 * 1024, stats.maxSizeBytes)

        contextCache.destroy()
    }

    // ─── TTL & Cache-Control headers ──────────────────────────────

    @Test
    fun maxAgeCacheFirstRespectsIt() {
        server.enqueue(
            MockResponse().setBody("max-age-data")
                .setResponseCode(200)
                .addHeader("Cache-Control", "max-age=3600")
        )

        val r1 = fetchAssertOk("/maxage.txt")
        assertFalse(r1.fromCache)

        val r2 = fetchAssertOk("/maxage.txt")
        assertTrue(r2.fromCache)
        assertEquals(1, server.requestCount)
    }

    @Test
    fun noStoreIsIgnoredAndCached() {
        // Cross-platform contract (see JS ttl-resolution "no-store is ignored"):
        // fetching through MediaCache means intent to cache, so `no-store` is
        // deliberately ignored - the response IS persisted and a subsequent
        // cache-first read is a hit with no second network request. Use
        // `network-only` to opt out of storage.
        server.enqueue(
            MockResponse().setBody("no-store-1")
                .setResponseCode(200)
                .addHeader("Cache-Control", "no-store")
        )

        fetchAssertOk("/nostore.txt")
        val second = fetchAssertOk("/nostore.txt")
        assertTrue("no-store entry must be served from cache", second.fromCache)
        assertEquals(1, server.requestCount)
    }

    @Test
    fun explicitTtlZeroOverridesServerMaxAge() {
        server.enqueue(
            MockResponse().setBody("ttl0-1")
                .setResponseCode(200)
                .addHeader("Cache-Control", "max-age=3600")
        )
        server.enqueue(
            MockResponse().setBody("ttl0-2")
                .setResponseCode(200)
                .addHeader("Cache-Control", "max-age=3600")
        )

        fetchAssertOk("/ttl0.txt", GetOptions(ttl = 0))
        fetchAssertOk("/ttl0.txt")
        assertEquals(2, server.requestCount)
    }

    @Test
    fun immutableCachesForever() {
        server.enqueue(
            MockResponse().setBody("immutable-data")
                .setResponseCode(200)
                .addHeader("Cache-Control", "immutable")
        )

        val r1 = fetchAssertOk("/immutable.txt")
        assertFalse(r1.fromCache)

        val r2 = fetchAssertOk("/immutable.txt")
        assertTrue(r2.fromCache)
        assertEquals(1, server.requestCount)
    }

    // ─── Stale-While-Revalidate ───────────────────────────────────

    @Test
    fun swrReturnsStaleAndRevalidates() {
        server.enqueue(MockResponse().setBody("swr-v1").setResponseCode(200))
        server.enqueue(MockResponse().setBody("swr-v2").setResponseCode(200))

        val r1 = fetchAssertOk("/swr.txt", GetOptions(ttl = 0))
        assertFalse(r1.fromCache)

        val r2 = fetchAssertOk("/swr.txt", GetOptions(strategy = CacheStrategy.StaleWhileRevalidate))
        assertTrue("SWR should return stale data from cache", r2.fromCache)

        Thread.sleep(1000)
        assertEquals("SWR should have triggered background revalidation", 2, server.requestCount)
    }

    @Test
    fun swrRevalidation304RefreshesTTL() {
        // Initial fetch with ETag + short TTL
        server.enqueue(
            MockResponse().setBody("swr-304-data")
                .setResponseCode(200)
                .addHeader("ETag", "\"v1\"")
                .addHeader("Cache-Control", "max-age=0")
        )
        // Revalidation returns 304 with refreshed max-age
        server.enqueue(
            MockResponse().setResponseCode(304)
                .addHeader("ETag", "\"v1\"")
                .addHeader("Cache-Control", "max-age=3600")
        )

        val r1 = fetchAssertOk("/swr-304.txt")
        assertFalse(r1.fromCache)

        val r2 = fetchAssertOk("/swr-304.txt", GetOptions(strategy = CacheStrategy.StaleWhileRevalidate))
        assertTrue("SWR should return stale data", r2.fromCache)

        Thread.sleep(1500)

        // After 304 revalidation refreshed TTL, cache-first should hit cache
        val r3 = fetchAssertOk("/swr-304.txt")
        assertTrue("Cache-first after SWR 304 should hit refreshed cache", r3.fromCache)
        assertEquals("Only initial fetch + SWR revalidation", 2, server.requestCount)
    }

    @Test
    fun swrRevalidation200UpdatesCachedData() {
        // Initial fetch - short body (8 bytes)
        server.enqueue(
            MockResponse().setBody("old-data")
                .setResponseCode(200)
                .addHeader("Cache-Control", "max-age=0")
        )
        // SWR background revalidation returns longer body (22 bytes)
        server.enqueue(
            MockResponse().setBody("new-data-after-revalid")
                .setResponseCode(200)
                .addHeader("Cache-Control", "max-age=3600")
        )

        val r1 = fetchAssertOk("/swr-200.txt")
        assertEquals("Initial fetch size", 8L, r1.sizeBytes)

        val r2 = fetchAssertOk("/swr-200.txt", GetOptions(strategy = CacheStrategy.StaleWhileRevalidate))
        assertTrue("SWR should return stale data", r2.fromCache)
        assertEquals("SWR returns stale (old) size", 8L, r2.sizeBytes)

        Thread.sleep(1500)

        val r3 = fetchAssertOk("/swr-200.txt")
        assertTrue("Cache-first after SWR 200 update should hit cache", r3.fromCache)
        assertEquals("Cached data should now be the new (longer) version", 22L, r3.sizeBytes)
        assertEquals("Only initial fetch + SWR revalidation", 2, server.requestCount)

        val fileContent = java.io.File(r3.src).readText()
        assertEquals("File on disk should contain new data", "new-data-after-revalid", fileContent)
    }

    // ─── Custom cacheKey ────────────────────────────────────────

    @Test
    fun customCacheKeyStoresUnderDifferentKey() {
        server.enqueue(MockResponse().setBody("custom-key-data").setResponseCode(200))

        fetchAssertOk("/custom.txt", GetOptions(cacheKey = "my-custom-key"))

        assertTrue(cache.has("my-custom-key"))
        assertFalse(cache.has(url("/custom.txt")))
    }

    // ─── Per-request strategy ───────────────────────────────────

    @Test
    fun perRequestStrategyOverridesDefault() {
        server.enqueue(MockResponse().setBody("default-data").setResponseCode(200))
        server.enqueue(MockResponse().setBody("network-data").setResponseCode(200))

        fetchAssertOk("/per-req.txt")
        val r = fetchAssertOk("/per-req.txt", GetOptions(strategy = CacheStrategy.NetworkFirst()))

        assertEquals(2, server.requestCount)
    }

    // ─── ETag / Conditional Revalidation ──────────────────────────

    @Test
    fun etagStoredFromServerResponse() {
        server.enqueue(
            MockResponse().setBody("etag-data")
                .setResponseCode(200)
                .addHeader("ETag", "\"abc123\"")
                .addHeader("Cache-Control", "max-age=3600")
        )

        val r = fetchAssertOk("/etag.txt")
        assertFalse(r.fromCache)

        val entry = cache.getEntry(url("/etag.txt"))
        assertNotNull("Entry should exist after fetch", entry)
    }

    @Test
    fun expiredEtagEntryRefetches() {
        server.enqueue(
            MockResponse().setBody("etag-v1")
                .setResponseCode(200)
                .addHeader("ETag", "\"v1\"")
                .addHeader("Cache-Control", "max-age=0")
        )
        server.enqueue(
            MockResponse().setBody("etag-v2")
                .setResponseCode(200)
                .addHeader("ETag", "\"v2\"")
        )

        fetchAssertOk("/etag-expire.txt")
        fetchAssertOk("/etag-expire.txt")

        assertEquals(2, server.requestCount)
    }

    @Test
    fun etagWithLongMaxAgeCachesNormally() {
        server.enqueue(
            MockResponse().setBody("etag-cached")
                .setResponseCode(200)
                .addHeader("ETag", "\"cached\"")
                .addHeader("Cache-Control", "max-age=3600")
        )

        val r1 = fetchAssertOk("/etag-cached.txt")
        assertFalse(r1.fromCache)

        val r2 = fetchAssertOk("/etag-cached.txt")
        assertTrue(r2.fromCache)
        assertEquals(1, server.requestCount)
    }

    // ─── mapFile (zero-copy mmap) ────────────────────────────────

    @Test
    fun mapFileReturnsDirectByteBuffer() {
        val bodyStr = "hello-mmap-world-1234567890"
        server.enqueue(MockResponse().setBody(bodyStr).setResponseCode(200))

        val result = fetchAssertOk("/mmap.txt")

        val mapped = cache.mapFile(result.cacheKey)
        assertNotNull("mapFile should return non-null for a cached entry", mapped)
        mapped!!.use {
            assertEquals(bodyStr.length, it.size)
            val bytes = ByteArray(it.buffer.remaining())
            it.buffer.get(bytes)
            assertEquals(bodyStr, String(bytes))
        }
    }

    @Test
    fun mapFileReturnsNullForUnknownKey() {
        val mapped = cache.mapFile("nonexistent_key")
        assertNull("mapFile should return null for unknown key", mapped)
    }

    // ─── Signed URL resolver ──────────────────────────────────────

    @Test
    fun signedUrlResolverFetchesSuccessfully() {
        server.enqueue(MockResponse().setBody("signed-payload").setResponseCode(200))

        val result = cache.getBlocking(url("/signed/asset.bin"), GetOptions(
            cacheKey = "signed-key-1",
            resolveSignedUrl = SignedUrlResolver { _ ->
                SignedUrlResult(url = url("/signed/asset.bin?token=valid"))
            }
        ))
        assertNotNull("signed URL fetch should succeed", result)
        assertFalse(result!!.fromCache)
        assertTrue(result.sizeBytes > 0)
    }

    @Test
    fun signedUrlCacheHitByLogicalKey() {
        server.enqueue(MockResponse().setBody("signed-hit-data").setResponseCode(200))

        cache.getBlocking(url("/signed/hit.bin"), GetOptions(
            cacheKey = "signed-hit-key",
            resolveSignedUrl = SignedUrlResolver { _ ->
                SignedUrlResult(url = url("/signed/hit.bin?token=tok1"))
            }
        ))
        val r2 = cache.getBlocking(url("/signed/hit.bin"), GetOptions(
            cacheKey = "signed-hit-key",
            resolveSignedUrl = SignedUrlResolver { _ ->
                SignedUrlResult(url = url("/signed/hit.bin?token=tok2"))
            }
        ))
        assertNotNull(r2)
        assertTrue("Second request should be cache hit", r2!!.fromCache)
        assertEquals(1, server.requestCount)
    }

    @Test
    fun signedUrl403TriggersReResolution() {
        // The free re-resolve fires only for a *reused* (cached, still-unexpired)
        // signature - a 403 on a *freshly* minted URL is a genuine auth error
        // governed by the retry policy (see the C++
        // GetFreshSignedUrl403IsRealNoFreeReResolve test). So we (1) seed a
        // reuse-eligible signature (future expiry, so the store keeps it) and
        // (2) force a network refetch (NETWORK_FIRST) that hits the now-stale
        // reused URL → one free re-resolve to a fresh one.
        server.enqueue(MockResponse().setBody("seed-payload").setResponseCode(200))         // seed: token=A
        server.enqueue(MockResponse().setResponseCode(403).setBody("Forbidden"))            // refetch: reused token=A stale
        server.enqueue(MockResponse().setBody("fresh-payload").setResponseCode(200))        // free re-resolve: token=B

        var callCount = 0
        val futureExpiry = System.currentTimeMillis() + 3_600_000L
        fun options() = GetOptions(
            strategy = CacheStrategy.NetworkFirst(),
            cacheKey = "logical-retry-key",
            resolveSignedUrl = SignedUrlResolver { _ ->
                callCount++
                val token = if (callCount == 1) "A" else "B"
                SignedUrlResult(url = url("/signed/retry.bin?token=$token"), expiresAt = futureExpiry)
            }
        )

        // Seed: resolves token=A (200) and persists it as a reuse-eligible signature.
        val seed = cache.getBlocking("logical-retry-key", options())
        assertNotNull(seed)
        assertEquals("Seed resolves once", 1, callCount)

        // Refetch: NETWORK_FIRST reuses stored token=A → 403 → one free re-resolve to token=B → 200.
        val result = cache.getBlocking("logical-retry-key", options())
        assertNotNull("Should succeed after re-resolution", result)
        assertFalse(result!!.fromCache)
        assertEquals("Reused 403 earns one free re-resolve", 2, callCount)
        assertEquals(3, server.requestCount)
    }

    @Test
    fun onceResolvesOnDownloadCompleted() = runBlocking {
        server.enqueue(MockResponse().setBody("payload").setResponseCode(200))

        val deferred = async(Dispatchers.Default) {
            cache.once(MediaCache.EventType.DOWNLOAD_COMPLETED, timeoutMs = 5_000L)
        }
        delay(50)
        cache.getBlocking(url("/once-ok.bin"), GetOptions())
        val event = deferred.await()
        assertEquals(MediaCache.EventType.DOWNLOAD_COMPLETED, event.type)
        assertTrue(event.sizeBytes > 0)
    }

    @Test
    fun onceTimesOutWhenNoEventFires() = runBlocking {
        var threw: Throwable? = null
        try {
            cache.once(MediaCache.EventType.DOWNLOAD_COMPLETED, timeoutMs = 100L)
        } catch (t: Throwable) {
            threw = t
        }
        assertNotNull("once() should throw on timeout", threw)
        assertTrue(
            "Expected TimeoutCancellationException, got ${threw!!::class.java.name}",
            threw is TimeoutCancellationException
        )
    }

    // ─── teardown race: destroy() must drain in-flight background work ───
    //
    // Regression for a use-after-free that aborted the whole instrumentation
    // process (SIGABRT: "pthread_mutex_lock called on a destroyed mutex" in
    // native EventEmitter::emit). prefetch()/get() run performBlockingGet on a
    // detached coroutine; the native get() is a blocking, non-cancellable JNI
    // call. If destroy() freed the native cache while one was still on the wire,
    // a late DOWNLOAD_COMPLETED emit locked the freed native mutex and crashed.
    // destroy() now cancels + JOINS its background scope first, so the native
    // pointer is never freed out from under an in-flight get(). The test passes
    // simply by not crashing the process.
    @Test
    fun destroyDrainsInFlightPrefetchWithoutCrashing() {
        val n = 24
        repeat(n) { i ->
            server.enqueue(
                MockResponse()
                    .setBody("warm-body-$i".repeat(4096))
                    .setResponseCode(200)
                    // Body delay keeps each fetch parked inside the native call
                    // so destroy() fires while they are genuinely in flight.
                    .setBodyDelay(60, TimeUnit.MILLISECONDS)
            )
        }
        // Fire-and-forget batch: each item runs the full native get() path on a
        // background coroutine parented to the cache's backgroundJob.
        cache.prefetch((0 until n).map { url("/warm_$it") })
        // Let the coroutines enter the blocking native call before we tear down.
        Thread.sleep(30)
        // Must block until every in-flight native call returns, then free.
        // A use-after-free here would abort the process instead of returning.
        cache.destroy()
        // Reaching this line at all means the process survived the teardown.
        assertTrue(true)
    }

    // ─── §P1.5g: concurrent gets on same cold URL ────────────────
    //
    // End-to-end verification of the "deduplicate work, not observability"
    // contract at the Kotlin API surface. The native C++ test
    // `libmediacache/tests/test_concurrent_gets.cpp` covers this at the
    // engine layer with a hermetic blocking HTTP mock; this test pins the
    // same contract across the Kotlin → JNI bridge by holding MockWebServer's
    // response so all K callers pile up inside the native leader gate
    // before the fetch completes.
    @Test
    fun kParallelGetsOnColdUrlShareOneFetchAndStore() {
        val k = 5
        // 200 ms body delay on the single response keeps the leader
        // parked long enough for the K-1 followers to subscribe to the
        // shared in-flight promise. Without this, a fast leader can win
        // the race and stragglers would observe cacheHit.
        server.enqueue(
            MockResponse()
                .setBody("cold-fanin-payload")
                .setResponseCode(200)
                .setBodyDelay(200, TimeUnit.MILLISECONDS)
        )

        val counts = java.util.concurrent.ConcurrentHashMap<Int, java.util.concurrent.atomic.AtomicInteger>()
        val listenerIds = mutableListOf<Int>()
        val types = listOf(
            MediaCache.EventType.MEDIA_REQUESTED,
            MediaCache.EventType.DOWNLOAD_STARTED,
            MediaCache.EventType.DOWNLOAD_COMPLETED,
            MediaCache.EventType.CACHE_MISS,
            MediaCache.EventType.CACHE_HIT,
            MediaCache.EventType.CACHE_STORED,
        )
        for (t in types) {
            listenerIds += cache.on(t, object : EventCallback {
                override fun onEvent(type: Int, cacheKey: String, sizeBytes: Long, percent: Double) {
                    counts.getOrPut(t) { java.util.concurrent.atomic.AtomicInteger(0) }.incrementAndGet()
                }
            })
        }

        try {
            val url = url("/cold-fanin.bin")
            val pool = java.util.concurrent.Executors.newFixedThreadPool(k)
            val results = java.util.Collections.synchronizedList(mutableListOf<CachedMedia?>())
            val futures = (0 until k).map {
                pool.submit<Unit> {
                    results += cache.getBlocking(url, GetOptions())
                }
            }
            for (f in futures) f.get(10, TimeUnit.SECONDS)
            pool.shutdown()

            Thread.sleep(300) // let the event emitter drain queued callbacks

            val sizes = results.mapNotNull { it?.sizeBytes }
            assertEquals("every caller must receive a result", k, sizes.size)
            assertTrue(
                "all K callers should receive identically-sized bytes",
                sizes.all { it == sizes.first() && it > 0 }
            )

            // Work is deduped - exactly 1 HTTP request reached MockWebServer.
            assertEquals(
                "exactly 1 HTTP request should reach the server for K concurrent gets on the same cold URL",
                1, server.requestCount
            )

            // Per-caller events
            assertEquals(
                "mediaRequested must fire once per caller",
                k, counts[MediaCache.EventType.MEDIA_REQUESTED]?.get() ?: 0
            )
            assertEquals(
                "cacheMiss must fire once per caller",
                k, counts[MediaCache.EventType.CACHE_MISS]?.get() ?: 0
            )
            assertEquals(
                "no cacheHit expected - all K callers race on cold key",
                0, counts[MediaCache.EventType.CACHE_HIT]?.get() ?: 0
            )

            // Per-work events
            assertEquals(
                "exactly 1 downloadStarted (work is deduped)",
                1, counts[MediaCache.EventType.DOWNLOAD_STARTED]?.get() ?: 0
            )
            assertEquals(
                "exactly 1 downloadCompleted (work is deduped)",
                1, counts[MediaCache.EventType.DOWNLOAD_COMPLETED]?.get() ?: 0
            )
            assertEquals(
                "exactly 1 cacheStored (work is deduped)",
                1, counts[MediaCache.EventType.CACHE_STORED]?.get() ?: 0
            )
        } finally {
            for (id in listenerIds) cache.removeEventListener(id)
        }
    }

    // ─── §C20-B5 GetOptions per-request shape - priority anchor ──
    //
    // Swift / Flutter / Capacitor / RN all have parallel `priority`
    // tests in their respective harnesses. This is the Kotlin-side
    // anchor closing the field-set parity gap from PRE_RELEASE_AUDIT.md
    // §C20-B5. With `maxConcurrentDownloads = 1` the C++ download
    // manager runs a single worker, so the priority queue's `top()`
    // ordering is the only thing that decides which pending request
    // runs next. We park the slot on a slow blocker, then enqueue
    // three siblings at low → normal → high in inverse priority order
    // so the assertion proves priority - not enqueue-order - drives
    // completion. Pinned eviction-resistance is already covered by
    // EvictionInstrumentedTest.pinnedEntrySurvivesEviction.
    @Test
    fun priorityOrderingDrivesQueueOrder() {
        // Replace the default cache (maxConcurrentDownloads = 0 →
        // unlimited) with one that has a single worker. The setUp/
        // tearDown helpers will still clean basePath/server.
        cache.destroy()
        val priorityBasePath = File(
            InstrumentationRegistry.getInstrumentation().targetContext.cacheDir,
            "test_mc_priority_${System.nanoTime()}"
        ).absolutePath
        val priorityCache = MediaCache(CacheConfig(
            basePath = priorityBasePath,
            maxSizeBytes = 10L * 1024 * 1024,
            strategy = CacheStrategy.CacheFirst,
            maxConcurrentDownloads = 1,
        ))

        try {
            // 4 server-side responses - blocker takes 3.0 s on the wire,
            // others return immediately. The queue inside the C++ engine
            // must therefore order them by `req.priority`.
            server.enqueue(MockResponse()
                .setBody("blocker")
                .setResponseCode(200)
                .setBodyDelay(3000, TimeUnit.MILLISECONDS))
            server.enqueue(MockResponse().setBody("low").setResponseCode(200))
            server.enqueue(MockResponse().setBody("normal").setResponseCode(200))
            server.enqueue(MockResponse().setBody("high").setResponseCode(200))

            val pool = java.util.concurrent.Executors.newFixedThreadPool(4)
            val order = java.util.Collections.synchronizedList(mutableListOf<String>())

            // Park slot 0 on the blocker first so the queue actually has
            // pending work for priority to act on. Use NORMAL so it
            // doesn't accidentally get bumped if a later HIGH request
            // beats it to the queue.
            val blockerFuture = pool.submit {
                priorityCache.getBlocking(
                    server.url("/blocker.txt").toString(),
                    GetOptions(priority = DownloadPriority.NORMAL),
                )
            }
            // Wait for the worker to actually pick the blocker up, rather
            // than sleeping 50 ms and hoping. The whole assertion rests on
            // this: with the only slot still free, the first sibling to
            // arrive runs straight away and priority never gets a say -
            // which is what a loaded CI emulator produced for the Capacitor
            // twin of this test, read there as a priority bug.
            assertTrue(
                "the blocker never took the only download slot, so nothing " +
                    "below would be measuring priority",
                waitUntil { priorityCache.stats().activeDownloads >= 1 },
            )

            // Submit in inverse priority order on purpose: enqueue order
            // is low → normal → high but completion order should reorder
            // to high → normal → low because of the C++ priority queue.
            val followUps = listOf(
                Triple("/low.txt", DownloadPriority.LOW, "low"),
                Triple("/normal.txt", DownloadPriority.NORMAL, "normal"),
                Triple("/high.txt", DownloadPriority.HIGH, "high"),
            ).map { (path, prio, tag) ->
                pool.submit {
                    priorityCache.getBlocking(
                        server.url(path).toString(),
                        GetOptions(priority = prio),
                    )
                    order.add(tag)
                }
            }

            // All three have to be waiting *together* before the slot frees,
            // or the queue never has to choose between them. Checked rather
            // than assumed, so a device too slow to get them there says so
            // instead of failing as a wrong order.
            val allQueued = waitUntil { priorityCache.stats().queuedDownloads >= 3 }

            // Must be > 3.0 s blocker delay + 3 instant responses, with
            // headroom for thread scheduling on slow CI hosts.
            blockerFuture.get(15, TimeUnit.SECONDS)
            for (f in followUps) f.get(15, TimeUnit.SECONDS)
            pool.shutdown()

            assertTrue(
                "only some siblings reached the queue before the blocker " +
                    "finished, so the queue never had to order all three; " +
                    "completion order was $order",
                allQueued,
            )
            assertEquals(
                "expected priority queue to reorder pending work to high → normal → low, got $order",
                listOf("high", "normal", "low"),
                order.toList(),
            )
        } finally {
            priorityCache.destroy()
            File(priorityBasePath).deleteRecursively()
            // Re-create the default `cache` so tearDown's destroy() call
            // is a no-op rather than NPE.
            cache = MediaCache(CacheConfig(
                basePath = basePath,
                maxSizeBytes = 10L * 1024 * 1024,
                strategy = CacheStrategy.CacheFirst,
            ))
        }
    }
}
