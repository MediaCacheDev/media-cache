package dev.mediacache

interface EventCallback {
    fun onEvent(type: Int, cacheKey: String, sizeBytes: Long, percent: Double)
}

/**
 * Extended event callback used by per-key listeners (`onEventForCacheKey`).
 * Carries `bytesReceived` and `totalBytes` so subscribers built on top -
 * notably the [Handle] facade - can render byte-level progress without
 * a second native round-trip.
 *
 * `bytesReceived` is the running byte count for `DownloadProgress`
 * events (and 0 on others). `totalBytes` is the resolved Content-Length;
 * 0 means unknown (chunked transfer / server omitted Content-Length).
 */
interface KeyedEventCallback {
    fun onEvent(
        type: Int,
        cacheKey: String,
        sizeBytes: Long,
        percent: Double,
        bytesReceived: Long,
        totalBytes: Long
    )

    /**
     * The same event with the descriptive fields the core also carries:
     * `reason` (the failure discriminant on the negative-cache types, the
     * eviction cause on `ENTRY_EVICTED`, and null wherever the core left it
     * empty), plus the negative-cache trio.
     *
     * This is the overload the native side actually calls. It defaults to the
     * six-argument form so the many subscribers that only want progress bytes
     * - [Handle], and anything outside this repo implementing the interface -
     * need no change; the bridges that marshal events on to Dart / JS override
     * it instead. Widening the six-argument signature in place would have been
     * simpler to read but is a breaking change to published API.
     *
     * `httpStatus` is 0 for a transport failure (no response to read a status
     * from) and `suppressUntil` is 0 while a failure is still only being
     * counted towards its status's `after` threshold.
     */
    fun onEvent(
        type: Int,
        cacheKey: String,
        sizeBytes: Long,
        percent: Double,
        bytesReceived: Long,
        totalBytes: Long,
        reason: String?,
        httpStatus: Int,
        consecutiveFailures: Int,
        suppressUntil: Long
    ) {
        onEvent(type, cacheKey, sizeBytes, percent, bytesReceived, totalBytes)
    }
}

/**
 * Per-key event callback that additionally carries the merged cached byte
 * `ranges` in the payload (flattened `[start0, end0, start1, end1, …]`), so a
 * buffer bar can render straight from the event with no `getBufferedRanges`
 * round-trip. Populated only on `CACHE_PROGRESS` subscriptions that opted in
 * via `wantsRanges` (see [NativeBridge.onEventForCacheKeyRanges]); empty otherwise.
 * Mirrors the iOS `MCCacheEvent.ranges` field and the web `cacheProgress`
 * `ranges` payload.
 */
interface KeyedRangeEventCallback {
    fun onEvent(
        type: Int,
        cacheKey: String,
        sizeBytes: Long,
        percent: Double,
        bytesReceived: Long,
        totalBytes: Long,
        ranges: LongArray
    )
}

object NativeBridge {
    init { System.loadLibrary("mediacache_jni") }

    // Lifecycle
    /**
     * Create a native cache from a single JSON config document (the canonical
     * config shape parsed by the shared C++ `parseMediaCacheConfigJson`). The
     * Kotlin bridge serialises [CacheConfig]'s plain-data + factory fields into
     * [configJson]; the params below carry the things JSON can't express and are
     * injected native-side after parsing:
     *   - [httpExecutor]              the OkHttp executor (platform HTTP).
     *   - [connectivityPtr]          a `ConnectivityObserver*` (0 = none).
     *   - [customEvictionPolicyPtr]  an in-process `shared_ptr<IEvictionPolicy>*`
     *                                override (0 = use the JSON's built-in). When
     *                                non-zero, the JSON omits the eviction keys.
     *   - [cachePluginPtrs]          in-process `shared_ptr<CachePlugin>*` handles
     *                                (ownership transfers to native; 0 skipped).
     *   - [resolver]                 a [SignedUrlResolver] callback (null = none).
     *   - [logCallback]              a [LogCallback] the core hands records to.
     *                                Null routes them to logcat instead, which
     *                                is the default for a host that installs no
     *                                logger. Passed at construction rather than
     *                                registered afterwards so that records from
     *                                construction itself - including a rejected
     *                                config - have somewhere to go.
     *   - [forwardTrace]             whether trace records cross the bridge.
     * Returns 0 if [configJson] is not a parseable object.
     */
    external fun createCacheFromJson(
        configJson: String,
        httpExecutor: Any,
        connectivityPtr: Long,
        customEvictionPolicyPtr: Long,
        cachePluginPtrs: LongArray,
        resolver: Any?,
        logCallback: LogCallback?,
        forwardTrace: Boolean
    ): Long

