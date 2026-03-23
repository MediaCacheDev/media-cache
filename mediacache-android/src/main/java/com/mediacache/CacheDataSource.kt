package com.mediacache

import android.net.Uri
import android.util.Log
import androidx.media3.common.C
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.BaseDataSource
import androidx.media3.datasource.DataSource
import androidx.media3.datasource.DataSpec
import kotlin.math.max
import kotlin.math.min

private const val TAG = "CacheDataSource"

@UnstableApi
class CacheDataSourceFactory(
    private val nativeCachePtr: Long,
    private val prefetchStrategy: VideoPrefetchStrategy = VideoPrefetchStrategy.FULL_PREFETCH
) : DataSource.Factory {
    @Volatile var activeDataSource: CacheDataSource? = null
        private set

    override fun createDataSource(): DataSource {
        val ds = CacheDataSource(nativeCachePtr, prefetchStrategy)
        activeDataSource = ds
        return ds
    }
}

@UnstableApi
class CacheDataSource(
    private val nativeCachePtr: Long,
    private val prefetchStrategy: VideoPrefetchStrategy = VideoPrefetchStrategy.FULL_PREFETCH
) : BaseDataSource(/* isNetwork= */ true) {

    private var currentKey = ""
    private var currentOffset = 0L
    private var remainingBytes = C.LENGTH_UNSET.toLong()
    private var opened = false
    private var readCount = 0
    private var sessionPtr = 0L

    private var totalSize = 0L
    private var requestedUpTo = 0L
    private var effectiveWindowBytes = DEFAULT_WINDOW_BYTES

    /** Set by ProgressiveBufferController to pause window extension. */
    @Volatile var downloadsPaused = false

    val readOffset: Long get() = currentOffset
    val activeSessionPtr: Long get() = sessionPtr
    val activeKey: String get() = currentKey
    val currentTotalSize: Long get() = totalSize

    /**
     * Update the window size based on video duration and file size.
     * Called by ProgressiveBufferController once duration and total size are known.
     */
    fun updateWindowFromDuration(durationMs: Long, fileTotalSize: Long) {
        if (durationMs <= 0 || fileTotalSize <= 0) return
        val bytesPerMs = fileTotalSize.toDouble() / durationMs
        val computed = (bytesPerMs * WINDOW_DURATION_MS).toLong()
        effectiveWindowBytes = computed.coerceIn(MIN_WINDOW_BYTES, MAX_WINDOW_BYTES)
        Log.d(TAG, "window updated: ${effectiveWindowBytes / 1024}KB " +
              "(${WINDOW_DURATION_MS / 1000}s of ${durationMs / 1000}s video, " +
              "${fileTotalSize / 1024 / 1024}MB total)")
    }

    /**
     * Update the window size from container-reported bitrate (bits/sec → bytes/ms).
     * Used as fallback when the server doesn't report Content-Length / Content-Range.
     */
    fun updateWindowFromBitrate(bytesPerMs: Double) {
        if (bytesPerMs <= 0) return
        val computed = (bytesPerMs * WINDOW_DURATION_MS).toLong()
        effectiveWindowBytes = computed.coerceIn(MIN_WINDOW_BYTES, MAX_WINDOW_BYTES)
        Log.d(TAG, "window updated from bitrate: ${effectiveWindowBytes / 1024}KB " +
              "(${WINDOW_DURATION_MS / 1000}s @ ${(bytesPerMs * 8000 / 1000).toLong()}kbps)")
    }

    override fun open(dataSpec: DataSpec): Long {
        currentKey = dataSpec.uri.toString()
        currentOffset = dataSpec.position
        readCount = 0

        val strategyInt = when (prefetchStrategy) {
            VideoPrefetchStrategy.FULL_PREFETCH -> 1
            VideoPrefetchStrategy.PROGRESSIVE -> 0
        }
        sessionPtr = NativeBridge.createSession(nativeCachePtr, currentKey, currentKey, strategyInt)

        totalSize = NativeBridge.getTotalSize(nativeCachePtr, currentKey)

        if (dataSpec.length != C.LENGTH_UNSET.toLong()) {
            remainingBytes = dataSpec.length
        } else if (totalSize > 0) {
            remainingBytes = totalSize - currentOffset
        } else {
            remainingBytes = C.LENGTH_UNSET.toLong()
        }

        when (prefetchStrategy) {
            VideoPrefetchStrategy.FULL_PREFETCH -> {
                val rangeEnd = if (totalSize > 0) totalSize else -1L
                Log.d(TAG, "open FULL_PREFETCH pos=$currentOffset totalSize=$totalSize sessionRange=[0, $rangeEnd)")
                NativeBridge.sessionRequestRange(sessionPtr, 0, rangeEnd)
                requestedUpTo = if (totalSize > 0) totalSize else Long.MAX_VALUE
            }
            VideoPrefetchStrategy.PROGRESSIVE -> {
                val windowEnd = if (totalSize > 0) {
                    min(currentOffset + effectiveWindowBytes, totalSize)
                } else {
                    currentOffset + effectiveWindowBytes
                }
                Log.d(TAG, "open PROGRESSIVE pos=$currentOffset totalSize=$totalSize " +
                      "window=[$currentOffset, $windowEnd) windowSize=${effectiveWindowBytes / 1024}KB")
                NativeBridge.sessionRequestRange(sessionPtr, currentOffset, windowEnd)
                requestedUpTo = windowEnd
            }
        }

        opened = true
        transferInitializing(dataSpec)
        transferStarted(dataSpec)
        return remainingBytes
    }

    override fun read(buffer: ByteArray, offset: Int, length: Int): Int {
        if (remainingBytes == 0L) return C.RESULT_END_OF_INPUT
        if (!opened) return C.RESULT_END_OF_INPUT

        if (sessionPtr != 0L) {
            refreshTotalSizeIfNeeded()
        }
        if (prefetchStrategy == VideoPrefetchStrategy.PROGRESSIVE && sessionPtr != 0L) {
            maybeExtendWindow()
        }

        val toRead = if (remainingBytes > 0) {
            minOf(length.toLong(), remainingBytes).toInt()
        } else {
            length
        }

        val bytesRead: Int
        if (prefetchStrategy == VideoPrefetchStrategy.PROGRESSIVE) {
            var result: Int
            while (true) {
                result = NativeBridge.readBlocking(
                    nativeCachePtr, currentKey, currentOffset, buffer, offset, toRead
                )
                if (result > 0 || !opened) break
                Log.d(TAG, "read timeout at offset=$currentOffset, retrying (paused=$downloadsPaused)")
                refreshTotalSizeIfNeeded()
                maybeExtendWindow()
            }
            if (!opened) return C.RESULT_END_OF_INPUT
            bytesRead = result
        } else {
            bytesRead = NativeBridge.readBlocking(
                nativeCachePtr, currentKey, currentOffset, buffer, offset, toRead
            )
        }

        if (bytesRead <= 0) {
            Log.d(TAG, "read EOF at offset=$currentOffset remaining=$remainingBytes")
            return C.RESULT_END_OF_INPUT
        }

        currentOffset += bytesRead
        if (remainingBytes > 0) remainingBytes -= bytesRead
        bytesTransferred(bytesRead)

        readCount++
        if (readCount % 100 == 1) {
            Log.d(TAG, "read #$readCount offset=$currentOffset bytesRead=$bytesRead remaining=$remainingBytes")
        }

        return bytesRead
    }

    private fun refreshTotalSizeIfNeeded() {
        if (totalSize <= 0) {
            val ts = NativeBridge.getTotalSize(nativeCachePtr, currentKey)
            if (ts > 0) {
                totalSize = ts
                if (remainingBytes == C.LENGTH_UNSET.toLong()) {
                    remainingBytes = totalSize - currentOffset
                }
                Log.d(TAG, "totalSize resolved: ${totalSize / 1024 / 1024}MB (offset=$currentOffset remaining=$remainingBytes)")
            }
        }
    }

    private fun maybeExtendWindow() {
        if (downloadsPaused) return
        val atFileEnd = totalSize > 0 && requestedUpTo >= totalSize
        if (atFileEnd) return
        val lookahead = max(effectiveWindowBytes / 5, MIN_LOOKAHEAD_BYTES)
        if (currentOffset + lookahead >= requestedUpTo) {
            val newEnd = if (totalSize > 0) {
                min(requestedUpTo + effectiveWindowBytes, totalSize)
            } else {
                requestedUpTo + effectiveWindowBytes
            }
            if (newEnd > requestedUpTo) {
                Log.d(TAG, "extending window [$requestedUpTo, $newEnd)")
                NativeBridge.sessionRequestRange(sessionPtr, requestedUpTo, newEnd)
                requestedUpTo = newEnd
            }
        }
    }

    override fun getUri(): Uri? = if (currentKey.isNotEmpty()) Uri.parse(currentKey) else null

    override fun close() {
        Log.d(TAG, "close key=$currentKey offset=$currentOffset reads=$readCount")
        if (opened) {
            opened = false
            transferEnded()
        }
        if (sessionPtr != 0L) {
            NativeBridge.sessionPlayerIdle(sessionPtr)
            NativeBridge.destroySession(sessionPtr)
            sessionPtr = 0L
        }
        currentKey = ""
        currentOffset = 0L
        remainingBytes = C.LENGTH_UNSET.toLong()
        readCount = 0
        requestedUpTo = 0L
        totalSize = 0L
    }

    companion object {
        /** Target prefetch window in milliseconds (30 seconds). */
        const val WINDOW_DURATION_MS = 30_000L
        const val DEFAULT_WINDOW_BYTES = 5L * 1024 * 1024  // 5 MB fallback
        const val MIN_WINDOW_BYTES = 2L * 1024 * 1024      // 2 MB floor
        const val MAX_WINDOW_BYTES = 50L * 1024 * 1024     // 50 MB ceiling
        private const val MIN_LOOKAHEAD_BYTES = 512L * 1024 // 512 KB
    }
}
