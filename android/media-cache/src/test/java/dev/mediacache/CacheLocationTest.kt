package dev.mediacache

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertSame
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import java.io.File

/**
 * The location → directory mapping, which three bindings now share.
 *
 * Worth pinning precisely because the failure mode is invisible: every
 * candidate directory exists and is writable, so a wrong answer produces a
 * cache that works perfectly until the day Android reclaims it, or until a
 * user notices their backup carrying a few hundred megabytes of video they
 * could have re-downloaded. Nothing fails; the wrong thing just happens later.
 *
 * Robolectric rather than an instrumented test: the mapping is a question
 * about `Context`, and a stubbed `Context` answers it as well as a device.
 */
@RunWith(RobolectricTestRunner::class)
class CacheLocationTest {

    private val context: Context get() = ApplicationProvider.getApplicationContext()

    @Test
    fun `cache resolves under the reclaimable cache directory`() {
        val path = CacheLocation.resolveBasePath(context, CacheLocation.CACHE, "media")
        assertEquals(File(context.cacheDir, "media").absolutePath, path)
    }

    @Test
    fun `files resolves under no-backup rather than the plain files directory`() {
        val path = CacheLocation.resolveBasePath(context, CacheLocation.FILES, "media")
        // `filesDir` would be the obvious reading of the name and is what an
        // earlier React Native build used. Android Auto Backup covers it, so
        // the cache would ride to the user's Drive quota - for bytes the app
        // can fetch again. `noBackupFilesDir` is the same durability without
        // asking the app to merge backup rules into its manifest.
        assertEquals(File(context.noBackupFilesDir, "media").absolutePath, path)
        assertNotEquals(File(context.filesDir, "media").absolutePath, path)
    }

    @Test
    fun `documents resolves to app-specific external storage when one is mounted`() {
        val path = CacheLocation.resolveBasePath(context, CacheLocation.DOCUMENTS, "media")
        val external = context.getExternalFilesDir(android.os.Environment.DIRECTORY_DOCUMENTS)
        // Robolectric always mounts one; the fallback branch is exercised below
        // through its observable property rather than by unmounting.
        assertEquals(File(external, "media").absolutePath, path)
    }

    @Test
    fun `every location is created, absolute, and distinct from the others`() {
        val paths = CacheLocation.entries.map {
            CacheLocation.resolveBasePath(context, it, "media")
        }
        for (path in paths) {
            // The engine rejects a relative base path outright: it logs one
            // error and then writes relative to the process working directory,
            // which on Android is `/`. A cache that fails every write while
            // reporting itself configured is the worst outcome available here.
            assertTrue("not absolute: $path", path.startsWith("/"))
            assertTrue("not created: $path", File(path).isDirectory)
        }
        assertEquals("locations share a directory: $paths", paths.size, paths.toSet().size)
    }

    @Test
    fun `name separates two caches inside one location`() {
        val a = CacheLocation.resolveBasePath(context, CacheLocation.CACHE, "thumbs")
        val b = CacheLocation.resolveBasePath(context, CacheLocation.CACHE, "video")
        assertNotEquals(a, b)
    }

    @Test
    fun `an unrecognised wire value is null so callers can apply their own default`() {
        assertEquals(CacheLocation.CACHE, CacheLocation.fromWire("cache"))
        assertEquals(CacheLocation.FILES, CacheLocation.fromWire("files"))
        assertEquals(CacheLocation.DOCUMENTS, CacheLocation.fromWire("documents"))
        // Not an exception: a binding on a newer JS version than its native
        // half should fall back to the safe location, not refuse to start.
        assertEquals(null, CacheLocation.fromWire("Documents"))
        assertEquals(null, CacheLocation.fromWire(null))
    }

    // ─── CacheConfig, which defers the same mapping until it has a Context ───

    @Test
    fun `a config that names nothing lands in the cache directory under the shared name`() {
        assertEquals(
            File(context.cacheDir, CacheLocation.DEFAULT_NAME).absolutePath,
            CacheConfig().resolveBasePath(context)
        )
    }

    @Test
    fun `location and name choose the directory when basePath is null`() {
        val config = CacheConfig(location = CacheLocation.FILES, name = "videos")
        assertEquals(
            File(context.noBackupFilesDir, "videos").absolutePath,
            config.resolveBasePath(context)
        )
    }

    @Test
    fun `an explicit basePath wins over location and name`() {
        val config = CacheConfig(
            basePath = "/tmp/somewhere-else",
            location = CacheLocation.DOCUMENTS,
            name = "ignored",
        )
        assertEquals("/tmp/somewhere-else", config.resolveBasePath(context))
    }

    @Test
    fun `withResolvedBasePath fills in the path and changes nothing else`() {
        val config = CacheConfig(name = "thumbs", maxSizeBytes = 123L)
        // Against a copy of the same instance, because CacheConfig carries
        // members with identity equality (the default DecayEvictionPolicy),
        // so two separately built configs never compare equal anyway.
        assertEquals(
            config.copy(basePath = File(context.cacheDir, "thumbs").absolutePath),
            config.withResolvedBasePath(context)
        )
    }

    @Test
    fun `a config that already has a path is returned as-is`() {
        val config = CacheConfig(basePath = "/tmp/already-chosen")
        assertSame(config, config.withResolvedBasePath(context))
    }

    @Test
    fun `constructing without a path fails loudly and says which call to use`() {
        // Structural, not a tuning problem: degrading to a default would give
        // the engine a relative path and a cache that fails every write while
        // reporting itself configured.
        val thrown = assertThrows(IllegalArgumentException::class.java) {
            MediaCache(CacheConfig())
        }
        assertTrue(
            "message should point at the call that can resolve it: ${thrown.message}",
            thrown.message!!.contains("MediaCache.create(context, config)")
        )
    }

    @Test
    fun `resolving is idempotent for an existing directory with contents`() {
        val first = CacheLocation.resolveBasePath(context, CacheLocation.FILES, "media")
        File(first, "entry.bin").writeBytes(byteArrayOf(1, 2, 3))
        val second = CacheLocation.resolveBasePath(context, CacheLocation.FILES, "media")
        assertEquals(first, second)
        // A resolver that recreated the directory would silently empty a cache
        // on every launch - which reads, from inside the app, exactly like an
        // eviction bug.
        assertTrue(File(second, "entry.bin").exists())
        assertFalse(File(second, "entry.bin").readBytes().isEmpty())
    }
}
