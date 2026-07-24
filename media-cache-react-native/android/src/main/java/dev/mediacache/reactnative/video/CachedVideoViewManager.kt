package dev.mediacache.reactnative.video

import androidx.media3.common.util.UnstableApi
import com.facebook.react.bridge.ReadableArray
import com.facebook.react.bridge.ReadableMap
import com.facebook.react.common.MapBuilder
import com.facebook.react.uimanager.SimpleViewManager
import com.facebook.react.uimanager.ThemedReactContext
import com.facebook.react.uimanager.annotations.ReactProp

@UnstableApi
class CachedVideoViewManager : SimpleViewManager<CachedVideoView>() {

    override fun getName() = "CachedVideoView"

    override fun createViewInstance(reactContext: ThemedReactContext): CachedVideoView {
        return CachedVideoView(reactContext)
    }

    @ReactProp(name = "cacheInstanceId")
    fun setCacheInstanceId(view: CachedVideoView, id: Int) {
        view.setCacheInstanceId(id)
    }

    @ReactProp(name = "playbackMode")
    fun setPlaybackMode(view: CachedVideoView, mode: String?) {
        view.setPlaybackMode(mode ?: "stream")
    }

    @ReactProp(name = "source")
    fun setSource(view: CachedVideoView, source: ReadableMap?) {
        source ?: return
        val key = source.getString("key") ?: return
        val url = source.getString("url") ?: return
        val strategy = source.getString("downloadMode") ?: "progressive"
        val cacheStrategy = source.getString("cacheStrategy") ?: "cache-first"
        // Optional full per-request option bundle (JSON) + eviction granularity,
        // threaded through to the streamed entry's cache session.
        val streamOptionsJson = if (source.hasKey("streamOptionsJson"))
            source.getString("streamOptionsJson") else null
        val evictionGranularity = if (source.hasKey("evictionGranularity"))
            source.getString("evictionGranularity") else null
        // Explicit adaptive-format override — wins over URL-extension sniffing so
        // signed / extensionless manifest URLs still route through VideoMemberStore.
        val format = if (source.hasKey("format")) source.getString("format") else null
        view.setSource(key, url, strategy, cacheStrategy, streamOptionsJson, evictionGranularity, format)
    }

    @ReactProp(name = "paused")
    fun setPaused(view: CachedVideoView, paused: Boolean) {
        view.setPaused(paused)
    }

    @ReactProp(name = "controls")
    fun setControls(view: CachedVideoView, controls: Boolean) {
        view.setControls(controls)
    }

    @ReactProp(name = "resizeMode")
    fun setResizeMode(view: CachedVideoView, mode: String?) {
        view.setResizeMode(mode ?: "contain")
    }

    @ReactProp(name = "muted")
    fun setMuted(view: CachedVideoView, muted: Boolean) {
        view.setMuted(muted)
    }

    @ReactProp(name = "loop")
    fun setLoop(view: CachedVideoView, loop: Boolean) {
        view.setLoopMode(loop)
    }

    @ReactProp(name = "volume", defaultFloat = 1.0f)
    fun setVolume(view: CachedVideoView, volume: Float) {
        view.setVideoVolume(volume)
    }

    @ReactProp(name = "rate", defaultFloat = 1.0f)
    fun setRate(view: CachedVideoView, rate: Float) {
        view.setPlaybackRate(rate)
    }

    @ReactProp(name = "reportCacheProgress")
    fun setReportCacheProgress(view: CachedVideoView, report: Boolean) {
        view.setReportCacheProgress(report)
    }

    override fun getCommandsMap(): Map<String, Int> = mapOf("seekTo" to 1)

    override fun receiveCommand(view: CachedVideoView, commandId: String, args: ReadableArray?) {
        when (commandId) {
            "seekTo" -> {
                val seconds = args?.getDouble(0) ?: 0.0
                view.seekTo((seconds * 1000).toLong())
            }
        }
    }

    override fun getExportedCustomDirectEventTypeConstants(): Map<String, Any>? {
        return MapBuilder.builder<String, Any>()
            .put("onLoad", MapBuilder.of("registrationName", "onLoad"))
            .put("onProgress", MapBuilder.of("registrationName", "onProgress"))
            .put("onCacheProgress", MapBuilder.of("registrationName", "onCacheProgress"))
            .put("onEnd", MapBuilder.of("registrationName", "onEnd"))
            .put("onPlaybackStateChanged", MapBuilder.of("registrationName", "onPlaybackStateChanged"))
            .build()
    }

    override fun onDropViewInstance(view: CachedVideoView) {
        view.tearDown()
        super.onDropViewInstance(view)
    }
}
