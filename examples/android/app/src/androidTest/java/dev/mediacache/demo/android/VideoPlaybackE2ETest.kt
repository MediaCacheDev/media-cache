package dev.mediacache.demo.android

import android.content.Context
import android.graphics.SurfaceTexture
import android.view.Surface
import androidx.media3.common.MediaItem
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.DataSource
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory
import androidx.media3.exoplayer.trackselection.DefaultTrackSelector
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import dev.mediacache.CacheConfig
import dev.mediacache.MediaCacheDataSourceFactory
import dev.mediacache.MediaCache
import dev.mediacache.ProgressiveBufferController
import dev.mediacache.StreamingSessionOptions
import dev.mediacache.VideoDownloadMode
import dev.mediacache.VideoMemberStoreConfig
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.CopyOnWriteArrayList

/**
 * Native Android video playback e2e suite (video-e2e-test-plan.md groups
 * V1 / V3 / V4 / V5) - real ExoPlayer decode against the Node test-server's
 * ffmpeg fixtures (`make start-test-server`, reached via 10.0.2.2:4567).
 *
 * Unlike MediaCacheDataSourceInstrumentedTest (byte-level DataSource reads against
 * MockWebServer), every test here proves *playback liveness*: ExoPlayer
 * decodes onto a headless SurfaceTexture and the playhead must advance
 * without a PlaybackException. Server-side truth comes from the test-server
 * control plane: `/_counts` (per-URL request counts), `/_ranges` (Range
 * headers seen) and `/_blackhole` (dead-network simulation).
 *
 * Run: make e2e-android-playback
 *   (or: make build-aar start-test-server ensure-android-emulator &&
 *        cd test-app-android && ./gradlew :app:connectedDebugAndroidTest \
 *          -Pandroid.testInstrumentationRunnerArguments.class=dev.mediacache.demo.android.VideoPlaybackE2ETest)
 */
@UnstableApi
@RunWith(AndroidJUnit4::class)
class VideoPlaybackE2ETest {

    // ── Test-server plumbing ────────────────────────────────────────────

    companion object {
        /** Host-loopback as seen from the Android emulator. */
        private const val BASE = "http://10.0.2.2:4567"

        private const val FAST = "testvideo-faststart.mp4"
        private const val SLOW = "testvideo-slowstart.mp4"
        private const val WEBM = "testvideo.webm"
        private const val LONG = "testvideo-long.mp4"

        /** `/media/manifest.json` ground truth: name → (bytes, durationSec). */
        private var fixtureMeta: Map<String, Pair<Long, Long>>? = null
    }

    private lateinit var cache: MediaCache
    private lateinit var basePath: String
    private lateinit var context: Context
    private val sessions = CopyOnWriteArrayList<PlayerSession>()

    private fun media(name: String, query: String = "") = "$BASE/media/$name$query"
    private fun bytesOf(name: String) = fixtureMeta!!.getValue(name).first
    private fun durationOf(name: String) = fixtureMeta!!.getValue(name).second

    @Before
    fun setUp() {
        context = InstrumentationRegistry.getInstrumentation().targetContext
        ensureServerAndMeta()
        httpPost("/_counts/reset")
        httpPost("/_ranges/reset")
        httpPost("/_blackhole?on=0")

        basePath = File(context.cacheDir, "test_vp_${System.nanoTime()}").absolutePath
        cache = MediaCache(
            CacheConfig(
                basePath = basePath,
                maxSizeBytes = 200L * 1024 * 1024,
            )
        )
    }

    @After
    fun tearDown() {
        sessions.forEach { runCatching { it.release() } }
        sessions.clear()
        runCatching { httpPost("/_blackhole?on=0") }
        runCatching { cache.destroy() }
        File(basePath).deleteRecursively()
    }

    private fun ensureServerAndMeta() {
        if (fixtureMeta != null) return
        val health = runCatching { httpGet("/health") }
        if (health.getOrNull() != "ok") {
            fail(
                "test-server not reachable at $BASE - run `make start-test-server` " +
                    "on the host before this suite (error: ${health.exceptionOrNull()})"
            )
        }
        val json = JSONObject(httpGet("/media/manifest.json"))
        val meta = mutableMapOf<String, Pair<Long, Long>>()
        for (k in json.keys()) {
            val o = json.getJSONObject(k)
            meta[k] = o.getLong("bytes") to o.optLong("durationSec", 0)
        }
        fixtureMeta = meta
    }

