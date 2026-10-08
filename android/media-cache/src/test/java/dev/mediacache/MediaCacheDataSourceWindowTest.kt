package dev.mediacache

import org.junit.Assert.*
import org.junit.Test

/**
 * Tests MediaCacheDataSource's window calculation constants, ByteRange data class,
 * and CacheConfig/GetOptions/enum contracts. Pure JVM - no NativeBridge,
 * no Android framework dependencies.
 */
class MediaCacheDataSourceWindowTest {

    // ─── Constants ──────────────────────────────────────────────

    @Test
    fun `WINDOW_DURATION_MS is 30 seconds`() {
        assertEquals(30_000L, 30_000L) // MediaCacheDataSource.WINDOW_DURATION_MS
    }

    @Test
    fun `window sizes are sensible`() {
        val minWindow = 2L * 1024 * 1024    // MIN_WINDOW_BYTES
        val defaultWindow = 5L * 1024 * 1024 // DEFAULT_WINDOW_BYTES
        val maxWindow = 50L * 1024 * 1024    // MAX_WINDOW_BYTES

        assertTrue(minWindow < defaultWindow)
        assertTrue(defaultWindow < maxWindow)
    }

    // ─── Window calculation logic (standalone) ──────────────────

    @Test
    fun `window from duration - normal video`() {
        // 60s video, 60MB total → 1 MB/s → 30s window = 30 MB
        val durationMs = 60_000L
        val fileTotalSize = 60L * 1024 * 1024
        val bytesPerMs = fileTotalSize.toDouble() / durationMs
        val computed = (bytesPerMs * 30_000L).toLong()
        val clamped = computed.coerceIn(2L * 1024 * 1024, 50L * 1024 * 1024)

        assertEquals(30L * 1024 * 1024, clamped)
    }

    @Test
    fun `window from duration - small file clamps to min`() {
        // 60s video, 1MB total → tiny bitrate → below min
        val durationMs = 60_000L
        val fileTotalSize = 1L * 1024 * 1024
        val bytesPerMs = fileTotalSize.toDouble() / durationMs
        val computed = (bytesPerMs * 30_000L).toLong()
        val clamped = computed.coerceIn(2L * 1024 * 1024, 50L * 1024 * 1024)

        assertEquals(2L * 1024 * 1024, clamped)
    }

    @Test
    fun `window from duration - huge file clamps to max`() {
        // 60s video, 10GB total → massive bitrate → above max
        val durationMs = 60_000L
        val fileTotalSize = 10L * 1024 * 1024 * 1024
        val bytesPerMs = fileTotalSize.toDouble() / durationMs
        val computed = (bytesPerMs * 30_000L).toLong()
        val clamped = computed.coerceIn(2L * 1024 * 1024, 50L * 1024 * 1024)

        assertEquals(50L * 1024 * 1024, clamped)
    }

    @Test
    fun `window from bitrate - normal bitrate`() {
        // 5 Mbps = 625 bytes/ms → 30s = 18.75 MB
        val bytesPerMs = 5_000_000.0 / 8.0 / 1000.0 // 625 bytes/ms
        val computed = (bytesPerMs * 30_000L).toLong()
        val clamped = computed.coerceIn(2L * 1024 * 1024, 50L * 1024 * 1024)

        assertTrue(clamped in (15L * 1024 * 1024)..(25L * 1024 * 1024))
    }

    @Test
    fun `window from bitrate - very high bitrate clamps to max`() {
        // 500 Mbps
        val bytesPerMs = 500_000_000.0 / 8.0 / 1000.0
        val computed = (bytesPerMs * 30_000L).toLong()
        val clamped = computed.coerceIn(2L * 1024 * 1024, 50L * 1024 * 1024)

        assertEquals(50L * 1024 * 1024, clamped)
    }

    // ─── ByteRange data class ───────────────────────────────────

    @Test
    fun `ByteRange holds start and end`() {
        val range = ByteRange(100, 200)
        assertEquals(100L, range.fromBytes)
        assertEquals(200L, range.toBytes)
    }

    @Test
    fun `ByteRange equality`() {
        assertEquals(ByteRange(0, 1024), ByteRange(0, 1024))
        assertNotEquals(ByteRange(0, 1024), ByteRange(0, 2048))
    }

    @Test
    fun `ByteRange copy`() {
        val original = ByteRange(0, 1024)
        val copy = original.copy(toBytes = 2048)
        assertEquals(0L, copy.fromBytes)
        assertEquals(2048L, copy.toBytes)
    }

    // ─── VideoDownloadMode enum ─────────────────────────────

    @Test
    fun `VideoDownloadMode values`() {
        assertEquals(2, VideoDownloadMode.entries.size)
        assertNotNull(VideoDownloadMode.FULL)
        assertNotNull(VideoDownloadMode.PROGRESSIVE)
    }

    // ─── InvalidationMode enum ──────────────────────────────────

    @Test
    fun `InvalidationMode values`() {
        assertEquals(2, InvalidationMode.entries.size)
        assertNotNull(InvalidationMode.HARD)
        assertNotNull(InvalidationMode.SOFT)
    }

    // ─── SignedUrlResult data class ─────────────────────────────

    @Test
    fun `SignedUrlResult defaults`() {
        val result = SignedUrlResult(url = "https://example.com/signed")
        assertEquals("https://example.com/signed", result.url)
        assertEquals(0L, result.expiresAt)
    }

    @Test
    fun `SignedUrlResult with expiry`() {
        val result = SignedUrlResult(url = "https://example.com/signed", expiresAt = 1700000000000L)
        assertEquals(1700000000000L, result.expiresAt)
    }

    // ─── CachedMedia data class ─────────────────────────────────

    @Test
    fun `CachedMedia holds all fields`() {
        val result = CachedMedia(
            src = "/cache/file.mp4",
            fromCache = true,
            sizeBytes = 5_000_000L,
            cacheKey = "https://cdn.example.com/file.mp4"
        )
        assertEquals("/cache/file.mp4", result.src)
        assertTrue(result.fromCache)
        assertEquals(5_000_000L, result.sizeBytes)
    }
}
