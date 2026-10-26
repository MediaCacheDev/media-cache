package dev.mediacache.reactnative

import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.ReadableArray
import com.facebook.react.bridge.ReadableMap
import com.facebook.react.bridge.WritableArray
import com.facebook.react.bridge.WritableMap
import com.facebook.react.bridge.ReadableType
import com.facebook.react.modules.core.DeviceEventManagerModule
import dev.mediacache.ByteRange
import dev.mediacache.CacheConfig
import dev.mediacache.CachedMedia
import dev.mediacache.CacheLocation
import dev.mediacache.CacheStrategy
import dev.mediacache.LogEvents
import dev.mediacache.LogFields
import dev.mediacache.LogLevel
import dev.mediacache.MediaCacheLog
import dev.mediacache.MediaCacheLogger
import dev.mediacache.DecayEvictionConfig
import dev.mediacache.DecayEvictionPolicy
import dev.mediacache.DownloadPriority
import dev.mediacache.EvictionPolicy
import dev.mediacache.EventCallback
import dev.mediacache.GetOptions
import dev.mediacache.IdleCacheDecayConfig
import dev.mediacache.InvalidationMode
import dev.mediacache.MediaCacheException
import dev.mediacache.NegativeCacheConfig
import dev.mediacache.KeyedEventCallback
import dev.mediacache.LFUEvictionPolicy
import dev.mediacache.LRUEvictionPolicy
import dev.mediacache.MediaCache
import dev.mediacache.NativeBridge
import dev.mediacache.NativeCustomCachePlugin
import dev.mediacache.NativeCustomEvictionPolicy
import dev.mediacache.ProactiveSweepConfig
import dev.mediacache.RetryConfig
import dev.mediacache.SecondsRange
import dev.mediacache.TransportTimeouts
import dev.mediacache.VideoShape
import dev.mediacache.VideoDownloadMode
import dev.mediacache.VideoPrefetchConfig
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit

class MediaCacheModule(reactContext: ReactApplicationContext) : MediaCacheModuleSpec(reactContext) {

    companion object {
        const val NAME = "MediaCacheNative"

        private val sharedInstances = mutableMapOf<Int, MediaCache>()

        fun getCacheInstance(instanceId: Int): MediaCache? = sharedInstances[instanceId]

        // Results with no file (network-only, or stored by an adapter that
        // keeps no files) handed to JS, by the token `get` returned as
        // `heldBody`. Holding the result keeps its content:// src open until JS
        // calls `cache.release(cacheKey)` or, where JSI is installed, collects it.
        private class HeldBody(val instanceId: Int, val media: CachedMedia)
        private val heldBodies = java.util.concurrent.ConcurrentHashMap<String, HeldBody>()

        /**
         * Called from JNI (`mediacache_jsi.cpp`) and [readHeldBody]. Null once
         * released; a stored body that is no longer stored is null too.
         */
        @JvmStatic
        fun heldBytes(token: String): ByteArray? {
            val media = heldBodies[token]?.media ?: return null
            return try { media.data() } catch (_: java.io.IOException) { null }
        }

        /** Called from JNI when JS collects the result, and from [releaseHeldBody]. */
        @JvmStatic
        fun releaseHeld(token: String) {
            heldBodies.remove(token)?.media?.release()
        }

        /** Every body [instanceId] handed out for [cacheKey], or for any key when it is null. */
        private fun releaseHeld(instanceId: Int, cacheKey: String?) {
            heldBodies.entries.removeIf { (_, held) ->
                val matches = held.instanceId == instanceId && (cacheKey == null || held.media.cacheKey == cacheKey)
                if (matches) held.media.release()
                matches
            }
        }

        // The JNI library that hosts `nativeInstallJSI`. The library is built
        // alongside (and packaged with) the codegen-generated TurboModule lib
        // in `android/src/main/jni/CMakeLists.txt`. Loaded lazily on first
        // `installJSI()` call so the rest of the module works even when
        // android.os.Process is missing the symbol (extremely rare - would
        // mean an incompatible RN version with no Hermes JSI).
        @Volatile private var jniLoaded = false
        private val jniLoadLock = Any()

        @JvmStatic external fun nativeInstallJSI(jsiRuntimePtr: Long): Boolean

        // Pump the (instanceId → MediaCache*) registry that the JSI
        // `__mc_writeBytes` host fn reads. Called from `create()` and
        // `destroy()` below so the JS-thread fast path can resolve a
        // cache pointer without re-entering JNI/Kotlin. Defined in
        // `mediacache_jsi.cpp` next to the JSI installer.
        //
        // Tolerates the JNI library not being loaded (best-effort) so a
        // build that skipped CMake (e.g. unit tests, mocked native
        // module) still works for everything except the JSI fast path.
        @JvmStatic external fun nativeRegisterInstance(instanceId: Int, nativePtr: Long)
        @JvmStatic external fun nativeUnregisterInstance(instanceId: Int)

        private fun ensureJniLoaded(): Boolean {
            if (jniLoaded) return true
            synchronized(jniLoadLock) {
                if (jniLoaded) return true
                return try {
                    System.loadLibrary("react_codegen_mediacache")
                    jniLoaded = true
                    true
                } catch (_: Throwable) {
                    false
                }
            }
        }
    }

    override fun getName() = NAME

    // Concurrent: written on the executor, read there and on the JS thread by
    // the blocking methods.
    private val instances = java.util.concurrent.ConcurrentHashMap<Int, MediaCache>()
    private var nextInstanceId = 1

    // One native `EventCallback` is registered per (instanceId, eventType[,
    // key]) and reference-counted across all JS-side subscribers. Without
    // refcounting, each `on()` call would install its own native callback, and
    // every C++ event would be emitted K times to the RN bridge (K = JS
    // subscribers to that type) - every JS handler would then fire K times per
    // real event.
    //
    // The inner key is a `subKey` (see [subKeyFor]) rather than a bare event
    // type, so a cache-wide subscription and a per-key one refcount
    // separately and tear down through the same code.
    private data class SharedEventSub(val nativeId: Int, var refCount: Int)
    private val sharedSubs = mutableMapOf<Int, MutableMap<String, SharedEventSub>>()
    private val listenerTypeMap = mutableMapOf<Int, MutableMap<Int, String>>()
    private val instanceSessions = mutableMapOf<Int, MutableMap<Int, Long>>()
    private var nextListenerId = 1
    private var nextSessionId = 1

    /**
     * Names a shared native subscription. A null [cacheKey] means "every key"; the
     * separator is a unit separator so it cannot collide with a cache key.
     */
    private fun subKeyFor(eventType: Int, cacheKey: String?): String =
        if (cacheKey == null) eventType.toString() else "$eventType\u001f$cacheKey"

    // ── Per-video member stores (stateful handles) + signed-URL round-trip ──
    private val videoStores = java.util.concurrent.ConcurrentHashMap<Int, dev.mediacache.VideoMemberStore>()
    private val videoStoreInstance = java.util.concurrent.ConcurrentHashMap<Int, Int>()
    private val nextVideoStoreId = java.util.concurrent.atomic.AtomicInteger(1)

    /** A reply pushed by JS for a parked native resolver call. */
    private data class SignedUrlReply(val url: String?, val expiresAt: Long, val failed: Boolean)
    private val pendingSignedUrls =
        java.util.concurrent.ConcurrentHashMap<Int, java.util.concurrent.ArrayBlockingQueue<SignedUrlReply>>()
    private val nextSignedUrlRequestId = java.util.concurrent.atomic.AtomicInteger(1)

    // Everything that is quick, or that must never be made to wait: teardown,
    // listener bookkeeping, stats, invalidation. Unbounded on purpose - a
    // `destroyCache` that queued behind the calls it is supposed to force-cancel
    // would deadlock, which is exactly why the lanes below are separate pools
    // rather than a cap on this one.
    private val executor: ExecutorService = Executors.newCachedThreadPool()

    /**
     * Bounded lanes for the calls that block inside libmediacache.
     *
     * A `get()` holds its thread for as long as the download it is waiting on, and
     * since refcounted cancellation that wait is no longer cut short by the caller
     * giving up (see docs/refcounted-cancellation-design.md §4.3). On a cached
     * thread pool each new call spawns another thread, so a screen that mounts and
     * cancels the same URL through one long download grows the pool without limit -
     * a thread and its stack per abandoned caller, until `pthread_create` fails.
     * The standalone Android SDK parks these on `Dispatchers.IO`, which is capped
     * at 64; this module bypasses that by calling `getBlocking` itself, so it needs
     * its own ceiling.
     *
     * Queued work holds no thread: a bounded `ThreadPoolExecutor` over an unbounded
     * queue only ever runs `width` tasks at once. Core threads time out so an idle
     * app pays nothing for the ceiling.
     *
     * Two lanes, matching the iOS module: a long `warmVideoSection` must not be
     * able to fill the lane `get()` needs, and vice versa.
     */
    private fun boundedLane(name: String, width: Int): ExecutorService {
        val counter = java.util.concurrent.atomic.AtomicInteger(1)
        return ThreadPoolExecutor(
            width, width, 60L, TimeUnit.SECONDS, LinkedBlockingQueue()
        ) { runnable -> Thread(runnable, "mediacache-rn-$name-${counter.getAndIncrement()}") }
            .apply { allowCoreThreadTimeOut(true) }
    }

    // `get()` / `put()` / `putFromPath()`. Wide enough that parallel callers still
    // race into libmediacache's leader gate - the §P1.5g dedup contract uses K=5,
    // under the floor of 8.
    private val getLane: ExecutorService = boundedLane(
        "get",
        minOf(maxOf(Runtime.getRuntime().availableProcessors() * 4, 8), 32)
    )

    // The video-store control plane, which parks on signed-URL resolver round-trips
    // and on long warms. Narrower: one player's control plane never needs more.
    private val videoLane: ExecutorService = boundedLane("video", 8)

    // Delegated to the SDK so that React Native, Capacitor and Flutter cannot
    // drift: this used to be its own copy of the mapping, and `files` resolved
    // to `filesDir`, which Android Auto Backup uploads to the user's Drive
    // quota - for bytes the app can re-download.
    private fun resolveBasePath(name: String, location: String): String =
        CacheLocation.resolveBasePath(
            reactApplicationContext,
            CacheLocation.fromWire(location) ?: CacheLocation.CACHE,
            name,
        )

    private fun getInstance(instanceId: Int): MediaCache {
        return instances[instanceId]
            ?: throw IllegalArgumentException("No cache instance with id $instanceId")
    }

    /**
     * One per live cache, built from the same config the cache itself got, so
     * that the bridge's own records - a promise rejected because a handle
     * vanished, an event that could not be delivered - land at the same level
     * and in the same sink as everything below them.
     */
    private val logs = java.util.concurrent.ConcurrentHashMap<Int, MediaCacheLog>()

    /** Silent rather than throwing: a log line is never worth failing a call. */
    private fun logFor(instanceId: Int): MediaCacheLog = logs[instanceId] ?: MediaCacheLog.SILENT

    /**
     * A sink that carries records from the Kotlin SDK and the C++ core under it
     * up to the app's JavaScript logger, so one sink installed in JS covers the
     * whole stack rather than just its JavaScript third.
     *
     * Called from arbitrary native threads - download, eviction, JNI - and the
     * emitter is thread-safe, so no hop is needed. Levelling and URL redaction
     * already happened before the record got here.
     */
    private fun logForwarderFor(instanceId: Int) = dev.mediacache.MediaCacheLogger { level, event, context ->
        val params = Arguments.createMap().apply {
            putInt("instanceId", instanceId)
            putString("level", level.name.lowercase())
            putString("event", event)
            putMap("context", logContextToMap(context))
        }
        try {
            reactApplicationContext
                .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
                .emit("MediaCacheLogEvent", params)
        } catch (e: Exception) {
            // The JS side is gone (reload, teardown) or the bridge is busy. The
            // record is lost, and reporting the loss through the same broken
            // route would not work - logcat is the honest fallback here.
            android.util.Log.w("MediaCache", "log forwarding failed: ${e.message}") // log-sink-fallback
        }
    }

    /**
     * Flattens a record's fields onto the JS bridge. Longs become doubles
     * because that is what the bridge carries; anything unrecognised is
     * stringified rather than dropped, since a field only ever appears in a log
     * line and losing it silently defeats the point.
     */
    private fun logContextToMap(context: Map<String, Any?>): WritableMap {
        val map = Arguments.createMap()
        for ((key, value) in context) {
            when (value) {
                null -> map.putNull(key)
                is String -> map.putString(key, value)
                is Boolean -> map.putBoolean(key, value)
                is Int -> map.putInt(key, value)
                is Long -> map.putDouble(key, value.toDouble())
                is Double -> map.putDouble(key, value)
                is Float -> map.putDouble(key, value.toDouble())
                is Throwable -> map.putString(key, value.toString())
                else -> map.putString(key, value.toString())
            }
        }
        return map
    }

    // --- JSI fast path for CachedMedia.data()/.text()/.json() ---
    //
    // Synchronous (mirrors the sync TurboModule method on iOS). Resolves the
    // active `jsi::Runtime *` via `javaScriptContextHolder` and hands it to
    // the JNI side, which installs `globalThis.__mc_readBytes`.
    //
    // Returns `false` (and JS falls back to `fetch(src)`) when:
    //   - the JNI library failed to load (e.g. unbundled prebuilt mismatch),
    //   - no JS context is available (catalyst instance not running),
    //   - we're invoked off the JS thread (installing host fns off-thread is
    //     undefined behaviour - better to fall back than crash later).
    //
    // Idempotent at the native layer: repeat installs replace the existing
    // global with an equivalent host fn.
    @Volatile private var jsiInstalled = false

    @ReactMethod(isBlockingSynchronousMethod = true)
    override fun installJSI(): Boolean {
        if (jsiInstalled) return true
        if (!ensureJniLoaded()) return false

        val ctx = reactApplicationContext ?: return false
        val holder = ctx.javaScriptContextHolder ?: return false
        val runtimePtr = holder.get()
        if (runtimePtr == 0L) return false

        // Sync TurboModule methods run on the JS thread on new arch; on old
        // arch the React method queue is *not* the JS thread. We refuse to
        // install off-thread to keep the JSI contract intact.
        if (!ctx.isOnJSQueueThread) return false

        return try {
            val ok = nativeInstallJSI(runtimePtr)
            if (ok) jsiInstalled = true
            ok
        } catch (_: Throwable) {
            false
        }
    }

    // --- Lifecycle ---

