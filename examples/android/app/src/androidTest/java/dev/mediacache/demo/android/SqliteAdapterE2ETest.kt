package dev.mediacache.demo.android

import android.net.Uri
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import dev.mediacache.CacheConfig
import dev.mediacache.CacheStrategy
import dev.mediacache.GetOptions
import dev.mediacache.MediaCache
import dev.mediacache.PutOptions
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File
import java.util.UUID

/**
 * End-to-end tests for the EXAMPLE SQLite adapters in examples/android.
 *
 * Sibling to [PluginE2ETest] / [EvictionPolicyE2ETest] - exercises the SAME
 * shared tester-plugins library (libtester_plugins.so) but through the
 * host-swappable storage + index adapter registries (design §11.4). SQLite is
 * NOT bundled in media-cache-android; the `"sqlite"` backend is the copy-paste
 * example `tester-plugins/sqlite_adapters_example.cpp` compiled into
 * libtester_plugins.so alongside a fetched amalgamation (run
 * `scripts/fetch_sqlite.sh` before building). Its `__attribute__((constructor))`
 * registers the `"sqlite"` factories at load.
 *
 * - Sanity - .so loaded + example constructor ran.
 * - Index - put/getEntry round-trips through the SQLite index; index.sqlite is
 *   created; the example index factory was invoked.
 * - Persistence - the entry record survives a destroy + cold reopen (§9.6).
 * - Storage - selecting the SQLite storage backend creates data.sqlite and
 *   invokes the example storage factory.
 */
@RunWith(AndroidJUnit4::class)
class SqliteAdapterE2ETest {

    private val caches = mutableListOf<MediaCache>()

    @Before
    fun setUp() {
        DemoSqliteAdapterCounters.reset()
    }

    @After
    fun tearDown() {
        caches.forEach { runCatching { it.destroy() } }
        caches.clear()
    }

    // ─── Sanity: example linked + "sqlite" factories registered ────────

    @Test
    fun sqliteExampleLibraryLoaded() {
        assertTrue(
            "libtester_plugins.so is not linked or the amalgamation wasn't fetched; " +
                "__attribute__((constructor)) in sqlite_adapters_example.cpp did not run",
            DemoSqliteAdapterCounters.loaded()
        )
    }

    // ─── Index surface routes through the example ──────────────────────

    @Test
    fun sqliteIndexRoundTripUsesExample() = runBlocking {
        val dir = newDir()
        val cache = makeCache(dir, index = "sqlite")
        val url = "https://sqlite.test/blob.bin"
        val bytes = "sqlite-index-payload".toByteArray()

        val cacheKey = cache.put(url, bytes)
        assertEquals(url, cacheKey)
        assertTrue(cache.has(cacheKey))

        val entry = cache.getEntry(cacheKey)
        assertNotNull("entry must be readable through the SQLite index", entry)
        assertEquals(bytes.size.toLong(), entry!!.totalSize)

        assertTrue(
            "indexAdapterType=\"sqlite\" must instantiate the example SqliteIndexAdapter " +
                "(indexCreatedCount=${DemoSqliteAdapterCounters.indexCreatedCount()})",
            DemoSqliteAdapterCounters.indexCreatedCount() >= 1
        )
        assertTrue(
            "the example index adapter roots its db at <basePath>/index.sqlite",
            File(dir, "index.sqlite").exists()
        )
    }

    // ─── Index record survives a cold reopen (§9.6) ────────────────────

    @Test
    fun sqliteIndexPersistsAcrossReopen() = runBlocking {
        val dir = newDir()
        val url = "https://sqlite.test/persist.bin"
        val bytes = "survive-the-reopen".toByteArray()

        // First instance writes + is destroyed so the index flushes to disk.
        val first = makeCache(dir, index = "sqlite")
        first.put(url, bytes)
        first.destroy()
        caches.remove(first)

        // Cold reopen on the same basePath + same backend.
        val reopened = makeCache(dir, index = "sqlite")
        val entry = reopened.getEntry(url)
        assertNotNull("the SQLite index must rehydrate the entry on cold start", entry)
        assertEquals(bytes.size.toLong(), entry!!.totalSize)
        assertTrue(reopened.has(url))
    }

    // ─── Storage surface routes through the example ────────────────────

    @Test
    fun sqliteStorageUsesExample() = runBlocking {
        val dir = newDir()
        val cache = makeCache(dir, storage = "sqlite")
        val cacheKey = "local:sqlite/storage-only"
        val bytes = "bytes-in-a-blob-column".toByteArray()
        cache.put(null, bytes, PutOptions(cacheKey = cacheKey))

        assertTrue(cache.has(cacheKey))

        // No file holds the bytes: src is a content:// URI streamed through the
        // adapter, and data() reads the same way - no plaintext copy on disk.
        val media = cache.get(cacheKey, GetOptions(strategy = CacheStrategy.CacheOnly)).await()!!
        assertTrue("src=${media.src}", media.src.startsWith("content://"))
        assertArrayEquals(bytes, media.data())
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val viaResolver = context.contentResolver.openInputStream(Uri.parse(media.src))!!.use { it.readBytes() }
        assertArrayEquals(bytes, viaResolver)
        assertFalse(File(dir, "data/.assembled").exists())
        assertTrue(
            "storageAdapterType=\"sqlite\" must instantiate the example SqliteStorageAdapter " +
                "(storageCreatedCount=${DemoSqliteAdapterCounters.storageCreatedCount()})",
            DemoSqliteAdapterCounters.storageCreatedCount() >= 1
        )
        assertTrue(
            "the example storage adapter roots its db at <basePath>/data.sqlite",
            File(dir, "data.sqlite").exists()
        )
    }

    // ─── Helpers ───────────────────────────────────────────────────────

    private fun makeCache(
        dir: File,
        storage: String? = null,
        index: String? = null,
    ): MediaCache {
        val cache = MediaCache(
            CacheConfig(
                basePath = dir.absolutePath,
                maxSizeBytes = 4L * 1024 * 1024,
                ttl = null,
                storageAdapterType = storage,
                indexAdapterType = index,
            )
        )
        caches += cache
        return cache
    }

    private fun newDir(): File = File(
        InstrumentationRegistry.getInstrumentation().targetContext.cacheDir,
        "media-cache-demo-sqlite-tests-${UUID.randomUUID()}"
    ).apply { mkdirs() }
}
