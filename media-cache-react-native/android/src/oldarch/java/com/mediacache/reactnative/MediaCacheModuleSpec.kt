package com.mediacache.reactnative

import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReadableMap

/**
 * Old-architecture stub that mirrors the abstract methods the codegen
 * generates for new-arch (NativeMediaCacheSpec). Keeping signatures
 * identical lets MediaCacheModule use `override` unconditionally.
 */
abstract class MediaCacheModuleSpec(context: ReactApplicationContext) : ReactContextBaseJavaModule(context) {
    abstract fun create(config: ReadableMap, promise: Promise)
    abstract fun destroy(instanceId: Double, promise: Promise)
    abstract fun installJSI(): Boolean
    abstract fun readBytes(instanceId: Double, key: String, promise: Promise)
    abstract fun get(instanceId: Double, url: String, options: ReadableMap, promise: Promise)
    abstract fun put(instanceId: Double, url: String?, dataBase64: String, options: ReadableMap, promise: Promise)
    abstract fun putFromPath(instanceId: Double, url: String?, srcPath: String, move: Boolean, options: ReadableMap, promise: Promise)
    abstract fun has(instanceId: Double, key: String, promise: Promise)
    abstract fun invalidate(instanceId: Double, key: String, promise: Promise)
    abstract fun pin(instanceId: Double, key: String, promise: Promise)
    abstract fun unpin(instanceId: Double, key: String, promise: Promise)
    abstract fun invalidateByTag(instanceId: Double, tag: String, promise: Promise)
    abstract fun clear(instanceId: Double, promise: Promise)
    abstract fun stats(instanceId: Double, promise: Promise)
    abstract fun metrics(instanceId: Double, promise: Promise)
    abstract fun resetMetrics(instanceId: Double, promise: Promise)
    abstract fun listAll(instanceId: Double, promise: Promise)
    abstract fun getEntry(instanceId: Double, key: String, promise: Promise)
    abstract fun listChunks(instanceId: Double, key: String, promise: Promise)
    abstract fun setEvictionGranularity(instanceId: Double, key: String, granularity: String, promise: Promise)
    abstract fun sync(instanceId: Double, removeOrphans: Boolean, promise: Promise)
    abstract fun cancelDownload(instanceId: Double, key: String, promise: Promise)
    abstract fun cancelAllDownloads(instanceId: Double, promise: Promise)
    abstract fun setPriority(instanceId: Double, key: String, priority: Double, promise: Promise)
    abstract fun resolveCacheKey(instanceId: Double, url: String, options: ReadableMap, promise: Promise)
    abstract fun createVideoSource(instanceId: Double, key: String, url: String, promise: Promise)
    abstract fun on(instanceId: Double, eventType: Double, promise: Promise)
    abstract fun removeListener(instanceId: Double, id: Double)
    abstract fun createStreamingSession(instanceId: Double, key: String, url: String, downloadMode: Double, cacheStrategy: Double, promise: Promise)
    abstract fun createStreamingSessionWithOptions(instanceId: Double, key: String, url: String, downloadMode: Double, options: ReadableMap, promise: Promise)
    abstract fun destroyStreamingSession(instanceId: Double, sessionId: Double, promise: Promise)
    abstract fun getBufferedRanges(instanceId: Double, key: String, promise: Promise)
    abstract fun getTotalSize(instanceId: Double, key: String, promise: Promise)
    abstract fun requestRange(instanceId: Double, sessionId: Double, start: Double, end: Double)
    abstract fun sessionPlayerIdle(instanceId: Double, sessionId: Double)
    abstract fun addListener(eventName: String)
    abstract fun removeListeners(count: Double)
}
