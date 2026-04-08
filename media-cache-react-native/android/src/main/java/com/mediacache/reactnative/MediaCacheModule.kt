package com.mediacache.reactnative

import android.os.Environment
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.ReadableMap
import com.facebook.react.bridge.ReadableType
import com.facebook.react.bridge.WritableArray
import com.facebook.react.bridge.WritableMap
import com.facebook.react.modules.core.DeviceEventManagerModule
import com.mediacache.CacheConfig
import com.mediacache.CacheStrategy
import com.mediacache.DecayEvictionConfig
import com.mediacache.DecayEvictionPolicy
import com.mediacache.EvictionPolicy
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
import java.io.File

class MediaCacheModule(reactContext: ReactApplicationContext) : ReactContextBaseJavaModule(reactContext) {

    companion object {
        private val sharedInstances = mutableMapOf<Int, MediaCache>()

        fun getCacheInstance(instanceId: Int): MediaCache? = sharedInstances[instanceId]
    }

    override fun getName() = "MediaCacheNative"

    private val instances = mutableMapOf<Int, MediaCache>()
    private var nextInstanceId = 1

    private val instanceListeners = mutableMapOf<Int, MutableMap<Int, Int>>()
    private val instanceSessions = mutableMapOf<Int, MutableMap<Int, Long>>()
    private var nextListenerId = 1
    private var nextSessionId = 1

    private fun resolveBasePath(name: String, location: String): String {
        val base = when (location) {
            "files" -> reactApplicationContext.filesDir
            "documents" -> reactApplicationContext.getExternalFilesDir(Environment.DIRECTORY_DOCUMENTS)
                ?: reactApplicationContext.filesDir
            else -> reactApplicationContext.cacheDir
        }
        return File(base, name).apply { mkdirs() }.absolutePath
    }

    private fun getInstance(instanceId: Int): MediaCache {
        return instances[instanceId]
            ?: throw IllegalArgumentException("No cache instance with id $instanceId")
    }

    // --- Lifecycle ---

    @ReactMethod(isBlockingSynchronousMethod = true)
    fun create(config: ReadableMap): Int {
        val name = config.getString("name") ?: "mediacache"
        val location = config.getString("location") ?: "cache"
        val basePath = if (config.hasKey("basePath") && !config.isNull("basePath")) {
            config.getString("basePath")!!
        } else {
            resolveBasePath(name, location)
        }
        val maxSizeBytes = if (config.hasKey("maxSizeBytes")) config.getDouble("maxSizeBytes").toLong()
            else 500L * 1024 * 1024
        val defaultStrategy = if (config.hasKey("defaultStrategy")) {
            CacheStrategy.entries.getOrElse(config.getInt("defaultStrategy")) { CacheStrategy.CACHE_FIRST }
        } else CacheStrategy.CACHE_FIRST
        val defaultTTL = if (config.hasKey("defaultTTL")) config.getDouble("defaultTTL").toLong() else -1L
        val maxConcurrentDownloads = if (config.hasKey("maxConcurrentDownloads"))
            config.getInt("maxConcurrentDownloads") else 6
        val cleanupIntervalMs = if (config.hasKey("cleanupIntervalMs"))
            config.getDouble("cleanupIntervalMs").toLong() else 3_600_000L
        val debug = config.hasKey("debug") && config.getBoolean("debug")
        val ignoreServerHeaders = config.hasKey("ignoreServerHeaders") && config.getBoolean("ignoreServerHeaders")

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

        val cache = MediaCache(CacheConfig(
            basePath = basePath,
            maxSizeBytes = maxSizeBytes,
            defaultStrategy = defaultStrategy,
            defaultTTL = defaultTTL,
            maxConcurrentDownloads = maxConcurrentDownloads,
            cleanupIntervalMs = cleanupIntervalMs,
            debug = debug,
            ignoreServerHeaders = ignoreServerHeaders,
            evictionPolicy = evictionPolicy,
            proactiveSweep = ProactiveSweepConfig(pSweepEnabled, pSweepTarget, pSweepInterval),
            idleCacheDecay = IdleCacheDecayConfig(idEnabled, idHalfLife, idMinBudget, idSweepInterval),
            videoChunking = VideoChunkingConfig(
                enabled = config.getBoolean("videoChunkingEnabled"),
                chunkSizeBytes = config.getDouble("videoChunkSizeBytes").toLong(),
                defaultEvictionGranularity = config.getString("videoChunkDefaultEvictionGranularity") ?: "video",
            ),
        ))
        val id = nextInstanceId++
        instances[id] = cache
        sharedInstances[id] = cache
        instanceListeners[id] = mutableMapOf()
        instanceSessions[id] = mutableMapOf()
        return id
    }

