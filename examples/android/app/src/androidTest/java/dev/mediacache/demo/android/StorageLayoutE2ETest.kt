package dev.mediacache.demo.android

import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import dev.mediacache.CacheConfig
import dev.mediacache.MediaCache
import dev.mediacache.PutOptions
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File
import java.util.UUID

/**
 * End-to-end on-disk layout & filenaming tests for test-app-android.
 *
 * Pins the Mirror / Flat / Hashed contract one layer above the C++ unit
 * tests (`libmediacache/tests/test_storage_layout.cpp`) and the JS/Node
 * adapter tests (`packages/media-cache/src/__tests__/storage-layout.test.ts`,
 * `packages/media-cache/src/node/__tests__/filesystem-storage-layout.test.ts`)
 * - these instrumented tests reach all the way through the real Kotlin
 * `MediaCache` wrapper, the JNI bridge, and the C++ `RangeStore` to walk
 * the actual on-disk tree the engine produces inside the app's cache dir.
 *
 * `put()` is used (rather than network-fetching `get()`) on purpose so
 * the test stays fully hermetic - no MockWebServer, no flakes, no port
 * binding on the emulator. The path-shape contract is identical for the
 * two code paths because both funnel through `RangeStore::dataPath()`.
 *
 * Sibling suites (kept in lockstep so a contract change here flags
 * cross-platform):
 *   • iOS:     `test-app-ios/Tests/DemoPluginsE2ETests/StorageLayoutE2ETests.swift`
 *   • Flutter: `test-app-flutter/integration_test/storage_layout_test.dart`
 */
@RunWith(AndroidJUnit4::class)
class StorageLayoutE2ETest {

    private val caches = mutableListOf<Triple<MediaCache, File, File>>()

    @After
    fun tearDown() {
        caches.forEach { (cache, root, _) ->
            runCatching { cache.destroy() }
            runCatching { root.deleteRecursively() }
        }
        caches.clear()
    }

    // ─── Mirror layout (default, cross-platform) ───────────────────────

    @Test
    fun mirrorLayout_customCacheKeyWithSlashes_createsRealFolders() = runBlocking {
        val (cache, _, dataDir) = makeCache(layout = "mirror")

        cache.put(
            url = null,
            data = "hero-bytes".toByteArray(),
            options = PutOptions(cacheKey = "assets/images/hero.jpg"),
        )

        // The user-facing contract: every `/` in a custom cacheKey becomes
        // a real directory boundary, mirroring the same behaviour URL-shaped
        // keys get for free. README §"Custom cacheKeys with slashes shape
        // the on-disk tree" pins this.
        val expected = File(dataDir, "assets/images/hero.jpg")
        assertTrue(
            "expected mirror layout to lay file out at $expected; saw: ${listTree(dataDir)}",
            expected.isFile,
        )
        assertEquals(10L, expected.length())
    }

    @Test
    fun mirrorLayout_filenameOverride_replacesLeafSegment() = runBlocking {
        val (cache, _, dataDir) = makeCache(layout = "mirror")

        cache.put(
            url = null,
            data = ByteArray(8) { 0x42 },
            options = PutOptions(
                cacheKey = "assets/images/hero.jpg",
                filename = "thumb.jpg",
            ),
        )

        // Filename override replaces the URL-basename / cacheKey leaf
        // rather than nesting inside it - same semantics as JS and C++.
        assertFalse(
            "leaf segment should be replaced, not turned into a parent folder",
            File(dataDir, "assets/images/hero.jpg").exists(),
        )
        assertTrue(
            "expected explicit filename to land at assets/images/thumb.jpg; saw: ${listTree(dataDir)}",
            File(dataDir, "assets/images/thumb.jpg").isFile,
        )
    }

    @Test
    fun mirrorLayout_siblingKeysClusterUnderSharedFolder() = runBlocking {
        val (cache, _, dataDir) = makeCache(layout = "mirror")

        cache.put(null, byteArrayOf(1, 2, 3), PutOptions(cacheKey = "team/a.bin"))
        cache.put(null, byteArrayOf(4, 5, 6), PutOptions(cacheKey = "team/b.bin"))

        val team = File(dataDir, "team")
        assertTrue("'team/' folder must exist", team.isDirectory)
        val siblings = team.listFiles()?.map { it.name }?.toSet() ?: emptySet()
        assertTrue(
            "expected a.bin and b.bin to share the team/ folder, got $siblings",
            siblings.containsAll(setOf("a.bin", "b.bin")),
        )
    }

    // ─── Flat layout (every entry at the root) ─────────────────────────

