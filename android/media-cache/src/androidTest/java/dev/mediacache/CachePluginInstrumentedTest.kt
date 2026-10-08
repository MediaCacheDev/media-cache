package dev.mediacache

import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File

/**
 * Reads the hook counters out of the C++ fixtures in
 * `src/androidTest/cpp/test_plugins.cpp`, which register themselves into the
 * plugin registry when `libmediacache_jni.so` is loaded.
 *
 * Counters rather than callbacks because that is the shape of the thing being
 * tested: plugin hooks run entirely in C++ and never call back into Kotlin, so
 * "did the hook fire" can only be answered after the fact.
 */
private object TestCachePluginProbe {
    init {
        System.loadLibrary("mediacache_jni")
    }

    external fun nativeFixturesLoaded(): Boolean
    external fun nativeGetCounter(hook: String): Int
    external fun nativeReset()
}

/**
 * The Kotlin side of the plugin system, end to end.
 *
 * Everything below goes Kotlin → JNI → C++ registry → a real plugin instance
 * and back. `CachePluginTest` (JVM) covers the config data class; this covers
 * what that config is *for*, the way `CachePluginTests.swift` does on the
 * Apple side.
 *
 * Not the only Kotlin coverage, and worth knowing before adding here:
 * `examples/android/…/PluginE2ETest.kt` runs the four demo plugins through the
 * *consumer* path - a demo app linking the prefab and loading
 * `libtester_plugins.so`, which is what a real plugin author's build looks
 * like. Four tests below are deliberate duplicates of it. What this file adds
 * is that the SDK module can test plugins without a demo app at all, plus the
 * cases that one does not cover: a fresh handle per construction, an
 * unregistered name leaving the cache working, and hook cadence as counts.
 */
@RunWith(AndroidJUnit4::class)
class CachePluginInstrumentedTest {

    private lateinit var server: MockWebServer
    private var cache: MediaCache? = null
    private lateinit var basePath: String

    private val body = "A".repeat(2000)

    @Before
    fun setUp() {
        server = MockWebServer()
        server.start()
        val ctx = InstrumentationRegistry.getInstrumentation().targetContext
        basePath = File(ctx.cacheDir, "test_plugins_${System.nanoTime()}").absolutePath
        TestCachePluginProbe.nativeReset()
    }

    @After
    fun tearDown() {
        cache?.destroy()
        cache = null
        server.shutdown()
        File(basePath).deleteRecursively()
    }

    private fun url(path: String): String = server.url(path).toString()

    private fun enqueue(count: Int = 1, payload: String = body) {
        repeat(count) { server.enqueue(MockResponse().setBody(payload).setResponseCode(200)) }
    }

    private fun newCache(
        plugins: List<NativeCustomCachePlugin>,
        maxSizeBytes: Long? = null,
    ): MediaCache = MediaCache(
        CacheConfig(
            basePath = basePath,
            maxSizeBytes = maxSizeBytes ?: 50L * 1024 * 1024,
            strategy = CacheStrategy.CacheFirst,
            plugins = plugins,
        ),
    ).also { cache = it }

    private fun counter(hook: String) = TestCachePluginProbe.nativeGetCounter(hook)

    // ─── The registry, as Kotlin sees it ────────────────────────

    @Test
    fun fixturePluginsAreRegisteredBeforeAnyCacheExists() {
        // The factories self-register at dlopen, so the registry is populated
        // before Kotlin can ask - which is what makes a name in a config
        // resolvable at construction time.
        assertTrue("test fixtures did not load", TestCachePluginProbe.nativeFixturesLoaded())
        assertTrue(NativeCustomCachePlugin.isRegistered("test-hook-counter"))
        assertTrue(NativeCustomCachePlugin.isRegistered("test-xor"))
        assertTrue(NativeCustomCachePlugin.isRegistered("test-key-prefix"))
        assertTrue(NativeCustomCachePlugin.isRegistered("test-evict-veto"))
    }

    @Test
    fun anUnregisteredNameIsNotRegisteredAndYieldsNoHandle() {
        assertFalse(NativeCustomCachePlugin.isRegistered("no-such-plugin"))
        // 0L is the documented "no factory" answer; the cache drops the entry
        // rather than failing construction - see the next test.
        assertEquals(0L, NativeCustomCachePlugin("no-such-plugin").createNativeHandle())
    }

    @Test
    fun aRegisteredNameYieldsAFreshHandleEachTime() {
        val a = NativeCustomCachePlugin("test-hook-counter").createNativeHandle()
        val b = NativeCustomCachePlugin("test-hook-counter").createNativeHandle()
        assertNotEquals(0L, a)
        assertNotEquals(0L, b)
        // Each cache gets its own instance, so no state is shared between two
        // caches that happen to name the same plugin.
        assertNotEquals(a, b)
    }

