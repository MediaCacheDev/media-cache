package com.mediacache.flutter_media_cache

import android.os.Handler
import android.os.Looper
import android.util.Log
import io.flutter.embedding.engine.plugins.FlutterPlugin
import io.flutter.plugin.common.EventChannel
import io.flutter.plugin.common.MethodCall
import io.flutter.plugin.common.MethodChannel
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import com.mediacache.EventCallback
import com.mediacache.KeyedEventCallback
import com.mediacache.NativeBridge
import com.mediacache.OkHttpExecutor

class FlutterMediaCachePlugin : FlutterPlugin, MethodChannel.MethodCallHandler {

    private lateinit var methodChannel: MethodChannel
    private lateinit var eventChannel: EventChannel
    private var eventSink: EventChannel.EventSink? = null
    private val eventListeners = mutableMapOf<Int, Int>()

    // MethodChannel delivers every `onMethodCall` on the Flutter platform
    // thread. If we block that thread inside `NativeBridge.get(...)` while
    // the C++ core is downloading, K "parallel" `cache.get(url)` calls from
    // Dart get serialized behind the first — defeating the §P1.5g leader-
    // gate dedup semantics (followers see cacheHit because the leader has
    // already stored before the follower's main-thread slot even runs).
    //
    // We therefore dispatch blocking calls onto a background pool so K
    // concurrent get()s actually race inside the native layer the way
    // they do in the RN/JSI and Swift/GCD bindings. `result.success`/
    // `result.error` are posted back to the platform thread because Flutter
    // forbids invoking them from non-platform threads.
    private val work: ExecutorService = Executors.newCachedThreadPool()
    private val mainHandler = Handler(Looper.getMainLooper())

    private inline fun <T> runOffThread(
        result: MethodChannel.Result,
        crossinline block: () -> T,
    ) {
        work.execute {
            try {
                val value = block()
                mainHandler.post { result.success(value) }
            } catch (e: Exception) {
                Log.e(TAG, "Error in off-thread call: ${e.message}", e)
                mainHandler.post { result.error("NATIVE_ERROR", e.message, null) }
            }
        }
    }

    override fun onAttachedToEngine(binding: FlutterPlugin.FlutterPluginBinding) {
        methodChannel = MethodChannel(binding.binaryMessenger, "flutter_media_cache")
        methodChannel.setMethodCallHandler(this)

        eventChannel = EventChannel(binding.binaryMessenger, "flutter_media_cache/events")
        eventChannel.setStreamHandler(object : EventChannel.StreamHandler {
            override fun onListen(arguments: Any?, events: EventChannel.EventSink?) {
                eventSink = events
            }
            override fun onCancel(arguments: Any?) {
                eventSink = null
            }
        })
    }

    override fun onDetachedFromEngine(binding: FlutterPlugin.FlutterPluginBinding) {
        methodChannel.setMethodCallHandler(null)
        eventChannel.setStreamHandler(null)
        work.shutdown()
    }