    private fun httpGet(pathAndQuery: String): String {
        val conn = URL("$BASE$pathAndQuery").openConnection() as HttpURLConnection
        conn.connectTimeout = 3000
        conn.readTimeout = 10000
        try {
            return conn.inputStream.readBytes().decodeToString()
        } finally {
            conn.disconnect()
        }
    }

    private fun httpPost(pathAndQuery: String) {
        val conn = URL("$BASE$pathAndQuery").openConnection() as HttpURLConnection
        conn.requestMethod = "POST"
        conn.connectTimeout = 3000
        conn.readTimeout = 5000
        try {
            conn.inputStream.readBytes()
        } finally {
            conn.disconnect()
        }
    }

    /** Sum of server request counts across raw URLs containing [substr]. */
    private fun requestCount(substr: String): Int {
        val byUrl = JSONObject(httpGet("/_counts")).getJSONObject("byUrl")
        var total = 0
        for (k in byUrl.keys()) if (k.contains(substr)) total += byUrl.getInt(k)
        return total
    }

    /**
     * Start offsets of every Range header the server saw for URLs starting
     * with [pathPrefix] (e.g. `/media/testvideo-long.mp4`). A missing Range
     * header (plain GET) is reported as 0.
     */
    private fun requestedFromBytes(pathPrefix: String): List<Long> {
        val arr = JSONObject(httpGet("/_ranges?prefix=$pathPrefix")).getJSONArray("ranges")
        return (0 until arr.length()).map { i ->
            val h = if (arr.isNull(i)) null else arr.getString(i)
            // "bytes=S-E" | "bytes=S-" | null
            h?.substringAfter("bytes=")?.substringBefore("-")?.toLongOrNull() ?: 0L
        }
    }

    // ── Player harness ──────────────────────────────────────────────────

    private fun onMainSync(block: () -> Unit) =
        InstrumentationRegistry.getInstrumentation().runOnMainSync(block)

    private fun <T> onMain(block: () -> T): T {
        var out: T? = null
        onMainSync { out = block() }
        @Suppress("UNCHECKED_CAST")
        return out as T
    }

    private fun waitUntil(timeoutMs: Long, what: String, cond: () -> Boolean) {
        val deadline = System.currentTimeMillis() + timeoutMs
        while (System.currentTimeMillis() < deadline) {
            if (cond()) return
            Thread.sleep(100)
        }
        fail("Timed out (${timeoutMs}ms) waiting for: $what")
    }

    /**
     * Headless ExoPlayer bound to a detached SurfaceTexture so video actually
     * decodes + renders without any Activity/UI. All player access is
     * marshalled to the main looper.
     */
    private inner class PlayerSession(
        factory: DataSource.Factory,
        url: String,
        maxVideoBitrate: Int = Int.MAX_VALUE,
        playWhenReady: Boolean = true,
    ) {
        val errors = CopyOnWriteArrayList<PlaybackException>()

        @Volatile
        var firstFrameRendered = false
            private set

        lateinit var player: ExoPlayer
            private set

        private val texture = SurfaceTexture(0)
        private val surface = Surface(texture)

        init {
            onMainSync {
                val builder = ExoPlayer.Builder(context)
                    .setMediaSourceFactory(DefaultMediaSourceFactory(factory))
                if (maxVideoBitrate != Int.MAX_VALUE) {
                    val ts = DefaultTrackSelector(context)
                    ts.parameters = ts.buildUponParameters()
                        .setMaxVideoBitrate(maxVideoBitrate)
                        .build()
                    builder.setTrackSelector(ts)
                }
                player = builder.build()
                // Silence playback - these tests assert decode/playback liveness
                // and cache byte ranges, never audio. Mirrors the muted harnesses
                // on web (`video.muted`), iOS (`isMuted`), RN, Ionic and Flutter.
                player.volume = 0f
                player.addListener(object : Player.Listener {
                    override fun onPlayerError(error: PlaybackException) {
                        errors.add(error)
                    }

                    override fun onRenderedFirstFrame() {
                        firstFrameRendered = true
                    }
                })
                player.setVideoSurface(surface)
                player.setMediaItem(MediaItem.fromUri(url))
                player.playWhenReady = playWhenReady
                player.prepare()
            }
            sessions.add(this)
        }

        fun positionMs(): Long = onMain { player.currentPosition }
        fun pause() = onMainSync { player.pause() }
        fun play() = onMainSync { player.play() }
        fun seekTo(ms: Long) = onMainSync { player.seekTo(ms) }

        fun release() {
            onMainSync { player.release() }
            surface.release()
            texture.release()
            sessions.remove(this)
        }

        /** Liveness (§4 assertion 1): playhead past [targetMs], no error, frame decoded. */
        fun awaitPlayback(targetMs: Long, timeoutMs: Long = 45_000) {
            waitUntil(timeoutMs, "playback past ${targetMs}ms (pos=${positionMs()}, errors=$errors)") {
                if (errors.isNotEmpty()) {
                    fail("PlaybackException during playback: ${errors.first()}")
                }
                positionMs() >= targetMs
            }
            assertTrue("first video frame should have rendered", firstFrameRendered)
        }
    }

