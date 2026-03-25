package com.mediacache.capacitor

import android.view.View
import android.view.ViewGroup
import android.widget.FrameLayout
import androidx.media3.common.MediaItem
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
import com.mediacache.DownloadPriority
import com.mediacache.MediaCache
import com.mediacache.NativeBridge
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
    private val sessions = mutableMapOf<String, Long>() // sessionId -> native session ptr
    private val sessionCaches = mutableMapOf<String, String>() // sessionId -> cacheId
    private val players = mutableMapOf<String, PlayerHolder>()
    private var nextId = 1
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main)

    private data class PlayerHolder(
        val exoPlayer: ExoPlayer,
        val playerView: PlayerView,
        val container: FrameLayout,
    )

    private fun genId(prefix: String): String = "$prefix-${nextId++}"

    // ── Lifecycle ─────────────────────────────────────────────────────

    @PluginMethod
    fun create(call: PluginCall) {
        val config = call.getObject("config") ?: JSObject()
        val basePath = config.optString("basePath", "")
            .ifEmpty {
                val name = config.optString("name", "mediacache")
                context.cacheDir.resolve(name).absolutePath
            }

        val cacheConfig = CacheConfig(
            basePath = basePath,
            maxSizeBytes = config.optLong("maxSizeBytes", 500L * 1024 * 1024),
            defaultStrategy = mapStrategy(config.optString("defaultStrategy", "cache-first")),
            defaultTTL = config.optLong("defaultTTL", 0),
            maxConcurrentDownloads = config.optInt("maxConcurrentDownloads", 6),
            cleanupIntervalMs = config.optLong("cleanupIntervalMs", 3_600_000),
            debug = config.optBoolean("debug", false),
        )

        val cache = MediaCache(cacheConfig)
        val cacheId = genId("cache")
        caches[cacheId] = cache
        call.resolve(JSObject().put("cacheId", cacheId))
    }

    @PluginMethod
    fun destroy(call: PluginCall) {
        val cacheId = call.getString("cacheId") ?: return call.reject("cacheId required")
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
                    strategy = mapStrategy(opts.optString("strategy", "cache-first")),
                    ttl = opts.optLong("ttl", 0),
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

    // ── List / Sync ───────────────────────────────────────────────────

    @PluginMethod
    fun listAll(call: PluginCall) {
        val cacheId = call.getString("cacheId") ?: return call.reject("cacheId required")
        val cache = caches[cacheId] ?: return call.reject("Cache not found")
        val list = cache.listAll()
        val arr = JSArray()
        for (e in list) {
            val obj = JSObject()
            obj.put("key", e.key)
            obj.put("url", e.url)
            obj.put("totalSize", e.totalSize)
            obj.put("cachedBytes", e.cachedBytes)
            obj.put("complete", e.complete)
            obj.put("createdAt", e.createdAt)
            obj.put("lastAccessedAt", e.lastAccessedAt)
            obj.put("expiresAt", e.expiresAt)
            arr.put(obj)
        }
        call.resolve(JSObject().put("entries", arr))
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

        val ptr = NativeBridge.createSession(
            cache.getNativePtr(), key, url,
            if (strategy == VideoPrefetchStrategy.FULL) 1 else 0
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
            players[playerId] = PlayerHolder(exoPlayer, playerView, container)
            call.resolve(JSObject().put("playerId", playerId))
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
    fun destroyVideo(call: PluginCall) {
        val playerId = call.getString("playerId") ?: return call.reject("playerId required")
        val holder = players.remove(playerId) ?: return call.reject("Player not found")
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
            holder.exoPlayer.release()
            (holder.container.parent as? ViewGroup)?.removeView(holder.container)
        }
        players.clear()
        for ((_, ptr) in sessions) {
            NativeBridge.destroySession(ptr)
        }
        sessions.clear()
        for ((_, cache) in caches) {
            cache.destroy()
        }
        caches.clear()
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
}
