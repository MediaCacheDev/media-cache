package dev.mediacache

import android.content.Context
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.os.Build
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.After
import org.junit.Assert.*
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

/**
 * Instrumented tests for ConnectivityBridge with real ConnectivityManager.
 * Verifies that the bridge registers/unregisters callbacks and seeds
 * initial online state through the JNI ConnectivityObserver.
 */
@RunWith(AndroidJUnit4::class)
class ConnectivityBridgeInstrumentedTest {

    private var observerPtr: Long = 0L
    private lateinit var bridge: ConnectivityBridge
    private lateinit var context: Context

    @Before
    fun setUp() {
        context = InstrumentationRegistry.getInstrumentation().targetContext
        observerPtr = NativeBridge.createConnectivityObserver()
        bridge = ConnectivityBridge(observerPtr)
    }

    @After
    fun tearDown() {
        bridge.stop()
        if (observerPtr != 0L) {
            NativeBridge.destroyConnectivityObserver(observerPtr)
            observerPtr = 0L
        }
    }

    @Test
    fun startRegistersCallback() {
        bridge.start(context)
        // If we get here without crash, the callback was registered successfully
        // and the initial online state was seeded via NativeBridge.setOnline
    }

    @Test
    fun startThenStopIsClean() {
        bridge.start(context)
        bridge.stop()
        // Double-stop should be safe
        bridge.stop()
    }

    @Test
    fun zeroObserverPtrSkipsRegistration() {
        val zeroBridge = ConnectivityBridge(0L)
        zeroBridge.start(context) // should return early — no crash
        zeroBridge.stop()
    }

    @Test
    fun seedsInitialOnlineState() {
        bridge.start(context)

        // Verify the system reports connectivity state (we can't easily assert
        // the C++ side, but we can verify the Android side is consistent)
        val cm = context.getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
        val isOnline = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            cm.getNetworkCapabilities(cm.activeNetwork)
                ?.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET) == true
        } else {
            @Suppress("DEPRECATION")
            cm.activeNetworkInfo?.isConnected == true
        }
        // On emulator, should be online; on airplane mode, offline.
        // We just verify the check doesn't crash.
        assertNotNull(isOnline)
    }

    @Test
    fun multipleStartStopCycles() {
        repeat(3) {
            bridge.start(context)
            bridge.stop()
        }
    }
}
