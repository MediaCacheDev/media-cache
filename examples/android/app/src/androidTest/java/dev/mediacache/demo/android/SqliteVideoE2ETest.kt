package dev.mediacache.demo.android

import android.content.Context
import android.database.sqlite.SQLiteDatabase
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
import dev.mediacache.ProactiveSweepConfig
import dev.mediacache.StreamingSessionOptions
import dev.mediacache.VideoDownloadMode
import dev.mediacache.VideoMemberStoreConfig
import dev.mediacache.VideoShape
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.util.UUID
import java.util.concurrent.CopyOnWriteArrayList

/**
 * V8.8–V8.13 - the native SQLite storage/index adapter matrix from
 * video-e2e-test-plan.md, run with the REAL video workload (ExoPlayer decode
 * against the Node test-server fixtures at 10.0.2.2:4567).
 *
 * Sibling of [SqliteAdapterE2ETest] (which proves the example adapters route
 * basic put/get) and [VideoPlaybackE2ETest] (which proves playback on the
 * default filesystem adapters). Here the CORE video subset - cold play, warm
 * replay with zero requests, offline replay - runs once per adapter config
 * {sqlite-index, sqlite-storage, sqlite-both}, plus the SQLite-specific
 * cases: byte-exact reads out of the blob store, chunk eviction shrinking
 * the DB, restart persistence, and HLS composite members living in DB rows.
 *
 * The `"sqlite"` backend is `tester-plugins/sqlite_adapters_example.cpp`
 * compiled into libtester_plugins.so (run `scripts/fetch_sqlite.sh` first).
 * Schema (asserted directly with android.database.sqlite):
 *   index.sqlite - entries(key,record), chunks(parent,id,record), meta(k,v)
 *   data.sqlite  - blobs(key,data)
 *
 * Run: make e2e-android-playback (same target as VideoPlaybackE2ETest)
 */
@UnstableApi
@RunWith(AndroidJUnit4::class)
class SqliteVideoE2ETest {

    // ── Adapter configs under test ──────────────────────────────────────

    private data class AdapterConfig(val name: String, val storage: String?, val index: String?)

    private val configs = listOf(
        AdapterConfig("sqlite-index", storage = null, index = "sqlite"),
        AdapterConfig("sqlite-storage", storage = "sqlite", index = null),
        AdapterConfig("sqlite-both", storage = "sqlite", index = "sqlite"),
    )

    // ── Test-server plumbing (self-contained, mirrors VideoPlaybackE2ETest) ──

    private companion object {
        const val BASE = "http://10.0.2.2:4567"
        const val FAST = "testvideo-faststart.mp4"
        const val LONG = "testvideo-long.mp4"

        var fixtureMeta: Map<String, Long>? = null // name → bytes
    }

    private lateinit var context: Context
    private val caches = CopyOnWriteArrayList<MediaCache>()
    private val dirs = CopyOnWriteArrayList<File>()
    private val sessions = CopyOnWriteArrayList<PlayerSession>()

    private fun media(name: String, query: String = "") = "$BASE/media/$name$query"
    private fun bytesOf(name: String) = fixtureMeta!!.getValue(name)

    @Before
    fun setUp() {
        context = InstrumentationRegistry.getInstrumentation().targetContext
        assertTrue(
            "libtester_plugins.so missing or sqlite amalgamation not fetched",
            DemoSqliteAdapterCounters.loaded()
        )
        ensureServerAndMeta()
        httpPost("/_counts/reset")
        httpPost("/_blackhole?on=0")
    }

    @After
    fun tearDown() {
        sessions.forEach { runCatching { it.release() } }
        sessions.clear()
        runCatching { httpPost("/_blackhole?on=0") }
        caches.forEach { runCatching { it.destroy() } }
        caches.clear()
        dirs.forEach { it.deleteRecursively() }
        dirs.clear()
    }

    private fun makeCache(
        cfg: AdapterConfig,
        dir: File = newDir(),
        maxSizeBytes: Long = 200L * 1024 * 1024,
        videoEvictionMode: VideoShape? = null,
        chunkSizeBytes: Long = 4L * 1024 * 1024,
        sweep: ProactiveSweepConfig = ProactiveSweepConfig(),
    ): Pair<MediaCache, File> {
        val cache = MediaCache(
            CacheConfig(
                basePath = dir.absolutePath,
                maxSizeBytes = maxSizeBytes,
                storageAdapterType = cfg.storage,
                indexAdapterType = cfg.index,
                videoEvictionMode = videoEvictionMode,
                chunkSizeBytes = chunkSizeBytes,
                proactiveSweep = sweep,
            )
        )
        caches += cache
        return cache to dir
    }

