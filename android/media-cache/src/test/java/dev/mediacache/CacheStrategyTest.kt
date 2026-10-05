package dev.mediacache

import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

/**
 * A strategy crosses into the core as a type string plus a JSON object of
 * options. These pin that marshalling and the parsing back from option
 * bundles and stored entries. Pure JVM: nothing here touches the native
 * library, so [CacheStrategy.isKnown] is left to the instrumented tests.
 */
class CacheStrategyTest {

    @Test
    fun `built-ins carry the core's type names`() {
        assertEquals("cache-first", CacheStrategy.CacheFirst.type)
        assertEquals("network-first", CacheStrategy.NetworkFirst().type)
        assertEquals("stale-while-revalidate", CacheStrategy.StaleWhileRevalidate.type)
        assertEquals("cache-only", CacheStrategy.CacheOnly.type)
        assertEquals("network-only", CacheStrategy.NetworkOnly.type)
    }

    @Test
    fun `fromType returns the built-in for each built-in type`() {
        assertSame(CacheStrategy.CacheFirst, CacheStrategy.fromType("cache-first"))
        assertEquals(CacheStrategy.NetworkFirst(), CacheStrategy.fromType("network-first"))
        assertSame(CacheStrategy.StaleWhileRevalidate, CacheStrategy.fromType("stale-while-revalidate"))
        assertSame(CacheStrategy.CacheOnly, CacheStrategy.fromType("cache-only"))
        assertSame(CacheStrategy.NetworkOnly, CacheStrategy.fromType("network-only"))
    }

    @Test
    fun `fromType models network-first's fallbackAfterMs`() {
        assertEquals(
            CacheStrategy.NetworkFirst(fallbackAfterMs = 750),
            CacheStrategy.fromType("network-first", mapOf("fallbackAfterMs" to 750)),
        )
    }

    @Test
    fun `fromType keeps options a built-in doesn't model as a Custom`() {
        val s = CacheStrategy.fromType("cache-first", mapOf("maxAgeMs" to 10L))
        assertTrue(s is CacheStrategy.Custom)
        assertEquals("cache-first", s.type)
        assertEquals(mapOf("maxAgeMs" to 10L), s.config)
    }

    @Test
    fun `fromType names an unregistered type as a Custom`() {
        assertEquals(CacheStrategy.Custom("cache-then-poll"), CacheStrategy.fromType("cache-then-poll"))
    }

    @Test
    fun `configJson is null without options`() {
        assertNull(CacheStrategy.CacheFirst.configJson)
        assertNull(CacheStrategy.NetworkFirst().configJson)
    }

    @Test
    fun `configJson carries the options`() {
        val json = JSONObject(CacheStrategy.NetworkFirst(fallbackAfterMs = 500).configJson!!)
        assertEquals(500L, json.getLong("fallbackAfterMs"))
        assertEquals(1, json.length())
    }

    @Test
    fun `toDescriptor puts the type beside the options`() {
        val d = CacheStrategy.Custom("poll", mapOf("intervalMs" to 1000L, "loud" to true)).toDescriptor()
        assertEquals("poll", d.getString("type"))
        assertEquals(1000L, d.getLong("intervalMs"))
        assertTrue(d.getBoolean("loud"))
    }

    @Test
    fun `strategyFromJson reads a type string`() {
        assertSame(CacheStrategy.StaleWhileRevalidate, strategyFromJson("stale-while-revalidate"))
        assertNull(strategyFromJson(""))
        assertNull(strategyFromJson(null))
    }

    @Test
    fun `strategyFromJson reads a descriptor object`() {
        val d = JSONObject().put("type", "network-first").put("fallbackAfterMs", 250)
        assertEquals(CacheStrategy.NetworkFirst(fallbackAfterMs = 250), strategyFromJson(d))
        assertNull(strategyFromJson(JSONObject().put("fallbackAfterMs", 250)))
    }

    @Test
    fun `strategyFromJson drops non-scalar options`() {
        val d = JSONObject().put("type", "poll").put("nested", JSONObject()).put("n", 2)
        assertEquals(CacheStrategy.Custom("poll", mapOf("n" to 2)), strategyFromJson(d))
    }

    @Test
    fun `strategyFromJson reads the legacy index`() {
        assertSame(CacheStrategy.CacheOnly, strategyFromJson(3))
        assertNull(strategyFromJson(99))
    }

    @Test
    fun `GetOptions fromJsonString reads an object strategy`() {
        val json = JSONObject()
            .put("strategy", JSONObject().put("type", "network-first").put("fallbackAfterMs", 900))
            .toString()
        assertEquals(CacheStrategy.NetworkFirst(fallbackAfterMs = 900), GetOptions.fromJsonString(json)!!.strategy)
    }

    @Test
    fun `stored entries surface their strategy type`() {
        val rd = MediaCache.parseRequestDefaults(JSONObject().put("strategy", "cache-then-poll"))
        assertEquals(CacheStrategy.Custom("cache-then-poll"), rd.strategy)
    }
}
