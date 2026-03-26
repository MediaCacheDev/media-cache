package com.mediacache.cached_video_player

import android.content.Context
import androidx.annotation.NonNull
import androidx.media3.common.util.UnstableApi
import io.flutter.embedding.engine.plugins.FlutterPlugin
import io.flutter.plugin.common.EventChannel
import io.flutter.plugin.common.MethodCall
import io.flutter.plugin.common.MethodChannel
import io.flutter.view.TextureRegistry

@UnstableApi
class CachedVideoPlayerPlugin : FlutterPlugin, MethodChannel.MethodCallHandler {
    private lateinit var methodChannel: MethodChannel
    private lateinit var eventChannel: EventChannel
    private lateinit var context: Context
    private lateinit var textureRegistry: TextureRegistry

    private val players = mutableMapOf<Int, CachedVideoPlayer>()
    private var nextPlayerId = 1
    private var eventSink: EventChannel.EventSink? = null

    override fun onAttachedToEngine(@NonNull binding: FlutterPlugin.FlutterPluginBinding) {
        context = binding.applicationContext
        textureRegistry = binding.textureRegistry

        methodChannel = MethodChannel(binding.binaryMessenger, "cached_video_player")
        methodChannel.setMethodCallHandler(this)

        eventChannel = EventChannel(binding.binaryMessenger, "cached_video_player/events")
        eventChannel.setStreamHandler(object : EventChannel.StreamHandler {
            override fun onListen(arguments: Any?, events: EventChannel.EventSink?) {
                eventSink = events
            }
            override fun onCancel(arguments: Any?) {
                eventSink = null
            }
        })
    }

    override fun onDetachedFromEngine(@NonNull binding: FlutterPlugin.FlutterPluginBinding) {
        methodChannel.setMethodCallHandler(null)
        eventChannel.setStreamHandler(null)
        players.values.forEach { it.dispose() }
        players.clear()
    }

    override fun onMethodCall(call: MethodCall, result: MethodChannel.Result) {
        when (call.method) {
            "create" -> handleCreate(call, result)
            "play" -> handleCommand(call, result) { it.play() }
            "pause" -> handleCommand(call, result) { it.pause() }
            "seekTo" -> {
                val playerId = call.argument<Int>("playerId") ?: return result.error("INVALID", "Missing playerId", null)
                val player = players[playerId] ?: return result.error("NOT_FOUND", "Player not found", null)
                val positionMs = call.argument<Int>("positionMs")?.toLong() ?: 0L
                player.seekTo(positionMs)
                result.success(null)
            }
            "dispose" -> {
                val playerId = call.argument<Int>("playerId") ?: return result.error("INVALID", "Missing playerId", null)
                players.remove(playerId)?.dispose()
                result.success(null)
            }
            else -> result.notImplemented()
        }
    }

    private fun handleCreate(call: MethodCall, result: MethodChannel.Result) {
        val url = call.argument<String>("url") ?: return result.error("INVALID", "Missing url", null)
        val cacheKey = call.argument<String>("cacheKey") ?: url
        val cachePtr = call.argument<Number>("cachePtr")?.toLong() ?: return result.error("INVALID", "Missing cachePtr", null)
        val prefetchStrategy = call.argument<Int>("prefetchStrategy") ?: 0

        val playerId = nextPlayerId++
        val surfaceProducer = textureRegistry.createSurfaceProducer()

        val player = CachedVideoPlayer(
            context = context,
            surfaceProducer = surfaceProducer,
            cachePtr = cachePtr,
            url = url,
            cacheKey = cacheKey,
            prefetchStrategy = prefetchStrategy,
            eventSink = { event ->
                val eventWithId = event.toMutableMap()
                eventWithId["playerId"] = playerId
                android.os.Handler(android.os.Looper.getMainLooper()).post {
                    eventSink?.success(eventWithId)
                }
            }
        )

        players[playerId] = player
        player.initialize()

        val info = player.getInitialInfo()
        result.success(mapOf(
            "playerId" to playerId,
            "textureId" to player.textureId,
            "durationMs" to (info["durationMs"] ?: 0),
            "width" to (info["width"] ?: 0),
            "height" to (info["height"] ?: 0),
        ))
    }

    private fun handleCommand(call: MethodCall, result: MethodChannel.Result, action: (CachedVideoPlayer) -> Unit) {
        val playerId = call.argument<Int>("playerId") ?: return result.error("INVALID", "Missing playerId", null)
        val player = players[playerId] ?: return result.error("NOT_FOUND", "Player not found", null)
        action(player)
        result.success(null)
    }
}
