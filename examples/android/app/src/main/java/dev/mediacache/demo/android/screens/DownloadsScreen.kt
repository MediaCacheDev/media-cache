package dev.mediacache.demo.android.screens

import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Cancel
import androidx.compose.material.icons.filled.CloudDownload
import androidx.compose.material.icons.filled.Movie
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.Icon
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import dev.mediacache.CacheMetrics
import dev.mediacache.CacheStats
import dev.mediacache.DownloadPriority
import dev.mediacache.EventCallback
import dev.mediacache.MediaCache
import dev.mediacache.SubscribeOptions
import dev.mediacache.demo.android.DemoConfig
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import java.util.concurrent.atomic.AtomicBoolean

private data class DownloadItem(
    val cacheKey: String,
    val url: String,
    val label: String,
    val priority: DownloadPriority = DownloadPriority.NORMAL
)

// Structural events that change the list shape or aggregate stats. These get a
// single debounced snapshot reconcile - never the `downloadProgress` firehose,
// which is patched per-key straight from its rich payload (see below).
private val DOWNLOAD_STRUCTURAL_EVENTS = listOf(
    MediaCache.EventType.DOWNLOAD_STARTED,
    MediaCache.EventType.DOWNLOAD_COMPLETED,
    MediaCache.EventType.DOWNLOAD_FAILED,
    MediaCache.EventType.DOWNLOAD_CANCELLED,
    MediaCache.EventType.CACHE_STORED,
    MediaCache.EventType.CACHE_EVICTED,
    MediaCache.EventType.CACHE_INVALIDATED,
    MediaCache.EventType.CACHE_CLEARED,
)

@Composable
fun DownloadsScreen(cache: MediaCache) {
    val scope = rememberCoroutineScope()
    val downloadItems = remember {
        DemoConfig.IMAGE_URLS.mapIndexed { i, url ->
            DownloadItem(cacheKey = url, url = url, label = "Image ${i + 1}")
        }
    }
    val cachedBytesMap = remember { mutableStateMapOf<String, Long>() }
    val totalBytesMap = remember { mutableStateMapOf<String, Long>() }
    var stats by remember { mutableStateOf<CacheStats?>(null) }
    var metrics by remember { mutableStateOf<CacheMetrics?>(null) }
    var videoEnqueued by remember { mutableStateOf(false) }
    val refreshScheduled = remember { AtomicBoolean(false) }

    fun refresh() {
        downloadItems.forEach { item ->
            try { cachedBytesMap[item.cacheKey] = cache.cachedBytes(item.cacheKey) } catch (_: Exception) {}
        }
        try { cachedBytesMap[DemoConfig.VIDEO_URL] = cache.cachedBytes(DemoConfig.VIDEO_URL) } catch (_: Exception) {}
        try { stats = cache.stats() } catch (_: Exception) {}
        try { metrics = cache.metrics() } catch (_: Exception) {}
    }

    // Payload-driven, not snapshot-per-event:
    //  • `downloadProgress` patches the changed key's bytes straight from the
    //    rich event payload (`bytesReceived` / `totalBytes`) - zero round-trips.
    //  • Structural events schedule ONE debounced snapshot reconcile.
    DisposableEffect(Unit) {
        refresh()
        val structuralCb = object : EventCallback {
            override fun onEvent(type: Int, cacheKey: String, sizeBytes: Long, percent: Double) {
                if (refreshScheduled.compareAndSet(false, true)) {
                    scope.launch {
                        delay(120)
                        refreshScheduled.set(false)
                        refresh()
                    }
                }
            }
        }
        val ids = DOWNLOAD_STRUCTURAL_EVENTS.map { cache.on(it, structuralCb) }
        // Hot path: rich cache-level subscription carries bytesReceived/totalBytes.
        val progressUnsub = cache.on(MediaCache.EventType.DOWNLOAD_PROGRESS, SubscribeOptions()) { event ->
            if (event.cacheKey.isEmpty()) return@on
            cachedBytesMap[event.cacheKey] = if (event.bytesReceived > 0) event.bytesReceived else event.sizeBytes
            if (event.totalBytes > 0) totalBytesMap[event.cacheKey] = event.totalBytes
        }
        onDispose {
            ids.forEach { cache.removeEventListener(it) }
            progressUnsub()
        }
    }

    LazyColumn(
        modifier = Modifier.fillMaxSize().padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp)
    ) {
        item {
            Text("Download Queue", style = MaterialTheme.typography.headlineMedium)
            Text(
                "Enqueue, monitor, and cancel background downloads",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant
            )
            Spacer(Modifier.height(8.dp))
        }

        item {
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Button(onClick = {
                    downloadItems.forEach { item ->
                        cache.enqueueDownload(
                            cacheKey = item.cacheKey,
                            url = item.url,
                            priority = DownloadPriority.NORMAL
                        )
                    }
                }) {
                    Icon(Icons.Default.CloudDownload, contentDescription = null)
                    Spacer(Modifier.width(6.dp))
                    Text("Enqueue All Images")
                }

                OutlinedButton(
                    onClick = {
                        cache.cancelAllDownloads()
                    },
                    colors = ButtonDefaults.outlinedButtonColors(
                        contentColor = MaterialTheme.colorScheme.error
                    )
                ) {
                    Icon(Icons.Default.Cancel, contentDescription = null)
                    Spacer(Modifier.width(6.dp))
                    Text("Cancel All")
                }
            }
        }

        item {
            Button(onClick = {
                cache.enqueueDownload(
                    cacheKey = DemoConfig.VIDEO_URL,
                    url = DemoConfig.VIDEO_URL,
                    priority = DownloadPriority.LOW
                )
                videoEnqueued = true
            }) {
                Icon(Icons.Default.Movie, contentDescription = null)
                Spacer(Modifier.width(6.dp))
                Text("Prefetch Video (LOW priority)")
            }
        }

        items(downloadItems, key = { it.cacheKey }) { item ->
            val cached = cachedBytesMap[item.cacheKey] ?: 0L
            DownloadItemCard(
                label = item.label,
                url = item.url,
                cachedBytes = cached,
                totalBytes = totalBytesMap[item.cacheKey] ?: 0L
            )
        }

        val videoCached = cachedBytesMap[DemoConfig.VIDEO_URL] ?: 0L
        if (videoCached > 0 || videoEnqueued) {
            item {
                DownloadItemCard(
                    label = "Big Buck Bunny (Video)",
                    url = DemoConfig.VIDEO_URL,
                    cachedBytes = videoCached,
                    totalBytes = totalBytesMap[DemoConfig.VIDEO_URL] ?: 0L
                )
            }
        }

        item {
            stats?.let { s ->
                Card(
                    Modifier.fillMaxWidth(),
                    colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.secondaryContainer)
                ) {
                    Column(Modifier.padding(16.dp)) {
                        Text("Download Stats", style = MaterialTheme.typography.titleMedium)
                        Spacer(Modifier.height(8.dp))
                        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                            Text("Active Downloads")
                            Text(s.activeDownloads.toString(), fontFamily = FontFamily.Monospace)
                        }
                        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                            Text("Queued Downloads")
                            Text(s.queuedDownloads.toString(), fontFamily = FontFamily.Monospace)
                        }
                        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                            Text("Total Cached")
                            Text(formatBytes(s.totalSizeBytes), fontFamily = FontFamily.Monospace)
                        }
                        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                            Text("Entries")
                            Text(s.entryCount.toString(), fontFamily = FontFamily.Monospace)
                        }
                    }
                }
            }
        }

        item {
            metrics?.let { m ->
                Card(
                    Modifier.fillMaxWidth(),
                    colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.tertiaryContainer)
                ) {
                    Column(Modifier.padding(16.dp)) {
                        Text("Transfer Metrics", style = MaterialTheme.typography.titleMedium)
                        Spacer(Modifier.height(8.dp))
                        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                            Text("Bytes Downloaded")
                            Text(formatBytes(m.totalBytesDownloaded), fontFamily = FontFamily.Monospace)
                        }
                        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                            Text("Completed Downloads")
                            Text(m.completedDownloads.toString(), fontFamily = FontFamily.Monospace)
                        }
                        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                            Text("Failed Downloads")
                            Text(m.failedDownloads.toString(), fontFamily = FontFamily.Monospace)
                        }
                        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                            Text("Avg Network Latency")
                            Text("${"%.0f".format(m.avgNetworkLatencyMs)}ms", fontFamily = FontFamily.Monospace)
                        }
                    }
                }
            }
        }

        item {
            OutlinedButton(onClick = {
                try { stats = cache.stats() } catch (_: Exception) {}
                try { metrics = cache.metrics() } catch (_: Exception) {}
            }) {
                Text("Refresh Stats")
            }
        }

        item { Spacer(Modifier.height(80.dp)) }
    }
}