    /**
     * Receives one structured record from the C++ core.
     *
     * Separate from [MediaCacheLogger] because JNI needs a stable method
     * signature and an int level: the enum lookup and the public contract stay
     * on the Kotlin side of this boundary.
     *
     * Called on arbitrary native threads - download workers, the index flusher,
     * eviction, sync - never on the main thread.
     */
    public fun interface LogCallback {
        public fun onLog(level: Int, event: String, context: Map<String, Any?>)
    }
    external fun destroyCache(ptr: Long)

    external fun flushIndex(ptr: Long)

    // Sweep & Activity
    external fun markActive(ptr: Long)
    // deviceFreeBytes < 0 = "measure it yourself" via the native provider.
    external fun checkStoragePressure(ptr: Long, deviceFreeBytes: Long, signalled: Boolean): Long
    external fun runProactiveSweep(ptr: Long): Int
    external fun runIdleSweep(ptr: Long): Int
    external fun runBackgroundSweep(ptr: Long): Int

    // Pin / Unpin
    external fun pin(ptr: Long, cacheKey: String)
    external fun unpin(ptr: Long, cacheKey: String)
    external fun setVideoEvictionMode(ptr: Long, cacheKey: String, mode: String): Boolean
    external fun listChunksJSON(ptr: Long, cacheKey: String): String

    // Connectivity
    external fun createConnectivityObserver(): Long
    external fun destroyConnectivityObserver(ptr: Long)
    external fun setOnline(observerPtr: Long, online: Boolean)

    // Data path
    /** Blocking read of what the cache holds for [cacheKey]; never a network-only session's bytes. */
    external fun readBlocking(ptr: Long, cacheKey: String, offset: Long,
                              buffer: ByteArray, bufferOffset: Int, length: Int): Int
    external fun getTotalSize(ptr: Long, cacheKey: String): Long

    // Zero-copy mmap
    external fun mapFile(ptr: Long, cacheKey: String): Long
    external fun getMapBuffer(handle: Long): java.nio.ByteBuffer?
    external fun unmapFile(handle: Long)
    external fun requestRange(ptr: Long, cacheKey: String, fromBytes: Long, toBytes: Long)
    external fun hasRange(ptr: Long, cacheKey: String, fromBytes: Long, toBytes: Long): Boolean

    // Cache strategies. A strategy crosses as its type name plus its options as
    // a JSON object of scalars; a null type leaves the choice to the entry's
    // stored type, then the cache level.
    /** The cache-level strategy's type, as the core resolved it. */
    external fun getStrategy(ptr: Long): String
    external fun isKnownStrategyType(type: String): Boolean

    // Streaming sessions (strategy-aware)
    external fun createSession(ptr: Long, cacheKey: String, url: String, downloadMode: Int, cacheStrategy: String? = null): Long

