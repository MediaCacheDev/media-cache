package dev.mediacache

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Pure-JVM tests for [PutOptions], [RequestDefaults], and the JSON-parse path
 * for the new persisted `requestDefaults` fields surfaced on `CacheEntry`.
 *
 * These complement the instrumented tests (`MediaCachePutInstrumentedTest`)
 * which exercise the round-trip through the JNI bridge - here we just check
 * the Kotlin-side data shape so future tweaks don't silently regress
 * defaults / nullability.
 */
class PutOptionsParsingTest {

    @Test
    fun `PutOptions defaults match GetOptions baseline`() {
        val opts = PutOptions()
        assertEquals(CacheStrategy.CacheFirst, opts.strategy)
        assertNull(opts.ttl)
        assertNull(opts.cacheKey)
        assertFalse(opts.ignoreServerHeaders)
        assertTrue(opts.tags.isEmpty())
        assertTrue(opts.headers.isEmpty())
        assertFalse(opts.pinned)
        assertNull(opts.includeQueryString)
        assertEquals(DownloadPriority.NORMAL, opts.priority)
        assertNull(opts.retry)
        assertNull(opts.credentials)
        assertNull(opts.naming)
        assertNull(opts.filename)
        assertNull(opts.version)
    }

    @Test
    fun `PutOptions can be fully configured`() {
        val opts = PutOptions(
            strategy = CacheStrategy.StaleWhileRevalidate,
            ttl = 3600L,
            cacheKey = "https://example.test/key",
            ignoreServerHeaders = true,
            tags = listOf("avatar", "v2"),
            headers = mapOf("Authorization" to "Bearer x"),
            pinned = true,
            includeQueryString = false,
            priority = DownloadPriority.HIGH,
            retry = RetryConfig(http = HttpRetryConfig(maxRetries = 3)),
            credentials = "include",
            naming = "uuid",
            filename = "user.png",
            version = "v2",
        )
        assertEquals(CacheStrategy.StaleWhileRevalidate, opts.strategy)
        assertEquals(3600L, opts.ttl)
        assertEquals("Bearer x", opts.headers["Authorization"])
        assertEquals("include", opts.credentials)
    }

    @Test
    fun `RequestDefaults defaults are all unset`() {
        val rd = RequestDefaults()
        assertNull(rd.strategy)
        assertNull(rd.priority)
        assertNull(rd.ignoreServerHeaders)
        assertNull(rd.includeQueryString)
        assertNull(rd.credentials)
        assertNull(rd.naming)
        assertNull(rd.headers)
        assertFalse(rd.refetchable)
    }

    @Test
    fun `parseCacheEntry surfaces requestDefaults from JSON payload`() {
        // Mirrors the wire shape emitted by `appendRequestDefaultsJson` in
        // jni_bridge.cpp - keep these keys in lock-step with that helper.
        val json = JSONObject().apply {
            put("cacheKey", "k1")
            put("url", "https://e.test/x")
            put("requestDefaults", JSONObject().apply {
                put("strategy", "network-first")
                put("priority", "low")
                put("ignoreServerHeaders", true)
                put("includeQueryString", false)
                put("credentials", "include")
                put("naming", "uuid")
                put("headers", JSONObject(mapOf("X-Auth" to "tok")))
                put("refetchable", true)
            })
        }

        val entry = invokeParseCacheEntry(json)
        val rd = entry.requestDefaults
        assertEquals(CacheStrategy.NetworkFirst(), rd.strategy)
        assertEquals(DownloadPriority.LOW, rd.priority)
        assertEquals(true, rd.ignoreServerHeaders)
        assertEquals(false, rd.includeQueryString)
        assertEquals("include", rd.credentials)
        assertEquals("uuid", rd.naming)
        assertNotNull(rd.headers)
        assertEquals("tok", rd.headers!!["X-Auth"])
        assertTrue(rd.refetchable)
    }

    @Test
    fun `parseCacheEntry treats missing requestDefaults keys as unset`() {
        val json = JSONObject().apply {
            put("cacheKey", "k2")
            put("url", "")
            // No strategy / priority / headers - matches an old persisted entry
        }

        val entry = invokeParseCacheEntry(json)
        val rd = entry.requestDefaults
        assertNull(rd.strategy)
        assertNull(rd.priority)
        assertNull(rd.ignoreServerHeaders)
        assertNull(rd.includeQueryString)
        assertNull(rd.credentials)
        assertNull(rd.naming)
        assertNull(rd.headers)
        assertFalse(rd.refetchable)
    }

    @Test
    fun `parseCacheEntry surfaces version, tags and retry`() {
        // These three are what the C ABI has carried on every entry all along
        // and each binding dropped a different subset of.
        val json = JSONObject().apply {
            put("cacheKey", "k3")
            put("url", "https://e.test/y")
            put("tags", org.json.JSONArray(listOf("hero", "above-fold")))
            put("requestDefaults", JSONObject().apply {
                put("version", "v9")
                put("retry", JSONObject().apply {
                    put("transport", JSONObject().apply {
                        put("enabled", true)
                        put("maxRetries", 5)
                        put("backoff", "linear")
                    })
                    put("http", JSONObject().apply {
                        put("enabled", true)
                        put("maxRetries", 2)
                    })
                })
                put("refetchable", true)
            })
        }

        val entry = invokeParseCacheEntry(json)
        assertEquals(listOf("hero", "above-fold"), entry.tags)
        assertEquals("v9", entry.requestDefaults.version)
        val retry = entry.requestDefaults.retry
        assertNotNull(retry)
        assertEquals(5, retry!!.transport?.maxRetries)
        assertEquals(RetryBackoff.LINEAR, retry.transport?.backoff)
        assertEquals(2, retry.http?.maxRetries)
    }

    @Test
    fun `parseCacheEntry leaves retry null when the bridge sent none`() {
        val json = JSONObject().apply {
            put("cacheKey", "k4")
            put("url", "https://e.test/z")
        }
        val entry = invokeParseCacheEntry(json)
        // Unset, not an empty policy: the resolver has to fall through to
        // cache config, and a default-constructed RetryConfig would override it.
        assertNull(entry.requestDefaults.retry)
        assertTrue(entry.tags.isEmpty())
    }

    @Test
    fun `RetryConfig survives the serialize-parse round trip the entry wire uses`() {
        val original = RetryConfig(
            transport = TransportRetryConfig(maxRetries = 4, backoff = RetryBackoff.FIXED),
            http = HttpRetryConfig(enabled = true, maxRetries = 1),
        )
        val decoded = RetryConfig.fromJsonString(original.toJsonString())
        assertNotNull(decoded)
        assertEquals(4, decoded!!.transport?.maxRetries)
        assertEquals(RetryBackoff.FIXED, decoded.transport?.backoff)
        assertEquals(true, decoded.http?.enabled)
        assertEquals(1, decoded.http?.maxRetries)
    }

    /**
     * The production parser, not a copy of it. This was an inline mirror for
     * as long as `parseCacheEntry` was a private instance method - and the
     * mirror drifted, never learning about `version`, so these tests passed
     * while asserting on a shape the bridge had stopped emitting. The real
     * ones are `internal` on the companion now.
     */
    private fun invokeParseCacheEntry(obj: JSONObject): CacheEntry =
        MediaCache.parseCacheEntry(obj)
}
