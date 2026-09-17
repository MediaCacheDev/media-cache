package dev.mediacache

import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

/**
 * The video-shape rules themselves are resolved in the C++ core (and covered by
 * its own tests). What can go wrong on the Kotlin side is the wire: an intent
 * the caller expressed getting dropped, or an unset knob being serialised as an
 * explicit choice. Both are silent - the cache just quietly stores video the
 * wrong way - so these tests pin the marshalling rather than the semantics.
 *
 * Pure JVM: the config JSON and the option bundles are built without touching
 * the native library.
 */
class VideoShapeConfigTest {

    private fun configJson(config: CacheConfig): JSONObject =
        JSONObject().also { MediaCache.putVideoShape(it, config) }

    // ─── Cache-level config JSON ─────────────────────────────────

    @Test
    fun `unset shapes are omitted from the config JSON entirely`() {
        val json = configJson(CacheConfig(basePath = "/tmp/mc"))
        // Emitting `"videoStorageMode":"whole"` here would turn every default
        // cache into an explicit whole-storage choice, which then refuses
        // chunk eviction instead of promoting storage to allow it.
        assertFalse(json.has("videoStorageMode"))
        assertFalse(json.has("videoEvictionMode"))
    }

    @Test
    fun `chosen shapes reach the config JSON as their wire strings`() {
        val json = configJson(CacheConfig(
            basePath = "/tmp/mc",
            videoStorageMode = VideoShape.CHUNK,
            videoEvictionMode = VideoShape.CHUNK,
            chunkSizeBytes = 1024 * 1024,
        ))
        assertEquals("chunk", json.getString("videoStorageMode"))
        assertEquals("chunk", json.getString("videoEvictionMode"))
        assertEquals(1024L * 1024, json.getLong("chunkSizeBytes"))
    }

    @Test
    fun `an explicit whole is distinguishable from unset`() {
        val json = configJson(CacheConfig(
            basePath = "/tmp/mc",
            videoStorageMode = VideoShape.WHOLE,
        ))
        assertEquals("whole", json.getString("videoStorageMode"))
        assertFalse(json.has("videoEvictionMode"))
    }

    @Test
    fun `chunk size always crosses over so the core need not guess a default`() {
        val json = configJson(CacheConfig(basePath = "/tmp/mc"))
        assertEquals(4L * 1024 * 1024, json.getLong("chunkSizeBytes"))
    }

    // ─── Per-item option bundle ──────────────────────────────────

    @Test
    fun `streaming options parse the video shape out of the JSON bundle`() {
        val opts = StreamingSessionOptions.fromJsonString("""
            {"videoStorageMode":"chunk","videoEvictionMode":"chunk","chunkSizeBytes":8192}
        """.trimIndent())
        assertNotNull(opts)
        assertEquals(VideoShape.CHUNK, opts!!.videoStorageMode)
        assertEquals(VideoShape.CHUNK, opts.videoEvictionMode)
        assertEquals(8192L, opts.chunkSizeBytes)
    }

    @Test
    fun `absent per-item shape stays null so the cache level applies`() {
        val opts = StreamingSessionOptions.fromJsonString("""{"prefetchBytes":100}""")
        assertNotNull(opts)
        assertNull(opts!!.videoStorageMode)
        assertNull(opts.videoEvictionMode)
        assertEquals(0L, opts.chunkSizeBytes)
    }

    @Test
    fun `an unrecognised shape string is treated as unset, not as a crash`() {
        val opts = StreamingSessionOptions.fromJsonString("""{"videoStorageMode":"sparse"}""")
        assertNotNull(opts)
        assertNull(opts!!.videoStorageMode)
    }

    // ─── Wire vocabulary ─────────────────────────────────────────

    @Test
    fun `wire values match the vocabulary every other binding uses`() {
        assertEquals("whole", VideoShape.WHOLE.wireValue)
        assertEquals("chunk", VideoShape.CHUNK.wireValue)
        assertEquals(VideoShape.WHOLE, VideoShape.fromWire("whole"))
        assertEquals(VideoShape.CHUNK, VideoShape.fromWire("chunk"))
        assertNull(VideoShape.fromWire(null))
        assertNull(VideoShape.fromWire(""))
        // Indexes written before this vocabulary said "video"; the core
        // normalises those on read, so nothing above should accept it.
        assertNull(VideoShape.fromWire("video"))
    }
}
