package dev.mediacache

import java.io.IOException
import java.io.OutputStream

/**
 * A stored body with no file behind it: the bytes of a cache whose storage
 * adapter keeps no files (SQLite, an encrypting store). Read through the cache
 * when asked for, never copied out to disk.
 *
 * Sized when read rather than when the result was made, since a revalidation
 * can replace the body; [currentSize] is negative once the entry is gone.
 */
internal class StoredBody(
    val cacheKey: String,
    private val currentSize: () -> Long,
    private val readRange: (offset: Long, length: Int) -> ByteArray?,
) {
    /** The body's size now, or 0 once it is gone. */
    val size: Long get() = currentSize().coerceAtLeast(0L)

    /** The whole body. Throws once it is no longer stored or its cache is gone. */
    fun readAll(): ByteArray {
        val total = storedSize()
        if (total > Int.MAX_VALUE) {
            throw IOException("'$cacheKey' is $total bytes, too large for one array; open src as a stream")
        }
        if (total == 0L) return ByteArray(0)
        return readRange(0, total.toInt()) ?: throw gone()
    }

    /** Copies the body to [out] a chunk at a time, so it is never all in memory at once. */
    fun copyTo(out: OutputStream) {
        val total = storedSize()
        var offset = 0L
        while (offset < total) {
            val length = minOf(CHUNK_BYTES.toLong(), total - offset).toInt()
            out.write(readRange(offset, length) ?: throw gone())
            offset += length
        }
    }

    private fun storedSize(): Long = currentSize().takeIf { it >= 0 } ?: throw gone()

    private fun gone() = IOException("'$cacheKey' is no longer stored")

    private companion object {
        const val CHUNK_BYTES = 256 * 1024
    }
}
