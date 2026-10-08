package dev.mediacache

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Unit tests for [ProgressCadence] - the subscription-driven native
 * producer-cadence aggregator (design §10.6). Pure Kotlin, no JNI: it collapses
 * many `everyMs` subscriptions into a single resolved interval per `(kind, key)`
 * (min across per-key subscribers + global floor) and pushes only the diffs.
 *
 * Mirrors the RN `progress-cadence.test.ts` matrix so the two aggregators stay
 * behaviourally identical. The bridge plumbing (Kotlin → JNI → C++) is covered
 * by the instrumented device suite.
 */
class ProgressCadenceTest {
    private val KIND_DOWNLOAD = 0
    private val KIND_CACHE = 1

    private class Recorder {
        val pushed = mutableListOf<Triple<Int, String, Int>>()
        val cleared = mutableListOf<Pair<Int, String>>()
        val cadence = ProgressCadence(
            push = { kind, cacheKey, interval -> pushed.add(Triple(kind, cacheKey, interval)) },
            clear = { kind, cacheKey -> cleared.add(Pair(kind, cacheKey)) },
        )
    }

    @Test
    fun pushesPerKeyIntervalOnFirstSubscribe() {
        val r = Recorder()
        r.cadence.register(KIND_DOWNLOAD, "a.mp4", 100)
        assertEquals(listOf(Triple(KIND_DOWNLOAD, "a.mp4", 100)), r.pushed)
    }

    @Test
    fun ignoresNonPositiveEveryMs() {
        val r = Recorder()
        val d = r.cadence.register(KIND_DOWNLOAD, "a.mp4", 0)
        assertTrue(r.pushed.isEmpty())
        d() // inert
        assertTrue(r.pushed.isEmpty())
    }

    @Test
    fun pushesOnlyWhenResolvedMinMovesFiner() {
        val r = Recorder()
        r.cadence.register(KIND_DOWNLOAD, "a.mp4", 100)
        r.cadence.register(KIND_DOWNLOAD, "a.mp4", 200) // coarser → no push
        r.cadence.register(KIND_DOWNLOAD, "a.mp4", 50) // finer → push 50
        assertEquals(
            listOf(
                Triple(KIND_DOWNLOAD, "a.mp4", 100),
                Triple(KIND_DOWNLOAD, "a.mp4", 50),
            ),
            r.pushed,
        )
    }

    @Test
    fun relaxesToNextFinestWhenFastestLeaves() {
        val r = Recorder()
        r.cadence.register(KIND_DOWNLOAD, "a.mp4", 200)
        val offFast = r.cadence.register(KIND_DOWNLOAD, "a.mp4", 50)
        offFast()
        assertEquals(
            listOf(
                Triple(KIND_DOWNLOAD, "a.mp4", 200),
                Triple(KIND_DOWNLOAD, "a.mp4", 50),
                Triple(KIND_DOWNLOAD, "a.mp4", 200),
            ),
            r.pushed,
        )
    }

    @Test
    fun clearsKeyOnceLastObserverLeaves() {
        val r = Recorder()
        val a = r.cadence.register(KIND_DOWNLOAD, "a.mp4", 50)
        val b = r.cadence.register(KIND_DOWNLOAD, "a.mp4", 50)
        a()
        assertTrue(r.cleared.isEmpty()) // still one live
        b()
        assertEquals(listOf(Pair(KIND_DOWNLOAD, "a.mp4")), r.cleared)
    }

    @Test
    fun keylessRequestPushesGlobalFloor() {
        val r = Recorder()
        r.cadence.register(KIND_DOWNLOAD, null, 75)
        assertEquals(listOf(Triple(KIND_DOWNLOAD, "*", 75)), r.pushed)
    }

    @Test
    fun combinesGlobalFloorWithFinerPerKey() {
        val r = Recorder()
        r.cadence.register(KIND_DOWNLOAD, null, 500)
        r.cadence.register(KIND_DOWNLOAD, "a.mp4", 40) // min(500,40)=40
        assertEquals(
            listOf(
                Triple(KIND_DOWNLOAD, "*", 500),
                Triple(KIND_DOWNLOAD, "a.mp4", 40),
            ),
            r.pushed,
        )
    }

    @Test
    fun repushesPerKeyWhenGlobalFloorChanges() {
        val r = Recorder()
        r.cadence.register(KIND_DOWNLOAD, null, 500)
        r.cadence.register(KIND_DOWNLOAD, "a.mp4", 300) // min(500,300)=300
        r.cadence.register(KIND_DOWNLOAD, null, 80) // finer global → a.mp4=80, '*'=80
        assertTrue(r.pushed.contains(Triple(KIND_DOWNLOAD, "*", 80)))
        assertTrue(r.pushed.contains(Triple(KIND_DOWNLOAD, "a.mp4", 80)))
    }

    @Test
    fun kindsAreIndependent() {
        val r = Recorder()
        r.cadence.register(KIND_DOWNLOAD, "a.mp4", 100)
        r.cadence.register(KIND_CACHE, "a.mp4", 50)
        assertEquals(
            listOf(
                Triple(KIND_DOWNLOAD, "a.mp4", 100),
                Triple(KIND_CACHE, "a.mp4", 50),
            ),
            r.pushed,
        )
    }

    @Test
    fun perKeyFallsBackToGlobalAndIsClearedWhenOwnSubLeaves() {
        val r = Recorder()
        r.cadence.register(KIND_DOWNLOAD, null, 200)
        val offCacheKey = r.cadence.register(KIND_DOWNLOAD, "a.mp4", 50) // a.mp4=50
        offCacheKey() // a.mp4's own sub gone → falls back to global; distinct override cleared
        assertTrue(r.pushed.contains(Triple(KIND_DOWNLOAD, "*", 200)))
        assertTrue(r.cleared.contains(Pair(KIND_DOWNLOAD, "a.mp4")))
    }
}
