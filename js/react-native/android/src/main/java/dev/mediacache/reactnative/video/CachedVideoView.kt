package dev.mediacache.reactnative.video

import android.content.Context
import android.view.MotionEvent
import android.view.View
import android.widget.FrameLayout
import androidx.media3.common.MediaItem
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory
import androidx.media3.ui.PlayerView
import dev.mediacache.applyBitrate
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.ReactContext
import com.facebook.react.uimanager.events.RCTEventEmitter
import dev.mediacache.CacheConfig
import dev.mediacache.MediaCacheDataSourceFactory
import dev.mediacache.MediaCache
import dev.mediacache.CacheStrategy
import dev.mediacache.VideoDownloadMode
import dev.mediacache.VideoMemberDataSourceFactory
import dev.mediacache.VideoMemberStoreConfig
import dev.mediacache.VideoShape
import dev.mediacache.reactnative.MediaCacheModule

@UnstableApi
class CachedVideoView(context: Context) : FrameLayout(context) {

    private var playerView: PlayerView = PlayerView(context)
    private var player: ExoPlayer? = null
    private var ownedCache: MediaCache? = null
    private var currentKey: String? = null
    private var currentUrl: String? = null
    private var downloadMode = VideoDownloadMode.PROGRESSIVE
    private var cacheStrategy = CacheStrategy.CACHE_FIRST
    // Full per-request option bundle for the streamed entry (null = narrow path);
    // carries the per-call video shape, including the standalone
    // `source.videoEvictionMode` prop folded in by setSource.
    private var streamOptions: dev.mediacache.StreamingSessionOptions? = null
    // Explicit adaptive format ("hls" | "dash") from JS; overrides URL-extension
    // sniffing so signed / extensionless manifests still route through VideoMemberStore.
    private var explicitFormat: String? = null
    // "stream" = cache-backed progressive streaming (MediaCacheDataSource).
    // "file"   = plain playback of an already-downloaded local file (no cache
    //            data source in the playback path — used by download-then-play).
    private var playbackMode = "stream"
    // The cache backing the active stream session (null in "file" mode). Used to
    // poll buffered byte ranges for the cache-progress push event.
    private var streamCache: MediaCache? = null
    // For HLS/DASH streams: the per-video member-store data source factory backing
    // ExoPlayer. Owns a VideoMemberStore (one cache entry per video) that MUST be
    // closed on teardown before the owning cache.
    private var videoMemberDsFactory: VideoMemberDataSourceFactory? = null
    // Only subscribe/emit cache progress when JS has an onCacheProgress listener
    // (mirrors the web cacheProgress subscriber-gating). Avoids idle native work.
    private var reportCacheProgress = false
    // Unsubscribe handle for the push-based core CACHE_PROGRESS subscription
    // (no polling — the core pushes coalesced progress as bytes land).
    private var cacheProgressUnsub: (() -> Unit)? = null
    private var isPaused = false
    private var showControls = true
    private var isMuted = false
    private var isLooping = false
    private var videoVolume = 1.0f
    private var playbackRate = 1.0f
    private var cacheInstanceId: Int = 0
    private var pendingSetup: Runnable? = null
    private var activeUrl: String? = null
    private var activeInstanceId: Int = -1

    /**
     * Fabric's layout system doesn't propagate requestLayout() to children of
     * custom native views, so PlayerView's controller overlay ends up with zero
     * dimensions. Force a measure/layout pass whenever React asks for one.
     */
    private val measureAndLayout = Runnable {
        measure(
            MeasureSpec.makeMeasureSpec(width, MeasureSpec.EXACTLY),
            MeasureSpec.makeMeasureSpec(height, MeasureSpec.EXACTLY)
        )
        layout(left, top, right, bottom)
    }

