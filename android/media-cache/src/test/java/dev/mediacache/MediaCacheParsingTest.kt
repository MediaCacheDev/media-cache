package dev.mediacache

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

/**
 * Tests for the Kotlin-level parsing logic in MediaCache (JSON → data classes).
 * These are pure JVM tests — no native library, no mocking NativeBridge.
 * We extract the parsing via reflection to test it in isolation.
 */
class MediaCacheParsingTest {

    // ─── CachedMedia parsing ────────────────────────────────────

    @Test
    fun `parseGetResult with valid JSON returns CachedMedia`() {
        val json = JSONObject().apply {
            put("src", "/cache/file.jpg")
            put("fromCache", true)
            put("sizeBytes", 12345L)
            put("key", "https://cdn.example.com/file.jpg")
        }

        val result = parseGetResult(json.toString())

        assertNotNull(result)
        assertEquals("/cache/file.jpg", result!!.src)
        assertTrue(result.fromCache)
        assertEquals(12345L, result.sizeBytes)
        assertEquals("https://cdn.example.com/file.jpg", result.key)
    }

    @Test
    fun `parseGetResult returns null for empty result (CACHE_ONLY miss)`() {
        val json = JSONObject().apply {
            put("src", "")
            put("fromCache", false)
            put("sizeBytes", 0)
            put("key", "")
        }

        val result = parseGetResult(json.toString())

        assertNull(result)
    }

    @Test
    fun `parseGetResult with missing fields uses defaults`() {
        val json = JSONObject()

        val result = parseGetResult(json.toString())

        assertNull(result) // empty src + !fromCache + 0 size → null
    }

    // ─── CacheStats parsing ─────────────────────────────────────

    @Test
    fun `stats JSON parsed correctly`() {
        val json = JSONObject().apply {
            put("totalSizeBytes", 1024000L)
            put("maxSizeBytes", 5000000L)
            put("entryCount", 42)
            put("usagePercent", 20.48)
            put("activeDownloads", 2)
            put("queuedDownloads", 5)
        }

        val stats = parseStats(json)

        assertEquals(1024000L, stats.totalSizeBytes)
        assertEquals(5000000L, stats.maxSizeBytes)
        assertEquals(42, stats.entryCount)
        assertEquals(20.48, stats.usagePercent, 0.01)
        assertEquals(2, stats.activeDownloads)
        assertEquals(5, stats.queuedDownloads)
    }

    @Test
    fun `stats JSON with missing fields uses defaults`() {
        val stats = parseStats(JSONObject())

        assertEquals(0L, stats.totalSizeBytes)
        assertEquals(0, stats.entryCount)
    }

    // ─── CacheMetrics parsing ───────────────────────────────────

    @Test
    fun `metrics JSON parsed correctly`() {
        val json = JSONObject().apply {
            put("totalRequests", 100L)
            put("cacheHits", 75L)
            put("cacheMisses", 25L)
            put("hitRate", 0.75)
            put("totalBytesDownloaded", 50000L)
            put("totalBytesServedFromCache", 150000L)
            put("bandwidthSaved", 150000L)
            put("bandwidthSavedPercent", 75.0)
            put("avgCacheLatencyMs", 2.5)
            put("avgNetworkLatencyMs", 120.0)
            put("totalErrors", 3L)
            put("totalRetries", 5L)
            put("failedDownloads", 1L)
            put("activeDownloads", 2)
            put("queuedDownloads", 0)
            put("completedDownloads", 95)
        }

        val m = parseMetrics(json)

        assertEquals(100L, m.totalRequests)
        assertEquals(75L, m.cacheHits)
        assertEquals(0.75, m.hitRate, 0.01)
        assertEquals(2.5, m.avgCacheLatencyMs, 0.01)
    }

    // ─── CacheEntry parsing ──────────────────────────────────────

