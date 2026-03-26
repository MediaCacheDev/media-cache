package com.mediacache.cached_video_player

object NativeBridge {
    init { System.loadLibrary("cached_video_player_jni") }

    external fun createSession(cachePtr: Long, key: String, url: String, prefetchStrategy: Int): Long
    external fun destroySession(sessionPtr: Long)
    external fun readBlocking(cachePtr: Long, key: String, offset: Long,
                              buffer: ByteArray, bufferOffset: Int, length: Int): Int
    external fun sessionRequestRange(sessionPtr: Long, start: Long, end: Long)
    external fun sessionPlayerIdle(sessionPtr: Long)
    external fun getTotalSize(cachePtr: Long, key: String): Long
    external fun getBufferedRanges(cachePtr: Long, key: String): LongArray
}
