package dev.mediacache.capacitor

import android.graphics.Color
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.view.MotionEvent
import android.view.View
import android.view.ViewGroup
import android.widget.FrameLayout
import androidx.media3.common.MediaItem
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory
import androidx.media3.ui.PlayerView
import com.getcapacitor.JSArray
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import dev.mediacache.CacheConfig
import dev.mediacache.CacheLocation
import dev.mediacache.LogEvents
import dev.mediacache.LogFields
import dev.mediacache.LogLevel
import dev.mediacache.MediaCacheLog
import dev.mediacache.MediaCacheLogger
import dev.mediacache.MediaCacheDataSourceFactory
import dev.mediacache.CacheStrategy
import dev.mediacache.CachedMedia
import dev.mediacache.applyBitrate
import dev.mediacache.DecayEvictionConfig
import dev.mediacache.DecayEvictionPolicy
import dev.mediacache.DownloadPriority
import dev.mediacache.EventCallback
import dev.mediacache.ByteRange
import dev.mediacache.GetOptions
import dev.mediacache.IdleCacheDecayConfig
import dev.mediacache.InvalidationMode
import dev.mediacache.KeyedEventCallback
import dev.mediacache.LFUEvictionPolicy
import dev.mediacache.LRUEvictionPolicy
import dev.mediacache.MediaCache
import dev.mediacache.MemberKind
import dev.mediacache.NativeBridge
import dev.mediacache.NativeCustomCachePlugin
import dev.mediacache.NativeCustomEvictionPolicy
import dev.mediacache.NegativeCacheConfig
import dev.mediacache.ProactiveSweepConfig
import dev.mediacache.PutOptions
import dev.mediacache.RetryConfig
import dev.mediacache.TransportTimeouts
import dev.mediacache.SecondsRange
import dev.mediacache.VideoDownloadMode
import dev.mediacache.VideoMemberDataSourceFactory
import dev.mediacache.VideoMemberStore
import dev.mediacache.VideoMemberStoreConfig
import dev.mediacache.VideoPrefetchConfig
import dev.mediacache.VideoShape
import java.io.File
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch

/**
 * Largest stored body `get` sends over the bridge (as base64) when no file
 * holds it and neither the request nor the cache sets `maxInMemoryBodyBytes`;
 * the same as the core's default.
 */
private const val DEFAULT_MAX_IN_MEMORY_BODY_BYTES = 100L * 1024 * 1024

@UnstableApi
@CapacitorPlugin(name = "MediaCache")
class MediaCachePlugin : Plugin() {
    private val caches = mutableMapOf<String, MediaCache>()
    /** Each cache's configured `maxInMemoryBodyBytes`, for sizing what `get` bridges. */
    private val maxInMemoryBodyBytes = mutableMapOf<String, Long>()
    /**
     * The plugin's own log per cache, sharing the cache's sink and threshold so
     * bridge-side failures land in the same stream as the SDK's own records.
     */
    private val logs = mutableMapOf<String, MediaCacheLog>()
    private val sessions = mutableMapOf<String, Long>()
    private val sessionCaches = mutableMapOf<String, String>()
    private val players = mutableMapOf<String, PlayerHolder>()
    // Per-video member stores, keyed by an opaque storeId handed back to JS.
    // They borrow the owning cache's storage + HTTP client, so they MUST be
    // released (destroyVideoMemberStore) before the cache.
    private val videoStores = mutableMapOf<String, VideoMemberStore>()
    private var videoStoreNextId = 1

