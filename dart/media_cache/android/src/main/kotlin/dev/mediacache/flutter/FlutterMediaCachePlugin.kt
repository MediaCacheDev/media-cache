package dev.mediacache.flutter

import android.os.Handler
import android.os.Looper
import android.util.Log
import io.flutter.embedding.engine.plugins.FlutterPlugin
import io.flutter.plugin.common.EventChannel
import io.flutter.plugin.common.MethodCall
import io.flutter.plugin.common.MethodChannel
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit
import dev.mediacache.CacheLocation
import dev.mediacache.EventCallback
import dev.mediacache.KeyedEventCallback
import dev.mediacache.LogEvents
import dev.mediacache.LogFields
import dev.mediacache.LogLevel
import dev.mediacache.MediaCacheLog
import dev.mediacache.MediaCacheLogger
import dev.mediacache.NativeBridge
import dev.mediacache.OkHttpExecutor
import dev.mediacache.VideoShape

class FlutterMediaCachePlugin : FlutterPlugin, MethodChannel.MethodCallHandler {

    private lateinit var methodChannel: MethodChannel
    private lateinit var eventChannel: EventChannel
    private var eventSink: EventChannel.EventSink? = null
    private val eventListeners = mutableMapOf<Int, Int>()

    // Records from the Kotlin SDK and the C++ core, on their own channel so a
    // host that wants logs does not also pay for cache events. Only wired when
    // Dart asked for forwarding; otherwise the core writes to logcat itself.
    private lateinit var logChannel: EventChannel
    private var logSink: EventChannel.EventSink? = null

    // MethodChannel delivers every `onMethodCall` on the Flutter platform
    // thread. If we block that thread inside `NativeBridge.get(...)` while
    // the C++ core is downloading, K "parallel" `cache.get(url)` calls from
    // Dart get serialized behind the first - defeating the §P1.5g leader-
    // gate dedup semantics (followers see cacheHit because the leader has
    // already stored before the follower's main-thread slot even runs).
    //
    // We therefore dispatch blocking calls onto a background pool so K
    // concurrent get()s actually race inside the native layer the way
    // they do in the RN/JSI and Swift/GCD bindings. `result.success`/
    // `result.error` are posted back to the platform thread because Flutter
    // forbids invoking them from non-platform threads.
    private val work: ExecutorService = Executors.newCachedThreadPool()

    /**
     * Bounded lanes for the channel calls that can park inside libmediacache.
     *
     * `work` above is a cached pool: a thread per submitted task, created on demand
     * and never capped. That is right for the short calls, but a `get()` holds its
     * thread for as long as the download it is waiting on - and since refcounted
     * cancellation that wait is no longer cut short by the caller giving up (see
     * docs/refcounted-cancellation-design.md §4.3). A screen that mounts and cancels
     * the same URL through one long download therefore grows the pool without limit,
     * a thread and its stack per abandoned caller, until `pthread_create` fails.
     *
     * A bounded `ThreadPoolExecutor` over an unbounded queue runs at most `width`
     * tasks at once and leaves the rest waiting *without* a thread. Core threads
     * time out, so an idle app pays nothing for the ceiling.
     *
     * Safe against the teardown drain because `handleDestroy` runs on the platform
     * thread - it needs no lane slot - and force-cancels downloads *before*
     * draining, so parked tasks return promptly and queued ones then run through.
     *
     * Two lanes, matching the RN modules: a long `warmVideoSection` must not be able
     * to fill the lane `get()` needs, and vice versa.
     */
    private fun boundedLane(name: String, width: Int): ExecutorService {
        val counter = java.util.concurrent.atomic.AtomicInteger(1)
        return ThreadPoolExecutor(
            width, width, 60L, TimeUnit.SECONDS, LinkedBlockingQueue()
        ) { runnable -> Thread(runnable, "mediacache-flutter-$name-${counter.getAndIncrement()}") }
            .apply { allowCoreThreadTimeOut(true) }
    }

    // `get` / `put` / `putFromPath`. Wide enough that K parallel callers still race
    // into libmediacache's leader gate, which the §P1.5g dedup semantics this pool
    // exists for depend on (see the comment above `work`).
    private val getLane: ExecutorService = boundedLane(
        "get",
        minOf(maxOf(Runtime.getRuntime().availableProcessors() * 4, 8), 32)
    )

    // The video-store control plane, which parks on signed-URL resolver round-trips
    // and on long warms. Narrower: one player's control plane never needs more.
    private val videoLane: ExecutorService = boundedLane("video", 8)

    private val mainHandler = Handler(Looper.getMainLooper())
    private var appContext: android.content.Context? = null

    // In-flight background-pool task accounting. Every `runOffThread` call runs
    // a blocking `NativeBridge.*` method against a raw native cache pointer on a
    // `work` thread. `handleDestroy` runs on the platform thread and frees that
    // pointer via `destroyCache`. Those two can overlap, so before freeing we
    // drain this counter to zero (see `drainBackgroundWork`).
    //
    // The counter is bumped at *submission* (inside runOffThread, on the calling
    // platform thread) rather than when the pool thread actually starts, so the
    // drain also waits for tasks still QUEUED behind a busy pool - the exact
    // "submitted before destroy, dereferences after free" window that the native
    // ~MediaCache gate cannot see (it only drains calls already inside JNI).
    private val workLock = Object()
    private var inflightWork = 0

    private fun beginBackgroundWork() {
        synchronized(workLock) { inflightWork++ }
    }

    private fun endBackgroundWork() {
        synchronized(workLock) {
            if (inflightWork > 0) inflightWork--
            workLock.notifyAll()
        }
    }

