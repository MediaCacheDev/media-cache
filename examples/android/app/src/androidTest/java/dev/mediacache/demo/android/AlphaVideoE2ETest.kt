package dev.mediacache.demo.android

import android.view.View
import android.view.ViewGroup
import android.widget.FrameLayout
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import dev.mediacache.CacheConfig
import dev.mediacache.MediaCache
import dev.mediacache.alphavideo.AlphaVideoView
import dev.mediacache.alphavideo.gpu.AlphaVideoGpuView
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLEncoder
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/**
 * alpha-video and alpha-video-gpu playing through MediaCache's range data source, on a
 * screen, against the test server's clips (`make fixtures start-test-server`).
 *
 * The remount tests are the case a React key change or "clear and reload" produces: the
 * new player opens its reader while the old one is still downloading the same file, and
 * then the old one is released. Releasing it used to cancel every download of the file,
 * the new player's too, which then waited for bytes that never came.
 *
 * Run: make e2e-android-alpha
 */
@RunWith(AndroidJUnit4::class)
class AlphaVideoE2ETest {

    companion object {
        private const val BASE = "http://10.0.2.2:4567"
        private const val WEBM = "alpha/manta_1080p_yuva.webm"
        private const val KTX2 = "alpha/test_stream.ktx2"
        private const val SOURCE = "e2e-alpha"
        /** About 1 MB/s: both clips are around 5 MB, so a download is still running seconds in. */
        private const val SLOW = "?__throttle_kbps=8000"
    }

    private lateinit var cache: MediaCache
    private lateinit var basePath: String
    private lateinit var scenario: ActivityScenario<MainActivity>
    private lateinit var host: FrameLayout
    private val players = CopyOnWriteArrayList<Player>()

    @Before
    fun setUp() {
        val health = runCatching { httpGet("/health") }.getOrNull()
        if (health != "ok") fail("test-server not reachable at $BASE - run `make start-test-server`")
        if (runCatching { httpGet("/media/$KTX2", head = true) }.isFailure) {
            fail("the alpha clips are missing from test-server/media - run `make fixtures`")
        }
        httpPost("/_counts/reset")

        val context = InstrumentationRegistry.getInstrumentation().targetContext
        basePath = File(context.cacheDir, "test_alpha_${System.nanoTime()}").absolutePath
        cache = MediaCache(CacheConfig(basePath = basePath, maxSizeBytes = 100L * 1024 * 1024))
        assertTrue(cache.registerRangeDataSource(SOURCE))

        scenario = ActivityScenario.launch(MainActivity::class.java)
        scenario.onActivity { activity ->
            host = FrameLayout(activity)
            activity.addContentView(
                host,
                ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT),
            )
        }
    }

    @After
    fun tearDown() {
        players.forEach { player -> runCatching { release(player) } }
        players.clear()
        runCatching { scenario.close() }
        runCatching { cache.destroy() }
        File(basePath).deleteRecursively()
    }

    @Test
    fun aRemountedWebmPlayerFinishesAfterTheOldOneIsReleased() = remountWhileDownloading(::webm, WEBM)

    @Test
    fun aRemountedKtx2PlayerFinishesAfterTheOldOneIsReleased() = remountWhileDownloading(::ktx2, KTX2)

    @Test
    fun aFinishedClipReplaysFromTheCache() {
        val url = media(KTX2)
        awaitEnd(ktx2(url))
        httpPost("/_counts/reset")

        awaitEnd(ktx2(url))
        assertEquals("requests for the replay", 0, requestsFor("/media/$KTX2"))
    }

    private fun remountWhileDownloading(mount: (String) -> Player, clip: String) {
        val url = media(clip, SLOW)
        val old = mount(url)
        assertTrue("the first player didn't load: ${old.error}", old.loaded.await(30, TimeUnit.SECONDS))

        val new = mount(url)
        Thread.sleep(300)
        release(old)

        awaitEnd(new)
    }

    private fun awaitEnd(player: Player) {
        val ended = player.ended.await(90, TimeUnit.SECONDS)
        assertNull(player.error)
        assertTrue("the player stopped before the end of the clip", ended)
    }

    // ── Players ─────────────────────────────────────────────────────────

    private class Player(val view: View) {
        val loaded = CountDownLatch(1)
        val ended = CountDownLatch(1)
        @Volatile var error: String? = null

        fun fail(message: String) {
            error = message
            loaded.countDown()
            ended.countDown()
        }
    }

    private fun webm(url: String): Player = mount { activity ->
        val view = AlphaVideoView(activity)
        val player = Player(view)
        view.setCallback(object : AlphaVideoView.PlayerCallback {
            override fun onLoad(totalFrames: Int, width: Int, height: Int, decoder: String) = player.loaded.countDown()
            override fun onError(error: String, code: String?) = player.fail(error)
            override fun onEnd() = player.ended.countDown()
            override fun onPreloadComplete(frames: Int, timeMs: Double) {}
        })
        view.setLoop(false)
        view.setDataSource(SOURCE)
        view.setSource(url)
        player
    }

    private fun ktx2(url: String): Player = mount { activity ->
        val view = AlphaVideoGpuView(activity)
        val player = Player(view)
        view.setPlayerCallback(object : AlphaVideoGpuView.PlayerCallback {
            override fun onLoad(width: Int, height: Int, frameCount: Int, frameRate: Double) = player.loaded.countDown()
            override fun onFinished() = player.ended.countDown()
            override fun onError(error: String, code: String?) = player.fail(error)
        })
        view.setLoop(false)
        view.setDataSource(SOURCE)
        view.setSource(url)
        player
    }

    private fun mount(create: (MainActivity) -> Player): Player {
        lateinit var player: Player
        scenario.onActivity { activity ->
            player = create(activity)
            host.addView(player.view, FrameLayout.LayoutParams(480, 270))
        }
        players += player
        return player
    }

    private fun release(player: Player) {
        players -= player
        scenario.onActivity {
            // Off the screen first: alpha-video 1.0.0 crashes when its surface goes after release().
            host.removeView(player.view)
            when (val view = player.view) {
                is AlphaVideoView -> view.release()
                is AlphaVideoGpuView -> view.destroy()
            }
        }
    }

    // ── Test server ─────────────────────────────────────────────────────

    private fun media(clip: String, query: String = "") = "$BASE/media/$clip$query"

    private fun requestsFor(pathAndQuery: String): Int =
        JSONObject(httpGet("/_counts?url=" + URLEncoder.encode(pathAndQuery, "UTF-8"))).getInt("count")

    private fun httpGet(pathAndQuery: String, head: Boolean = false): String {
        val conn = URL("$BASE$pathAndQuery").openConnection() as HttpURLConnection
        conn.connectTimeout = 3000
        conn.readTimeout = 10000
        if (head) conn.requestMethod = "HEAD"
        try {
            if (conn.responseCode !in 200..299) throw IllegalStateException("HTTP ${conn.responseCode}")
            return if (head) "" else conn.inputStream.readBytes().decodeToString()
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
            conn.responseCode
        } finally {
            conn.disconnect()
        }
    }
}
