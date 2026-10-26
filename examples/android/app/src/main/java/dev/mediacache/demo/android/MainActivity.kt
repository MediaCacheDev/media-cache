package dev.mediacache.demo.android

import android.os.Build
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.padding
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Download
import androidx.compose.material.icons.filled.Notifications
import androidx.compose.material.icons.filled.PlayCircle
import androidx.compose.material.icons.filled.Storage
import androidx.compose.material.icons.filled.SwapVert
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.NavigationBar
import androidx.compose.material3.NavigationBarItem
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.dynamicDarkColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.navigation.compose.NavHost
import androidx.navigation.compose.composable
import androidx.navigation.compose.currentBackStackEntryAsState
import androidx.navigation.compose.rememberNavController
import dev.mediacache.CacheConfig
import dev.mediacache.LogLevel
import dev.mediacache.MediaCache
import dev.mediacache.demo.android.screens.AlphaVideoScreen
import dev.mediacache.demo.android.screens.BasicCacheScreen
import dev.mediacache.demo.android.screens.DownloadsScreen
import dev.mediacache.demo.android.screens.EventsScreen
import dev.mediacache.demo.android.screens.StrategiesScreen
import dev.mediacache.demo.android.screens.VideoStreamingScreen

/**
 * Media shown by the demo screens (Basic Cache, Strategies, Events, Downloads).
 *
 * Served by the local test-server through the same catalog the automated ops use
 * (`make fixtures`), so the demo works offline and depends on no third party.
 */
object DemoConfig {
    /** ~30 s, ~5 MB: long enough that download progress is watchable. */
    val VIDEO_URL = VideoSourceCatalog.mediaUrl("testvideo-long.mp4")

    /** Five visibly different frames - the galleries show them side by side. */
    val IMAGE_URLS = (1..5).map { VideoSourceCatalog.mediaUrl("images/photo_0$it.jpg") }
}

private val PHOTO_REGEX = Regex("""/media/images/photo_0*(\d+)\.jpg""")

fun urlDisplayName(url: String): String {
    PHOTO_REGEX.find(url)?.let { return "Photo ${it.groupValues[1]} (400\u00D7300)" }
    url.substringAfter("/media/", "").takeIf { it.isNotEmpty() }?.let { return it }
    val path = url.removePrefix("https://").removePrefix("http://")
    return if (path.length > 45) "\u2026${path.takeLast(43)}" else path
}

private data class Tab(val route: String, val icon: ImageVector, val label: String)

class MainActivity : ComponentActivity() {
    private var cache: MediaCache? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        cache = MediaCache(CacheConfig(
            basePath = cacheDir.resolve("mediacache").absolutePath,
            maxSizeBytes = 100L * 1024 * 1024,
            logLevel = LogLevel.DEBUG,
        ))
        val cacheInstance = cache!!
        setContent {
            val colorScheme = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                dynamicDarkColorScheme(this)
            } else {
                darkColorScheme()
            }
            MaterialTheme(colorScheme = colorScheme) {
                DemoApp(cacheInstance)
            }
        }
    }

    override fun onDestroy() {
        cache?.destroy()
        super.onDestroy()
    }
}

@Composable
fun DemoApp(cache: MediaCache) {
    val navController = rememberNavController()
    val tabs = remember {
        listOf(
            Tab("cache", Icons.Default.Storage, "Cache"),
            Tab("strategies", Icons.Default.SwapVert, "Strategies"),
            Tab("downloads", Icons.Default.Download, "Downloads"),
            Tab("events", Icons.Default.Notifications, "Events"),
            Tab("video", Icons.Default.PlayCircle, "Video"),
            Tab("alpha", Icons.Default.PlayCircle, "Alpha"),
        )
    }

    Scaffold(
        bottomBar = {
            val entry by navController.currentBackStackEntryAsState()
            val current = entry?.destination?.route
            NavigationBar {
                tabs.forEach { tab ->
                    NavigationBarItem(
                        icon = { Icon(tab.icon, contentDescription = tab.label) },
                        label = { Text(tab.label) },
                        selected = current == tab.route,
                        onClick = {
                            navController.navigate(tab.route) {
                                launchSingleTop = true
                                popUpTo(navController.graph.startDestinationId) { saveState = true }
                                restoreState = true
                            }
                        }
                    )
                }
            }
        }
    ) { padding ->
        NavHost(navController, startDestination = "cache", Modifier.padding(padding)) {
            composable("cache") { BasicCacheScreen(cache) }
            composable("strategies") { StrategiesScreen(cache) }
            composable("downloads") { DownloadsScreen(cache) }
            composable("events") { EventsScreen(cache) }
            composable("video") { VideoStreamingScreen(cache) }
            composable("alpha") { AlphaVideoScreen(cache) }
        }
    }
}
