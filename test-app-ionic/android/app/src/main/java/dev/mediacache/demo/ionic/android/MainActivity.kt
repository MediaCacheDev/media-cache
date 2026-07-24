package dev.mediacache.demo.ionic.android

import android.os.Bundle
import com.getcapacitor.BridgeActivity

class MainActivity : BridgeActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        // Must register custom Capacitor plugin classes BEFORE super.onCreate()
        // so the bridge discovers them during web-view initialisation.
        registerPlugin(DemoPluginCountersPlugin::class.java)
        super.onCreate(savedInstanceState)
    }
}