    override fun onMethodCall(call: MethodCall, result: MethodChannel.Result) {
        try {
            when (call.method) {
                "create" -> handleCreate(call, result)
                "destroy" -> handleDestroy(call, result)
                "createConnectivityObserver" -> {
                    result.success(NativeBridge.createConnectivityObserver())
                }
                "destroyConnectivityObserver" -> {
                    NativeBridge.destroyConnectivityObserver(call.long("ptr"))
                    result.success(null)
                }
                "setOnline" -> {
                    NativeBridge.setOnline(call.long("ptr"), call.argument<Boolean>("online") ?: true)
                    result.success(null)
                }
                "get" -> handleGet(call, result)
                "put" -> handlePut(call, result)
                "putFromPath" -> handlePutFromPath(call, result)
                "has" -> {
                    result.success(NativeBridge.has(call.long("cachePtr"), call.string("key")))
                }
                "invalidate" -> {
                    NativeBridge.invalidate(call.long("cachePtr"), call.string("key"))
                    result.success(null)
                }
                "pin" -> {
                    val key = call.argument<String>("key") ?: return result.error("ARG", "key required", null)
                    NativeBridge.pin(call.long("cachePtr"), key)
                    result.success(null)
                }
                "unpin" -> {
                    val key = call.argument<String>("key") ?: return result.error("ARG", "key required", null)
                    NativeBridge.unpin(call.long("cachePtr"), key)
                    result.success(null)
                }
                "setEvictionGranularity" -> {
                    val key = call.argument<String>("key") ?: return result.error("ERR", "Missing key", null)
                    val granularity = call.argument<String>("granularity") ?: return result.error("ERR", "Missing granularity", null)
                    NativeBridge.setEvictionGranularity(call.long("cachePtr"), key, granularity)
                    result.success(null)
                }
                "listChunks" -> {
                    val key = call.argument<String>("key") ?: return result.error("ERR", "Missing key", null)
                    val json = NativeBridge.listChunksJSON(call.long("cachePtr"), key)
                    result.success(json)
                }
                "markActive" -> {
                    NativeBridge.markActive(call.long("cachePtr"))
                    result.success(null)
                }
                "cancelAllDownloads" -> {
                    NativeBridge.cancelAllDownloads(call.long("cachePtr"))
                    result.success(null)
                }
                "runProactiveSweep" -> {
                    result.success(NativeBridge.runProactiveSweep(call.long("cachePtr")))
                }
                "runIdleSweep" -> {
                    result.success(NativeBridge.runIdleSweep(call.long("cachePtr")))
                }
                "runBackgroundSweep" -> {
                    result.success(NativeBridge.runBackgroundSweep(call.long("cachePtr")))
                }
                "invalidateByTag" -> {
                    result.success(NativeBridge.invalidateByTag(call.long("cachePtr"), call.string("tag")))
                }
                "clear" -> {
                    NativeBridge.deleteAll(call.long("cachePtr"))
                    result.success(null)
                }
                "getStats" -> {
                    result.success(NativeBridge.getStatsJSON(call.long("cachePtr")))
                }
                "getMetrics" -> {
                    result.success(NativeBridge.getMetricsJSON(call.long("cachePtr")))
                }
                "resetMetrics" -> {
                    NativeBridge.resetMetrics(call.long("cachePtr"))
                    result.success(null)
                }
                "entryCount" -> {
                    val json = NativeBridge.getIndexJSON(call.long("cachePtr"))
                    val arr = org.json.JSONArray(json)
                    result.success(arr.length())
                }
                "listAll" -> {
                    result.success(NativeBridge.getIndexJSON(call.long("cachePtr")))
                }
                "getEntry" -> {
                    val json = NativeBridge.getEntryJSON(
                        call.long("cachePtr"),
                        call.argument<String>("key")!!
                    )
                    result.success(json)
                }
                "sync" -> {
                    val json = NativeBridge.syncCache(
                        call.long("cachePtr"),
                        call.argument<Boolean>("removeOrphans") ?: true
                    )
                    result.success(json)
                }
                "enqueueDownload" -> {
                    NativeBridge.enqueueDownload(
                        call.long("cachePtr"),
                        call.string("key"),
                        call.string("url"),
                        call.long("rangeStart"),
                        call.long("rangeEnd"),
                        call.argument<Int>("priority") ?: 1
                    )
                    result.success(null)
                }
                "cancelDownload" -> {
                    NativeBridge.cancelDownload(call.long("cachePtr"), call.string("key"))
                    result.success(null)
                }
                // Reprioritise an in-flight download. Args: cachePtr, key,
                // priority (0=high, 1=normal, 2=low, 3=background — same
                // mapping the rest of the cross-platform bindings use).
                // No-op when the key has no in-flight download
                // (engine-side guard).
                "setPriority" -> {
                    NativeBridge.setPriority(
                        call.long("cachePtr"),
                        call.string("key"),
                        call.argument<Int>("priority") ?: 1
                    )
                    result.success(null)
                }
                // Resolve the cache key for `(url, options)` *without*
                // dispatching a fetch. Lets `DownloadHandle` install per-
                // key listeners *before* `get()` so a fast cache-hit
                // can't fire events between the two calls.
                "resolveCacheKey" -> {
                    val resolved = NativeBridge.resolveCacheKey(
                        call.long("cachePtr"),
                        call.string("url"),
                        call.argument<String>("cacheKey"),
                        call.argument<Int>("includeQueryString") ?: -1
                    )
                    result.success(resolved)
                }
                "createSession" -> {
                    val sessionPtr = NativeBridge.createSession(
                        call.long("cachePtr"),
                        call.string("key"),
                        call.string("url"),
                        call.argument<Int>("downloadMode") ?: 0,
                        call.argument<Int>("cacheStrategy") ?: 0
                    )
                    result.success(sessionPtr)
                }
                "createSessionWithOptions" -> {
                    // Full per-request option bundle, serialized like get(). The
                    // wire `strategy` (from options) wins over `cacheStrategy`.
                    // Signed-URL resolution ran in Dart; resolved url passed here.
                    val includeQs = when (call.argument<Boolean>("includeQueryString")) {
                        null -> -1; true -> 1; false -> 0
                    }
                    val sessionPtr = NativeBridge.createSessionOpts(
                        call.long("cachePtr"),
                        call.string("key"),
                        call.string("url"),
                        call.argument<Int>("downloadMode") ?: 0,
                        call.argument<Int>("strategy") ?: (call.argument<Int>("cacheStrategy") ?: 0),
                        call.argument<Number>("ttl")?.toLong() ?: -1L,
                        call.argument<String>("cacheKey"),
                        call.argument<Int>("ignoreServerHeaders") ?: 0,
                        call.argument<List<String>>("tags")?.toTypedArray() ?: emptyArray(),
                        call.argument<List<String>>("headerKeys")?.toTypedArray() ?: emptyArray(),
                        call.argument<List<String>>("headerValues")?.toTypedArray() ?: emptyArray(),
                        null,
                        if (call.argument<Boolean>("pinned") == true) 1 else 0,
                        includeQs,
                        call.argument<String>("retryConfigJson"),
                        call.argument<Int>("priority") ?: -1,
                        null,
                        null,
                        call.argument<String>("evictionGranularity"),
                        call.argument<Number>("prefetchBytes")?.toLong() ?: 0L,
                        call.argument<Number>("prefetchSeconds")?.toLong() ?: 0L,
                        call.argument<String>("videoStorageMode"),
                        // Seconds — the C++ core converts to ms internally.
                        call.argument<Number>("fetchAheadSeconds")?.toLong() ?: 0L
                    )
                    result.success(sessionPtr)
                }
                "prefetchStream" -> {
                    // Detached feed-warm: registers the entry + warms the head,
                    // no session handle. Same option marshalling as
                    // createSessionWithOptions (minus the download mode).
                    val includeQs = when (call.argument<Boolean>("includeQueryString")) {
                        null -> -1; true -> 1; false -> 0
                    }
                    NativeBridge.prefetchStream(
                        call.long("cachePtr"),
                        call.string("key"),
                        call.string("url"),
                        call.argument<Int>("strategy") ?: 0,
                        call.argument<Number>("ttl")?.toLong() ?: -1L,
                        call.argument<String>("cacheKey"),
                        call.argument<Int>("ignoreServerHeaders") ?: 0,
                        call.argument<List<String>>("tags")?.toTypedArray() ?: emptyArray(),
                        call.argument<List<String>>("headerKeys")?.toTypedArray() ?: emptyArray(),
                        call.argument<List<String>>("headerValues")?.toTypedArray() ?: emptyArray(),
                        null,
                        if (call.argument<Boolean>("pinned") == true) 1 else 0,
                        includeQs,
                        call.argument<String>("retryConfigJson"),
                        call.argument<Int>("priority") ?: -1,
                        null,
                        null,
                        call.argument<String>("evictionGranularity"),
                        call.argument<Number>("bytes")?.toLong()
                            ?: call.argument<Number>("prefetchBytes")?.toLong() ?: 0L,
                        call.argument<Number>("seconds")?.toLong()
                            ?: call.argument<Number>("prefetchSeconds")?.toLong() ?: 0L,
                        call.argument<String>("videoStorageMode"),
                        // Seconds — the C++ core converts to ms internally.
                        call.argument<Number>("fetchAheadSeconds")?.toLong() ?: 0L
                    )
                    result.success(null)
                }
                "destroySession" -> {
                    NativeBridge.destroySession(call.long("sessionPtr"))
                    result.success(null)
                }
                "readBlocking" -> {
                    val cachePtr = call.long("cachePtr")
                    val key = call.string("key")
                    val offset = call.long("offset")
                    val length = call.argument<Int>("length") ?: 0
                    val buffer = ByteArray(length)
                    val bytesRead = NativeBridge.readBlocking(
                        cachePtr, key, offset, buffer, 0, length
                    )
                    if (bytesRead > 0) {
                        result.success(if (bytesRead == length) buffer else buffer.copyOfRange(0, bytesRead))
                    } else {
                        result.success(ByteArray(0))
                    }
                }
                "requestRange" -> {
                    NativeBridge.sessionRequestRange(
                        call.long("sessionPtr"),
                        call.long("start"),
                        call.long("end")
                    )
                    result.success(null)
                }
                "sessionPlayerIdle" -> {
                    NativeBridge.sessionPlayerIdle(call.long("sessionPtr"))
                    result.success(null)
                }
                "getTotalSize" -> {
                    result.success(NativeBridge.getTotalSize(call.long("cachePtr"), call.string("key")))
                }
                "getBufferedRanges" -> {
                    val ranges = NativeBridge.getBufferedRanges(call.long("cachePtr"), call.string("key"))
                    result.success(ranges.toList())
                }
                "onEvent" -> {
                    val cachePtr = call.long("cachePtr")
                    val eventType = call.argument<Int>("eventType") ?: 0
                    // Use the keyed-callback shape on every cache-level
                    // subscription so we can carry `bytesReceived` /
                    // `totalBytes` through to Dart without a parallel
                    // native path. Same JNI cost as the legacy
                    // `EventCallback`; the C++ side populates the extra
                    // fields zero-cost.
                    val id = NativeBridge.onEventKeyed(cachePtr, eventType, object : KeyedEventCallback {
                        override fun onEvent(
                            type: Int,
                            key: String,
                            sizeBytes: Long,
                            percent: Double,
                            bytesReceived: Long,
                            totalBytes: Long,
                        ) {
                            android.os.Handler(android.os.Looper.getMainLooper()).post {
                                eventSink?.success(mapOf(
                                    "cachePtr" to cachePtr,
                                    "type" to type,
                                    "key" to key,
                                    "sizeBytes" to sizeBytes,
                                    "percent" to percent,
                                    "bytesReceived" to bytesReceived,
                                    "totalBytes" to totalBytes,
                                ))
                            }
                        }
                    })
                    result.success(id)
                }
                "removeEvent" -> {
                    NativeBridge.removeEvent(
                        call.long("cachePtr"),
                        call.argument<Int>("listenerId") ?: 0
                    )
                    result.success(null)
                }

                // ── Composite Layer-2 members (control-plane + opt-in bytes) ──
                // Only the explicit read/write members carry bytes over the
                // channel; everything else is metadata. Routed through
                // NativeBridge directly (no Kotlin SDK wrapper needed).
                "compositeWriteMember" -> runOffThread(result) {
                    NativeBridge.compositeWriteMember(
                        call.long("cachePtr"), call.string("parentKey"),
                        call.string("memberId"),
                        call.argument<ByteArray>("data") ?: ByteArray(0),
                        call.long("ttlSec"))
                    null
                }
                "compositeReadMember" -> runOffThread(result) {
                    NativeBridge.compositeReadMember(
                        call.long("cachePtr"), call.string("parentKey"),
                        call.string("memberId"))
                }
                "compositeHasMember" -> {
                    result.success(NativeBridge.compositeHasMember(
                        call.long("cachePtr"), call.string("parentKey"),
                        call.string("memberId")))
                }
                "compositeListMembers" -> {
                    result.success(NativeBridge.compositeListMembers(
                        call.long("cachePtr"), call.string("parentKey")))
                }
                "compositeEvictMember" -> {
                    NativeBridge.compositeEvictMember(
                        call.long("cachePtr"), call.string("parentKey"),
                        call.string("memberId"))
                    result.success(null)
                }

                // ── Composite Layer-1 offset chunks (opt-in bytes) ──────────
                "compositeWriteChunk" -> runOffThread(result) {
                    NativeBridge.compositeWriteChunk(
                        call.long("cachePtr"), call.string("key"),
                        call.long("offset"),
                        call.argument<ByteArray>("data") ?: ByteArray(0))
                    null
                }
                "compositeReadChunk" -> runOffThread(result) {
                    NativeBridge.compositeReadChunk(
                        call.long("cachePtr"), call.string("key"),
                        call.long("offset"), call.long("length"))
                }
                "compositeGetRanges" -> {
                    result.success(NativeBridge.compositeGetRanges(
                        call.long("cachePtr"), call.string("key")).toList())
                }
                "compositeEvictChunk" -> {
                    NativeBridge.compositeEvictChunk(
                        call.long("cachePtr"), call.string("key"),
                        call.long("offset"), call.long("length"))
                    result.success(null)
                }

                // ── VideoMemberStore (per-video control-plane) ──────────────
                // Resolver is null here: the store inherits the cache-level
                // signed-URL resolver (per-store resolvers are an FFI/JSI-only
                // follow-up on the channel path).
                "createVideoMemberStore" -> {
                    val storePtr = NativeBridge.createVideoMemberStore(
                        call.long("cachePtr"),
                        call.argument<Int>("strategy") ?: 0,
                        null,
                        call.argument<Number>("manifestTtl")?.toLong() ?: -1L,
                        call.argument<Number>("segmentTtl")?.toLong() ?: -1L,
                        call.argument<Number>("keyTtl")?.toLong() ?: -1L,
                        call.argument<List<String>>("headerKeys")?.toTypedArray() ?: emptyArray(),
                        call.argument<List<String>>("headerValues")?.toTypedArray() ?: emptyArray(),
                        call.argument<Int>("includeQueryString") ?: 0,
                        call.argument<String>("storageMode"),
                        call.argument<Number>("segmentSize")?.toLong() ?: 0L,
                        call.argument<String>("format"),
                        call.argument<Number>("ttl")?.toLong() ?: -1L,
                        call.argument<List<String>>("tags")?.toTypedArray() ?: emptyArray(),
                        call.argument<Int>("pinned") ?: 0,
                        call.argument<Int>("priority") ?: -1,
                        call.argument<String>("credentials"),
                        call.argument<String>("version"),
                        call.argument<Int>("ignoreServerHeaders") ?: -1,
                        call.argument<String>("retryConfigJson"))
                    result.success(storePtr)
                }
                "destroyVideoMemberStore" -> {
                    NativeBridge.destroyVideoMemberStore(call.long("storePtr"))
                    result.success(null)
                }
                "videoMemberNote" -> {
                    NativeBridge.videoMemberNote(
                        call.long("storePtr"), call.string("url"),
                        call.argument<Boolean>("isManifest") == true)
                    result.success(null)
                }
                "videoMemberParentKey" -> {
                    result.success(NativeBridge.videoMemberParentKey(call.long("storePtr")))
                }
                "videoMemberId" -> {
                    result.success(NativeBridge.videoMemberId(
                        call.long("storePtr"), call.string("url"),
                        call.long("rangeStart"), call.long("rangeEnd")))
                }
                "videoMemberRead" -> runOffThread(result) {
                    NativeBridge.videoMemberRead(
                        call.long("storePtr"), call.string("url"),
                        call.long("rangeStart"), call.long("rangeEnd"))
                }
                "videoMemberWrite" -> runOffThread(result) {
                    NativeBridge.videoMemberWrite(
                        call.long("storePtr"), call.string("url"),
                        call.argument<ByteArray>("data") ?: ByteArray(0),
                        call.argument<Int>("kind") ?: 1,
                        call.long("rangeStart"), call.long("rangeEnd"))
                    null
                }
                "videoMemberFetchThrough" -> runOffThread(result) {
                    NativeBridge.videoMemberFetchThrough(
                        call.long("storePtr"), call.string("url"),
                        call.argument<Int>("kind") ?: 1,
                        call.long("rangeStart"), call.long("rangeEnd"))
                }
                "videoMemberSignUrl" -> runOffThread(result) {
                    NativeBridge.videoMemberSignUrl(
                        call.long("storePtr"), call.string("url"),
                        call.argument<Boolean>("forceRefresh") == true)
                }
                "videoMemberInvalidateSignedUrl" -> {
                    NativeBridge.videoMemberInvalidateSignedUrl(
                        call.long("storePtr"), call.string("url"))
                    result.success(null)
                }
                // Warm a SECTION of an HLS/DASH video into the store's composite
                // entry. Runs off-thread (network); bytes never cross the channel.
                "warmVideoSection" -> runOffThread(result) {
                    val r = NativeBridge.warmVideoSection(
                        call.long("cachePtr"), call.long("storePtr"),
                        call.string("manifestUrl"),
                        call.argument<Number>("fromSec")?.toDouble() ?: -1.0,
                        call.argument<Number>("toSec")?.toDouble() ?: -1.0,
                        call.argument<Number>("variantPreference")?.toInt() ?: 0,
                        call.argument<Number>("maxBitrate")?.toLong() ?: -1L)
                    mapOf(
                        "membersWarmed" to r.getOrElse(0) { 0 },
                        "membersFailed" to r.getOrElse(1) { 0 },
                    )
                }
                else -> result.notImplemented()
            }
        } catch (e: Exception) {
            Log.e(TAG, "Error handling ${call.method}: ${e.message}", e)
            result.error("NATIVE_ERROR", e.message, null)
        }
    }

