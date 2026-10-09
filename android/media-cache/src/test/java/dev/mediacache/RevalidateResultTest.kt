package dev.mediacache

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/**
 * The JNI bridge reports a revalidation's status by its wire name; these pin the
 * names to the ones the C++ core and every other binding use.
 */
class RevalidateResultTest {

    @Test
    fun `wire names match the core`() {
        assertEquals(
            listOf("updated", "not-modified", "failed", "unsupported"),
            RevalidateStatus.entries.map { it.wireName },
        )
    }

    @Test
    fun `wire names round-trip`() {
        RevalidateStatus.entries.forEach {
            assertEquals(it, RevalidateStatus.fromWireName(it.wireName))
        }
    }

    @Test
    fun `an unknown status reads as failed`() {
        assertEquals(RevalidateStatus.FAILED, RevalidateStatus.fromWireName("bogus"))
    }

    @Test
    fun `optional fields default to null`() {
        val r = RevalidateResult(RevalidateStatus.UNSUPPORTED, "k", reason = "video")
        assertNull(r.entry)
        assertNull(r.error)
        assertNull(r.errorCode)
        assertEquals("video", r.reason)
    }
}