    // ─── Hooks actually firing, on the Kotlin path ──────────────

    @Test
    fun hooksFireOnTheSameCadenceAsTheOtherCores() {
        enqueue(count = 1)
        val c = newCache(listOf(NativeCustomCachePlugin("test-hook-counter")))

        val first = c.getBlocking(url("/a.bin"))
        assertNotNull("first get returned null", first)
        assertEquals("written once, on the miss", 1, counter("cacheWillWrite"))
        assertEquals("nothing cached to read on a miss", 0, counter("cacheWillRead"))

        val second = c.getBlocking(url("/a.bin"))
        assertNotNull("second get returned null", second)
        assertTrue("second get should be a hit", second!!.fromCache)
        assertEquals("read once, on the hit", 1, counter("cacheWillRead"))
        // Once per call either way - the hook exists to see the request, not
        // the download.
        assertEquals(2, counter("requestWillStart"))
        assertTrue(counter("cacheKeyWillResolve") >= 1)
    }

    @Test
    fun scalarConfigReachesTheFactoryAndChangesTheBytesAtRest() {
        // The only thing that crosses the bridge is the type name and this
        // map, so an encrypting plugin that decrypts correctly is also proof
        // the key arrived intact.
        enqueue(count = 1)
        val c = newCache(listOf(NativeCustomCachePlugin("test-xor", mapOf("key" to 0x42L))))

        val media = c.getBlocking(url("/secret.bin"))
        assertNotNull(media)
        val onDisk = File(media!!.src.removePrefix("file://")).readBytes()
        assertEquals(body.length, onDisk.size)
        // Ciphertext at rest: every byte flipped by the key the map carried.
        val expected = body.toByteArray().map { (it.toInt() xor 0x42).toByte() }
        assertEquals(expected.take(16), onDisk.take(16))
        assertNotEquals(body.toByteArray().take(16), onDisk.take(16))
    }

    @Test
    fun aKeyRewriterChangesTheKeyTheCacheReportsAndIsQueryableByIt() {
        enqueue(count = 1)
        val c = newCache(
            listOf(NativeCustomCachePlugin("test-key-prefix", mapOf("prefix" to "kt/"))),
        )

        val media = c.getBlocking(url("/prefixed.bin"))
        assertNotNull(media)
        assertTrue(
            "key was not rewritten: ${media!!.cacheKey}",
            media.cacheKey.startsWith("kt/"),
        )
        assertTrue("entry not findable by its rewritten key", c.has(media.cacheKey))
    }

    @Test
    fun anUnregisteredPluginIsSkippedAndTheCacheStillWorks() {
        // A typo in a plugin name should cost you the plugin, not the cache.
        enqueue(count = 1)
        val c = newCache(
            listOf(
                NativeCustomCachePlugin("no-such-plugin"),
                NativeCustomCachePlugin("test-hook-counter"),
            ),
        )

        val media = c.getBlocking(url("/still-works.bin"))
        assertNotNull("cache stopped working because of an unknown plugin", media)
        assertEquals(body.length.toLong(), media!!.sizeBytes)
        // The registered one beside it still ran.
        assertEquals(1, counter("cacheWillWrite"))
    }

    @Test
    fun theVetoHookProtectsItsKeysAndEvictionContinuesPastThem() {
        // Two protected entries plus enough unprotected ones to blow a tight
        // budget. A veto has to skip the candidate rather than end the sweep,
        // or the cache silently stops honouring its own limit - which the JS
        // core did until this behaviour, long asserted here on the C++ side
        // (and in `examples/android/…/PluginE2ETest.kt`), was compared to it.
        enqueue(count = 4)
        val c = newCache(
            listOf(
                NativeCustomCachePlugin("test-evict-veto", mapOf("protectedPrefix" to "pinned/")),
                NativeCustomCachePlugin("test-hook-counter"),
            ),
            maxSizeBytes = 5000,
        )

        c.getBlocking(url("/p1.bin"), GetOptions(cacheKey = "pinned/a"))
        c.getBlocking(url("/p2.bin"), GetOptions(cacheKey = "pinned/b"))
        c.getBlocking(url("/f1.bin"), GetOptions(cacheKey = "free/c"))
        c.getBlocking(url("/f2.bin"), GetOptions(cacheKey = "free/d"))

        assertTrue("protected entry was evicted", c.has("pinned/a"))
        assertTrue("protected entry was evicted", c.has("pinned/b"))
        assertFalse(
            "nothing was evicted, so the budget was abandoned rather than enforced",
            c.has("free/c") && c.has("free/d"),
        )
        assertTrue("the veto hook never ran", counter("cacheWillEvict") >= 1)
    }
}
