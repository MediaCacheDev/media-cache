package dev.mediacache.demo.android.screens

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
import androidx.compose.material.icons.filled.Pause
import androidx.compose.material.icons.filled.PlayCircle
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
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
import dev.mediacache.CacheMetrics
import dev.mediacache.EventCallback
import dev.mediacache.MediaCache
import dev.mediacache.demo.android.DemoConfig
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.concurrent.atomic.AtomicBoolean

private data class CacheEvent(
    val id: Long = System.nanoTime(),
    val timestamp: Long = System.currentTimeMillis(),
    val type: Int,
    val label: String,
    val color: Color,
    val cacheKey: String = "",
    val sizeBytes: Long = 0,
    val percent: Double = 0.0,
)

// Every event type the C++ core can emit, mapped to a label + accent colour.
private val ALL_EVENT_TYPES = listOf(
    MediaCache.EventType.MEDIA_REQUESTED,
    MediaCache.EventType.DOWNLOAD_STARTED,
    MediaCache.EventType.DOWNLOAD_PROGRESS,
    MediaCache.EventType.DOWNLOAD_COMPLETED,
    MediaCache.EventType.DOWNLOAD_FAILED,
    MediaCache.EventType.DOWNLOAD_CANCELLED,
    MediaCache.EventType.CACHE_HIT,
    MediaCache.EventType.CACHE_MISS,
    MediaCache.EventType.CACHE_STORED,
    MediaCache.EventType.CACHE_EVICTED,
    MediaCache.EventType.CACHE_EXPIRED,
    MediaCache.EventType.CACHE_INVALIDATED,
    MediaCache.EventType.CACHE_CLEARED,
    MediaCache.EventType.CACHE_SYNC_ORPHANED,
    MediaCache.EventType.CACHE_SYNC_COMPLETED,
    MediaCache.EventType.ERROR,
    MediaCache.EventType.ENTRY_REVALIDATED,
    MediaCache.EventType.CACHE_PROGRESS,
)

private fun eventInfo(type: Int): Pair<String, Color> = when (type) {
    MediaCache.EventType.MEDIA_REQUESTED -> "REQUESTED" to Color(0xFF2196F3)
    MediaCache.EventType.DOWNLOAD_STARTED -> "DL STARTED" to Color(0xFF03A9F4)
    MediaCache.EventType.DOWNLOAD_PROGRESS -> "DL PROGRESS" to Color(0xFF00BCD4)
    MediaCache.EventType.DOWNLOAD_COMPLETED -> "DL DONE" to Color(0xFF4CAF50)
    MediaCache.EventType.DOWNLOAD_FAILED -> "DL FAILED" to Color(0xFFF44336)
    MediaCache.EventType.DOWNLOAD_CANCELLED -> "DL CANCELLED" to Color(0xFFFF9800)
    MediaCache.EventType.CACHE_HIT -> "HIT" to Color(0xFF8BC34A)
    MediaCache.EventType.CACHE_MISS -> "MISS" to Color(0xFFFF5722)
    MediaCache.EventType.CACHE_STORED -> "STORED" to Color(0xFF9C27B0)
    MediaCache.EventType.CACHE_EVICTED -> "EVICTED" to Color(0xFFFFC107)
    MediaCache.EventType.CACHE_EXPIRED -> "EXPIRED" to Color(0xFF795548)
    MediaCache.EventType.CACHE_INVALIDATED -> "INVALIDATED" to Color(0xFF607D8B)
    MediaCache.EventType.CACHE_CLEARED -> "CLEARED" to Color(0xFFE91E63)
    MediaCache.EventType.CACHE_SYNC_ORPHANED -> "SYNC ORPHAN" to Color(0xFF607D8B)
    MediaCache.EventType.CACHE_SYNC_COMPLETED -> "SYNC DONE" to Color(0xFF009688)
    MediaCache.EventType.ERROR -> "ERROR" to Color(0xFFF44336)
    MediaCache.EventType.ENTRY_REVALIDATED -> "REVALIDATED" to Color(0xFF009688)
    MediaCache.EventType.CACHE_PROGRESS -> "PROGRESS" to Color(0xFF00BCD4)
    else -> "EVENT#$type" to Color(0xFF9E9E9E)
}

