package dev.mediacache

import android.net.Uri
import androidx.media3.common.C
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.BaseDataSource
import androidx.media3.datasource.DataSource
import androidx.media3.datasource.DataSpec
import java.io.Closeable
import java.io.InterruptedIOException
import kotlin.math.max
import kotlin.math.min


/**
 * Create a native streaming session, threading the full per-request option
 * bundle when one is supplied. Makes the streamed video a first-class cache
 * entry (ttl/tags/headers/priority/retry/resolveSignedUrl/pinned) and applies
 * an optional per-call eviction granularity. Falls back to the narrow
 * `createSession` (downloadMode + strategy only) when no options are given.
 *
 * Shared by [MediaCacheDataSourceFactory] (background FULL session) and
 * [MediaCacheDataSource] (read / seek / progressive sessions).
 */
internal fun createStreamingSessionNative(
    nativeCachePtr: Long, cacheKey: String, url: String, downloadMode: Int,
    cacheStrategy: CacheStrategy, options: StreamingSessionOptions?
): Long {
    if (options == null) {
        return NativeBridge.createSession(nativeCachePtr, cacheKey, url, downloadMode, cacheStrategy.type)
    }
    val opts = options ?: StreamingSessionOptions(request = GetOptions(strategy = cacheStrategy))
    val o = opts.request
    val strategy = o.strategy ?: cacheStrategy
    return NativeBridge.createSessionOpts(
        nativeCachePtr, cacheKey, url, downloadMode,
        strategy.type, strategy.configJson, o.ttl ?: -1L,
        o.cacheKey, if (o.ignoreServerHeaders) 1 else 0,
        o.tags.toTypedArray(),
        o.headers.keys.toTypedArray(),
        o.headers.values.toTypedArray(),
        o.resolveSignedUrl,
        if (o.pinned) 1 else 0,
        when (o.includeQueryString) { null -> -1; true -> 1; false -> 0 },
        o.retry?.toJsonString(),
        o.priority.value,
        /* credentials */ null,
        /* version */ null,
        opts.videoEvictionMode?.wireValue,
        opts.prefetchBytes,
        opts.prefetchSeconds,
        opts.videoStorageMode?.wireValue,
        opts.chunkSizeBytes,
        opts.fetchAheadSeconds,
        o.timeouts?.connectMs ?: 0L,
        o.timeouts?.stallMs ?: 0L,
        o.maxInMemoryBodyBytes ?: 0L,
    )
}

