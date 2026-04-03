package com.mediacache.reactnative.video

import android.content.Context
import android.view.MotionEvent
import android.widget.FrameLayout
import androidx.media3.common.MediaItem
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory
import androidx.media3.ui.PlayerView
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.ReactContext
import com.facebook.react.uimanager.events.RCTEventEmitter
import com.mediacache.CacheConfig
import com.mediacache.CacheDataSourceFactory
import com.mediacache.MediaCache
import com.mediacache.CacheStrategy
import com.mediacache.VideoPrefetchStrategy
import com.mediacache.reactnative.MediaCacheModule

@UnstableApi
class CachedVideoView(context: Context) : FrameLayout(context) {

    private var playerView: PlayerView = PlayerView(context)
    private var player: ExoPlayer? = null
    private var ownedCache: MediaCache? = null
    private var currentKey: String? = null
    private var currentUrl: String? = null
    private var prefetchStrategy = VideoPrefetchStrategy.PROGRESSIVE
    private var cacheStrategy = CacheStrategy.CACHE_FIRST
    private var isPaused = false
    private var cacheInstanceId: Int = 0

    init {
        playerView.layoutParams = LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT)
        playerView.useController = true
        playerView.controllerAutoShow = true
        playerView.controllerShowTimeoutMs = 4000
        addView(playerView)
    }

    override fun onInterceptTouchEvent(ev: MotionEvent?): Boolean {
        parent?.requestDisallowInterceptTouchEvent(true)
        return false
    }

    fun setCacheInstanceId(id: Int) {
        cacheInstanceId = id
    }

    fun setSource(key: String, url: String, strategy: String, cacheSt: String) {
        currentKey = key
        currentUrl = url
        prefetchStrategy = when (strategy) {
            "full" -> VideoPrefetchStrategy.FULL
            else -> VideoPrefetchStrategy.PROGRESSIVE
        }
        cacheStrategy = CacheStrategy.entries.getOrElse(
            CACHE_STRATEGY_MAP[cacheSt] ?: 0
        ) { CacheStrategy.CACHE_FIRST }
        setupPlayer()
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
        playerView.useController = show
    }

    fun seekTo(positionMs: Long) {
        player?.seekTo(positionMs)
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

        val mc: MediaCache
        val sharedCache = MediaCacheModule.getCacheInstance(cacheInstanceId)
        if (sharedCache != null) {
            mc = sharedCache
        } else {
            val cacheDir = context.cacheDir.resolve("mediacache_video").absolutePath
            mc = MediaCache(CacheConfig(basePath = cacheDir))
            ownedCache = mc
        }

        val dsFactory = CacheDataSourceFactory(mc.getNativePtr(), prefetchStrategy, cacheStrategy)
        val exo = ExoPlayer.Builder(context)
            .setMediaSourceFactory(DefaultMediaSourceFactory(dsFactory))
            .build()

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
        exo.prepare()

        playerView.player = exo
        playerView.showController()
        player = exo

        startProgressReporting()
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

    private fun emitEvent(eventName: String, params: com.facebook.react.bridge.WritableMap) {
        val ctx = context as? ReactContext ?: return
        ctx.getJSModule(RCTEventEmitter::class.java)?.receiveEvent(id, eventName, params)
    }

    fun tearDown() {
        progressRunnable?.let { removeCallbacks(it) }
        progressRunnable = null
        playerView.player = null
        player?.release()
        player = null
        ownedCache?.destroy()
        ownedCache = null
    }

    override fun onDetachedFromWindow() {
        super.onDetachedFromWindow()
        tearDown()
    }
}
