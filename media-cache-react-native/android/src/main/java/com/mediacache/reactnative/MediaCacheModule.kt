package com.mediacache.reactnative

import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.WritableArray
import com.facebook.react.bridge.WritableMap
import com.mediacache.CacheConfig
import com.mediacache.CacheStrategy
import com.mediacache.MediaCache

class MediaCacheModule(reactContext: ReactApplicationContext) : ReactContextBaseJavaModule(reactContext) {

    override fun getName() = "MediaCacheNative"

    private var cache: MediaCache? = null

    private fun getOrCreateCache(): MediaCache {
        if (cache == null) {
            val cacheDir = reactApplicationContext.cacheDir.resolve("mediacache").absolutePath
            cache = MediaCache(CacheConfig(basePath = cacheDir))
        }
        return cache!!
    }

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

    override fun onCatalystInstanceDestroy() {
        cache?.destroy()
        cache = null
        super.onCatalystInstanceDestroy()
    }
}