    /**
     * Streaming session with the full per-request option bundle - makes the
     * streamed video a first-class cache entry honouring the same options as
     * [get] (ttl/tags/headers/credentials/priority/retry/resolveSignedUrl),
     * plus the per-call video shape ([videoStorageMode] / [videoEvictionMode] /
     * [chunkSizeBytes]; null/0 = inherit the cache-level setting).
     */
    external fun createSessionOpts(
        ptr: Long, cacheKey: String, url: String, downloadMode: Int,
        strategy: String?, strategyConfigJson: String?, ttl: Long,
        optionsCacheKey: String?, ignoreServerHeaders: Int,
        tags: Array<String>, headerKeys: Array<String>, headerValues: Array<String>,
        resolver: Any?,
        pinned: Int, includeQueryString: Int,
        retryConfigJson: String?, priority: Int,
        credentials: String?, version: String?,
        videoEvictionMode: String?,
        prefetchBytes: Long, prefetchSeconds: Long,
        videoStorageMode: String?,
        chunkSizeBytes: Long,
        fetchAheadSeconds: Long,
        connectTimeoutMs: Long = 0,
        stallTimeoutMs: Long = 0,
        maxInMemoryBodyBytes: Long = 0,
    ): Long
    // Detached feed-warm - registers the entry + warms the head, no handle.
    external fun prefetchStream(
        ptr: Long, cacheKey: String, url: String,
        strategy: String?, strategyConfigJson: String?, ttl: Long,
        optionsCacheKey: String?, ignoreServerHeaders: Int,
        tags: Array<String>, headerKeys: Array<String>, headerValues: Array<String>,
        resolver: Any?,
        pinned: Int, includeQueryString: Int,
        retryConfigJson: String?, priority: Int,
        credentials: String?, version: String?,
        videoEvictionMode: String?,
        prefetchBytes: Long, prefetchSeconds: Long,
        videoStorageMode: String?,
        chunkSizeBytes: Long,
        fetchAheadSeconds: Long,
        variantPreference: Int, maxBitrate: Long,
        connectTimeoutMs: Long = 0,
        stallTimeoutMs: Long = 0,
        maxInMemoryBodyBytes: Long = 0,
    )
    external fun destroySession(sessionPtr: Long)
    /**
     * A player's blocking read of what its session streams: a network-only
     * session's bytes come from its memory buffer, any other's from the cache.
     */
    external fun sessionReadBlocking(ptr: Long, sessionPtr: Long, offset: Long,
                                     buffer: ByteArray, bufferOffset: Int, length: Int): Int
    /** The session's resource size, -1 while unknown. */
    external fun sessionTotalSize(sessionPtr: Long): Long
    external fun sessionRequestRange(sessionPtr: Long, fromBytes: Long, toBytes: Long)
    external fun sessionPlayerIdle(sessionPtr: Long)
    /**
     * Abort a session's in-flight downloads (cancels the key's active fetch and
     * clears its in-flight registration). Unlike [sessionPlayerIdle] - which is a
     * no-op in FULL mode so a paused player keeps buffering in the background -
     * this is teardown: it stops the download so the bytes stop being eviction-
     * protected. Call before [destroySession] when a session is being retired
     * (e.g. the persistent FULL background session).
     */
    external fun sessionAbort(sessionPtr: Long)

    // Query
    external fun getBufferedRanges(ptr: Long, cacheKey: String): LongArray
    external fun getCachedBytes(ptr: Long, cacheKey: String): Long
    external fun isComplete(ptr: Long, cacheKey: String, totalSize: Long): Boolean
    external fun deleteCacheKey(ptr: Long, cacheKey: String)
    external fun deleteAll(ptr: Long)
    external fun getIndexJSON(ptr: Long): String
    external fun getEntryJSON(ptr: Long, cacheKey: String): String?

    // Downloads
    external fun enqueueDownload(ptr: Long, cacheKey: String, url: String,
                                  fromBytes: Long, toBytes: Long, priority: Int)
    external fun cancelDownload(ptr: Long, cacheKey: String)
    /**
     * Withdraw one caller's interest in `cacheKey` and stop the download only if
     * nobody else is waiting on it. `requestId` is the id that caller's `get`
     * carried; `0`, or an unknown id with nothing else registered, behaves as
     * [cancelDownload].
     */
    external fun cancelDownloadRequest(ptr: Long, cacheKey: String, requestId: Long)
    external fun cancelAllDownloads(ptr: Long)

    /**
     * Reprioritize an in-flight download. Maps to
     * `MediaCache::setPriority` on the C++ side - re-orders the request
     * inside the priority queue so a higher-priority caller can jump
     * ahead. No-op if the key has no in-flight download.
     */
    external fun setPriority(ptr: Long, cacheKey: String, priority: Int)

    /**
     * Subscription-driven producer cadence (design §10). `kind` 0=download,
     * 1=cache; `cacheKey` is the cache key or `"*"` for a global floor; `intervalMs`
     * / `minBytes` are the resolved values (`-1` inherits the configured
     * default). The JS/Kotlin layer computes the min across live subscribers.
     */
    external fun setProgressCadence(ptr: Long, kind: Int, cacheKey: String, intervalMs: Int, minBytes: Long)
    external fun clearProgressCadence(ptr: Long, kind: Int, cacheKey: String)