    @ReactMethod
    override fun create(config: ReadableMap, promise: Promise) {
        executor.execute {
            try {
                // Reserved before the cache is built so the logger can tag the
                // records the constructor itself emits.
                val id = synchronized(this) { nextInstanceId++ }
                val name = config.getString("name") ?: CacheLocation.DEFAULT_NAME
                val location = config.getString("location") ?: "cache"
                val basePath = if (config.hasKey("basePath") && !config.isNull("basePath")) {
                    config.getString("basePath")!!
                } else {
                    resolveBasePath(name, location)
                }
                val maxSizeBytes = if (config.hasKey("maxSizeBytes")) config.getDouble("maxSizeBytes").toLong()
                    else 500L * 1024 * 1024
                val strategy = strategyFromWire(config, "strategy") ?: CacheStrategy.CacheFirst
                val strategies = if (config.hasKey("strategies") && config.getType("strategies") == ReadableType.Array) {
                    val list = config.getArray("strategies")!!
                    (0 until list.size()).mapNotNull { i ->
                        if (list.getType(i) == ReadableType.Map) list.getMap(i)?.let { strategyFromDescriptor(it) } else null
                    }
                } else emptyList()
                val ttl: Long? = if (config.hasKey("ttl")) config.getDouble("ttl").toLong() else null
                val maxConcurrentDownloads = if (config.hasKey("maxConcurrentDownloads"))
                    config.getInt("maxConcurrentDownloads") else 0
                val cleanupIntervalMs = if (config.hasKey("cleanupIntervalMs"))
                    config.getDouble("cleanupIntervalMs").toLong() else 3_600_000L
                val downloadProgressIntervalMs = if (config.hasKey("downloadProgressIntervalMs"))
                    config.getInt("downloadProgressIntervalMs") else 100
                val downloadProgressMinBytes = if (config.hasKey("downloadProgressMinBytes"))
                    config.getDouble("downloadProgressMinBytes").toLong() else 0L
                val cacheProgressIntervalMs = if (config.hasKey("cacheProgressIntervalMs"))
                    config.getInt("cacheProgressIntervalMs") else 100
                val cacheProgressMinBytes = if (config.hasKey("cacheProgressMinBytes"))
                    config.getDouble("cacheProgressMinBytes").toLong() else 0L
                val logLevel = when {
                    config.hasKey("logLevel") ->
                        LogLevel.entries.firstOrNull {
                            it.name.equals(config.getString("logLevel"), ignoreCase = true)
                        } ?: LogLevel.WARN
                    // Legacy: `debug: true` predates levels and meant "verbose".
                    config.hasKey("debug") && config.getBoolean("debug") -> LogLevel.DEBUG
                    else -> LogLevel.WARN
                }
                val redactUrls = !config.hasKey("redactUrls") || config.getBoolean("redactUrls")
                val forwardTrace = config.hasKey("forwardTrace") && config.getBoolean("forwardTrace")
                // No JS sink means no reason to pay for the crossing: with a
                // null logger the Kotlin SDK and the core both write straight
                // to logcat, which `npx react-native log-android` already shows.
                val jsLogger =
                    if (config.hasKey("forwardLogs") && config.getBoolean("forwardLogs")) {
                        logForwarderFor(id)
                    } else null
                // The bridge logs to wherever the cache does: up to JS when the
                // app installed a sink there, logcat otherwise.
                logs[id] = MediaCacheLog(
                    sink = jsLogger ?: MediaCacheLogger.logcat(),
                    threshold = logLevel,
                    redactUrls = redactUrls,
                )
                val ignoreServerHeaders = config.hasKey("ignoreServerHeaders") && config.getBoolean("ignoreServerHeaders")
                val cookies = if (config.hasKey("cookies")) config.getBoolean("cookies") else true
                val includeQueryString = if (config.hasKey("includeQueryString")) config.getBoolean("includeQueryString") else true
                // Stale-if-error window (C-ABI encoding: -1 unlimited / 0 never / >0 s).
                val staleIfError: Long? = if (config.hasKey("staleIfError"))
                    config.getDouble("staleIfError").toLong() else null
                val maxInMemoryBodyBytes = requestMaxInMemoryBodyBytes(config)

                val decayHalfLifeMs = if (config.hasKey("decayHalfLifeMs"))
                    config.getDouble("decayHalfLifeMs").toLong() else 604_800_000L
                val sizeWeight = if (config.hasKey("sizeWeight")) config.getDouble("sizeWeight") else 0.0
                val ageWeight = if (config.hasKey("ageWeight")) config.getDouble("ageWeight") else 0.0

                val evictionPolicy: EvictionPolicy
                if (config.hasKey("evictionPolicy") && config.getType("evictionPolicy") == ReadableType.Map) {
                    val epMap = config.getMap("evictionPolicy")!!
                    val policyType = if (epMap.hasKey("type")) epMap.getString("type") ?: "decay" else "decay"
                    val policyConfig = mutableMapOf<String, Any>()
                    val iter = epMap.keySetIterator()
                    while (iter.hasNextKey()) {
                        val key = iter.nextKey()
                        if (key != "type") {
                            when (epMap.getType(key)) {
                                ReadableType.Boolean -> policyConfig[key] = epMap.getBoolean(key)
                                ReadableType.Number -> policyConfig[key] = epMap.getDouble(key)
                                ReadableType.String -> policyConfig[key] = epMap.getString(key)!!
                                else -> {}
                            }
                        }
                    }
                    evictionPolicy = when (policyType) {
                        "lru" -> LRUEvictionPolicy()
                        "lfu" -> LFUEvictionPolicy()
                        "decay" -> DecayEvictionPolicy(
                            DecayEvictionConfig(
                                decayHalfLifeMs = (policyConfig["decayHalfLifeMs"] as? Number)?.toLong() ?: decayHalfLifeMs,
                                sizeWeight = (policyConfig["sizeWeight"] as? Number)?.toDouble() ?: sizeWeight,
                                ageWeight = (policyConfig["ageWeight"] as? Number)?.toDouble() ?: ageWeight,
                            )
                        )
                        else -> {
                            if (NativeBridge.hasEvictionPolicyFactory(policyType))
                                NativeCustomEvictionPolicy(policyType, policyConfig)
                            else DecayEvictionPolicy()
                        }
                    }
                } else {
                    val evictionPolicyStr = if (config.hasKey("evictionPolicy")) config.getString("evictionPolicy") ?: "decay" else "decay"
                    evictionPolicy = when (evictionPolicyStr) {
                        "lru" -> LRUEvictionPolicy()
                        "lfu" -> LFUEvictionPolicy()
                        "decay" -> DecayEvictionPolicy(
                            DecayEvictionConfig(
                                decayHalfLifeMs = decayHalfLifeMs,
                                sizeWeight = sizeWeight,
                                ageWeight = ageWeight,
                            )
                        )
                        else -> {
                            if (NativeBridge.hasEvictionPolicyFactory(evictionPolicyStr))
                                NativeCustomEvictionPolicy(evictionPolicyStr)
                            else DecayEvictionPolicy(
                                DecayEvictionConfig(
                                    decayHalfLifeMs = decayHalfLifeMs,
                                    sizeWeight = sizeWeight,
                                    ageWeight = ageWeight,
                                )
                            )
                        }
                    }
                }

                val pSweepEnabled = config.hasKey("proactiveSweepEnabled") && config.getBoolean("proactiveSweepEnabled")
                val pSweepTarget = if (config.hasKey("proactiveSweepTargetPct")) config.getDouble("proactiveSweepTargetPct") else 50.0
                val pSweepInterval = if (config.hasKey("proactiveSweepIntervalHours")) config.getDouble("proactiveSweepIntervalHours") else 24.0
                val idEnabled = config.hasKey("idleDecayEnabled") && config.getBoolean("idleDecayEnabled")
                val idHalfLife = if (config.hasKey("idleDecayHalfLifeDays")) config.getDouble("idleDecayHalfLifeDays") else 7.0
                val idMinBudget = if (config.hasKey("idleDecayMinBudgetBytes")) config.getDouble("idleDecayMinBudgetBytes").toLong() else 0L
                val idSweepInterval = if (config.hasKey("idleDecaySweepIntervalHours")) config.getDouble("idleDecaySweepIntervalHours") else 12.0

                val plugins = mutableListOf<NativeCustomCachePlugin>()
                if (config.hasKey("plugins") && config.getType("plugins") == ReadableType.Array) {
                    val pluginArr = config.getArray("plugins")
                    if (pluginArr != null) {
                        for (i in 0 until pluginArr.size()) {
                            if (pluginArr.getType(i) != ReadableType.Map) continue
                            val pMap = pluginArr.getMap(i) ?: continue
                            val pType = if (pMap.hasKey("type")) pMap.getString("type") else null
                            if (pType.isNullOrBlank()) continue
                            val pConfig = mutableMapOf<String, Any>()
                            val pIter = pMap.keySetIterator()
                            while (pIter.hasNextKey()) {
                                val key = pIter.nextKey()
                                if (key == "type") continue
                                when (pMap.getType(key)) {
                                    ReadableType.Boolean -> pConfig[key] = pMap.getBoolean(key)
                                    ReadableType.Number -> pConfig[key] = pMap.getDouble(key)
                                    ReadableType.String -> pConfig[key] = pMap.getString(key)!!
                                    else -> {}
                                }
                            }
                            plugins.add(NativeCustomCachePlugin(pType, pConfig))
                        }
                    }
                }

                val retryConfig = if (config.hasKey("retryConfigJson") && !config.isNull("retryConfigJson"))
                    RetryConfig.fromJsonString(config.getString("retryConfigJson")) else null

                val negativeCacheConfig =
                    if (config.hasKey("negativeCacheJson") && !config.isNull("negativeCacheJson"))
                        NegativeCacheConfig.fromJsonString(config.getString("negativeCacheJson")) else null
                val timeouts = requestTimeouts(config)

                // Pluggable storage/index backends (design §11). The JS layer
                // sends a type name + a scalar JSON object string; flatten it to
                // a Map for CacheConfig. Only scalars cross - never bytes.
                fun adapterTypeOf(key: String): String? =
                    if (config.hasKey(key) && !config.isNull(key))
                        config.getString(key)?.takeIf { it.isNotBlank() } else null
                fun adapterConfigOf(key: String): Map<String, Any>? {
                    if (!config.hasKey(key) || config.isNull(key)) return null
                    val json = config.getString(key)?.takeIf { it.isNotBlank() } ?: return null
                    return try {
                        val obj = org.json.JSONObject(json)
                        buildMap {
                            obj.keys().forEach { k -> obj.opt(k)?.let { put(k, it) } }
                        }
                    } catch (_: Exception) { null }
                }
                val storageAdapterType = adapterTypeOf("storageAdapterType")
                val storageAdapterConfig = adapterConfigOf("storageAdapterConfigJson")
                val indexAdapterType = adapterTypeOf("indexAdapterType")
                val indexAdapterConfig = adapterConfigOf("indexAdapterConfigJson")

                // Index write cadence + cross-realm coherence (index-persistence §5).
                val indexPersistence = if (config.hasKey("indexPersistence") &&
                    config.getType("indexPersistence") == ReadableType.Map
                ) {
                    val m = config.getMap("indexPersistence")!!
                    dev.mediacache.IndexPersistenceConfig(
                        mode = m.getString("mode") ?: "auto",
                        debounceMs = if (m.hasKey("debounceMs")) m.getDouble("debounceMs").toLong() else 100L,
                        maxDelayMs = if (m.hasKey("maxDelayMs")) m.getDouble("maxDelayMs").toLong() else 1000L,
                        maxBatch = if (m.hasKey("maxBatch")) m.getInt("maxBatch") else 256,
                    )
                } else null
                val indexCoherence = if (config.hasKey("indexCoherence") &&
                    config.getType("indexCoherence") == ReadableType.Map
                ) {
                    val m = config.getMap("indexCoherence")!!
                    dev.mediacache.IndexCoherenceConfig(
                        shared = m.hasKey("shared") && m.getBoolean("shared"),
                        readThrough = m.hasKey("readThrough") && m.getBoolean("readThrough"),
                        staleMs = if (m.hasKey("staleMs")) m.getDouble("staleMs").toLong() else 0L,
                    )
                } else null
                // Storage-pressure eviction (storage-pressure design §2.1).
                val storagePressure = if (config.hasKey("storagePressure") &&
                    config.getType("storagePressure") == ReadableType.Map
                ) {
                    val m = config.getMap("storagePressure")!!
                    dev.mediacache.StoragePressureConfig(
                        enabled = m.hasKey("enabled") && m.getBoolean("enabled"),
                        thresholdBytes = if (m.hasKey("thresholdBytes")) m.getDouble("thresholdBytes").toLong() else 1024L * 1024 * 1024,
                        targetFreeBytes = if (m.hasKey("targetFreeBytes")) m.getDouble("targetFreeBytes").toLong() else 2L * 1024 * 1024 * 1024,
                        minBudgetBytes = if (m.hasKey("minBudgetBytes")) m.getDouble("minBudgetBytes").toLong() else 10L * 1024 * 1024,
                        aggressiveness = m.getString("aggressiveness") ?: "moderate",
                        cooldownMs = if (m.hasKey("cooldownMs")) m.getDouble("cooldownMs").toLong() else 60_000L,
                    )
                } else dev.mediacache.StoragePressureConfig()
                // Index sync. JS always sends the group, so the absent branch
                // only covers an older JS half talking to a newer native one -
                // the Kotlin defaults are the same defaults, so it lands in the
                // same place.
                val syncCfg = if (config.hasKey("sync") &&
                    config.getType("sync") == ReadableType.Map
                ) {
                    val m = config.getMap("sync")!!
                    dev.mediacache.SyncConfig(
                        onStartup = !m.hasKey("onStartup") || m.getBoolean("onStartup"),
                        periodic = m.hasKey("periodic") && m.getBoolean("periodic"),
                        intervalMs = if (m.hasKey("intervalMs")) m.getDouble("intervalMs").toLong() else 3_600_000L,
                        removeOrphanedFiles = m.hasKey("removeOrphanedFiles") && m.getBoolean("removeOrphanedFiles"),
                    )
                } else dev.mediacache.SyncConfig()

                val cache = MediaCache(CacheConfig(
                    basePath = basePath,
                    layout = if (config.hasKey("layout")) config.getString("layout") ?: "mirror" else "mirror",
                    naming = if (config.hasKey("naming")) config.getString("naming") ?: "original" else "original",
                    maxSizeBytes = maxSizeBytes,
                    strategy = strategy,
                    strategies = strategies,
                    ttl = ttl,
                    maxConcurrentDownloads = maxConcurrentDownloads,
                    cleanupIntervalMs = cleanupIntervalMs,
                    downloadProgressIntervalMs = downloadProgressIntervalMs,
                    downloadProgressMinBytes = downloadProgressMinBytes,
                    cacheProgressIntervalMs = cacheProgressIntervalMs,
                    cacheProgressMinBytes = cacheProgressMinBytes,
                    logLevel = logLevel,
                    logger = jsLogger,
                    forwardTrace = forwardTrace,
                    redactUrls = redactUrls,
                    ignoreServerHeaders = ignoreServerHeaders,
                    cookies = cookies,
                    retry = retryConfig,
                    timeouts = timeouts,
                    negativeCache = negativeCacheConfig,
                    evictionPolicy = evictionPolicy,
                    proactiveSweep = ProactiveSweepConfig(pSweepEnabled, pSweepTarget, pSweepInterval),
                    idleCacheDecay = IdleCacheDecayConfig(idEnabled, idHalfLife, idMinBudget, idSweepInterval),
                    // JS sends null for a shape nobody chose, which the
                    // resolver treats differently from an explicit WHOLE.
                    videoStorageMode = VideoShape.fromWire(
                        if (config.hasKey("videoStorageMode")) config.getString("videoStorageMode") else null),
                    videoEvictionMode = VideoShape.fromWire(
                        if (config.hasKey("videoEvictionMode")) config.getString("videoEvictionMode") else null),
                    chunkSizeBytes = if (config.hasKey("chunkSizeBytes"))
                        config.getDouble("chunkSizeBytes").toLong() else 4L * 1024 * 1024,
                    videoPrefetch = VideoPrefetchConfig(
                        downloadMode = if (config.getString("videoDownloadMode") == "full")
                            VideoDownloadMode.FULL else VideoDownloadMode.PROGRESSIVE,
                        prefetchBytes = if (config.hasKey("videoPrefetchBytes")) config.getDouble("videoPrefetchBytes").toLong() else 0L,
                        prefetchSeconds = if (config.hasKey("videoPrefetchSeconds")) config.getDouble("videoPrefetchSeconds").toLong() else 0L,
                        fetchAheadSeconds = if (config.hasKey("videoFetchAheadSeconds")) config.getDouble("videoFetchAheadSeconds").toLong() else 0L,
                    ),
                    includeQueryString = includeQueryString,
                    staleIfError = staleIfError,
                    maxInMemoryBodyBytes = maxInMemoryBodyBytes,
                    plugins = plugins,
                    storageAdapterType = storageAdapterType,
                    storageAdapterConfig = storageAdapterConfig,
                    indexAdapterType = indexAdapterType,
                    indexAdapterConfig = indexAdapterConfig,
                    indexPersistence = indexPersistence,
                    indexCoherence = indexCoherence,
                    storagePressure = storagePressure,
                    sync = syncCfg,
                ))
                // Event-driven trigger: the OS low-storage broadcast feeds the
                // check directly (Android is the only platform with a real
                // signal - storage-pressure design §4). No-op when disabled.
                if (storagePressure.enabled) {
                    cache.registerStoragePressureReceiver(reactApplicationContext)
                }
                synchronized(this) {
                    instances[id] = cache
                    sharedInstances[id] = cache
                    sharedSubs[id] = mutableMapOf()
                    listenerTypeMap[id] = mutableMapOf()
                    instanceSessions[id] = mutableMapOf()
                }
                // Publish to the JSI fast-path registry so JS can call
                // `cache.put(url, ArrayBuffer, opts)` and skip the
                // base64-over-bridge round-trip. Best-effort - if the
                // JNI library failed to load, the JSI write path stays
                // disabled but the bridge fallback still works. Paired
                // with `nativeUnregisterInstance` in `destroy()`.
                if (ensureJniLoaded()) {
                    try {
                        nativeRegisterInstance(id, cache.getNativePtr())
                    } catch (t: Throwable) {
                        // The bridge fallback still works, so nothing breaks -
                        // but every put now pays a base64 round-trip, and that
                        // shows up as "puts are slow" with no other clue.
                        logFor(id).warn(LogEvents.CONFIG_OPTION_DOWNGRADED) {
                            mapOf(
                                LogFields.FIELD to "jsi",
                                LogFields.REASON to "register-threw",
                                LogFields.ERROR to t.toString(),
                            )
                        }
                    }
                } else {
                    logFor(id).debug(LogEvents.CONFIG_OPTION_DOWNGRADED) {
                        mapOf(LogFields.FIELD to "jsi", LogFields.REASON to "jni-not-loaded")
                    }
                }
                promise.resolve(id)
            } catch (e: Exception) {
                promise.reject("CREATE_ERROR", e.message, e)
            }
        }
    }

