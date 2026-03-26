package com.mediacache.cached_video_player

import android.content.Context
import android.os.Handler
import android.os.Looper
import android.util.Log
import androidx.media3.common.MediaItem
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.VideoSize
import androidx.media3.common.util.UnstableApi
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.source.ProgressiveMediaSource
import com.mediacache.CacheDataSourceFactory
import com.mediacache.VideoPrefetchStrategy
import io.flutter.view.TextureRegistry.SurfaceProducer

private const val TAG = "CachedVideoPlayer"

@UnstableApi
class CachedVideoPlayer(
    private val context: Context,
    private val surfaceProducer: SurfaceProducer,
    private val cachePtr: Long,
    private val url: String,
    private val cacheKey: String,
    private val prefetchStrategy: Int,
    private val eventSink: (Map<String, Any?>) -> Unit
) : SurfaceProducer.Callback {

    val textureId: Long get() = surfaceProducer.id()

    private val handler = Handler(Looper.getMainLooper())
    private var exoPlayer: ExoPlayer? = null
    private var positionReporter: Runnable? = null

    fun initialize() {
        val strategy = if (prefetchStrategy == 1) VideoPrefetchStrategy.FULL
                        else VideoPrefetchStrategy.PROGRESSIVE
        val dsFactory = CacheDataSourceFactory(cachePtr, strategy)
        val mediaSource = ProgressiveMediaSource.Factory(dsFactory)
            .createMediaSource(MediaItem.fromUri(url))

        val player = ExoPlayer.Builder(context).build()
        player.setMediaSource(mediaSource)
        player.prepare()

        surfaceProducer.setCallback(this)
        val surface = surfaceProducer.getSurface()
        if (surface != null) {
            player.setVideoSurface(surface)
        }

        player.addListener(object : Player.Listener {
            override fun onPlaybackStateChanged(playbackState: Int) {
                val stateStr = when (playbackState) {
                    Player.STATE_IDLE -> "idle"
                    Player.STATE_BUFFERING -> "buffering"
                    Player.STATE_READY -> if (player.playWhenReady) "playing" else "paused"
                    Player.STATE_ENDED -> "ended"
                    else -> "idle"
                }
                sendEvent("stateChanged", mapOf("state" to stateStr))

                if (playbackState == Player.STATE_READY) {
                    sendEvent("durationChanged", mapOf(
                        "durationMs" to player.duration.toInt()
                    ))
                }
            }

            override fun onIsPlayingChanged(isPlaying: Boolean) {
                sendEvent("stateChanged", mapOf(
                    "state" to if (isPlaying) "playing" else "paused"
                ))
            }

            override fun onVideoSizeChanged(videoSize: VideoSize) {
                if (videoSize.width > 0 && videoSize.height > 0) {
                    sendEvent("videoSizeChanged", mapOf(
                        "width" to videoSize.width,
                        "height" to videoSize.height
                    ))
                }
            }

            override fun onPlayerError(error: PlaybackException) {
                Log.e(TAG, "player error: ${error.message}", error)
                sendEvent("error", mapOf("message" to (error.message ?: "Unknown error")))
            }
        })

        exoPlayer = player
        startPositionReporting()
    }

    fun getInitialInfo(): Map<String, Any> {
        val player = exoPlayer ?: return emptyMap()
        return mapOf(
            "durationMs" to player.duration.coerceAtLeast(0).toInt(),
            "width" to player.videoSize.width,
            "height" to player.videoSize.height,
        )
    }

    fun play() {
        exoPlayer?.playWhenReady = true
    }

    fun pause() {
        exoPlayer?.playWhenReady = false
    }

    fun seekTo(positionMs: Long) {
        exoPlayer?.seekTo(positionMs)
    }

    fun dispose() {
        stopPositionReporting()
        exoPlayer?.release()
        exoPlayer = null
        surfaceProducer.release()
    }

    override fun onSurfaceAvailable() {
        exoPlayer?.setVideoSurface(surfaceProducer.getSurface())
    }

    override fun onSurfaceCleanup() {
        exoPlayer?.setVideoSurface(null)
    }

    private fun startPositionReporting() {
        positionReporter = object : Runnable {
            override fun run() {
                val player = exoPlayer ?: return
                sendEvent("positionChanged", mapOf(
                    "positionMs" to player.currentPosition.toInt()
                ))
                handler.postDelayed(this, 250)
            }
        }
        handler.postDelayed(positionReporter!!, 250)
    }

    private fun stopPositionReporting() {
        positionReporter?.let { handler.removeCallbacks(it) }
        positionReporter = null
    }

    private fun sendEvent(event: String, data: Map<String, Any?>) {
        val map = mutableMapOf<String, Any?>("event" to event)
        map.putAll(data)
        eventSink(map)
    }
}