    @Test
    fun flatLayout_allEntriesShareTheRootDirectory() = runBlocking {
        val (cache, _, dataDir) = makeCache(layout = "flat")

        cache.put(null, byteArrayOf(1), PutOptions(cacheKey = "alpha", filename = "alpha.bin"))
        cache.put(null, byteArrayOf(2), PutOptions(cacheKey = "beta", filename = "beta.bin"))

        // The data files live as immediate children of the root dir. Per-key
        // byte coverage is folded into the index record (at `<root>/index.json`
        // + `<root>/entries/`, siblings of `dataDir`), so Flat layout no longer
        // needs a `.index/` coverage sidecar; if a `.index/` folder appears at
        // all it only holds composite member/signed-url sidecars. Either way
        // Flat must create NO per-entry data directories.
        assertTrue(File(dataDir, "alpha.bin").isFile)
        assertTrue(File(dataDir, "beta.bin").isFile)
        val nonIndexDirs = dataDir.listFiles()
            ?.filter { it.isDirectory && it.name != ".index" }
            ?.map { it.name }
            ?: emptyList()
        assertTrue(
            "Flat layout must not create per-entry folders; offenders: $nonIndexDirs",
            nonIndexDirs.isEmpty(),
        )
    }

    // ─── Hashed layout (legacy opaque per-entry dirs) ──────────────────

    @Test
    fun hashedLayout_writesIntoOpaquePerKeyDirectories() = runBlocking {
        val (cache, _, dataDir) = makeCache(layout = "hashed")

        cache.put(null, byteArrayOf(1, 2), PutOptions(cacheKey = "alpha"))
        cache.put(null, byteArrayOf(3, 4), PutOptions(cacheKey = "beta"))

        // Hashed layout produces one opaque hex-named directory per key
        // holding the data file. (Per-key coverage now lives in the folded
        // index record at `<root>/index.json` + `<root>/entries/`, not in a
        // per-dir `index.json` sidecar.) Two distinct keys → exactly two
        // sibling directories at the root.
        val children = dataDir.listFiles()?.filter { it.isDirectory } ?: emptyList()
        assertEquals(
            "expected 2 per-entry hashed dirs, got: ${children.map { it.name }}",
            2, children.size,
        )
        for (child in children) {
            // No literal "alpha"/"beta" segments must appear - hashed layout
            // hides the cacheKey behind an FNV-1a-64 hex digest.
            assertFalse(
                "hashed layout dir name '${child.name}' must not leak the raw key",
                child.name == "alpha" || child.name == "beta",
            )
        }
    }

    // ─── defaultNaming = "uuid" ────────────────────────────────────────

    @Test
    fun defaultNamingUuid_picksUuidShapedFilenameInFlatLayout() = runBlocking {
        val (cache, _, dataDir) = makeCache(layout = "flat", defaultNaming = "uuid")

        cache.put(
            url = null,
            data = "payload".toByteArray(),
            options = PutOptions(cacheKey = "user/avatar.png"),
        )

        // `defaultNaming = "uuid"` means: when neither `naming` nor an
        // explicit `filename` is supplied, the engine mints a UUID-shaped
        // basename instead of falling through to the URL/cacheKey leaf.
        // We don't pin the exact UUID (it's random by design) - we pin
        // the shape: hex-with-dashes. URL-less puts have no extension to
        // preserve, so we don't assert on `.png` here (the cacheKey is
        // not a URL - `urlExtension("")` returns "").
        val files = dataDir.listFiles()
            ?.filter { it.isFile }
            ?.map { it.name }
            ?: emptyList()
        assertEquals(
            "expected exactly one data file at root, got $files",
            1, files.size,
        )
        val name = files.first()
        // UUID-v4 shape: 8-4-4-4-12 hex chars, no extension on URL-less puts.
        assertTrue(
            "expected UUID-v4 shaped basename, got '$name'",
            Regex("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
                .matches(name),
        )
    }

    // ─── Helpers ───────────────────────────────────────────────────────

    /**
     * Creates a fresh `MediaCache` rooted in a unique temp dir.
     *
     * Returns a triple `(cache, root, dataDir)` where:
     * - `root`  is the cache base path the caller passed in,
     * - `dataDir` is `<root>/data` - where the engine actually drops
     *   payloads (see `MediaCache::MediaCache()` in `media_cache.cpp`,
     *   which appends `/data` when constructing the `RangeStore`).
     *
     * All on-disk assertions in this suite walk `dataDir`, not `root`.
     */
    private fun makeCache(
        layout: String,
        defaultNaming: String = "original",
    ): Triple<MediaCache, File, File> {
        val root = File(
            InstrumentationRegistry.getInstrumentation().targetContext.cacheDir,
            "media-cache-layout-tests-${UUID.randomUUID()}",
        )
        root.mkdirs()
        val cache = MediaCache(
            CacheConfig(
                basePath = root.absolutePath,
                maxSizeBytes = 10L * 1024 * 1024,
                defaultTTL = null,
                layout = layout,
                defaultNaming = defaultNaming,
            )
        )
        val dataDir = File(root, "data")
        caches += Triple(cache, root, dataDir)
        return Triple(cache, root, dataDir)
    }

    /** Pretty-printed recursive listing for assertion-failure diagnostics. */
    private fun listTree(root: File): String =
        root.walkTopDown()
            .filter { it != root }
            .joinToString("\n  ", prefix = "\n  ") { it.relativeTo(root).path }
}
