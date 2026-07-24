package dev.mediacache

import org.junit.Assert.*
import org.junit.Test

/**
 * Tests ConnectivityBridge construction and lifecycle safety.
 * NativeBridge cannot be loaded in JVM tests, so we only test
 * the guard logic and constructors here. Full integration tests
 * (with Robolectric ConnectivityManager + real NativeBridge) are
 * in the androidTest (instrumented) suite.
 */
class ConnectivityBridgeTest {

    @Test
    fun `bridge with zero observerPtr skips registration`() {
        val bridge = ConnectivityBridge(0L)
        assertNotNull(bridge)
    }

    @Test
    fun `bridge construction with nonzero ptr does not crash`() {
        val bridge = ConnectivityBridge(42L)
        assertNotNull(bridge)
    }

    @Test
    fun `stop on unstarted bridge is safe`() {
        val bridge = ConnectivityBridge(0L)
        bridge.stop()
    }

    @Test
    fun `double stop is safe`() {
        val bridge = ConnectivityBridge(0L)
        bridge.stop()
        bridge.stop()
    }
}