    init {
        playerView.layoutParams = LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT)
        playerView.useController = true
        playerView.controllerAutoShow = true
        playerView.controllerShowTimeoutMs = 4000
        addView(playerView)
    }

    override fun requestLayout() {
        super.requestLayout()
        post(measureAndLayout)
    }

    override fun dispatchTouchEvent(ev: MotionEvent?): Boolean {
        playerView.dispatchTouchEvent(ev!!)
        return true
    }

    fun setCacheInstanceId(id: Int) {
        if (cacheInstanceId == id) return
        cacheInstanceId = id
        scheduleSetupIfReady()
    }

    fun setPlaybackMode(mode: String) {
        if (playbackMode == mode) return
        playbackMode = mode
        // Force a rebuild on the next frame so a mode switch re-wires the player.
        activeUrl = null
        scheduleSetupIfReady()
    }

    fun setSource(
        key: String, url: String, strategy: String, cacheSt: String,
        streamOptionsJson: String? = null, videoEvictionMode: String? = null,
        format: String? = null
    ) {
        val newPrefetch = when (strategy) {
            "full" -> VideoDownloadMode.FULL
            else -> VideoDownloadMode.PROGRESSIVE
        }
        val newCacheSt = CacheStrategy.entries.getOrElse(
            CACHE_STRATEGY_MAP[cacheSt] ?: 0
        ) { CacheStrategy.CACHE_FIRST }
        // Full per-request option bundle (ttl/tags/headers/priority/retry/…) makes
        // the streamed video a first-class cache entry; parsed from the JSON the
        // JS view serialized. Signed-URL resolution runs in JS (resolved url
        // passed as `url`), matching the imperative createStreamingSession path.
        val parsed = dev.mediacache.StreamingSessionOptions.fromJsonString(streamOptionsJson)
        // `source.videoEvictionMode` sits beside `source.options`, so it arrives
        // as its own prop and has to be folded in; unset stays unset, which is
        // what lets chunk eviction promote the storage shape.
        val explicitMode = VideoShape.fromWire(videoEvictionMode)
        val newStreamOptions = when {
            explicitMode == null -> parsed
            parsed != null -> parsed.copy(videoEvictionMode = explicitMode)
            else -> dev.mediacache.StreamingSessionOptions(videoEvictionMode = explicitMode)
        }
        if (currentKey == key && currentUrl == url && downloadMode == newPrefetch &&
            cacheStrategy == newCacheSt &&
            streamOptions == newStreamOptions && explicitFormat == format
        ) return
        currentKey = key
        currentUrl = url
        downloadMode = newPrefetch
        cacheStrategy = newCacheSt
        streamOptions = newStreamOptions
        explicitFormat = format
        scheduleSetupIfReady()
    }

    /**
     * Defer setupPlayer to the next frame so all props from a single React
     * update (source, cacheInstanceId, paused …) are applied before we build
     * the ExoPlayer. On Fabric the prop-set order is non-deterministic.
     */
    private fun scheduleSetupIfReady() {
        if (currentUrl == null) return
        pendingSetup?.let { removeCallbacks(it) }
        pendingSetup = Runnable {
            pendingSetup = null
            if (currentUrl != activeUrl || cacheInstanceId != activeInstanceId) {
                setupPlayer()
            }
        }
        post(pendingSetup!!)
    }

    /**
     * Detect an adaptive-streaming format from the URL extension (query/fragment
     * stripped): `.m3u8`/`.m3u` → "hls", `.mpd` → "dash", else `null`
     * (progressive). Drives whether the stream path uses the per-video
     * VideoMemberStore instead of the progressive MediaCacheDataSource.
     */
    private fun detectAdaptiveFormat(url: String): String? {
        val path = url.substringBefore('?').substringBefore('#').lowercase()
        return when {
            path.endsWith(".m3u8") || path.endsWith(".m3u") -> "hls"
            path.endsWith(".mpd") -> "dash"
            else -> null
        }
    }

    companion object {
        private val CACHE_STRATEGY_MAP = mapOf(
            "cache-first" to 0,
            "network-first" to 1,
            "stale-while-revalidate" to 2,
            "cache-only" to 3,
            "network-only" to 4,
        )
    }

    fun setPaused(paused: Boolean) {
        isPaused = paused
        player?.playWhenReady = !paused
    }

    fun setControls(show: Boolean) {
        showControls = show
        playerView.useController = show
        if (show && player != null) playerView.showController()
    }

    fun setMuted(muted: Boolean) {
        isMuted = muted
        player?.volume = if (muted) 0f else videoVolume
    }

    fun setLoopMode(loop: Boolean) {
        isLooping = loop
        player?.repeatMode = if (loop) Player.REPEAT_MODE_ONE else Player.REPEAT_MODE_OFF
    }

    fun setVideoVolume(volume: Float) {
        videoVolume = volume
        if (!isMuted) player?.volume = volume
    }

    fun setPlaybackRate(rate: Float) {
        playbackRate = if (rate > 0f) rate else 1.0f
        player?.setPlaybackSpeed(playbackRate)
    }

    fun seekTo(positionMs: Long) {
        player?.seekTo(positionMs)
    }

    fun setReportCacheProgress(report: Boolean) {
        if (reportCacheProgress == report) return
        reportCacheProgress = report
        // Toggle the live subscription so a listener attached/detached after the
        // player was built takes effect immediately.
        updateCacheProgressSubscription()
    }

    fun setResizeMode(mode: String) {
        playerView.resizeMode = when (mode) {
            "cover" -> androidx.media3.ui.AspectRatioFrameLayout.RESIZE_MODE_ZOOM
            "stretch" -> androidx.media3.ui.AspectRatioFrameLayout.RESIZE_MODE_FILL
            else -> androidx.media3.ui.AspectRatioFrameLayout.RESIZE_MODE_FIT
        }
    }

    private fun setupPlayer() {
        tearDown()

        val url = currentUrl ?: return

        activeUrl = url
        activeInstanceId = cacheInstanceId

        val exo: ExoPlayer
        if (playbackMode == "file") {
            // Download-then-play: `url` is an already-cached local file. Play it
            // with the default data source — no MediaCacheDataSource in the path.
            exo = ExoPlayer.Builder(context).build()
            streamCache = null
        } else {
            val mc: MediaCache
            val sharedCache = MediaCacheModule.getCacheInstance(cacheInstanceId)
            if (sharedCache != null) {
                mc = sharedCache
            } else {
                val cacheDir = context.cacheDir.resolve("mediacache_video").absolutePath
                mc = MediaCache(CacheConfig(basePath = cacheDir))
                ownedCache = mc
            }
            // Retained so we can subscribe to the core CACHE_PROGRESS push event
            // for this key (and unsubscribe on teardown).
            streamCache = mc

            val adaptiveFormat = explicitFormat ?: detectAdaptiveFormat(url)
            exo = if (adaptiveFormat != null) {
                // HLS/DASH: route every manifest/segment/key fetch through a
                // per-video VideoMemberStore (one cache entry per video).
                // DefaultMediaSourceFactory auto-detects HLS vs DASH from the URI.
                // Signed-URL resolution still runs in JS (resolved url passed as
                // `url`), so no resolver is wired here.
                val dsf = mc.videoMemberDataSourceFactory(
                    VideoMemberStoreConfig(
                        strategy = cacheStrategy,
                        format = adaptiveFormat,
                        // An explicit cacheKey (a `source.key` that differs from
                        // the URL) becomes the composite parent identity so
                        // distinct manifest URLs share one video entry; a key
                        // equal to the URL keeps the legacy normalizeUrl parent.
                        cacheKey = currentKey?.takeIf { it != url },
                        headers = streamOptions?.request?.headers ?: emptyMap(),
                        includeQueryString = streamOptions?.request?.includeQueryString ?: true,
                        // Adaptive members are always chunk-stored, so only the
                        // eviction unit carries over from the session options.
                        videoEvictionMode = streamOptions?.videoEvictionMode,
                        chunkSizeBytes = streamOptions?.chunkSizeBytes ?: 0L,
                    )
                )
                videoMemberDsFactory = dsf
                ExoPlayer.Builder(context)
                    .setMediaSourceFactory(DefaultMediaSourceFactory(dsf))
                    .applyBitrate(context, streamOptions?.bitrate)
                    .build()
            } else {
                // Pass the resolved cache key so the streaming write/read path
                // uses it verbatim (not the URL) — honoring a user-supplied
                // `cacheKey` end-to-end, so writes land under the same key the
                // CACHE_PROGRESS subscription (and JS) read from.
                val dsFactory = MediaCacheDataSourceFactory(
                    mc.getNativePtr(), downloadMode, cacheStrategy, streamOptions,
                    currentKey)
                ExoPlayer.Builder(context)
                    .setMediaSourceFactory(DefaultMediaSourceFactory(dsFactory))
                    .applyBitrate(context, streamOptions?.bitrate)
                    .build()
            }
        }

        exo.addListener(object : Player.Listener {
            override fun onPlaybackStateChanged(state: Int) {
                if (state == Player.STATE_READY) {
                    emitEvent("onLoad", Arguments.createMap().apply {
                        putDouble("duration", (exo.duration / 1000.0))
                    })
                } else if (state == Player.STATE_ENDED) {
                    emitEvent("onEnd", Arguments.createMap())
                }
            }

            override fun onIsPlayingChanged(isPlaying: Boolean) {
                emitEvent("onPlaybackStateChanged", Arguments.createMap().apply {
                    putBoolean("isPlaying", isPlaying)
                })
            }
        })

        exo.setMediaItem(MediaItem.fromUri(url))
        exo.playWhenReady = !isPaused
        exo.volume = if (isMuted) 0f else videoVolume
        exo.repeatMode = if (isLooping) Player.REPEAT_MODE_ONE else Player.REPEAT_MODE_OFF
        exo.setPlaybackSpeed(playbackRate)
        exo.prepare()

        playerView.player = exo
        playerView.useController = showControls
        if (showControls) playerView.showController()
        player = exo

        startProgressReporting()
        updateCacheProgressSubscription()
    }

    private var progressRunnable: Runnable? = null

    private fun startProgressReporting() {
        progressRunnable = object : Runnable {
            override fun run() {
                player?.let { p ->
                    if (p.isPlaying || p.playbackState == Player.STATE_BUFFERING) {
                        emitEvent("onProgress", Arguments.createMap().apply {
                            putDouble("currentTime", p.currentPosition / 1000.0)
                            putDouble("playableDuration", p.bufferedPosition / 1000.0)
                        })
                    }
                }
                postDelayed(this, 250)
            }
        }
        post(progressRunnable!!)
    }

    /**
     * (Re)wire the push-based cache-progress subscription. Subscribes to the
     * first-class core `CACHE_PROGRESS` event for the resolved key — no polling:
     * the core pushes coalesced progress (cachedBytes / totalSize / ranges) as
     * streamed bytes land. Gated on `reportCacheProgress` so nothing runs unless
     * JS attached an `onCacheProgress` listener. Idempotent: any prior
     * subscription is torn down first.
     */
    private fun updateCacheProgressSubscription() {
        cacheProgressUnsub?.invoke()
        cacheProgressUnsub = null
        if (!reportCacheProgress) return
        val mc = streamCache ?: return
        val key = currentKey ?: return
        cacheProgressUnsub = try {
            mc.onCacheProgress(key) { p ->
                // The core callback may fire off the UI thread; hop back before
                // emitting to JS.
                post {
                    val rangesArray = Arguments.createArray()
                    for (r in p.ranges) {
                        rangesArray.pushMap(Arguments.createMap().apply {
                            putDouble("fromBytes", r.fromBytes.toDouble())
                            putDouble("toBytes", r.toBytes.toDouble())
                        })
                    }
                    emitEvent("onCacheProgress", Arguments.createMap().apply {
                        putDouble("cachedBytes", p.cachedBytes.toDouble())
                        putDouble("totalSize", p.totalSize.toDouble())
                        putDouble("percent", p.percent)
                        putArray("ranges", rangesArray)
                    })
                }
            }
        } catch (_: Throwable) {
            // best-effort: a destroyed cache / missing entry just skips wiring
            null
        }
    }

    private fun emitEvent(eventName: String, params: com.facebook.react.bridge.WritableMap) {
        val ctx = context as? ReactContext ?: return
        ctx.getJSModule(RCTEventEmitter::class.java)?.receiveEvent(id, eventName, params)
    }

    fun tearDown() {
        pendingSetup?.let { removeCallbacks(it) }
        pendingSetup = null
        progressRunnable?.let { removeCallbacks(it) }
        progressRunnable = null
        // Drop the push subscription before releasing the cache it targets.
        cacheProgressUnsub?.invoke()
        cacheProgressUnsub = null
        playerView.player = null
        player?.release()
        player = null
        // Close the per-video member store (HLS/DASH) before the owning cache.
        videoMemberDsFactory?.close()
        videoMemberDsFactory = null
        streamCache = null
        ownedCache?.destroy()
        ownedCache = null
        activeUrl = null
        activeInstanceId = -1
    }

    override fun onDetachedFromWindow() {
        super.onDetachedFromWindow()
        tearDown()
    }
}