    // Stats / Metrics
    external fun getStatsJSON(ptr: Long): String
    /** Cache-level fetch-ahead default (`VideoPrefetchDefaults.bufferAheadMs`, ms). 0/unset → use 10s. */
    external fun getVideoBufferAheadMs(ptr: Long): Long
    external fun getMetricsJSON(ptr: Long): String
    external fun resetMetrics(ptr: Long)

    // Negative cache (docs/negative-caching-design.md)
    /** The failure record for a URL or key as JSON; `null` when none is held. */
    external fun getFailureJSON(ptr: Long, urlOrCacheKey: String): String?
    external fun clearFailure(ptr: Long, urlOrCacheKey: String): Boolean
    external fun clearFailures(ptr: Long): Int

    // Main API
    external fun get(
        ptr: Long, url: String,
        strategy: String?, strategyConfigJson: String?, ttl: Long,
        cacheKey: String?, ignoreServerHeaders: Int,
        tags: Array<String>, headerKeys: Array<String>, headerValues: Array<String>,
        resolver: Any?,
        pinned: Int,
        includeQueryString: Int,
        retryConfigJson: String?,
        priority: Int,
        fromBytes: Long,
        toBytes: Long,
        fromSeconds: Double,
        toSeconds: Double,
        version: String?,
        /**
         * Opaque per-call identity for subscriber-aware cancellation; `0` = none.
         * See `MediaCache.get` and [cancelDownloadRequest].
         */
        requestId: Long,
        /**
         * Per-request negative cache override (JSON), sparse-merged over the
         * cache policy. `null` = use the cache policy.
         */
        negativeCacheJson: String?,
        /** Transport timeouts in ms; `0` = inherit the cache-level value. */
        connectTimeoutMs: Long = 0,
        stallTimeoutMs: Long = 0,
        /** Cap on a body held in memory, in bytes; `0` = inherit the cache-level value. */
        maxInMemoryBodyBytes: Long = 0,
    ): String

    /**
     * Copy a network-only body out of native memory and free it. [handle] is
     * the `bodyHandle` of a [get] result; take each one exactly once, or the
     * body leaks.
     */
    external fun takeBody(handle: Long): ByteArray?
    external fun has(ptr: Long, cacheKey: String): Boolean

    /**
     * Insert a fully-formed blob (no fetch). Mirrors `MediaCache::put` in
     * libmediacache and `MediaCache.put` on every other binding. URL-less
     * puts (`url == null`) require [cacheKey] - the JNI returns `null`
     * otherwise. The persistable subset of options is stored on the entry
     * as request defaults and replayed by the 3-tier resolver on later
     * refetches.
     */
    external fun put(
        ptr: Long, url: String?, data: ByteArray?, ttl: Long,
        cacheKey: String?, ignoreServerHeaders: Int,
        tags: Array<String>, headerKeys: Array<String>, headerValues: Array<String>,
        pinned: Int, includeQueryString: Int,
        retryConfigJson: String?,
        strategy: String?, strategyConfigJson: String?, priority: Int,
        credentials: String?, naming: String?, filename: String?, version: String?
    ): String?

    /**
     * Variant of [put] that adopts an existing on-disk file. The native side
     * either renames the file into the cache (`move = true`, atomic when the
     * source and cache live on the same filesystem; copy + unlink fallback
     * across filesystems) or copies it (`move = false`, default).
     *
     * `srcPath` MUST be an absolute path to a regular file outside of the
     * cache's storage tree. Default storage filename is the basename of
     * `srcPath` unless [filename] is set.
     */
    external fun putFromPath(
        ptr: Long, url: String?, srcPath: String, move: Boolean, ttl: Long,
        cacheKey: String?, ignoreServerHeaders: Int,
        tags: Array<String>, headerKeys: Array<String>, headerValues: Array<String>,
        pinned: Int, includeQueryString: Int,
        retryConfigJson: String?,
        strategy: String?, strategyConfigJson: String?, priority: Int,
        credentials: String?, naming: String?, filename: String?, version: String?
    ): String?