    /** Play [url] in FULL mode until every byte is cached, then tear down. */
    private fun fullyCache(url: String, totalBytes: Long) {
        val factory = cache.dataSourceFactory(
            downloadMode = VideoDownloadMode.FULL
        ) as MediaCacheDataSourceFactory
        val s = PlayerSession(factory, url)
        s.awaitPlayback(1_000)
        waitUntil(60_000, "FULL download complete (${cache.cachedBytes(url)}/$totalBytes)") {
            cache.isComplete(url, totalBytes)
        }
        s.release()
        factory.destroyBackgroundSession()
    }

    // ═══ Group V1 - progressive stream-while-cache ══════════════════════

    /** V1.1 - cold play, buffered ranges grow from zero, media requests hit origin. */
    @Test
    fun v1_1_coldPlayFaststartRangesGrowFromZero() {
        val url = media(FAST)
        val factory = cache.dataSourceFactory(downloadMode = VideoDownloadMode.PROGRESSIVE)

        val s = PlayerSession(factory, url)
        s.awaitPlayback(2_000)

        val ranges = cache.bufferedRanges(url)
        assertTrue("buffered ranges should be non-empty, got $ranges", ranges.isNotEmpty())
        assertEquals("first range should start at byte 0", 0L, ranges.first().fromBytes)
        assertTrue("cachedBytes should be > 0", cache.cachedBytes(url) > 0)
        assertTrue(
            "origin should have seen media requests",
            requestCount("/media/$FAST") > 0
        )
        s.release()
    }

    /** V1.2 - warm replay same key: zero media requests. */
    @Test
    fun v1_2_warmReplayZeroMediaRequests() {
        val url = media(FAST)
        fullyCache(url, bytesOf(FAST))

        httpPost("/_counts/reset")
        val factory = cache.dataSourceFactory(downloadMode = VideoDownloadMode.PROGRESSIVE)
        val s = PlayerSession(factory, url)
        s.awaitPlayback(2_000)
        s.release()

        assertEquals(
            "warm replay must not touch the origin",
            0, requestCount("/media/$FAST")
        )
    }

    /** V1.3 - warm replay with the network dead (server destroys media sockets). */
    @Test
    fun v1_3_offlineReplayAfterFullCache() {
        val url = media(FAST)
        fullyCache(url, bytesOf(FAST))

        httpPost("/_blackhole?on=1")
        try {
            val factory = cache.dataSourceFactory(downloadMode = VideoDownloadMode.PROGRESSIVE)
            val s = PlayerSession(factory, url)
            s.awaitPlayback(2_000)
            s.release()
        } finally {
            httpPost("/_blackhole?on=0")
        }
    }

    /** V1.4 - non-faststart MP4 (moov at EOF): plays, and the tail was range-fetched. */
    @Test
    fun v1_4_slowstartMoovLastFetchesTail() {
        val url = media(SLOW)
        val factory = cache.dataSourceFactory(downloadMode = VideoDownloadMode.PROGRESSIVE)

        val s = PlayerSession(factory, url)
        s.awaitPlayback(2_000)
        s.release()

        val starts = requestedFromBytes("/media/$SLOW")
        val tailThreshold = bytesOf(SLOW) / 2
        assertTrue(
            "moov-last playback should have issued a tail range request " +
                "(starts=$starts, threshold=$tailThreshold)",
            starts.any { it >= tailThreshold }
        )
    }