    private fun handleCreate(call: MethodCall, result: MethodChannel.Result) {
        val basePath = call.string("basePath")
        val maxSizeBytes = call.long("maxSizeBytes")
        val defaultStrategy = call.argument<Int>("defaultStrategy") ?: 0
        val defaultTTL = call.argument<Number>("defaultTTL")?.toLong() ?: -1L
        val maxConcurrentDownloads = call.argument<Int>("maxConcurrentDownloads") ?: 0
        val cleanupIntervalMs = call.long("cleanupIntervalMs")
        val debug = call.argument<Int>("debug") ?: 0
        val ignoreServerHeaders = call.argument<Int>("configIgnoreServerHeaders") ?: 0
        val retryConfigJson = call.argument<String>("retryConfigJson")
        // Create a connectivity observer whenever retry may wait on reconnect.
        // Cheap parse: if the JSON explicitly disables retryOnReconnect we
        // skip allocating the observer; otherwise keep it (default is `true`).
        val wantsReconnectObserver = retryConfigJson == null ||
            !retryConfigJson.contains("\"retryOnReconnect\":false")
        val evictionPolicyRaw = call.argument<Any>("evictionPolicy")
        val evictionPolicy: Int
        val customEvictionPolicyPtr: Long

        if (evictionPolicyRaw is Map<*, *>) {
            val policyType = evictionPolicyRaw["type"]?.toString() ?: "decay"
            val policyConfig = mutableMapOf<String, Any>()
            for ((k, v) in evictionPolicyRaw) {
                if (k != "type" && k is String) {
                    if (v is Boolean || v is String || v is Number) policyConfig[k] = v
                }
            }
            when (policyType) {
                "lru" -> { evictionPolicy = 0; customEvictionPolicyPtr = 0L }
                "lfu" -> { evictionPolicy = 1; customEvictionPolicyPtr = 0L }
                "decay" -> { evictionPolicy = 2; customEvictionPolicyPtr = 0L }
                else -> {
                    val json = org.json.JSONObject(policyConfig).toString()
                    val ptr = if (policyConfig.isNotEmpty())
                        NativeBridge.createEvictionPolicyFromFactory(policyType, json)
                    else NativeBridge.createEvictionPolicyFromFactory(policyType)
                    if (ptr != 0L) {
                        evictionPolicy = 2
                        customEvictionPolicyPtr = ptr
                    } else {
                        evictionPolicy = 2
                        customEvictionPolicyPtr = 0L
                    }
                }
            }
        } else {
            val evictionPolicyStr = evictionPolicyRaw?.toString() ?: "decay"
            when (evictionPolicyStr) {
                "lru" -> { evictionPolicy = 0; customEvictionPolicyPtr = 0L }
                "lfu" -> { evictionPolicy = 1; customEvictionPolicyPtr = 0L }
                "decay" -> { evictionPolicy = 2; customEvictionPolicyPtr = 0L }
                else -> {
                    val ptr = NativeBridge.createEvictionPolicyFromFactory(evictionPolicyStr)
                    if (ptr != 0L) {
                        evictionPolicy = 2
                        customEvictionPolicyPtr = ptr
                    } else {
                        evictionPolicy = 2
                        customEvictionPolicyPtr = 0L
                    }
                }
            }
        }
        val decayHalfLifeMs = call.argument<Number>("decayHalfLifeMs")?.toLong() ?: 604_800_000L
        val sizeWeight = call.argument<Double>("sizeWeight") ?: 0.0
        val ageWeight = call.argument<Double>("ageWeight") ?: 0.0
        val pSweepEnabled = call.argument<Int>("proactiveSweepEnabled") ?: 0
        val pSweepTarget = call.argument<Double>("proactiveSweepTargetPct") ?: 50.0
        val pSweepInterval = call.argument<Double>("proactiveSweepIntervalHours") ?: 24.0
        val idEnabled = call.argument<Int>("idleDecayEnabled") ?: 0
        val idHalfLife = call.argument<Double>("idleDecayHalfLifeDays") ?: 7.0
        val idMinBudget = call.argument<Number>("idleDecayMinBudgetBytes")?.toLong() ?: 0L
        val idSweepInterval = call.argument<Double>("idleDecaySweepIntervalHours") ?: 12.0
        val videoChunkingEnabled = call.argument<Int>("videoChunkingEnabled") ?: 0
        val videoChunkSizeBytes = call.argument<Number>("videoChunkSizeBytes")?.toLong()
            ?: (2L * 1024 * 1024)
        val videoChunkDefaultEvictionGranularity =
            call.argument<String>("videoChunkDefaultEvictionGranularity") ?: "video"
        val videoDefaultStorageMode =
            call.argument<String>("videoDefaultStorageMode") ?: "sparse"
        val videoSegmentSizeBytes =
            call.argument<Number>("videoSegmentSizeBytes")?.toLong() ?: 0L
        // Cache-level video prefetch defaults. fetchAheadSeconds is in SECONDS;
        // the JNI layer converts to ms. downloadMode: 0=progressive, 1=full.
        val videoPrefetchBytes = call.argument<Number>("videoPrefetchBytes")?.toLong() ?: 0L
        val videoPrefetchSeconds = call.argument<Number>("videoPrefetchSeconds")?.toLong() ?: 0L
        val videoFetchAheadSeconds = call.argument<Number>("videoFetchAheadSeconds")?.toLong() ?: 0L
        val videoDefaultDownloadMode = call.argument<Int>("videoDefaultDownloadMode") ?: 0
        val includeQueryString = call.argument<Boolean>("includeQueryString") ?: true
        val layout = when (call.argument<String>("layout")?.lowercase()) {
            "flat" -> 1
            "hashed" -> 2
            else -> 0
        }
        val defaultNaming = call.argument<String>("defaultNaming") ?: "original"

        // Resolve cache plugins to raw C++ handles so the data never crosses
        // the method channel — only plugin factory names + scalar configs do.
        val pluginsRaw = call.argument<List<Any>>("plugins")
        val cachePluginPtrs: LongArray = if (pluginsRaw.isNullOrEmpty()) {
            LongArray(0)
        } else {
            val handles = mutableListOf<Long>()
            for (entry in pluginsRaw) {
                val (pType, pCfg) = when (entry) {
                    is Map<*, *> -> {
                        val t = entry["type"]?.toString() ?: ""
                        val cfgMap = mutableMapOf<String, Any>()
                        for ((k, v) in entry) {
                            if (k != "type" && k is String) {
                                if (v is Boolean || v is String || v is Number) cfgMap[k] = v
                            }
                        }
                        t to cfgMap
                    }
                    is String -> entry to mutableMapOf()
                    else -> "" to mutableMapOf()
                }
                if (pType.isBlank()) continue
                val ptr = if (pCfg.isNotEmpty()) {
                    val json = org.json.JSONObject(pCfg).toString()
                    NativeBridge.createCachePluginFromFactory(pType, json)
                } else {
                    NativeBridge.createCachePluginFromFactory(pType)
                }
                if (ptr != 0L) handles.add(ptr)
            }
            handles.toLongArray()
        }

        val connectivityPtr = if (retryConfigJson != null && wantsReconnectObserver) {
            NativeBridge.createConnectivityObserver()
        } else 0L

        // Pluggable storage/index backends (design §11): forward the type name +
        // scalar JSON map straight to the JNI bridge. Only a name + scalars
        // cross — never bytes; the core injects basePath.
        val storageAdapterType = call.argument<String>("storageAdapterType")?.takeIf { it.isNotBlank() }
        val storageAdapterConfigJson = call.argument<String>("storageAdapterConfigJson")
        val indexAdapterType = call.argument<String>("indexAdapterType")?.takeIf { it.isNotBlank() }
        val indexAdapterConfigJson = call.argument<String>("indexAdapterConfigJson")

        val cachePtr = NativeBridge.createCacheWithHttp(
            basePath, maxSizeBytes,
            defaultStrategy, defaultTTL,
            maxConcurrentDownloads, cleanupIntervalMs,
            debug, ignoreServerHeaders, OkHttpExecutor(),
            retryConfigJson, connectivityPtr,
            evictionPolicy, decayHalfLifeMs,
            sizeWeight, ageWeight, customEvictionPolicyPtr,
            pSweepEnabled, pSweepTarget, pSweepInterval,
            idEnabled, idHalfLife, idMinBudget, idSweepInterval,
            videoChunkingEnabled, videoChunkSizeBytes, videoChunkDefaultEvictionGranularity,
            videoDefaultStorageMode, videoSegmentSizeBytes,
            videoPrefetchBytes, videoPrefetchSeconds, videoFetchAheadSeconds, videoDefaultDownloadMode,
            includeQueryString,
            layout,
            defaultNaming,
            null,
            cachePluginPtrs,
            storageAdapterType,
            storageAdapterConfigJson,
            indexAdapterType,
            indexAdapterConfigJson
        )

        result.success(mapOf(
            "cachePtr" to cachePtr,
            "connectivityPtr" to connectivityPtr
        ))
    }