    // Block the caller until no background-pool task is outstanding. Callers must
    // first unblock anything parked inside a native call (see handleDestroy's
    // cancelAllDownloads) so a task sitting in NativeBridge.get returns promptly
    // and this cannot wedge the platform thread indefinitely.
    private fun drainBackgroundWork() {
        synchronized(workLock) {
            while (inflightWork > 0) {
                try {
                    workLock.wait()
                } catch (_: InterruptedException) {
                    Thread.currentThread().interrupt()
                    break
                }
            }
        }
    }

    // Per-cache context-registered receivers for the OS low-storage broadcast
    // (storage-pressure design §4). Registered in handleCreate only when the
    // config enables storagePressure; unregistered in handleDestroy.
    private val storagePressureReceivers =
        HashMap<Long, android.content.BroadcastReceiver>()

    private fun registerStoragePressureReceiver(cachePtr: Long) {
        val ctx = appContext ?: return
        val receiver = object : android.content.BroadcastReceiver() {
            override fun onReceive(c: android.content.Context?, intent: android.content.Intent?) {
                when (intent?.action) {
                    android.content.Intent.ACTION_DEVICE_STORAGE_LOW ->
                        // OS signal is authoritative → signalled = true; the
                        // native provider measures free space itself (-1).
                        NativeBridge.checkStoragePressure(cachePtr, -1L, true)
                    android.content.Intent.ACTION_DEVICE_STORAGE_OK ->
                        // Healthy again - an above-threshold check resets the
                        // native hysteresis state.
                        NativeBridge.checkStoragePressure(cachePtr, Long.MAX_VALUE, false)
                }
            }
        }
        val filter = android.content.IntentFilter().apply {
            addAction(android.content.Intent.ACTION_DEVICE_STORAGE_LOW)
            addAction(android.content.Intent.ACTION_DEVICE_STORAGE_OK)
        }
        ctx.registerReceiver(receiver, filter)
        storagePressureReceivers[cachePtr] = receiver
    }

    private fun unregisterStoragePressureReceiver(cachePtr: Long) {
        val receiver = storagePressureReceivers.remove(cachePtr) ?: return
        try {
            appContext?.unregisterReceiver(receiver)
        } catch (_: IllegalArgumentException) {
            // already unregistered
        }
    }

    private inline fun <T> runOffThread(
        result: MethodChannel.Result,
        log: MediaCacheLog = MediaCacheLog.SILENT,
        method: String = "",
        lane: ExecutorService = work,
        crossinline block: () -> T,
    ) {
        // Count from submission (on the calling thread) so a task still queued
        // when destroy arrives is drained too - see the inflightWork comment.
        // Covers the bounded lanes for the same reason, and matters more there:
        // queueing is normal rather than incidental.
        beginBackgroundWork()
        try {
            lane.execute {
                try {
                    val value = block()
                    mainHandler.post { result.success(value) }
                } catch (e: Exception) {
                    // Dart gets the failure as a PlatformException, so this is
                    // not the only route out - but a PlatformException carries
                    // a message and no stack, and the stack is the half that
                    // says which native call actually broke.
                    log.error(LogEvents.BRIDGE_CALL_FAILED) {
                        mapOf(
                            LogFields.METHOD to method,
                            LogFields.ERROR to e.toString(),
                            LogFields.STACK to e.stackTraceToString(),
                        )
                    }
                    mainHandler.post { result.error("NATIVE_ERROR", e.message, null) }
                } finally {
                    endBackgroundWork()
                }
            }
        } catch (t: Throwable) {
            // Pool rejected the task (e.g. already shut down) - balance the
            // counter so a later drain doesn't wait forever.
            endBackgroundWork()
            throw t
        }
    }

    override fun onAttachedToEngine(binding: FlutterPlugin.FlutterPluginBinding) {
        appContext = binding.applicationContext
        methodChannel = MethodChannel(binding.binaryMessenger, "media_cache")
        methodChannel.setMethodCallHandler(this)

        eventChannel = EventChannel(binding.binaryMessenger, "media_cache/events")
        eventChannel.setStreamHandler(object : EventChannel.StreamHandler {
            override fun onListen(arguments: Any?, events: EventChannel.EventSink?) {
                eventSink = events
            }
            override fun onCancel(arguments: Any?) {
                eventSink = null
            }
        })

        logChannel = EventChannel(binding.binaryMessenger, "media_cache/logs")
        logChannel.setStreamHandler(object : EventChannel.StreamHandler {
            override fun onListen(arguments: Any?, events: EventChannel.EventSink?) {
                logSink = events
            }
            override fun onCancel(arguments: Any?) {
                logSink = null
            }
        })
    }

    override fun onDetachedFromEngine(binding: FlutterPlugin.FlutterPluginBinding) {
        methodChannel.setMethodCallHandler(null)
        eventChannel.setStreamHandler(null)
        logChannel.setStreamHandler(null)
        storagePressureReceivers.keys.toList().forEach(::unregisterStoragePressureReceiver)
        work.shutdown()
        getLane.shutdown()
        videoLane.shutdown()
    }

