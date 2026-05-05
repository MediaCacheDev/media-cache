package com.mediacache.demo.android.screens

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.CloudDownload
import androidx.compose.material.icons.filled.Delete
import androidx.compose.material.icons.filled.PlayArrow
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.mediacache.CacheMetrics
import com.mediacache.MediaCache
import com.mediacache.demo.android.DemoConfig
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

private enum class EventType { HIT, MISS, DOWNLOAD, ERROR, CLEAR, FETCH }

private data class CacheEvent(
    val id: Long = System.nanoTime(),
    val timestamp: Long = System.currentTimeMillis(),
    val type: EventType,
    val key: String = "",
    val detail: String = "",
    val sizeBytes: Long = 0
)

@Composable
fun EventsScreen(cache: MediaCache) {
    val scope = rememberCoroutineScope()
    val events = remember { mutableStateListOf<CacheEvent>() }
    val listState = rememberLazyListState()
    var monitoring by remember { mutableStateOf(true) }
    var lastMetrics by remember { mutableStateOf<CacheMetrics?>(null) }
    val timeFormat = remember { SimpleDateFormat("HH:mm:ss.SSS", Locale.US) }

    DisposableEffect(Unit) {
        onDispose { monitoring = false }
    }

    LaunchedEffect(monitoring) {
        if (!monitoring) return@LaunchedEffect
        try { lastMetrics = cache.metrics() } catch (_: Exception) {}

        while (monitoring) {
            delay(500)
            try {
                val current = cache.metrics()
                val prev = lastMetrics
                if (prev != null) {
                    val newHits = current.cacheHits - prev.cacheHits
                    val newMisses = current.cacheMisses - prev.cacheMisses
                    val newCompleted = current.completedDownloads - prev.completedDownloads
                    val newErrors = current.totalErrors - prev.totalErrors
                    val newFailed = current.failedDownloads - prev.failedDownloads
                    val byteDelta = current.totalBytesDownloaded - prev.totalBytesDownloaded

                    repeat(newHits.toInt().coerceAtLeast(0)) {
                        events.add(0, CacheEvent(type = EventType.HIT, detail = "Cache hit", sizeBytes = byteDelta / newHits.coerceAtLeast(1)))
                    }
                    repeat(newMisses.toInt().coerceAtLeast(0)) {
                        events.add(0, CacheEvent(type = EventType.MISS, detail = "Cache miss → network fetch"))
                    }
                    repeat(newCompleted.coerceAtLeast(0)) {
                        events.add(0, CacheEvent(type = EventType.DOWNLOAD, detail = "Download completed", sizeBytes = byteDelta / newCompleted.coerceAtLeast(1).toLong()))
                    }
                    repeat(newErrors.toInt().coerceAtLeast(0)) {
                        events.add(0, CacheEvent(type = EventType.ERROR, detail = "Error occurred"))
                    }
                    repeat(newFailed.toInt().coerceAtLeast(0)) {
                        events.add(0, CacheEvent(type = EventType.ERROR, detail = "Download failed"))
                    }
                }
                lastMetrics = current
            } catch (_: Exception) {}
        }
    }

    LazyColumn(
        state = listState,
        modifier = Modifier.fillMaxSize().padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp)
    ) {
        item {
            Text("Live Events", style = MaterialTheme.typography.headlineMedium)
            Text(
                "Metrics-driven event stream — trigger operations to see events",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant
            )
            Spacer(Modifier.height(8.dp))
        }

        item {
            Card(
                Modifier.fillMaxWidth(),
                colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.secondaryContainer)
            ) {
                Row(
                    Modifier.padding(16.dp).fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    Column {
                        Text("Events: ${events.size}", style = MaterialTheme.typography.titleMedium)
                        lastMetrics?.let { m ->
                            Text(
                                "Hits: ${m.cacheHits}  Misses: ${m.cacheMisses}  Downloads: ${m.completedDownloads}",
                                style = MaterialTheme.typography.bodySmall
                            )
                        }
                    }
                    Box(
                        Modifier.size(12.dp).clip(CircleShape).background(
                            if (monitoring) Color(0xFF4CAF50) else Color(0xFF9E9E9E)
                        )
                    )
                }
            }
        }

        item {
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Button(onClick = {
                    scope.launch {
                        events.add(0, CacheEvent(type = EventType.FETCH, detail = "Fetching all images..."))
                        DemoConfig.IMAGE_URLS.forEach { url ->
                            try { cache.get(url).await() } catch (_: Exception) {}
                        }
                    }
                }) {
                    Icon(Icons.Default.PlayArrow, contentDescription = null)
                    Spacer(Modifier.width(6.dp))
                    Text("Trigger Fetches")
                }

                Button(onClick = {
                    DemoConfig.IMAGE_URLS.forEach { url ->
                        cache.enqueueDownload(key = url, url = url)
                    }
                    events.add(0, CacheEvent(type = EventType.DOWNLOAD, detail = "Enqueued ${DemoConfig.IMAGE_URLS.size} downloads"))
                }) {
                    Icon(Icons.Default.CloudDownload, contentDescription = null)
                    Spacer(Modifier.width(6.dp))
                    Text("Enqueue Downloads")
                }
            }
        }

        item {
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                OutlinedButton(onClick = { events.clear() }) {
                    Icon(Icons.Default.Delete, contentDescription = null)
                    Spacer(Modifier.width(6.dp))
                    Text("Clear Log")
                }

                OutlinedButton(
                    onClick = {
                        cache.clear()
                        events.add(0, CacheEvent(type = EventType.CLEAR, detail = "Cache cleared"))
                    },
                    colors = ButtonDefaults.outlinedButtonColors(contentColor = MaterialTheme.colorScheme.error)
                ) {
                    Text("Clear Cache")
                }

                OutlinedButton(onClick = {
                    cache.resetMetrics()
                    lastMetrics = null
                    events.add(0, CacheEvent(type = EventType.CLEAR, detail = "Metrics reset"))
                }) {
                    Text("Reset Metrics")
                }
            }
        }

        if (events.isNotEmpty()) {
            item {
                Spacer(Modifier.height(4.dp))
                Text("Event Log", style = MaterialTheme.typography.titleMedium)
            }
        }

        items(events, key = { it.id }) { event ->
            EventCard(event, timeFormat)
        }

        item { Spacer(Modifier.height(80.dp)) }
    }
}