    private fun newDir(): File = File(
        context.cacheDir, "sqlite-video-e2e-${UUID.randomUUID()}"
    ).apply { mkdirs(); dirs += this }

    private fun ensureServerAndMeta() {
        if (fixtureMeta != null) return
        val health = runCatching { httpGet("/health") }
        if (health.getOrNull() != "ok") {
            fail("test-server not reachable at $BASE - run `make start-test-server`")
        }
        val json = JSONObject(httpGet("/media/manifest.json"))
        val meta = mutableMapOf<String, Long>()
        for (k in json.keys()) meta[k] = json.getJSONObject(k).getLong("bytes")
        fixtureMeta = meta
    }

    private fun httpGet(pathAndQuery: String, rangeHeader: String? = null): String {
        val conn = URL("$BASE$pathAndQuery").openConnection() as HttpURLConnection
        conn.connectTimeout = 3000
        conn.readTimeout = 10000
        if (rangeHeader != null) conn.setRequestProperty("Range", rangeHeader)
        try {
            return conn.inputStream.readBytes().decodeToString()
        } finally {
            conn.disconnect()
        }
    }

    private fun httpGetBytes(pathAndQuery: String, rangeHeader: String): ByteArray {
        val conn = URL("$BASE$pathAndQuery").openConnection() as HttpURLConnection
        conn.connectTimeout = 3000
        conn.readTimeout = 10000
        conn.setRequestProperty("Range", rangeHeader)
        try {
            return conn.inputStream.readBytes()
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

    private fun requestCount(substr: String): Int {
        val byUrl = JSONObject(httpGet("/_counts")).getJSONObject("byUrl")
        var total = 0
        for (k in byUrl.keys()) if (k.contains(substr)) total += byUrl.getInt(k)
        return total
    }

    // ── SQLite direct assertions ────────────────────────────────────────

    private fun <T> withDb(file: File, block: (SQLiteDatabase) -> T): T {
        val db = SQLiteDatabase.openDatabase(file.absolutePath, null, SQLiteDatabase.OPEN_READONLY)
        try {
            return block(db)
        } finally {
            db.close()
        }
    }

    private fun countRows(db: SQLiteDatabase, table: String, where: String? = null): Long =
        db.compileStatement(
            "SELECT COUNT(*) FROM $table" + (where?.let { " WHERE $it" } ?: "")
        ).simpleQueryForLong()

    // ── Player harness (headless SurfaceTexture ExoPlayer) ──────────────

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

    private inner class PlayerSession(
        factory: DataSource.Factory,
        url: String,
        maxVideoBitrate: Int = Int.MAX_VALUE,
    ) {
        val errors = CopyOnWriteArrayList<PlaybackException>()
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
                // Silence playback - asserts decode liveness + cache ranges, not
                // audio. Mirrors the muted harnesses on the other frameworks.
                player.volume = 0f
                player.addListener(object : Player.Listener {
                    override fun onPlayerError(error: PlaybackException) {
                        errors.add(error)
                    }
                })
                player.setVideoSurface(surface)
                player.setMediaItem(MediaItem.fromUri(url))
                player.playWhenReady = true
                player.prepare()
            }
            sessions.add(this)
        }

        fun positionMs(): Long = onMain { player.currentPosition }

        fun release() {
            onMainSync { player.release() }
            surface.release()
            texture.release()
            sessions.remove(this)
        }

        fun awaitPlayback(targetMs: Long, timeoutMs: Long = 45_000) {
            waitUntil(timeoutMs, "playback past ${targetMs}ms (pos=${positionMs()}, errors=$errors)") {
                if (errors.isNotEmpty()) {
                    fail("PlaybackException during playback: ${errors.first()}")
                }
                positionMs() >= targetMs
            }
        }
    }