    @ReactMethod
    fun destroy(instanceId: Int) {
        instanceSessions.remove(instanceId)?.values?.forEach { NativeBridge.destroySession(it) }
        sharedInstances.remove(instanceId)
        instances.remove(instanceId)?.let { cache ->
            val ptr = cache.getNativePtr()
            instanceListeners.remove(instanceId)?.values?.forEach { NativeBridge.removeEvent(ptr, it) }
            cache.destroy()
        }
    }

    // --- Core API ---

    @ReactMethod(isBlockingSynchronousMethod = true)
    fun has(instanceId: Int, key: String): Boolean = getInstance(instanceId).has(key)

    @ReactMethod
    fun get(instanceId: Int, url: String, options: ReadableMap, promise: Promise) {
        try {
            val strategyEnum = CacheStrategy.entries.getOrElse(
                if (options.hasKey("strategy")) options.getInt("strategy") else 0
            ) { CacheStrategy.CACHE_FIRST }
            val opts = GetOptions(
                strategy = strategyEnum,
                ttl = if (options.hasKey("ttl")) options.getDouble("ttl").toLong() else -1L,
                cacheKey = if (options.hasKey("cacheKey")) options.getString("cacheKey") else null,
                ignoreServerHeaders = options.hasKey("ignoreServerHeaders") && options.getBoolean("ignoreServerHeaders"),
                integrity = if (options.hasKey("integrity")) options.getString("integrity") else null,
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
            )
            val result = getInstance(instanceId).getBlocking(url, opts)
            if (result == null) {
                promise.resolve(null)
            } else {
                val map = Arguments.createMap()
                map.putString("uri", result.uri)
                map.putBoolean("fromCache", result.fromCache)
                map.putDouble("sizeBytes", result.sizeBytes.toDouble())
                map.putString("key", result.key)
                promise.resolve(map)
            }
        } catch (e: Exception) {
            promise.reject("CACHE_ERROR", e.message)
        }
    }

    @ReactMethod
    fun invalidate(instanceId: Int, key: String) {
        getInstance(instanceId).invalidate(key)
    }

    @ReactMethod
    fun pin(instanceId: Int, key: String, promise: Promise) {
        try {
            val cache = instances[instanceId] ?: return promise.reject("NOT_FOUND", "Cache not found")
            cache.pin(key)
            promise.resolve(null)
        } catch (e: Exception) {
            promise.reject("ERROR", e.message)
        }
    }

    @ReactMethod
    fun unpin(instanceId: Int, key: String, promise: Promise) {
        try {
            val cache = instances[instanceId] ?: return promise.reject("NOT_FOUND", "Cache not found")
            cache.unpin(key)
            promise.resolve(null)
        } catch (e: Exception) {
            promise.reject("ERROR", e.message)
        }
    }

    @ReactMethod
    fun setEvictionGranularity(instanceId: Double, key: String, granularity: String, promise: Promise) {
        try {
            val cache = instances[instanceId.toInt()] ?: throw Exception("Instance not found")
            cache.setEvictionGranularity(key, granularity)
            promise.resolve(null)
        } catch (e: Exception) {
            promise.reject("ERR_SET_EVICTION_GRANULARITY", e.message)
        }
    }