    /** `soft = true` keeps the bytes and marks the entry expired instead of deleting it. */
    external fun invalidate(ptr: Long, cacheKey: String, soft: Boolean = false)
    external fun invalidateMany(ptr: Long, cacheKeys: Array<String>, soft: Boolean = false): Int
    external fun invalidateByTag(ptr: Long, tag: String, soft: Boolean = false): Int

    /**
     * Fetch the most recent version of a cached entry now; blocks until the
     * fetch settles. Returns JSON: `status` (`updated` | `not-modified` |
     * `failed` | `unsupported`), `cacheKey`, `sizeBytes`, `uri`, and `error` /
     * `errorCode` / `reason` when they apply.
     */
    external fun revalidate(ptr: Long, cacheKey: String, force: Boolean): String
    /** `removeOrphans` is three-state: negative inherits the cache's config. */
    external fun syncCache(ptr: Long, removeOrphans: Int): String

    // Events
    external fun onEvent(ptr: Long, eventType: Int, callback: EventCallback): Int

    /**
     * Cache-level subscription that receives the *full* event shape -
     * including `bytesReceived` / `totalBytes` for `downloadProgress`.
     * Functionally equivalent to [onEvent] (single hash lookup; no
     * per-key fan-out), but reuses the [KeyedEventCallback] payload so
     * downstream code (notably the React Native bridge and [Handle]
     * facade) doesn't need a parallel cache-level path.
     */
    external fun onEventKeyed(ptr: Long, eventType: Int, callback: KeyedEventCallback): Int

    external fun removeEvent(ptr: Long, listenerId: Int)

    /**
     * Per-key event subscription. Backed by the C++ `EventEmitter`'s
     * `Map<type, Map<key, listeners>>` index - emit fan-out is a single
     * hash lookup, no key comparison runs in the hot path. Returns a
     * listener id that maps to the same `removeEvent` table as `onEvent`.
     */
    external fun onEventForCacheKey(
        ptr: Long,
        cacheKey: String,
        eventType: Int,
        callback: KeyedEventCallback
    ): Int

    /**
     * Per-key subscription that also delivers the merged cached byte `ranges`
     * in the payload (see [KeyedRangeEventCallback]). When [wantsRanges] is
     * true the native side attaches the current range list to every emit (gated
     * at the C++ `EventEmitter` so ranges are only materialised for opted-in
     * keys); when false `ranges` is always empty. Used by [MediaCache.onCacheProgress]
     * to drive a buffer bar without a `getBufferedRanges` round-trip. Returns a
     * listener id that maps to the same `removeEvent` table as [onEventForCacheKey].
     */
    external fun onEventForCacheKeyRanges(
        ptr: Long,
        cacheKey: String,
        eventType: Int,
        wantsRanges: Boolean,
        callback: KeyedRangeEventCallback
    ): Int

    /**
     * Producer-side gate: returns `true` when at least one cache-level
     * OR per-key listener is registered for `(eventType, key)`. Lets host
     * code skip building expensive event payloads when nobody is watching.
     */
    external fun hasListenersForCacheKey(ptr: Long, cacheKey: String, eventType: Int): Boolean

    /**
     * Resolve the cache key for `(url, options)` *without* dispatching a
     * fetch. `cacheKey` (when non-null) wins; otherwise the URL is
     * normalised, honouring `includeQueryString` (`-1` = inherit cache
     * default, `0` = false, `1` = true). Used by [Handle] to subscribe to
     * per-key events before calling `get()`.
     */
    external fun resolveCacheKey(
        ptr: Long,
        url: String,
        cacheKey: String?,
        includeQueryString: Int
    ): String

    // Tee buffer
    external fun computeTeeCapacity(totalSize: Long, durationMs: Double): Long
    external fun resizeTee(ptr: Long, cacheKey: String, capacity: Long)

    // OkHttp platform HTTP
    external fun createOkHttpPlatformHttp(httpExecutor: Any): Long
    external fun destroyOkHttpPlatformHttp(ptr: Long)

    // Custom eviction policy
    external fun createCustomEvictionPolicy(rawPtr: Long): Long
    external fun destroyCustomEvictionPolicy(handle: Long)

    // Eviction policy factory registry
    external fun createEvictionPolicyFromFactory(typeName: String): Long
    external fun createEvictionPolicyFromFactory(typeName: String, configJson: String): Long
    external fun hasEvictionPolicyFactory(typeName: String): Boolean

