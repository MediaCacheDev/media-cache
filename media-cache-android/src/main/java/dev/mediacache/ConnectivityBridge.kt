package dev.mediacache

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.os.Build

/**
 * Bridges Android connectivity state to the native ConnectivityObserver so the
 * retry engine can wait for reconnection before retrying failed downloads.
 */
class ConnectivityBridge(private val observerPtr: Long) {
    private var connectivityManager: ConnectivityManager? = null
    private var networkCallback: ConnectivityManager.NetworkCallback? = null

    fun start(context: Context) {
        if (observerPtr == 0L) return
        val cm = context.getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
        connectivityManager = cm

        // Seed initial state
        val isOnline = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            cm.getNetworkCapabilities(cm.activeNetwork)
                ?.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET) == true
        } else {
            @Suppress("DEPRECATION")
            cm.activeNetworkInfo?.isConnected == true
        }
        NativeBridge.setOnline(observerPtr, isOnline)

        val cb = object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) {
                NativeBridge.setOnline(observerPtr, true)
            }

            override fun onLost(network: Network) {
                NativeBridge.setOnline(observerPtr, false)
            }
        }
        networkCallback = cb
        cm.registerDefaultNetworkCallback(cb)
    }

    fun stop() {
        networkCallback?.let { cb ->
            connectivityManager?.unregisterNetworkCallback(cb)
        }
        networkCallback = null
        connectivityManager = null
    }
}
