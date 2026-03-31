package com.mediacache.capacitor

import android.os.Handler
import android.os.Looper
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
import com.mediacache.CacheConfig
import com.mediacache.CacheDataSourceFactory
import com.mediacache.CacheStrategy
import com.mediacache.DecayEvictionConfig
import com.mediacache.DecayEvictionPolicy
import com.mediacache.DownloadPriority
import com.mediacache.EventCallback
import com.mediacache.GetOptions
import com.mediacache.IdleCacheDecayConfig
import com.mediacache.LFUEvictionPolicy
import com.mediacache.LRUEvictionPolicy
import com.mediacache.MediaCache
import com.mediacache.NativeBridge
import com.mediacache.NativeCustomEvictionPolicy
import com.mediacache.ProactiveSweepConfig
import com.mediacache.VideoChunkingConfig
import com.mediacache.VideoPrefetchStrategy
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch

@UnstableApi
@CapacitorPlugin(name = "MediaCache")
class MediaCachePlugin : Plugin() {
    private val caches = mutableMapOf<String, MediaCache>()
    private val sessions = mutableMapOf<String, Long>()
    private val sessionCaches = mutableMapOf<String, String>()
    private val players = mutableMapOf<String, PlayerHolder>()
    private val eventListeners = mutableMapOf<String, Int>() // listenerId -> native listener id
    private val listenerCaches = mutableMapOf<String, String>() // listenerId -> cacheId
    private var nextId = 1
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main)

    private data class PlayerHolder(
        val exoPlayer: ExoPlayer,
        val playerView: PlayerView,
        val container: FrameLayout,
        val cacheKey: String,
        val pollRunnable: Runnable? = null,
    )

    private val mainHandler = Handler(Looper.getMainLooper())

    private fun genId(prefix: String): String = "$prefix-${nextId++}"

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

        val basePath = config.optString("basePath", "")
            .ifEmpty {
                val name = config.optString("name", "mediacache")
                context.cacheDir.resolve(name).absolutePath
            }

        val decayHalfLifeMs = config.optLong("decayHalfLifeMs", 604_800_000)
        val sizeWeight = config.optDouble("sizeWeight", 0.0)
        val ageWeight = config.optDouble("ageWeight", 0.0)

        val evictionPolicy: com.mediacache.EvictionPolicy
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

        val chunkingObj = config.optJSONObject("videoChunking")
        val videoChunking = VideoChunkingConfig(
            enabled = chunkingObj?.optBoolean("enabled", false) ?: false,
            chunkSizeBytes = chunkingObj?.optLong("chunkSizeBytes", 2L * 1024 * 1024) ?: (2L * 1024 * 1024),
            defaultEvictionGranularity = chunkingObj?.optString("defaultEvictionGranularity", "video") ?: "video",
        )

        val retryBackoffStr = config.optString("retryBackoff", "exponential")
        val retryBackoff = when (retryBackoffStr) {
            "fixed" -> com.mediacache.RetryBackoff.FIXED
            "linear" -> com.mediacache.RetryBackoff.LINEAR
            else -> com.mediacache.RetryBackoff.EXPONENTIAL
        }

        val cacheConfig = CacheConfig(
            basePath = basePath,
            maxSizeBytes = config.optLong("maxSizeBytes", 500L * 1024 * 1024),
            defaultStrategy = mapStrategy(config.optString("defaultStrategy", "cache-first")),
            defaultTTL = config.optLong("defaultTTL", 0),
            maxConcurrentDownloads = config.optInt("maxConcurrentDownloads", 6),
            cleanupIntervalMs = config.optLong("cleanupIntervalMs", 3_600_000),
            debug = config.optBoolean("debug", false),
            retryEnabled = config.optBoolean("retryEnabled", false),
            retryMaxRetries = config.optInt("retryMaxRetries", 3),
            retryBackoff = retryBackoff,
            retryBackoffDelayMs = config.optLong("retryBackoffDelayMs", 1000),
            retryOnReconnect = config.optBoolean("retryOnReconnect", true),
            evictionPolicy = evictionPolicy,
            proactiveSweep = proactiveSweep,
            idleCacheDecay = idleCacheDecay,
            videoChunking = videoChunking,
        )

        val cache = MediaCache(cacheConfig)
        val cacheId = genId("cache")
        caches[cacheId] = cache
        call.resolve(JSObject().put("cacheId", cacheId))
    }

    @PluginMethod
    fun destroy(call: PluginCall) {
        val cacheId = call.getString("cacheId") ?: return call.reject("cacheId required")
        cleanupListenersForCache(cacheId)
        caches.remove(cacheId)?.destroy()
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
                val result = cache.get(
                    url,
                    GetOptions(
                        strategy = mapStrategy(opts.optString("strategy", "cache-first")),
                        ttl = opts.optLong("ttl", 0),
                        pinned = opts.optBoolean("pinned", false),
                    ),
                )
                val ret = JSObject()
                ret.put("uri", result.uri)
                ret.put("fromCache", result.fromCache)
                ret.put("sizeBytes", result.sizeBytes)
                ret.put("key", result.key)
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
        val key = call.getString("key") ?: return call.reject("key required")
        call.resolve(JSObject().put("value", cache.has(key)))
    }

    // ── Invalidation ──────────────────────────────────────────────────

    @PluginMethod
    fun invalidate(call: PluginCall) {
        val cacheId = call.getString("cacheId") ?: return call.reject("cacheId required")
        val cache = caches[cacheId] ?: return call.reject("Cache not found")
        val key = call.getString("key") ?: return call.reject("key required")
        cache.invalidate(key)
        call.resolve()
    }

    @PluginMethod
    fun invalidateByTag(call: PluginCall) {
        val cacheId = call.getString("cacheId") ?: return call.reject("cacheId required")
        val cache = caches[cacheId] ?: return call.reject("Cache not found")
        val tag = call.getString("tag") ?: return call.reject("tag required")
        val count = cache.invalidateByTag(tag)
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
        val key = call.getString("key") ?: return call.reject("key required")
        cache.pin(key)
        call.resolve()
    }

    @PluginMethod
    fun unpin(call: PluginCall) {
        val cacheId = call.getString("cacheId") ?: return call.reject("cacheId required")
        val cache = caches[cacheId] ?: return call.reject("Cache not found")
        val key = call.getString("key") ?: return call.reject("key required")
        cache.unpin(key)
        call.resolve()
    }

    // ── Stats / Metrics ───────────────────────────────────────────────

    @PluginMethod
    fun getStats(call: PluginCall) {
        val cacheId = call.getString("cacheId") ?: return call.reject("cacheId required")
        val cache = caches[cacheId] ?: return call.reject("Cache not found")
        val s = cache.stats()
        val ret = JSObject()
        ret.put("totalSize", s.totalSize)
        ret.put("maxSize", s.maxSize)
        ret.put("entryCount", s.entryCount)
        ret.put("usagePercent", s.usagePercent)
        ret.put("activeDownloads", s.activeDownloads)
        ret.put("queuedDownloads", s.queuedDownloads)
        call.resolve(ret)
    }

    @PluginMethod
    fun getMetrics(call: PluginCall) {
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
        ret.put("failedDownloads", m.failedDownloads)
        ret.put("activeDownloads", m.activeDownloads)
        ret.put("completedDownloads", m.completedDownloads)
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
        val key = call.getString("key") ?: return call.reject("key required")
        val chunks = cache.listChunks(key)
        val arr = JSArray()
        for (e in chunks) {
            arr.put(serializeCacheEntry(e))
        }
        call.resolve(JSObject().put("entries", arr))
    }

    @PluginMethod
    fun setEvictionGranularity(call: PluginCall) {
        val cacheId = call.getString("cacheId") ?: return call.reject("cacheId required")
        val cache = caches[cacheId] ?: return call.reject("Cache not found")
        val key = call.getString("key") ?: return call.reject("key required")
        val granularity = call.getString("granularity") ?: return call.reject("granularity required")
        cache.setEvictionGranularity(key, granularity)
        call.resolve()
    }

    @PluginMethod
    fun getTotalSize(call: PluginCall) {
        val cacheId = call.getString("cacheId") ?: return call.reject("cacheId required")
        val cache = caches[cacheId] ?: return call.reject("Cache not found")
        val key = call.getString("key") ?: return call.reject("key required")
        val size = NativeBridge.getTotalSize(cache.getNativePtr(), key)
        call.resolve(JSObject().put("size", size))
    }

    @PluginMethod
    fun sync(call: PluginCall) {
        val cacheId = call.getString("cacheId") ?: return call.reject("cacheId required")
        val cache = caches[cacheId] ?: return call.reject("Cache not found")
        val removeOrphans = call.getBoolean("removeOrphans", true) ?: true
        val r = cache.sync(removeOrphans)
        val ret = JSObject()
        ret.put("orphanedEntries", r.orphanedEntries)
        ret.put("orphanedFiles", r.orphanedFiles)
        ret.put("removedFiles", r.removedFiles)
        call.resolve(ret)
    }

    // ── Downloads ─────────────────────────────────────────────────────

    @PluginMethod
    fun enqueueDownload(call: PluginCall) {
        val cacheId = call.getString("cacheId") ?: return call.reject("cacheId required")
        val cache = caches[cacheId] ?: return call.reject("Cache not found")
        val key = call.getString("key") ?: return call.reject("key required")
        val url = call.getString("url") ?: return call.reject("url required")
        val priority = mapPriority(call.getString("priority", "normal") ?: "normal")
        cache.enqueueDownload(
            key, url,
            rangeStart = call.getLong("rangeStart")?.toLong() ?: -1,
            rangeEnd = call.getLong("rangeEnd")?.toLong() ?: -1,
            priority = priority,
        )
        call.resolve()
    }

    @PluginMethod
    fun cancelDownload(call: PluginCall) {
        val cacheId = call.getString("cacheId") ?: return call.reject("cacheId required")
        val cache = caches[cacheId] ?: return call.reject("Cache not found")
        val key = call.getString("key") ?: return call.reject("key required")
        cache.cancelDownload(key)
        call.resolve()
    }

    @PluginMethod
    fun cancelAllDownloads(call: PluginCall) {
        val cacheId = call.getString("cacheId") ?: return call.reject("cacheId required")
        val cache = caches[cacheId] ?: return call.reject("Cache not found")
        cache.cancelAllDownloads()
        call.resolve()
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

        val nativeId = NativeBridge.onEvent(cache.getNativePtr(), eventTypeInt, object : EventCallback {
            override fun onEvent(type: Int, key: String, sizeBytes: Long, percent: Double) {
                val data = JSObject()
                data.put("cacheId", cacheId)
                data.put("type", reverseEventType(type))
                data.put("key", key)
                data.put("sizeBytes", sizeBytes)
                data.put("percent", percent)
                notifyListeners("MediaCacheEvent", data)
            }
        })

        val listenerId = genId("listener")
        eventListeners[listenerId] = nativeId
        listenerCaches[listenerId] = cacheId
        call.resolve(JSObject().put("listenerId", listenerId))
    }

    @PluginMethod
    fun removeCacheListener(call: PluginCall) {
        val cacheId = call.getString("cacheId") ?: return call.reject("cacheId required")
        val cache = caches[cacheId] ?: return call.reject("Cache not found")
        val listenerId = call.getString("listenerId") ?: return call.reject("listenerId required")
        eventListeners.remove(listenerId)?.let { nativeId ->
            NativeBridge.removeEvent(cache.getNativePtr(), nativeId)
        }
        listenerCaches.remove(listenerId)
        call.resolve()
    }

    // ── Streaming ─────────────────────────────────────────────────────

    @PluginMethod
    fun createStreamingSession(call: PluginCall) {
        val cacheId = call.getString("cacheId") ?: return call.reject("cacheId required")
        val cache = caches[cacheId] ?: return call.reject("Cache not found")
        val key = call.getString("key") ?: return call.reject("key required")
        val url = call.getString("url") ?: return call.reject("url required")
        val strategy = mapPrefetchStrategy(
            call.getString("prefetchStrategy", "progressive") ?: "progressive"
        )
        val cacheStrategy = mapStrategy(
            call.getString("cacheStrategy", "cache-first") ?: "cache-first"
        )

        val ptr = NativeBridge.createSession(
            cache.getNativePtr(), key, url,
            if (strategy == VideoPrefetchStrategy.FULL) 1 else 0,
            cacheStrategy.value
        )
        val sessionId = genId("session")
        sessions[sessionId] = ptr
        sessionCaches[sessionId] = cacheId
        call.resolve(JSObject().put("sessionId", sessionId))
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
        val start = call.getLong("start")?.toLong() ?: 0
        val end = call.getLong("end")?.toLong() ?: -1
        NativeBridge.sessionRequestRange(ptr, start, end)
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
        val key = call.getString("key") ?: return call.reject("key required")
        val ranges = cache.bufferedRanges(key)
        val arr = JSArray()
        for (r in ranges) {
            val obj = JSObject()
            obj.put("start", r.start)
            obj.put("end", r.end)
            arr.put(obj)
        }
        call.resolve(JSObject().put("ranges", arr))
    }

    // ── Native video overlay ──────────────────────────────────────────

    @PluginMethod
    fun playVideo(call: PluginCall) {
        val cacheId = call.getString("cacheId") ?: return call.reject("cacheId required")
        val cache = caches[cacheId] ?: return call.reject("Cache not found")
        val url = call.getString("url") ?: return call.reject("url required")
        val cacheKey = url
        val strategy = mapPrefetchStrategy(
            call.getString("prefetchStrategy", "progressive") ?: "progressive"
        )
        val x = call.getInt("x", 0) ?: 0
        val y = call.getInt("y", 0) ?: 0
        val width = call.getInt("width", ViewGroup.LayoutParams.MATCH_PARENT)
            ?: ViewGroup.LayoutParams.MATCH_PARENT
        val height = call.getInt("height", 400) ?: 400

        activity.runOnUiThread {
            val factory = CacheDataSourceFactory(cache.getNativePtr(), strategy)
            val exoPlayer = ExoPlayer.Builder(context)
                .setMediaSourceFactory(DefaultMediaSourceFactory(factory))
                .build()
                .apply {
                    setMediaItem(MediaItem.fromUri(url))
                    playWhenReady = true
                    prepare()
                }

            val playerView = PlayerView(context).apply {
                player = exoPlayer
                useController = true
            }

            val density = context.resources.displayMetrics.density
            val container = FrameLayout(context).apply {
                addView(playerView, FrameLayout.LayoutParams(
                    (width * density).toInt(),
                    (height * density).toInt(),
                ))
                this.x = x * density
                this.y = y * density
                elevation = 100f
            }

            (activity.window.decorView as ViewGroup).addView(container)

            val playerId = genId("player")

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

            players[playerId] = PlayerHolder(exoPlayer, playerView, container, cacheKey, pollRunnable)
            val ret = JSObject()
            ret.put("playerId", playerId)
            ret.put("cacheKey", cacheKey)
            call.resolve(ret)
        }
    }

    @PluginMethod
    fun pauseVideo(call: PluginCall) {
        val playerId = call.getString("playerId") ?: return call.reject("playerId required")
        val holder = players[playerId] ?: return call.reject("Player not found")
        holder.exoPlayer.pause()
        call.resolve()
    }

    @PluginMethod
    fun resumeVideo(call: PluginCall) {
        val playerId = call.getString("playerId") ?: return call.reject("playerId required")
        val holder = players[playerId] ?: return call.reject("Player not found")
        holder.exoPlayer.play()
        call.resolve()
    }

    @PluginMethod
    fun seekVideo(call: PluginCall) {
        val playerId = call.getString("playerId") ?: return call.reject("playerId required")
        val holder = players[playerId] ?: return call.reject("Player not found")
        val positionMs = call.getLong("positionMs")?.toLong() ?: 0
        holder.exoPlayer.seekTo(positionMs)
        call.resolve()
    }

    @PluginMethod
    fun resizeVideo(call: PluginCall) {
        val playerId = call.getString("playerId") ?: return call.reject("playerId required")
        val holder = players[playerId] ?: return call.reject("Player not found")
        val x = call.getInt("x", 0) ?: 0
        val y = call.getInt("y", 0) ?: 0
        val width = call.getInt("width", 320) ?: 320
        val height = call.getInt("height", 180) ?: 180
        activity.runOnUiThread {
            val density = context.resources.displayMetrics.density
            holder.container.x = x * density
            holder.container.y = y * density
            val lp = holder.playerView.layoutParams
            lp.width = (width * density).toInt()
            lp.height = (height * density).toInt()
            holder.playerView.layoutParams = lp
        }
        call.resolve()
    }

    @PluginMethod
    fun destroyVideo(call: PluginCall) {
        val playerId = call.getString("playerId") ?: return call.reject("playerId required")
        val holder = players.remove(playerId) ?: return call.reject("Player not found")
        holder.pollRunnable?.let { mainHandler.removeCallbacks(it) }
        activity.runOnUiThread {
            holder.exoPlayer.stop()
            holder.exoPlayer.release()
            (holder.container.parent as? ViewGroup)?.removeView(holder.container)
        }
        call.resolve()
    }

    // ── Helpers ────────────────────────────────────────────────────────

    override fun handleOnDestroy() {
        scope.cancel()
        for ((_, holder) in players) {
            holder.pollRunnable?.let { mainHandler.removeCallbacks(it) }
            holder.exoPlayer.release()
            (holder.container.parent as? ViewGroup)?.removeView(holder.container)
        }
        players.clear()
        for ((_, ptr) in sessions) {
            NativeBridge.destroySession(ptr)
        }
        sessions.clear()
        for ((listenerId, nativeId) in eventListeners) {
            val cacheId = listenerCaches[listenerId] ?: continue
            val cache = caches[cacheId] ?: continue
            NativeBridge.removeEvent(cache.getNativePtr(), nativeId)
        }
        eventListeners.clear()
        listenerCaches.clear()
        for ((_, cache) in caches) {
            cache.destroy()
        }
        caches.clear()
    }

    private fun serializeCacheEntry(e: com.mediacache.CacheEntry): JSObject {
        val obj = JSObject()
        obj.put("key", e.key)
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
        if (e.evictionGranularity != null) obj.put("evictionGranularity", e.evictionGranularity)
        if (e.filename != null) obj.put("filename", e.filename)
        return obj
    }

    private fun cleanupListenersForCache(cacheId: String) {
        val cache = caches[cacheId] ?: return
        val toRemove = listenerCaches.filter { it.value == cacheId }.keys
        for (lid in toRemove) {
            eventListeners.remove(lid)?.let { nativeId ->
                NativeBridge.removeEvent(cache.getNativePtr(), nativeId)
            }
            listenerCaches.remove(lid)
        }
    }

    private fun mapStrategy(s: String): CacheStrategy = when (s) {
        "network-first" -> CacheStrategy.NETWORK_FIRST
        "stale-while-revalidate" -> CacheStrategy.STALE_WHILE_REVALIDATE
        "cache-only" -> CacheStrategy.CACHE_ONLY
        "network-only" -> CacheStrategy.NETWORK_ONLY
        else -> CacheStrategy.CACHE_FIRST
    }

    private fun mapPriority(s: String): DownloadPriority = when (s) {
        "high" -> DownloadPriority.HIGH
        "low" -> DownloadPriority.LOW
        "background" -> DownloadPriority.BACKGROUND
        else -> DownloadPriority.NORMAL
    }

    private fun mapPrefetchStrategy(s: String): VideoPrefetchStrategy = when (s) {
        "full" -> VideoPrefetchStrategy.FULL
        else -> VideoPrefetchStrategy.PROGRESSIVE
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
        else -> "error"
    }
}