    @ReactMethod
    override fun destroy(instanceId: Double, promise: Promise) {
        executor.execute {
            try {
                val id = instanceId.toInt()
                // Pull the cache out of the JSI registry *before* the
                // Kotlin `cache.destroy()` call frees the C++ pointer.
                // The registry mutex serialises with any racing JSI put
                // on the JS thread, so once unregister returns no host
                // fn invocation can resolve a freed pointer.
                if (jniLoaded) {
                    try {
                        nativeUnregisterInstance(id)
                    } catch (t: Throwable) {
                        // Serious: the JSI registry is what stops a `put` on the
                        // JS thread resolving a pointer we are about to free. If
                        // this failed, a later put can reach freed memory, and
                        // the resulting crash will point anywhere but here.
                        logFor(id).error(LogEvents.BRIDGE_CALL_FAILED) {
                            mapOf(
                                LogFields.METHOD to "nativeUnregisterInstance",
                                LogFields.ERROR to t.toString(),
                            )
                        }
                    }
                }
                releaseHeld(id, null)
                instanceSessions.remove(id)?.values?.forEach { NativeBridge.destroySession(it) }
                // Release any per-video member stores owned by this instance
                // BEFORE the cache pointer is freed - they borrow its storage.
                videoStoreInstance.entries
                    .filter { it.value == id }
                    .map { it.key }
                    .forEach { storeId ->
                        videoStoreInstance.remove(storeId)
                        videoStores.remove(storeId)?.let { store ->
                            try {
                                store.close()
                            } catch (t: Throwable) {
                                // Teardown continues either way; a store that
                                // failed to close is native memory that stays
                                // held for the life of the process.
                                logFor(id).warn(LogEvents.BRIDGE_CALL_FAILED) {
                                    mapOf(
                                        LogFields.METHOD to "videoMemberStore.close",
                                        LogFields.ERROR to t.toString(),
                                    )
                                }
                            }
                        }
                    }
                sharedInstances.remove(id)
                instances.remove(id)?.let { cache ->
                    val ptr = cache.getNativePtr()
                    sharedSubs.remove(id)?.values?.forEach { NativeBridge.removeEvent(ptr, it.nativeId) }
                    listenerTypeMap.remove(id)
                    cache.destroy()
                }
                // Last: everything above may still want to log.
                logs.remove(id)
                promise.resolve(null)
            } catch (e: Exception) {
                promise.reject("DESTROY_ERROR", e.message, e)
            }
        }
    }

    // --- Core API ---

    @ReactMethod
    override fun has(instanceId: Double, cacheKey: String, promise: Promise) {
        executor.execute {
            try {
                promise.resolve(getInstance(instanceId.toInt()).has(cacheKey))
            } catch (e: Exception) {
                promise.reject("HAS_ERROR", e.message, e)
            }
        }
    }

    @ReactMethod
    override fun get(instanceId: Double, url: String, options: ReadableMap, promise: Promise) {
        getLane.execute {
            try {
                val opts = GetOptions(
                    strategy = requestStrategy(options),
                    ttl = if (options.hasKey("ttl")) options.getDouble("ttl").toLong() else null,
                    cacheKey = if (options.hasKey("cacheKey")) options.getString("cacheKey") else null,
                    ignoreServerHeaders = options.hasKey("ignoreServerHeaders") && options.getBoolean("ignoreServerHeaders"),
                    tags = if (options.hasKey("tags")) {
                        val arr = options.getArray("tags")
                        (0 until (arr?.size() ?: 0)).mapNotNull { arr?.getString(it) }
                    } else emptyList(),
                    headers = if (options.hasKey("headers")) {
                        val hMap = options.getMap("headers")
                        val iter = hMap?.keySetIterator()
                        val result = mutableMapOf<String, String>()
                        while (iter?.hasNextKey() == true) {
                            val k = iter.nextKey()
                            hMap?.getString(k)?.let { result[k] = it }
                        }
                        result
                    } else emptyMap(),
                    pinned = options.hasKey("pinned") && options.getBoolean("pinned"),
                    includeQueryString = if (options.hasKey("includeQueryString")) options.getBoolean("includeQueryString") else null,
                    retry = if (options.hasKey("retryConfigJson") && !options.isNull("retryConfigJson"))
                        RetryConfig.fromJsonString(options.getString("retryConfigJson")) else null,
                    timeouts = requestTimeouts(options),
                    maxInMemoryBodyBytes = requestMaxInMemoryBodyBytes(options),
                    negativeCache =
                        if (options.hasKey("negativeCacheJson") && !options.isNull("negativeCacheJson"))
                            NegativeCacheConfig.fromJsonString(options.getString("negativeCacheJson")) else null,
                    // Per-request download priority (Bucket B5 - closes the gap
                    // where the JS layer was sending an int but the bridge
                    // wasn't reading it). JS maps 'high'/'normal'/'low'/'background'
                    // → 0/1/2/3 (see PRIORITY_MAP in MediaCache.ts), matching the
                    // C++ DownloadPriority enum order. Anything outside 0..3 falls
                    // through to NORMAL - matches the JNI bridge's range check.
                    priority = if (options.hasKey("priority")) {
                        DownloadPriority.entries.getOrElse(options.getInt("priority")) {
                            DownloadPriority.NORMAL
                        }
                    } else DownloadPriority.NORMAL,
                    // Byte-range slice get (end EXCLUSIVE). Both keys must be
                    // present; mirrors the iOS/JS `range` → fromBytes/toBytes.
                    range = if (options.hasKey("fromBytes") && options.hasKey("toBytes")) {
                        ByteRange(
                            options.getDouble("fromBytes").toLong(),
                            options.getDouble("toBytes").toLong(),
                        )
                    } else null,
                    // Seconds window (progressive-MP4 slice get). Honoured only
                    // when no byte range is given; native resolves it via the
                    // moov. Mirrors the iOS/JS `range: { fromSeconds, toSeconds }`.
                    rangeSeconds = if (options.hasKey("fromSeconds") && options.hasKey("toSeconds")) {
                        SecondsRange(
                            options.getDouble("fromSeconds"),
                            options.getDouble("toSeconds"),
                        )
                    } else null,
                    // Change-detection re-render stamp on the entry (parity with
                    // put()); the C++ core persists it on every resolve.
                    version = if (options.hasKey("version")) options.getString("version") else null,
                    // Identity of the JS handle behind this fetch, so its
                    // `cancel()` withdraws one caller instead of stopping a
                    // download sibling handles are still waiting for. Absent ⇒ 0
                    // ⇒ no identity (nothing to withdraw individually).
                    requestId = if (options.hasKey("requestId"))
                        options.getDouble("requestId").toLong() else 0L,
                )
                val result = getInstance(instanceId.toInt()).getBlocking(url, opts)
                if (result == null) {
                    // Soft miss (no error) - e.g. an unresolvable seconds-range
                    // window. Hard failures throw MediaCacheException below.
                    promise.resolve(null)
                } else {
                    val map = Arguments.createMap()
                    map.putString("src", result.src)
                    map.putBoolean("fromCache", result.fromCache)
                    map.putDouble("sizeBytes", result.sizeBytes.toDouble())
                    map.putString("cacheKey", result.cacheKey)
                    // A content:// src means no file holds the body (network-only,
                    // or an adapter that keeps no files); it opens only while the
                    // result is reachable, so hold it for JS.
                    if (result.src.startsWith("content://")) {
                        val token = java.util.UUID.randomUUID().toString()
                        heldBodies[token] = HeldBody(instanceId.toInt(), result)
                        map.putString("heldBody", token)
                    }
                    promise.resolve(map)
                }
            } catch (e: MediaCacheException) {
                // Real failure from the C++ core (download failure with nothing
                // servable, or a cache-only miss). Reject with the parity code so
                // JS consumers can branch on CACHE_ONLY_MISS / GET_FAILED.
                promise.reject(e.code, e.message, e)
            } catch (e: Exception) {
                promise.reject("CACHE_ERROR", e.message, e)
            }
        }
    }

    @ReactMethod
    override fun readHeldBody(token: String, promise: Promise) {
        val bytes = heldBytes(token)
            ?: return promise.reject("BODY_RELEASED", "network-only body was released: $token")
        promise.resolve(android.util.Base64.encodeToString(bytes, android.util.Base64.NO_WRAP))
    }

    // Both release on the JS thread, before the call returns: a `data()` right
    // after one reads through `__mc_readHeldBody` on that thread, and must find
    // the body gone.
    @ReactMethod(isBlockingSynchronousMethod = true)
    override fun releaseHeldBody(token: String): Boolean {
        releaseHeld(token)
        return true
    }

    @ReactMethod(isBlockingSynchronousMethod = true)
    override fun releaseHeldBodies(instanceId: Double, cacheKey: String): Boolean {
        releaseHeld(instanceId.toInt(), cacheKey)
        return true
    }

    @ReactMethod
    override fun readBytes(instanceId: Double, cacheKey: String, promise: Promise) {
        // Bridge fallback for `CachedMedia.data()/.text()/.json()` when the
        // JSI host fn isn't installed. Returns base64; JS decodes to
        // ArrayBuffer.
        //
        // We mmap the complete cached file, then base64-encode straight
        // from the ByteBuffer. The +33% string overhead is unavoidable on
        // RN's old-arch JSON bridge - see jsi-bridge.ts for the priority
        // chain.
        executor.execute {
            try {
                val cache = instances[instanceId.toInt()]
                if (cache == null) {
                    promise.reject("READ_BYTES_ERROR", "Invalid instance")
                    return@execute
                }
                cache.mapFile(cacheKey).use { mapped ->
                    if (mapped == null) {
                        // No file: an adapter that keeps none stores the body
                        // anyway, so read it through the cache.
                        val size = NativeBridge.getTotalSize(cache.getNativePtr(), cacheKey)
                        val stored = if (size in 1..Int.MAX_VALUE) cache.readRange(cacheKey, 0, size) else null
                        if (stored != null) {
                            promise.resolve(android.util.Base64.encodeToString(stored, android.util.Base64.NO_WRAP))
                            return@execute
                        }
                        promise.reject(
                            "READ_BYTES_NOT_FOUND",
                            "No complete cached entry for key '$cacheKey'",
                        )
                        return@execute
                    }
                    val buf = mapped.buffer
                    // Base64.encodeToString needs a contiguous byte[].
                    // Direct ByteBuffers don't expose .array(), so copy
                    // through a duplicate slice without disturbing the
                    // source buffer's position.
                    val view = buf.duplicate()
                    val bytes = ByteArray(view.remaining())
                    view.get(bytes)
                    val b64 = android.util.Base64.encodeToString(
                        bytes,
                        android.util.Base64.NO_WRAP,
                    )
                    promise.resolve(b64)
                }
            } catch (e: Exception) {
                promise.reject("READ_BYTES_ERROR", e.message, e)
            }
        }
    }

