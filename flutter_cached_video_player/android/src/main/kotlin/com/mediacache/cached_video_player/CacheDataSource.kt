package com.mediacache.cached_video_player

import android.net.Uri
import android.util.Log
import androidx.media3.common.C
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.BaseDataSource
import androidx.media3.datasource.DataSource
import androidx.media3.datasource.DataSpec
import kotlin.math.min

private const val TAG = "CacheDataSource"

@UnstableApi
class CacheDataSourceFactory(
    private val nativeCachePtr: Long,
    private val prefetchStrategy: Int = 0
) : DataSource.Factory {
    override fun createDataSource(): DataSource {
        return CacheDataSource(nativeCachePtr, prefetchStrategy)
    }
}

@UnstableApi
class CacheDataSource(
    private val nativeCachePtr: Long,
    private val prefetchStrategy: Int = 0
) : BaseDataSource(true) {

    private var currentKey = ""
    private var currentOffset = 0L
    private var remainingBytes = C.LENGTH_UNSET.toLong()
    private var opened = false
    private var sessionPtr = 0L
    private var totalSize = 0L
    private var requestedUpTo = 0L
    private var effectiveWindowBytes = DEFAULT_WINDOW_BYTES

    override fun open(dataSpec: DataSpec): Long {
        currentKey = dataSpec.uri.toString()
        currentOffset = dataSpec.position

        sessionPtr = NativeBridge.createSession(nativeCachePtr, currentKey, currentKey, prefetchStrategy)
        totalSize = NativeBridge.getTotalSize(nativeCachePtr, currentKey)

        if (dataSpec.length != C.LENGTH_UNSET.toLong()) {
            remainingBytes = dataSpec.length
        } else if (totalSize > 0) {
            remainingBytes = totalSize - currentOffset
        } else {
            remainingBytes = C.LENGTH_UNSET.toLong()
        }

        when (prefetchStrategy) {
            1 -> { // FULL
                val rangeEnd = if (totalSize > 0) totalSize else -1L
                NativeBridge.sessionRequestRange(sessionPtr, 0, rangeEnd)
                requestedUpTo = if (totalSize > 0) totalSize else Long.MAX_VALUE
            }
            else -> { // PROGRESSIVE
                val windowEnd = if (totalSize > 0) {
                    min(currentOffset + effectiveWindowBytes, totalSize)
                } else {
                    currentOffset + effectiveWindowBytes
                }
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

        if (sessionPtr != 0L) refreshTotalSizeIfNeeded()
        if (prefetchStrategy == 0 && sessionPtr != 0L) maybeExtendWindow()

        val toRead = if (remainingBytes > 0) {
            minOf(length.toLong(), remainingBytes).toInt()
        } else {
            length
        }

        var bytesRead: Int
        if (prefetchStrategy == 0) {
            while (true) {
                bytesRead = NativeBridge.readBlocking(
                    nativeCachePtr, currentKey, currentOffset, buffer, offset, toRead)
                if (bytesRead > 0 || !opened) break
                refreshTotalSizeIfNeeded()
                maybeExtendWindow()
            }
            if (!opened) return C.RESULT_END_OF_INPUT
        } else {
            bytesRead = NativeBridge.readBlocking(
                nativeCachePtr, currentKey, currentOffset, buffer, offset, toRead)
        }

        if (bytesRead <= 0) return C.RESULT_END_OF_INPUT

        currentOffset += bytesRead
        if (remainingBytes > 0) remainingBytes -= bytesRead
        bytesTransferred(bytesRead)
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
            }
        }
    }

    private fun maybeExtendWindow() {
        val atFileEnd = totalSize > 0 && requestedUpTo >= totalSize
        if (atFileEnd) return
        val lookahead = maxOf(effectiveWindowBytes / 5, MIN_LOOKAHEAD_BYTES)
        if (currentOffset + lookahead >= requestedUpTo) {
            val newEnd = if (totalSize > 0) {
                min(requestedUpTo + effectiveWindowBytes, totalSize)
            } else {
                requestedUpTo + effectiveWindowBytes
            }
            if (newEnd > requestedUpTo) {
                NativeBridge.sessionRequestRange(sessionPtr, requestedUpTo, newEnd)
                requestedUpTo = newEnd
            }
        }
    }

    override fun getUri(): Uri? = if (currentKey.isNotEmpty()) Uri.parse(currentKey) else null

    override fun close() {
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
        requestedUpTo = 0L
        totalSize = 0L
    }

    companion object {
        const val DEFAULT_WINDOW_BYTES = 5L * 1024 * 1024
        const val MIN_WINDOW_BYTES = 2L * 1024 * 1024
        const val MAX_WINDOW_BYTES = 50L * 1024 * 1024
        private const val MIN_LOOKAHEAD_BYTES = 512L * 1024
    }
}
