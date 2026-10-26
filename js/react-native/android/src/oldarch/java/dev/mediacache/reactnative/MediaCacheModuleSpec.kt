// ─────────────────────────────────────────────────────────────────────────────
// GENERATED FILE - do not edit.
//
//   source:     js/react-native/src/NativeMediaCache.ts
//   regenerate: make gen-rn-oldarch-spec
//
// Mirrors the abstract surface codegen generates for new arch
// (NativeMediaCacheSpec), which old arch does not get. Identical signatures are
// what let MediaCacheModule say `override` regardless of architecture.
// ─────────────────────────────────────────────────────────────────────────────

package dev.mediacache.reactnative

import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReadableArray
import com.facebook.react.bridge.ReadableMap

abstract class MediaCacheModuleSpec(context: ReactApplicationContext) : ReactContextBaseJavaModule(context) {
    abstract fun create(config: ReadableMap, promise: Promise)
    abstract fun destroy(instanceId: Double, promise: Promise)
    abstract fun installJSI(): Boolean
    abstract fun readBytes(instanceId: Double, cacheKey: String, promise: Promise)
    abstract fun readHeldBody(token: String, promise: Promise)
    abstract fun releaseHeldBodies(instanceId: Double, cacheKey: String): Boolean
    abstract fun releaseHeldBody(token: String): Boolean
    abstract fun get(instanceId: Double, url: String, options: ReadableMap, promise: Promise)
    abstract fun put(instanceId: Double, url: String?, dataBase64: String, options: ReadableMap, promise: Promise)
    abstract fun putFromPath(instanceId: Double, url: String?, srcPath: String, move: Boolean, options: ReadableMap, promise: Promise)
    abstract fun has(instanceId: Double, cacheKey: String, promise: Promise)
    abstract fun invalidate(instanceId: Double, cacheKey: String, soft: Boolean, promise: Promise)
    abstract fun revalidate(instanceId: Double, cacheKey: String, force: Boolean, promise: Promise)
    abstract fun pin(instanceId: Double, cacheKey: String, promise: Promise)
    abstract fun unpin(instanceId: Double, cacheKey: String, promise: Promise)
    abstract fun flushIndex(instanceId: Double, promise: Promise)
    abstract fun checkStoragePressure(instanceId: Double, deviceFreeBytes: Double, signalled: Boolean, promise: Promise)
    abstract fun invalidateMany(instanceId: Double, cacheKeys: ReadableArray, soft: Boolean, promise: Promise)
    abstract fun invalidateByTag(instanceId: Double, tag: String, soft: Boolean, promise: Promise)
    abstract fun clear(instanceId: Double, promise: Promise)
    abstract fun stats(instanceId: Double, promise: Promise)
    abstract fun metrics(instanceId: Double, promise: Promise)
    abstract fun resetMetrics(instanceId: Double, promise: Promise)
    abstract fun listAll(instanceId: Double, promise: Promise)
    abstract fun getEntry(instanceId: Double, cacheKey: String, promise: Promise)
    abstract fun getEntrySync(instanceId: Double, cacheKey: String): String
    abstract fun getFailure(instanceId: Double, urlOrCacheKey: String, promise: Promise)
    abstract fun clearFailure(instanceId: Double, urlOrCacheKey: String, promise: Promise)
    abstract fun clearFailures(instanceId: Double, promise: Promise)
    abstract fun listChunks(instanceId: Double, cacheKey: String, promise: Promise)
    abstract fun setVideoEvictionMode(instanceId: Double, cacheKey: String, mode: String, promise: Promise)
    abstract fun sync(instanceId: Double, removeOrphans: Double, promise: Promise)
    abstract fun cancelDownload(instanceId: Double, cacheKey: String, promise: Promise)
    abstract fun cancelDownloadRequest(instanceId: Double, cacheKey: String, requestId: Double, promise: Promise)
    abstract fun cancelAllDownloads(instanceId: Double, promise: Promise)
    abstract fun setPriority(instanceId: Double, cacheKey: String, priority: Double, promise: Promise)
    abstract fun resolveCacheKey(instanceId: Double, url: String, options: ReadableMap, promise: Promise)
    abstract fun createVideoSource(instanceId: Double, cacheKey: String, url: String, promise: Promise)
    abstract fun on(instanceId: Double, eventType: Double, promise: Promise)
    abstract fun onForCacheKey(instanceId: Double, eventType: Double, cacheKey: String, promise: Promise)
    abstract fun removeListener(instanceId: Double, id: Double)
    abstract fun setProgressCadence(instanceId: Double, kind: Double, cacheKey: String, intervalMs: Double, minBytes: Double)
    abstract fun clearProgressCadence(instanceId: Double, kind: Double, cacheKey: String)
    abstract fun createStreamingSession(instanceId: Double, cacheKey: String, url: String, downloadMode: Double, cacheStrategy: String, promise: Promise)
    abstract fun createStreamingSessionWithOptions(instanceId: Double, cacheKey: String, url: String, downloadMode: Double, options: ReadableMap, promise: Promise)
    abstract fun prefetchStream(instanceId: Double, cacheKey: String, url: String, bytes: Double, seconds: Double, options: ReadableMap, promise: Promise)
    abstract fun destroyStreamingSession(instanceId: Double, sessionId: Double, promise: Promise)
    abstract fun getBufferedRanges(instanceId: Double, cacheKey: String, promise: Promise)
    abstract fun getTotalSize(instanceId: Double, cacheKey: String, promise: Promise)
    abstract fun requestRange(instanceId: Double, sessionId: Double, start: Double, end: Double)
    abstract fun sessionPlayerIdle(instanceId: Double, sessionId: Double)
    abstract fun readRange(instanceId: Double, cacheKey: String, start: Double, end: Double, promise: Promise)
    abstract fun compositeWriteMember(instanceId: Double, parentCacheKey: String, memberId: String, dataBase64: String, ttlSec: Double, promise: Promise)
    abstract fun compositeReadMember(instanceId: Double, parentCacheKey: String, memberId: String, promise: Promise)
    abstract fun compositeHasMember(instanceId: Double, parentCacheKey: String, memberId: String, promise: Promise)
    abstract fun compositeListMembers(instanceId: Double, parentCacheKey: String, promise: Promise)
    abstract fun compositeEvictMember(instanceId: Double, parentCacheKey: String, memberId: String, promise: Promise)
    abstract fun compositeWriteChunk(instanceId: Double, cacheKey: String, offset: Double, dataBase64: String, promise: Promise)
    abstract fun compositeReadChunk(instanceId: Double, cacheKey: String, offset: Double, length: Double, promise: Promise)
    abstract fun compositeGetRanges(instanceId: Double, cacheKey: String, promise: Promise)
    abstract fun compositeEvictChunk(instanceId: Double, cacheKey: String, offset: Double, length: Double, promise: Promise)
    abstract fun createVideoMemberStore(instanceId: Double, config: ReadableMap, promise: Promise)
    abstract fun destroyVideoMemberStore(instanceId: Double, storeId: Double, promise: Promise)
    abstract fun videoMemberNote(instanceId: Double, storeId: Double, url: String, isManifest: Boolean, promise: Promise)
    abstract fun videoMemberParentCacheKey(instanceId: Double, storeId: Double, promise: Promise)
    abstract fun videoMemberMemberId(instanceId: Double, storeId: Double, url: String, fromBytes: Double, toBytes: Double, promise: Promise)
    abstract fun videoMemberRead(instanceId: Double, storeId: Double, url: String, fromBytes: Double, toBytes: Double, promise: Promise)
    abstract fun videoMemberWrite(instanceId: Double, storeId: Double, url: String, dataBase64: String, kind: Double, fromBytes: Double, toBytes: Double, promise: Promise)
    abstract fun videoMemberFetchThrough(instanceId: Double, storeId: Double, url: String, kind: Double, fromBytes: Double, toBytes: Double, promise: Promise)
    abstract fun videoMemberSignUrl(instanceId: Double, storeId: Double, url: String, forceRefresh: Boolean, promise: Promise)
    abstract fun videoMemberInvalidateSignedUrl(instanceId: Double, storeId: Double, url: String, promise: Promise)
    abstract fun warmVideoSection(instanceId: Double, storeId: Double, manifestUrl: String, fromSeconds: Double, toSeconds: Double, variantPreference: Double, maxBitrate: Double, promise: Promise)
    abstract fun resolveSignedUrlReply(instanceId: Double, requestId: Double, url: String, expiresAtMs: Double)
    abstract fun resolveSignedUrlReplyError(instanceId: Double, requestId: Double, message: String)
    abstract fun registerRangeDataSource(instanceId: Double, name: String, downloadMode: String, optionsJson: String, promise: Promise)
    abstract fun unregisterRangeDataSource(instanceId: Double, name: String, promise: Promise)
    abstract fun addListener(eventName: String)
    abstract fun removeListeners(count: Double)
}
