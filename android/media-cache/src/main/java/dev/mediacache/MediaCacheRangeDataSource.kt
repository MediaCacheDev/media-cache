package dev.mediacache

import android.net.Uri
import androidx.annotation.OptIn
import androidx.media3.common.C
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.DataSpec
import dev.mediacache.rangesource.RangeDataSource
import dev.mediacache.rangesource.RangeDataSources
import java.io.IOException

/**
 * MediaCache as a range-source data source, for the players that read through range-source:
 * alpha-video and alpha-video-gpu. Register it under a name with
 * [MediaCache.registerRangeDataSource] and give a player that name (`setDataSource("mediacache")`,
 * or `source={{ uri, dataSource: 'mediacache' }}` in React Native). The player's bytes are then
 * fetched once, kept under the cache's eviction, TTL and offline replay, and the player stores
 * none of its own.
 *
 * range-source isn't a dependency of this library: the players bring it.
 */
@OptIn(UnstableApi::class)
class MediaCacheRangeDataSource internal constructor(
    private val sources: Sources,
) : RangeDataSource {

    @Volatile private var source: MediaCacheDataSource? = null
    private var ended = false
    // The first bytes, when open had to read them to learn the size
    private var head: ByteArray? = null
    private var headStart = 0
    private var headEnd = 0

    override fun open(uri: Uri, position: Long, headers: Map<String, String>): RangeDataSource.Info {
        close()
        val cacheKey = sources.keyFor?.invoke(uri) ?: uri.toString()
        val read = sources.newDataSource(cacheKey, headers)
        source = read
        val length = read.open(DataSpec.Builder().setUri(uri).setPosition(position).build())
        var size = when {
            read.currentTotalSize > 0 -> read.currentTotalSize
            length != C.LENGTH_UNSET.toLong() -> position + length
            else -> RangeDataSource.Info.UNKNOWN_SIZE
        }
        if (size == RangeDataSource.Info.UNKNOWN_SIZE) {
            // A file not cached yet: its size comes with the first response, so wait for that.
            val bytes = ByteArray(HEAD_BYTES)
            val n = read.read(bytes, 0, bytes.size)
            if (n > 0) {
                head = bytes
                headEnd = n
            }
            val known = NativeBridge.sessionTotalSize(read.activeSessionPtr)
            size = when {
                known > 0 -> known
                n == C.RESULT_END_OF_INPUT -> position
                else -> RangeDataSource.Info.UNKNOWN_SIZE
            }
        }
        ended = size != RangeDataSource.Info.UNKNOWN_SIZE && position >= size
        return RangeDataSource.Info(size, sources.version(cacheKey), null)
    }

    override fun read(buffer: ByteArray, offset: Int, length: Int): Int {
        val read = source ?: throw IOException("Not open")
        if (ended) return -1
        head?.let { bytes ->
            val n = minOf(length, headEnd - headStart)
            System.arraycopy(bytes, headStart, buffer, offset, n)
            headStart += n
            if (headStart == headEnd) head = null
            return n
        }
        val n = read.read(buffer, offset, length)
        return if (n == C.RESULT_END_OF_INPUT) -1 else n
    }

    override fun close() {
        source?.close()
        source = null
        ended = false
        head = null
        headStart = 0
        headEnd = 0
    }

    override fun cancel() {
        source?.cancel()
    }

    /** One registration: the options every read is made with. */
    internal class Sources(
        private val cache: MediaCache,
        private val options: StreamingSessionOptions,
        val keyFor: ((Uri) -> String)?,
    ) : RangeDataSource.Factory {

        // FULL mode's whole-file download lives in a factory, one per file, so that readers
        // of different files don't retire each other's. The oldest few are kept.
        private val fullFactories = object : LinkedHashMap<String, MediaCacheDataSourceFactory>(8, 0.75f, true) {
            override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, MediaCacheDataSourceFactory>): Boolean {
                if (size <= MAX_FULL_DOWNLOADS) return false
                eldest.value.destroyBackgroundSession()
                return true
            }
        }

        override fun create(): RangeDataSource = MediaCacheRangeDataSource(this)

        fun newDataSource(cacheKey: String, headers: Map<String, String>): MediaCacheDataSource {
            val opts = if (headers.isEmpty()) options
                else options.copy(request = options.request.copy(headers = options.request.headers + headers))
            val strategy = opts.request.strategy ?: cache.strategy
            val factory = if (opts.downloadMode == VideoDownloadMode.FULL) {
                synchronized(fullFactories) {
                    fullFactories.getOrPut(cacheKey) {
                        MediaCacheDataSourceFactory(cache.nativeHandle(), opts.downloadMode, strategy, opts, cacheKey)
                            .also { it.log = cache.log }
                    }
                }
            } else null
            return MediaCacheDataSource(cache.nativeHandle(), opts.downloadMode, strategy, factory, opts, cacheKey)
                .also { it.log = cache.log }
        }

        fun version(cacheKey: String): String? =
            runCatching { cache.getEntry(cacheKey)?.requestDefaults?.version }.getOrNull()

        fun release() {
            synchronized(fullFactories) {
                fullFactories.values.forEach { it.destroyBackgroundSession() }
                fullFactories.clear()
            }
        }
    }

    companion object {
        private const val MAX_FULL_DOWNLOADS = 4
        private const val HEAD_BYTES = 64 * 1024

        /**
         * A factory reading through [cache], for registering it yourself
         * (`RangeDataSources.register(name, factory)`) or using it with range-source directly.
         *
         * @param options the streamed entries' options; [StreamingSessionOptions.downloadMode]
         *     picks between fetching around the reads (`PROGRESSIVE`, the default) and
         *     downloading the whole file once it's opened (`FULL`)
         * @param keyFor the cache key for a URL, for signed URLs whose query changes; the URL
         *     itself if null
         */
        @JvmStatic
        @JvmOverloads
        fun factory(
            cache: MediaCache,
            options: StreamingSessionOptions = StreamingSessionOptions(),
            keyFor: ((Uri) -> String)? = null,
        ): RangeDataSource.Factory = Sources(cache, options, keyFor)
    }
}

/** How [MediaCache] reaches range-source, so that its own code never names range-source's classes. */
@OptIn(UnstableApi::class)
internal object RangeSourceBridge {
    val available: Boolean by lazy {
        runCatching { Class.forName("dev.mediacache.rangesource.RangeDataSources") }.isSuccess
    }

    fun register(cache: MediaCache, name: String, options: StreamingSessionOptions, keyFor: ((Uri) -> String)?): Any {
        val sources = MediaCacheRangeDataSource.Sources(cache, options, keyFor)
        RangeDataSources.register(name, sources)
        return sources
    }

    fun unregister(name: String, registration: Any) {
        if (RangeDataSources.get(name) === registration) RangeDataSources.unregister(name)
        (registration as MediaCacheRangeDataSource.Sources).release()
    }
}