    // Cache plugin factory registry - mirrors the eviction policy surface.
    // Plugin instances are constructed in C++ via the user's registered
    // factory; nothing about per-hook execution crosses the JNI bridge.
    external fun createCachePluginFromFactory(typeName: String): Long
    external fun createCachePluginFromFactory(typeName: String, configJson: String): Long
    external fun hasCachePluginFactory(typeName: String): Boolean
    // Dispose a handle that was never consumed by createCacheFromJson().
    external fun destroyCachePluginHandle(handle: Long)

    // ── Composite members (one cache entry, many parts) ────────────────
    external fun compositeWriteMember(
        ptr: Long, parentCacheKey: String, memberId: String, data: ByteArray, ttlSec: Long
    )
    external fun compositeReadMember(ptr: Long, parentCacheKey: String, memberId: String): ByteArray?
    external fun compositeHasMember(ptr: Long, parentCacheKey: String, memberId: String): Boolean
    /** JSON array of `{id, offset, len, present}`. */
    external fun compositeListMembers(ptr: Long, parentCacheKey: String): String
    external fun compositeEvictMember(ptr: Long, parentCacheKey: String, memberId: String)
    external fun compositeByteRangeMemberId(url: String, fromBytes: Long, toBytes: Long): String

    // ── Composite Layer-1 offset chunks (opt-in byte read/write) ───────────
    external fun compositeWriteChunk(ptr: Long, cacheKey: String, offset: Long, data: ByteArray)
    /** Non-blocking present-or-null read of `[offset, offset+length)`. */
    external fun compositeReadChunk(ptr: Long, cacheKey: String, offset: Long, length: Long): ByteArray?
    /** Flat `[start0, end0, start1, end1, …]` of cached byte ranges. */
    external fun compositeGetRanges(ptr: Long, cacheKey: String): LongArray
    external fun compositeEvictChunk(ptr: Long, cacheKey: String, offset: Long, length: Long)

    // ── VideoMemberStore (per-video) ───────────────────────────────────
    // `resolver` is a [SignedUrlResolver] (or null to inherit the cache-level
    // resolver). Returns an opaque native handle; release with
    // [destroyVideoMemberStore] BEFORE destroying the owning cache.
    external fun createVideoMemberStore(
        ptr: Long, strategy: String?, resolver: Any?,
        manifestTtl: Long, segmentTtl: Long, keyTtl: Long,
        headerKeys: Array<String>, headerValues: Array<String>,
        includeQueryString: Int, cacheKey: String?, videoEvictionMode: String?, chunkSizeBytes: Long,
        format: String?, ttl: Long, tags: Array<String>, pinned: Int,
        priority: Int, credentials: String?, version: String?, ignoreServerHeaders: Int,
        retryConfigJson: String?,
        connectTimeoutMs: Long = 0,
        stallTimeoutMs: Long = 0,
    ): Long
    external fun destroyVideoMemberStore(storePtr: Long)
    external fun videoMemberNote(storePtr: Long, url: String, isManifest: Boolean)
    external fun videoMemberParentCacheKey(storePtr: Long): String
    external fun videoMemberId(storePtr: Long, url: String, fromBytes: Long, toBytes: Long): String
    external fun videoMemberRead(storePtr: Long, url: String, fromBytes: Long, toBytes: Long): ByteArray?
    external fun videoMemberWrite(
        storePtr: Long, url: String, data: ByteArray, kind: Int, fromBytes: Long, toBytes: Long
    )
    /** Returns null on a cache-only miss / network error. */
    external fun videoMemberFetchThrough(
        storePtr: Long, url: String, kind: Int, fromBytes: Long, toBytes: Long
    ): ByteArray?
    external fun videoMemberSignUrl(storePtr: Long, url: String, forceRefresh: Boolean): String
    external fun videoMemberInvalidateSignedUrl(storePtr: Long, url: String)

    /**
     * Warm a SECTION of an HLS/DASH video into [storePtr]'s composite entry.
     * Returns int[2] = {membersWarmed, membersFailed}.
     */
    external fun warmVideoSection(
        cachePtr: Long, storePtr: Long, url: String, fromSeconds: Double, toSeconds: Double,
        variantPreference: Int, maxBitrate: Long
    ): IntArray
}