    /** V1.6 - WebM (VP9) passthrough decodes on ExoPlayer. */
    @Test
    fun v1_6_webmPlays() {
        val url = media(WEBM)
        val factory = cache.dataSourceFactory(downloadMode = VideoDownloadMode.PROGRESSIVE)

        val s = PlayerSession(factory, url)
        s.awaitPlayback(2_000)

        assertTrue(cache.cachedBytes(url) > 0)
        s.release()
    }

    /** V1.7 - mid-file cold seek: request pattern jumps, no linear walk to the seek point. */
    @Test
    fun v1_7_midFileColdSeekJumpsRanges() {
        // Throttle so the linear head download can't reach the seek point first -
        // unthrottled, the whole file lands in <1s on localhost and no jump is needed.
        val url = media(LONG, "?__throttle_kbps=3000")
        val factory = cache.dataSourceFactory(downloadMode = VideoDownloadMode.PROGRESSIVE)

        val s = PlayerSession(factory, url)
        s.awaitPlayback(500)

        val seekMs = durationOf(LONG) * 1000 * 7 / 10 // ~70%
        s.seekTo(seekMs)
        waitUntil(45_000, "playback past seek point (pos=${s.positionMs()})") {
            if (s.errors.isNotEmpty()) fail("PlaybackException after seek: ${s.errors.first()}")
            s.positionMs() >= seekMs + 1_000
        }
        s.release()

        val starts = requestedFromBytes("/media/$LONG")
        val jumpThreshold = bytesOf(LONG) / 2
        assertTrue(
            "cold seek should produce a ranged jump (starts=$starts)",
            starts.any { it >= jumpThreshold }
        )
        // Two buffered islands: head + seek target (moov probe may add a tail island).
        val ranges = cache.bufferedRanges(url)
        assertTrue("expected sparse buffered islands, got $ranges", ranges.size >= 2)
    }

    /** V1.8 - progressive mode: pausing the player pauses downloads; resume continues. */
    @Test
    fun v1_8_progressivePausesDownloadsWhenPlayerPaused() {
        // Throttle so the download outlives the assertions below.
        val url = media(LONG, "?__throttle_kbps=2000")
        val factory = cache.dataSourceFactory(
            downloadMode = VideoDownloadMode.PROGRESSIVE
        ) as MediaCacheDataSourceFactory

        val s = PlayerSession(factory, url)
        val controller = ProgressiveBufferController(
            player = s.player, factory = factory, cache = cache, cacheKey = url
        )
        onMainSync { controller.start() }

        try {
            s.awaitPlayback(1_500)
            s.pause()
            waitUntil(15_000, "buffer controller pauses downloads") { controller.isPaused }

            // Let any in-flight chunk settle, then verify the plateau.
            Thread.sleep(1_500)
            val plateauBytes = cache.cachedBytes(url)
            Thread.sleep(2_500)
            assertEquals(
                "cachedBytes must not grow while paused",
                plateauBytes, cache.cachedBytes(url)
            )
            assertTrue(
                "paused mid-stream: file must not be fully downloaded",
                plateauBytes < bytesOf(LONG)
            )

            s.play()
            waitUntil(20_000, "downloads resume after play (bytes=${cache.cachedBytes(url)})") {
                cache.cachedBytes(url) > plateauBytes
            }
        } finally {
            onMainSync { controller.stop() }
            s.release()
        }
    }

    /** V1.9 - FULL mode keeps downloading to EOF while playback is paused at ~1s. */
    @Test
    fun v1_9_fullModeDownloadsToEofWhilePaused() {
        val url = media(LONG)
        val factory = cache.dataSourceFactory(
            downloadMode = VideoDownloadMode.FULL
        ) as MediaCacheDataSourceFactory

        val s = PlayerSession(factory, url)
        s.awaitPlayback(1_000)
        s.pause()

        waitUntil(90_000, "FULL download to EOF while paused (${cache.cachedBytes(url)}/${bytesOf(LONG)})") {
            cache.isComplete(url, bytesOf(LONG))
        }
        s.release()
        factory.destroyBackgroundSession()
    }