@UnstableApi
class MediaCacheDataSourceFactory @JvmOverloads constructor(
    private val nativeCachePtr: Long,
    private val downloadMode: VideoDownloadMode = VideoDownloadMode.FULL,
    private val cacheStrategy: CacheStrategy = CacheStrategy.CacheFirst,
    /** Optional per-session streaming option bundle applied to the streamed entry. */
    private val streamOptions: StreamingSessionOptions? = null,
    /**
     * Resolved cache key for the streamed entry. When set, it is used as the
     * native cache key (writes/reads/events) instead of the request URL - so a
     * user-supplied `cacheKey` is honored end-to-end, identically to `get()` and
     * to iOS. `null` falls back to the URL (URL-keyed default).
     */
    private val cacheKey: String? = null
) : DataSource.Factory, Closeable {
    /**
     * The owning cache's logger, so playback records interleave with core ones.
     * Set after construction rather than passed in, because the constructor is
     * public API and [MediaCacheLog] deliberately is not.
     */
    internal var log: MediaCacheLog = MediaCacheLog.SILENT
    @Volatile var activeDataSource: MediaCacheDataSource? = null
        private set

    // Persistent background session for FULL mode - survives seek close/open cycles
    @Volatile internal var bgSessionPtr: Long = 0L
        private set
    @Volatile internal var bgCacheKey: String = ""
        private set
    @Volatile internal var bgTotalSize: Long = 0L
        private set

    override fun createDataSource(): DataSource {
        val ds = MediaCacheDataSource(nativeCachePtr, downloadMode, cacheStrategy, this,
                                 streamOptions, cacheKey)
        ds.log = log
        activeDataSource = ds
        return ds
    }

    // Loader threads start the background session from open(); the player's
    // thread retires it. The native session handle is a raw pointer, so every
    // read-modify-write of it happens under this lock.
    private val bgLock = Any()
    private var closed = false

    fun ensureBackgroundSession(cacheKey: String, url: String, totalSize: Long) {
        synchronized(bgLock) {
            if (closed || (bgSessionPtr != 0L && bgCacheKey == cacheKey)) return
            retireBackgroundSessionLocked()
        }
        // Created outside the lock so close() never waits on session setup.
        val session = createStreamingSessionNative(
            nativeCachePtr, cacheKey, url, 1, cacheStrategy, streamOptions)
        val toBytes = if (totalSize > 0) totalSize else -1L
        synchronized(bgLock) {
            if (closed || bgSessionPtr != 0L) {
                // Closed meanwhile, or another loader thread got there first.
                NativeBridge.sessionAbort(session)
                NativeBridge.destroySession(session)
                return
            }
            bgSessionPtr = session
            bgCacheKey = cacheKey
            bgTotalSize = totalSize
            NativeBridge.sessionRequestRange(session, 0, toBytes)
        }
        log.debug(LogEvents.VIDEO_SESSION_OPENED) {
            mapOf(
                LogFields.SESSION_ID to session.toString(),
                LogFields.DOWNLOAD_MODE to "full-background",
                LogFields.CACHE_KEY to cacheKey,
                LogFields.TOTAL_BYTES to totalSize,
                LogFields.FROM_BYTES to 0L,
                LogFields.RANGE_LENGTH to toBytes,
            )
        }
    }

    /**
     * Stops the whole-file background download. A data source still reading
     * from this factory may start a new one; use [close] when the player is
     * being released.
     */
    fun destroyBackgroundSession() {
        synchronized(bgLock) { retireBackgroundSessionLocked() }
    }

    /**
     * Stops the background download for good: data sources this factory has
     * already created can no longer start a new one. Call it when the player
     * that owns this factory is released. Safe from any thread, including
     * while the player's loader threads are still opening data sources.
     */
    override fun close() {
        synchronized(bgLock) {
            closed = true
            retireBackgroundSessionLocked()
        }
    }

    private fun retireBackgroundSessionLocked() {
        if (bgSessionPtr != 0L) {
            // Abort (not just idle): retiring the persistent FULL background
            // session must cancel its whole-file download. playerIdle() is a
            // no-op in FULL mode by design (a paused player keeps buffering), so
            // without this the download stays registered in-flight and every
            // cached byte of the key remains eviction-protected forever -
            // starving the proactive sweep of candidates.
            NativeBridge.sessionAbort(bgSessionPtr)
            NativeBridge.destroySession(bgSessionPtr)
            val closedSession = bgSessionPtr
            val closedCacheKey = bgCacheKey
            bgSessionPtr = 0L
            bgCacheKey = ""
            bgTotalSize = 0L
            log.debug(LogEvents.VIDEO_SESSION_CLOSED) {
                mapOf(
                    LogFields.SESSION_ID to closedSession.toString(),
                    LogFields.CACHE_KEY to closedCacheKey,
                    LogFields.REASON to "background-retired",
                )
            }
        }
    }
}

