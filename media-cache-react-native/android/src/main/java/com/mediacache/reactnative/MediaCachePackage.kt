package com.mediacache.reactnative

import androidx.media3.common.util.UnstableApi
import com.facebook.react.TurboReactPackage
import com.facebook.react.bridge.NativeModule
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.module.model.ReactModuleInfo
import com.facebook.react.module.model.ReactModuleInfoProvider
import com.facebook.react.uimanager.ViewManager
import com.mediacache.reactnative.video.CachedVideoViewManager

class MediaCachePackage : TurboReactPackage() {
    override fun getModule(name: String, reactContext: ReactApplicationContext): NativeModule? {
        return if (name == MediaCacheModule.NAME) {
            MediaCacheModule(reactContext)
        } else null
    }

    override fun getReactModuleInfoProvider(): ReactModuleInfoProvider {
        return ReactModuleInfoProvider {
            mapOf(
                MediaCacheModule.NAME to ReactModuleInfo(
                    MediaCacheModule.NAME,
                    MediaCacheModule::class.java.name,
                    false,
                    false,
                    false,
                    BuildConfig.IS_NEW_ARCHITECTURE_ENABLED,
                )
            )
        }
    }

    @OptIn(UnstableApi::class)
    override fun createViewManagers(reactContext: ReactApplicationContext): List<ViewManager<*, *>> {
        return listOf(CachedVideoViewManager())
    }
}