    private fun handleDestroy(call: MethodCall, result: MethodChannel.Result) {
        val cachePtr = call.long("cachePtr")
        val connectivityPtr = call.long("connectivityPtr")
        NativeBridge.destroyCache(cachePtr)
        if (connectivityPtr != 0L) {
            NativeBridge.destroyConnectivityObserver(connectivityPtr)
        }
        result.success(null)
    }

    private fun handleGet(call: MethodCall, result: MethodChannel.Result) {
        val cachePtr = call.long("cachePtr")
        val url = call.string("url")
        val strategy = call.argument<Int>("strategy") ?: 0
        val ttl = call.argument<Number>("ttl")?.toLong() ?: -1L
        val cacheKey = call.argument<String>("cacheKey")
        val ignoreServerHeaders = call.argument<Int>("ignoreServerHeaders") ?: 0
        val tags = call.argument<List<String>>("tags")?.toTypedArray() ?: emptyArray()
        val headerKeys = call.argument<List<String>>("headerKeys")?.toTypedArray() ?: emptyArray()
        val headerValues = call.argument<List<String>>("headerValues")?.toTypedArray() ?: emptyArray()
        val pinned = if (call.argument<Boolean>("pinned") == true) 1 else 0
        val includeQueryString = call.argument<Boolean>("includeQueryString")
        val includeQsInt = when (includeQueryString) { null -> -1; true -> 1; false -> 0 }
        val retryConfigJson = call.argument<String>("retryConfigJson")
        // Bucket B5 added `priority: Int` as the trailing param on
        // `NativeBridge.get` (matching the JNI signature in
        // jni_bridge.cpp::Java_com_mediacache_NativeBridge_get). The
        // value-domain is the C++ DownloadPriority enum (`0..3`); anything
        // outside that range falls through to the engine's default (Normal),
        // which is exactly what we want for callers on the channel path
        // that don't pass `priority` (omit ⇒ -1 ⇒ default Normal). Mirrors
        // FlutterMediaCachePlugin.mm::handleGet on iOS.
        val priority = call.argument<Int>("priority") ?: -1
        // Byte-range slice get() — half-open [start, end). Omitted ⇒ -1/-1 ⇒
        // whole-resource get. Maps to mc_get_options_t.range_start/range_end via
        // the trailing JNI params; mirrors media_cache_io.dart's FFI path.
        val rangeStart = call.argument<Number>("rangeStart")?.toLong() ?: -1L
        val rangeEnd = call.argument<Number>("rangeEnd")?.toLong() ?: -1L
        // Seconds window (progressive-MP4 slice get) — half-open [fromSec, toSec).
        // Omitted ⇒ -1/-1 (unset). Honoured only when no byte range is given; the
        // C++ core resolves it against the moov. Maps to range_from_sec/to_sec.
        val rangeFromSec = call.argument<Number>("rangeFromSec")?.toDouble() ?: -1.0
        val rangeToSec = call.argument<Number>("rangeToSec")?.toDouble() ?: -1.0

        runOffThread(result) {
            NativeBridge.get(
                cachePtr, url, strategy, ttl,
                cacheKey, ignoreServerHeaders,
                tags, headerKeys, headerValues, null, pinned, includeQsInt,
                retryConfigJson, priority, rangeStart, rangeEnd,
                rangeFromSec, rangeToSec
            )
        }
    }

