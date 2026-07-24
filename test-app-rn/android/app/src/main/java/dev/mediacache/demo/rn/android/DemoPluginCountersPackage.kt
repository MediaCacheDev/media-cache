package dev.mediacache.demo.rn.android

import android.view.View
import com.facebook.react.ReactPackage
import com.facebook.react.bridge.NativeModule
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.uimanager.ReactShadowNode
import com.facebook.react.uimanager.ViewManager

/**
 * Registers [DemoPluginCountersModule] with React Native's module
 * registry. Wired into [MainApplication.getPackages] so the JS side can
 * `NativeModules.DemoPluginCounters.*` without autolinking a separate
 * npm package.
 */
class DemoPluginCountersPackage : ReactPackage {
    override fun createNativeModules(reactContext: ReactApplicationContext): List<NativeModule> =
        listOf(DemoPluginCountersModule(reactContext))

    override fun createViewManagers(
        reactContext: ReactApplicationContext
    ): List<ViewManager<out View, out ReactShadowNode<*>>> = emptyList()
}