@Composable
private fun EventCard(event: CacheEvent, timeFormat: SimpleDateFormat) {
    val (bgColor, accentColor) = when (event.type) {
        EventType.HIT -> MaterialTheme.colorScheme.primaryContainer.copy(alpha = 0.3f) to Color(0xFF4CAF50)
        EventType.MISS -> MaterialTheme.colorScheme.tertiaryContainer.copy(alpha = 0.3f) to Color(0xFFFF9800)
        EventType.DOWNLOAD -> MaterialTheme.colorScheme.secondaryContainer.copy(alpha = 0.3f) to Color(0xFF2196F3)
        EventType.ERROR -> MaterialTheme.colorScheme.errorContainer.copy(alpha = 0.4f) to Color(0xFFF44336)
        EventType.CLEAR -> MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.5f) to Color(0xFF9E9E9E)
        EventType.FETCH -> MaterialTheme.colorScheme.tertiaryContainer.copy(alpha = 0.2f) to Color(0xFF03A9F4)
    }

    Card(
        Modifier.fillMaxWidth(),
        colors = CardDefaults.cardColors(containerColor = bgColor)
    ) {
        Row(
            Modifier.padding(10.dp),
            verticalAlignment = Alignment.CenterVertically
        ) {
            Box(Modifier.size(10.dp).clip(CircleShape).background(accentColor))
            Spacer(Modifier.width(10.dp))
            Column(Modifier.weight(1f)) {
                Row(
                    Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween
                ) {
                    Text(
                        event.type.name,
                        style = MaterialTheme.typography.labelMedium.copy(fontFamily = FontFamily.Monospace),
                        color = accentColor
                    )
                    Text(
                        timeFormat.format(Date(event.timestamp)),
                        style = MaterialTheme.typography.labelSmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant
                    )
                }
                Text(
                    event.detail,
                    style = MaterialTheme.typography.bodySmall,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis
                )
                if (event.key.isNotEmpty()) {
                    Text(
                        event.key.take(50),
                        style = MaterialTheme.typography.bodySmall.copy(fontFamily = FontFamily.Monospace),
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        color = MaterialTheme.colorScheme.onSurfaceVariant
                    )
                }
                if (event.sizeBytes > 0) {
                    Text(
                        formatBytes(event.sizeBytes),
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant
                    )
                }
            }
        }
    }
}
