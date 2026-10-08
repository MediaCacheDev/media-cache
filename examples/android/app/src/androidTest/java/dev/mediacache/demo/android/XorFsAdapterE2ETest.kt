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
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File
import java.util.UUID

/**
 * End-to-end tests for the EXAMPLE `"xor-fs"` encrypting storage adapter
 * (`tester-plugins/xor_fs_adapter_example.cpp`, compiled into
 * libtester_plugins.so). The bytes on disk are sealed; `src` is a `content://`
 * URI and `data()` both read the plaintext back through the adapter.
 */
@RunWith(AndroidJUnit4::class)
class XorFsAdapterE2ETest {

    private val caches = mutableListOf<MediaCache>()

    @Before
    fun setUp() {
        DemoXorFsAdapterCounters.reset()
    }

    @After
    fun tearDown() {
        caches.forEach { runCatching { it.destroy() } }
        caches.clear()
    }

    @Test
    fun xorFsExampleLibraryLoaded() {
        assertTrue(
            "libtester_plugins.so is not linked; __attribute__((constructor)) in " +
                "xor_fs_adapter_example.cpp did not run",
            DemoXorFsAdapterCounters.loaded()
        )
    }

    @Test
    fun storedBytesAreSealedOnDiskAndReadBackPlain() = runBlocking {
        val dir = File(
            InstrumentationRegistry.getInstrumentation().targetContext.cacheDir,
            "media-cache-demo-xor-fs-tests-${UUID.randomUUID()}"
        ).apply { mkdirs() }
        val cache = MediaCache(
            CacheConfig(
                basePath = dir.absolutePath,
                ttl = null,
                storageAdapterType = "xor-fs",
                storageAdapterConfig = mapOf("key" to "android-e2e-key"),
            )
        ).also { caches += it }
        val cacheKey = "local:xor-fs/secret"
        val plaintext = "sealed at rest, plain when read".toByteArray()

        cache.put(null, plaintext, PutOptions(cacheKey = cacheKey))
        val media = cache.get(cacheKey, GetOptions(strategy = CacheStrategy.CacheOnly)).await()!!

        assertTrue(
            "storageAdapterType=\"xor-fs\" must instantiate the example adapter",
            DemoXorFsAdapterCounters.createdCount() >= 1
        )
        assertTrue("src=${media.src}", media.src.startsWith("content://"))
        assertArrayEquals(plaintext, media.data())
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val viaResolver = context.contentResolver.openInputStream(Uri.parse(media.src))!!.use { it.readBytes() }
        assertArrayEquals(plaintext, viaResolver)

        val stored = File(dir, "data").walkTopDown().filter { it.isFile }.map { it.readBytes() }.toList()
        assertTrue("the sealed body lives under <basePath>/data", stored.any { it.size == plaintext.size })
        assertFalse("no plaintext copy on disk", stored.any { it.contentEquals(plaintext) })
    }
}
