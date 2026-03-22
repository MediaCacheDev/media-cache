package com.mediacache

import android.net.Uri
import android.util.Log
import androidx.media3.common.C
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.BaseDataSource
import androidx.media3.datasource.DataSource
import androidx.media3.datasource.DataSpec

private const val TAG = "CacheDataSource"

@UnstableApi
class CacheDataSourceFactory(
    private val nativeCachePtr: Long,
    private val prefetchStrategy: VideoPrefetchStrategy = VideoPrefetchStrategy.FULL_PREFETCH
) : DataSource.Factory {
    override fun createDataSource(): DataSource =
        CacheDataSource(nativeCachePtr, prefetchStrategy)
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

    override fun open(dataSpec: DataSpec): Long {
        currentKey = dataSpec.uri.toString()
        currentOffset = dataSpec.position
        readCount = 0

        val strategyInt = when (prefetchStrategy) {
            VideoPrefetchStrategy.FULL_PREFETCH -> 1
            VideoPrefetchStrategy.PROGRESSIVE -> 0
        }
        sessionPtr = NativeBridge.createSession(nativeCachePtr, currentKey, currentKey, strategyInt)

        val totalSize = NativeBridge.getTotalSize(nativeCachePtr, currentKey)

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
            }
            VideoPrefetchStrategy.PROGRESSIVE -> {
                val rangeEnd = if (remainingBytes > 0) currentOffset + remainingBytes else -1L
                Log.d(TAG, "open PROGRESSIVE pos=$currentOffset totalSize=$totalSize sessionRange=[$currentOffset, $rangeEnd)")
                NativeBridge.sessionRequestRange(sessionPtr, currentOffset, rangeEnd)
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

        val toRead = if (remainingBytes > 0) {
            minOf(length.toLong(), remainingBytes).toInt()
        } else {
            length
        }

        val bytesRead = NativeBridge.readBlocking(
            nativeCachePtr, currentKey, currentOffset, buffer, offset, toRead
        )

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
    }
}
