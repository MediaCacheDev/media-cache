package com.mediacache.reactnative

import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.WritableArray
import com.facebook.react.bridge.WritableMap
import com.facebook.react.modules.core.DeviceEventManagerModule
import com.mediacache.CacheConfig
import com.mediacache.CacheStrategy
import com.mediacache.EventCallback
import com.mediacache.MediaCache
import com.mediacache.NativeBridge

class MediaCacheModule(reactContext: ReactApplicationContext) : ReactContextBaseJavaModule(reactContext) {

    companion object {
        init { System.loadLibrary("mediacache_rn") }
    }

    override fun getName() = "MediaCacheNative"

    private var cache: MediaCache? = null
    private val nativeListeners = mutableMapOf<Int, Int>()
    private var jsiInstalled = false

    private fun getOrCreateCache(): MediaCache {
        if (cache == null) {
            val cacheDir = reactApplicationContext.cacheDir.resolve("mediacache").absolutePath
            cache = MediaCache(CacheConfig(basePath = cacheDir))
        }
        return cache!!
    }

    override fun initialize() {
        super.initialize()
        installJSIIfNeeded()
    }

    private fun installJSIIfNeeded() {
        if (jsiInstalled) return
        try {
            val contextHolder = reactApplicationContext.javaScriptContextHolder
            val runtimePtr = contextHolder?.get() ?: 0L
            if (runtimePtr == 0L) return

            val cacheDir = reactApplicationContext.cacheDir.resolve("mediacache").apply { mkdirs() }
            nativeInstallJSI(runtimePtr, cacheDir.absolutePath, 500L * 1024 * 1024, com.mediacache.OkHttpExecutor())
            jsiInstalled = true
        } catch (e: Exception) {
            android.util.Log.w("MediaCacheRN", "JSI install deferred: ${e.message}")
        }
    }

    private external fun nativeInstallJSI(runtimePtr: Long, basePath: String, maxSizeBytes: Long, httpExecutor: Any)

    @ReactMethod(isBlockingSynchronousMethod = true)
    fun has(key: String): Boolean = getOrCreateCache().has(key)

    @ReactMethod
    fun get(url: String, strategy: Int, ttl: Double, promise: Promise) {
        try {
            val strategyEnum = CacheStrategy.entries[strategy]
            val result = getOrCreateCache().getBlocking(url, strategyEnum, ttl.toLong())
            val map = Arguments.createMap()
            map.putString("uri", result.uri)
            map.putBoolean("fromCache", result.fromCache)
            map.putDouble("sizeBytes", result.sizeBytes.toDouble())
            map.putString("key", result.key)
            promise.resolve(map)
        } catch (e: Exception) {
            promise.reject("CACHE_ERROR", e.message)
        }
    }

    @ReactMethod
    fun invalidate(key: String) {
        getOrCreateCache().invalidate(key)
    }

    @ReactMethod(isBlockingSynchronousMethod = true)
    fun invalidateByTag(tag: String): Int = getOrCreateCache().invalidateByTag(tag)

    @ReactMethod
    fun clear() {
        getOrCreateCache().clear()
    }

    @ReactMethod(isBlockingSynchronousMethod = true)
    fun stats(): WritableMap {
        val s = getOrCreateCache().stats()
        val map = Arguments.createMap()
        map.putDouble("totalSize", s.totalSize.toDouble())
        map.putDouble("maxSize", s.maxSize.toDouble())
        map.putInt("entryCount", s.entryCount)
        map.putDouble("usagePercent", s.usagePercent)
        map.putInt("activeDownloads", s.activeDownloads)
        map.putInt("queuedDownloads", s.queuedDownloads)
        return map
    }

    @ReactMethod(isBlockingSynchronousMethod = true)
    fun metrics(): WritableMap {
        val m = getOrCreateCache().metrics()
        val map = Arguments.createMap()
        map.putDouble("totalRequests", m.totalRequests.toDouble())
        map.putDouble("cacheHits", m.cacheHits.toDouble())
        map.putDouble("cacheMisses", m.cacheMisses.toDouble())
        map.putDouble("hitRate", m.hitRate)
        map.putDouble("totalBytesDownloaded", m.totalBytesDownloaded.toDouble())
        map.putDouble("bandwidthSaved", m.bandwidthSaved.toDouble())
        map.putDouble("avgCacheLatencyMs", m.avgCacheLatencyMs)
        map.putDouble("avgNetworkLatencyMs", m.avgNetworkLatencyMs)
        map.putDouble("totalErrors", m.totalErrors.toDouble())
        map.putDouble("failedDownloads", m.failedDownloads.toDouble())
        return map
    }

    @ReactMethod
    fun resetMetrics() {
        getOrCreateCache().resetMetrics()
    }

    @ReactMethod(isBlockingSynchronousMethod = true)
    fun listAll(): WritableArray {
        val entries = getOrCreateCache().listAll()
        val arr = Arguments.createArray()
        for (e in entries) {
            val obj = Arguments.createMap()
            obj.putString("key", e.key)
            obj.putString("url", e.url)
            obj.putDouble("totalSize", e.totalSize.toDouble())
            obj.putDouble("cachedBytes", e.cachedBytes.toDouble())
            obj.putBoolean("complete", e.complete)
            obj.putDouble("createdAt", e.createdAt.toDouble())
            obj.putDouble("lastAccessedAt", e.lastAccessedAt.toDouble())
            obj.putDouble("expiresAt", e.expiresAt.toDouble())
            arr.pushMap(obj)
        }
        return arr
    }

