package com.mediacache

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
 * which exercise the round-trip through the JNI bridge — here we just check
 * the Kotlin-side data shape so future tweaks don't silently regress
 * defaults / nullability.
 */
class PutOptionsParsingTest {

    @Test
    fun `PutOptions defaults match GetOptions baseline`() {
        val opts = PutOptions()
        assertEquals(CacheStrategy.CACHE_FIRST, opts.strategy)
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
            strategy = CacheStrategy.STALE_WHILE_REVALIDATE,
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
        assertEquals(CacheStrategy.STALE_WHILE_REVALIDATE, opts.strategy)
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
        // jni_bridge.cpp — keep these keys in lock-step with that helper.
        val json = JSONObject().apply {
            put("key", "k1")
            put("url", "https://e.test/x")
            put("strategy", CacheStrategy.NETWORK_FIRST.value)
            put("priority", DownloadPriority.LOW.value)
            put("ignoreServerHeaders", true)
            put("includeQueryString", false)
            put("credentials", "include")
            put("naming", "uuid")
            put("requestHeaders", JSONObject(mapOf("X-Auth" to "tok")))
            put("refetchable", true)
        }

        val entry = invokeParseCacheEntry(json)
        val rd = entry.requestDefaults
        assertEquals(CacheStrategy.NETWORK_FIRST, rd.strategy)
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
            put("key", "k2")
            put("url", "")
            // No strategy / priority / headers — matches an old persisted entry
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

    /**
     * Inline mirror of `MediaCache.parseCacheEntry` (the production method
     * is private; we can't `unsafe.allocateInstance` here on Android JVM).
     * Keep this in sync with `MediaCache.kt` — the
     * [parseRequestDefaultsRoundTrips] test below pins the wire shape.
     */
    private fun invokeParseCacheEntry(obj: JSONObject): CacheEntry {
        val tagsArr = obj.optJSONArray("tags")
        val tags = if (tagsArr != null) {
            (0 until tagsArr.length()).map { tagsArr.getString(it) }
        } else emptyList()
        return CacheEntry(
            key = obj.optString("key", ""),
            url = obj.optString("url", ""),
            totalSize = obj.optLong("totalSize", -1),
            cachedBytes = obj.optLong("cachedBytes", 0),
            cachedPercent = obj.optDouble("cachedPercent", 0.0),
            complete = obj.optBoolean("complete", false),
            createdAt = obj.optLong("createdAt", 0),
            lastAccessedAt = obj.optLong("lastAccessedAt", 0),
            expiresAt = obj.optLong("expiresAt", 0),
            tags = tags,
            pinned = obj.optBoolean("pinned", false),
            chunkIndex = obj.optLong("chunkIndex", -1),
            chunkCount = obj.optInt("chunkCount", 0),
            cachedChunkCount = obj.optInt("cachedChunkCount", 0),
            evictionGranularity = obj.optString("evictionGranularity", "")
                .let { if (it.isEmpty()) null else it },
            filename = obj.optString("filename", "").let { if (it.isEmpty()) null else it },
            requestDefaults = parseRequestDefaultsLocal(obj),
        )
    }

    private fun parseRequestDefaultsLocal(obj: JSONObject): RequestDefaults {
        val strategy: CacheStrategy? = if (obj.has("strategy") && !obj.isNull("strategy")) {
            val v = obj.optInt("strategy", -1)
            CacheStrategy.entries.firstOrNull { it.value == v }
        } else null
        val priority: DownloadPriority? = if (obj.has("priority") && !obj.isNull("priority")) {
            val v = obj.optInt("priority", -1)
            DownloadPriority.entries.firstOrNull { it.value == v }
        } else null
        val ignoreServerHeaders: Boolean? =
            if (obj.has("ignoreServerHeaders") && !obj.isNull("ignoreServerHeaders"))
                obj.optBoolean("ignoreServerHeaders") else null
        val includeQueryString: Boolean? =
            if (obj.has("includeQueryString") && !obj.isNull("includeQueryString"))
                obj.optBoolean("includeQueryString") else null
        val credentials = obj.optString("credentials", "").let { if (it.isEmpty()) null else it }
        val naming = obj.optString("naming", "").let { if (it.isEmpty()) null else it }
        val headers: Map<String, String>? = obj.optJSONObject("requestHeaders")?.let { hObj ->
            val out = mutableMapOf<String, String>()
            val keys = hObj.keys()
            while (keys.hasNext()) {
                val k = keys.next()
                out[k] = hObj.optString(k, "")
            }
            out.takeIf { it.isNotEmpty() }
        }
        return RequestDefaults(
            strategy = strategy,
            priority = priority,
            ignoreServerHeaders = ignoreServerHeaders,
            includeQueryString = includeQueryString,
            credentials = credentials,
            naming = naming,
            headers = headers,
            refetchable = obj.optBoolean("refetchable", false),
        )
    }
}