    // ═══ Group V5 - prefetch & fetch-ahead ══════════════════════════════

    /** V5.1 - prefetchBytes: detached head warm of ~256 KB, then requests stop. */
    @Test
    fun v5_1_prefetchBytesDetachedHeadWarm() {
        val url = media(LONG)
        val head = 256L * 1024

        cache.prefetchStream(url, StreamingSessionOptions(prefetchBytes = head))

        waitUntil(30_000, "head warm reaches ${head}B (now ${cache.cachedBytes(url)}B)") {
            cache.cachedBytes(url) >= head
        }

        // Warm must stop at the head - not run away toward EOF.
        Thread.sleep(2_000)
        val cached = cache.cachedBytes(url)
        val slack = 2L * 1024 * 1024 // chunk-granularity slack
        assertTrue(
            "prefetch should stop near the head ($cached vs $head + slack)",
            cached < head + slack
        )
        assertTrue("must not have downloaded to EOF", cached < bytesOf(LONG))

        val ranges = cache.bufferedRanges(url)
        assertTrue("warm should start at byte 0, got $ranges", ranges.isNotEmpty() && ranges.first().fromBytes == 0L)
    }

    /** V5.2 - prefetchSeconds resolves via moov to a duration-proportional head. */
    @Test
    fun v5_2_prefetchSecondsResolvesProportionalHead() {
        val url = media(LONG)
        val seconds = 5L

        cache.prefetchStream(url, StreamingSessionOptions(prefetchSeconds = seconds))

        // ~5s of a 30s / 4.8MB file ≈ 800KB; accept a generous window that
        // still proves "proportional, not whole-file".
        val minExpected = bytesOf(LONG) * seconds / durationOf(LONG) / 4
        waitUntil(30_000, "seconds-based warm reaches ${minExpected}B (now ${cache.cachedBytes(url)}B)") {
            cache.cachedBytes(url) >= minExpected
        }
        Thread.sleep(2_000)
        val cached = cache.cachedBytes(url)
        assertTrue(
            "prefetchSeconds must not download the whole file ($cached / ${bytesOf(LONG)})",
            cached < bytesOf(LONG) * 3 / 4
        )
    }

    /** V5.6 - prefetch-then-play: playback never re-fetches the warmed head. */
    @Test
    fun v5_6_prefetchThenPlayNoHeadRefetch() {
        val url = media(LONG)
        val head = 512L * 1024

        cache.prefetchStream(url, StreamingSessionOptions(prefetchBytes = head))
        waitUntil(30_000, "head warm (${cache.cachedBytes(url)}B)") {
            cache.cachedBytes(url) >= head
        }
        Thread.sleep(1_000) // let the detached warm fully settle

        httpPost("/_ranges/reset")
        httpPost("/_counts/reset")

        val factory = cache.dataSourceFactory(downloadMode = VideoDownloadMode.PROGRESSIVE)
        val s = PlayerSession(factory, url)
        s.awaitPlayback(2_000)
        s.release()

        // Any network fetch during playback must start at/after the warmed
        // head (minus chunk-alignment slack) - the head itself is a pure hit.
        val starts = requestedFromBytes("/media/$LONG")
        val slack = 512L * 1024
        assertTrue(
            "no request may re-fetch the warmed head (starts=$starts)",
            starts.all { it >= head - slack }
        )
    }

    // ═══ Group V3 - HLS adaptive ════════════════════════════════════════

    /** Members of the composite entry anchored to [manifestUrl]. */
    private fun compositeMembers(manifestUrl: String): List<String> {
        // The parent entry's key may differ from the raw URL (cacheKey rules) -
        // find it via the index.
        val parentCacheKey = cache.listAll().firstOrNull { it.url == manifestUrl }?.cacheKey ?: manifestUrl
        return cache.composite(parentCacheKey).list().map { it.id }
    }

    /** V3.1 - cold HLS VOD play; composite members = playlists + segments. */
    @Test
    fun v3_1_hlsColdPlayCompositeMembers() {
        val master = media("hls/master.m3u8")
        val dsf = cache.videoMemberDataSourceFactory(VideoMemberStoreConfig(format = "hls"))

        try {
            val s = PlayerSession(dsf, master, maxVideoBitrate = 500_000)
            s.awaitPlayback(2_000)
            s.release()

            val members = compositeMembers(master)
            assertTrue(
                "expected a media playlist member, got $members",
                members.any { it.contains(".m3u8") || it == "manifest" }
            )
            assertTrue(
                "expected TS segment members, got $members",
                members.any { it.contains(".ts") }
            )
        } finally {
            dsf.close()
        }
    }

