package dev.mediacache

import org.junit.Assert.*
import org.junit.Test

/**
 * Pure-JVM tests for [VideoMemberStoreConfig.forPlayer] - the config every
 * video player (Flutter, RN, Capacitor) opens for an HLS/DASH source. The
 * player's request has to reach the parent entry, or an adaptive video
 * silently ignores options a progressive play of the same video honours.
 */
class VideoMemberStoreConfigForPlayerTest {

    @Test
    fun `carries every request field onto the parent entry`() {
        val retry = RetryConfig(transport = TransportRetryConfig(maxRetries = 7))
        val timeouts = TransportTimeouts(connectMs = 5_000, stallMs = 60_000)
        val request = GetOptions(
            ttl = 600,
            ignoreServerHeaders = true,
            tags = listOf("feed"),
            headers = mapOf("Authorization" to "Bearer x"),
            pinned = true,
            includeQueryString = false,
            priority = DownloadPriority.HIGH,
            retry = retry,
            timeouts = timeouts,
            version = "v2",
        )

        val config = VideoMemberStoreConfig.forPlayer(
            request, CacheStrategy.NetworkFirst(), "hls", "video-1", VideoShape.CHUNK, 1_048_576,
        )

        assertEquals(CacheStrategy.NetworkFirst(), config.strategy)
        assertEquals("hls", config.format)
        assertEquals("video-1", config.cacheKey)
        assertEquals(VideoShape.CHUNK, config.videoEvictionMode)
        assertEquals(1_048_576L, config.chunkSizeBytes)
        assertEquals(mapOf("Authorization" to "Bearer x"), config.headers)
        assertFalse(config.includeQueryString)
        assertEquals(600L, config.ttl)
        assertEquals(listOf("feed"), config.tags)
        assertTrue(config.pinned)
        assertEquals(DownloadPriority.HIGH, config.priority)
        assertEquals(true, config.ignoreServerHeaders)
        assertEquals(retry, config.retry)
        assertEquals(timeouts, config.timeouts)
        assertEquals("v2", config.version)
    }

    @Test
    fun `request defaults inherit instead of overriding`() {
        val config = VideoMemberStoreConfig.forPlayer(
            GetOptions(), CacheStrategy.CacheFirst, "dash", null, null, 0,
        )

        assertNull(config.priority)
        assertNull(config.ignoreServerHeaders)
        assertNull(config.ttl)
        assertNull(config.retry)
        assertNull(config.timeouts)
        assertTrue(config.includeQueryString)
        assertTrue(config.tags.isEmpty())
        assertFalse(config.pinned)
    }

    @Test
    fun `no request yields the plain defaults`() {
        val config = VideoMemberStoreConfig.forPlayer(
            null, CacheStrategy.CacheFirst, "hls", null, null, 0,
        )

        assertEquals(
            VideoMemberStoreConfig(strategy = CacheStrategy.CacheFirst, format = "hls"),
            config,
        )
    }

    @Test
    fun `a serialized player bundle reaches the member store`() {
        val bundle = """
            {"ttl":120,"ignoreServerHeaders":1,"tags":["a"],"pinned":true,"priority":0,
             "retryConfigJson":"{\"transport\":{\"maxRetries\":2}}",
             "timeouts":{"stallMs":45000}}
        """.trimIndent()
        val request = StreamingSessionOptions.fromJsonString(bundle)?.request

        val config = VideoMemberStoreConfig.forPlayer(
            request, CacheStrategy.CacheFirst, "hls", null, null, 0,
        )

        assertEquals(120L, config.ttl)
        assertEquals(true, config.ignoreServerHeaders)
        assertEquals(listOf("a"), config.tags)
        assertTrue(config.pinned)
        assertEquals(DownloadPriority.HIGH, config.priority)
        assertEquals(2, config.retry?.transport?.maxRetries)
        assertEquals(TransportTimeouts(stallMs = 45_000), config.timeouts)
    }
}