    private fun handlePut(call: MethodCall, result: MethodChannel.Result) {
        val cachePtr = call.long("cachePtr")
        val url = call.argument<String?>("url")
        // Flutter's standard codec carries `Uint8List` as `ByteArray` on
        // the JVM side — no base64 round-trip needed (only RN's old-arch
        // JSON bridge does that). May be empty for metadata-only entries.
        val data = call.argument<ByteArray>("data") ?: ByteArray(0)
        val cacheKey = call.argument<String>("cacheKey")
        val ttl = call.argument<Number>("ttl")?.toLong() ?: -1L
        val ignoreServerHeaders = call.argument<Int>("ignoreServerHeaders") ?: 0
        val tags = call.argument<List<String>>("tags")?.toTypedArray() ?: emptyArray()
        val headerKeys = call.argument<List<String>>("headerKeys")?.toTypedArray() ?: emptyArray()
        val headerValues = call.argument<List<String>>("headerValues")?.toTypedArray() ?: emptyArray()
        val pinned = if (call.argument<Boolean>("pinned") == true) 1 else 0
        val includeQueryString = call.argument<Boolean>("includeQueryString")
        val includeQsInt = when (includeQueryString) { null -> -1; true -> 1; false -> 0 }
        val retryConfigJson = call.argument<String>("retryConfigJson")
        val strategy = call.argument<Int>("strategy") ?: 0
        val priority = call.argument<Int>("priority") ?: 1
        val credentials = call.argument<String>("credentials")
        val naming = call.argument<String>("naming")
        val filename = call.argument<String>("filename")
        val version = call.argument<String>("version")

        // Dart-side guards `cacheKey` for URL-less puts; mirror it here in
        // case a future caller bypasses the Dart facade.
        if ((url == null || url.isEmpty()) && (cacheKey == null || cacheKey.isEmpty())) {
            result.error("PUT_INVALID",
                "put() requires either a url or options.cacheKey", null)
            return
        }

        runOffThread(result) {
            val key = NativeBridge.put(
                cachePtr, url, data, ttl, cacheKey, ignoreServerHeaders,
                tags, headerKeys, headerValues, pinned, includeQsInt,
                retryConfigJson, strategy, priority,
                credentials, naming, filename, version,
            )
            key ?: throw IllegalStateException("mc_put failed")
        }
    }