    @ReactMethod
    fun listChunks(instanceId: Double, key: String, promise: Promise) {
        try {
            val cache = instances[instanceId.toInt()] ?: throw Exception("Instance not found")
            val entries = cache.listChunks(key)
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
                obj.putBoolean("pinned", e.pinned)
                obj.putDouble("chunkIndex", e.chunkIndex.toDouble())
                e.filename?.let { obj.putString("filename", it) }
                arr.pushMap(obj)
            }
            promise.resolve(arr)
        } catch (e: Exception) {
            promise.reject("ERR_LIST_CHUNKS", e.message)
        }
    }

    @ReactMethod(isBlockingSynchronousMethod = true)
    fun invalidateByTag(instanceId: Int, tag: String): Int = getInstance(instanceId).invalidateByTag(tag)

    @ReactMethod
    fun clear(instanceId: Int) {
        getInstance(instanceId).clear()
    }

    @ReactMethod(isBlockingSynchronousMethod = true)
    fun stats(instanceId: Int): WritableMap {
        val s = getInstance(instanceId).stats()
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
    fun metrics(instanceId: Int): WritableMap {
        val m = getInstance(instanceId).metrics()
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
        return map
    }

    @ReactMethod
    fun resetMetrics(instanceId: Int) {
        getInstance(instanceId).resetMetrics()
    }

    @ReactMethod(isBlockingSynchronousMethod = true)
    fun listAll(instanceId: Int): WritableArray {
        val entries = getInstance(instanceId).listAll()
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
            obj.putBoolean("pinned", e.pinned)
            obj.putDouble("chunkIndex", e.chunkIndex.toDouble())
            obj.putInt("chunkCount", e.chunkCount)
            obj.putInt("cachedChunkCount", e.cachedChunkCount)
            e.evictionGranularity?.let { obj.putString("evictionGranularity", it) }
            e.filename?.let { obj.putString("filename", it) }
            arr.pushMap(obj)
        }
        return arr
    }

    @ReactMethod(isBlockingSynchronousMethod = true)
    fun getEntry(instanceId: Int, key: String): WritableMap? {
        val entry = getInstance(instanceId).getEntry(key) ?: return null
        val obj = Arguments.createMap()
        obj.putString("key", entry.key)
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
        entry.evictionGranularity?.let { obj.putString("evictionGranularity", it) }
        entry.filename?.let { obj.putString("filename", it) }
        return obj
    }

    @ReactMethod(isBlockingSynchronousMethod = true)
    fun sync(instanceId: Int, removeOrphans: Boolean): WritableMap {
        val result = getInstance(instanceId).sync(removeOrphans)
        val map = Arguments.createMap()
        map.putInt("orphanedEntries", result.orphanedEntries)
        map.putInt("orphanedFiles", result.orphanedFiles)
        map.putInt("removedFiles", result.removedFiles)
        return map
    }

    @ReactMethod
    fun cancelDownload(instanceId: Int, key: String) {
        getInstance(instanceId).cancelDownload(key)
    }

    @ReactMethod
    fun cancelAllDownloads(instanceId: Int) {
        getInstance(instanceId).cancelAllDownloads()
    }

    @ReactMethod(isBlockingSynchronousMethod = true)
    fun createVideoSource(instanceId: Int, key: String, url: String): WritableMap {
        val result = getInstance(instanceId).getBlocking(url)
        val map = Arguments.createMap()
        map.putString("uri", result.uri)
        val ext = result.uri.substringAfterLast('.', "")
        when (ext) {
            "mp4", "m4v" -> map.putString("type", "video/mp4")
            "webm" -> map.putString("type", "video/webm")
        }
        return map
    }

    // --- Streaming sessions ---

    @ReactMethod(isBlockingSynchronousMethod = true)
    fun createStreamingSession(instanceId: Int, key: String, url: String, prefetchStrategy: Int, cacheStrategy: Int): Int {
        val ptr = getInstance(instanceId).getNativePtr()
        val sessionPtr = NativeBridge.createSession(ptr, key, url, prefetchStrategy, cacheStrategy)
        val id = nextSessionId++
        instanceSessions.getOrPut(instanceId) { mutableMapOf() }[id] = sessionPtr
        return id
    }

    @ReactMethod
    fun destroyStreamingSession(instanceId: Int, sessionId: Int) {
        instanceSessions[instanceId]?.remove(sessionId)?.let { NativeBridge.destroySession(it) }
    }

    @ReactMethod(isBlockingSynchronousMethod = true)
    fun getBufferedRanges(instanceId: Int, key: String): WritableArray {
        val ptr = getInstance(instanceId).getNativePtr()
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
    fun getTotalSize(instanceId: Int, key: String): Double {
        val ptr = getInstance(instanceId).getNativePtr()
        return NativeBridge.getTotalSize(ptr, key).toDouble()
    }

    @ReactMethod
    fun requestRange(instanceId: Int, sessionId: Int, start: Double, end: Double) {
        instanceSessions[instanceId]?.get(sessionId)?.let {
            NativeBridge.sessionRequestRange(it, start.toLong(), end.toLong())
        }
    }

    @ReactMethod
    fun sessionPlayerIdle(instanceId: Int, sessionId: Int) {
        instanceSessions[instanceId]?.get(sessionId)?.let { NativeBridge.sessionPlayerIdle(it) }
    }

    // --- Events ---

    @ReactMethod(isBlockingSynchronousMethod = true)
    fun on(instanceId: Int, eventType: Int): Int {
        val ptr = getInstance(instanceId).getNativePtr()
        val listenerId = nextListenerId++
        val nativeId = NativeBridge.onEvent(ptr, eventType, object : EventCallback {
            override fun onEvent(type: Int, key: String, sizeBytes: Long, percent: Double) {
                val params = Arguments.createMap()
                params.putInt("instanceId", instanceId)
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
        instanceListeners.getOrPut(instanceId) { mutableMapOf() }[listenerId] = nativeId
        return listenerId
    }

    @ReactMethod
    fun removeListener(instanceId: Int, listenerId: Int) {
        val ptr = getInstance(instanceId).getNativePtr()
        instanceListeners[instanceId]?.remove(listenerId)?.let { nativeId ->
            NativeBridge.removeEvent(ptr, nativeId)
        }
    }

    @ReactMethod
    fun addListener(@Suppress("UNUSED_PARAMETER") eventName: String) {
        // Required for NativeEventEmitter
    }

    @ReactMethod
    fun removeListeners(@Suppress("UNUSED_PARAMETER") count: Int) {
        // Required for NativeEventEmitter
    }

    // --- Cleanup ---

    override fun onCatalystInstanceDestroy() {
        for ((instanceId, cache) in instances.toMap()) {
            destroy(instanceId)
        }
        instances.clear()
        super.onCatalystInstanceDestroy()
    }
}