    // Refcounted shared subscriptions keyed by (cacheId, eventTypeInt).
    // Only the first JS subscriber for a given pair installs a native C++
    // callback; subsequent subscribers share it and bump a refcount. The
    // native callback always calls notifyListeners() exactly once per real
    // event, avoiding the K-fold fan-out that would otherwise happen
    // because Capacitor's notifyListeners broadcasts to every JS handler
    // that registered via addListener('MediaCacheEvent').
    private data class SharedEventSub(val nativeId: Int, var refCount: Int)
    private val sharedSubs = mutableMapOf<String, MutableMap<Int, SharedEventSub>>()
    private val listenerTypeMap = mutableMapOf<String, MutableMap<String, Int>>() // cacheId -> listenerId -> eventTypeInt
    private val listenerCaches = mutableMapOf<String, String>() // listenerId -> cacheId
    private val eventLock = Any()
    private var nextId = 1
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main)

    private data class PlayerHolder(
        val exoPlayer: ExoPlayer,
        val playerView: PlayerView,
        val container: FrameLayout,
        val cacheKey: String,
        val isBehind: Boolean = false,
        val pollRunnable: Runnable? = null,
        var isFullscreen: Boolean = false,
        var savedX: Float = 0f,
        var savedY: Float = 0f,
        var savedWidth: Int = 0,
        var savedHeight: Int = 0,
        // Intended (unmuted) volume so muting can restore it. `muted` mutes by
        // setting the ExoPlayer volume to 0 without losing the desired level.
        var volume: Float = 1f,
        var muted: Boolean = false,
        // For HLS/DASH streams: the per-video member-store factory backing this
        // player. Owns a VideoMemberStore (one cache entry per video) that MUST be
        // closed on teardown before the owning cache.
        val videoMemberDsFactory: VideoMemberDataSourceFactory? = null,
        // For progressive streams: the factory whose FULL-mode background
        // download must be closed on teardown, before the owning cache.
        val streamDsFactory: MediaCacheDataSourceFactory? = null,
        // Unsubscribe handle for the push-based core CACHE_PROGRESS subscription
        // (streaming tier). Must be invoked before the owning cache is destroyed.
        val cacheProgressUnsub: (() -> Unit)? = null,
    )

    private val mainHandler = Handler(Looper.getMainLooper())
    private val playerTouchEnabled = mutableMapOf<String, Boolean>()

    private fun genId(prefix: String): String = "$prefix-${nextId++}"

    // ── Hole-punch: transparent WebView setup ─────────────────────────

    override fun load() {
        super.load()
        bridge?.webView?.let { wv ->
            wv.setBackgroundColor(Color.TRANSPARENT)
            wv.setLayerType(View.LAYER_TYPE_HARDWARE, null)
        }

        // Touch forwarding: intercept touches that land on player regions
        bridge?.webView?.setOnTouchListener { _, event ->
            val px = event.x
            val py = event.y
            for ((playerId, holder) in players) {
                if (playerTouchEnabled[playerId] != true) continue
                if (holder.isFullscreen) continue
                val c = holder.container
                if (px >= c.x && px <= c.x + c.width &&
                    py >= c.y && py <= c.y + c.height) {
                    val localEvent = MotionEvent.obtain(event).apply {
                        offsetLocation(-c.x, -c.y)
                    }
                    c.dispatchTouchEvent(localEvent)
                    localEvent.recycle()
                    return@setOnTouchListener true
                }
            }
            false
        }
    }

    // ── Lifecycle ─────────────────────────────────────────────────────

    /**
     * Merge platform overrides into the base config.
     * Resolution: shared ← native ← android.
     */
    private fun resolveAndroidConfig(raw: JSObject): JSObject {
        val merged = JSObject()
        copyAllKeys(raw, merged)

        // Layer `native` overrides
        raw.optJSONObject("native")?.let { copyAllKeys(JSObject(it.toString()), merged) }

        // Layer `android` overrides (wins)
        raw.optJSONObject("android")?.let { copyAllKeys(JSObject(it.toString()), merged) }

        // Strip platform sections so downstream code doesn't re-parse them
        merged.remove("web")
        merged.remove("native")
        merged.remove("ios")
        merged.remove("android")

        return merged
    }

    /**
     * The log for a cache, or a silent one for calls that name a cache which is
     * already gone - teardown races reach here and must not crash.
     */
    private fun logFor(cacheId: String?): MediaCacheLog =
        logs[cacheId] ?: MediaCacheLog.SILENT

    /** `logLevel` from the JS config; `warn` when unset or unrecognised. */
    private fun resolveLogLevel(config: JSObject): LogLevel {
        val named = config.optString("logLevel", "")
        if (named.isNotEmpty()) {
            LogLevel.entries.firstOrNull { it.name.equals(named, ignoreCase = true) }
                ?.let { return it }
        }
        return LogLevel.WARN
    }

    /**
     * A sink that carries records from the Kotlin SDK and the C++ core under it
     * up to the app's WebView logger, so one sink installed in JavaScript covers
     * the whole stack rather than just its WebView third.
     *
     * Null when the host installed no JS logger: the SDK and core then write to
     * logcat themselves and nothing is serialized into the WebView.
     *
     * Called from arbitrary native threads. `notifyListeners` is thread-safe.
     * Levelling and URL redaction already happened before the record got here.
     */
    private fun logForwarderFor(cacheId: String, config: JSObject): MediaCacheLogger? {
        if (!config.optBoolean("forwardLogs", false)) return null
        return MediaCacheLogger { level, event, context ->
            val data = JSObject()
                .put("cacheId", cacheId)
                .put("level", level.name.lowercase())
                .put("event", event)
                .put("context", JSObject().also { ctx ->
                    // Longs and throwables have no JSON form; everything else
                    // the bridge can carry goes across as-is.
                    for ((key, value) in context) {
                        ctx.put(key, when (value) {
                            null -> org.json.JSONObject.NULL
                            is String, is Boolean, is Int, is Double -> value
                            is Long -> value.toDouble()
                            is Float -> value.toDouble()
                            else -> value.toString()
                        })
                    }
                })
            notifyListeners("MediaCacheLogEvent", data)
        }
    }

    private fun copyAllKeys(src: JSObject, dst: JSObject) {
        val keys = src.keys()
        while (keys.hasNext()) {
            val key = keys.next()
            dst.put(key, src.get(key))
        }
    }

    @PluginMethod
    fun create(call: PluginCall) {
        val rawConfig = call.getObject("config") ?: JSObject()
        val config = resolveAndroidConfig(rawConfig)

        // `location` resolves through the SDK, same as React Native and
        // Flutter. Until it did, this hardcoded `cacheDir`, so an Ionic app that
        // wanted its media to survive Android reclaiming the cache directory had
        // no way to say so short of computing an absolute path itself.
        val basePath = config.optString("basePath", "")
            .ifEmpty {
                CacheLocation.resolveBasePath(
                    context,
                    CacheLocation.fromWire(config.optString("location", "cache"))
                        ?: CacheLocation.CACHE,
                    config.optString("name", CacheLocation.DEFAULT_NAME),
                )
            }

        val decayHalfLifeMs = config.optLong("decayHalfLifeMs", 604_800_000)
        val sizeWeight = config.optDouble("sizeWeight", 0.0)
        val ageWeight = config.optDouble("ageWeight", 0.0)

        val evictionPolicy: dev.mediacache.EvictionPolicy
        val evictionPolicyRaw = config.opt("evictionPolicy")
        if (evictionPolicyRaw is org.json.JSONObject) {
            val policyType = evictionPolicyRaw.optString("type", "decay")
            val policyConfig = mutableMapOf<String, Any>()
            val keys = evictionPolicyRaw.keys()
            while (keys.hasNext()) {
                val k = keys.next()
                if (k != "type") {
                    val v = evictionPolicyRaw.opt(k)
                    if (v is Boolean) policyConfig[k] = v
                    else if (v is String) policyConfig[k] = v
                    else if (v is Number) policyConfig[k] = v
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
            val evictionPolicyStr = evictionPolicyRaw?.toString() ?: "decay"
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

        val proactiveSweepObj = config.optJSONObject("proactiveSweep")
        val proactiveSweep = ProactiveSweepConfig(
            enabled = proactiveSweepObj?.optBoolean("enabled", false) ?: false,
            targetPercent = proactiveSweepObj?.optDouble("targetPercent", 50.0) ?: 50.0,
            intervalHours = proactiveSweepObj?.optDouble("intervalHours", 24.0) ?: 24.0,
        )

        val idleDecayObj = config.optJSONObject("idleCacheDecay")
        val idleCacheDecay = IdleCacheDecayConfig(
            enabled = idleDecayObj?.optBoolean("enabled", false) ?: false,
            halfLifeDays = idleDecayObj?.optDouble("halfLifeDays", 7.0) ?: 7.0,
            minBudgetBytes = idleDecayObj?.optLong("minBudgetBytes", 0) ?: 0,
            sweepIntervalHours = idleDecayObj?.optDouble("sweepIntervalHours", 12.0) ?: 12.0,
        )

        // A shape the caller did not choose stays null: only an explicit
        // `whole` refuses a chunk-eviction request rather than promoting
        // storage to satisfy it, so defaulting here would turn every cache into
        // a choice.
        val videoStorageMode = VideoShape.fromWire(config.optString("videoStorageMode", ""))
        val videoEvictionMode = VideoShape.fromWire(config.optString("videoEvictionMode", ""))
        val chunkSizeBytes = config.optLong("chunkSizeBytes", 4L * 1024 * 1024)

        val prefetchObj = config.optJSONObject("videoPrefetch")
        val videoPrefetch = VideoPrefetchConfig(
            downloadMode = if (prefetchObj?.optString("downloadMode", "progressive") == "full")
                VideoDownloadMode.FULL else VideoDownloadMode.PROGRESSIVE,
            prefetchBytes = prefetchObj?.optLong("prefetchBytes", 0L) ?: 0L,
            prefetchSeconds = prefetchObj?.optLong("prefetchSeconds", 0L) ?: 0L,
            fetchAheadSeconds = prefetchObj?.optLong("fetchAheadSeconds", 0L) ?: 0L,
        )

        val plugins = mutableListOf<NativeCustomCachePlugin>()
        val pluginsRaw = config.optJSONArray("plugins")
        if (pluginsRaw != null) {
            for (i in 0 until pluginsRaw.length()) {
                val entry = pluginsRaw.opt(i)
                val (pType, pCfg) = when (entry) {
                    is String -> entry to mutableMapOf<String, Any>()
                    is org.json.JSONObject -> {
                        val t = entry.optString("type", "")
                        val cfgMap = mutableMapOf<String, Any>()
                        val keys = entry.keys()
                        while (keys.hasNext()) {
                            val k = keys.next()
                            if (k == "type") continue
                            val v = entry.opt(k)
                            when (v) {
                                is Boolean -> cfgMap[k] = v
                                is Number -> cfgMap[k] = v.toDouble()
                                is String -> cfgMap[k] = v
                                else -> {}
                            }
                        }
                        t to cfgMap
                    }
                    else -> "" to mutableMapOf()
                }
                if (pType.isNotBlank()) {
                    plugins.add(NativeCustomCachePlugin(pType, pCfg))
                }
            }
        }

        val retryConfig = parseRetryConfig(config.optJSONObject("retry"))
        val negativeCacheConfig = parseNegativeCacheConfig(config.optJSONObject("negativeCache"))

        // Pluggable storage/index backends (design §11): flatten the type name +
        // scalar JSON object into the SDK config. Only scalars cross - no bytes.
        fun adapterTypeOf(key: String): String? =
            config.optString(key, "").takeIf { it.isNotBlank() }
        fun adapterConfigOf(key: String): Map<String, Any>? {
            val obj = config.optJSONObject(key) ?: return null
            return buildMap {
                val keys = obj.keys()
                while (keys.hasNext()) {
                    val k = keys.next()
                    obj.opt(k)?.let { put(k, it) }
                }
            }.takeIf { it.isNotEmpty() }
        }
        val storageAdapterType = adapterTypeOf("storageAdapterType")
        val storageAdapterConfig = adapterConfigOf("storageAdapterConfig")
        val indexAdapterType = adapterTypeOf("indexAdapterType")
        val indexAdapterConfig = adapterConfigOf("indexAdapterConfig")

        // Index write cadence + cross-realm coherence (index-persistence §5).
        val indexPersistence = config.optJSONObject("indexPersistence")?.let { m ->
            dev.mediacache.IndexPersistenceConfig(
                mode = m.optString("mode", "auto"),
                debounceMs = m.optLong("debounceMs", 100),
                maxDelayMs = m.optLong("maxDelayMs", 1000),
                maxBatch = m.optInt("maxBatch", 256),
            )
        }
        val indexCoherence = config.optJSONObject("indexCoherence")?.let { m ->
            dev.mediacache.IndexCoherenceConfig(
                shared = m.optBoolean("shared", false),
                readThrough = m.optBoolean("readThrough", false),
                staleMs = m.optLong("staleMs", 0),
            )
        }

        // Opt-in storage-pressure eviction (storage-pressure design).
        val storagePressure = config.optJSONObject("storagePressure")?.let { m ->
            dev.mediacache.StoragePressureConfig(
                enabled = m.optBoolean("enabled", false),
                thresholdBytes = m.optLong("thresholdBytes", 1024L * 1024 * 1024),
                targetFreeBytes = m.optLong("targetFreeBytes", 2L * 1024 * 1024 * 1024),
                minBudgetBytes = m.optLong("minBudgetBytes", 10L * 1024 * 1024),
                aggressiveness = m.optString("aggressiveness", "moderate"),
                cooldownMs = m.optLong("cooldownMs", 60_000),
            )
        }

        // Index sync. Absent = the Kotlin defaults, which are the same ones the
        // web half applies, so an app that never mentions `sync` gets identical
        // behaviour on both.
        val syncCfg = config.optJSONObject("sync")?.let { m ->
            dev.mediacache.SyncConfig(
                onStartup = m.optBoolean("onStartup", true),
                periodic = m.optBoolean("periodic", false),
                intervalMs = m.optLong("intervalMs", 3_600_000),
                removeOrphanedFiles = m.optBoolean("removeOrphanedFiles", false),
            )
        } ?: dev.mediacache.SyncConfig()

        // Allocated before the cache is built so the logger can tag the records
        // the constructor itself emits.
        val cacheId = genId("cache")
        val cacheConfig = CacheConfig(
            basePath = basePath,
            maxSizeBytes = config.optLong("maxSizeBytes", 500L * 1024 * 1024),
            strategy = mapStrategy(config.opt("strategy")),
            strategies = config.optJSONArray("strategies")?.let { arr ->
                (0 until arr.length()).mapNotNull { strategyFromWire(arr.opt(it)) }
            } ?: emptyList(),
            ttl = if (config.has("ttl")) config.optLong("ttl") else null,
            maxConcurrentDownloads = config.optInt("maxConcurrentDownloads", 0),
            cleanupIntervalMs = config.optLong("cleanupIntervalMs", 3_600_000),
            downloadProgressIntervalMs = config.optInt("downloadProgressIntervalMs", 100),
            downloadProgressMinBytes = config.optLong("downloadProgressMinBytes", 0),
            cacheProgressIntervalMs = config.optInt("cacheProgressIntervalMs", 100),
            cacheProgressMinBytes = config.optLong("cacheProgressMinBytes", 0),
            logLevel = resolveLogLevel(config),
            logger = logForwarderFor(cacheId, config),
            forwardTrace = config.optBoolean("forwardTrace", false),
            redactUrls = config.optBoolean("redactUrls", true),
            retry = retryConfig,
            timeouts = TransportTimeouts.fromJson(config.optJSONObject("timeouts")),
            negativeCache = negativeCacheConfig,
            evictionPolicy = evictionPolicy,
            proactiveSweep = proactiveSweep,
            idleCacheDecay = idleCacheDecay,
            videoStorageMode = videoStorageMode,
            videoEvictionMode = videoEvictionMode,
            chunkSizeBytes = chunkSizeBytes,
            videoPrefetch = videoPrefetch,
            includeQueryString = config.optBoolean("includeQueryString", true),
            // JS layer normalizes staleIfError to a number (-1 unlimited / 0 never / >0 s).
            staleIfError = if (config.has("staleIfError")) config.optLong("staleIfError") else null,
            maxInMemoryBodyBytes = if (config.has("maxInMemoryBodyBytes")) config.optLong("maxInMemoryBodyBytes") else null,
            layout = config.optString("layout", "mirror"),
            naming = config.optString("naming", "original"),
            ignoreServerHeaders = config.optBoolean("ignoreServerHeaders", false),
            cookies = config.optBoolean("cookies", true),
            plugins = plugins,
            storageAdapterType = storageAdapterType,
            storageAdapterConfig = storageAdapterConfig,
            indexAdapterType = indexAdapterType,
            indexAdapterConfig = indexAdapterConfig,
            indexPersistence = indexPersistence,
            indexCoherence = indexCoherence,
            storagePressure = storagePressure ?: dev.mediacache.StoragePressureConfig(),
            sync = syncCfg,
        )

        val cache = MediaCache(cacheConfig)
        // Event-driven storage-pressure trigger: register the OS low-storage
        // broadcast receiver when the config opts in (storage-pressure design §4).
        if (storagePressure?.enabled == true) {
            cache.registerStoragePressureReceiver(context)
        }
        caches[cacheId] = cache
        cacheConfig.maxInMemoryBodyBytes?.takeIf { it > 0 }?.let { maxInMemoryBodyBytes[cacheId] = it }
        logs[cacheId] = MediaCacheLog(
            sink = cacheConfig.logger ?: MediaCacheLogger.logcat(),
            threshold = cacheConfig.logLevel,
            redactUrls = cacheConfig.redactUrls,
        )
        call.resolve(JSObject().put("cacheId", cacheId))
    }

    @PluginMethod
    fun destroy(call: PluginCall) {
        val cacheId = call.getString("cacheId") ?: return call.reject("cacheId required")
        cleanupListenersForCache(cacheId)
        caches.remove(cacheId)?.destroy()
        maxInMemoryBodyBytes.remove(cacheId)
        logs.remove(cacheId)
        call.resolve()
    }

    // ── Get / Has ─────────────────────────────────────────────────────

    @PluginMethod
    fun get(call: PluginCall) {
        val cacheId = call.getString("cacheId") ?: return call.reject("cacheId required")
        val cache = caches[cacheId] ?: return call.reject("Cache not found")
        val url = call.getString("url") ?: return call.reject("url required")
        val opts = call.getObject("options") ?: JSObject()

        scope.launch(Dispatchers.IO) {
            try {
                val tagsArray = mutableListOf<String>()
                opts.optJSONArray("tags")?.let { arr ->
                    for (i in 0 until arr.length()) tagsArray.add(arr.getString(i))
                }
                val headersMap = mutableMapOf<String, String>()
                opts.optJSONObject("headers")?.let { obj ->
                    obj.keys().forEach { k -> headersMap[k] = obj.getString(k) }
                }
                val includeQs: Boolean? = if (opts.has("includeQueryString")) opts.optBoolean("includeQueryString", true) else null
                // Byte-range slice get() - {fromBytes, toBytes}, end exclusive. Absent ⇒
                // null ⇒ whole-resource get. Routed into the C++ composite offset
                // path natively (bytes stay native-side; read back with a ranged read).
                val rangeObj = opts.optJSONObject("range")
                // `{fromBytes, toBytes}` → byte range; `{fromSeconds, toSeconds}` → progressive-MP4
                // seconds window (native resolves it via the moov). Mutually exclusive.
                val byteRange = rangeObj?.takeIf { it.has("fromBytes") || it.has("toBytes") }
                    ?.let { ByteRange(it.optLong("fromBytes", 0L), it.optLong("toBytes", 0L)) }
                val secondsRange = rangeObj?.takeIf { it.has("fromSeconds") || it.has("toSeconds") }
                    ?.let { SecondsRange(it.optDouble("fromSeconds", -1.0), it.optDouble("toSeconds", -1.0)) }
                val requestCap = opts.optLong("maxInMemoryBodyBytes", 0L).takeIf { it > 0 }
                val bridgeCap = requestCap ?: maxInMemoryBodyBytes[cacheId] ?: DEFAULT_MAX_IN_MEMORY_BODY_BYTES
                // `cache.get(...)` now returns a `Handle` (awaitable +
                // observable), not a `CachedMedia?`. The Capacitor plugin's
                // contract is to resolve the JS-side `MediaCache.get` Promise
                // with a `CachedMedia | null`, so we await the handle here.
                // Per-key event subscription / cancel / setPriority are
                // exposed separately through `getLive` on the JS side
                // (`js/capacitor/src/Handle.ts`).
                val handle = cache.get(
                    url,
                    GetOptions(
                        strategy = mapRequestStrategy(opts),
                        ttl = opts.optLong("ttl", -1),
                        cacheKey = if (opts.has("cacheKey")) opts.getString("cacheKey") else null,
                        ignoreServerHeaders = opts.optBoolean("ignoreServerHeaders", false),
                        tags = tagsArray,
                        headers = headersMap,
                        pinned = opts.optBoolean("pinned", false),
                        includeQueryString = includeQs,
                        retry = parseRetryConfig(opts.optJSONObject("retry")),
                        timeouts = TransportTimeouts.fromJson(opts.optJSONObject("timeouts")),
                        negativeCache = parseNegativeCacheConfig(opts.optJSONObject("negativeCache")),
                        maxInMemoryBodyBytes = requestCap,
                        priority = mapPriority(opts.optString("priority", "normal")),
                        // Change-detection re-render stamp on the entry (parity with
                        // put()); the C++ core persists it on every resolve.
                        version = if (opts.has("version")) opts.getString("version") else null,
                        range = byteRange,
                        rangeSeconds = secondsRange,
                        // Identity of the JS handle behind this fetch, so its
                        // `cancel()` withdraws one caller instead of stopping a
                        // download sibling handles are still waiting for. Absent
                        // ⇒ 0 ⇒ no identity (a plain `get` has no handle here).
                        requestId = call.getDouble("requestId")?.toLong() ?: 0L,
                    ),
                )
                val result: CachedMedia? = handle.await()
                val ret = JSObject()
                // A content:// src means no file holds the body (network-only,
                // or an adapter that keeps no files). The webview cannot load
                // it, so the body crosses as base64 and the JS side wraps it in
                // a blob: URL. One too large to cross keeps the content:// src.
                val bridged = result?.takeIf {
                    it.src.startsWith("content://") &&
                        (it.isInMemory || it.sizeBytes <= bridgeCap)
                }?.let { media ->
                    try { media.data() } catch (_: java.io.IOException) { null }
                }
                if (result != null && bridged != null) {
                    ret.put("src", "")
                    ret.put("body", android.util.Base64.encodeToString(bridged, android.util.Base64.NO_WRAP))
                    result.release()
                } else {
                    ret.put("src", result?.src ?: "")
                }
                ret.put("fromCache", result?.fromCache ?: false)
                ret.put("sizeBytes", result?.sizeBytes ?: 0)
                ret.put("cacheKey", result?.cacheKey ?: "")
                call.resolve(ret)
            } catch (e: Exception) {
                call.reject(e.message ?: "get failed")
            }
        }
    }

    @PluginMethod
    fun has(call: PluginCall) {
        val cacheId = call.getString("cacheId") ?: return call.reject("cacheId required")
        val cache = caches[cacheId] ?: return call.reject("Cache not found")
        val cacheKey = call.getString("cacheKey") ?: return call.reject("cacheKey required")
        call.resolve(JSObject().put("value", cache.has(cacheKey)))
    }

    // ── Composite members (control-plane + opt-in Layer-2 bytes) ──────────

    @PluginMethod
    fun compositeWriteMember(call: PluginCall) {
        val cache = caches[call.getString("cacheId")] ?: return call.reject("Cache not found")
        val parentCacheKey = call.getString("parentCacheKey") ?: return call.reject("parentCacheKey required")
        val memberId = call.getString("memberId") ?: return call.reject("memberId required")
        val data = decodeB64(call.getString("data"))
        val ttlSec = call.getLong("ttlSec")?.toLong() ?: -1L
        scope.launch(Dispatchers.IO) {
            try {
                cache.composite(parentCacheKey).write(memberId, data, ttlSec)
                call.resolve()
            } catch (e: Exception) { call.reject(e.message ?: "compositeWriteMember failed") }
        }
    }

    @PluginMethod
    fun compositeReadMember(call: PluginCall) {
        val cache = caches[call.getString("cacheId")] ?: return call.reject("Cache not found")
        val parentCacheKey = call.getString("parentCacheKey") ?: return call.reject("parentCacheKey required")
        val memberId = call.getString("memberId") ?: return call.reject("memberId required")
        scope.launch(Dispatchers.IO) {
            try {
                val bytes = cache.composite(parentCacheKey).read(memberId)
                call.resolve(JSObject().put("data", bytes?.let { encodeB64(it) }))
            } catch (e: Exception) { call.reject(e.message ?: "compositeReadMember failed") }
        }
    }

    @PluginMethod
    fun compositeHasMember(call: PluginCall) {
        val cache = caches[call.getString("cacheId")] ?: return call.reject("Cache not found")
        val parentCacheKey = call.getString("parentCacheKey") ?: return call.reject("parentCacheKey required")
        val memberId = call.getString("memberId") ?: return call.reject("memberId required")
        call.resolve(JSObject().put("value", cache.composite(parentCacheKey).has(memberId)))
    }

    @PluginMethod
    fun compositeListMembers(call: PluginCall) {
        val cache = caches[call.getString("cacheId")] ?: return call.reject("Cache not found")
        val parentCacheKey = call.getString("parentCacheKey") ?: return call.reject("parentCacheKey required")
        val arr = JSArray()
        cache.composite(parentCacheKey).list().forEach { m ->
            arr.put(JSObject().apply {
                put("id", m.id); put("offset", m.offset)
                put("length", m.length); put("present", m.present)
            })
        }
        call.resolve(JSObject().put("members", arr))
    }

    @PluginMethod
    fun compositeEvictMember(call: PluginCall) {
        val cache = caches[call.getString("cacheId")] ?: return call.reject("Cache not found")
        val parentCacheKey = call.getString("parentCacheKey") ?: return call.reject("parentCacheKey required")
        val memberId = call.getString("memberId") ?: return call.reject("memberId required")
        cache.composite(parentCacheKey).evict(memberId)
        call.resolve()
    }

    // ── Composite Layer-1 offset chunks (opt-in byte read/write) ──────────

    @PluginMethod
    fun compositeWriteChunk(call: PluginCall) {
        val cache = caches[call.getString("cacheId")] ?: return call.reject("Cache not found")
        val cacheKey = call.getString("cacheKey") ?: return call.reject("cacheKey required")
        val offset = call.getLong("offset")?.toLong() ?: -1L
        val data = decodeB64(call.getString("data"))
        scope.launch(Dispatchers.IO) {
            try {
                cache.composite(cacheKey).writeChunk(offset, data)
                call.resolve()
            } catch (e: Exception) { call.reject(e.message ?: "compositeWriteChunk failed") }
        }
    }

    @PluginMethod
    fun compositeReadChunk(call: PluginCall) {
        val cache = caches[call.getString("cacheId")] ?: return call.reject("Cache not found")
        val cacheKey = call.getString("cacheKey") ?: return call.reject("cacheKey required")
        val offset = call.getLong("offset")?.toLong() ?: -1L
        val length = call.getLong("length")?.toLong() ?: -1L
        scope.launch(Dispatchers.IO) {
            try {
                val bytes = cache.composite(cacheKey).readChunk(offset, length)
                call.resolve(JSObject().put("data", bytes?.let { encodeB64(it) }))
            } catch (e: Exception) { call.reject(e.message ?: "compositeReadChunk failed") }
        }
    }

    /**
     * `[fromBytes, toBytes)` of an entry's bytes, across chunk boundaries. Waits
     * up to 10 s for bytes a download is still writing; `data` is null if the
     * window is not complete by then.
     */
    @PluginMethod
    fun readRange(call: PluginCall) {
        val cache = caches[call.getString("cacheId")] ?: return call.reject("Cache not found")
        val cacheKey = call.getString("cacheKey") ?: return call.reject("cacheKey required")
        val fromBytes = call.getLong("fromBytes") ?: -1L
        val toBytes = call.getLong("toBytes") ?: -1L
        if (fromBytes < 0 || toBytes <= fromBytes) {
            return call.reject("fromBytes >= 0 and toBytes > fromBytes required")
        }
        scope.launch(Dispatchers.IO) {
            try {
                val bytes = cache.readRange(cacheKey, fromBytes, toBytes)
                call.resolve(JSObject().put("data", bytes?.let { encodeB64(it) }))
            } catch (e: Exception) { call.reject(e.message ?: "readRange failed") }
        }
    }

    @PluginMethod
    fun compositeGetRanges(call: PluginCall) {
        val cache = caches[call.getString("cacheId")] ?: return call.reject("Cache not found")
        val cacheKey = call.getString("cacheKey") ?: return call.reject("cacheKey required")
        val arr = JSArray()
        for (r in cache.composite(cacheKey).ranges()) {
            arr.put(JSObject().put("fromBytes", r.fromBytes).put("toBytes", r.toBytes))
        }
        call.resolve(JSObject().put("ranges", arr))
    }

    @PluginMethod
    fun compositeEvictChunk(call: PluginCall) {
        val cache = caches[call.getString("cacheId")] ?: return call.reject("Cache not found")
        val cacheKey = call.getString("cacheKey") ?: return call.reject("cacheKey required")
        val offset = call.getLong("offset")?.toLong() ?: -1L
        val length = call.getLong("length")?.toLong() ?: -1L
        scope.launch(Dispatchers.IO) {
            try {
                cache.composite(cacheKey).evictChunk(offset, length)
                call.resolve()
            } catch (e: Exception) { call.reject(e.message ?: "compositeEvictChunk failed") }
        }
    }

    // ── VideoMemberStore (per-video control-plane) ────────────────────────

    @PluginMethod
    fun createVideoMemberStore(call: PluginCall) {
        val cache = caches[call.getString("cacheId")] ?: return call.reject("Cache not found")
        val cfg = call.getObject("config") ?: JSObject()
        val headersMap = mutableMapOf<String, String>()
        cfg.optJSONObject("headers")?.let { obj ->
            obj.keys().forEach { k -> headersMap[k] = obj.getString(k) }
        }
        // Resolver inherits the cache-level resolver (per-store JS resolvers are
        // a documented follow-up on the Capacitor bridge).
        val store = cache.createVideoMemberStore(
            VideoMemberStoreConfig(
                strategy = mapRequestStrategy(cfg) ?: cache.strategy,
                manifestTtl = if (cfg.has("manifestTtl")) cfg.optLong("manifestTtl") else null,
                segmentTtl = if (cfg.has("segmentTtl")) cfg.optLong("segmentTtl") else null,
                keyTtl = if (cfg.has("keyTtl")) cfg.optLong("keyTtl") else null,
                headers = headersMap,
                includeQueryString = cfg.optBoolean("includeQueryString", true),
                cacheKey = if (cfg.has("cacheKey")) cfg.getString("cacheKey") else null,
                videoEvictionMode = VideoShape.fromWire(cfg.optString("videoEvictionMode", "")),
                chunkSizeBytes = cfg.optLong("chunkSizeBytes", 0L),
                format = if (cfg.has("format")) cfg.getString("format") else null,
                ttl = if (cfg.has("ttl")) cfg.optLong("ttl") else null,
                tags = cfg.optJSONArray("tags")?.let { arr ->
                    (0 until arr.length()).map { arr.getString(it) }
                } ?: emptyList(),
                pinned = cfg.optBoolean("pinned", false),
                priority = if (cfg.has("priority")) mapPriority(cfg.optString("priority", "normal")) else null,
                credentials = if (cfg.has("credentials")) cfg.getString("credentials") else null,
                version = if (cfg.has("version")) cfg.getString("version") else null,
                ignoreServerHeaders = if (cfg.has("ignoreServerHeaders")) cfg.optBoolean("ignoreServerHeaders") else null,
                retry = parseRetryConfig(cfg.optJSONObject("retry")),
                timeouts = TransportTimeouts.fromJson(cfg.optJSONObject("timeouts")),
            ),
        )
        val storeId = "vms-${videoStoreNextId++}"
        videoStores[storeId] = store
        call.resolve(JSObject().put("storeId", storeId))
    }

    @PluginMethod
    fun destroyVideoMemberStore(call: PluginCall) {
        call.getString("storeId")?.let { videoStores.remove(it)?.close() }
        call.resolve()
    }

    // Warm a SECTION of an HLS/DASH video into the store's composite entry - the
    // native control-plane: bytes never cross the bridge. fromSeconds/toSeconds omitted
    // (or toSeconds <= fromSeconds) warm the whole video.
    @PluginMethod
    fun warmVideoSection(call: PluginCall) {
        val cache = caches[call.getString("cacheId")] ?: return call.reject("Cache not found")
        // The member store is optional - omit `storeId` for the implicit-store form.
        val url = call.getString("url") ?: return call.reject("url required")
        val store = if (call.getString("storeId") != null) vmsOf(call) else null
        val fromSeconds = call.getDouble("fromSeconds") ?: -1.0
        val toSeconds = call.getDouble("toSeconds") ?: -1.0
        val bitrate = parseBitrate(call)
        val format = call.getString("format")
        scope.launch(Dispatchers.IO) {
            try {
                val r = if (store != null) {
                    cache.warmVideoSection(store, url, fromSeconds, toSeconds, bitrate)
                } else {
                    cache.warmVideoSection(
                        url,
                        dev.mediacache.WarmVideoSectionOptions(
                            fromSeconds = fromSeconds, toSeconds = toSeconds, bitrate = bitrate, format = format,
                        ),
                    )
                }
                call.resolve(
                    JSObject()
                        .put("membersWarmed", r.membersWarmed)
                        .put("membersFailed", r.membersFailed)
                )
            } catch (e: Exception) {
                call.reject(e.message ?: "warmVideoSection failed")
            }
        }
    }

    /**
     * Read the JS `bitrate` option into the string form
     * [dev.mediacache.MediaCache.warmVideoSection] takes
     * (`'highest'`/`'lowest'`/`'auto'` or a bits/sec cap). A numeric `bitrate`
     * (older callers) is coerced to its string form.
     */
    private fun parseBitrate(call: PluginCall): String {
        call.getDouble("bitrate")?.let { return it.toLong().toString() }
        return call.getString("bitrate") ?: "highest"
    }

    @PluginMethod
    fun videoMemberNote(call: PluginCall) {
        val store = vmsOf(call) ?: return call.reject("store not found")
        val url = call.getString("url") ?: return call.reject("url required")
        store.note(url, call.getBoolean("isManifest", false) ?: false)
        call.resolve()
    }

    @PluginMethod
    fun videoMemberParentCacheKey(call: PluginCall) {
        val store = vmsOf(call) ?: return call.reject("store not found")
        call.resolve(JSObject().put("parentCacheKey", store.parentCacheKey))
    }

    @PluginMethod
    fun videoMemberId(call: PluginCall) {
        val store = vmsOf(call) ?: return call.reject("store not found")
        val url = call.getString("url") ?: return call.reject("url required")
        call.resolve(JSObject().put("memberId", store.memberId(url, rangeOf(call))))
    }

    @PluginMethod
    fun videoMemberRead(call: PluginCall) {
        val store = vmsOf(call) ?: return call.reject("store not found")
        val url = call.getString("url") ?: return call.reject("url required")
        val range = rangeOf(call)
        scope.launch(Dispatchers.IO) {
            try {
                val bytes = store.read(url, range)
                call.resolve(JSObject().put("data", bytes?.let { encodeB64(it) }))
            } catch (e: Exception) { call.reject(e.message ?: "videoMemberRead failed") }
        }
    }

    @PluginMethod
    fun videoMemberWrite(call: PluginCall) {
        val store = vmsOf(call) ?: return call.reject("store not found")
        val url = call.getString("url") ?: return call.reject("url required")
        val data = decodeB64(call.getString("data"))
        val kind = mapMemberKind(call.getString("kind"))
        val range = rangeOf(call)
        scope.launch(Dispatchers.IO) {
            try {
                store.write(url, data, kind, range)
                call.resolve()
            } catch (e: Exception) { call.reject(e.message ?: "videoMemberWrite failed") }
        }
    }

    @PluginMethod
    fun videoMemberFetchThrough(call: PluginCall) {
        val store = vmsOf(call) ?: return call.reject("store not found")
        val url = call.getString("url") ?: return call.reject("url required")
        val kind = mapMemberKind(call.getString("kind"))
        val range = rangeOf(call)
        scope.launch(Dispatchers.IO) {
            try {
                val bytes = store.fetchThrough(url, kind, range)
                call.resolve(JSObject().put("data", encodeB64(bytes)))
            } catch (e: Exception) { call.reject(e.message ?: "videoMemberFetchThrough failed") }
        }
    }

    @PluginMethod
    fun videoMemberSignUrl(call: PluginCall) {
        val store = vmsOf(call) ?: return call.reject("store not found")
        val url = call.getString("url") ?: return call.reject("url required")
        call.resolve(JSObject().put("url",
            store.signUrl(url, call.getBoolean("forceRefresh", false) ?: false)))
    }

    @PluginMethod
    fun videoMemberInvalidateSignedUrl(call: PluginCall) {
        val store = vmsOf(call) ?: return call.reject("store not found")
        val url = call.getString("url") ?: return call.reject("url required")
        store.invalidateSignedUrl(url)
        call.resolve()
    }

    private fun vmsOf(call: PluginCall): VideoMemberStore? =
        call.getString("storeId")?.let { videoStores[it] }

    // (fromBytes < 0 or toBytes <= fromBytes) → no range; otherwise a closed
    // half-open `[fromBytes, toBytes)`. The Capacitor tier supports closed byte ranges
    // only (open-ended `#start-` member ids are a documented follow-up).
    private fun rangeOf(call: PluginCall): ByteRange? {
        val s = call.getLong("fromBytes")?.toLong() ?: -1L
        val e = call.getLong("toBytes")?.toLong() ?: -1L
        return if (s >= 0 && e > s) ByteRange(s, e) else null
    }

    private fun mapMemberKind(s: String?): MemberKind = when (s) {
        "manifest" -> MemberKind.MANIFEST
        "key" -> MemberKind.KEY
        else -> MemberKind.SEGMENT
    }

    private fun decodeB64(b64: String?): ByteArray =
        if (b64.isNullOrEmpty()) ByteArray(0)
        else android.util.Base64.decode(b64, android.util.Base64.DEFAULT)

    private fun encodeB64(bytes: ByteArray): String =
        android.util.Base64.encodeToString(bytes, android.util.Base64.NO_WRAP)

    @PluginMethod
    fun put(call: PluginCall) {
        val cacheId = call.getString("cacheId") ?: return call.reject("cacheId required")
        val cache = caches[cacheId] ?: return call.reject("Cache not found")
        // url MAY be null - that signals a key-only put. The JS proxy
        // already pre-flights the cacheKey requirement, but we re-check
        // here so any direct native call still gets the same error
        // shape every other SDK enforces.
        val url = call.getString("url")
        val opts = call.getObject("options") ?: JSObject()
        val cacheKey = if (opts.has("cacheKey")) opts.getString("cacheKey") else null
        if (url.isNullOrEmpty() && cacheKey.isNullOrEmpty()) {
            return call.reject("put: cacheKey is required when url is null")
        }
        val dataB64 = call.getString("data") ?: ""

        scope.launch(Dispatchers.IO) {
            try {
                val bytes = if (dataB64.isEmpty()) {
                    ByteArray(0)
                } else {
                    android.util.Base64.decode(dataB64, android.util.Base64.DEFAULT)
                }
                val tagsArray = mutableListOf<String>()
                opts.optJSONArray("tags")?.let { arr ->
                    for (i in 0 until arr.length()) tagsArray.add(arr.getString(i))
                }
                val headersMap = mutableMapOf<String, String>()
                opts.optJSONObject("headers")?.let { obj ->
                    obj.keys().forEach { k -> headersMap[k] = obj.getString(k) }
                }
                val includeQs: Boolean? = if (opts.has("includeQueryString")) opts.optBoolean("includeQueryString", true) else null
                val resolvedCacheKey = cache.putBlocking(
                    url,
                    bytes,
                    PutOptions(
                        strategy = mapStrategy(opts.opt("strategy")),
                        ttl = if (opts.has("ttl")) opts.optLong("ttl") else null,
                        cacheKey = cacheKey,
                        ignoreServerHeaders = opts.optBoolean("ignoreServerHeaders", false),
                        tags = tagsArray,
                        headers = headersMap,
                        pinned = opts.optBoolean("pinned", false),
                        includeQueryString = includeQs,
                        priority = mapPriority(opts.optString("priority", "normal")),
                        retry = parseRetryConfig(opts.optJSONObject("retry")),
                        credentials = if (opts.has("credentials")) opts.getString("credentials") else null,
                        naming = if (opts.has("naming")) opts.getString("naming") else null,
                        filename = if (opts.has("filename")) opts.getString("filename") else null,
                        version = if (opts.has("version")) opts.getString("version") else null,
                    ),
                )
                if (resolvedCacheKey.isEmpty()) {
                    call.reject("put: native returned empty key")
                } else {
                    call.resolve(JSObject().put("cacheKey", resolvedCacheKey))
                }
            } catch (e: Exception) {
                call.reject(e.message ?: "put failed")
            }
        }
    }

    @PluginMethod
    fun putFromPath(call: PluginCall) {
        val cacheId = call.getString("cacheId") ?: return call.reject("cacheId required")
        val cache = caches[cacheId] ?: return call.reject("Cache not found")
        val url = call.getString("url")
        val srcPath = call.getString("srcPath") ?: ""
        val move = call.getBoolean("move", false) ?: false
        val opts = call.getObject("options") ?: JSObject()
        val cacheKey = if (opts.has("cacheKey")) opts.getString("cacheKey") else null

        if (srcPath.isEmpty()) {
            return call.reject("putFromPath: srcPath is required")
        }
        if (url.isNullOrEmpty() && cacheKey.isNullOrEmpty()) {
            return call.reject("putFromPath: cacheKey is required when url is null")
        }

        scope.launch(Dispatchers.IO) {
            try {
                val tagsArray = mutableListOf<String>()
                opts.optJSONArray("tags")?.let { arr ->
                    for (i in 0 until arr.length()) tagsArray.add(arr.getString(i))
                }
                val headersMap = mutableMapOf<String, String>()
                opts.optJSONObject("headers")?.let { obj ->
                    obj.keys().forEach { k -> headersMap[k] = obj.getString(k) }
                }
                val includeQs: Boolean? = if (opts.has("includeQueryString")) opts.optBoolean("includeQueryString", true) else null
                val resolvedCacheKey = cache.putFileBlocking(
                    url,
                    srcPath,
                    move,
                    PutOptions(
                        strategy = mapStrategy(opts.opt("strategy")),
                        ttl = if (opts.has("ttl")) opts.optLong("ttl") else null,
                        cacheKey = cacheKey,
                        ignoreServerHeaders = opts.optBoolean("ignoreServerHeaders", false),
                        tags = tagsArray,
                        headers = headersMap,
                        pinned = opts.optBoolean("pinned", false),
                        includeQueryString = includeQs,
                        priority = mapPriority(opts.optString("priority", "normal")),
                        retry = parseRetryConfig(opts.optJSONObject("retry")),
                        credentials = if (opts.has("credentials")) opts.getString("credentials") else null,
                        naming = if (opts.has("naming")) opts.getString("naming") else null,
                        filename = if (opts.has("filename")) opts.getString("filename") else null,
                        version = if (opts.has("version")) opts.getString("version") else null,
                    ),
                )
                if (resolvedCacheKey.isEmpty()) {
                    call.reject("putFromPath: native returned empty key")
                } else {
                    call.resolve(JSObject().put("cacheKey", resolvedCacheKey))
                }
            } catch (e: Exception) {
                call.reject(e.message ?: "putFromPath failed")
            }
        }
    }

    @PluginMethod
    fun getEntry(call: PluginCall) {
        val cacheId = call.getString("cacheId") ?: return call.reject("cacheId required")
        val cache = caches[cacheId] ?: return call.reject("Cache not found")
        val cacheKey = call.getString("cacheKey") ?: return call.reject("cacheKey required")
        val entry = cache.getEntry(cacheKey)
        if (entry == null) {
            call.resolve()
        } else {
            call.resolve(serializeCacheEntry(entry))
        }
    }

    // ── Negative cache ────────────────────────────────────────────────

    @PluginMethod
    fun getFailure(call: PluginCall) {
        val cacheId = call.getString("cacheId") ?: return call.reject("cacheId required")
        val cache = caches[cacheId] ?: return call.reject("Cache not found")
        val urlOrCacheKey = call.getString("urlOrCacheKey") ?: return call.reject("urlOrCacheKey required")
        val ret = JSObject()
        // `record` is always present, `null` when nothing is known: a bare null
        // cannot be a Capacitor result, so the shape has to be a wrapper.
        val r = cache.getFailure(urlOrCacheKey)
        if (r == null) {
            ret.put("record", org.json.JSONObject.NULL)
        } else {
            val rec = JSObject()
            rec.put("status", r.status)
            rec.put("errorCode", r.errorCode)
            rec.put("reason", r.reason)
            rec.put("firstFailedAt", r.firstFailedAt)
            rec.put("lastFailedAt", r.lastFailedAt)
            rec.put("consecutive", r.consecutive)
            rec.put("suppressUntil", r.suppressUntil)
            rec.put("suppressedHits", r.suppressedHits)
            ret.put("record", rec)
        }
        call.resolve(ret)
    }

    @PluginMethod
    fun clearFailure(call: PluginCall) {
        val cacheId = call.getString("cacheId") ?: return call.reject("cacheId required")
        val cache = caches[cacheId] ?: return call.reject("Cache not found")
        val urlOrCacheKey = call.getString("urlOrCacheKey") ?: return call.reject("urlOrCacheKey required")
        val ret = JSObject()
        ret.put("cleared", cache.clearFailure(urlOrCacheKey))
        call.resolve(ret)
    }

    @PluginMethod
    fun clearFailures(call: PluginCall) {
        val cacheId = call.getString("cacheId") ?: return call.reject("cacheId required")
        val cache = caches[cacheId] ?: return call.reject("Cache not found")
        val ret = JSObject()
        ret.put("count", cache.clearFailures())
        call.resolve(ret)
    }

    // ── Invalidation ──────────────────────────────────────────────────

    @PluginMethod
    fun invalidate(call: PluginCall) {
        val cacheId = call.getString("cacheId") ?: return call.reject("cacheId required")
        val cache = caches[cacheId] ?: return call.reject("Cache not found")
        val cacheKey = call.getString("cacheKey") ?: return call.reject("cacheKey required")
        cache.invalidate(cacheKey, invalidationMode(call))
        call.resolve()
    }

    private fun invalidationMode(call: PluginCall): InvalidationMode =
        if (call.getBoolean("soft", false) ?: false) InvalidationMode.SOFT else InvalidationMode.HARD

    @PluginMethod
    fun revalidate(call: PluginCall) {
        val cacheId = call.getString("cacheId") ?: return call.reject("cacheId required")
        val cache = caches[cacheId] ?: return call.reject("Cache not found")
        val cacheKey = call.getString("cacheKey") ?: return call.reject("cacheKey required")
        val force = call.getBoolean("force", false) ?: false
        scope.launch(Dispatchers.IO) {
            try {
                val r = cache.revalidate(cacheKey, force)
                val ret = JSObject()
                    .put("status", r.status.wireName)
                    .put("cacheKey", r.cacheKey)
                r.error?.let { ret.put("error", it) }
                r.errorCode?.let { ret.put("errorCode", it) }
                r.reason?.let { ret.put("reason", it) }
                call.resolve(ret)
            } catch (e: Exception) { call.reject(e.message ?: "revalidate failed") }
        }
    }

    @PluginMethod
    fun invalidateMany(call: PluginCall) {
        val cacheId = call.getString("cacheId") ?: return call.reject("cacheId required")
        val cache = caches[cacheId] ?: return call.reject("Cache not found")
        val cacheKeys = mutableListOf<String>()
        call.getArray("cacheKeys")?.let { arr ->
            for (i in 0 until arr.length()) cacheKeys.add(arr.getString(i))
        }
        call.resolve(JSObject().put("count", cache.invalidateMany(cacheKeys, invalidationMode(call))))
    }

    @PluginMethod
    fun invalidateByTag(call: PluginCall) {
        val cacheId = call.getString("cacheId") ?: return call.reject("cacheId required")
        val cache = caches[cacheId] ?: return call.reject("Cache not found")
        val tag = call.getString("tag") ?: return call.reject("tag required")
        val count = cache.invalidateByTag(tag, invalidationMode(call))
        call.resolve(JSObject().put("count", count))
    }

    @PluginMethod
    fun clear(call: PluginCall) {
        val cacheId = call.getString("cacheId") ?: return call.reject("cacheId required")
        val cache = caches[cacheId] ?: return call.reject("Cache not found")
        cache.clear()
        call.resolve()
    }

    // ── Pin / Unpin ───────────────────────────────────────────────────

    @PluginMethod
    fun pin(call: PluginCall) {
        val cacheId = call.getString("cacheId") ?: return call.reject("cacheId required")
        val cache = caches[cacheId] ?: return call.reject("Cache not found")
        val cacheKey = call.getString("cacheKey") ?: return call.reject("cacheKey required")
        cache.pin(cacheKey)
        call.resolve()
    }

    @PluginMethod
    fun unpin(call: PluginCall) {
        val cacheId = call.getString("cacheId") ?: return call.reject("cacheId required")
        val cache = caches[cacheId] ?: return call.reject("Cache not found")
        val cacheKey = call.getString("cacheKey") ?: return call.reject("cacheKey required")
        cache.unpin(cacheKey)
        call.resolve()
    }

    // ── Stats / Metrics ───────────────────────────────────────────────

    @PluginMethod
    fun stats(call: PluginCall) {
        val cacheId = call.getString("cacheId") ?: return call.reject("cacheId required")
        val cache = caches[cacheId] ?: return call.reject("Cache not found")
        val s = cache.stats()
        val ret = JSObject()
        ret.put("totalSizeBytes", s.totalSizeBytes)
        ret.put("maxSizeBytes", s.maxSizeBytes)
        ret.put("entryCount", s.entryCount)
        ret.put("usagePercent", s.usagePercent)
        ret.put("activeDownloads", s.activeDownloads)
        ret.put("queuedDownloads", s.queuedDownloads)
        call.resolve(ret)
    }

    @PluginMethod
    fun metrics(call: PluginCall) {
        val cacheId = call.getString("cacheId") ?: return call.reject("cacheId required")
        val cache = caches[cacheId] ?: return call.reject("Cache not found")
        val m = cache.metrics()
        val ret = JSObject()
        ret.put("totalRequests", m.totalRequests)
        ret.put("cacheHits", m.cacheHits)
        ret.put("cacheMisses", m.cacheMisses)
        ret.put("hitRate", m.hitRate)
        ret.put("totalBytesDownloaded", m.totalBytesDownloaded)
        ret.put("totalBytesServedFromCache", m.totalBytesServedFromCache)
        ret.put("bandwidthSaved", m.bandwidthSaved)
        ret.put("bandwidthSavedPercent", m.bandwidthSavedPercent)
        ret.put("avgCacheLatencyMs", m.avgCacheLatencyMs)
        ret.put("avgNetworkLatencyMs", m.avgNetworkLatencyMs)
        ret.put("totalErrors", m.totalErrors)
        ret.put("totalRetries", m.totalRetries)
        ret.put("failedDownloads", m.failedDownloads)
        ret.put("activeDownloads", m.activeDownloads)
        ret.put("queuedDownloads", m.queuedDownloads)
        ret.put("completedDownloads", m.completedDownloads)
        ret.put("suppressedRequests", m.suppressedRequests)
        ret.put("activeFailures", m.activeFailures)
        call.resolve(ret)
    }

    @PluginMethod
    fun resetMetrics(call: PluginCall) {
        val cacheId = call.getString("cacheId") ?: return call.reject("cacheId required")
        val cache = caches[cacheId] ?: return call.reject("Cache not found")
        cache.resetMetrics()
        call.resolve()
    }

    // ── List / Sync / Chunks ─────────────────────────────────────────

    @PluginMethod
    fun listAll(call: PluginCall) {
        val cacheId = call.getString("cacheId") ?: return call.reject("cacheId required")
        val cache = caches[cacheId] ?: return call.reject("Cache not found")
        val list = cache.listAll()
        val arr = JSArray()
        for (e in list) {
            arr.put(serializeCacheEntry(e))
        }
        call.resolve(JSObject().put("entries", arr))
    }

    @PluginMethod
    fun listChunks(call: PluginCall) {
        val cacheId = call.getString("cacheId") ?: return call.reject("cacheId required")
        val cache = caches[cacheId] ?: return call.reject("Cache not found")
        val cacheKey = call.getString("cacheKey") ?: return call.reject("cacheKey required")
        val chunks = cache.listChunks(cacheKey)
        val arr = JSArray()
        for (e in chunks) {
            arr.put(serializeCacheEntry(e))
        }
        call.resolve(JSObject().put("entries", arr))
    }

    @PluginMethod
    fun setVideoEvictionMode(call: PluginCall) {
        val cacheId = call.getString("cacheId") ?: return call.reject("cacheId required")
        val cache = caches[cacheId] ?: return call.reject("Cache not found")
        val cacheKey = call.getString("cacheKey") ?: return call.reject("cacheKey required")
        val mode = VideoShape.fromWire(call.getString("mode"))
            ?: return call.reject("mode ('whole' | 'chunk') required")
        call.resolve(JSObject().put("value", cache.setVideoEvictionMode(cacheKey, mode)))
    }

    @PluginMethod
    fun getTotalSize(call: PluginCall) {
        val cacheId = call.getString("cacheId") ?: return call.reject("cacheId required")
        val cache = caches[cacheId] ?: return call.reject("Cache not found")
        val cacheKey = call.getString("cacheKey") ?: return call.reject("cacheKey required")
        val size = NativeBridge.getTotalSize(cache.getNativePtr(), cacheKey)
        call.resolve(JSObject().put("size", size))
    }

    @PluginMethod
    fun sync(call: PluginCall) {
        val cacheId = call.getString("cacheId") ?: return call.reject("cacheId required")
        val cache = caches[cacheId] ?: return call.reject("Cache not found")
        // Absent stays absent, so the cache's own removeOrphanedFiles decides.
        val r = cache.sync(call.getBoolean("removeOrphans"))
        val ret = JSObject()
        ret.put("orphanedEntries", r.orphanedEntries)
        ret.put("orphanedFiles", r.orphanedFiles)
        ret.put("removedFiles", r.removedFiles)
        ret.put("repairedEntries", r.repairedEntries)
        call.resolve(ret)
    }

    // ── Downloads ─────────────────────────────────────────────────────

    @PluginMethod
    fun enqueueDownload(call: PluginCall) {
        val cacheId = call.getString("cacheId") ?: return call.reject("cacheId required")
        val cache = caches[cacheId] ?: return call.reject("Cache not found")
        val cacheKey = call.getString("cacheKey") ?: return call.reject("cacheKey required")
        val url = call.getString("url") ?: return call.reject("url required")
        val priority = mapPriority(call.getString("priority", "normal") ?: "normal")
        cache.enqueueDownload(
            cacheKey, url,
            fromBytes = call.getLong("fromBytes")?.toLong() ?: -1,
            toBytes = call.getLong("toBytes")?.toLong() ?: -1,
            priority = priority,
        )
        call.resolve()
    }

    /**
     * `requestId` present ⇒ one caller withdrawing (a JS handle's `cancel()`),
     * which stops the download only if nobody else is waiting on it. Absent or 0
     * ⇒ the unconditional `cancelDownload(cacheKey)`.
     */
    @PluginMethod
    fun cancelDownload(call: PluginCall) {
        val cacheId = call.getString("cacheId") ?: return call.reject("cacheId required")
        val cache = caches[cacheId] ?: return call.reject("Cache not found")
        val cacheKey = call.getString("cacheKey") ?: return call.reject("cacheKey required")
        val requestId = call.getDouble("requestId")?.toLong() ?: 0L
        if (requestId != 0L) {
            cache.cancelDownloadRequest(cacheKey, requestId)
        } else {
            cache.cancelDownload(cacheKey)
        }
        call.resolve()
    }

    @PluginMethod
    fun cancelAllDownloads(call: PluginCall) {
        val cacheId = call.getString("cacheId") ?: return call.reject("cacheId required")
        val cache = caches[cacheId] ?: return call.reject("Cache not found")
        cache.cancelAllDownloads()
        call.resolve()
    }

    /**
     * Release the resources backing a resolved `src` - a web-only effect
     * (revokes blob URLs minted by the web shim's `get()`). On Android the
     * resolved src is a `file://` path owned by the cache index, so there
     * is nothing to free: resolve as a no-op so cross-platform code can
     * call `release()` unconditionally.
     */
    @PluginMethod
    fun release(call: PluginCall) {
        call.resolve()
    }

    /**
     * Reprioritise an in-flight download. Args: cacheId, key,
     * priority (0=high, 1=normal, 2=low, 3=background - same int
     * mapping the rest of the cross-platform bindings use).
     * No-op when the key has no in-flight download (engine guard).
     * Used by the JS proxy's `Handle.setPriority(...)`.
     */
    @PluginMethod
    fun setPriority(call: PluginCall) {
        val cacheId = call.getString("cacheId") ?: return call.reject("cacheId required")
        val cache = caches[cacheId] ?: return call.reject("Cache not found")
        val cacheKey = call.getString("cacheKey") ?: return call.reject("cacheKey required")
        val priority = call.getInt("priority") ?: 1
        val prio = DownloadPriority.entries.getOrElse(priority) { DownloadPriority.NORMAL }
        cache.setPriority(cacheKey, prio)
        call.resolve()
    }

    /**
     * Subscription-driven producer cadence (design §10). The JS aggregator
     * (`NativeProgressCadence`) computed the finest `everyMs` across live
     * subscribers of `(kind, key)` and pushes the resolved value here; the
     * Kotlin SDK forwards it via JNI to the C++ coalescer. `kind`: 0 =
     * downloadProgress, 1 = cacheProgress; `cacheKey` = cache key or `"*"`;
     * `intervalMs` / `minBytes` = resolved values (`-1` inherits the default).
     */
    @PluginMethod
    fun setProgressCadence(call: PluginCall) {
        val cacheId = call.getString("cacheId") ?: return call.reject("cacheId required")
        val cache = caches[cacheId] ?: return call.reject("Cache not found")
        val cacheKey = call.getString("cacheKey") ?: return call.reject("cacheKey required")
        val kind = call.getInt("kind") ?: 0
        val intervalMs = call.getInt("intervalMs") ?: -1
        val minBytes = (call.getInt("minBytes") ?: -1).toLong()
        cache.setProgressCadence(kind, cacheKey, intervalMs, minBytes)
        call.resolve()
    }

    /** Relax a cadence override set via [setProgressCadence] back to the default. */
    @PluginMethod
    fun clearProgressCadence(call: PluginCall) {
        val cacheId = call.getString("cacheId") ?: return call.reject("cacheId required")
        val cache = caches[cacheId] ?: return call.reject("Cache not found")
        val cacheKey = call.getString("cacheKey") ?: return call.reject("cacheKey required")
        val kind = call.getInt("kind") ?: 0
        cache.clearProgressCadence(kind, cacheKey)
        call.resolve()
    }

    /**
     * Resolve the cache key for `(url, options)` *without* dispatching
     * a fetch. Lets the JS `Handle` install per-key listeners *before*
     * `get()` so a fast cache-hit can't fire events between the two
     * calls. Honours the explicit-cacheKey precedence and the
     * `includeQueryString` cache-default fallback exactly as
     * `cache.get(...)` does.
     */
    @PluginMethod
    fun resolveCacheKey(call: PluginCall) {
        val cacheId = call.getString("cacheId") ?: return call.reject("cacheId required")
        val cache = caches[cacheId] ?: return call.reject("Cache not found")
        val url = call.getString("url") ?: return call.reject("url required")
        val opts = GetOptions(
            cacheKey = call.getString("cacheKey"),
            includeQueryString = if (call.hasOption("includeQueryString")) call.getBoolean("includeQueryString") else null,
        )
        val resolved = cache.cacheKey(url, opts)
        val ret = JSObject()
        ret.put("cacheKey", resolved)
        call.resolve(ret)
    }

    // ── Sweep / Activity ──────────────────────────────────────────────

    @PluginMethod
    fun markActive(call: PluginCall) {
        val cacheId = call.getString("cacheId") ?: return call.reject("cacheId required")
        val cache = caches[cacheId] ?: return call.reject("Cache not found")
        cache.markActive()
        call.resolve()
    }

    @PluginMethod
    fun flushIndex(call: PluginCall) {
        val cacheId = call.getString("cacheId") ?: return call.reject("cacheId required")
        val cache = caches[cacheId] ?: return call.reject("Cache not found")
        cache.flushIndex()
        call.resolve()
    }

    @PluginMethod
    fun checkStoragePressure(call: PluginCall) {
        val cacheId = call.getString("cacheId") ?: return call.reject("cacheId required")
        val cache = caches[cacheId] ?: return call.reject("Cache not found")
        val deviceFreeBytes = call.getLong("deviceFreeBytes") ?: -1L
        val signalled = call.getBoolean("signalled") ?: false
        val evicted = cache.checkStoragePressure(deviceFreeBytes, signalled)
        call.resolve(JSObject().put("evictedBytes", evicted))
    }

    @PluginMethod
    fun runProactiveSweep(call: PluginCall) {
        val cacheId = call.getString("cacheId") ?: return call.reject("cacheId required")
        val cache = caches[cacheId] ?: return call.reject("Cache not found")
        val evicted = cache.runProactiveSweep()
        call.resolve(JSObject().put("evicted", evicted))
    }

    @PluginMethod
    fun runIdleSweep(call: PluginCall) {
        val cacheId = call.getString("cacheId") ?: return call.reject("cacheId required")
        val cache = caches[cacheId] ?: return call.reject("Cache not found")
        val evicted = cache.runIdleSweep()
        call.resolve(JSObject().put("evicted", evicted))
    }

    @PluginMethod
    fun runBackgroundSweep(call: PluginCall) {
        val cacheId = call.getString("cacheId") ?: return call.reject("cacheId required")
        val cache = caches[cacheId] ?: return call.reject("Cache not found")
        val evicted = cache.runBackgroundSweep()
        call.resolve(JSObject().put("evicted", evicted))
    }

    // ── Events ────────────────────────────────────────────────────────

    @PluginMethod
    fun on(call: PluginCall) {
        val cacheId = call.getString("cacheId") ?: return call.reject("cacheId required")
        val cache = caches[cacheId] ?: return call.reject("Cache not found")
        val eventTypeStr = call.getString("eventType") ?: return call.reject("eventType required")
        val eventTypeInt = mapEventType(eventTypeStr)
        val ptr = cache.getNativePtr()

        // Decide under the lock whether we're the first subscriber for this
        // (cacheId, eventType) pair. First wins: registers the native sub.
        // Subsequent subscribers share it by bumping refcount.
        var needsNativeRegistration = false
        val listenerId = genId("listener")
        synchronized(eventLock) {
            val typeMap = sharedSubs.getOrPut(cacheId) { mutableMapOf() }
            val existing = typeMap[eventTypeInt]
            if (existing != null) {
                existing.refCount++
            } else {
                needsNativeRegistration = true
            }
            listenerTypeMap.getOrPut(cacheId) { mutableMapOf() }[listenerId] = eventTypeInt
            listenerCaches[listenerId] = cacheId
        }

        if (needsNativeRegistration) {
            // Use the keyed callback variant even for cache-level
            // subscriptions so the wire-format carries `bytesReceived` /
            // `totalBytes`. Mirrors the React Native bridge's choice and
            // lets the JS `Handle` byte-delta gate its throttler without
            // a second round-trip.
            val nativeId = NativeBridge.onEventKeyed(ptr, eventTypeInt, object : KeyedEventCallback {
                override fun onEvent(
                    type: Int,
                    cacheKey: String,
                    sizeBytes: Long,
                    percent: Double,
                    bytesReceived: Long,
                    totalBytes: Long,
                ) = onEvent(
                    type, cacheKey, sizeBytes, percent, bytesReceived, totalBytes,
                    null, 0, 0, 0L,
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
                    val data = JSObject()
                    data.put("cacheId", cacheId)
                    data.put("type", reverseEventType(type))
                    data.put("cacheKey", cacheKey)
                    data.put("sizeBytes", sizeBytes)
                    data.put("percent", percent)
                    data.put("bytesReceived", bytesReceived)
                    data.put("totalBytes", totalBytes)
                    // Only on the event types that carry them, so the common
                    // progress payload keeps its old wire shape - the JS side
                    // zero-defaults whatever is absent.
                    if (reason != null) data.put("reason", reason)
                    if (httpStatus != 0) data.put("httpStatus", httpStatus)
                    if (consecutiveFailures != 0)
                        data.put("consecutiveFailures", consecutiveFailures)
                    if (suppressUntil != 0L) data.put("suppressUntil", suppressUntil)
                    notifyListeners("MediaCacheEvent", data)
                }
            })
            synchronized(eventLock) {
                // Another thread may have raced us; adopt the winner and
                // drop our newly created native sub if so.
                val typeMap = sharedSubs.getOrPut(cacheId) { mutableMapOf() }
                val winner = typeMap[eventTypeInt]
                if (winner == null) {
                    typeMap[eventTypeInt] = SharedEventSub(nativeId, 1)
                } else {
                    winner.refCount++
                    NativeBridge.removeEvent(ptr, nativeId)
                }
            }
        }

        call.resolve(JSObject().put("listenerId", listenerId))
    }

    @PluginMethod
    fun removeCacheListener(call: PluginCall) {
        val cacheId = call.getString("cacheId") ?: return call.reject("cacheId required")
        val cache = caches[cacheId] ?: return call.reject("Cache not found")
        val listenerId = call.getString("listenerId") ?: return call.reject("listenerId required")
        val ptr = cache.getNativePtr()

        var nativeIdToRemove: Int? = null
        synchronized(eventLock) {
            val typeInt = listenerTypeMap[cacheId]?.remove(listenerId)
            listenerCaches.remove(listenerId)
            if (typeInt != null) {
                val typeMap = sharedSubs[cacheId]
                val sub = typeMap?.get(typeInt)
                if (sub != null) {
                    sub.refCount--
                    if (sub.refCount <= 0) {
                        nativeIdToRemove = sub.nativeId
                        typeMap.remove(typeInt)
                    }
                }
            }
        }
        nativeIdToRemove?.let { NativeBridge.removeEvent(ptr, it) }
        call.resolve()
    }

    // ── Streaming ─────────────────────────────────────────────────────

    @PluginMethod
    fun createStreamingSession(call: PluginCall) {
        val cacheId = call.getString("cacheId") ?: return call.reject("cacheId required")
        val cache = caches[cacheId] ?: return call.reject("Cache not found")
        val cacheKey = call.getString("cacheKey") ?: return call.reject("cacheKey required")
        val url = call.getString("url") ?: return call.reject("url required")

        // Single streaming option bundle (StreamingSessionOptions): the `get()`
        // request shape plus the streaming-only fields (downloadMode,
        // prefetchBytes/prefetchSeconds, fetchAheadSeconds, videoStorageMode,
        // videoEvictionMode, chunkSizeBytes).
        val opts = call.getObject("options")
        val downloadMode = mapDownloadMode(
            opts?.optString("downloadMode", "progressive")?.ifEmpty { "progressive" } ?: "progressive"
        )
        val downloadModeInt = if (downloadMode == VideoDownloadMode.FULL) 1 else 0

        val ptr = if (opts == null) {
            NativeBridge.createSession(
                cache.getNativePtr(), cacheKey, url, downloadModeInt, cache.strategy.type
            )
        } else {
            // Full streaming option bundle → first-class cache entry. Signed-URL
            // resolvers can't cross the Capacitor bridge, so streaming threads the
            // serializable subset (mirrors `get()`); callers needing signed
            // streaming resolve the URL in JS and pass the resolved `url`.
            val tags = mutableListOf<String>()
            opts.optJSONArray("tags")?.let { arr ->
                for (i in 0 until arr.length()) tags.add(arr.getString(i))
            }
            val headerKeys = mutableListOf<String>()
            val headerValues = mutableListOf<String>()
            opts.optJSONObject("headers")?.let { obj ->
                obj.keys().forEach { k -> headerKeys.add(k); headerValues.add(obj.getString(k)) }
            }
            val includeQs = if (opts.has("includeQueryString"))
                (if (opts.optBoolean("includeQueryString", true)) 1 else 0) else -1
            val strategy = mapRequestStrategy(opts) ?: cache.strategy
            val timeouts = TransportTimeouts.fromJson(opts.optJSONObject("timeouts"))
            NativeBridge.createSessionOpts(
                cache.getNativePtr(), cacheKey, url, downloadModeInt,
                strategy.type, strategyConfigJson(strategy),
                opts.optLong("ttl", -1),
                if (opts.has("cacheKey")) opts.getString("cacheKey") else null,
                if (opts.optBoolean("ignoreServerHeaders", false)) 1 else 0,
                tags.toTypedArray(),
                headerKeys.toTypedArray(),
                headerValues.toTypedArray(),
                /* resolver */ null,
                if (opts.optBoolean("pinned", false)) 1 else 0,
                includeQs,
                opts.optJSONObject("retry")?.toString(),
                mapPriority(opts.optString("priority", "normal")).value,
                /* credentials */ null,
                /* version */ null,
                VideoShape.fromWire(opts.optString("videoEvictionMode", ""))?.wireValue,
                opts.optLong("prefetchBytes", 0L),
                opts.optLong("prefetchSeconds", 0L),
                VideoShape.fromWire(opts.optString("videoStorageMode", ""))?.wireValue,
                opts.optLong("chunkSizeBytes", 0L),
                opts.optLong("fetchAheadSeconds", 0L),
                timeouts?.connectMs ?: 0L,
                timeouts?.stallMs ?: 0L,
                opts.optLong("maxInMemoryBodyBytes", 0L),
            )
        }
        val sessionId = genId("session")
        sessions[sessionId] = ptr
        sessionCaches[sessionId] = cacheId
        call.resolve(JSObject().put("sessionId", sessionId))
    }

    @PluginMethod
    fun prefetchStream(call: PluginCall) {
        val cacheId = call.getString("cacheId") ?: return call.reject("cacheId required")
        val cache = caches[cacheId] ?: return call.reject("Cache not found")
        val url = call.getString("url") ?: return call.reject("url required")
        // Url-first: the key comes from options.cacheKey, falling back to the
        // URL (as the core get() does).
        val optsForCacheKey = call.getObject("options") ?: JSObject()
        val cacheKey = optsForCacheKey.optString("cacheKey", "").ifEmpty { null }
            ?: url

        // Single streaming option bundle (StreamingSessionOptions). Head warm is
        // driven by `prefetchBytes` (preferred) / `prefetchSeconds`.
        val opts = call.getObject("options") ?: JSObject()
        val tags = mutableListOf<String>()
        opts.optJSONArray("tags")?.let { arr ->
            for (i in 0 until arr.length()) tags.add(arr.getString(i))
        }
        val headerKeys = mutableListOf<String>()
        val headerValues = mutableListOf<String>()
        opts.optJSONObject("headers")?.let { obj ->
            obj.keys().forEach { k -> headerKeys.add(k); headerValues.add(obj.getString(k)) }
        }
        val includeQs = if (opts.has("includeQueryString"))
            (if (opts.optBoolean("includeQueryString", true)) 1 else 0) else -1
        val strategy = mapRequestStrategy(opts) ?: cache.strategy
        // Adaptive (HLS/DASH) URLs warm the rendition the player's ABR cap
        // selects - parse `bitrate` to the native wire pair. No-op for
        // progressive URLs (the core ignores it).
        val prefetchBitrate = dev.mediacache.BitrateOption.parse(
            if (opts.has("bitrate")) opts.optString("bitrate", "").ifEmpty { null } else null)
        val timeouts = TransportTimeouts.fromJson(opts.optJSONObject("timeouts"))

        NativeBridge.prefetchStream(
            cache.getNativePtr(), cacheKey, url,
            strategy.type, strategyConfigJson(strategy),
            opts.optLong("ttl", -1),
            if (opts.has("cacheKey")) opts.getString("cacheKey") else null,
            if (opts.optBoolean("ignoreServerHeaders", false)) 1 else 0,
            tags.toTypedArray(),
            headerKeys.toTypedArray(),
            headerValues.toTypedArray(),
            /* resolver */ null,
            if (opts.optBoolean("pinned", false)) 1 else 0,
            includeQs,
            opts.optJSONObject("retry")?.toString(),
            mapPriority(opts.optString("priority", "normal")).value,
            /* credentials */ null,
            /* version */ null,
            VideoShape.fromWire(opts.optString("videoEvictionMode", ""))?.wireValue,
            opts.optLong("prefetchBytes", 0L),
            opts.optLong("prefetchSeconds", 0L),
            VideoShape.fromWire(opts.optString("videoStorageMode", ""))?.wireValue,
            opts.optLong("chunkSizeBytes", 0L),
            opts.optLong("fetchAheadSeconds", 0L),
            prefetchBitrate.preference,
            prefetchBitrate.maxBitrate,
            timeouts?.connectMs ?: 0L,
            timeouts?.stallMs ?: 0L,
            opts.optLong("maxInMemoryBodyBytes", 0L),
        )
        call.resolve()
    }

    @PluginMethod
    fun destroyStreamingSession(call: PluginCall) {
        val sessionId = call.getString("sessionId") ?: return call.reject("sessionId required")
        sessions.remove(sessionId)?.let { NativeBridge.destroySession(it) }
        sessionCaches.remove(sessionId)
        call.resolve()
    }

    @PluginMethod
    fun requestRange(call: PluginCall) {
        val sessionId = call.getString("sessionId") ?: return call.reject("sessionId required")
        val ptr = sessions[sessionId] ?: return call.reject("Session not found")
        val fromBytes = call.getLong("fromBytes")?.toLong() ?: 0
        val toBytes = call.getLong("toBytes")?.toLong() ?: -1
        NativeBridge.sessionRequestRange(ptr, fromBytes, toBytes)
        call.resolve()
    }

    @PluginMethod
    fun sessionPlayerIdle(call: PluginCall) {
        val sessionId = call.getString("sessionId") ?: return call.reject("sessionId required")
        val ptr = sessions[sessionId] ?: return call.reject("Session not found")
        NativeBridge.sessionPlayerIdle(ptr)
        call.resolve()
    }

    @PluginMethod
    fun getBufferedRanges(call: PluginCall) {
        val cacheId = call.getString("cacheId") ?: return call.reject("cacheId required")
        val cache = caches[cacheId] ?: return call.reject("Cache not found")
        val cacheKey = call.getString("cacheKey") ?: return call.reject("cacheKey required")
        val ranges = cache.bufferedRanges(cacheKey)
        val arr = JSArray()
        for (r in ranges) {
            val obj = JSObject()
            obj.put("fromBytes", r.fromBytes)
            obj.put("toBytes", r.toBytes)
            arr.put(obj)
        }
        call.resolve(JSObject().put("ranges", arr))
    }

    // ── Inline video player ─────────────────────────────────────────────
    //
    // ExoPlayer view is placed BEHIND the transparent WebView as a sibling.
    // JS sends updatePlayerBounds on scroll/resize to keep them aligned.

    /**
     * Undo the JS half's `toWebViewSrc`, which routes the core's bare path
     * through `Capacitor.convertFileSrc` so an `<img>`/`fetch()` can load it.
     * That shape is wrong for a media player: the bridge route is served by a
     * WebView request interceptor, not a socket, so ExoPlayer opening
     * `https://localhost/_capacitor_file_/…` for real reaches nothing. The
     * outbound counterpart of `stripFileUriScheme` on the `put()` side.
     *
     * Only a bridge URL is rewritten. A `content://` URI, a streaming proxy
     * URL, or a path a `cacheWillRead` plugin chose is handed back untouched.
     */
    private fun localPathFromWebViewSrc(src: String): String {
        if (src.startsWith("file://")) return Uri.decode(src.removePrefix("file://"))
        val bridgePrefix = "/_capacitor_file_"
        val schemeEnd = src.indexOf("://")
        if (schemeEnd < 0) return src
        val pathStart = src.indexOf('/', schemeEnd + 3)
        if (pathStart < 0) return src
        val path = src.substring(pathStart)
        // Matched as a path prefix, so a real URL that merely contains the
        // literal somewhere else is not mistaken for a bridge URL.
        if (!path.startsWith(bridgePrefix)) return src
        val filePath = path.substring(bridgePrefix.length)
            .substringBefore('#')
            .substringBefore('?')
        // `toWebViewSrc` percent-encodes each segment; the bridge server reads
        // it back decoded, and so must `File`.
        return Uri.decode(filePath)
    }

    @PluginMethod
    fun createPlayer(call: PluginCall) {
        val cacheId = call.getString("cacheId") ?: return call.reject("cacheId required")
        val cache = caches[cacheId] ?: return call.reject("Cache not found")
        val url = call.getString("url") ?: return call.reject("url required")
        val isBehind = call.getString("playerPosition") == "behind"
        // Download-then-play (simple tier): caller already ran get(); `localSrc`
        // is the finished local file. Play it with a plain ExoPlayer (default
        // data source) - no MediaCacheDataSourceFactory - while reusing the same
        // overlay (hole-punch) stacking as streaming.
        val isDownload = call.getString("playbackMode") == "download"
        val localSrc = call.getString("localSrc")
        // Streaming tier only: the single StreamingSessionOptions bundle carries
        // the `get()` request shape plus the streaming-only fields (downloadMode,
        // prefetch*, fetchAheadSeconds, videoStorageMode, videoEvictionMode,
        // chunkSizeBytes) and makes the streamed video a first-class cache entry.
        // Signed-URL resolvers can't cross the bridge - resolve in JS and pass
        // the resolved `url`.
        val opts = if (isDownload) null else call.getObject("options")
        val strategy = mapDownloadMode(
            opts?.optString("downloadMode", "progressive")?.ifEmpty { "progressive" } ?: "progressive"
        )
        val streamOptions = opts?.let {
            dev.mediacache.StreamingSessionOptions(
                request = buildGetOptions(it),
                prefetchBytes = it.optLong("prefetchBytes", 0L),
                prefetchSeconds = it.optLong("prefetchSeconds", 0L),
                fetchAheadSeconds = it.optLong("fetchAheadSeconds", 0L),
                videoStorageMode = VideoShape.fromWire(it.optString("videoStorageMode", "")),
                videoEvictionMode = VideoShape.fromWire(it.optString("videoEvictionMode", "")),
                chunkSizeBytes = it.optLong("chunkSizeBytes", 0L),
                bitrate = if (it.has("bitrate")) it.optString("bitrate", "").ifEmpty { null } else null
            )
        }
        val cacheStrategy = mapRequestStrategy(opts) ?: cache.strategy
        // Resolve the cache key exactly as get()/put() do: an explicit
        // `options.cacheKey` wins, otherwise the URL is the key (with the
        // `includeQueryString` cache-default applied). This keys the streaming
        // write/read path and the CACHE_PROGRESS subscription identically to the
        // rest of the API, so a user-supplied cacheKey is honored for video too.
        val cacheKey = if (isDownload) url else cache.cacheKey(
            url,
            dev.mediacache.GetOptions(
                cacheKey = opts?.optString("cacheKey", "")?.ifEmpty { null },
                includeQueryString = if (opts?.has("includeQueryString") == true)
                    opts.optBoolean("includeQueryString") else null,
            )
        )
        // Adaptive-streaming format: explicit `options.format` ("hls" | "dash")
        // wins over URL-extension sniffing (signed manifest URLs often have no
        // .m3u8/.mpd extension). null → progressive (MediaCacheDataSource).
        val adaptiveFormat = if (isDownload) null else
            (opts?.optString("format", "")?.ifEmpty { null } ?: detectAdaptiveFormat(url))

        val muted = call.getBoolean("muted") ?: false
        val loop = call.getBoolean("loop") ?: false
        val volume = call.getFloat("volume") ?: 1f
        val rate = call.getFloat("rate") ?: 1f

        activity.runOnUiThread {
            // Captured for the holder so HLS/DASH streams close their store on teardown.
            var videoMemberDsFactory: VideoMemberDataSourceFactory? = null
            var streamDsFactory: MediaCacheDataSourceFactory? = null
            val exoPlayer = if (isDownload) {
                val fileSrc = localPathFromWebViewSrc(localSrc ?: url)
                val mediaUri =
                    if (fileSrc.contains("://")) Uri.parse(fileSrc)
                    else Uri.fromFile(File(fileSrc))
                ExoPlayer.Builder(context)
                    .build()
                    .apply {
                        setMediaItem(MediaItem.fromUri(mediaUri))
                        prepare()
                    }
            } else if (adaptiveFormat != null) {
                // HLS/DASH: route every manifest/segment/key fetch through a
                // per-video VideoMemberStore (one cache entry per video).
                // DefaultMediaSourceFactory auto-detects HLS vs DASH from the URI.
                // Signed-URL resolution runs in JS (resolved url passed as `url`).
                val vmFactory = cache.videoMemberDataSourceFactory(
                    VideoMemberStoreConfig.forPlayer(
                        request = streamOptions?.request,
                        strategy = cacheStrategy,
                        format = adaptiveFormat,
                        // The resolved cacheKey (explicit options.cacheKey, else
                        // normalizeUrl(url)) becomes the composite parent identity
                        // so a custom key groups distinct manifest URLs under one
                        // video entry; for the default it equals the value the
                        // store would derive from the URL itself (legacy parity).
                        cacheKey = cacheKey,
                        videoEvictionMode = streamOptions?.videoEvictionMode,
                        chunkSizeBytes = streamOptions?.chunkSizeBytes ?: 0L,
                    )
                )
                videoMemberDsFactory = vmFactory
                ExoPlayer.Builder(context)
                    .setMediaSourceFactory(DefaultMediaSourceFactory(vmFactory))
                    .applyBitrate(context, streamOptions?.bitrate)
                    .build()
                    .apply {
                        setMediaItem(MediaItem.fromUri(url))
                        prepare()
                    }
            } else {
                val factory = MediaCacheDataSourceFactory(
                    cache.getNativePtr(), strategy, cacheStrategy, streamOptions, cacheKey)
                streamDsFactory = factory
                ExoPlayer.Builder(context)
                    .setMediaSourceFactory(DefaultMediaSourceFactory(factory))
                    .applyBitrate(context, streamOptions?.bitrate)
                    .build()
                    .apply {
                        setMediaItem(MediaItem.fromUri(url))
                        prepare()
                    }
            }

            exoPlayer.volume = if (muted) 0f else volume
            exoPlayer.repeatMode =
                if (loop) androidx.media3.common.Player.REPEAT_MODE_ONE
                else androidx.media3.common.Player.REPEAT_MODE_OFF
            exoPlayer.setPlaybackSpeed(if (rate > 0f) rate else 1f)

            // Playback failures happen after createPlayer() has resolved, so
            // there is no call left to reject: without this the video simply
            // stops and the WebView is told nothing.
            exoPlayer.addListener(object : Player.Listener {
                override fun onPlayerError(error: androidx.media3.common.PlaybackException) {
                    logFor(cacheId).error(LogEvents.VIDEO_SESSION_FAILED) {
                        mapOf(
                            LogFields.CACHE_KEY to cacheKey,
                            LogFields.REASON to error.errorCodeName,
                            LogFields.ERROR to (error.message ?: error.errorCodeName),
                            LogFields.ERROR_CODE to error.errorCode,
                        )
                    }
                }
            })

            val playerView = PlayerView(context).apply {
                player = exoPlayer
                useController = true
            }

            val container = FrameLayout(context).apply {
                addView(playerView, FrameLayout.LayoutParams(
                    FrameLayout.LayoutParams.MATCH_PARENT,
                    FrameLayout.LayoutParams.MATCH_PARENT,
                ))
                setBackgroundColor(Color.BLACK)
            }

            val webView = bridge?.webView ?: return@runOnUiThread
            val parentGroup = webView.parent as? ViewGroup ?: return@runOnUiThread

            if (isBehind) {
                webView.setBackgroundColor(Color.TRANSPARENT)
                val webViewIndex = parentGroup.indexOfChild(webView)
                parentGroup.addView(container, webViewIndex,
                    ViewGroup.LayoutParams(0, 0))
                webView.bringToFront()
            } else {
                parentGroup.addView(container, ViewGroup.LayoutParams(0, 0))
                container.bringToFront()
            }

            val playerId = genId("player")
            playerTouchEnabled[playerId] = true

            // Playhead loop: ExoPlayer position isn't event-driven, so the
            // playback tick (currentTime/duration/isPlaying) stays a light poll.
            // Cache progress is NOT polled here - it rides the push subscription
            // below.
            val pollRunnable = object : Runnable {
                override fun run() {
                    if (!players.containsKey(playerId)) return
                    val dur = exoPlayer.duration.let { if (it >= 0) it / 1000.0 else 0.0 }
                    val ct = exoPlayer.currentPosition / 1000.0
                    val data = JSObject()
                    data.put("playerId", playerId)
                    data.put("currentTime", ct)
                    data.put("duration", dur)
                    data.put("isPlaying", exoPlayer.isPlaying)
                    data.put("cacheKey", cacheKey)
                    notifyListeners("videoPlaybackEvent", data)
                    mainHandler.postDelayed(this, 250)
                }
            }
            mainHandler.postDelayed(pollRunnable, 250)

            // Cache progress (byte ranges) - streaming tier only; the download
            // tier plays a finished local file with no live cache. Push-based:
            // the core emits coalesced CACHE_PROGRESS as bytes land, keyed by the
            // resolved cacheKey (no polling).
            val cacheProgressUnsub: (() -> Unit)? = if (isDownload) null else
                cache.onCacheProgress(cacheKey) { p ->
                    val rangesArr = com.getcapacitor.JSArray()
                    for (r in p.ranges) {
                        rangesArr.put(JSObject().apply {
                            put("fromBytes", r.fromBytes)
                            put("toBytes", r.toBytes)
                        })
                    }
                    val cp = JSObject()
                    cp.put("playerId", playerId)
                    cp.put("cachedBytes", p.cachedBytes)
                    cp.put("totalSize", p.totalSize)
                    cp.put("percent", p.percent)
                    cp.put("ranges", rangesArr)
                    cp.put("cacheKey", cacheKey)
                    notifyListeners("videoCacheProgress", cp)
                }

            players[playerId] = PlayerHolder(
                exoPlayer, playerView, container, cacheKey, isBehind, pollRunnable,
                volume = volume, muted = muted, videoMemberDsFactory = videoMemberDsFactory,
                streamDsFactory = streamDsFactory, cacheProgressUnsub = cacheProgressUnsub)
            val ret = JSObject()
            ret.put("playerId", playerId)
            ret.put("cacheKey", cacheKey)
            call.resolve(ret)
        }
    }

    @PluginMethod
    fun updatePlayerBounds(call: PluginCall) {
        val playerId = call.getString("playerId") ?: return call.reject("playerId required")
        val holder = players[playerId] ?: return call.reject("Player not found")

        if (holder.isFullscreen) {
            call.resolve()
            return
        }

        // Values arrive as physical pixels (CSS px * devicePixelRatio).
        // Android View.x/y and LayoutParams use physical pixels, so use directly.
        val pxX = call.getFloat("x") ?: 0f
        val pxY = call.getFloat("y") ?: 0f
        val pxW = call.getInt("width") ?: 320
        val pxH = call.getInt("height") ?: 180

        val clipTop   = call.getFloat("clipTop")
        val clipBottom = call.getFloat("clipBottom")
        val clipLeft  = call.getFloat("clipLeft")
        val clipRight = call.getFloat("clipRight")

        activity.runOnUiThread {
            holder.container.x = pxX
            holder.container.y = pxY
            val lp = holder.container.layoutParams
            lp.width = pxW
            lp.height = pxH
            holder.container.layoutParams = lp

            if (holder.isBehind) {
                var maskLeft = 0
                var maskTop = 0
                var maskRight = pxW
                var maskBottom = pxH

                clipTop?.let { ct ->
                    if (pxY < ct) maskTop = (ct - pxY).toInt()
                }
                clipBottom?.let { cb ->
                    if (pxY + pxH > cb) maskBottom = pxH - (pxY + pxH - cb).toInt()
                }
                clipLeft?.let { cl ->
                    if (pxX < cl) maskLeft = (cl - pxX).toInt()
                }
                clipRight?.let { cr ->
                    if (pxX + pxW > cr) maskRight = pxW - (pxX + pxW - cr).toInt()
                }

                if (maskRight <= maskLeft || maskBottom <= maskTop) {
                    holder.container.visibility = android.view.View.INVISIBLE
                } else {
                    holder.container.visibility = android.view.View.VISIBLE
                    holder.container.clipBounds = android.graphics.Rect(
                        maskLeft, maskTop, maskRight, maskBottom
                    )
                }
            }
        }
        call.resolve()
    }

    @PluginMethod
    fun playerPlay(call: PluginCall) {
        val playerId = call.getString("playerId") ?: return call.reject("playerId required")
        val holder = players[playerId] ?: return call.reject("Player not found")
        activity.runOnUiThread { holder.exoPlayer.play() }
        call.resolve()
    }

    @PluginMethod
    fun playerPause(call: PluginCall) {
        val playerId = call.getString("playerId") ?: return call.reject("playerId required")
        val holder = players[playerId] ?: return call.reject("Player not found")
        activity.runOnUiThread { holder.exoPlayer.pause() }
        call.resolve()
    }

    @PluginMethod
    fun playerSeek(call: PluginCall) {
        val playerId = call.getString("playerId") ?: return call.reject("playerId required")
        val holder = players[playerId] ?: return call.reject("Player not found")
        val positionMs = call.getLong("positionMs")?.toLong() ?: 0
        activity.runOnUiThread { holder.exoPlayer.seekTo(positionMs) }
        call.resolve()
    }

    @PluginMethod
    fun playerSetMuted(call: PluginCall) {
        val playerId = call.getString("playerId") ?: return call.reject("playerId required")
        val holder = players[playerId] ?: return call.reject("Player not found")
        val muted = call.getBoolean("muted") ?: false
        holder.muted = muted
        activity.runOnUiThread { holder.exoPlayer.volume = if (muted) 0f else holder.volume }
        call.resolve()
    }

    @PluginMethod
    fun playerSetVolume(call: PluginCall) {
        val playerId = call.getString("playerId") ?: return call.reject("playerId required")
        val holder = players[playerId] ?: return call.reject("Player not found")
        val volume = call.getFloat("volume") ?: 1f
        holder.volume = volume
        activity.runOnUiThread { if (!holder.muted) holder.exoPlayer.volume = volume }
        call.resolve()
    }

    @PluginMethod
    fun playerSetRate(call: PluginCall) {
        val playerId = call.getString("playerId") ?: return call.reject("playerId required")
        val holder = players[playerId] ?: return call.reject("Player not found")
        val rate = call.getFloat("rate") ?: 1f
        activity.runOnUiThread { holder.exoPlayer.setPlaybackSpeed(if (rate > 0f) rate else 1f) }
        call.resolve()
    }

    @PluginMethod
    fun playerSetLoop(call: PluginCall) {
        val playerId = call.getString("playerId") ?: return call.reject("playerId required")
        val holder = players[playerId] ?: return call.reject("Player not found")
        val loop = call.getBoolean("loop") ?: false
        activity.runOnUiThread {
            holder.exoPlayer.repeatMode =
                if (loop) androidx.media3.common.Player.REPEAT_MODE_ONE
                else androidx.media3.common.Player.REPEAT_MODE_OFF
        }
        call.resolve()
    }

    @PluginMethod
    fun playerSetFullscreen(call: PluginCall) {
        val playerId = call.getString("playerId") ?: return call.reject("playerId required")
        val holder = players[playerId] ?: return call.reject("Player not found")
        val fullscreen = call.getBoolean("fullscreen") ?: false

        activity.runOnUiThread {
            val webView = bridge?.webView ?: return@runOnUiThread
            val parentGroup = webView.parent as? ViewGroup ?: return@runOnUiThread

            if (fullscreen && !holder.isFullscreen) {
                holder.savedX = holder.container.x
                holder.savedY = holder.container.y
                holder.savedWidth = holder.container.layoutParams.width
                holder.savedHeight = holder.container.layoutParams.height
                holder.isFullscreen = true

                holder.container.bringToFront()
                holder.container.x = 0f
                holder.container.y = 0f
                val lp = holder.container.layoutParams
                lp.width = ViewGroup.LayoutParams.MATCH_PARENT
                lp.height = ViewGroup.LayoutParams.MATCH_PARENT
                holder.container.layoutParams = lp
            } else if (!fullscreen && holder.isFullscreen) {
                holder.isFullscreen = false

                if (holder.isBehind) {
                    val idx = parentGroup.indexOfChild(webView)
                    parentGroup.removeView(holder.container)
                    parentGroup.addView(holder.container, idx, ViewGroup.LayoutParams(
                        holder.savedWidth, holder.savedHeight))
                    webView.bringToFront()
                } else {
                    parentGroup.removeView(holder.container)
                    parentGroup.addView(holder.container, ViewGroup.LayoutParams(
                        holder.savedWidth, holder.savedHeight))
                    holder.container.bringToFront()
                }
                holder.container.x = holder.savedX
                holder.container.y = holder.savedY
            }
        }
        call.resolve()
    }

    @PluginMethod
    fun destroyPlayer(call: PluginCall) {
        val playerId = call.getString("playerId") ?: return call.reject("playerId required")
        val holder = players.remove(playerId) ?: return call.reject("Player not found")
        playerTouchEnabled.remove(playerId)
        holder.pollRunnable?.let { mainHandler.removeCallbacks(it) }
        // Drop the push subscription before the cache it targets is torn down.
        holder.cacheProgressUnsub?.invoke()
        activity.runOnUiThread {
            holder.exoPlayer.stop()
            holder.exoPlayer.release()
            // Close the per-video member store (HLS/DASH) and the progressive
            // background download before the cache is destroyed.
            holder.videoMemberDsFactory?.close()
            holder.streamDsFactory?.close()
            (holder.container.parent as? ViewGroup)?.removeView(holder.container)
        }
        call.resolve()
    }

    @PluginMethod
    fun setPlayerTouchEnabled(call: PluginCall) {
        val playerId = call.getString("playerId") ?: return call.reject("playerId required")
        playerTouchEnabled[playerId] = call.getBoolean("enabled") ?: true
        call.resolve()
    }

    // ── Helpers ────────────────────────────────────────────────────────

    override fun handleOnDestroy() {
        scope.cancel()
        for ((playerId, holder) in players) {
            holder.pollRunnable?.let { mainHandler.removeCallbacks(it) }
            holder.cacheProgressUnsub?.invoke()
            holder.exoPlayer.release()
            holder.videoMemberDsFactory?.close()
            holder.streamDsFactory?.close()
            (holder.container.parent as? ViewGroup)?.removeView(holder.container)
            playerTouchEnabled.remove(playerId)
        }
        players.clear()
        for ((_, ptr) in sessions) {
            NativeBridge.destroySession(ptr)
        }
        sessions.clear()
        synchronized(eventLock) {
            for ((cacheId, typeMap) in sharedSubs) {
                val cache = caches[cacheId] ?: continue
                val ptr = cache.getNativePtr()
                for ((_, sub) in typeMap) {
                    NativeBridge.removeEvent(ptr, sub.nativeId)
                }
            }
            sharedSubs.clear()
            listenerTypeMap.clear()
            listenerCaches.clear()
        }
        for ((_, cache) in caches) {
            cache.destroy()
        }
        caches.clear()
        maxInMemoryBodyBytes.clear()
    }

    // Marshals a [dev.mediacache.CacheEntry] (the cache index/listing
    // metadata record - `cacheKey`, `url`, `totalSize`, `cachedBytes`, …)
    // into the JS-side wire format. NOT the resolved [dev.mediacache.CachedMedia]
    // returned by `cache.get()`, which only carries `{ src, fromCache,
    // sizeBytes, key }`.
    private fun serializeCacheEntry(e: dev.mediacache.CacheEntry): JSObject {
        val obj = JSObject()
        obj.put("cacheKey", e.cacheKey)
        obj.put("url", e.url)
        obj.put("totalSize", e.totalSize)
        obj.put("cachedBytes", e.cachedBytes)
        obj.put("complete", e.complete)
        obj.put("createdAt", e.createdAt)
        obj.put("lastAccessedAt", e.lastAccessedAt)
        obj.put("expiresAt", e.expiresAt)
        obj.put("pinned", e.pinned)
        obj.put("chunkIndex", e.chunkIndex)
        obj.put("chunkCount", e.chunkCount)
        obj.put("cachedChunkCount", e.cachedChunkCount)
        e.videoEvictionMode?.let { obj.put("videoEvictionMode", it.wireValue) }
        if (e.filename != null) obj.put("filename", e.filename)
        // Top-level rather than in the envelope below: an item carries tags
        // regardless of what request shape created it, which is how both cores
        // store them and how the Kotlin facade already exposes them.
        obj.put("tags", JSArray().apply { e.tags.forEach { put(it) } })
        // ── requestDefaults envelope ──────────────────────────────────
        // Mirrors the wire shape emitted by the React Native bridge
        // (`MediaCacheModule.kt` → `entryToMap`) and the Flutter plugin.
        // Surfaces persistable [PutOptions] / [GetOptions] so JS-side
        // consumers can replay the same request shape on a refetch.
        val rd = JSObject()
        val rdSrc = e.requestDefaults
        rdSrc.strategy?.let { rd.put("strategy", it.type) }
        rdSrc.priority?.let { rd.put("priority", priorityToWireString(it)) }
        rdSrc.ignoreServerHeaders?.let { rd.put("ignoreServerHeaders", it) }
        rdSrc.includeQueryString?.let { rd.put("includeQueryString", it) }
        rdSrc.credentials?.let { rd.put("credentials", it) }
        rdSrc.naming?.let { rd.put("naming", it) }
        rdSrc.version?.let { rd.put("version", it) }
        rdSrc.headers?.takeIf { it.isNotEmpty() }?.let { headers ->
            val h = JSObject()
            for ((k, v) in headers) h.put(k, v)
            rd.put("headers", h)
        }
        // Re-serialised to the same JSON shape `retry` takes on the way in, so
        // a consumer can hand it straight back to `get()` / `put()`.
        rdSrc.retry?.toJsonString()?.let { rd.put("retry", JSObject(it)) }
        rd.put("refetchable", rdSrc.refetchable)
        obj.put("requestDefaults", rd)
        return obj
    }

    private fun priorityToWireString(p: DownloadPriority): String = when (p) {
        DownloadPriority.HIGH -> "high"
        DownloadPriority.NORMAL -> "normal"
        DownloadPriority.LOW -> "low"
        DownloadPriority.BACKGROUND -> "background"
    }

    private fun cleanupListenersForCache(cacheId: String) {
        val cache = caches[cacheId] ?: return
        val ptr = cache.getNativePtr()
        val toRemove = mutableListOf<Int>()
        synchronized(eventLock) {
            sharedSubs.remove(cacheId)?.values?.forEach { sub ->
                toRemove.add(sub.nativeId)
            }
            listenerTypeMap.remove(cacheId)
            val lids = listenerCaches.filter { it.value == cacheId }.keys.toList()
            for (lid in lids) listenerCaches.remove(lid)
        }
        for (nid in toRemove) NativeBridge.removeEvent(ptr, nid)
    }

    private fun mapStrategy(value: Any?): CacheStrategy = strategyFromWire(value) ?: CacheStrategy.CacheFirst

    /** `null` when the request omits `strategy`, so the core resolves it from the entry or cache default. */
    private fun mapRequestStrategy(opts: org.json.JSONObject?): CacheStrategy? = strategyFromWire(opts?.opt("strategy"))

    /** A type string or a `{ type, …options }` object; `null` when absent or unreadable. */
    private fun strategyFromWire(value: Any?): CacheStrategy? = when (value) {
        is String -> value.ifEmpty { null }?.let { CacheStrategy.fromType(it) }
        is org.json.JSONObject -> value.optString("type").ifEmpty { null }?.let { type ->
            val config = mutableMapOf<String, Any>()
            for (key in value.keys()) {
                if (key == "type") continue
                when (val option = value.get(key)) {
                    is Number, is String, is Boolean -> config[key] = option
                }
            }
            CacheStrategy.fromType(type, config)
        }
        else -> null
    }

    /** [CacheStrategy.config] as JSON for the bridge; `null` when there are no options. */
    private fun strategyConfigJson(strategy: CacheStrategy): String? =
        if (strategy.config.isEmpty()) null else org.json.JSONObject(strategy.config).toString()

    /**
     * Parse a Capacitor-serialised retry object (`JSONObject`, mirrors the
     * two-lane `RetryConfig` TS interface) into a [RetryConfig]. Returns
     * `null` when the object is empty or null - letting the native layer
     * inherit cache defaults via per-lane sparse merge.
     */
    private fun parseRetryConfig(obj: org.json.JSONObject?): RetryConfig? {
        if (obj == null || obj.length() == 0) return null
        return RetryConfig.fromJsonString(obj.toString())
    }

    private fun parseNegativeCacheConfig(obj: org.json.JSONObject?): NegativeCacheConfig? {
        if (obj == null || obj.length() == 0) return null
        return NegativeCacheConfig.fromJsonString(obj.toString())
    }

    private fun mapPriority(s: String): DownloadPriority = when (s) {
        "high" -> DownloadPriority.HIGH
        "low" -> DownloadPriority.LOW
        "background" -> DownloadPriority.BACKGROUND
        else -> DownloadPriority.NORMAL
    }

    /**
     * Build a cache `GetOptions` from a JS-facing `requestOptions` JSObject
     * (strategy/priority as strings, headers as an object, retry as an object -
     * the same shape `get()` accepts). Mirrors the inline parsing in `get()`;
     * reused by the `<media-cache-player>` streaming tier.
     */
    private fun buildGetOptions(opts: JSObject): GetOptions {
        val tags = mutableListOf<String>()
        opts.optJSONArray("tags")?.let { arr ->
            for (i in 0 until arr.length()) tags.add(arr.getString(i))
        }
        val headers = mutableMapOf<String, String>()
        opts.optJSONObject("headers")?.let { obj ->
            obj.keys().forEach { k -> headers[k] = obj.getString(k) }
        }
        val includeQs: Boolean? =
            if (opts.has("includeQueryString")) opts.optBoolean("includeQueryString", true) else null
        return GetOptions(
            strategy = mapRequestStrategy(opts),
            ttl = opts.optLong("ttl", -1),
            cacheKey = if (opts.has("cacheKey")) opts.getString("cacheKey") else null,
            ignoreServerHeaders = opts.optBoolean("ignoreServerHeaders", false),
            tags = tags,
            headers = headers,
            pinned = opts.optBoolean("pinned", false),
            includeQueryString = includeQs,
            retry = parseRetryConfig(opts.optJSONObject("retry")),
            timeouts = TransportTimeouts.fromJson(opts.optJSONObject("timeouts")),
            negativeCache = parseNegativeCacheConfig(opts.optJSONObject("negativeCache")),
            priority = mapPriority(opts.optString("priority", "normal")),
        )
    }

    private fun mapDownloadMode(s: String): VideoDownloadMode = when (s) {
        "full" -> VideoDownloadMode.FULL
        else -> VideoDownloadMode.PROGRESSIVE
    }

    /**
     * Detect an adaptive-streaming format from the URL extension (query/fragment
     * stripped): `.m3u8`/`.m3u` → "hls", `.mpd` → "dash", else `null`
     * (progressive). Used as a fallback when JS doesn't pass an explicit
     * `options.format`.
     */
    private fun detectAdaptiveFormat(url: String): String? {
        val path = url.substringBefore('?').substringBefore('#').lowercase()
        return when {
            path.endsWith(".m3u8") || path.endsWith(".m3u") -> "hls"
            path.endsWith(".mpd") -> "dash"
            else -> null
        }
    }

    private fun mapEventType(s: String): Int = when (s) {
        "mediaRequested" -> 0
        "downloadStarted" -> 1
        "downloadProgress" -> 2
        "downloadCompleted" -> 3
        "downloadFailed" -> 4
        "downloadCancelled" -> 5
        "cacheHit" -> 6
        "cacheMiss" -> 7
        "cacheStored" -> 8
        "cacheEvicted" -> 9
        "cacheExpired" -> 10
        "cacheInvalidated" -> 11
        "cacheCleared" -> 12
        "cacheSyncOrphaned" -> 13
        "cacheSyncCompleted" -> 14
        "error" -> 15
        "entryRevalidated" -> 16
        "fetchSuppressed" -> 18
        "failureRemembered" -> 19
        "failureCleared" -> 20
        else -> 15
    }

    private fun reverseEventType(i: Int): String = when (i) {
        0 -> "mediaRequested"
        1 -> "downloadStarted"
        2 -> "downloadProgress"
        3 -> "downloadCompleted"
        4 -> "downloadFailed"
        5 -> "downloadCancelled"
        6 -> "cacheHit"
        7 -> "cacheMiss"
        8 -> "cacheStored"
        9 -> "cacheEvicted"
        10 -> "cacheExpired"
        11 -> "cacheInvalidated"
        12 -> "cacheCleared"
        13 -> "cacheSyncOrphaned"
        14 -> "cacheSyncCompleted"
        16 -> "entryRevalidated"
        18 -> "fetchSuppressed"
        19 -> "failureRemembered"
        20 -> "failureCleared"
        else -> "error"
    }
}
