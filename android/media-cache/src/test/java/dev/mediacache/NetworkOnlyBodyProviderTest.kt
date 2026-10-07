package dev.mediacache

import android.content.Context
import android.net.Uri
import android.os.ParcelFileDescriptor
import android.provider.OpenableColumns
import androidx.test.core.app.ApplicationProvider
import org.junit.After
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import java.io.FileNotFoundException
import java.io.IOException

/**
 * A network-only result's `src` is a `content://` URI served from memory. It
 * opens while the result is reachable and stops once it is released or
 * collected.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [33])
class NetworkOnlyBodyProviderTest {

    private lateinit var provider: NetworkOnlyBodyProvider
    private val bytes = "{\"held\":\"in memory\"}".toByteArray(Charsets.UTF_8)

    @Before
    fun setUp() {
        val context = ApplicationProvider.getApplicationContext<Context>()
        provider = Robolectric.setupContentProvider(
            NetworkOnlyBodyProvider::class.java,
            context.packageName + NetworkOnlyBodyProvider.AUTHORITY_SUFFIX,
        )
    }

    @After
    fun tearDown() {
        NetworkOnlyBodies.authority = null
    }

    /** What `MediaCache.parseGetResult` does with a body from native. */
    private fun networkOnlyResult(): CachedMedia {
        val uri = NetworkOnlyBodies.newUri()!!
        return CachedMedia(uri.toString(), false, bytes.size.toLong(), "k", bytes)
            .also { NetworkOnlyBodies.register(uri, it) }
    }

    private fun read(uri: Uri): ByteArray =
        ParcelFileDescriptor.AutoCloseInputStream(provider.openFile(uri, "r")).use { it.readBytes() }

    @Test
    fun `src is a content URI that opens to the body`() {
        val media = networkOnlyResult()
        val uri = Uri.parse(media.src)

        assertEquals("content", uri.scheme)
        assertArrayEquals(bytes, read(uri))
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
        val before = NetworkOnlyBodies.size

        NetworkOnlyBodies.simulateCollected(uri)

        assertThrows(FileNotFoundException::class.java) { provider.openFile(uri, "r") }
        assertEquals(before - 1, NetworkOnlyBodies.size)
    }

    @Test
    fun `the URI is read-only`() {
        val uri = Uri.parse(networkOnlyResult().src)
        assertThrows(FileNotFoundException::class.java) { provider.openFile(uri, "w") }
    }

    @Test
    fun `without the provider there is no URI and data still works`() {
        NetworkOnlyBodies.authority = null
        assertNull(NetworkOnlyBodies.newUri())

        val media = CachedMedia("", false, bytes.size.toLong(), "k", bytes)
        assertArrayEquals(bytes, media.data())
    }
}