    // ── Byte-range read + composite members (base64 bridge fallback) ─────
    // Back the old-arch path of `cache.readRange` / `cache.composite(...)`.
    // The new-arch zero-copy fast path is the JSI host fns; JS prefers those
    // and only falls through to these when the host fns aren't installed.

    // --- range-source data source (alpha-video, alpha-video-gpu) ---

    @ReactMethod
    override fun registerRangeDataSource(
        instanceId: Double,
        name: String,
        downloadMode: String,
        optionsJson: String,
        promise: Promise,
    ) {
        executor.execute {
            try {
                val cache = instances[instanceId.toInt()]
                if (cache == null) {
                    promise.reject("RANGE_DATA_SOURCE_ERROR", "Invalid instance")
                    return@execute
                }
                val options = (dev.mediacache.StreamingSessionOptions.fromJsonString(optionsJson)
                    ?: dev.mediacache.StreamingSessionOptions())
                    .copy(downloadMode = if (downloadMode == "full") VideoDownloadMode.FULL else VideoDownloadMode.PROGRESSIVE)
                promise.resolve(cache.registerRangeDataSource(name, options))
            } catch (e: Exception) {
                promise.reject("RANGE_DATA_SOURCE_ERROR", e.message, e)
            }
        }
    }

    @ReactMethod
    override fun unregisterRangeDataSource(instanceId: Double, name: String, promise: Promise) {
        executor.execute {
            instances[instanceId.toInt()]?.unregisterRangeDataSource(name)
            promise.resolve(null)
        }
    }

    @ReactMethod
    override fun readRange(instanceId: Double, cacheKey: String, start: Double, end: Double, promise: Promise) {
        executor.execute {
            try {
                val cache = instances[instanceId.toInt()]
                if (cache == null) {
                    promise.reject("READ_RANGE_ERROR", "Invalid instance")
                    return@execute
                }
                // Canonical cross-mode read (spans segments in Segmented mode).
                // `null` → "" so JS maps it to null (no implicit network fetch).
                val bytes = cache.readRange(cacheKey, start.toLong(), end.toLong())
                if (bytes == null || bytes.isEmpty()) {
                    promise.resolve("")
                } else {
                    promise.resolve(android.util.Base64.encodeToString(bytes, android.util.Base64.NO_WRAP))
                }
            } catch (e: Exception) {
                promise.reject("READ_RANGE_ERROR", e.message, e)
            }
        }
    }

    @ReactMethod
    override fun compositeWriteMember(instanceId: Double, parentCacheKey: String, memberId: String, dataBase64: String, ttlSec: Double, promise: Promise) {
        executor.execute {
            try {
                val cache = instances[instanceId.toInt()]
                if (cache == null) {
                    promise.reject("COMPOSITE_ERROR", "Invalid instance")
                    return@execute
                }
                val bytes = android.util.Base64.decode(dataBase64, android.util.Base64.DEFAULT)
                cache.composite(parentCacheKey).write(memberId, bytes, ttlSec.toLong())
                promise.resolve(null)
            } catch (e: Exception) {
                promise.reject("COMPOSITE_ERROR", e.message, e)
            }
        }
    }

    @ReactMethod
    override fun compositeReadMember(instanceId: Double, parentCacheKey: String, memberId: String, promise: Promise) {
        executor.execute {
            try {
                val cache = instances[instanceId.toInt()]
                if (cache == null) {
                    promise.reject("COMPOSITE_ERROR", "Invalid instance")
                    return@execute
                }
                val bytes = cache.composite(parentCacheKey).read(memberId)
                if (bytes == null || bytes.isEmpty()) {
                    promise.resolve("")
                } else {
                    promise.resolve(android.util.Base64.encodeToString(bytes, android.util.Base64.NO_WRAP))
                }
            } catch (e: Exception) {
                promise.reject("COMPOSITE_ERROR", e.message, e)
            }
        }
    }

    @ReactMethod
    override fun compositeHasMember(instanceId: Double, parentCacheKey: String, memberId: String, promise: Promise) {
        executor.execute {
            try {
                val cache = instances[instanceId.toInt()]
                if (cache == null) {
                    promise.resolve(false)
                    return@execute
                }
                promise.resolve(cache.composite(parentCacheKey).has(memberId))
            } catch (e: Exception) {
                promise.reject("COMPOSITE_ERROR", e.message, e)
            }
        }
    }

    @ReactMethod
    override fun compositeListMembers(instanceId: Double, parentCacheKey: String, promise: Promise) {
        executor.execute {
            try {
                val cache = instances[instanceId.toInt()]
                if (cache == null) {
                    promise.resolve(Arguments.createArray())
                    return@execute
                }
                val out = Arguments.createArray()
                for (m in cache.composite(parentCacheKey).list()) {
                    val map = Arguments.createMap()
                    map.putString("id", m.id)
                    map.putDouble("offset", m.offset.toDouble())
                    map.putDouble("length", m.length.toDouble())
                    map.putBoolean("present", m.present)
                    out.pushMap(map)
                }
                promise.resolve(out)
            } catch (e: Exception) {
                promise.reject("COMPOSITE_ERROR", e.message, e)
            }
        }
    }

    @ReactMethod
    override fun compositeEvictMember(instanceId: Double, parentCacheKey: String, memberId: String, promise: Promise) {
        executor.execute {
            try {
                val cache = instances[instanceId.toInt()]
                if (cache == null) {
                    promise.reject("COMPOSITE_ERROR", "Invalid instance")
                    return@execute
                }
                cache.composite(parentCacheKey).evict(memberId)
                promise.resolve(null)
            } catch (e: Exception) {
                promise.reject("COMPOSITE_ERROR", e.message, e)
            }
        }
    }

    // ── Composite Layer-1 offset chunks (base64 bridge) ─────────────────

    @ReactMethod
    override fun compositeWriteChunk(instanceId: Double, cacheKey: String, offset: Double, dataBase64: String, promise: Promise) {
        executor.execute {
            try {
                val cache = instances[instanceId.toInt()]
                if (cache == null) {
                    promise.reject("COMPOSITE_ERROR", "Invalid instance")
                    return@execute
                }
                val bytes = android.util.Base64.decode(dataBase64, android.util.Base64.DEFAULT)
                cache.composite(cacheKey).writeChunk(offset.toLong(), bytes)
                promise.resolve(null)
            } catch (e: Exception) {
                promise.reject("COMPOSITE_ERROR", e.message, e)
            }
        }
    }

    @ReactMethod
    override fun compositeReadChunk(instanceId: Double, cacheKey: String, offset: Double, length: Double, promise: Promise) {
        executor.execute {
            try {
                val cache = instances[instanceId.toInt()]
                if (cache == null) {
                    promise.resolve("")
                    return@execute
                }
                val bytes = cache.composite(cacheKey).readChunk(offset.toLong(), length.toLong())
                if (bytes == null || bytes.isEmpty()) {
                    promise.resolve("")
                } else {
                    promise.resolve(android.util.Base64.encodeToString(bytes, android.util.Base64.NO_WRAP))
                }
            } catch (e: Exception) {
                promise.reject("COMPOSITE_ERROR", e.message, e)
            }
        }
    }

    @ReactMethod
    override fun compositeGetRanges(instanceId: Double, cacheKey: String, promise: Promise) {
        executor.execute {
            try {
                val cache = instances[instanceId.toInt()]
                if (cache == null) {
                    promise.resolve(Arguments.createArray())
                    return@execute
                }
                val out = Arguments.createArray()
                for (r in cache.composite(cacheKey).ranges()) {
                    out.pushDouble(r.fromBytes.toDouble())
                    out.pushDouble(r.toBytes.toDouble())
                }
                promise.resolve(out)
            } catch (e: Exception) {
                promise.reject("COMPOSITE_ERROR", e.message, e)
            }
        }
    }

    @ReactMethod
    override fun compositeEvictChunk(instanceId: Double, cacheKey: String, offset: Double, length: Double, promise: Promise) {
        executor.execute {
            try {
                val cache = instances[instanceId.toInt()]
                if (cache == null) {
                    promise.reject("COMPOSITE_ERROR", "Invalid instance")
                    return@execute
                }
                cache.composite(cacheKey).evictChunk(offset.toLong(), length.toLong())
                promise.resolve(null)
            } catch (e: Exception) {
                promise.reject("COMPOSITE_ERROR", e.message, e)
            }
        }
    }

    // ── Per-video member store ──────────────────────────────────────────

    /** `(fromBytes, toBytes)` → [ByteRange] or null when `fromBytes < 0`. */
    private fun rangeFromArgs(fromBytes: Double, toBytes: Double): ByteRange? {
        if (fromBytes < 0) return null
        return ByteRange(fromBytes.toLong(), toBytes.toLong())
    }

    @ReactMethod
    override fun createVideoMemberStore(instanceId: Double, config: ReadableMap, promise: Promise) {
        executor.execute {
            try {
                val instId = instanceId.toInt()
                val cache = instances[instId]
                if (cache == null) {
                    promise.reject("VMS_ERROR", "Invalid instance")
                    return@execute
                }

                val headers = mutableMapOf<String, String>()
                if (config.hasKey("headerKeys") && config.hasKey("headerValues")) {
                    val keys = config.getArray("headerKeys")
                    val values = config.getArray("headerValues")
                    if (keys != null && values != null) {
                        val n = minOf(keys.size(), values.size())
                        for (i in 0 until n) headers[keys.getString(i) ?: ""] = values.getString(i) ?: ""
                    }
                }

                // Reserve the id BEFORE the resolver is built so the round-trip
                // event can carry it (the resolver only fires after creation).
                val storeId = nextVideoStoreId.getAndIncrement()

                val resolver: dev.mediacache.SignedUrlResolver? =
                    if (config.hasKey("hasResolver") && config.getBoolean("hasResolver")) {
                        dev.mediacache.SignedUrlResolver { cacheKey -> resolveSignedUrlViaJs(instId, storeId, cacheKey) }
                    } else null

                val vmsConfig = dev.mediacache.VideoMemberStoreConfig(
                    strategy = requestStrategy(config) ?: cache.strategy,
                    manifestTtl = if (config.hasKey("manifestTtl")) config.getDouble("manifestTtl").toLong().takeIf { it >= 0 } else null,
                    segmentTtl = if (config.hasKey("segmentTtl")) config.getDouble("segmentTtl").toLong().takeIf { it >= 0 } else null,
                    keyTtl = if (config.hasKey("keyTtl")) config.getDouble("keyTtl").toLong().takeIf { it >= 0 } else null,
                    headers = headers,
                    includeQueryString = if (config.hasKey("includeQueryString")) config.getBoolean("includeQueryString") else true,
                    cacheKey = if (config.hasKey("cacheKey")) config.getString("cacheKey") else null,
                    videoEvictionMode = VideoShape.fromWire(
                        if (config.hasKey("videoEvictionMode")) config.getString("videoEvictionMode") else null),
                    chunkSizeBytes = if (config.hasKey("chunkSizeBytes")) config.getDouble("chunkSizeBytes").toLong() else 0L,
                    format = if (config.hasKey("format")) config.getString("format") else null,
                    resolveSignedUrl = resolver,
                    ttl = if (config.hasKey("ttl")) config.getDouble("ttl").toLong().takeIf { it >= 0 } else null,
                    tags = if (config.hasKey("tags")) {
                        config.getArray("tags")?.let { arr ->
                            (0 until arr.size()).mapNotNull { arr.getString(it) }
                        } ?: emptyList()
                    } else emptyList(),
                    pinned = if (config.hasKey("pinned")) config.getBoolean("pinned") else false,
                    priority = if (config.hasKey("priority")) {
                        val p = config.getInt("priority")
                        dev.mediacache.DownloadPriority.entries.firstOrNull { it.value == p }
                    } else null,
                    credentials = if (config.hasKey("credentials")) config.getString("credentials") else null,
                    version = if (config.hasKey("version")) config.getString("version") else null,
                    ignoreServerHeaders = if (config.hasKey("ignoreServerHeaders")) config.getBoolean("ignoreServerHeaders") else null,
                    retry = if (config.hasKey("retryConfigJson")) {
                        config.getString("retryConfigJson")?.let { dev.mediacache.RetryConfig.fromJsonString(it) }
                    } else null,
                    timeouts = requestTimeouts(config),
                )

                val store = cache.createVideoMemberStore(vmsConfig)
                videoStores[storeId] = store
                videoStoreInstance[storeId] = instId
                promise.resolve(storeId.toDouble())
            } catch (e: Exception) {
                promise.reject("VMS_ERROR", e.message, e)
            }
        }
    }

    /**
     * Native resolver round-trip: emit `MediaCacheSignedUrlRequest` and park the
     * (executor) fetch thread until JS replies via `resolveSignedUrlReply` /
     * `resolveSignedUrlReplyError`. Degrades to the original key (unsigned) on a
     * missing listener / timeout / error so the fetch can still proceed.
     */
    private fun resolveSignedUrlViaJs(instanceId: Int, storeId: Int, cacheKey: String): dev.mediacache.SignedUrlResult {
        val requestId = nextSignedUrlRequestId.getAndIncrement()
        val queue = java.util.concurrent.ArrayBlockingQueue<SignedUrlReply>(1)
        pendingSignedUrls[requestId] = queue
        try {
            val params = Arguments.createMap().apply {
                putInt("instanceId", instanceId)
                putInt("storeId", storeId)
                putInt("requestId", requestId)
                putString("cacheKey", cacheKey)
            }
            try {
                reactApplicationContext
                    .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
                    .emit("MediaCacheSignedUrlRequest", params)
            } catch (e: Exception) {
                // We fall through to the unsigned key so the fetch can still be
                // attempted, but against a private origin it will 403 - and the
                // reason lives here, not in the response.
                logFor(instanceId).warn(LogEvents.SIGNED_URL_RESOLVE_FAILED) {
                    mapOf(
                        LogFields.CACHE_KEY to cacheKey,
                        LogFields.REASON to "js-emit-failed",
                        LogFields.ERROR to e.toString(),
                    )
                }
                return dev.mediacache.SignedUrlResult(cacheKey)
            }
            val reply = queue.poll(30, java.util.concurrent.TimeUnit.SECONDS)
            return if (reply == null || reply.failed || reply.url == null) {
                logFor(instanceId).warn(LogEvents.SIGNED_URL_RESOLVE_FAILED) {
                    mapOf(
                        LogFields.CACHE_KEY to cacheKey,
                        LogFields.REASON to when {
                            reply == null -> "js-resolver-timeout"
                            reply.failed -> "js-resolver-threw"
                            else -> "js-resolver-returned-null"
                        },
                    )
                }
                dev.mediacache.SignedUrlResult(cacheKey)
            } else {
                dev.mediacache.SignedUrlResult(reply.url, reply.expiresAt)
            }
        } finally {
            pendingSignedUrls.remove(requestId)
        }
    }