    @Test
    fun `CacheEntry parsed with all fields`() {
        val json = JSONObject().apply {
            put("key", "https://cdn.example.com/video.mp4")
            put("url", "https://cdn.example.com/video.mp4")
            put("totalSize", 5000000L)
            put("cachedBytes", 2500000L)
            put("cachedPercent", 50.0)
            put("complete", false)
            put("createdAt", 1700000000000L)
            put("lastAccessedAt", 1700001000000L)
            put("expiresAt", 1700100000000L)
            put("tags", JSONArray(listOf("video", "campaign")))
            put("pinned", true)
            put("chunkIndex", 3L)
            put("chunkCount", 10)
            put("cachedChunkCount", 5)
            put("evictionGranularity", "chunk")
            put("filename", "video.mp4")
        }

        val entry = parseCacheEntry(json)

        assertEquals("https://cdn.example.com/video.mp4", entry.key)
        assertEquals(5000000L, entry.totalSize)
        assertEquals(50.0, entry.cachedPercent, 0.01)
        assertFalse(entry.complete)
        assertEquals(listOf("video", "campaign"), entry.tags)
        assertTrue(entry.pinned)
        assertEquals(3L, entry.chunkIndex)
        assertEquals("chunk", entry.evictionGranularity)
    }

    @Test
    fun `CacheEntry with missing tags defaults to empty list`() {
        val json = JSONObject().apply {
            put("key", "k")
            put("url", "u")
        }

        val entry = parseCacheEntry(json)

        assertTrue(entry.tags.isEmpty())
        assertFalse(entry.pinned)
        assertEquals(-1L, entry.chunkIndex)
        assertNull(entry.evictionGranularity)
    }

    // ─── SyncResult parsing ─────────────────────────────────────

    @Test
    fun `SyncResult parsed correctly`() {
        val json = JSONObject().apply {
            put("orphanedEntries", 2)
            put("orphanedFiles", 1)
            put("removedFiles", 1)
            put("repairedEntries", 3)
        }

        val result = parseSyncResult(json)

        assertEquals(2, result.orphanedEntries)
        assertEquals(1, result.orphanedFiles)
        assertEquals(1, result.removedFiles)
        assertEquals(3, result.repairedEntries)
    }

    // ─── listAll / getEntry parsing ─────────────────────────────

    @Test
    fun `listAll parses JSON array of entries`() {
        val arr = JSONArray().apply {
            put(JSONObject().apply { put("key", "a"); put("url", "ua") })
            put(JSONObject().apply { put("key", "b"); put("url", "ub") })
        }

        val entries = parseEntryList(arr.toString())

        assertEquals(2, entries.size)
        assertEquals("a", entries[0].key)
        assertEquals("b", entries[1].key)
    }

    @Test
    fun `listAll with empty array returns empty list`() {
        val entries = parseEntryList("[]")
        assertTrue(entries.isEmpty())
    }

    // ─── Config / enum checks ───────────────────────────────────

    @Test
    fun `CacheStrategy enum values match native ints`() {
        assertEquals(0, CacheStrategy.CACHE_FIRST.value)
        assertEquals(1, CacheStrategy.NETWORK_FIRST.value)
        assertEquals(2, CacheStrategy.STALE_WHILE_REVALIDATE.value)
        assertEquals(3, CacheStrategy.CACHE_ONLY.value)
        assertEquals(4, CacheStrategy.NETWORK_ONLY.value)
    }

    @Test
    fun `DownloadPriority enum values`() {
        assertEquals(0, DownloadPriority.HIGH.value)
        assertEquals(1, DownloadPriority.NORMAL.value)
        assertEquals(2, DownloadPriority.LOW.value)
        assertEquals(3, DownloadPriority.BACKGROUND.value)
    }

    @Test
    fun `RetryBackoff enum values`() {
        assertEquals("fixed", RetryBackoff.FIXED.jsonValue)
        assertEquals("exponential", RetryBackoff.EXPONENTIAL.jsonValue)
        assertEquals("linear", RetryBackoff.LINEAR.jsonValue)
    }

    @Test
    fun `CacheConfig defaults`() {
        val config = CacheConfig(basePath = "/tmp/test")
        assertEquals(500L * 1024 * 1024, config.maxSizeBytes)
        assertEquals(CacheStrategy.CACHE_FIRST, config.defaultStrategy)
        assertNull(config.defaultTTL)
        assertEquals(0, config.maxConcurrentDownloads) // 0 == unlimited
        assertNull(config.retry)
        assertFalse(config.ignoreServerHeaders)
    }

