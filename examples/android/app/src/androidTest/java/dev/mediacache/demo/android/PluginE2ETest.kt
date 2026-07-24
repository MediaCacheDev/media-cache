package dev.mediacache.demo.android

import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import dev.mediacache.CacheConfig
import dev.mediacache.GetOptions
import dev.mediacache.MediaCache
import dev.mediacache.NativeCustomCachePlugin
import kotlinx.coroutines.runBlocking
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okio.Buffer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File
import java.util.UUID

/**
 * End-to-end plugin tests for test-app-android.
 *
 * Mirrors `test-app-ios/Tests/DemoPluginsE2ETests/DemoPluginsE2ETests.swift`
 * so the same four cases — sanity / XOR round-trip / key-prefix / eviction
 * veto — run bit-identically against the same shared C++ plugin sources
 * (`tester-plugins/demo_plugins.cpp`).
 *
 * The plugin .so is built by `app/src/main/cpp/CMakeLists.txt` (linked
 * against `media-cache-android::mediacache_jni` via prefab) and loaded by
 * [DemoPluginCounters]'s class initializer before any `MediaCache(config)`
 * call, so the factory registry is populated when `NativeCustomCachePlugin`
 * resolves its type names.
 */
@RunWith(AndroidJUnit4::class)
class PluginE2ETest {

    private lateinit var server: MockWebServer
    private val caches = mutableListOf<MediaCache>()

    @Before
    fun setUp() {
        DemoPluginCounters.reset()
        server = MockWebServer().apply { start() }
    }

    @After
    fun tearDown() {
        caches.forEach { runCatching { it.destroy() } }
        caches.clear()
        server.shutdown()
    }

    // ─── Sanity: library loaded + factories registered ─────────────────

    @Test
    fun pluginsLibraryLoaded_andAllFourFactoriesRegistered() {
        assertTrue(
            "libtester_plugins.so is not linked; __attribute__((constructor)) did not run",
            DemoPluginCounters.pluginsLoaded()
        )
        for (type in listOf("xor-encrypt", "hook-counter", "key-prefix", "evict-veto")) {
            assertTrue(
                "expected factory '$type' to be registered",
                NativeCustomCachePlugin.isRegistered(type)
            )
        }
    }

    // ─── XOR round-trip (cacheWillWrite + cacheWillRead) ───────────────

    @Test
    fun xorEncryptWritesCiphertextOnMiss_andDecryptsOnHit() = runBlocking {
        // 4-byte payload keeps the assertion code trivial; XOR key 0x42
        // matches the plugin default in demo_plugins.cpp.
        enqueue("ABCD")
        enqueue("ABCD")
        val cache = makeCache(
            plugins = listOf(
                NativeCustomCachePlugin("xor-encrypt", mapOf("key" to 0x42L)),
                NativeCustomCachePlugin("hook-counter"),
            )
        )

        val url = server.url("/xor").toString()

        val first = cache.get(url).await() ?: error("expected first get() to succeed")
        assertFalse(first.fromCache)
        val afterWrite = File(first.src).readBytes()
        assertEquals(4, afterWrite.size)
        assertEquals(('A'.code xor 0x42).toByte(), afterWrite[0])
        assertEquals(('D'.code xor 0x42).toByte(), afterWrite[3])
        assertEquals(1, DemoPluginCounters.get("cacheWillWrite"))
        assertEquals(0, DemoPluginCounters.get("cacheWillRead"))

        val second = cache.get(url).await() ?: error("expected second get() to succeed")
        assertTrue(second.fromCache)
        val afterRead = File(second.src).readBytes()
        assertEquals("ABCD", String(afterRead, Charsets.UTF_8))
        assertEquals(1, DemoPluginCounters.get("cacheWillWrite"))
        assertEquals(1, DemoPluginCounters.get("cacheWillRead"))
        assertEquals(2, DemoPluginCounters.get("requestWillStart"))
    }

    // ─── Key-prefix (cacheKeyWillResolve) ──────────────────────────────

    @Test
    fun keyPrefixPluginRewritesCacheKey() = runBlocking {
        enqueue("prefix-body")
        val cache = makeCache(
            plugins = listOf(
                NativeCustomCachePlugin("key-prefix", mapOf("prefix" to "demo/")),
                NativeCustomCachePlugin("hook-counter"),
            )
        )

        val result = cache.get(server.url("/asset").toString()).await()
            ?: error("expected get() to succeed")

        assertTrue(
            "expected key to start with 'demo/' but got '${result.key}'",
            result.key.startsWith("demo/")
        )
        assertTrue(DemoPluginCounters.get("cacheKeyWillResolve") >= 1)
        assertTrue(cache.has(result.key))
    }

    // ─── Eviction veto (cacheWillEvict) ────────────────────────────────

    @Test
    fun evictionVetoProtectsConfiguredKeys() = runBlocking {
        // 1 MiB per asset, cache capped at ~3.5 MiB → pinned/ entries must
        // survive eviction even when a fourth asset pushes the budget.
        val oneMiB = ByteArray(1024 * 1024) { 'x'.code.toByte() }
        repeat(4) { enqueueBytes(oneMiB) }

        val cache = makeCache(
            maxSizeBytes = 3L * 1024 * 1024 + 512 * 1024,
            plugins = listOf(
                NativeCustomCachePlugin(
                    "evict-veto",
                    mapOf("protectedPrefix" to "pinned/")
                ),
                NativeCustomCachePlugin("hook-counter"),
            )
        )

        cache.get(server.url("/a").toString(), GetOptions(cacheKey = "pinned/a")).await()
        cache.get(server.url("/b").toString(), GetOptions(cacheKey = "pinned/b")).await()
        cache.get(server.url("/c").toString(), GetOptions(cacheKey = "free/c")).await()
        cache.get(server.url("/d").toString(), GetOptions(cacheKey = "free/d")).await()

        assertTrue("pinned/a should survive eviction", cache.has("pinned/a"))
        assertTrue("pinned/b should survive eviction", cache.has("pinned/b"))
        assertFalse(
            "expected at least one 'free/' key to have been evicted",
            cache.has("free/c") && cache.has("free/d")
        )
        assertTrue(DemoPluginCounters.get("cacheWillEvict") >= 1)
    }

    // ─── Helpers ───────────────────────────────────────────────────────

    private fun makeCache(
        maxSizeBytes: Long = 10L * 1024 * 1024,
        plugins: List<NativeCustomCachePlugin>
    ): MediaCache {
        val tmpDir = File(
            InstrumentationRegistry.getInstrumentation().targetContext.cacheDir,
            "media-cache-demo-plugin-tests-${UUID.randomUUID()}"
        )
        tmpDir.mkdirs()
        val cache = MediaCache(
            CacheConfig(
                basePath = tmpDir.absolutePath,
                maxSizeBytes = maxSizeBytes,
                defaultTTL = null,
                plugins = plugins
            )
        )
        caches += cache
        return cache
    }

    private fun enqueue(body: String) {
        server.enqueue(MockResponse().setBody(body))
    }

    private fun enqueueBytes(body: ByteArray) {
        server.enqueue(
            MockResponse()
                .setBody(Buffer().apply { write(body) })
        )
    }
}