    @ReactMethod
    override fun resolveSignedUrlReply(instanceId: Double, requestId: Double, url: String, expiresAtMs: Double) {
        pendingSignedUrls[requestId.toInt()]?.offer(SignedUrlReply(url, expiresAtMs.toLong(), false))
    }

    @ReactMethod
    override fun resolveSignedUrlReplyError(instanceId: Double, requestId: Double, message: String) {
        pendingSignedUrls[requestId.toInt()]?.offer(SignedUrlReply(null, 0L, true))
    }

    @ReactMethod
    override fun destroyVideoMemberStore(instanceId: Double, storeId: Double, promise: Promise) {
        executor.execute {
            val id = storeId.toInt()
            val owner = videoStoreInstance.remove(id)
            videoStores.remove(id)?.let { store ->
                try {
                    store.close()
                } catch (t: Throwable) {
                    logFor(owner ?: -1).warn(LogEvents.BRIDGE_CALL_FAILED) {
                        mapOf(
                            LogFields.METHOD to "videoMemberStore.close",
                            LogFields.ERROR to t.toString(),
                        )
                    }
                }
            }
            promise.resolve(null)
        }
    }

    @ReactMethod
    override fun videoMemberNote(instanceId: Double, storeId: Double, url: String, isManifest: Boolean, promise: Promise) {
        executor.execute {
            try {
                val store = videoStores[storeId.toInt()] ?: return@execute promise.reject("VMS_ERROR", "Invalid store")
                store.note(url, isManifest)
                promise.resolve(null)
            } catch (e: Exception) {
                promise.reject("VMS_ERROR", e.message, e)
            }
        }
    }

    @ReactMethod
    override fun videoMemberParentCacheKey(instanceId: Double, storeId: Double, promise: Promise) {
        executor.execute {
            try {
                val store = videoStores[storeId.toInt()] ?: return@execute promise.resolve("")
                promise.resolve(store.parentCacheKey)
            } catch (e: Exception) {
                promise.reject("VMS_ERROR", e.message, e)
            }
        }
    }

    @ReactMethod
    override fun videoMemberMemberId(instanceId: Double, storeId: Double, url: String, fromBytes: Double, toBytes: Double, promise: Promise) {
        executor.execute {
            try {
                val store = videoStores[storeId.toInt()] ?: return@execute promise.resolve("")
                promise.resolve(store.memberId(url, rangeFromArgs(fromBytes, toBytes)))
            } catch (e: Exception) {
                promise.reject("VMS_ERROR", e.message, e)
            }
        }
    }

    @ReactMethod
    override fun videoMemberRead(instanceId: Double, storeId: Double, url: String, fromBytes: Double, toBytes: Double, promise: Promise) {
        executor.execute {
            try {
                val store = videoStores[storeId.toInt()] ?: return@execute promise.resolve("")
                val bytes = store.read(url, rangeFromArgs(fromBytes, toBytes))
                if (bytes == null || bytes.isEmpty()) {
                    promise.resolve("")
                } else {
                    promise.resolve(android.util.Base64.encodeToString(bytes, android.util.Base64.NO_WRAP))
                }
            } catch (e: Exception) {
                promise.reject("VMS_ERROR", e.message, e)
            }
        }
    }

    @ReactMethod
    override fun videoMemberWrite(instanceId: Double, storeId: Double, url: String, dataBase64: String, kind: Double, fromBytes: Double, toBytes: Double, promise: Promise) {
        executor.execute {
            try {
                val store = videoStores[storeId.toInt()] ?: return@execute promise.reject("VMS_ERROR", "Invalid store")
                val bytes = android.util.Base64.decode(dataBase64, android.util.Base64.DEFAULT)
                val memberKind = dev.mediacache.MemberKind.entries.getOrElse(kind.toInt()) { dev.mediacache.MemberKind.SEGMENT }
                store.write(url, bytes, memberKind, rangeFromArgs(fromBytes, toBytes))
                promise.resolve(null)
            } catch (e: Exception) {
                promise.reject("VMS_ERROR", e.message, e)
            }
        }
    }

    @ReactMethod
    override fun videoMemberFetchThrough(instanceId: Double, storeId: Double, url: String, kind: Double, fromBytes: Double, toBytes: Double, promise: Promise) {
        videoLane.execute {
            try {
                val store = videoStores[storeId.toInt()] ?: return@execute promise.reject("VMS_ERROR", "Invalid store")
                val memberKind = dev.mediacache.MemberKind.entries.getOrElse(kind.toInt()) { dev.mediacache.MemberKind.SEGMENT }
                val bytes = store.fetchThrough(url, memberKind, rangeFromArgs(fromBytes, toBytes))
                if (bytes.isEmpty()) {
                    promise.resolve("")
                } else {
                    promise.resolve(android.util.Base64.encodeToString(bytes, android.util.Base64.NO_WRAP))
                }
            } catch (e: Exception) {
                promise.reject("VMS_FETCH_ERROR", e.message, e)
            }
        }
    }

    @ReactMethod
    override fun videoMemberSignUrl(instanceId: Double, storeId: Double, url: String, forceRefresh: Boolean, promise: Promise) {
        videoLane.execute {
            try {
                val store = videoStores[storeId.toInt()] ?: return@execute promise.resolve(url)
                promise.resolve(store.signUrl(url, forceRefresh))
            } catch (e: Exception) {
                promise.reject("VMS_ERROR", e.message, e)
            }
        }
    }

    // Warm a SECTION of an HLS/DASH video into the store's composite entry - the
    // native control-plane. Bytes never cross the bridge.
    @ReactMethod
    override fun warmVideoSection(instanceId: Double, storeId: Double, manifestUrl: String, fromSeconds: Double, toSeconds: Double, variantPreference: Double, maxBitrate: Double, promise: Promise) {
        videoLane.execute {
            try {
                val cache = instances[instanceId.toInt()]
                    ?: return@execute promise.reject("VMS_ERROR", "Invalid instance")
                val store = videoStores[storeId.toInt()]
                    ?: return@execute promise.reject("VMS_ERROR", "Invalid store")
                // The JS bridge sends the parsed wire pair; rebuild the `bitrate`
                // string the public warmVideoSection now takes.
                val bitrate = when (variantPreference.toInt()) {
                    1 -> "lowest"
                    2 -> maxBitrate.toLong().toString()
                    else -> "highest"
                }
                val r = cache.warmVideoSection(store, manifestUrl, fromSeconds, toSeconds, bitrate)
                val map = com.facebook.react.bridge.Arguments.createMap()
                map.putInt("membersWarmed", r.membersWarmed)
                map.putInt("membersFailed", r.membersFailed)
                promise.resolve(map)
            } catch (e: Exception) {
                promise.reject("VMS_ERROR", e.message)
            }
        }
    }

    @ReactMethod
    override fun videoMemberInvalidateSignedUrl(instanceId: Double, storeId: Double, url: String, promise: Promise) {
        executor.execute {
            try {
                videoStores[storeId.toInt()]?.invalidateSignedUrl(url)
                promise.resolve(null)
            } catch (e: Exception) {
                promise.reject("VMS_ERROR", e.message, e)
            }
        }
    }

    @ReactMethod
    override fun invalidate(instanceId: Double, cacheKey: String, soft: Boolean, promise: Promise) {
        executor.execute {
            try {
                getInstance(instanceId.toInt()).invalidate(cacheKey, invalidationMode(soft))
                promise.resolve(null)
            } catch (e: Exception) {
                promise.reject("INVALIDATE_ERROR", e.message, e)
            }
        }
    }

    // On the get lane: it blocks for as long as the fetch it may start, and a
    // call for a key already downloading has to reach the core to join it.
    @ReactMethod
    override fun revalidate(instanceId: Double, cacheKey: String, force: Boolean, promise: Promise) {
        getLane.execute {
            try {
                val r = getInstance(instanceId.toInt()).revalidateBlocking(cacheKey, force)
                promise.resolve(Arguments.createMap().apply {
                    putString("status", r.status.wireName)
                    putString("cacheKey", r.cacheKey)
                    r.error?.let { putString("error", it) }
                    r.errorCode?.let { putString("errorCode", it) }
                    r.reason?.let { putString("reason", it) }
                })
            } catch (e: Exception) {
                promise.reject("REVALIDATE_ERROR", e.message, e)
            }
        }
    }

    private fun invalidationMode(soft: Boolean): InvalidationMode =
        if (soft) InvalidationMode.SOFT else InvalidationMode.HARD

    @ReactMethod
    override fun pin(instanceId: Double, cacheKey: String, promise: Promise) {
        executor.execute {
            try {
                val cache = instances[instanceId.toInt()] ?: return@execute promise.reject("NOT_FOUND", "Cache not found")
                cache.pin(cacheKey)
                promise.resolve(null)
            } catch (e: Exception) {
                promise.reject("ERROR", e.message, e)
            }
        }
    }

    @ReactMethod
    override fun flushIndex(instanceId: Double, promise: Promise) {
        executor.execute {
            try {
                val cache = instances[instanceId.toInt()] ?: return@execute promise.reject("NOT_FOUND", "Cache not found")
                cache.flushIndex()
                promise.resolve(null)
            } catch (e: Exception) {
                promise.reject("FLUSH_INDEX_ERROR", e.message, e)
            }
        }
    }

    @ReactMethod
    override fun checkStoragePressure(
        instanceId: Double,
        deviceFreeBytes: Double,
        signalled: Boolean,
        promise: Promise,
    ) {
        executor.execute {
            try {
                val cache = instances[instanceId.toInt()] ?: return@execute promise.reject("NOT_FOUND", "Cache not found")
                val evicted = cache.checkStoragePressure(deviceFreeBytes.toLong(), signalled)
                promise.resolve(evicted.toDouble())
            } catch (e: Exception) {
                promise.reject("STORAGE_PRESSURE_ERROR", e.message, e)
            }
        }
    }

    @ReactMethod
    override fun unpin(instanceId: Double, cacheKey: String, promise: Promise) {
        executor.execute {
            try {
                val cache = instances[instanceId.toInt()] ?: return@execute promise.reject("NOT_FOUND", "Cache not found")
                cache.unpin(cacheKey)
                promise.resolve(null)
            } catch (e: Exception) {
                promise.reject("ERROR", e.message, e)
            }
        }
    }

    @ReactMethod
    override fun setVideoEvictionMode(instanceId: Double, cacheKey: String, mode: String, promise: Promise) {
        executor.execute {
            try {
                val cache = instances[instanceId.toInt()] ?: throw Exception("Instance not found")
                val shape = VideoShape.fromWire(mode)
                    ?: throw IllegalArgumentException("unknown video eviction mode \"$mode\"")
                promise.resolve(cache.setVideoEvictionMode(cacheKey, shape))
            } catch (e: Exception) {
                promise.reject("ERR_SET_VIDEO_EVICTION_MODE", e.message, e)
            }
        }
    }

    @ReactMethod
    override fun listChunks(instanceId: Double, cacheKey: String, promise: Promise) {
        executor.execute {
            try {
                val cache = instances[instanceId.toInt()] ?: throw Exception("Instance not found")
                val entries = cache.listChunks(cacheKey)
                val arr = Arguments.createArray()
                for (e in entries) {
                    val obj = Arguments.createMap()
                    obj.putString("cacheKey", e.cacheKey)
                    obj.putString("url", e.url)
                    obj.putDouble("totalSize", e.totalSize.toDouble())
                    obj.putDouble("cachedBytes", e.cachedBytes.toDouble())
                    obj.putBoolean("complete", e.complete)
                    obj.putDouble("createdAt", e.createdAt.toDouble())
                    obj.putDouble("lastAccessedAt", e.lastAccessedAt.toDouble())
                    obj.putDouble("expiresAt", e.expiresAt.toDouble())
                    obj.putBoolean("pinned", e.pinned)
                    obj.putDouble("chunkIndex", e.chunkIndex.toDouble())
                    e.filename?.let { obj.putString("filename", it) }
                    arr.pushMap(obj)
                }
                promise.resolve(arr)
            } catch (e: Exception) {
                promise.reject("ERR_LIST_CHUNKS", e.message, e)
            }
        }
    }

    @ReactMethod
    override fun invalidateMany(instanceId: Double, cacheKeys: ReadableArray, soft: Boolean, promise: Promise) {
        val list = ArrayList<String>(cacheKeys.size())
        for (i in 0 until cacheKeys.size()) {
            cacheKeys.getString(i)?.let { list.add(it) }
        }
        executor.execute {
            try {
                promise.resolve(getInstance(instanceId.toInt()).invalidateMany(list, invalidationMode(soft)))
            } catch (e: Exception) {
                promise.reject("INVALIDATE_MANY_ERROR", e.message, e)
            }
        }
    }

    @ReactMethod
    override fun invalidateByTag(instanceId: Double, tag: String, soft: Boolean, promise: Promise) {
        executor.execute {
            try {
                promise.resolve(getInstance(instanceId.toInt()).invalidateByTag(tag, invalidationMode(soft)))
            } catch (e: Exception) {
                promise.reject("INVALIDATE_TAG_ERROR", e.message, e)
            }
        }
    }

    @ReactMethod
    override fun clear(instanceId: Double, promise: Promise) {
        executor.execute {
            try {
                getInstance(instanceId.toInt()).clear()
                promise.resolve(null)
            } catch (e: Exception) {
                promise.reject("CLEAR_ERROR", e.message, e)
            }
        }
    }

    @ReactMethod
    override fun stats(instanceId: Double, promise: Promise) {
        executor.execute {
            try {
                val s = getInstance(instanceId.toInt()).stats()
                val map = Arguments.createMap()
                map.putDouble("totalSizeBytes", s.totalSizeBytes.toDouble())
                map.putDouble("maxSizeBytes", s.maxSizeBytes.toDouble())
                map.putInt("entryCount", s.entryCount)
                map.putDouble("usagePercent", s.usagePercent)
                map.putInt("activeDownloads", s.activeDownloads)
                map.putInt("queuedDownloads", s.queuedDownloads)
                promise.resolve(map)
            } catch (e: Exception) {
                promise.reject("STATS_ERROR", e.message, e)
            }
        }
    }

