package com.mediacache.flutter_media_cache

import android.util.Log
import io.flutter.embedding.engine.plugins.FlutterPlugin

class FlutterMediaCachePlugin : FlutterPlugin {

    override fun onAttachedToEngine(binding: FlutterPlugin.FlutterPluginBinding) {
        Log.i(TAG, "Registering OkHttp executor with native layer")
        nativeRegisterHttpExecutor(OkHttpExecutor())
    }

    override fun onDetachedFromEngine(binding: FlutterPlugin.FlutterPluginBinding) {}

    companion object {
        private const val TAG = "FlutterMediaCache"

        init {
            System.loadLibrary("mediacache")
        }

        @JvmStatic
        private external fun nativeRegisterHttpExecutor(executor: Any)
    }
}
