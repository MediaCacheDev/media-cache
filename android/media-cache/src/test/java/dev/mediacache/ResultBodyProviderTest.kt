package dev.mediacache

import android.content.Context
import android.net.Uri
import android.os.ParcelFileDescriptor
import android.provider.OpenableColumns
import androidx.test.core.app.ApplicationProvider
import org.junit.After
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import java.io.ByteArrayOutputStream
import java.io.FileNotFoundException
import java.io.IOException

/**
 * A result with no file has a `content://` `src`: a network-only body served
 * from memory, or a stored body read through the cache. It opens while the
 * result is reachable and stops once it is released or collected.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [33])
class ResultBodyProviderTest {

    private lateinit var provider: ResultBodyProvider
    private val bytes = "{\"held\":\"in memory\"}".toByteArray(Charsets.UTF_8)

    @Before
    fun setUp() {
        val context = ApplicationProvider.getApplicationContext<Context>()
        provider = Robolectric.setupContentProvider(
            ResultBodyProvider::class.java,
            context.packageName + ResultBodyProvider.AUTHORITY_SUFFIX,
        )
    }

    @After
    fun tearDown() {
        ResultBodies.authority = null
    }

    /** What `MediaCache.parseGetResult` does with a body from native. */
    private fun networkOnlyResult(): CachedMedia {
        val uri = ResultBodies.newUri()!!
        return CachedMedia(uri.toString(), false, bytes.size.toLong(), "k", bytes)
            .also { ResultBodies.register(uri, it) }
    }

    /** What `MediaCache.parseGetResult` does with a stored result that has no file. */
    private fun storedResult(
        stored: ByteArray,
        currentSize: () -> Long = { stored.size.toLong() },
        readRange: (Long, Int) -> ByteArray? = slicer(stored),
    ): CachedMedia {
        val uri = ResultBodies.newUri()!!
        val body = StoredBody("k", currentSize, readRange)
        return CachedMedia(uri.toString(), true, stored.size.toLong(), "k", null, body)
            .also { ResultBodies.register(uri, it) }
    }

    private fun slicer(stored: ByteArray): (Long, Int) -> ByteArray? =
        { offset, length -> stored.copyOfRange(offset.toInt(), offset.toInt() + length) }

    /**
     * Robolectric's `createPipe()` is a plain file, not a pipe: a read that
     * runs ahead of the writer thread sees end-of-file instead of blocking. So
     * read until [expectedSize] bytes have arrived, rather than until EOF.
     */
    private fun read(uri: Uri, expectedSize: Int): ByteArray {
        val out = ByteArrayOutputStream()
        val deadline = System.nanoTime() + 5_000_000_000L
        ParcelFileDescriptor.AutoCloseInputStream(provider.openFile(uri, "r")).use { input ->
            val buffer = ByteArray(64 * 1024)
            while (out.size() < expectedSize && System.nanoTime() < deadline) {
                val n = input.read(buffer)
                if (n > 0) out.write(buffer, 0, n) else Thread.sleep(5)
            }
        }
        return out.toByteArray()
    }

    @Test
    fun `src is a content URI that opens to the body`() {
        val media = networkOnlyResult()
        val uri = Uri.parse(media.src)

        assertEquals("content", uri.scheme)
        assertArrayEquals(bytes, read(uri, bytes.size))
        assertArrayEquals(bytes, media.data())
    }

    @Test
    fun `query reports the body size`() {
        val uri = Uri.parse(networkOnlyResult().src)
        provider.query(uri, arrayOf(OpenableColumns.SIZE), null, null, null)!!.use { cursor ->
            assertTrue(cursor.moveToFirst())
            assertEquals(bytes.size.toLong(), cursor.getLong(0))
        }
    }

    @Test
    fun `a released result no longer opens and its data throws`() {
        val media = networkOnlyResult()
        val uri = Uri.parse(media.src)

        media.release()

        assertThrows(FileNotFoundException::class.java) { provider.openFile(uri, "r") }
        assertThrows(IOException::class.java) { media.data() }
    }

    @Test
    fun `a collected result no longer opens and leaves the registry`() {
        val media = networkOnlyResult()
        val uri = Uri.parse(media.src)
        val before = ResultBodies.size

        ResultBodies.simulateCollected(uri)

        assertThrows(FileNotFoundException::class.java) { provider.openFile(uri, "r") }
        assertEquals(before - 1, ResultBodies.size)
    }

    @Test
    fun `the URI is read-only`() {
        val uri = Uri.parse(networkOnlyResult().src)
        assertThrows(FileNotFoundException::class.java) { provider.openFile(uri, "w") }
    }

    @Test
    fun `without the provider there is no URI and data still works`() {
        ResultBodies.authority = null
        assertNull(ResultBodies.newUri())

        val media = CachedMedia("", false, bytes.size.toLong(), "k", bytes)
        assertArrayEquals(bytes, media.data())
    }

    @Test
    fun `a stored body with no file streams through the URI in chunks`() {
        val big = ByteArray(600 * 1024) { (it % 251).toByte() }
        val reads = mutableListOf<Int>()
        val media = storedResult(big, readRange = { offset, length ->
            reads += length
            big.copyOfRange(offset.toInt(), offset.toInt() + length)
        })

        assertFalse(media.isInMemory)
        assertArrayEquals(big, read(Uri.parse(media.src), big.size))
        assertTrue("read a chunk at a time, not all at once: $reads", reads.size > 1)
        assertArrayEquals(big, media.data())
    }

    @Test
    fun `query reports a stored body's size`() {
        val uri = Uri.parse(storedResult(bytes).src)
        provider.query(uri, arrayOf(OpenableColumns.SIZE), null, null, null)!!.use { cursor ->
            assertTrue(cursor.moveToFirst())
            assertEquals(bytes.size.toLong(), cursor.getLong(0))
        }
    }

    @Test
    fun `a stored body that is gone throws from data`() {
        val evicted = storedResult(bytes, currentSize = { -1L })
        val unreadable = storedResult(bytes, readRange = { _, _ -> null })

        assertThrows(IOException::class.java) { evicted.data() }
        assertThrows(IOException::class.java) { unreadable.data() }
    }

    @Test
    fun `a stored body is sized when read, so a replaced body reads whole`() {
        var current = bytes
        val media = storedResult(
            bytes,
            currentSize = { current.size.toLong() },
            readRange = { offset, length -> current.copyOfRange(offset.toInt(), offset.toInt() + length) },
        )

        current = "a longer body than the one first fetched".toByteArray()

        assertArrayEquals(current, media.data())
        assertArrayEquals(current, read(Uri.parse(media.src), current.size))
    }

    @Test
    fun `a released stored result no longer opens`() {
        val media = storedResult(bytes)
        val uri = Uri.parse(media.src)

        media.release()

        assertThrows(FileNotFoundException::class.java) { provider.openFile(uri, "r") }
        assertThrows(IOException::class.java) { media.data() }
    }
}