    @ReactMethod
    override fun metrics(instanceId: Double, promise: Promise) {
        executor.execute {
            try {
                val m = getInstance(instanceId.toInt()).metrics()
                val map = Arguments.createMap()
                map.putDouble("totalRequests", m.totalRequests.toDouble())
                map.putDouble("cacheHits", m.cacheHits.toDouble())
                map.putDouble("cacheMisses", m.cacheMisses.toDouble())
                map.putDouble("hitRate", m.hitRate)
                map.putDouble("totalBytesDownloaded", m.totalBytesDownloaded.toDouble())
                map.putDouble("totalBytesServedFromCache", m.totalBytesServedFromCache.toDouble())
                map.putDouble("bandwidthSaved", m.bandwidthSaved.toDouble())
                map.putDouble("bandwidthSavedPercent", m.bandwidthSavedPercent)
                map.putDouble("avgCacheLatencyMs", m.avgCacheLatencyMs)
                map.putDouble("avgNetworkLatencyMs", m.avgNetworkLatencyMs)
                map.putDouble("totalErrors", m.totalErrors.toDouble())
                map.putDouble("totalRetries", m.totalRetries.toDouble())
                map.putDouble("failedDownloads", m.failedDownloads.toDouble())
                map.putDouble("activeDownloads", m.activeDownloads.toDouble())
                map.putDouble("queuedDownloads", m.queuedDownloads.toDouble())
                map.putDouble("completedDownloads", m.completedDownloads.toDouble())
                map.putDouble("suppressedRequests", m.suppressedRequests.toDouble())
                map.putDouble("activeFailures", m.activeFailures.toDouble())
                promise.resolve(map)
            } catch (e: Exception) {
                promise.reject("METRICS_ERROR", e.message, e)
            }
        }
    }

    @ReactMethod
    override fun resetMetrics(instanceId: Double, promise: Promise) {
        executor.execute {
            try {
                getInstance(instanceId.toInt()).resetMetrics()
                promise.resolve(null)
            } catch (e: Exception) {
                promise.reject("RESET_METRICS_ERROR", e.message, e)
            }
        }
    }

    @ReactMethod
    override fun listAll(instanceId: Double, promise: Promise) {
        executor.execute {
            try {
                val entries = getInstance(instanceId.toInt()).listAll()
                val arr = Arguments.createArray()
                for (e in entries) arr.pushMap(entryToMap(e))
                promise.resolve(arr)
            } catch (e: Exception) {
                promise.reject("LIST_ALL_ERROR", e.message, e)
            }
        }
    }

    // Marshals a [dev.mediacache.CacheEntry] (the index/listing metadata
    // record - `cacheKey`, `url`, `totalSize`, `cachedBytes`, `pinned`, etc.)
    // into the JS-side wire format. NOT to be confused with
    // [dev.mediacache.CachedMedia] which is the *resolved* result of
    // `cache.get()` and only carries `{ src, fromCache, sizeBytes, cacheKey }`.
    private fun entryToMap(entry: dev.mediacache.CacheEntry): WritableMap {
        val obj = Arguments.createMap()
        obj.putString("cacheKey", entry.cacheKey)
        obj.putString("url", entry.url)
        obj.putDouble("totalSize", entry.totalSize.toDouble())
        obj.putDouble("cachedBytes", entry.cachedBytes.toDouble())
        obj.putBoolean("complete", entry.complete)
        obj.putDouble("createdAt", entry.createdAt.toDouble())
        obj.putDouble("lastAccessedAt", entry.lastAccessedAt.toDouble())
        obj.putDouble("expiresAt", entry.expiresAt.toDouble())
        obj.putBoolean("pinned", entry.pinned)
        obj.putDouble("chunkIndex", entry.chunkIndex.toDouble())
        obj.putInt("chunkCount", entry.chunkCount)
        obj.putInt("cachedChunkCount", entry.cachedChunkCount)
        entry.videoEvictionMode?.let { obj.putString("videoEvictionMode", it.wireValue) }
        entry.filename?.let { obj.putString("filename", it) }
        // Top-level rather than in the envelope below: an item carries tags
        // regardless of what request shape created it, which is how both cores
        // store them and how the Kotlin facade already exposes them.
        obj.putArray(
            "tags",
            Arguments.createArray().apply { entry.tags.forEach { pushString(it) } },
        )
        // Surface persisted request defaults so JS callers can introspect
        // `entry.requestDefaults.{strategy, priority, headers, ...}` -
        // mirrors the Swift / Kotlin / web `RequestDefaults` shape.
        val rd = entry.requestDefaults
        val rdMap = Arguments.createMap()
        rd.strategy?.let { rdMap.putString("strategy", it.type) }
        rd.priority?.let { rdMap.putString("priority", priorityToString(it)) }
        rd.ignoreServerHeaders?.let { rdMap.putBoolean("ignoreServerHeaders", it) }
        rd.includeQueryString?.let { rdMap.putBoolean("includeQueryString", it) }
        rd.credentials?.let { rdMap.putString("credentials", it) }
        rd.naming?.let { rdMap.putString("naming", it) }
        rd.version?.let { rdMap.putString("version", it) }
        rd.headers?.let { hMap ->
            val w = Arguments.createMap()
            for ((k, v) in hMap) w.putString(k, v)
            rdMap.putMap("headers", w)
        }
        // Sent as an object, not the JSON string the SDK keeps it as, so JS
        // receives the same `RetryConfig` shape it passes in and can hand it
        // straight back to a later `get()` / `put()`.
        rd.retry?.toJsonString()?.let { js ->
            runCatching { jsonToWritableMap(org.json.JSONObject(js)) }
                .getOrNull()
                ?.let { rdMap.putMap("retry", it) }
        }
        rdMap.putBoolean("refetchable", rd.refetchable)
        obj.putMap("requestDefaults", rdMap)
        return obj
    }

    /**
     * Bridge map → `org.json`, recursively: the inverse of [jsonToWritableMap],
     * for the one blocking method that returns an entry as a string. Nulls are
     * kept, so the entry parses to the same object the async path resolves.
     */
    private fun readableMapToJson(map: ReadableMap): org.json.JSONObject {
        val out = org.json.JSONObject()
        val it = map.keySetIterator()
        while (it.hasNextKey()) {
            val k = it.nextKey()
            out.put(k, readableValueToJson(map.getType(k), { map.getBoolean(k) }, { map.getDouble(k) },
                { map.getString(k) }, { map.getMap(k) }, { map.getArray(k) }))
        }
        return out
    }

    private fun readableArrayToJson(arr: ReadableArray): org.json.JSONArray {
        val out = org.json.JSONArray()
        for (i in 0 until arr.size()) {
            out.put(readableValueToJson(arr.getType(i), { arr.getBoolean(i) }, { arr.getDouble(i) },
                { arr.getString(i) }, { arr.getMap(i) }, { arr.getArray(i) }))
        }
        return out
    }

    private inline fun readableValueToJson(
        type: ReadableType,
        bool: () -> Boolean,
        num: () -> Double,
        str: () -> String?,
        map: () -> ReadableMap?,
        arr: () -> ReadableArray?,
    ): Any = when (type) {
        ReadableType.Null -> org.json.JSONObject.NULL
        ReadableType.Boolean -> bool()
        ReadableType.Number -> num()
        ReadableType.String -> str() ?: org.json.JSONObject.NULL
        ReadableType.Map -> map()?.let { readableMapToJson(it) } ?: org.json.JSONObject.NULL
        ReadableType.Array -> arr()?.let { readableArrayToJson(it) } ?: org.json.JSONObject.NULL
    }

    /**
     * `org.json` → bridge map, recursively. The retry policy is the only
     * nested object on the entry wire, and the bridge cannot carry a
     * `JSONObject` directly.
     */
    private fun jsonToWritableMap(obj: org.json.JSONObject): WritableMap {
        val out = Arguments.createMap()
        obj.keys().forEach { k ->
            when (val v = obj.opt(k)) {
                is org.json.JSONObject -> out.putMap(k, jsonToWritableMap(v))
                is org.json.JSONArray -> out.putArray(k, jsonToWritableArray(v))
                is Boolean -> out.putBoolean(k, v)
                is Int -> out.putInt(k, v)
                is Long -> out.putDouble(k, v.toDouble())
                is Number -> out.putDouble(k, v.toDouble())
                is String -> out.putString(k, v)
                else -> out.putNull(k)
            }
        }
        return out
    }

    private fun jsonToWritableArray(arr: org.json.JSONArray): WritableArray {
        val out = Arguments.createArray()
        for (i in 0 until arr.length()) {
            when (val v = arr.opt(i)) {
                is org.json.JSONObject -> out.pushMap(jsonToWritableMap(v))
                is org.json.JSONArray -> out.pushArray(jsonToWritableArray(v))
                is Boolean -> out.pushBoolean(v)
                is Int -> out.pushInt(v)
                is Number -> out.pushDouble(v.toDouble())
                is String -> out.pushString(v)
                else -> out.pushNull()
            }
        }
        return out
    }

    /**
     * A strategy as the JS bridge sends it: a type string, or `{type, ...options}`.
     * `null` when absent or unreadable.
     */
    private fun strategyFromWire(map: ReadableMap, key: String): CacheStrategy? {
        if (!map.hasKey(key)) return null
        return when (map.getType(key)) {
            ReadableType.String -> map.getString(key)?.takeIf { it.isNotEmpty() }?.let { CacheStrategy.fromType(it) }
            ReadableType.Map -> map.getMap(key)?.let { strategyFromDescriptor(it) }
            else -> null
        }
    }

    // JS numbers arrive as doubles; an integral one is kept as a Long, as the
    // core's JSON parser would read it.
    private fun strategyFromDescriptor(descriptor: ReadableMap): CacheStrategy? {
        val type = if (descriptor.hasKey("type") && descriptor.getType("type") == ReadableType.String) {
            descriptor.getString("type")
        } else null
        if (type.isNullOrEmpty()) return null
        val config = mutableMapOf<String, Any>()
        val iter = descriptor.keySetIterator()
        while (iter.hasNextKey()) {
            val key = iter.nextKey()
            if (key == "type") continue
            when (descriptor.getType(key)) {
                ReadableType.Boolean -> config[key] = descriptor.getBoolean(key)
                ReadableType.Number -> {
                    val n = descriptor.getDouble(key)
                    config[key] = if (n % 1.0 == 0.0 && Math.abs(n) < 9.0e15) n.toLong() else n
                }
                ReadableType.String -> config[key] = descriptor.getString(key)!!
                else -> {}
            }
        }
        return CacheStrategy.fromType(type, config)
    }

    /** What [NativeBridge] takes beside a strategy type; `null` when it has no options. */
    private fun strategyConfigJson(strategy: CacheStrategy): String? =
        if (strategy.config.isEmpty()) null else org.json.JSONObject(strategy.config).toString()

    private fun priorityToString(p: DownloadPriority): String = when (p) {
        DownloadPriority.HIGH -> "high"
        DownloadPriority.NORMAL -> "normal"
        DownloadPriority.LOW -> "low"
        DownloadPriority.BACKGROUND -> "background"
    }

    /** `null` when the request omits `strategy`, so the core resolves it from the entry or cache default. */
    private fun requestStrategy(options: ReadableMap): CacheStrategy? = strategyFromWire(options, "strategy")

    // `{connectMs, stallMs}`; a missing or non-positive field stays null and inherits.
    private fun requestTimeouts(options: ReadableMap): TransportTimeouts? {
        if (!options.hasKey("timeouts") || options.getType("timeouts") != ReadableType.Map) return null
        val t = options.getMap("timeouts")!!
        fun ms(key: String): Long? =
            if (t.hasKey(key) && !t.isNull(key)) t.getDouble(key).toLong().takeIf { it > 0 } else null
        return TransportTimeouts(ms("connectMs"), ms("stallMs"))
    }

    // A missing or non-positive cap stays null and inherits the cache-level one.
    private fun requestMaxInMemoryBodyBytes(options: ReadableMap): Long? =
        if (options.hasKey("maxInMemoryBodyBytes") && !options.isNull("maxInMemoryBodyBytes"))
            options.getDouble("maxInMemoryBodyBytes").toLong().takeIf { it > 0 } else null

    // Build a Kotlin [PutOptions] from the JS bridge's `ReadableMap`. Mirrors
    // the field set marshalled by `serializeRequestOptions` in MediaCache.ts.
    private fun putOptionsFromMap(options: ReadableMap?): dev.mediacache.PutOptions {
        if (options == null) return dev.mediacache.PutOptions()
        val strategy = requestStrategy(options) ?: CacheStrategy.CacheFirst
        val priority = if (options.hasKey("priority")) {
            DownloadPriority.entries.getOrElse(options.getInt("priority")) { DownloadPriority.NORMAL }
        } else DownloadPriority.NORMAL
        val tags = if (options.hasKey("tags")) {
            val arr = options.getArray("tags")
            (0 until (arr?.size() ?: 0)).mapNotNull { arr?.getString(it) }
        } else emptyList()
        val headers = if (options.hasKey("headers")) {
            val hMap = options.getMap("headers")
            val iter = hMap?.keySetIterator()
            val result = mutableMapOf<String, String>()
            while (iter?.hasNextKey() == true) {
                val k = iter.nextKey()
                hMap?.getString(k)?.let { result[k] = it }
            }
            result
        } else emptyMap()
        return dev.mediacache.PutOptions(
            strategy = strategy,
            ttl = if (options.hasKey("ttl")) options.getDouble("ttl").toLong() else null,
            cacheKey = if (options.hasKey("cacheKey")) options.getString("cacheKey") else null,
            ignoreServerHeaders = options.hasKey("ignoreServerHeaders") && options.getBoolean("ignoreServerHeaders"),
            tags = tags,
            headers = headers,
            pinned = options.hasKey("pinned") && options.getBoolean("pinned"),
            includeQueryString = if (options.hasKey("includeQueryString")) options.getBoolean("includeQueryString") else null,
            priority = priority,
            retry = if (options.hasKey("retryConfigJson") && !options.isNull("retryConfigJson"))
                RetryConfig.fromJsonString(options.getString("retryConfigJson")) else null,
            credentials = if (options.hasKey("credentials")) options.getString("credentials") else null,
            naming = if (options.hasKey("naming")) options.getString("naming") else null,
            filename = if (options.hasKey("filename")) options.getString("filename") else null,
            version = if (options.hasKey("version")) options.getString("version") else null,
        )
    }

    @ReactMethod
    override fun put(instanceId: Double, url: String?, dataBase64: String, options: ReadableMap, promise: Promise) {
        getLane.execute {
            try {
                val cache = getInstance(instanceId.toInt())
                val opts = putOptionsFromMap(options)
                val bytes = android.util.Base64.decode(dataBase64, android.util.Base64.NO_WRAP)
                val cacheKey = cache.putBlocking(if (url.isNullOrEmpty()) null else url, bytes, opts)
                promise.resolve(cacheKey)
            } catch (e: IllegalArgumentException) {
                promise.reject("PUT_INVALID", e.message, e)
            } catch (e: Exception) {
                promise.reject("PUT_ERROR", e.message, e)
            }
        }
    }

