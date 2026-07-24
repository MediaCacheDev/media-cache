package dev.mediacache

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Pure-JVM unit tests for [NativeCustomCachePlugin] configuration surface.
 *
 * End-to-end plugin execution (round-tripping through the JNI bridge into
 * the C++ factory registry) is covered by the instrumented tests in
 * `src/androidTest/` since they require the native library to load.
 */
class CachePluginTest {

    @Test
    fun `type is set from constructor`() {
        val plugin = NativeCustomCachePlugin("my-encrypt")
        assertEquals("my-encrypt", plugin.type)
    }

    @Test
    fun `config defaults to empty`() {
        val plugin = NativeCustomCachePlugin("my-encrypt")
        assertTrue(plugin.config.isEmpty())
    }

    @Test
    fun `config values are preserved`() {
        val cfg = mapOf<String, Any>(
            "key" to 42L,
            "mode" to "xor",
            "enabled" to true,
            "rate" to 0.5,
        )
        val plugin = NativeCustomCachePlugin("my-encrypt", cfg)
        assertEquals(42L, plugin.config["key"])
        assertEquals("xor", plugin.config["mode"])
        assertEquals(true, plugin.config["enabled"])
        assertEquals(0.5, plugin.config["rate"])
    }

    // ─── CacheConfig integration ─────────────────────────────────

    @Test
    fun `CacheConfig plugins defaults to empty list`() {
        val config = CacheConfig(basePath = "/tmp/unused")
        assertTrue(config.plugins.isEmpty())
    }

    @Test
    fun `CacheConfig plugins preserves entries`() {
        val p1 = NativeCustomCachePlugin("a")
        val p2 = NativeCustomCachePlugin("b", mapOf("x" to 1L))
        val config = CacheConfig(
            basePath = "/tmp/unused",
            plugins = listOf(p1, p2)
        )
        assertEquals(2, config.plugins.size)
        assertEquals("a", config.plugins[0].type)
        assertEquals("b", config.plugins[1].type)
        assertEquals(1L, config.plugins[1].config["x"])
    }
}
