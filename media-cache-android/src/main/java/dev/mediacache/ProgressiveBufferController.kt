package dev.mediacache

import android.os.Handler
import android.os.Looper
import android.util.Log
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import androidx.media3.exoplayer.ExoPlayer

/**
 * Monitors ExoPlayer's playback state and pauses/resumes media-cache downloads
 * in progressive mode. On Android, ExoPlayer's DataSource read loop runs
 * continuously (even when paused), so we need external control to stop
 * downloads when playback is paused and the buffer is sufficient.
 *
 * Also computes a duration-based download window (default 30 s) once ExoPlayer
 * reports a known duration and the file's total size is resolved from
 * Content-Range headers.
 */
@UnstableApi
class ProgressiveBufferController(
    private val player: ExoPlayer,
    private val factory: MediaCacheDataSourceFactory,
    private val cache: MediaCache,
    private val key: String,
) {
    private val handler = Handler(Looper.getMainLooper())
    @Volatile var isPaused = false
        private set
    private var running = false
    private var windowCalibrated = false
    private var teeResized = false

    fun start() {
        running = true
        handler.post(::poll)
    }

    fun stop() {
        running = false
        handler.removeCallbacksAndMessages(null)
        if (isPaused) resume()
    }

    private fun poll() {
        if (!running) return
        val ds = factory.activeDataSource

        calibrateWindowIfNeeded(ds)

        val playerPaused = !player.isPlaying &&
                player.playbackState == Player.STATE_READY

        if (playerPaused && !isPaused) {
            isPaused = true
            ds?.downloadsPaused = true
            cache.cancelDownload(key)
            Log.d(TAG, "paused downloads (player idle)")
        } else if (!playerPaused && isPaused) {
            resume()
        }

        handler.postDelayed(::poll, POLL_INTERVAL_MS)
    }

    private fun resume() {
        isPaused = false
        val ds = factory.activeDataSource ?: return
        ds.downloadsPaused = false

        val sessionPtr = ds.activeSessionPtr
        val offset = ds.readOffset
        if (sessionPtr != 0L) {
            val windowEnd = offset + getEffectiveWindowBytes(ds)
            NativeBridge.sessionRequestRange(sessionPtr, offset, windowEnd)
            Log.d(TAG, "resumed downloads from offset=$offset")
        }
    }

    private fun calibrateWindowIfNeeded(ds: MediaCacheDataSource?) {
        if (windowCalibrated || ds == null) return
        val durationMs = player.duration
        if (durationMs <= 0) return

        // Tier 1: totalSize from Content-Range / index
        var fileTotalSize = ds.currentTotalSize
        if (fileTotalSize <= 0) {
            fileTotalSize = NativeBridge.getTotalSize(cache.getNativePtr(), key)
        }
        if (fileTotalSize > 0) {
            ds.updateWindowFromDuration(durationMs, fileTotalSize)
            resizeTeeIfNeeded(fileTotalSize, durationMs.toDouble())
            windowCalibrated = true
            return
        }

        // Tier 2: estimate from ExoPlayer's container-reported bitrate
        // (parsed from moov/header — available even without Content-Length)
        val bitrateEstimate = estimateBitrateFromPlayer()
        if (bitrateEstimate > 0) {
            val bytesPerMs = bitrateEstimate / 8.0 / 1000.0
            ds.updateWindowFromBitrate(bytesPerMs)
            windowCalibrated = true
            Log.d(TAG, "calibrated from container bitrate: ${bitrateEstimate / 1000}kbps")
        }
    }

    private fun resizeTeeIfNeeded(totalSize: Long, durationMs: Double) {
        if (teeResized) return
        val capacity = NativeBridge.computeTeeCapacity(totalSize, durationMs)
        if (capacity > 0) {
            NativeBridge.resizeTee(cache.getNativePtr(), key, capacity)
            teeResized = true
            Log.d(TAG, "tee resized: ${capacity / 1024}KB for key=$key " +
                  "(${totalSize / 1024 / 1024}MB, ${(durationMs / 1000).toLong()}s)")
        }
    }

    private fun estimateBitrateFromPlayer(): Long {
        var totalBps = 0L
        val vf = player.videoFormat
        if (vf != null && vf.bitrate > 0) totalBps += vf.bitrate
        val af = player.audioFormat
        if (af != null && af.bitrate > 0) totalBps += af.bitrate
        return totalBps
    }

    private fun getEffectiveWindowBytes(ds: MediaCacheDataSource): Long {
        val durationMs = player.duration
        val fileTotalSize = ds.currentTotalSize

        // Tier 1: exact calculation from file size + duration
        if (durationMs > 0 && fileTotalSize > 0) {
            val bytesPerMs = fileTotalSize.toDouble() / durationMs
            return (bytesPerMs * MediaCacheDataSource.WINDOW_DURATION_MS).toLong()
                .coerceIn(MediaCacheDataSource.MIN_WINDOW_BYTES, MediaCacheDataSource.MAX_WINDOW_BYTES)
        }

        // Tier 2: container bitrate
        val bitrateEstimate = estimateBitrateFromPlayer()
        if (bitrateEstimate > 0) {
            val bytesPerMs = bitrateEstimate / 8.0 / 1000.0
            return (bytesPerMs * MediaCacheDataSource.WINDOW_DURATION_MS).toLong()
                .coerceIn(MediaCacheDataSource.MIN_WINDOW_BYTES, MediaCacheDataSource.MAX_WINDOW_BYTES)
        }

        // Tier 3: fixed fallback
        return MediaCacheDataSource.DEFAULT_WINDOW_BYTES
    }

    companion object {
        private const val TAG = "ProgressiveBufferCtrl"
        private const val POLL_INTERVAL_MS = 500L
    }
}