    private fun fullyCache(cache: MediaCache, url: String, totalBytes: Long) {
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

    // ═══ V8.8 / V8.9 / V8.10 - CORE {cold, warm-0-requests, offline} × config ═══

    @Test
    fun v8_8to10_coreColdWarmOfflinePerConfig() {
        for (cfg in configs) {
            httpPost("/_counts/reset")
            val (cache, dir) = makeCache(cfg)
            val url = media(FAST)

            // Cold play: liveness + ranges grow from 0 + origin hit.
            val cold = PlayerSession(cache.dataSourceFactory(VideoDownloadMode.PROGRESSIVE), url)
            cold.awaitPlayback(2_000)
            val ranges = cache.bufferedRanges(url)
            assertTrue("[${cfg.name}] ranges should be non-empty", ranges.isNotEmpty())
            assertEquals("[${cfg.name}] first range starts at 0", 0L, ranges.first().fromBytes)
            assertTrue("[${cfg.name}] origin must be hit", requestCount("/media/$FAST") > 0)
            cold.release()

            // Adapter routing proof: the backing DB files exist.
            if (cfg.index == "sqlite") {
                assertTrue("[${cfg.name}] index.sqlite missing", File(dir, "index.sqlite").exists())
            }
            if (cfg.storage == "sqlite") {
                assertTrue("[${cfg.name}] data.sqlite missing", File(dir, "data.sqlite").exists())
            }

            // Complete the file, then: warm replay with ZERO requests.
            fullyCache(cache, url, bytesOf(FAST))
            httpPost("/_counts/reset")
            val warm = PlayerSession(cache.dataSourceFactory(VideoDownloadMode.PROGRESSIVE), url)
            warm.awaitPlayback(2_000)
            warm.release()
            assertEquals(
                "[${cfg.name}] warm replay must not touch the origin",
                0, requestCount("/media/$FAST")
            )

            // Offline replay (server destroys media sockets).
            httpPost("/_blackhole?on=1")
            try {
                val offline = PlayerSession(cache.dataSourceFactory(VideoDownloadMode.PROGRESSIVE), url)
                offline.awaitPlayback(2_000)
                offline.release()
            } finally {
                httpPost("/_blackhole?on=0")
            }

            cache.destroy()
            caches.remove(cache)
        }
    }

    // ═══ V8.8 - index entry lands in SQLite rows ════════════════════════

    @Test
    fun v8_8_indexEntryRowMatchesBufferedRanges() {
        val cfg = configs.first { it.name == "sqlite-index" }
        val (cache, dir) = makeCache(cfg)
        val url = media(FAST)

        fullyCache(cache, url, bytesOf(FAST))
        val cachedBytes = cache.cachedBytes(url)
        assertEquals(bytesOf(FAST), cachedBytes)

        // Flush + close so the DB can be read consistently.
        cache.destroy()
        caches.remove(cache)

        withDb(File(dir, "index.sqlite")) { db ->
            val entryRows = countRows(db, "entries")
            assertTrue("expected at least one entries row, got $entryRows", entryRows >= 1)
            // The streamed entry's record must reference our key.
            val cursor = db.rawQuery("SELECT key, record FROM entries", null)
            var found = false
            cursor.use {
                while (it.moveToNext()) {
                    if (it.getString(0).contains(FAST)) {
                        found = true
                        val record = it.getString(1)
                        assertTrue(
                            "entry record should carry the resolved size",
                            record.contains(bytesOf(FAST).toString())
                        )
                    }
                }
            }
            assertTrue("streamed key must exist in the entries table", found)
        }
    }

    // ═══ V8.9 - SQLite blob storage serves byte-exact reads ═════════════

    @Test
    fun v8_9_sqliteStorageByteExactReads() {
        val cfg = configs.first { it.name == "sqlite-storage" }
        val (cache, _) = makeCache(cfg)
        val url = media(LONG)
        val head = 512L * 1024

        cache.prefetchStream(url, StreamingSessionOptions(prefetchBytes = head))
        waitUntil(30_000, "head warm (${cache.cachedBytes(url)}B)") {
            cache.cachedBytes(url) >= head
        }

        val window = 64 * 1024
        val got = cache.readRange(url, 0, window.toLong())
        assertNotNull("readRange must serve out of the SQLite blob store", got)
        val expected = httpGetBytes("/media/$LONG", "bytes=0-${window - 1}")
        assertArrayEquals("bytes out of SQLite must equal origin bytes", expected, got)
    }

    // ═══ V8.11 - chunk eviction shrinks the budget on sqlite-both ═══════

    @Test
    fun v8_11_chunkEvictionEnforcesBudgetOnSqlite() {
        val cfg = configs.first { it.name == "sqlite-both" }
        // Budget far below the 4.8MB fixture forces chunk-granular reclaim.
        // Chunk eviction is what makes individual chunks reclaimable at all, so
        // it has to be on for the sweep to have candidates finer than the whole
        // video. ProactiveSweep is likewise off by default, making
        // runProactiveSweep() a no-op; enable it with targetPercent=100 so the
        // sweep enforces exactly maxSizeBytes.
        val budget = 2L * 1024 * 1024
        val (cache, _) = makeCache(
            cfg,
            maxSizeBytes = budget,
            videoEvictionMode = VideoShape.CHUNK,
            chunkSizeBytes = 512L * 1024,
            sweep = ProactiveSweepConfig(enabled = true, targetPercent = 100.0),
        )
        val url = media(LONG)

        val factory = cache.dataSourceFactory(
            downloadMode = VideoDownloadMode.FULL,
            options = StreamingSessionOptions(videoEvictionMode = VideoShape.CHUNK),
        ) as MediaCacheDataSourceFactory
        val s = PlayerSession(factory, url)
        s.awaitPlayback(2_000)

        // Let the download run past the budget, then demand enforcement.
        waitUntil(60_000, "download exceeds budget (${cache.cachedBytes(url)})") {
            cache.cachedBytes(url) >= budget
        }
        s.release()
        factory.destroyBackgroundSession()

        cache.runProactiveSweep()
        waitUntil(30_000, "budget enforcement (total=${cache.stats().totalSizeBytes})") {
            cache.runProactiveSweep()
            cache.stats().totalSizeBytes <= budget
        }
        val ranges = cache.bufferedRanges(url)
        assertTrue(
            "chunk eviction should leave partial ranges, not wipe the entry: $ranges",
            cache.stats().totalSizeBytes > 0 || ranges.isNotEmpty()
        )
    }

    // ═══ V8.12 - restart persistence on sqlite-both ═════════════════════

    @Test
    fun v8_12_restartPersistenceOfflineReplay() {
        val cfg = configs.first { it.name == "sqlite-both" }
        val dir = newDir()
        val url = media(LONG)
        val head = 1024L * 1024

        // Instance 1: warm the head, snapshot, destroy (≈ process kill).
        val (first, _) = makeCache(cfg, dir)
        first.prefetchStream(url, StreamingSessionOptions(prefetchBytes = head))
        waitUntil(30_000, "head warm (${first.cachedBytes(url)}B)") {
            first.cachedBytes(url) >= head
        }
        Thread.sleep(500) // let the tail of the warm settle before snapshotting
        val expected = httpGetBytes("/media/$LONG", "bytes=0-${256 * 1024 - 1}")
        val rangesBefore = first.bufferedRanges(url)
        first.destroy()
        caches.remove(first)

        // Instance 2: cold reopen on the same dir + adapters, network dead.
        val (reopened, _) = makeCache(cfg, dir)
        httpPost("/_blackhole?on=1")
        try {
            val rangesAfter = reopened.bufferedRanges(url)
            assertEquals(
                "buffered ranges must survive the restart",
                rangesBefore.map { it.fromBytes to it.toBytes },
                rangesAfter.map { it.fromBytes to it.toBytes },
            )
            val got = reopened.readRange(url, 0, 256L * 1024)
            assertNotNull("cached span must be readable offline after restart", got)
            assertArrayEquals("restart must not corrupt cached bytes", expected, got)
        } finally {
            httpPost("/_blackhole?on=0")
        }
    }

    // ═══ V8.13 - HLS composite members live in SQLite chunk rows ════════

    @Test
    fun v8_13_hlsMembersInDbAndWarmReplay() {
        val cfg = configs.first { it.name == "sqlite-both" }
        val (cache, dir) = makeCache(cfg)
        val master = media("hls/master.m3u8")

        // Cold phase: buffer the whole short VOD on the pinned v240 variant.
        val cold = cache.videoMemberDataSourceFactory(VideoMemberStoreConfig(format = "hls"))
        val s1 = PlayerSession(cold, master, maxVideoBitrate = 500_000)
        s1.awaitPlayback(2_000)
        waitUntil(45_000, "all v240 segments fetched") {
            (0..4).all { requestCount("v240_00$it.ts") >= 1 }
        }
        s1.release()
        cold.close()

        // Composite members visible through the API…
        val parentCacheKey = cache.listAll().firstOrNull { it.url == master }?.cacheKey ?: master
        val members = cache.composite(parentCacheKey).list().map { it.id }
        assertTrue("expected TS members, got $members", members.any { it.contains(".ts") })

        httpPost("/_counts/reset")

        // Warm replay: zero segment fetches out of the SQLite-backed store.
        val warm = cache.videoMemberDataSourceFactory(VideoMemberStoreConfig(format = "hls"))
        val s2 = PlayerSession(warm, master, maxVideoBitrate = 500_000)
        s2.awaitPlayback(2_000)
        s2.release()
        warm.close()
        assertEquals("warm replay must not re-fetch segments", 0, requestCount(".ts"))

        // …and as tier-2 granular chunk rows in the index DB.
        cache.destroy()
        caches.remove(cache)
        withDb(File(dir, "index.sqlite")) { db ->
            val chunkRows = countRows(db, "chunks")
            assertTrue(
                "HLS members should be persisted as chunks(parent,id,record) rows, got $chunkRows",
                chunkRows >= 3
            )
        }
    }
}