    private fun handlePutFromPath(call: MethodCall, result: MethodChannel.Result) {
        val cachePtr = call.long("cachePtr")
        val url = call.argument<String?>("url")
        val srcPath = call.argument<String>("srcPath") ?: ""
        val move = call.argument<Boolean>("move") == true
        val cacheKey = call.argument<String>("cacheKey")
        val ttl = call.argument<Number>("ttl")?.toLong() ?: -1L
        val ignoreServerHeaders = call.argument<Int>("ignoreServerHeaders") ?: 0
        val tags = call.argument<List<String>>("tags")?.toTypedArray() ?: emptyArray()
        val headerKeys = call.argument<List<String>>("headerKeys")?.toTypedArray() ?: emptyArray()
        val headerValues = call.argument<List<String>>("headerValues")?.toTypedArray() ?: emptyArray()
        val pinned = if (call.argument<Boolean>("pinned") == true) 1 else 0
        val includeQueryString = call.argument<Boolean>("includeQueryString")
        val includeQsInt = when (includeQueryString) { null -> -1; true -> 1; false -> 0 }
        val retryConfigJson = call.argument<String>("retryConfigJson")
        val strategy = call.argument<Int>("strategy") ?: 0
        val priority = call.argument<Int>("priority") ?: 1
        val credentials = call.argument<String>("credentials")
        val naming = call.argument<String>("naming")
        val filename = call.argument<String>("filename")
        val version = call.argument<String>("version")

        if (srcPath.isEmpty()) {
            result.error("PUT_INVALID",
                "putFromPath() requires a non-empty srcPath", null)
            return
        }
        if ((url == null || url.isEmpty()) && (cacheKey == null || cacheKey.isEmpty())) {
            result.error("PUT_INVALID",
                "putFromPath() requires either a url or options.cacheKey", null)
            return
        }

        runOffThread(result) {
            val key = NativeBridge.putFromPath(
                cachePtr, url, srcPath, move, ttl, cacheKey, ignoreServerHeaders,
                tags, headerKeys, headerValues, pinned, includeQsInt,
                retryConfigJson, strategy, priority,
                credentials, naming, filename, version,
            )
            key ?: throw IllegalStateException(
                "mc_put_from_path failed (source missing/unreadable, " +
                    "inside cache tree, or write error)"
            )
        }
    }

    companion object {
        private const val TAG = "FlutterMediaCache"
    }
}

private fun MethodCall.long(key: String): Long =
    argument<Number>(key)?.toLong() ?: 0L

private fun MethodCall.string(key: String): String =
    argument<String>(key) ?: ""