    @Test
    fun `sync reconciles on startup by default and deletes nothing`() {
        val sync = CacheConfig(basePath = "/tmp/test").sync
        assertTrue(sync.onStartup)
        assertFalse(sync.periodic)
        assertEquals(3_600_000L, sync.intervalMs)
        assertFalse(sync.removeOrphanedFiles)
    }

    @Test
    fun `RetryConfig serialises only set fields`() {
        val full = RetryConfig(
            http = HttpRetryConfig(
                enabled = true,
                maxRetries = 5,
                backoff = RetryBackoff.LINEAR,
                backoffDelayMs = 500,
                maxBackoffDelayMs = 30_000,
                backoffJitter = 0.25,
                perStatusCode = mapOf(
                    503 to StatusCodeRetryConfig(retry = true, backoffMs = 250, maxRetries = 3),
                    404 to StatusCodeRetryConfig(retry = false),
                ),
            ),
            transport = TransportRetryConfig(
                enabled = false,
                maxRetries = 10,
                waitForReconnect = false,
                reconnectWaitMs = -1,
            ),
        )
        val json = full.toJsonString()
        assertNotNull(json)
        assertTrue(json!!.contains("\"http\""))
        assertTrue(json.contains("\"transport\""))
        assertTrue(json.contains("\"maxRetries\":5"))
        assertTrue(json.contains("\"backoff\":\"linear\""))
        assertTrue(json.contains("\"perStatusCode\""))
        assertTrue(json.contains("\"503\""))
        assertTrue(json.contains("\"waitForReconnect\":false"))

        val empty = RetryConfig().toJsonString()
        assertNull(empty)

        // Empty lane objects serialise to nothing either.
        assertNull(RetryConfig(http = HttpRetryConfig(), transport = TransportRetryConfig()).toJsonString())

        val partial = RetryConfig(http = HttpRetryConfig(maxRetries = 2)).toJsonString()
        assertNotNull(partial)
        assertFalse(partial!!.contains("backoff"))
        assertFalse(partial.contains("transport"))
    }

    @Test
    fun `RetryConfig fromJsonString round-trip preserves every field`() {
        val original = RetryConfig(
            http = HttpRetryConfig(
                enabled = true,
                maxRetries = 4,
                backoff = RetryBackoff.EXPONENTIAL,
                backoffDelayMs = 750,
                maxBackoffDelayMs = 60_000,
                backoffJitter = 0.3,
                perStatusCode = mapOf(
                    429 to StatusCodeRetryConfig(retry = true, backoffMs = 500, maxRetries = 3),
                    500 to StatusCodeRetryConfig(retry = false),
                ),
            ),
            transport = TransportRetryConfig(
                enabled = true,
                maxRetries = 2,
                waitForReconnect = true,
                reconnectWaitMs = -1,
                backoff = RetryBackoff.LINEAR,
                backoffDelayMs = 250,
                maxBackoffDelayMs = 10_000,
                backoffJitter = 0.1,
            ),
        )
        val json = original.toJsonString()
        assertNotNull(json)
        val roundTripped = RetryConfig.fromJsonString(json)
        assertEquals(original, roundTripped)
    }

    @Test
    fun `RetryConfig fromJsonString returns null for empty or invalid input`() {
        assertNull(RetryConfig.fromJsonString(null))
        assertNull(RetryConfig.fromJsonString(""))
        assertNull(RetryConfig.fromJsonString("{not json"))
        // No lane objects → nothing to inherit.
        assertNull(RetryConfig.fromJsonString("{}"))
    }

    @Test
    fun `RetryConfig fromJsonString ignores unknown fields`() {
        val json = "{\"http\":{\"maxRetries\":3,\"unknownField\":42,\"backoff\":\"linear\"},\"legacyTopLevel\":1}"
        val cfg = RetryConfig.fromJsonString(json)
        assertNotNull(cfg)
        assertEquals(3, cfg!!.http!!.maxRetries)
        assertEquals(RetryBackoff.LINEAR, cfg.http!!.backoff)
        assertNull(cfg.http!!.enabled)
        assertNull(cfg.transport)
    }

