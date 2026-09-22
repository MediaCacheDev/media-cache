#import <Foundation/Foundation.h>
#import <Capacitor/Capacitor.h>

// The CAP_PLUGIN macro is the authoritative bridge registration on iOS: a
// method that has an @objc implementation but is NOT listed here reports
// "… is not implemented on ios" when called from JS. Keep this list in sync
// with every @objc func in MediaCachePlugin.swift (and the Swift
// `pluginMethods` array). Missing composite*/videoMember* entries were why
// HLS/DASH composite member assertions failed on iOS.
CAP_PLUGIN(MediaCachePlugin, "MediaCache",
    CAP_PLUGIN_METHOD(create, CAPPluginReturnPromise);
    CAP_PLUGIN_METHOD(destroy, CAPPluginReturnPromise);
    CAP_PLUGIN_METHOD(get, CAPPluginReturnPromise);
    CAP_PLUGIN_METHOD(has, CAPPluginReturnPromise);
    CAP_PLUGIN_METHOD(put, CAPPluginReturnPromise);
    CAP_PLUGIN_METHOD(putFromPath, CAPPluginReturnPromise);
    CAP_PLUGIN_METHOD(getEntry, CAPPluginReturnPromise);
    CAP_PLUGIN_METHOD(getFailure, CAPPluginReturnPromise);
    CAP_PLUGIN_METHOD(clearFailure, CAPPluginReturnPromise);
    CAP_PLUGIN_METHOD(clearFailures, CAPPluginReturnPromise);
    CAP_PLUGIN_METHOD(invalidate, CAPPluginReturnPromise);
    CAP_PLUGIN_METHOD(invalidateMany, CAPPluginReturnPromise);
    CAP_PLUGIN_METHOD(invalidateByTag, CAPPluginReturnPromise);
    CAP_PLUGIN_METHOD(clear, CAPPluginReturnPromise);
    CAP_PLUGIN_METHOD(pin, CAPPluginReturnPromise);
    CAP_PLUGIN_METHOD(unpin, CAPPluginReturnPromise);
    CAP_PLUGIN_METHOD(getStats, CAPPluginReturnPromise);
    CAP_PLUGIN_METHOD(getMetrics, CAPPluginReturnPromise);
    CAP_PLUGIN_METHOD(resetMetrics, CAPPluginReturnPromise);
    CAP_PLUGIN_METHOD(listAll, CAPPluginReturnPromise);
    CAP_PLUGIN_METHOD(listChunks, CAPPluginReturnPromise);
    CAP_PLUGIN_METHOD(setVideoEvictionMode, CAPPluginReturnPromise);
    CAP_PLUGIN_METHOD(getTotalSize, CAPPluginReturnPromise);
    CAP_PLUGIN_METHOD(sync, CAPPluginReturnPromise);
    CAP_PLUGIN_METHOD(enqueueDownload, CAPPluginReturnPromise);
    CAP_PLUGIN_METHOD(cancelDownload, CAPPluginReturnPromise);
    CAP_PLUGIN_METHOD(cancelAllDownloads, CAPPluginReturnPromise);
    CAP_PLUGIN_METHOD(setPriority, CAPPluginReturnPromise);
    CAP_PLUGIN_METHOD(setProgressCadence, CAPPluginReturnPromise);
    CAP_PLUGIN_METHOD(clearProgressCadence, CAPPluginReturnPromise);
    CAP_PLUGIN_METHOD(resolveCacheKey, CAPPluginReturnPromise);
    CAP_PLUGIN_METHOD(markActive, CAPPluginReturnPromise);
    CAP_PLUGIN_METHOD(flushIndex, CAPPluginReturnPromise);
    CAP_PLUGIN_METHOD(checkStoragePressure, CAPPluginReturnPromise);
    CAP_PLUGIN_METHOD(runProactiveSweep, CAPPluginReturnPromise);
    CAP_PLUGIN_METHOD(runIdleSweep, CAPPluginReturnPromise);
    CAP_PLUGIN_METHOD(runBackgroundSweep, CAPPluginReturnPromise);
    CAP_PLUGIN_METHOD(on, CAPPluginReturnPromise);
    CAP_PLUGIN_METHOD(removeCacheListener, CAPPluginReturnPromise);
    CAP_PLUGIN_METHOD(createStreamingSession, CAPPluginReturnPromise);
    CAP_PLUGIN_METHOD(prefetchStream, CAPPluginReturnPromise);
    CAP_PLUGIN_METHOD(destroyStreamingSession, CAPPluginReturnPromise);
    CAP_PLUGIN_METHOD(requestRange, CAPPluginReturnPromise);
    CAP_PLUGIN_METHOD(sessionPlayerIdle, CAPPluginReturnPromise);
    CAP_PLUGIN_METHOD(getBufferedRanges, CAPPluginReturnPromise);
    CAP_PLUGIN_METHOD(compositeWriteMember, CAPPluginReturnPromise);
    CAP_PLUGIN_METHOD(compositeReadMember, CAPPluginReturnPromise);
    CAP_PLUGIN_METHOD(compositeHasMember, CAPPluginReturnPromise);
    CAP_PLUGIN_METHOD(compositeListMembers, CAPPluginReturnPromise);
    CAP_PLUGIN_METHOD(compositeEvictMember, CAPPluginReturnPromise);
    CAP_PLUGIN_METHOD(compositeWriteChunk, CAPPluginReturnPromise);
    CAP_PLUGIN_METHOD(compositeReadChunk, CAPPluginReturnPromise);
    CAP_PLUGIN_METHOD(compositeGetRanges, CAPPluginReturnPromise);
    CAP_PLUGIN_METHOD(compositeEvictChunk, CAPPluginReturnPromise);
    CAP_PLUGIN_METHOD(createVideoMemberStore, CAPPluginReturnPromise);
    CAP_PLUGIN_METHOD(destroyVideoMemberStore, CAPPluginReturnPromise);
    CAP_PLUGIN_METHOD(videoMemberNote, CAPPluginReturnPromise);
    CAP_PLUGIN_METHOD(videoMemberParentKey, CAPPluginReturnPromise);
    CAP_PLUGIN_METHOD(videoMemberId, CAPPluginReturnPromise);
    CAP_PLUGIN_METHOD(videoMemberRead, CAPPluginReturnPromise);
    CAP_PLUGIN_METHOD(videoMemberWrite, CAPPluginReturnPromise);
    CAP_PLUGIN_METHOD(videoMemberFetchThrough, CAPPluginReturnPromise);
    CAP_PLUGIN_METHOD(videoMemberSignUrl, CAPPluginReturnPromise);
    CAP_PLUGIN_METHOD(videoMemberInvalidateSignedUrl, CAPPluginReturnPromise);
    CAP_PLUGIN_METHOD(warmVideoSection, CAPPluginReturnPromise);
    CAP_PLUGIN_METHOD(createPlayer, CAPPluginReturnPromise);
    CAP_PLUGIN_METHOD(updatePlayerBounds, CAPPluginReturnPromise);
    CAP_PLUGIN_METHOD(playerPlay, CAPPluginReturnPromise);
    CAP_PLUGIN_METHOD(playerPause, CAPPluginReturnPromise);
    CAP_PLUGIN_METHOD(playerSeek, CAPPluginReturnPromise);
    CAP_PLUGIN_METHOD(playerSetFullscreen, CAPPluginReturnPromise);
    CAP_PLUGIN_METHOD(playerSetMuted, CAPPluginReturnPromise);
    CAP_PLUGIN_METHOD(playerSetVolume, CAPPluginReturnPromise);
    CAP_PLUGIN_METHOD(playerSetRate, CAPPluginReturnPromise);
    CAP_PLUGIN_METHOD(playerSetLoop, CAPPluginReturnPromise);
    CAP_PLUGIN_METHOD(destroyPlayer, CAPPluginReturnPromise);
    CAP_PLUGIN_METHOD(setPlayerTouchEnabled, CAPPluginReturnPromise);
)