@UnstableApi
class MediaCacheDataSource(
    private val nativeCachePtr: Long,
    private val downloadMode: VideoDownloadMode = VideoDownloadMode.FULL,
    private val cacheStrategy: CacheStrategy = CacheStrategy.CacheFirst,
    private val factory: MediaCacheDataSourceFactory? = null,
    /** Optional per-session streaming option bundle applied to the streamed entry. */
    private val streamOptions: StreamingSessionOptions? = null,
    /** Optional per-call eviction granularity ("chunk" | "video"). */
    /** Resolved cache key; when set, overrides the URL as the native cache key. */
    private val explicitCacheKey: String? = null
) : BaseDataSource(/* isNetwork= */ true) {

    /** Assigned by the factory; see [MediaCacheDataSourceFactory.log]. */
    internal var log: MediaCacheLog = MediaCacheLog.SILENT

    private var currentCacheKey = ""
    private var currentUrl = ""
    private var currentOffset = 0L
    private var remainingBytes = C.LENGTH_UNSET.toLong()
    private var opened = false
    private var readCount = 0
    private var sessionPtr = 0L

    private var totalSize = 0L
    private var requestedUpTo = 0L
    private var effectiveWindowBytes = DEFAULT_WINDOW_BYTES

    // Sliding fetch-ahead window in ms. Resolution mirrors the C++ session:
    // per-session `fetchAheadSeconds` wins; else the cache-level default
    // (`VideoPrefetchDefaults.bufferAheadMs`, set via config `fetchAheadSeconds`);
    // else the unified 10s fallback. Drives `effectiveWindowBytes`.
    private val windowDurationMs: Long = run {
        val perSessionMs = (streamOptions?.fetchAheadSeconds ?: 0L) * 1000L
        if (perSessionMs > 0L) return@run perSessionMs
        val cacheDefaultMs = try {
            NativeBridge.getVideoBufferAheadMs(nativeCachePtr)
        } catch (_: Throwable) {
            0L
        }
        if (cacheDefaultMs > 0L) cacheDefaultMs else WINDOW_DURATION_MS
    }

    // Seek session for FULL mode: downloads from seek position when ahead of background progress
    private var seekSessionPtr = 0L

    /** Set by ProgressiveBufferController to pause window extension. */
    @Volatile var downloadsPaused = false

    @Volatile private var cancelled = false

    val readOffset: Long get() = currentOffset
    val activeSessionPtr: Long get() = sessionPtr
    val activeCacheKey: String get() = currentCacheKey
    val currentTotalSize: Long get() = totalSize

    fun updateWindowFromDuration(durationMs: Long, fileTotalSize: Long) {
        if (durationMs <= 0 || fileTotalSize <= 0) return
        val bytesPerMs = fileTotalSize.toDouble() / durationMs
        val computed = (bytesPerMs * windowDurationMs).toLong()
        effectiveWindowBytes = computed.coerceIn(MIN_WINDOW_BYTES, MAX_WINDOW_BYTES)
        log.debug(LogEvents.VIDEO_TEE_RESIZED) {
            mapOf(
                LogFields.CACHE_KEY to currentCacheKey,
                LogFields.BYTES to effectiveWindowBytes,
                LogFields.TOTAL_BYTES to fileTotalSize,
                LogFields.DURATION_MS to durationMs,
                LogFields.REASON to "duration",
            )
        }
    }

    fun updateWindowFromBitrate(bytesPerMs: Double) {
        if (bytesPerMs <= 0) return
        val computed = (bytesPerMs * windowDurationMs).toLong()
        effectiveWindowBytes = computed.coerceIn(MIN_WINDOW_BYTES, MAX_WINDOW_BYTES)
        log.debug(LogEvents.VIDEO_TEE_RESIZED) {
            mapOf(
                LogFields.CACHE_KEY to currentCacheKey,
                LogFields.BYTES to effectiveWindowBytes,
                LogFields.REASON to "bitrate",
                LogFields.MESSAGE to "${(bytesPerMs * 8).toLong()} bps estimated",
            )
        }
    }

    override fun open(dataSpec: DataSpec): Long {
        // Honor a user-supplied cacheKey end-to-end: the native cache key is the
        // resolved key (writes/reads/CacheProgress all agree), while the URL is
        // used only for fetching. Falls back to the URL when no key is set
        // (URL-keyed default). This is the key-alignment fix behind the V1.1
        // cache-progress bug - writes previously landed under the URL while JS
        // read under the resolved key.
        currentUrl = dataSpec.uri.toString()
        currentCacheKey = explicitCacheKey?.takeIf { it.isNotEmpty() } ?: currentUrl
        currentOffset = dataSpec.position
        readCount = 0
        cancelled = false

        val strategyInt = when (downloadMode) {
            VideoDownloadMode.FULL -> 1
            VideoDownloadMode.PROGRESSIVE -> 0
        }

        // The player reads through this session, and so learns the size from
        // it: a network-only session's size is its own, not the cache's.
        sessionPtr = createStreamingSessionNative(
            nativeCachePtr, currentCacheKey, currentUrl, strategyInt, cacheStrategy,
            streamOptions)
        totalSize = NativeBridge.sessionTotalSize(sessionPtr)

        if (dataSpec.length != C.LENGTH_UNSET.toLong()) {
            remainingBytes = dataSpec.length
        } else if (totalSize > 0) {
            remainingBytes = totalSize - currentOffset
        } else {
            remainingBytes = C.LENGTH_UNSET.toLong()
        }

        when (downloadMode) {
            VideoDownloadMode.FULL -> {
                // Use factory-level persistent background session for the full download
                factory?.ensureBackgroundSession(currentCacheKey, currentUrl, totalSize)

                // If seeking ahead of what's cached, start a second download from seek position
                if (currentOffset > 0 && totalSize > 0) {
                    val seekAlreadyCached = NativeBridge.hasRange(
                        nativeCachePtr, currentCacheKey, currentOffset,
                        min(currentOffset + SEEK_LOOKAHEAD_BYTES, totalSize)
                    )
                    if (!seekAlreadyCached) {
                        seekSessionPtr = createStreamingSessionNative(
                            nativeCachePtr, currentCacheKey, currentUrl, strategyInt, cacheStrategy,
                            streamOptions)
                        val seekEnd = totalSize
                        NativeBridge.sessionRequestRange(seekSessionPtr, currentOffset, seekEnd)
                        log.debug(LogEvents.VIDEO_SESSION_OPENED) {
                            mapOf(
                                LogFields.SESSION_ID to seekSessionPtr.toString(),
                                LogFields.DOWNLOAD_MODE to "full-seek-ahead",
                                LogFields.CACHE_KEY to currentCacheKey,
                                LogFields.FROM_BYTES to currentOffset,
                                LogFields.RANGE_LENGTH to (seekEnd - currentOffset),
                            )
                        }
                    }
                }

                requestedUpTo = if (totalSize > 0) totalSize else Long.MAX_VALUE
                log.debug(LogEvents.VIDEO_SESSION_OPENED) {
                    mapOf(
                        LogFields.SESSION_ID to sessionPtr.toString(),
                        LogFields.DOWNLOAD_MODE to "full",
                        LogFields.CACHE_KEY to currentCacheKey,
                        LogFields.TOTAL_BYTES to totalSize,
                        LogFields.FROM_BYTES to currentOffset,
                    )
                }
            }
            VideoDownloadMode.PROGRESSIVE -> {
                val windowEnd = if (totalSize > 0) {
                    min(currentOffset + effectiveWindowBytes, totalSize)
                } else {
                    currentOffset + effectiveWindowBytes
                }
                log.debug(LogEvents.VIDEO_SESSION_OPENED) {
                    mapOf(
                        LogFields.SESSION_ID to sessionPtr.toString(),
                        LogFields.DOWNLOAD_MODE to "progressive",
                        LogFields.CACHE_KEY to currentCacheKey,
                        LogFields.TOTAL_BYTES to totalSize,
                        LogFields.FROM_BYTES to currentOffset,
                        LogFields.RANGE_LENGTH to (windowEnd - currentOffset),
                    )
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

    /**
     * Makes the open read fail with an [InterruptedIOException], from any thread. A read
     * already waiting for bytes fails once that wait ends: when they arrive, or after the
     * native wait's ten seconds.
     */
    fun cancel() {
        cancelled = true
    }

    override fun read(buffer: ByteArray, offset: Int, length: Int): Int {
        if (cancelled) throw InterruptedIOException("Read cancelled")
        if (remainingBytes == 0L) return C.RESULT_END_OF_INPUT
        if (!opened) return C.RESULT_END_OF_INPUT

        if (sessionPtr != 0L) {
            refreshTotalSizeIfNeeded()
        }
        if (remainingBytes == 0L) return C.RESULT_END_OF_INPUT

        if (downloadMode == VideoDownloadMode.PROGRESSIVE && sessionPtr != 0L) {
            maybeExtendWindow()
        }

        val toRead = if (remainingBytes > 0) {
            minOf(length.toLong(), remainingBytes).toInt()
        } else {
            length
        }

        val bytesRead: Int
        if (downloadMode == VideoDownloadMode.PROGRESSIVE) {
            var result: Int
            while (true) {
                result = NativeBridge.sessionReadBlocking(
                    nativeCachePtr, sessionPtr, currentOffset, buffer, offset, toRead
                )
                if (result > 0 || !opened) break
                if (cancelled) throw InterruptedIOException("Read cancelled")
                // One of these is a hiccup; a run of them is a visible stall,
                // which is why the reason distinguishes "waiting for bytes"
                // from "we stopped asking for them".
                log.debug(LogEvents.VIDEO_READ_STALLED) {
                    mapOf(
                        LogFields.CACHE_KEY to currentCacheKey,
                        LogFields.FROM_BYTES to currentOffset,
                        LogFields.SESSION_ID to sessionPtr.toString(),
                        LogFields.REASON to
                            if (downloadsPaused) "downloads-paused" else "awaiting-bytes",
                    )
                }
                refreshTotalSizeIfNeeded()
                maybeExtendWindow()
            }
            if (!opened) return C.RESULT_END_OF_INPUT
            bytesRead = result
        } else {
            var result = NativeBridge.sessionReadBlocking(
                nativeCachePtr, sessionPtr, currentOffset, buffer, offset, toRead
            )
            if (result <= 0 && remainingBytes == C.LENGTH_UNSET.toLong()) {
                refreshTotalSizeIfNeeded()
                if (remainingBytes == 0L) return C.RESULT_END_OF_INPUT
                if (remainingBytes > 0) {
                    val retryRead = minOf(length.toLong(), remainingBytes).toInt()
                    result = NativeBridge.sessionReadBlocking(
                        nativeCachePtr, sessionPtr, currentOffset, buffer, offset, retryRead
                    )
                }
            }
            bytesRead = result
        }

        if (bytesRead <= 0 && cancelled) throw InterruptedIOException("Read cancelled")
        if (bytesRead <= 0) {
            // Ending with bytes still owed is a truncated stream, not an end -
            // the player will simply stop, so the distinction is the whole
            // diagnostic value here.
            if (remainingBytes > 0) {
                log.debug(LogEvents.VIDEO_READ_STALLED) {
                    mapOf(
                        LogFields.CACHE_KEY to currentCacheKey,
                        LogFields.FROM_BYTES to currentOffset,
                        LogFields.SESSION_ID to sessionPtr.toString(),
                        LogFields.REASON to "eof-before-end",
                        LogFields.BYTES to remainingBytes,
                    )
                }
            } else {
                log.trace(LogEvents.VIDEO_READ_PROGRESS) {
                    mapOf(
                        LogFields.CACHE_KEY to currentCacheKey,
                        LogFields.FROM_BYTES to currentOffset,
                        LogFields.BYTES to 0L,
                        LogFields.REASON to "eof",
                    )
                }
            }
            return C.RESULT_END_OF_INPUT
        }

        currentOffset += bytesRead
        if (remainingBytes > 0) remainingBytes -= bytesRead
        bytesTransferred(bytesRead)

        readCount++
        // Sampled as well as trace-gated: this loop runs thousands of times per
        // file, and every hundredth read is enough to see the shape of it.
        if (readCount % 100 == 1) {
            log.trace(LogEvents.VIDEO_READ_PROGRESS) {
                mapOf(
                    LogFields.CACHE_KEY to currentCacheKey,
                    LogFields.FROM_BYTES to currentOffset,
                    LogFields.BYTES to bytesRead.toLong(),
                    LogFields.COUNT to readCount,
                    LogFields.SESSION_ID to sessionPtr.toString(),
                )
            }
        }

        return bytesRead
    }

    private fun refreshTotalSizeIfNeeded() {
        if (totalSize <= 0) {
            val ts = NativeBridge.sessionTotalSize(sessionPtr)
            if (ts > 0) {
                totalSize = ts
                if (remainingBytes == C.LENGTH_UNSET.toLong()) {
                    remainingBytes = totalSize - currentOffset
                }
                log.debug(LogEvents.VIDEO_PROBE_RESOLVED) {
                    mapOf(
                        LogFields.CACHE_KEY to currentCacheKey,
                        LogFields.TOTAL_BYTES to totalSize,
                        LogFields.FROM_BYTES to currentOffset,
                    )
                }
                // Now that we know the total size, update the background session range
                factory?.let { f ->
                    if (downloadMode == VideoDownloadMode.FULL && f.bgTotalSize <= 0) {
                        f.ensureBackgroundSession(currentCacheKey, currentUrl, totalSize)
                    }
                }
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
                log.trace(LogEvents.VIDEO_WINDOW_EXTENDED) {
                    mapOf(
                        LogFields.SESSION_ID to sessionPtr.toString(),
                        LogFields.FROM_BYTES to requestedUpTo,
                        LogFields.RANGE_LENGTH to (newEnd - requestedUpTo),
                        LogFields.CACHE_KEY to currentCacheKey,
                    )
                }
                NativeBridge.sessionRequestRange(sessionPtr, requestedUpTo, newEnd)
                requestedUpTo = newEnd
            }
        }
    }

    override fun getUri(): Uri? = if (currentCacheKey.isNotEmpty()) Uri.parse(currentCacheKey) else null

    override fun close() {
        log.debug(LogEvents.VIDEO_SESSION_CLOSED) {
            mapOf(
                LogFields.SESSION_ID to sessionPtr.toString(),
                LogFields.CACHE_KEY to currentCacheKey,
                LogFields.BYTES to currentOffset,
                LogFields.COUNT to readCount,
            )
        }
        if (opened) {
            opened = false
            transferEnded()
        }

        // Clean up seek session (temporary per-seek download)
        if (seekSessionPtr != 0L) {
            NativeBridge.sessionPlayerIdle(seekSessionPtr)
            NativeBridge.destroySession(seekSessionPtr)
            seekSessionPtr = 0L
        }

        // Clean up read session but NOT the background full-download session
        if (sessionPtr != 0L) {
            NativeBridge.sessionPlayerIdle(sessionPtr)
            NativeBridge.destroySession(sessionPtr)
            sessionPtr = 0L
        }

        currentCacheKey = ""
        currentUrl = ""
        currentOffset = 0L
        remainingBytes = C.LENGTH_UNSET.toLong()
        readCount = 0
        requestedUpTo = 0L
        totalSize = 0L
    }

    companion object {
        // Default sliding fetch-ahead window when no per-session fetchAheadSeconds
        // is set. Unified to 10s across all platforms (web/C++/iOS).
        const val WINDOW_DURATION_MS = 10_000L
        const val DEFAULT_WINDOW_BYTES = 5L * 1024 * 1024
        const val MIN_WINDOW_BYTES = 2L * 1024 * 1024
        const val MAX_WINDOW_BYTES = 50L * 1024 * 1024
        private const val MIN_LOOKAHEAD_BYTES = 512L * 1024
        private const val SEEK_LOOKAHEAD_BYTES = 256L * 1024
    }
}