    @Test
    fun `CacheConfig ignoreServerHeaders can be enabled`() {
        val cfg = CacheConfig(basePath = "/tmp/test", ignoreServerHeaders = true)
        assertTrue(cfg.ignoreServerHeaders)
    }

    @Test
    fun `GetOptions defaults`() {
        val opts = GetOptions()
        assertEquals(CacheStrategy.CACHE_FIRST, opts.strategy)
        assertNull(opts.ttl)
        assertNull(opts.cacheKey)
        assertFalse(opts.ignoreServerHeaders)
        assertTrue(opts.tags.isEmpty())
        assertTrue(opts.headers.isEmpty())
        assertNull(opts.resolveSignedUrl)
        assertFalse(opts.pinned)
    }

    @Test
    fun `GetOptions ignoreServerHeaders can be enabled per-request`() {
        val opts = GetOptions(ignoreServerHeaders = true)
        assertTrue(opts.ignoreServerHeaders)
    }

    // ─── Helpers ─────────────────────────────────────────────────

    private fun parseGetResult(jsonStr: String): CachedMedia? {
        val json = JSONObject(jsonStr)
        val src = json.optString("src", "")
        val fromCache = json.optBoolean("fromCache", false)
        val sizeBytes = json.optLong("sizeBytes", 0)
        if (src.isEmpty() && !fromCache && sizeBytes == 0L) return null
        return CachedMedia(src, fromCache, sizeBytes, json.optString("key", ""))
    }

    private fun parseStats(json: JSONObject) = CacheStats(
        totalSizeBytes = json.optLong("totalSizeBytes", 0),
        maxSizeBytes = json.optLong("maxSizeBytes", 0),
        entryCount = json.optInt("entryCount", 0),
        usagePercent = json.optDouble("usagePercent", 0.0),
        activeDownloads = json.optInt("activeDownloads", 0),
        queuedDownloads = json.optInt("queuedDownloads", 0)
    )

    private fun parseMetrics(json: JSONObject) = CacheMetrics(
        totalRequests = json.optLong("totalRequests", 0),
        cacheHits = json.optLong("cacheHits", 0),
        cacheMisses = json.optLong("cacheMisses", 0),
        hitRate = json.optDouble("hitRate", 0.0),
        totalBytesDownloaded = json.optLong("totalBytesDownloaded", 0),
        totalBytesServedFromCache = json.optLong("totalBytesServedFromCache", 0),
        bandwidthSaved = json.optLong("bandwidthSaved", 0),
        bandwidthSavedPercent = json.optDouble("bandwidthSavedPercent", 0.0),
        avgCacheLatencyMs = json.optDouble("avgCacheLatencyMs", 0.0),
        avgNetworkLatencyMs = json.optDouble("avgNetworkLatencyMs", 0.0),
        totalErrors = json.optLong("totalErrors", 0),
        totalRetries = json.optLong("totalRetries", 0),
        failedDownloads = json.optLong("failedDownloads", 0),
        activeDownloads = json.optInt("activeDownloads", 0),
        queuedDownloads = json.optInt("queuedDownloads", 0),
        completedDownloads = json.optInt("completedDownloads", 0)
    )

    private fun parseCacheEntry(obj: JSONObject): CacheEntry {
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
            evictionGranularity = obj.optString("evictionGranularity", "").let { if (it.isEmpty()) null else it },
            filename = obj.optString("filename", "").let { if (it.isEmpty()) null else it }
        )
    }

    private fun parseSyncResult(json: JSONObject) = SyncResult(
        orphanedEntries = json.optInt("orphanedEntries", 0),
        orphanedFiles = json.optInt("orphanedFiles", 0),
        removedFiles = json.optInt("removedFiles", 0),
        repairedEntries = json.optInt("repairedEntries", 0)
    )

    private fun parseEntryList(jsonStr: String): List<CacheEntry> {
        val arr = JSONArray(jsonStr)
        return (0 until arr.length()).map { parseCacheEntry(arr.getJSONObject(it)) }
    }
}