@Composable
private fun DownloadItemCard(label: String, url: String, cachedBytes: Long, totalBytes: Long = 0L) {
    // Determinate fraction from the payload when the total is known; otherwise
    // fall back to "has bytes → full bar" so an unknown-length stream still reads.
    val fraction = when {
        totalBytes > 0 -> (cachedBytes.toFloat() / totalBytes.toFloat()).coerceIn(0f, 1f)
        cachedBytes > 0 -> 1f
        else -> 0f
    }
    val animatedProgress by animateFloatAsState(
        targetValue = fraction,
        label = "progress"
    )

    Card(
        modifier = Modifier.fillMaxWidth(),
        colors = CardDefaults.cardColors(
            containerColor = if (cachedBytes > 0)
                MaterialTheme.colorScheme.primaryContainer.copy(alpha = 0.2f)
            else
                MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.5f)
        )
    ) {
        Column(Modifier.padding(12.dp)) {
            Row(
                Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween
            ) {
                Text(label, style = MaterialTheme.typography.titleSmall)
                Text(
                    if (totalBytes > 0)
                        "${formatBytes(cachedBytes)} / ${formatBytes(totalBytes)}"
                    else
                        formatBytes(cachedBytes),
                    style = MaterialTheme.typography.bodySmall.copy(fontFamily = FontFamily.Monospace),
                    color = MaterialTheme.colorScheme.primary
                )
            }
            Text(
                url,
                style = MaterialTheme.typography.bodySmall,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                color = MaterialTheme.colorScheme.onSurfaceVariant
            )
            Spacer(Modifier.height(6.dp))
            LinearProgressIndicator(
                progress = animatedProgress,
                modifier = Modifier.fillMaxWidth(),
            )
        }
    }
}