    /** V3.2 - warm HLS replay: zero segment fetches. */
    @Test
    fun v3_2_hlsWarmReplayZeroSegmentFetches() {
        val master = media("hls/master.m3u8")

        // Cold phase: buffer the whole (short) VOD so every v240 segment lands.
        val cold = cache.videoMemberDataSourceFactory(VideoMemberStoreConfig(format = "hls"))
        val s1 = PlayerSession(cold, master, maxVideoBitrate = 500_000)
        s1.awaitPlayback(2_000)
        waitUntil(45_000, "all v240 segments fetched") {
            (0..4).all { requestCount("v240_00$it.ts") >= 1 }
        }
        s1.release()
        cold.close()

        httpPost("/_counts/reset")

        // Warm phase: same constraint pins the player to v240 again.
        val warm = cache.videoMemberDataSourceFactory(VideoMemberStoreConfig(format = "hls"))
        val s2 = PlayerSession(warm, master, maxVideoBitrate = 500_000)
        s2.awaitPlayback(2_000)
        s2.release()
        warm.close()

        assertEquals(
            "warm replay must not re-fetch any TS segment",
            0, requestCount(".ts")
        )
    }

    /** V3.8 - warmVideoSection(0–4s) then play: warmed segments are not re-fetched. */
    @Test
    fun v3_8_warmSectionThenPlayZeroSegmentFetchesInSpan() {
        val master = media("hls/master.m3u8")

        val store = cache.createVideoMemberStore(VideoMemberStoreConfig(format = "hls"))
        val result = cache.warmVideoSection(
            store, master, fromSeconds = 0.0, toSeconds = 4.0, bitrate = "lowest"
        )
        store.close()
        assertTrue("warmVideoSection should warm members, got $result", result.membersWarmed > 0)

        httpPost("/_counts/reset")

        // Constrain to the lowest variant so playback uses the warmed v240 span.
        val dsf = cache.videoMemberDataSourceFactory(VideoMemberStoreConfig(format = "hls"))
        val s = PlayerSession(dsf, master, maxVideoBitrate = 500_000)
        s.awaitPlayback(3_000)
        s.release()
        dsf.close()

        // Segments covering [0, 4s) (2s each) must be served from cache. The
        // player may prebuffer beyond the span - that's expected and allowed.
        assertEquals("v240_000.ts must be a cache hit", 0, requestCount("v240_000.ts"))
        assertEquals("v240_001.ts must be a cache hit", 0, requestCount("v240_001.ts"))
    }

    // ═══ Group V4 - DASH adaptive ═══════════════════════════════════════

    /** V4.1 + V4.2 - cold DASH VOD play (members incl. init + m4s), then warm replay. */
    @Test
    fun v4_1_dashColdPlayMembersThenWarmReplay() {
        val mpd = media("dash/manifest.mpd")

        val cold = cache.videoMemberDataSourceFactory(VideoMemberStoreConfig(format = "dash"))
        val s1 = PlayerSession(cold, mpd, maxVideoBitrate = 500_000)
        s1.awaitPlayback(2_000)

        val members = compositeMembers(mpd)
        assertTrue(
            "expected DASH init/media segment members, got $members",
            members.any { it.contains(".m4s") }
        )

        // Let the player buffer the whole 10s VOD before the warm phase.
        waitUntil(45_000, "DASH prebuffer complete") {
            onMain { s1.player.bufferedPosition } >= 9_000 || onMain { s1.player.playbackState } == Player.STATE_ENDED
        }
        s1.release()
        cold.close()

        httpPost("/_counts/reset")

        val warm = cache.videoMemberDataSourceFactory(VideoMemberStoreConfig(format = "dash"))
        val s2 = PlayerSession(warm, mpd, maxVideoBitrate = 500_000)
        s2.awaitPlayback(2_000)
        s2.release()
        warm.close()

        assertEquals(
            "warm DASH replay must not re-fetch media segments",
            0, requestCount(".m4s")
        )
    }
}