    @ReactMethod(isBlockingSynchronousMethod = true)
    fun sync(removeOrphans: Boolean): WritableMap {
        val result = getOrCreateCache().sync(removeOrphans)
        val map = Arguments.createMap()
        map.putInt("orphanedEntries", result.orphanedEntries)
        map.putInt("orphanedFiles", result.orphanedFiles)
        map.putInt("removedFiles", result.removedFiles)
        return map
    }

    @ReactMethod
    fun cancelDownload(key: String) {
        getOrCreateCache().cancelDownload(key)
    }

    @ReactMethod
    fun cancelAllDownloads() {
        getOrCreateCache().cancelAllDownloads()
    }

    @ReactMethod(isBlockingSynchronousMethod = true)
    fun createVideoSource(key: String, url: String): WritableMap {
        val result = getOrCreateCache().getBlocking(url)
        val map = Arguments.createMap()
        map.putString("uri", result.uri)
        val ext = result.uri.substringAfterLast('.', "")
        when (ext) {
            "mp4", "m4v" -> map.putString("type", "video/mp4")
            "webm" -> map.putString("type", "video/webm")
        }
        return map
    }

    // Streaming session API

    private val sessions = mutableMapOf<Int, Long>()
    private var nextSessionId = 1

    @ReactMethod(isBlockingSynchronousMethod = true)
    fun createStreamingSession(key: String, url: String, prefetchStrategy: Int): Int {
        val ptr = getOrCreateCache().getNativePtr()
        val sessionPtr = NativeBridge.createSession(ptr, key, url, prefetchStrategy)
        val id = nextSessionId++
        sessions[id] = sessionPtr
        return id
    }

    @ReactMethod
    fun destroyStreamingSession(sessionId: Int) {
        sessions.remove(sessionId)?.let { NativeBridge.destroySession(it) }
    }

    @ReactMethod(isBlockingSynchronousMethod = true)
    fun getBufferedRanges(key: String): WritableArray {
        val ptr = getOrCreateCache().getNativePtr()
        val raw = NativeBridge.getBufferedRanges(ptr, key)
        val arr = Arguments.createArray()
        for (i in raw.indices step 2) {
            val range = Arguments.createMap()
            range.putDouble("start", raw[i].toDouble())
            range.putDouble("end", raw[i + 1].toDouble())
            arr.pushMap(range)
        }
        return arr
    }

    @ReactMethod(isBlockingSynchronousMethod = true)
    fun getTotalSize(key: String): Double {
        val ptr = getOrCreateCache().getNativePtr()
        return NativeBridge.getTotalSize(ptr, key).toDouble()
    }

    @ReactMethod
    fun requestRange(sessionId: Int, start: Double, end: Double) {
        sessions[sessionId]?.let {
            NativeBridge.sessionRequestRange(it, start.toLong(), end.toLong())
        }
    }

    @ReactMethod
    fun sessionPlayerIdle(sessionId: Int) {
        sessions[sessionId]?.let { NativeBridge.sessionPlayerIdle(it) }
    }

    @ReactMethod(isBlockingSynchronousMethod = true)
    fun on(eventType: Int): Int {
        val ptr = getOrCreateCache().getNativePtr()
        val nativeId = NativeBridge.onEvent(ptr, eventType, object : EventCallback {
            override fun onEvent(type: Int, key: String, sizeBytes: Long, percent: Double) {
                val params = Arguments.createMap()
                params.putInt("type", type)
                params.putString("key", key)
                params.putDouble("sizeBytes", sizeBytes.toDouble())
                params.putDouble("percent", percent)
                try {
                    reactApplicationContext
                        .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
                        .emit("MediaCacheEvent", params)
                } catch (_: Exception) {}
            }
        })
        nativeListeners[nativeId] = nativeId
        return nativeId
    }

    @ReactMethod
    fun removeListener(listenerId: Int) {
        val ptr = getOrCreateCache().getNativePtr()
        NativeBridge.removeEvent(ptr, listenerId)
        nativeListeners.remove(listenerId)
    }

    @ReactMethod
    fun addListener(@Suppress("UNUSED_PARAMETER") eventName: String) {
        // Required for NativeEventEmitter
    }

    @ReactMethod
    fun removeListeners(@Suppress("UNUSED_PARAMETER") count: Int) {
        // Required for NativeEventEmitter
    }

    override fun onCatalystInstanceDestroy() {
        sessions.values.forEach { NativeBridge.destroySession(it) }
        sessions.clear()
        cache?.let { c ->
            val ptr = c.getNativePtr()
            nativeListeners.keys.toList().forEach { id ->
                NativeBridge.removeEvent(ptr, id)
            }
            nativeListeners.clear()
            c.destroy()
        }
        cache = null
        super.onCatalystInstanceDestroy()
    }
}