@Composable
fun EventsScreen(cache: MediaCache) {
    val scope = rememberCoroutineScope()
    val events = remember { mutableStateListOf<CacheEvent>() }
    val listState = rememberLazyListState()
    var monitoring by remember { mutableStateOf(true) }
    var lastMetrics by remember { mutableStateOf<CacheMetrics?>(null) }
    val timeFormat = remember { SimpleDateFormat("HH:mm:ss.SSS", Locale.US) }
    val metricsRefreshScheduled = remember { AtomicBoolean(false) }

    // Real push, no polling: subscribe to every event type via the C++
    // EventEmitter. Each callback appends the actual event to the log and
    // (coalesced) refreshes the live metrics card. Re-subscribes when the user
    // toggles `monitoring`.
    DisposableEffect(monitoring) {
        if (!monitoring) return@DisposableEffect onDispose { }
        scope.launch { try { lastMetrics = cache.metrics() } catch (_: Exception) {} }
        val callback = object : EventCallback {
            override fun onEvent(type: Int, cacheKey: String, sizeBytes: Long, percent: Double) {
                val (label, color) = eventInfo(type)
                scope.launch {
                    events.add(0, CacheEvent(
                        type = type, label = label, color = color,
                        cacheKey = cacheKey, sizeBytes = sizeBytes, percent = percent,
                    ))
                    if (events.size > 200) events.removeAt(events.lastIndex)
                }
                // Refresh the aggregate metrics card (coalesced), but skip the
                // progress firehoses - per-chunk ticks don't move hit/miss/
                // download totals, so re-pulling metrics on each is waste.
                if (type != MediaCache.EventType.DOWNLOAD_PROGRESS &&
                    type != MediaCache.EventType.CACHE_PROGRESS &&
                    metricsRefreshScheduled.compareAndSet(false, true)) {
                    scope.launch {
                        delay(200)
                        metricsRefreshScheduled.set(false)
                        try { lastMetrics = cache.metrics() } catch (_: Exception) {}
                    }
                }
            }
        }
        val ids = ALL_EVENT_TYPES.map { cache.on(it, callback) }
        onDispose { ids.forEach { cache.removeEventListener(it) } }
    }

    LazyColumn(
        state = listState,
        modifier = Modifier.fillMaxSize().padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp)
    ) {
        item {
            Text("Live Events", style = MaterialTheme.typography.headlineMedium)
            Text(
                "Real-time push events from the native cache (no polling)",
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
                    // Real cacheHit/cacheMiss/download events flow back through
                    // the subscription - no synthetic log entries needed.
                    scope.launch {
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
                        cache.enqueueDownload(cacheKey = url, url = url)
                    }
                }) {
                    Icon(Icons.Default.CloudDownload, contentDescription = null)
                    Spacer(Modifier.width(6.dp))
                    Text("Enqueue Downloads")
                }

                Button(onClick = { monitoring = !monitoring }) {
                    Icon(
                        if (monitoring) Icons.Default.Pause else Icons.Default.PlayCircle,
                        contentDescription = null
                    )
                    Spacer(Modifier.width(6.dp))
                    Text(if (monitoring) "Pause" else "Resume")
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
                    onClick = { cache.clear() },
                    colors = ButtonDefaults.outlinedButtonColors(contentColor = MaterialTheme.colorScheme.error)
                ) {
                    Text("Clear Cache")
                }

                OutlinedButton(onClick = {
                    cache.resetMetrics()
                    scope.launch { try { lastMetrics = cache.metrics() } catch (_: Exception) {} }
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
    val accentColor = event.color

    Card(
        Modifier.fillMaxWidth(),
        colors = CardDefaults.cardColors(
            containerColor = accentColor.copy(alpha = 0.12f)
        )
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
                        event.label,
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
                    if (event.cacheKey.isEmpty()) "-" else event.cacheKey.take(60),
                    style = MaterialTheme.typography.bodySmall.copy(fontFamily = FontFamily.Monospace),
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    color = MaterialTheme.colorScheme.onSurfaceVariant
                )
                if (event.sizeBytes > 0 || event.percent > 0) {
                    Text(
                        buildString {
                            if (event.sizeBytes > 0) append(formatBytes(event.sizeBytes))
                            if (event.percent > 0) {
                                if (isNotEmpty()) append(" · ")
                                append("${"%.0f".format(event.percent)}%")
                            }
                        },
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant
                    )
                }
            }
        }
    }
}
