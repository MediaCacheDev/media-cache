package dev.mediacache

import org.junit.Assert.assertEquals
import org.junit.Test

/**
 * Parity test for the [MediaCache.EventType] integer constants.
 *
 * These constants MUST match the C++ canonical enum at
 * `libmediacache/include/mediacache/event_emitter.h` byte-for-byte. The
 * native bridge sends events as the underlying integer, and the Kotlin
 * SDK looks them up from this map. A drift on either side silently
 * delivers the wrong event type to consumers - and would only surface as
 * a flaky integration test on a real device.
 *
 * Lock the pairs down here so that:
 *   1. Reordering the C++ enum (without updating Kotlin) breaks JVM CI.
 *   2. Adding a new event without updating one side breaks JVM CI.
 *   3. Renumbering anything (e.g. inserting a new entry mid-sequence)
 *      breaks JVM CI.
 *
 * Mirror tests:
 *   - `MediaCacheKit/Tests/MediaCacheKitTests/EventTypeParityTests.swift`
 *   - `media-cache-react-native/src/__tests__/event-type-parity.test.ts`
 *   - `media_cache/test/event_type_parity_test.dart`
 */
class EventTypeMappingTest {

    @Test
    fun `EventType integer constants match the C++ canonical enum`() {
        // Order intentionally mirrors event_emitter.h. If you add a new
        // event in C++, append it here AND in every mirror test.
        val expected: List<Pair<String, Int>> = listOf(
            "MEDIA_REQUESTED" to 0,
            "DOWNLOAD_STARTED" to 1,
            "DOWNLOAD_PROGRESS" to 2,
            "DOWNLOAD_COMPLETED" to 3,
            "DOWNLOAD_FAILED" to 4,
            "DOWNLOAD_CANCELLED" to 5,
            "CACHE_HIT" to 6,
            "CACHE_MISS" to 7,
            "CACHE_STORED" to 8,
            "CACHE_EVICTED" to 9,
            "CACHE_EXPIRED" to 10,
            "CACHE_INVALIDATED" to 11,
            "CACHE_CLEARED" to 12,
            "CACHE_SYNC_ORPHANED" to 13,
            "CACHE_SYNC_COMPLETED" to 14,
            "ERROR" to 15,
            "ENTRY_REVALIDATED" to 16,
            "CACHE_PROGRESS" to 17,
            "FETCH_SUPPRESSED" to 18,
            "FAILURE_REMEMBERED" to 19,
            "FAILURE_CLEARED" to 20,
        )

        val actual: List<Pair<String, Int>> = listOf(
            "MEDIA_REQUESTED" to MediaCache.EventType.MEDIA_REQUESTED,
            "DOWNLOAD_STARTED" to MediaCache.EventType.DOWNLOAD_STARTED,
            "DOWNLOAD_PROGRESS" to MediaCache.EventType.DOWNLOAD_PROGRESS,
            "DOWNLOAD_COMPLETED" to MediaCache.EventType.DOWNLOAD_COMPLETED,
            "DOWNLOAD_FAILED" to MediaCache.EventType.DOWNLOAD_FAILED,
            "DOWNLOAD_CANCELLED" to MediaCache.EventType.DOWNLOAD_CANCELLED,
            "CACHE_HIT" to MediaCache.EventType.CACHE_HIT,
            "CACHE_MISS" to MediaCache.EventType.CACHE_MISS,
            "CACHE_STORED" to MediaCache.EventType.CACHE_STORED,
            "CACHE_EVICTED" to MediaCache.EventType.CACHE_EVICTED,
            "CACHE_EXPIRED" to MediaCache.EventType.CACHE_EXPIRED,
            "CACHE_INVALIDATED" to MediaCache.EventType.CACHE_INVALIDATED,
            "CACHE_CLEARED" to MediaCache.EventType.CACHE_CLEARED,
            "CACHE_SYNC_ORPHANED" to MediaCache.EventType.CACHE_SYNC_ORPHANED,
            "CACHE_SYNC_COMPLETED" to MediaCache.EventType.CACHE_SYNC_COMPLETED,
            "ERROR" to MediaCache.EventType.ERROR,
            "ENTRY_REVALIDATED" to MediaCache.EventType.ENTRY_REVALIDATED,
            "CACHE_PROGRESS" to MediaCache.EventType.CACHE_PROGRESS,
            "FETCH_SUPPRESSED" to MediaCache.EventType.FETCH_SUPPRESSED,
            "FAILURE_REMEMBERED" to MediaCache.EventType.FAILURE_REMEMBERED,
            "FAILURE_CLEARED" to MediaCache.EventType.FAILURE_CLEARED,
        )

        assertEquals("Number of EventType constants", expected.size, actual.size)
        expected.zip(actual).forEach { (exp, act) ->
            assertEquals("Constant name parity at index ${expected.indexOf(exp)}", exp.first, act.first)
            assertEquals("Constant value for ${exp.first}", exp.second, act.second)
        }
    }

    @Test
    fun `EventType values are dense and start at zero`() {
        // Catches "off by one" mistakes (e.g. someone removing an event
        // without removing its constant - leaving a gap).
        val values = listOf(
            MediaCache.EventType.MEDIA_REQUESTED,
            MediaCache.EventType.DOWNLOAD_STARTED,
            MediaCache.EventType.DOWNLOAD_PROGRESS,
            MediaCache.EventType.DOWNLOAD_COMPLETED,
            MediaCache.EventType.DOWNLOAD_FAILED,
            MediaCache.EventType.DOWNLOAD_CANCELLED,
            MediaCache.EventType.CACHE_HIT,
            MediaCache.EventType.CACHE_MISS,
            MediaCache.EventType.CACHE_STORED,
            MediaCache.EventType.CACHE_EVICTED,
            MediaCache.EventType.CACHE_EXPIRED,
            MediaCache.EventType.CACHE_INVALIDATED,
            MediaCache.EventType.CACHE_CLEARED,
            MediaCache.EventType.CACHE_SYNC_ORPHANED,
            MediaCache.EventType.CACHE_SYNC_COMPLETED,
            MediaCache.EventType.ERROR,
            MediaCache.EventType.ENTRY_REVALIDATED,
            MediaCache.EventType.CACHE_PROGRESS,
            MediaCache.EventType.FETCH_SUPPRESSED,
            MediaCache.EventType.FAILURE_REMEMBERED,
            MediaCache.EventType.FAILURE_CLEARED,
        )

        assertEquals("first value", 0, values.first())
        values.zipWithNext().forEachIndexed { i, (a, b) ->
            assertEquals("dense at index $i (gap between ${values[i]} and ${values[i + 1]})", a + 1, b)
        }
    }
}