    @ReactMethod
    override fun putFromPath(instanceId: Double, url: String?, srcPath: String,
                             move: Boolean, options: ReadableMap, promise: Promise) {
        getLane.execute {
            try {
                if (srcPath.isEmpty()) {
                    promise.reject("PUT_INVALID", "putFromPath() requires a non-empty srcPath")
                    return@execute
                }
                val cache = getInstance(instanceId.toInt())
                val opts = putOptionsFromMap(options)
                val cacheKey = cache.putFileBlocking(
                    if (url.isNullOrEmpty()) null else url,
                    srcPath, move, opts,
                )
                promise.resolve(cacheKey)
            } catch (e: IllegalArgumentException) {
                promise.reject("PUT_INVALID", e.message, e)
            } catch (e: Exception) {
                promise.reject("PUT_ERROR", e.message, e)
            }
        }
    }

    @ReactMethod
    override fun getEntry(instanceId: Double, cacheKey: String, promise: Promise) {
        executor.execute {
            try {
                val entry = getInstance(instanceId.toInt()).getEntry(cacheKey)
                promise.resolve(entry?.let { entryToMap(it) })
            } catch (e: Exception) {
                promise.reject("GET_ENTRY_ERROR", e.message, e)
            }
        }
    }

    // The fallback behind `cache.getEntrySync` where `__mc_index` is not
    // installed. Runs on the JS thread and holds it: one index lookup, no I/O.
    @ReactMethod(isBlockingSynchronousMethod = true)
    override fun getEntrySync(instanceId: Double, cacheKey: String): String {
        val entry = getInstance(instanceId.toInt()).getEntry(cacheKey) ?: return "null"
        return readableMapToJson(entryToMap(entry)).toString()
    }

    @ReactMethod
    override fun getFailure(instanceId: Double, urlOrCacheKey: String, promise: Promise) {
        executor.execute {
            try {
                val record = getInstance(instanceId.toInt()).getFailure(urlOrCacheKey)
                if (record == null) {
                    promise.resolve(null)
                } else {
                    val map = Arguments.createMap()
                    map.putInt("status", record.status)
                    map.putString("errorCode", record.errorCode)
                    map.putString("reason", record.reason)
                    map.putDouble("firstFailedAt", record.firstFailedAt.toDouble())
                    map.putDouble("lastFailedAt", record.lastFailedAt.toDouble())
                    map.putInt("consecutive", record.consecutive)
                    map.putDouble("suppressUntil", record.suppressUntil.toDouble())
                    map.putDouble("suppressedHits", record.suppressedHits.toDouble())
                    promise.resolve(map)
                }
            } catch (e: Exception) {
                promise.reject("GET_FAILURE_ERROR", e.message, e)
            }
        }
    }

    @ReactMethod
    override fun clearFailure(instanceId: Double, urlOrCacheKey: String, promise: Promise) {
        executor.execute {
            try {
                promise.resolve(getInstance(instanceId.toInt()).clearFailure(urlOrCacheKey))
            } catch (e: Exception) {
                promise.reject("CLEAR_FAILURE_ERROR", e.message, e)
            }
        }
    }

    @ReactMethod
    override fun clearFailures(instanceId: Double, promise: Promise) {
        executor.execute {
            try {
                promise.resolve(getInstance(instanceId.toInt()).clearFailures())
            } catch (e: Exception) {
                promise.reject("CLEAR_FAILURES_ERROR", e.message, e)
            }
        }
    }

    @ReactMethod
    override fun sync(instanceId: Double, removeOrphans: Double, promise: Promise) {
        executor.execute {
            try {
                // Three-state over the bridge, since codegen has no nullable
                // boolean: negative inherits the cache's configured policy.
                val ro = if (removeOrphans < 0) null else removeOrphans != 0.0
                val result = getInstance(instanceId.toInt()).sync(ro)
                val map = Arguments.createMap()
                map.putInt("orphanedEntries", result.orphanedEntries)
                map.putInt("orphanedFiles", result.orphanedFiles)
                map.putInt("removedFiles", result.removedFiles)
                map.putInt("repairedEntries", result.repairedEntries)
                promise.resolve(map)
            } catch (e: Exception) {
                promise.reject("SYNC_ERROR", e.message, e)
            }
        }
    }

    @ReactMethod
    override fun cancelDownload(instanceId: Double, cacheKey: String, promise: Promise) {
        executor.execute {
            try {
                getInstance(instanceId.toInt()).cancelDownload(cacheKey)
                promise.resolve(null)
            } catch (e: Exception) {
                promise.reject("CANCEL_DOWNLOAD_ERROR", e.message, e)
            }
        }
    }

    /**
     * Withdraw one caller's interest, stopping the download only if nobody else
     * is waiting on it. Backs `handle.cancel()`; [cancelDownload] above is the
     * unconditional form used by `cache.cancelDownload(cacheKey)`.
     */
    @ReactMethod
    override fun cancelDownloadRequest(
        instanceId: Double,
        cacheKey: String,
        requestId: Double,
        promise: Promise,
    ) {
        executor.execute {
            try {
                getInstance(instanceId.toInt())
                    .cancelDownloadRequest(cacheKey, requestId.toLong())
                promise.resolve(null)
            } catch (e: Exception) {
                promise.reject("CANCEL_DOWNLOAD_ERROR", e.message, e)
            }
        }
    }

    /**
     * Reprioritise an in-flight download. JS maps the same
     * `0=high / 1=normal / 2=low / 3=background` integers as the rest
     * of the binding (`PRIORITY_MAP` in MediaCache.ts → C++
     * `DownloadPriority`). Out-of-range integers fall through to
     * `NORMAL` to mirror the bridge's existing `priority` parsing on
     * the get path.
     */
    @ReactMethod
    override fun setPriority(instanceId: Double, cacheKey: String, priority: Double, promise: Promise) {
        executor.execute {
            try {
                val prio = DownloadPriority.entries.getOrElse(priority.toInt()) {
                    DownloadPriority.NORMAL
                }
                getInstance(instanceId.toInt()).setPriority(cacheKey, prio)
                promise.resolve(null)
            } catch (e: Exception) {
                promise.reject("SET_PRIORITY_ERROR", e.message, e)
            }
        }
    }

    /**
     * Resolve the cache key for `(url, options)` *without* dispatching
     * a fetch. Lets the JS `Handle` install per-key listeners *before*
     * calling `get()` so a fast cache-hit can't fire events between
     * the two calls. Mirrors `MediaCache.cacheKey(url, opts)` exactly,
     * including the explicit-cacheKey precedence and the
     * `includeQueryString` cache-default fallback.
     */
    @ReactMethod
    override fun resolveCacheKey(instanceId: Double, url: String, options: ReadableMap, promise: Promise) {
        executor.execute {
            try {
                val opts = GetOptions(
                    cacheKey = if (options.hasKey("cacheKey")) options.getString("cacheKey") else null,
                    includeQueryString = if (options.hasKey("includeQueryString")) options.getBoolean("includeQueryString") else null,
                )
                val resolved = getInstance(instanceId.toInt()).cacheKey(url, opts)
                promise.resolve(resolved)
            } catch (e: Exception) {
                promise.reject("RESOLVE_CACHE_KEY_ERROR", e.message, e)
            }
        }
    }

    @ReactMethod
    override fun cancelAllDownloads(instanceId: Double, promise: Promise) {
        executor.execute {
            try {
                getInstance(instanceId.toInt()).cancelAllDownloads()
                promise.resolve(null)
            } catch (e: Exception) {
                promise.reject("CANCEL_ALL_DOWNLOADS_ERROR", e.message, e)
            }
        }
    }

    @ReactMethod
    override fun createVideoSource(instanceId: Double, cacheKey: String, url: String, promise: Promise) {
        executor.execute {
            try {
                val result = getInstance(instanceId.toInt()).getBlocking(url)
                    ?: return@execute promise.reject("VIDEO_SOURCE_ERROR", "get() returned null for $url")
                val map = Arguments.createMap()
                // BackendVideoSource keeps `uri` as the wire-format key - RN's
                // `<Video source={{ uri, type, headers }} />` prop literally
                // expects `uri`, so this object is shaped for direct binding.
                map.putString("uri", result.src)
                val ext = result.src.substringAfterLast('.', "")
                when (ext) {
                    "mp4", "m4v" -> map.putString("type", "video/mp4")
                    "webm" -> map.putString("type", "video/webm")
                }
                promise.resolve(map)
            } catch (e: Exception) {
                promise.reject("VIDEO_SOURCE_ERROR", e.message, e)
            }
        }
    }

    // --- Streaming sessions ---

    @ReactMethod
    override fun createStreamingSession(instanceId: Double, cacheKey: String, url: String, downloadMode: Double, cacheStrategy: String, promise: Promise) {
        executor.execute {
            try {
                val cache = getInstance(instanceId.toInt())
                // Empty = the cache-level strategy.
                val sessionPtr = NativeBridge.createSession(
                    cache.getNativePtr(), cacheKey, url, downloadMode.toInt(), cacheStrategy.ifEmpty { cache.strategy.type },
                )
                val id = synchronized(this) {
                    val id = nextSessionId++
                    instanceSessions.getOrPut(instanceId.toInt()) { mutableMapOf() }[id] = sessionPtr
                    id
                }
                promise.resolve(id)
            } catch (e: Exception) {
                promise.reject("SESSION_ERROR", e.message, e)
            }
        }
    }

    @ReactMethod
    override fun createStreamingSessionWithOptions(
        instanceId: Double, cacheKey: String, url: String, downloadMode: Double,
        options: ReadableMap, promise: Promise
    ) {
        executor.execute {
            try {
                val cache = getInstance(instanceId.toInt())
                val ptr = cache.getNativePtr()

                val strategy = requestStrategy(options) ?: cache.strategy
                val ttl = if (options.hasKey("ttl")) options.getDouble("ttl").toLong() else -1L
                val optionsCacheKey = if (options.hasKey("cacheKey")) options.getString("cacheKey") else null
                val ignoreServerHeaders =
                    if (options.hasKey("ignoreServerHeaders") && options.getBoolean("ignoreServerHeaders")) 1 else 0

                val tags = if (options.hasKey("tags")) {
                    val arr = options.getArray("tags")
                    Array((arr?.size() ?: 0)) { arr?.getString(it) ?: "" }
                } else emptyArray()

                val headerKeys = mutableListOf<String>()
                val headerValues = mutableListOf<String>()
                if (options.hasKey("headers")) {
                    val hMap = options.getMap("headers")
                    val iter = hMap?.keySetIterator()
                    while (iter?.hasNextKey() == true) {
                        val k = iter.nextKey()
                        hMap.getString(k)?.let { headerKeys.add(k); headerValues.add(it) }
                    }
                }

                val pinned = if (options.hasKey("pinned") && options.getBoolean("pinned")) 1 else 0
                val includeQueryString = when {
                    !options.hasKey("includeQueryString") -> -1
                    options.getBoolean("includeQueryString") -> 1
                    else -> 0
                }
                val retryConfigJson =
                    if (options.hasKey("retryConfigJson") && !options.isNull("retryConfigJson"))
                        options.getString("retryConfigJson") else null
                val timeouts = requestTimeouts(options)
                val priority = if (options.hasKey("priority")) options.getInt("priority")
                               else DownloadPriority.NORMAL.value
                val credentials = if (options.hasKey("credentials")) options.getString("credentials") else null
                val version = if (options.hasKey("version")) options.getString("version") else null
                val prefetchBytes =
                    if (options.hasKey("prefetchBytes")) options.getDouble("prefetchBytes").toLong() else 0L
                val prefetchSeconds =
                    if (options.hasKey("prefetchSeconds")) options.getDouble("prefetchSeconds").toLong() else 0L
                // JS omits a shape it was not given, so an absent key stays
                // null and inherits rather than asserting WHOLE.
                val videoStorageMode =
                    if (options.hasKey("videoStorageMode")) options.getString("videoStorageMode") else null
                val videoEvictionMode =
                    if (options.hasKey("videoEvictionMode")) options.getString("videoEvictionMode") else null
                val chunkSizeBytes =
                    if (options.hasKey("chunkSizeBytes")) options.getDouble("chunkSizeBytes").toLong() else 0L
                val fetchAheadSeconds =
                    if (options.hasKey("fetchAheadSeconds")) options.getDouble("fetchAheadSeconds").toLong() else 0L

                // Signed-URL resolution runs in JS (resolved URL passed as `url`),
                // matching the get() path - so no resolver is sent across the bridge.
                val sessionPtr = NativeBridge.createSessionOpts(
                    ptr, cacheKey, url, downloadMode.toInt(),
                    strategy.type, strategyConfigJson(strategy), ttl, optionsCacheKey, ignoreServerHeaders,
                    tags, headerKeys.toTypedArray(), headerValues.toTypedArray(),
                    /* resolver */ null, pinned, includeQueryString,
                    retryConfigJson, priority, credentials, version, videoEvictionMode,
                    prefetchBytes, prefetchSeconds, videoStorageMode, chunkSizeBytes,
                    fetchAheadSeconds,
                    timeouts?.connectMs ?: 0L, timeouts?.stallMs ?: 0L,
                    requestMaxInMemoryBodyBytes(options) ?: 0L,
                )
                val id = synchronized(this) {
                    val id = nextSessionId++
                    instanceSessions.getOrPut(instanceId.toInt()) { mutableMapOf() }[id] = sessionPtr
                    id
                }
                promise.resolve(id)
            } catch (e: Exception) {
                promise.reject("SESSION_ERROR", e.message, e)
            }
        }
    }

