package dev.mediacache

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.io.IOException

/**
 * Tests for the body-reader methods on [CachedMedia] (`data()` / `text()` /
 * `json()` / `jsonArray()`) - the cross-platform body-reader API mirroring
 * the TS / Swift / Dart equivalents.
 *
 * Body methods read straight from the on-disk cache file pointed to by
 * `CachedMedia.src`, so we exercise them by writing temp files and pointing
 * `src` at them - no JNI / native cache involvement. A network-only result
 * carries its body in memory instead.
 */
class CachedMediaBodyTest {

    @Rule
    @JvmField
    val tempFolder = TemporaryFolder()

    private fun writeCached(
        name: String,
        bytes: ByteArray,
        useFileScheme: Boolean = false,
    ): CachedMedia {
        val file = File(tempFolder.root, name)
        file.writeBytes(bytes)
        val src = if (useFileScheme) "file://${file.absolutePath}" else file.absolutePath
        return CachedMedia(
            src = src,
            fromCache = true,
            sizeBytes = bytes.size.toLong(),
            cacheKey = "https://cdn.example.com/$name",
        )
    }

    @Test
    fun `data returns raw bytes for plain file path`() {
        val bytes = byteArrayOf(1, 2, 3, 4, 5, 250.toByte(), 255.toByte())
        val media = writeCached("raw.bin", bytes)
        assertArrayEquals(bytes, media.data())
    }

    @Test
    fun `data handles file scheme URI prefix`() {
        val bytes = byteArrayOf(9, 8, 7)
        val media = writeCached("scheme.bin", bytes, useFileScheme = true)
        assertArrayEquals(bytes, media.data())
    }

    @Test
    fun `text decodes UTF-8 string`() {
        val text = "hello world ✓"
        val media = writeCached("note.txt", text.toByteArray(Charsets.UTF_8))
        assertEquals(text, media.text())
    }

    @Test
    fun `json parses a JSON object`() {
        val media = writeCached(
            "config.json",
            "{\"name\":\"alice\",\"age\":42}".toByteArray(Charsets.UTF_8),
        )
        val obj = media.json()
        assertEquals("alice", obj.getString("name"))
        assertEquals(42, obj.getInt("age"))
    }

    @Test
    fun `jsonArray parses a JSON array`() {
        val media = writeCached(
            "list.json",
            "[{\"id\":1},{\"id\":2},{\"id\":3}]".toByteArray(Charsets.UTF_8),
        )
        val arr = media.jsonArray()
        assertEquals(3, arr.length())
        assertEquals(1, arr.getJSONObject(0).getInt("id"))
        assertEquals(2, arr.getJSONObject(1).getInt("id"))
        assertEquals(3, arr.getJSONObject(2).getInt("id"))
    }

    @Test
    fun `a network-only body is read from memory`() {
        val media = CachedMedia(
            src = "",
            fromCache = false,
            sizeBytes = 0,
            cacheKey = "https://cdn.example.com/live.json",
            body = "{\"held\":\"in memory\"}".toByteArray(Charsets.UTF_8),
        )
        assertEquals("{\"held\":\"in memory\"}", media.text())
        assertEquals("in memory", media.json().getString("held"))
        assertArrayEquals("{\"held\":\"in memory\"}".toByteArray(Charsets.UTF_8), media.data())
    }

    @Test
    fun `the body stays out of equality`() {
        val bare = CachedMedia(src = "", fromCache = false, sizeBytes = 0, cacheKey = "k")
        val withBody = CachedMedia("", false, 0, "k", byteArrayOf(1, 2, 3))
        assertEquals(bare, withBody)
        assertEquals(bare.hashCode(), withBody.hashCode())
    }

    @Test
    fun `maxInMemoryBodyBytes reaches the native config only when set`() {
        val unset = MediaCache.nativeConfigJson(CacheConfig(basePath = "/c"), "/c")
        val set = MediaCache.nativeConfigJson(CacheConfig(basePath = "/c", maxInMemoryBodyBytes = 4096), "/c")
        assertFalse(unset.has("maxInMemoryBodyBytes"))
        assertEquals(4096L, set.getLong("maxInMemoryBodyBytes"))
    }

    @Test
    fun `the player option bundle carries a per-request maxInMemoryBodyBytes`() {
        assertEquals(2048L, GetOptions.fromJsonString("""{"maxInMemoryBodyBytes":2048}""")?.maxInMemoryBodyBytes)
        assertEquals(null, GetOptions.fromJsonString("""{"ttl":5}""")?.maxInMemoryBodyBytes)
    }

    @Test
    fun `data throws when src points at a missing file`() {
        val media = CachedMedia(
            src = "${tempFolder.root.absolutePath}/does-not-exist.bin",
            fromCache = false,
            sizeBytes = 0,
            cacheKey = "missing",
        )
        assertThrows(IOException::class.java) { media.data() }
    }
}