    override fun onMethodCall(call: MethodCall, result: MethodChannel.Result) {
        val callLog = logFor(call)
        try {
            when (call.method) {
                "create" -> handleCreate(call, result)
                "destroy" -> handleDestroy(call, result)
                "cookiesLoad" -> handleCookiesLoad(call, result)
                "cookiesStore" -> handleCookiesStore(call, result)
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
                    result.success(NativeBridge.has(call.long("cachePtr"), call.string("cacheKey")))
                }
                "invalidate" -> {
                    NativeBridge.invalidate(
                        call.long("cachePtr"), call.string("cacheKey"),
                        call.argument<Boolean>("soft") ?: false,
                    )
                    result.success(null)
                }
                "revalidate" -> {
                    val cachePtr = call.long("cachePtr")
                    val cacheKey = call.string("cacheKey")
                    val force = call.argument<Boolean>("force") ?: false
                    runOffThread(result, logFor(call), call.method, getLane) {
                        NativeBridge.revalidate(cachePtr, cacheKey, force)
                    }
                }
                "pin" -> {
                    val cacheKey = call.argument<String>("cacheKey") ?: return result.error("ARG", "cacheKey required", null)
                    NativeBridge.pin(call.long("cachePtr"), cacheKey)
                    result.success(null)
                }
                "unpin" -> {
                    val cacheKey = call.argument<String>("cacheKey") ?: return result.error("ARG", "cacheKey required", null)
                    NativeBridge.unpin(call.long("cachePtr"), cacheKey)
                    result.success(null)
                }
                "setVideoEvictionMode" -> {
                    val cacheKey = call.argument<String>("cacheKey") ?: return result.error("ERR", "Missing cacheKey", null)
                    val mode = VideoShape.fromWire(call.argument<String>("mode"))
                        ?: return result.error("ERR", "Missing mode", null)
                    result.success(
                        NativeBridge.setVideoEvictionMode(call.long("cachePtr"), cacheKey, mode.wireValue)
                    )
                }
                "listChunks" -> {
                    val cacheKey = call.argument<String>("cacheKey") ?: return result.error("ERR", "Missing cacheKey", null)
                    val json = NativeBridge.listChunksJSON(call.long("cachePtr"), cacheKey)
                    result.success(json)
                }
                "markActive" -> {
                    NativeBridge.markActive(call.long("cachePtr"))
                    result.success(null)
                }
                "flushIndex" -> {
                    NativeBridge.flushIndex(call.long("cachePtr"))
                    result.success(null)
                }
                "checkStoragePressure" -> {
                    // deviceFreeBytes < 0 delegates the probe to the native
                    // provider (std::filesystem::space on basePath).
                    val freeBytes = (call.argument<Number>("deviceFreeBytes") ?: -1L).toLong()
                    val signalled = call.argument<Boolean>("signalled") ?: false
                    result.success(
                        NativeBridge.checkStoragePressure(call.long("cachePtr"), freeBytes, signalled)
                    )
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
                "invalidateMany" -> {
                    result.success(
                        NativeBridge.invalidateMany(
                            call.long("cachePtr"),
                            call.strings("cacheKeys").toTypedArray(),
                            call.argument<Boolean>("soft") ?: false,
                        )
                    )
                }
                "invalidateByTag" -> {
                    result.success(
                        NativeBridge.invalidateByTag(
                            call.long("cachePtr"), call.string("tag"),
                            call.argument<Boolean>("soft") ?: false,
                        )
                    )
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
                // Negative cache (docs/negative-caching-design.md). `urlOrCacheKey`
                // takes either form - the core normalises before lookup.
                "getFailure" -> {
                    result.success(
                        NativeBridge.getFailureJSON(
                            call.long("cachePtr"),
                            call.argument<String>("urlOrCacheKey")!!
                        )
                    )
                }
                "clearFailure" -> {
                    result.success(
                        NativeBridge.clearFailure(
                            call.long("cachePtr"),
                            call.argument<String>("urlOrCacheKey")!!
                        )
                    )
                }
                "clearFailures" -> {
                    result.success(NativeBridge.clearFailures(call.long("cachePtr")))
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
                        call.argument<String>("cacheKey")!!
                    )
                    result.success(json)
                }
                "sync" -> {
                    // Absent stays absent: negative tells the core to use the
                    // cache's own removeOrphanedFiles rather than guessing here.
                    val removeOrphans = call.argument<Boolean>("removeOrphans")
                    val json = NativeBridge.syncCache(
                        call.long("cachePtr"),
                        removeOrphans?.let { if (it) 1 else 0 } ?: -1
                    )
                    result.success(json)
                }
                "enqueueDownload" -> {
                    NativeBridge.enqueueDownload(
                        call.long("cachePtr"),
                        call.string("cacheKey"),
                        call.string("url"),
                        call.long("fromBytes"),
                        call.long("toBytes"),
                        call.argument<Int>("priority") ?: 1
                    )
                    result.success(null)
                }
                // `requestId` present ⇒ one caller withdrawing (a handle's
                // `cancel()`), which stops the download only if nobody else is
                // waiting on it. Absent or 0 ⇒ the unconditional
                // `cache.cancelDownload(cacheKey)`.
                "cancelDownload" -> {
                    val requestId = call.argument<Number>("requestId")?.toLong() ?: 0L
                    if (requestId != 0L) {
                        NativeBridge.cancelDownloadRequest(
                            call.long("cachePtr"), call.string("cacheKey"), requestId)
                    } else {
                        NativeBridge.cancelDownload(call.long("cachePtr"), call.string("cacheKey"))
                    }
                    result.success(null)
                }
                // Reprioritise an in-flight download. Args: cachePtr, cacheKey,
                // priority (0=high, 1=normal, 2=low, 3=background - same
                // mapping the rest of the cross-platform bindings use).
                // No-op when the key has no in-flight download
                // (engine-side guard).
                "setPriority" -> {
                    NativeBridge.setPriority(
                        call.long("cachePtr"),
                        call.string("cacheKey"),
                        call.argument<Int>("priority") ?: 1
                    )
                    result.success(null)
                }
                // Subscription-driven producer cadence (design §10). The Dart
                // aggregator computed the finest everyMs across live subscribers
                // of (kind, cacheKey); we hand the resolved value to the C++
                // coalescer via JNI. kind: 0=downloadProgress, 1=cacheProgress;
                // key = cache key or "*"; a negative interval/minBytes inherits
                // the configured default.
                "setProgressCadence" -> {
                    NativeBridge.setProgressCadence(
                        call.long("cachePtr"),
                        call.argument<Int>("kind") ?: 0,
                        call.string("cacheKey"),
                        call.argument<Int>("intervalMs") ?: -1,
                        (call.argument<Int>("minBytes") ?: -1).toLong()
                    )
                    result.success(null)
                }
                "clearProgressCadence" -> {
                    NativeBridge.clearProgressCadence(
                        call.long("cachePtr"),
                        call.argument<Int>("kind") ?: 0,
                        call.string("cacheKey")
                    )
                    result.success(null)
                }
                // Resolve the cache key for `(url, options)` *without*
                // dispatching a fetch. Lets `Handle` install per-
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
                        call.string("cacheKey"),
                        call.string("url"),
                        call.argument<Int>("downloadMode") ?: 0,
                        call.argument<String>("cacheStrategy")
                    )
                    result.success(sessionPtr)
                }
                "createSessionWithOptions" -> {
                    // Full per-request option bundle, serialized like get().
                    // Signed-URL resolution ran in Dart; resolved url passed here.
                    val includeQs = when (call.argument<Boolean>("includeQueryString")) {
                        null -> -1; true -> 1; false -> 0
                    }
                    val sessionPtr = NativeBridge.createSessionOpts(
                        call.long("cachePtr"),
                        call.string("cacheKey"),
                        call.string("url"),
                        call.argument<Int>("downloadMode") ?: 0,
                        call.argument<String>("strategy"),
                        call.argument<String>("strategyConfigJson"),
                        call.argument<Number>("ttl")?.toLong() ?: -1L,
                        call.argument<String>("optionsCacheKey"),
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
                        call.argument<String>("videoEvictionMode"),
                        call.argument<Number>("prefetchBytes")?.toLong() ?: 0L,
                        call.argument<Number>("prefetchSeconds")?.toLong() ?: 0L,
                        call.argument<String>("videoStorageMode"),
                        call.argument<Number>("chunkSizeBytes")?.toLong() ?: 0L,
                        // Seconds - the C++ core converts to ms internally.
                        call.argument<Number>("fetchAheadSeconds")?.toLong() ?: 0L,
                        call.long("connectTimeoutMs"),
                        call.long("stallTimeoutMs"),
                        call.long("maxInMemoryBodyBytes"),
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
                    // Adaptive (HLS/DASH) URLs warm the rendition the player's
                    // ABR cap selects - parse `bitrate` to the native wire pair.
                    // No-op for progressive URLs (the core ignores it).
                    val prefetchBitrate =
                        dev.mediacache.BitrateOption.parse(call.argument<String>("bitrate"))
                    NativeBridge.prefetchStream(
                        call.long("cachePtr"),
                        call.string("cacheKey"),
                        call.string("url"),
                        call.argument<String>("strategy"),
                        call.argument<String>("strategyConfigJson"),
                        call.argument<Number>("ttl")?.toLong() ?: -1L,
                        call.argument<String>("optionsCacheKey"),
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
                        call.argument<String>("videoEvictionMode"),
                        call.argument<Number>("bytes")?.toLong()
                            ?: call.argument<Number>("prefetchBytes")?.toLong() ?: 0L,
                        call.argument<Number>("seconds")?.toLong()
                            ?: call.argument<Number>("prefetchSeconds")?.toLong() ?: 0L,
                        call.argument<String>("videoStorageMode"),
                        call.argument<Number>("chunkSizeBytes")?.toLong() ?: 0L,
                        // Seconds - the C++ core converts to ms internally.
                        call.argument<Number>("fetchAheadSeconds")?.toLong() ?: 0L,
                        prefetchBitrate.preference,
                        prefetchBitrate.maxBitrate,
                        call.long("connectTimeoutMs"),
                        call.long("stallTimeoutMs"),
                        call.long("maxInMemoryBodyBytes"),
                    )
                    result.success(null)
                }
                "destroySession" -> {
                    NativeBridge.destroySession(call.long("sessionPtr"))
                    result.success(null)
                }
                "readBlocking" -> {
                    val cachePtr = call.long("cachePtr")
                    val cacheKey = call.string("cacheKey")
                    val offset = call.long("offset")
                    val length = call.argument<Int>("length") ?: 0
                    val buffer = ByteArray(length)
                    val bytesRead = NativeBridge.readBlocking(
                        cachePtr, cacheKey, offset, buffer, 0, length
                    )
                    if (bytesRead > 0) {
                        result.success(if (bytesRead == length) buffer else buffer.copyOfRange(0, bytesRead))
                    } else {
                        result.success(ByteArray(0))
                    }
                }
                "sessionReadBlocking" -> {
                    val length = call.argument<Int>("length") ?: 0
                    val buffer = ByteArray(length)
                    val bytesRead = NativeBridge.sessionReadBlocking(
                        call.long("cachePtr"), call.long("sessionPtr"), call.long("offset"),
                        buffer, 0, length
                    )
                    result.success(when {
                        bytesRead <= 0 -> ByteArray(0)
                        bytesRead == length -> buffer
                        else -> buffer.copyOfRange(0, bytesRead)
                    })
                }
                "sessionTotalSize" -> {
                    result.success(NativeBridge.sessionTotalSize(call.long("sessionPtr")))
                }
                "requestRange" -> {
                    NativeBridge.sessionRequestRange(
                        call.long("sessionPtr"),
                        call.long("fromBytes"),
                        call.long("toBytes")
                    )
                    result.success(null)
                }
                "sessionPlayerIdle" -> {
                    NativeBridge.sessionPlayerIdle(call.long("sessionPtr"))
                    result.success(null)
                }
                "getTotalSize" -> {
                    result.success(NativeBridge.getTotalSize(call.long("cachePtr"), call.string("cacheKey")))
                }
                "getBufferedRanges" -> {
                    val ranges = NativeBridge.getBufferedRanges(call.long("cachePtr"), call.string("cacheKey"))
                    result.success(ranges.toList())
                }
                "onEvent" -> {
                    val cachePtr = call.long("cachePtr")
                    val eventType = call.argument<Int>("eventType") ?: 0
                    // Use the keyed-callback shape on every cache-level
                    // subscription so we can carry `bytesReceived` /
                    // `totalBytes` / `reason` / the negative-cache trio
                    // through to Dart without a parallel native path. Same
                    // JNI cost as the legacy `EventCallback`; the C++ side
                    // populates the extra fields zero-cost.
                    val id = NativeBridge.onEventKeyed(cachePtr, eventType, object : KeyedEventCallback {
                        override fun onEvent(
                            type: Int,
                            cacheKey: String,
                            sizeBytes: Long,
                            percent: Double,
                            bytesReceived: Long,
                            totalBytes: Long,
                        ) = onEvent(
                            type, cacheKey, sizeBytes, percent, bytesReceived,
                            totalBytes, null, 0, 0, 0L,
                        )

                        override fun onEvent(
                            type: Int,
                            cacheKey: String,
                            sizeBytes: Long,
                            percent: Double,
                            bytesReceived: Long,
                            totalBytes: Long,
                            reason: String?,
                            httpStatus: Int,
                            consecutiveFailures: Int,
                            suppressUntil: Long,
                        ) {
                            // For cacheProgress, ride the merged buffered ranges on the
                            // payload so `cacheProgressStream` avoids a per-event
                            // round-trip (mirrors the web/native `cacheProgress` shape).
                            val ranges: List<Long>? =
                                if (type == dev.mediacache.MediaCache.EventType.CACHE_PROGRESS)
                                    NativeBridge.getBufferedRanges(cachePtr, cacheKey).toList()
                                else null
                            android.os.Handler(android.os.Looper.getMainLooper()).post {
                                val payload = mutableMapOf<String, Any?>(
                                    "cachePtr" to cachePtr,
                                    "type" to type,
                                    "cacheKey" to cacheKey,
                                    "sizeBytes" to sizeBytes,
                                    "percent" to percent,
                                    "bytesReceived" to bytesReceived,
                                    "totalBytes" to totalBytes,
                                )
                                if (ranges != null) payload["ranges"] = ranges
                                // Added only on the event types that carry them -
                                // the Dart side zero-defaults what is absent, so
                                // the common progress payload keeps its old shape
                                // and its old size on the wire.
                                if (reason != null) payload["reason"] = reason
                                if (httpStatus != 0) payload["httpStatus"] = httpStatus
                                if (consecutiveFailures != 0)
                                    payload["consecutiveFailures"] = consecutiveFailures
                                if (suppressUntil != 0L)
                                    payload["suppressUntil"] = suppressUntil
                                eventSink?.success(payload)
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
                "compositeWriteMember" -> runOffThread(result, callLog, call.method) {
                    NativeBridge.compositeWriteMember(
                        call.long("cachePtr"), call.string("parentCacheKey"),
                        call.string("memberId"),
                        call.argument<ByteArray>("data") ?: ByteArray(0),
                        call.long("ttlSec"))
                    null
                }
                "compositeReadMember" -> runOffThread(result, callLog, call.method) {
                    NativeBridge.compositeReadMember(
                        call.long("cachePtr"), call.string("parentCacheKey"),
                        call.string("memberId"))
                }
                "compositeHasMember" -> {
                    result.success(NativeBridge.compositeHasMember(
                        call.long("cachePtr"), call.string("parentCacheKey"),
                        call.string("memberId")))
                }
                "compositeListMembers" -> {
                    result.success(NativeBridge.compositeListMembers(
                        call.long("cachePtr"), call.string("parentCacheKey")))
                }
                "compositeEvictMember" -> {
                    NativeBridge.compositeEvictMember(
                        call.long("cachePtr"), call.string("parentCacheKey"),
                        call.string("memberId"))
                    result.success(null)
                }

                // ── Composite Layer-1 offset chunks (opt-in bytes) ──────────
                "compositeWriteChunk" -> runOffThread(result, callLog, call.method) {
                    NativeBridge.compositeWriteChunk(
                        call.long("cachePtr"), call.string("cacheKey"),
                        call.long("offset"),
                        call.argument<ByteArray>("data") ?: ByteArray(0))
                    null
                }
                "compositeReadChunk" -> runOffThread(result, callLog, call.method) {
                    NativeBridge.compositeReadChunk(
                        call.long("cachePtr"), call.string("cacheKey"),
                        call.long("offset"), call.long("length"))
                }
                "compositeGetRanges" -> {
                    result.success(NativeBridge.compositeGetRanges(
                        call.long("cachePtr"), call.string("cacheKey")).toList())
                }
                "compositeEvictChunk" -> {
                    NativeBridge.compositeEvictChunk(
                        call.long("cachePtr"), call.string("cacheKey"),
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
                        call.argument<String>("strategy"),
                        null,
                        call.argument<Number>("manifestTtl")?.toLong() ?: -1L,
                        call.argument<Number>("segmentTtl")?.toLong() ?: -1L,
                        call.argument<Number>("keyTtl")?.toLong() ?: -1L,
                        call.argument<List<String>>("headerKeys")?.toTypedArray() ?: emptyArray(),
                        call.argument<List<String>>("headerValues")?.toTypedArray() ?: emptyArray(),
                        call.argument<Int>("includeQueryString") ?: 0,
                        call.argument<String>("cacheKey"),
                        call.argument<String>("videoEvictionMode"),
                        call.argument<Number>("chunkSizeBytes")?.toLong() ?: 0L,
                        call.argument<String>("format"),
                        call.argument<Number>("ttl")?.toLong() ?: -1L,
                        call.argument<List<String>>("tags")?.toTypedArray() ?: emptyArray(),
                        call.argument<Int>("pinned") ?: 0,
                        call.argument<Int>("priority") ?: -1,
                        call.argument<String>("credentials"),
                        call.argument<String>("version"),
                        call.argument<Int>("ignoreServerHeaders") ?: -1,
                        call.argument<String>("retryConfigJson"),
                        call.long("connectTimeoutMs"),
                        call.long("stallTimeoutMs"))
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
                "videoMemberParentCacheKey" -> {
                    result.success(NativeBridge.videoMemberParentCacheKey(call.long("storePtr")))
                }
                "videoMemberId" -> {
                    result.success(NativeBridge.videoMemberId(
                        call.long("storePtr"), call.string("url"),
                        call.long("fromBytes"), call.long("toBytes")))
                }
                "videoMemberRead" -> runOffThread(result, callLog, call.method) {
                    NativeBridge.videoMemberRead(
                        call.long("storePtr"), call.string("url"),
                        call.long("fromBytes"), call.long("toBytes"))
                }
                "videoMemberWrite" -> runOffThread(result, callLog, call.method) {
                    NativeBridge.videoMemberWrite(
                        call.long("storePtr"), call.string("url"),
                        call.argument<ByteArray>("data") ?: ByteArray(0),
                        call.argument<Int>("kind") ?: 1,
                        call.long("fromBytes"), call.long("toBytes"))
                    null
                }
                "videoMemberFetchThrough" -> runOffThread(result, callLog, call.method, videoLane) {
                    NativeBridge.videoMemberFetchThrough(
                        call.long("storePtr"), call.string("url"),
                        call.argument<Int>("kind") ?: 1,
                        call.long("fromBytes"), call.long("toBytes"))
                }
                "videoMemberSignUrl" -> runOffThread(result, callLog, call.method, videoLane) {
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
                "warmVideoSection" -> runOffThread(result, callLog, call.method, videoLane) {
                    val r = NativeBridge.warmVideoSection(
                        call.long("cachePtr"), call.long("storePtr"),
                        call.string("manifestUrl"),
                        call.argument<Number>("fromSeconds")?.toDouble() ?: -1.0,
                        call.argument<Number>("toSeconds")?.toDouble() ?: -1.0,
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
            // As in runOffThread: Dart sees a PlatformException with the
            // message, and this keeps the stack that the message drops.
            callLog.error(LogEvents.BRIDGE_CALL_FAILED) {
                mapOf(
                    LogFields.METHOD to call.method,
                    LogFields.ERROR to e.toString(),
                    LogFields.STACK to e.stackTraceToString(),
                )
            }
            result.error("NATIVE_ERROR", e.message, null)
        }
    }

    private fun handleCreate(call: MethodCall, result: MethodChannel.Result) {
        // Single shared parser (iOS/Android parity): forward the Dart config
        // (already a JSON-shaped map) to the C++ `parseMediaCacheConfigJson` via
        // NativeBridge instead of re-implementing the field mapping here. The
        // parser resolves eviction policies and cache plugins from their factory
        // names/config in the same native registry the Kotlin bridge used to hit
        // directly. Only the connectivity observer (returned to Dart so it can
        // call setOnline) and the OkHttp executor are injected out-of-band.
        val cfgMap = HashMap<String, Any?>()
        (call.arguments as? Map<*, *>)?.forEach { (k, v) ->
            if (k is String && v != null) cfgMap[k] = v
        }
        // Dart sends `configIgnoreServerHeaders`; the parser uses the canonical
        // `ignoreServerHeaders` key.
        cfgMap["configIgnoreServerHeaders"]?.let {
            if (!cfgMap.containsKey("ignoreServerHeaders")) cfgMap["ignoreServerHeaders"] = it
        }
        // `location` + `name` → an absolute path, through the same SDK resolver
        // React Native and Capacitor use. Only when the caller did not name a
        // path outright: `basePath` is the escape hatch and wins. The C++ parser
        // takes `basePath` verbatim and rejects anything relative, so this is
        // the only place a Flutter cache on Android gets a directory that works.
        val explicitBasePath = cfgMap["basePath"] as? String
        if (explicitBasePath.isNullOrEmpty()) {
            val ctx = appContext
            if (ctx == null) {
                result.error(
                    "NO_CONTEXT",
                    "Cannot resolve a cache location before the plugin is attached to an " +
                        "engine. Pass CacheConfig.basePath, or create the cache after startup.",
                    null,
                )
                return
            }
            cfgMap["basePath"] = CacheLocation.resolveBasePath(
                ctx,
                CacheLocation.fromWire(cfgMap["location"] as? String) ?: CacheLocation.CACHE,
                (cfgMap["name"] as? String)?.takeIf { it.isNotEmpty() } ?: CacheLocation.DEFAULT_NAME,
            )
        }

        val retryConfigJson = call.argument<String>("retryConfigJson")
        // Preserve the existing Flutter-Android policy: allocate a connectivity
        // observer only when a retry config is present and its transport lane
        // doesn't explicitly disable reconnect waiting (both default to on).
        val wantsReconnectObserver = retryConfigJson != null && run {
            val transport = try {
                org.json.JSONObject(retryConfigJson).optJSONObject("transport")
            } catch (_: Exception) { null }
            (transport?.optBoolean("enabled", true) ?: true) &&
                (transport?.optBoolean("waitForReconnect", true) ?: true)
        }
        val connectivityPtr = if (wantsReconnectObserver) {
            NativeBridge.createConnectivityObserver()
        } else 0L

        // One sink for all three halves: the core reaches it through the JNI log
        // callback, and the OkHttp executor and this plugin - both Kotlin, above
        // the core - through the same facade.
        val logSinkForCache = loggerFor(call)
        val cacheLog = MediaCacheLog(
            sink = logSinkForCache ?: MediaCacheLogger.logcat(),
            threshold = levelFrom(call.argument<String>("logLevel")),
            redactUrls = call.argument<Boolean>("redactUrls") ?: true,
        )
        val configJson = org.json.JSONObject(cfgMap as Map<*, *>).toString()
        // `cookies` never reaches the C++ parser: it picks a transport, and the
        // transport is this executor. Absent means on, as everywhere else.
        val http = OkHttpExecutor(cookies = call.argument<Boolean>("cookies") ?: true)
            .also { it.log = cacheLog }
        val cachePtr = NativeBridge.createCacheFromJson(
            configJson, http, connectivityPtr, 0L, LongArray(0), null,
            logSinkForCache?.let { sink ->
                NativeBridge.LogCallback { level, event, context ->
                    sink.log(LogLevel.fromValue(level) ?: LogLevel.INFO, event, context)
                }
            },
            call.argument<Boolean>("forwardTrace") ?: false
        )

        if (cachePtr != 0L) {
            logs[cachePtr] = cacheLog
            // Kept so `cookiesLoad`/`cookiesStore` can reach the same jar these
            // requests use. Dart's own HttpClient has no way to; see the cookie
            // bridge in `lib/src/cookies.dart`.
            executors[cachePtr] = http
        }

        // Event-driven storage-pressure trigger (design §4): only Android has
        // a real OS low-storage broadcast; wire it when the config opts in.
        val spEnabled = (cfgMap["storagePressure"] as? Map<*, *>)
            ?.get("enabled") == true
        if (spEnabled && cachePtr != 0L) {
            registerStoragePressureReceiver(cachePtr)
        }

        result.success(mapOf(
            "cachePtr" to cachePtr,
            "connectivityPtr" to connectivityPtr,
            "strategy" to if (cachePtr != 0L) NativeBridge.getStrategy(cachePtr) else null,
        ))
    }

    /**
     * A sink that carries records up to the Dart logger, or null when the app
     * installed none - in which case the core writes to logcat itself and
     * nothing crosses the channel.
     *
     * Records arrive on download workers, the index flusher and eviction
     * threads; an EventSink may only be touched from the platform thread, so
     * each one is posted. That hop is why `forwardTrace` defaults to off.
     */
    private fun loggerFor(call: MethodCall): MediaCacheLogger? {
        if (call.argument<Boolean>("forwardLogs") != true) return null
        val streamId = call.argument<Number>("logStreamId")?.toInt() ?: return null
        return MediaCacheLogger { level, event, context ->
            val payload = mapOf(
                "logStreamId" to streamId,
                "level" to level.value,
                "event" to event,
                "context" to context,
            )
            mainHandler.post {
                try {
                    logSink?.success(payload)
                } catch (e: Exception) {
                    // The one place a log failure cannot be logged through the
                    // logger: this *is* the logger's transport.
                    Log.w(TAG, "dropping log record $event: ${e.message}") // log-sink-fallback
                }
            }
        }
    }

    private fun levelFrom(name: String?): LogLevel =
        LogLevel.entries.firstOrNull { it.name.equals(name, ignoreCase = true) } ?: LogLevel.WARN

    /** One per live cache, so plugin-level records match the cache's config. */
    private val logs = java.util.concurrent.ConcurrentHashMap<Long, MediaCacheLog>()

    /** One per live cache - the HTTP client, and so the cookie jar, it uses. */
    private val executors = java.util.concurrent.ConcurrentHashMap<Long, OkHttpExecutor>()

    /**
     * Hands Dart the session the cache would present to a URL, and takes back
     * the one the app's own client was given.
     *
     * Dart's `HttpClient` keeps cookies in the VM, so a Flutter app that logs
     * in through it leaves this jar empty and every cache request unauthorised
     * - unlike React Native, whose fetch is this jar. These two calls are what
     * close that gap; `MediaCacheHttpOverrides` drives them automatically.
     */
    private fun handleCookiesLoad(call: MethodCall, result: MethodChannel.Result) {
        val executor = executors[call.long("cachePtr")]
        val url = call.argument<String>("url")
        if (executor == null || url == null) {
            result.success("")
            return
        }
        result.success(executor.loadCookies(url))
    }

    private fun handleCookiesStore(call: MethodCall, result: MethodChannel.Result) {
        val executor = executors[call.long("cachePtr")]
        val url = call.argument<String>("url")
        val headers = call.argument<List<String>>("setCookie") ?: emptyList()
        if (executor != null && url != null && headers.isNotEmpty()) {
            executor.storeCookies(url, headers)
        }
        result.success(null)
    }

    /**
     * The log for whichever cache a call names. Silent when the call carries no
     * pointer or the cache is already gone - a diagnostic is never worth
     * failing, or delaying, the call it describes.
     */
    private fun logFor(call: MethodCall): MediaCacheLog {
        val ptr = call.argument<Number>("cachePtr")?.toLong() ?: return MediaCacheLog.SILENT
        return logs[ptr] ?: MediaCacheLog.SILENT
    }

    private fun handleDestroy(call: MethodCall, result: MethodChannel.Result) {
        val cachePtr = call.long("cachePtr")
        val connectivityPtr = call.long("connectivityPtr")
        unregisterStoragePressureReceiver(cachePtr)
        // Teardown ordering (defense-in-depth against a pooled-task
        // use-after-free):
        //   1. cancelAllDownloads - unblocks any `work` task parked inside a
        //      blocking NativeBridge.get/read so it returns promptly. Safe: the
        //      pointer is still alive here.
        //   2. drainBackgroundWork - wait until every submitted/queued pooled
        //      task has finished touching the native pointer.
        //   3. destroyCache - only now free it. The native ~MediaCache runs its
        //      own in-flight gate as a second layer for anything mid-JNI.
        // Dart's disposed-guard plus single-channel message ordering guarantee no
        // NEW call is submitted after this point, so draining is sufficient.
        NativeBridge.cancelAllDownloads(cachePtr)
        drainBackgroundWork()
        NativeBridge.destroyCache(cachePtr)
        if (connectivityPtr != 0L) {
            NativeBridge.destroyConnectivityObserver(connectivityPtr)
        }
        // After the teardown above, so anything it logs still has a route.
        logs.remove(cachePtr)
        executors.remove(cachePtr)
        result.success(null)
    }

    private fun handleGet(call: MethodCall, result: MethodChannel.Result) {
        val cachePtr = call.long("cachePtr")
        val url = call.string("url")
        // Absent ⇒ unset: the engine uses the entry's strategy, then the cache
        // default.
        val strategy = call.argument<String>("strategy")
        val strategyConfigJson = call.argument<String>("strategyConfigJson")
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
        // jni_bridge.cpp::Java_dev_mediacache_NativeBridge_get). The
        // value-domain is the C++ DownloadPriority enum (`0..3`); anything
        // outside that range falls through to the engine's default (Normal),
        // which is exactly what we want for callers on the channel path
        // that don't pass `priority` (omit ⇒ -1 ⇒ default Normal). Mirrors
        // FlutterMediaCachePlugin.mm::handleGet on iOS.
        val priority = call.argument<Int>("priority") ?: -1
        // Byte-range slice get() - half-open [start, end). Omitted ⇒ -1/-1 ⇒
        // whole-resource get. Maps to mc_get_options_t.from_bytes/to_bytes via
        // the trailing JNI params; mirrors media_cache_io.dart's FFI path.
        val fromBytes = call.argument<Number>("fromBytes")?.toLong() ?: -1L
        val toBytes = call.argument<Number>("toBytes")?.toLong() ?: -1L
        // Seconds window (progressive-MP4 slice get) - half-open [fromSeconds, toSeconds).
        // Omitted ⇒ -1/-1 (unset). Honoured only when no byte range is given; the
        // C++ core resolves it against the moov. Maps to from_seconds/to_sec.
        val fromSeconds = call.argument<Number>("fromSeconds")?.toDouble() ?: -1.0
        val toSeconds = call.argument<Number>("toSeconds")?.toDouble() ?: -1.0
        // Change-detection re-render stamp - trailing param on NativeBridge.get
        // (matches the JNI signature in jni_bridge.cpp). Accepted on get() for
        // full parity with put(); the C++ core writes it onto the entry on
        // every resolve. Omitted ⇒ null ⇒ unset.
        val version = call.argument<String>("version")
        // Per-call identity, minted by the Dart handle, so its `cancel()` can
        // withdraw just this caller instead of stopping a download that sibling
        // handles on the same key are still waiting for. Omitted ⇒ 0 ⇒ no
        // identity (the fetch still holds the download up while it runs).
        val requestId = call.argument<Number>("requestId")?.toLong() ?: 0L
        // Per-request negative cache override, sparse-merged over the cache
        // policy by the core. Omitted ⇒ null ⇒ use the cache policy.
        val negativeCacheJson = call.argument<String>("negativeCacheJson")

        runOffThread(result, logFor(call), call.method, getLane) {
            getReply(NativeBridge.get(
                cachePtr, url, strategy, strategyConfigJson, ttl,
                cacheKey, ignoreServerHeaders,
                tags, headerKeys, headerValues, null, pinned, includeQsInt,
                retryConfigJson, priority, fromBytes, toBytes,
                fromSeconds, toSeconds, version, requestId, negativeCacheJson,
                call.long("connectTimeoutMs"), call.long("stallTimeoutMs"),
                call.long("maxInMemoryBodyBytes"),
            ))
        }
    }

    /**
     * `{json, body}`: a network-only body crosses as a `Uint8List` beside the
     * JSON, so it is copied once rather than encoded into it.
     */
    private fun getReply(json: String): Map<String, Any?> {
        val parsed = org.json.JSONObject(json)
        val handle = parsed.optLong("bodyHandle", 0L)
        if (handle == 0L) return mapOf("json" to json)
        parsed.remove("bodyHandle")
        return mapOf("json" to parsed.toString(), "body" to NativeBridge.takeBody(handle))
    }

    private fun handlePut(call: MethodCall, result: MethodChannel.Result) {
        val cachePtr = call.long("cachePtr")
        val url = call.argument<String?>("url")
        // Flutter's standard codec carries `Uint8List` as `ByteArray` on
        // the JVM side - no base64 round-trip needed (only RN's old-arch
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
        val strategy = call.argument<String>("strategy")
        val strategyConfigJson = call.argument<String>("strategyConfigJson")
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

        runOffThread(result, logFor(call), call.method, getLane) {
            val resolvedCacheKey = NativeBridge.put(
                cachePtr, url, data, ttl, cacheKey, ignoreServerHeaders,
                tags, headerKeys, headerValues, pinned, includeQsInt,
                retryConfigJson, strategy, strategyConfigJson, priority,
                credentials, naming, filename, version,
            )
            resolvedCacheKey ?: throw IllegalStateException("mc_put failed")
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
        val strategy = call.argument<String>("strategy")
        val strategyConfigJson = call.argument<String>("strategyConfigJson")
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

        runOffThread(result, logFor(call), call.method, getLane) {
            val resolvedCacheKey = NativeBridge.putFromPath(
                cachePtr, url, srcPath, move, ttl, cacheKey, ignoreServerHeaders,
                tags, headerKeys, headerValues, pinned, includeQsInt,
                retryConfigJson, strategy, strategyConfigJson, priority,
                credentials, naming, filename, version,
            )
            resolvedCacheKey ?: throw IllegalStateException(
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

private fun MethodCall.strings(key: String): List<String> =
    argument<List<String>>(key) ?: emptyList()