    @ReactMethod
    override fun prefetchStream(
        instanceId: Double, cacheKey: String, url: String,
        bytes: Double, seconds: Double, options: ReadableMap, promise: Promise
    ) {
        executor.execute {
            try {
                val cache = getInstance(instanceId.toInt())
                val ptr = cache.getNativePtr()

                val strategy = requestStrategy(options) ?: cache.strategy
                val ttl = if (options.hasKey("ttl")) options.getDouble("ttl").toLong() else -1L
                val optionsCacheKey = if (options.hasKey("cacheKey")) options.getString("cacheKey") else null
                val ignoreServerHeaders =
                    if (options.hasKey("ignoreServerHeaders") && options.getBoolean("ignoreServerHeaders")) 1 else 0

                val tags = if (options.hasKey("tags")) {
                    val arr = options.getArray("tags")
                    Array((arr?.size() ?: 0)) { arr?.getString(it) ?: "" }
                } else emptyArray()

                val headerKeys = mutableListOf<String>()
                val headerValues = mutableListOf<String>()
                if (options.hasKey("headers")) {
                    val hMap = options.getMap("headers")
                    val iter = hMap?.keySetIterator()
                    while (iter?.hasNextKey() == true) {
                        val k = iter.nextKey()
                        hMap.getString(k)?.let { headerKeys.add(k); headerValues.add(it) }
                    }
                }

                val pinned = if (options.hasKey("pinned") && options.getBoolean("pinned")) 1 else 0
                val includeQueryString = when {
                    !options.hasKey("includeQueryString") -> -1
                    options.getBoolean("includeQueryString") -> 1
                    else -> 0
                }
                val retryConfigJson =
                    if (options.hasKey("retryConfigJson") && !options.isNull("retryConfigJson"))
                        options.getString("retryConfigJson") else null
                val timeouts = requestTimeouts(options)
                val priority = if (options.hasKey("priority")) options.getInt("priority")
                               else DownloadPriority.NORMAL.value
                val credentials = if (options.hasKey("credentials")) options.getString("credentials") else null
                val version = if (options.hasKey("version")) options.getString("version") else null
                val optBytes =
                    if (options.hasKey("prefetchBytes")) options.getDouble("prefetchBytes").toLong() else 0L
                val optSeconds =
                    if (options.hasKey("prefetchSeconds")) options.getDouble("prefetchSeconds").toLong() else 0L
                val videoStorageMode =
                    if (options.hasKey("videoStorageMode")) options.getString("videoStorageMode") else null
                val videoEvictionMode =
                    if (options.hasKey("videoEvictionMode")) options.getString("videoEvictionMode") else null
                val chunkSizeBytes =
                    if (options.hasKey("chunkSizeBytes")) options.getDouble("chunkSizeBytes").toLong() else 0L
                val fetchAheadSeconds =
                    if (options.hasKey("fetchAheadSeconds")) options.getDouble("fetchAheadSeconds").toLong() else 0L
                // Adaptive (HLS/DASH) URLs warm the rendition the player's ABR
                // cap selects - parse `bitrate` to the native wire pair. No-op
                // for progressive URLs (the core ignores it).
                val bitrate = dev.mediacache.BitrateOption.parse(
                    if (options.hasKey("bitrate")) options.getString("bitrate") else null)

                NativeBridge.prefetchStream(
                    ptr, cacheKey, url,
                    strategy.type, strategyConfigJson(strategy), ttl, optionsCacheKey, ignoreServerHeaders,
                    tags, headerKeys.toTypedArray(), headerValues.toTypedArray(),
                    /* resolver */ null, pinned, includeQueryString,
                    retryConfigJson, priority, credentials, version, videoEvictionMode,
                    if (bytes > 0.0) bytes.toLong() else optBytes,
                    if (seconds > 0.0) seconds.toLong() else optSeconds,
                    videoStorageMode, chunkSizeBytes, fetchAheadSeconds,
                    bitrate.preference, bitrate.maxBitrate,
                    timeouts?.connectMs ?: 0L, timeouts?.stallMs ?: 0L,
                    requestMaxInMemoryBodyBytes(options) ?: 0L,
                )
                promise.resolve(null)
            } catch (e: Exception) {
                promise.reject("PREFETCH_STREAM_ERROR", e.message, e)
            }
        }
    }

    @ReactMethod
    override fun destroyStreamingSession(instanceId: Double, sessionId: Double, promise: Promise) {
        executor.execute {
            try {
                instanceSessions[instanceId.toInt()]?.remove(sessionId.toInt())?.let { NativeBridge.destroySession(it) }
                promise.resolve(null)
            } catch (e: Exception) {
                promise.reject("DESTROY_SESSION_ERROR", e.message, e)
            }
        }
    }

    @ReactMethod
    override fun getBufferedRanges(instanceId: Double, cacheKey: String, promise: Promise) {
        executor.execute {
            try {
                val id = instanceId.toInt()
                val ptr = getInstance(id).getNativePtr()
                val raw = NativeBridge.getBufferedRanges(ptr, cacheKey)
                // Trace, not debug: the buffer bar polls this while a video
                // plays, so at any higher level it would drown the log.
                logFor(id).trace(LogEvents.VIDEO_READ_PROGRESS) {
                    mapOf(LogFields.CACHE_KEY to cacheKey, "rangeCount" to raw.size / 2)
                }
                val arr = Arguments.createArray()
                for (i in raw.indices step 2) {
                    val range = Arguments.createMap()
                    range.putDouble("fromBytes", raw[i].toDouble())
                    range.putDouble("toBytes", raw[i + 1].toDouble())
                    arr.pushMap(range)
                }
                promise.resolve(arr)
            } catch (e: Exception) {
                promise.reject("BUFFERED_RANGES_ERROR", e.message, e)
            }
        }
    }

    @ReactMethod
    override fun getTotalSize(instanceId: Double, cacheKey: String, promise: Promise) {
        executor.execute {
            try {
                val id = instanceId.toInt()
                val ptr = getInstance(id).getNativePtr()
                val size = NativeBridge.getTotalSize(ptr, cacheKey)
                logFor(id).trace(LogEvents.VIDEO_READ_PROGRESS) {
                    mapOf(LogFields.CACHE_KEY to cacheKey, LogFields.TOTAL_BYTES to size)
                }
                promise.resolve(size.toDouble())
            } catch (e: Exception) {
                promise.reject("TOTAL_SIZE_ERROR", e.message, e)
            }
        }
    }

    @ReactMethod
    override fun requestRange(instanceId: Double, sessionId: Double, start: Double, end: Double) {
        instanceSessions[instanceId.toInt()]?.get(sessionId.toInt())?.let {
            NativeBridge.sessionRequestRange(it, start.toLong(), end.toLong())
        }
    }

    @ReactMethod
    override fun sessionPlayerIdle(instanceId: Double, sessionId: Double) {
        instanceSessions[instanceId.toInt()]?.get(sessionId.toInt())?.let { NativeBridge.sessionPlayerIdle(it) }
    }

    // Subscription-driven producer cadence (design §10). Fire-and-forget; the
    // JS layer resolves the min across live subscribers and pushes only diffs.
    // A missing instance is a safe no-op (the cache is gone / being torn down).
    @ReactMethod
    override fun setProgressCadence(instanceId: Double, kind: Double, cacheKey: String, intervalMs: Double, minBytes: Double) {
        instances[instanceId.toInt()]?.setProgressCadence(kind.toInt(), cacheKey, intervalMs.toInt(), minBytes.toLong())
    }

    @ReactMethod
    override fun clearProgressCadence(instanceId: Double, kind: Double, cacheKey: String) {
        instances[instanceId.toInt()]?.clearProgressCadence(kind.toInt(), cacheKey)
    }

    // --- Events ---

    @ReactMethod
    override fun on(instanceId: Double, eventType: Double, promise: Promise) {
        subscribe(instanceId, eventType, null, promise)
    }

    /**
     * Per-key sibling of [on]. Registers against the C++ core's per-key
     * listener index (`EventEmitter::onForCacheKey`, reached here through
     * `NativeBridge.onEventForCacheKey`) instead of the cache-wide one - which is
     * what the standalone Kotlin and Swift SDKs have always done.
     *
     * The gain is in the core, not on the wire. `hasListenersFor(type, cacheKey)`
     * decides whether an event is computed at all, and a cache-wide
     * registration answers yes for *every* key: one `downloadProgress`
     * subscriber made every concurrent download produce and ship progress, all
     * of it discarded by the key filter in JS. Scoped to a key, the others do
     * no work.
     */
    @ReactMethod
    override fun onForCacheKey(
        instanceId: Double,
        eventType: Double,
        cacheKey: String,
        promise: Promise,
    ) {
        subscribe(instanceId, eventType, cacheKey, promise)
    }

    /** Shared body of [on] / [onForCacheKey]. A null [cacheKey] subscribes cache-wide. */
    private fun subscribe(
        instanceId: Double,
        eventType: Double,
        cacheKey: String?,
        promise: Promise,
    ) {
        // CRITICAL: listener registration runs synchronously on the React
        // Native modules queue thread (no `executor.execute`). If we punted
        // this work to the executor, it would race with subsequent
        // `get()` calls (also on the executor) - and the C++ side would
        // start emitting `mediaRequested` / `downloadStarted` / `cacheMiss`
        // before our native callback was registered, silently dropping
        // events. `NativeBridge.onEvent` is a cheap in-memory map insert,
        // so blocking the queue thread for it is fine and guarantees
        // ordering: when this `@ReactMethod` returns, every downstream
        // JS call is processed AFTER the listener is live.
        try {
            val instId = instanceId.toInt()
            val typeInt = eventType.toInt()
            val ptr = getInstance(instId).getNativePtr()

            // Decide under the lock whether we're the first subscriber
            // for this (instance, type[, cacheKey]) tuple. Only the first
            // subscriber registers a native callback; subsequent subscribers
            // just bump the refcount and share the existing one. This keeps
            // every real C++ event to a single `emit("MediaCacheEvent")`
            // regardless of how many JS listeners are attached - the
            // JS-side `NativeEventEmitter` filter fans back out to each
            // subscriber exactly once.
            val subKey = subKeyFor(typeInt, cacheKey)
            var needsNativeRegistration = false
            val listenerId: Int
            synchronized(this) {
                val typeMap = sharedSubs.getOrPut(instId) { mutableMapOf() }
                val existing = typeMap[subKey]
                if (existing != null) {
                    existing.refCount++
                } else {
                    needsNativeRegistration = true
                }
                listenerId = nextListenerId++
                listenerTypeMap.getOrPut(instId) { mutableMapOf() }[listenerId] = subKey
            }

            if (needsNativeRegistration) {
                // `KeyedEventCallback` is the *payload* shape (it carries
                // `bytesReceived` / `totalBytes`), not the subscription scope -
                // both routes below use it so there is one callback body. Mind
                // the two similar JNI names: `onEventKeyed` subscribes
                // cache-wide with this rich payload, while `onEventForCacheKey`
                // subscribes to a single key. Same JNI cost either way; the C++
                // side populates the extra fields zero-cost.
                val callback = object : KeyedEventCallback {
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
                        val params = Arguments.createMap()
                        params.putInt("instanceId", instId)
                        params.putInt("type", type)
                        params.putString("cacheKey", cacheKey)
                        params.putDouble("sizeBytes", sizeBytes.toDouble())
                        params.putDouble("percent", percent)
                        params.putDouble("bytesReceived", bytesReceived.toDouble())
                        params.putDouble("totalBytes", totalBytes.toDouble())
                        // Only on the event types that carry them, so the
                        // common progress payload keeps its old wire shape -
                        // the JS side zero-defaults whatever is absent.
                        if (reason != null) params.putString("reason", reason)
                        if (httpStatus != 0) params.putInt("httpStatus", httpStatus)
                        if (consecutiveFailures != 0)
                            params.putInt("consecutiveFailures", consecutiveFailures)
                        if (suppressUntil != 0L)
                            params.putDouble("suppressUntil", suppressUntil.toDouble())
                        // Attach the merged byte ranges on cacheProgress so a JS
                        // buffer bar renders straight from the single bridge event
                        // (no JS→native `getBufferedRanges` round-trip). Resolved
                        // natively here on the emit thread; cheap RangeStore read.
                        if (type == MediaCache.EventType.CACHE_PROGRESS) {
                            val raw = NativeBridge.getBufferedRanges(ptr, cacheKey)
                            val arr = Arguments.createArray()
                            var i = 0
                            while (i + 1 < raw.size) {
                                val r = Arguments.createMap()
                                r.putDouble("fromBytes", raw[i].toDouble())
                                r.putDouble("toBytes", raw[i + 1].toDouble())
                                arr.pushMap(r)
                                i += 2
                            }
                            params.putArray("ranges", arr)
                        }
                        try {
                            reactApplicationContext
                                .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
                                .emit("MediaCacheEvent", params)
                        } catch (e: Exception) {
                            // Usually a reload or teardown with the JS context
                            // already gone. Debug rather than warn because a
                            // progress stream that outlives the context would
                            // otherwise emit one of these per chunk.
                            logFor(instId).debug(LogEvents.BRIDGE_CALL_FAILED) {
                                mapOf(
                                    LogFields.METHOD to "emit:MediaCacheEvent",
                                    LogFields.CACHE_KEY to cacheKey,
                                    LogFields.ERROR to e.toString(),
                                )
                            }
                        }
                    }
                }
                val nativeId =
                    if (cacheKey == null) {
                        NativeBridge.onEventKeyed(ptr, typeInt, callback)
                    } else {
                        NativeBridge.onEventForCacheKey(ptr, cacheKey, typeInt, callback)
                    }
                synchronized(this) {
                    // Another thread may have raced us (e.g. via a parallel
                    // @ReactMethod dispatch if an app overrides the module
                    // queue). Fall back to the existing sub.
                    val typeMap = sharedSubs.getOrPut(instId) { mutableMapOf() }
                    val winner = typeMap[subKey]
                    if (winner == null) {
                        typeMap[subKey] = SharedEventSub(nativeId, 1)
                    } else {
                        winner.refCount++
                        NativeBridge.removeEvent(ptr, nativeId)
                    }
                }
            }

            promise.resolve(listenerId)
        } catch (e: Exception) {
            promise.reject("ON_ERROR", e.message, e)
        }
    }

    @ReactMethod
    override fun removeListener(instanceId: Double, id: Double) {
        val instId = instanceId.toInt()
        val lid = id.toInt()
        val ptr = getInstance(instId).getNativePtr()
        var nativeIdToRemove: Int? = null
        synchronized(this) {
            // One path for both kinds - the subKey already distinguishes a
            // cache-wide subscription from a per-key one.
            val subKey = listenerTypeMap[instId]?.remove(lid) ?: return
            val typeMap = sharedSubs[instId] ?: return
            val sub = typeMap[subKey] ?: return
            sub.refCount--
            if (sub.refCount <= 0) {
                nativeIdToRemove = sub.nativeId
                typeMap.remove(subKey)
            }
        }
        nativeIdToRemove?.let { NativeBridge.removeEvent(ptr, it) }
    }

    @ReactMethod
    override fun addListener(@Suppress("UNUSED_PARAMETER") eventName: String) {
        // Required for NativeEventEmitter
    }

    @ReactMethod
    override fun removeListeners(@Suppress("UNUSED_PARAMETER") count: Double) {
        // Required for NativeEventEmitter
    }

    // --- Cleanup ---

    override fun onCatalystInstanceDestroy() {
        for ((id, _) in instances.toMap()) {
            instanceSessions.remove(id)?.values?.forEach { NativeBridge.destroySession(it) }
            sharedInstances.remove(id)
            instances.remove(id)?.let { cache ->
                val ptr = cache.getNativePtr()
                sharedSubs.remove(id)?.values?.forEach { NativeBridge.removeEvent(ptr, it.nativeId) }
                listenerTypeMap.remove(id)
                cache.destroy()
            }
        }
        instances.clear()
        // After `cache.destroy()`, so the parked calls in the lanes have already
        // been forced down by teardown's cancel and have nothing left to wait for.
        executor.shutdown()
        getLane.shutdown()
        videoLane.shutdown()
        super.onCatalystInstanceDestroy()
    }
}
