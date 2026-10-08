package dev.mediacache.demo.android.screens

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.fadeIn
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
import androidx.compose.material.icons.filled.CheckCircle
import androidx.compose.material.icons.filled.CloudDownload
import androidx.compose.material.icons.filled.Delete
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.FilledTonalButton
import androidx.compose.material3.Icon
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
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
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import dev.mediacache.CacheStats
import dev.mediacache.EventCallback
import dev.mediacache.MediaCache
import dev.mediacache.demo.android.DemoConfig
import dev.mediacache.demo.android.urlDisplayName
import kotlinx.coroutines.launch

private data class FetchResult(
    val url: String,
    val fromCache: Boolean,
    val sizeBytes: Long,
    val timeMs: Long,
    val cached: Boolean? = null,
)

// Cache-mutating events after which the stats card should re-pull (push-driven,
// no polling timer).
private val BASIC_STATS_EVENTS = listOf(
    MediaCache.EventType.DOWNLOAD_COMPLETED,
    MediaCache.EventType.CACHE_STORED,
    MediaCache.EventType.CACHE_EVICTED,
    MediaCache.EventType.CACHE_INVALIDATED,
    MediaCache.EventType.CACHE_CLEARED,
)

@Composable
fun BasicCacheScreen(cache: MediaCache) {
    val scope = rememberCoroutineScope()
    val results = remember { mutableStateListOf<FetchResult>() }
    var stats by remember { mutableStateOf<CacheStats?>(null) }
    var loading by remember { mutableStateOf(false) }

    fun refreshStats() {
        try { stats = cache.stats() } catch (_: Exception) {}
    }

    // Live stats via push: pull once on entry, then whenever a cache-mutating
    // event fires (from this tab or any other).
    DisposableEffect(Unit) {
        refreshStats()
        val callback = object : EventCallback {
            override fun onEvent(type: Int, cacheKey: String, sizeBytes: Long, percent: Double) {
                scope.launch { refreshStats() }
            }
        }
        val ids = BASIC_STATS_EVENTS.map { cache.on(it, callback) }
        onDispose { ids.forEach { cache.removeEventListener(it) } }
    }

    LazyColumn(
        modifier = Modifier.fillMaxSize().padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp)
    ) {
        item {
            Text("Basic Cache Operations", style = MaterialTheme.typography.headlineMedium)
            Text(
                "Fetch, check, invalidate, and clear cached entries",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant
            )
            Spacer(Modifier.height(8.dp))
        }

        item {
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Button(
                    onClick = {
                        loading = true
                        results.clear()
                        scope.launch {
                            val fetched = mutableListOf<FetchResult>()
                            DemoConfig.IMAGE_URLS.forEach { url ->
                                val t0 = System.currentTimeMillis()
                                try {
                                    val r = cache.get(url).await()
                                    if (r != null) {
                                        fetched.add(
                                            FetchResult(url, r.fromCache, r.sizeBytes, System.currentTimeMillis() - t0)
                                        )
                                    } else {
                                        fetched.add(FetchResult(url, false, 0, System.currentTimeMillis() - t0))
                                    }
                                } catch (e: Exception) {
                                    fetched.add(FetchResult(url, false, 0, System.currentTimeMillis() - t0))
                                }
                            }
                            results.addAll(fetched)
                            loading = false
                            refreshStats()
                        }
                    },
                    enabled = !loading
                ) {
                    Icon(Icons.Default.CloudDownload, contentDescription = null)
                    Spacer(Modifier.width(6.dp))
                    Text("Fetch All")
                }

                FilledTonalButton(
                    onClick = {
                        results.clear()
                        DemoConfig.IMAGE_URLS.forEach { url ->
                            val isCached = try { cache.has(url) } catch (_: Exception) { false }
                            results.add(FetchResult(url, false, 0, 0, cached = isCached))
                        }
                        refreshStats()
                    }
                ) {
                    Icon(Icons.Default.CheckCircle, contentDescription = null)
                    Spacer(Modifier.width(6.dp))
                    Text("Check Cache")
                }
            }
        }

        if (loading) {
            item {
                LinearProgressIndicator(
                    progress = 0.5f,
                    modifier = Modifier.fillMaxWidth(),
                )
            }
        }

        items(results, key = { it.url }) { result ->
            Card(
                modifier = Modifier.fillMaxWidth(),
                colors = CardDefaults.cardColors(
                    containerColor = if (result.cached == true || result.fromCache)
                        MaterialTheme.colorScheme.primaryContainer.copy(alpha = 0.3f)
                    else
                        MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.5f)
                )
            ) {
                Column(Modifier.padding(12.dp)) {
                    Text(
                        urlDisplayName(result.url),
                        style = MaterialTheme.typography.titleSmall,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis
                    )
                    Text(
                        result.url,
                        style = MaterialTheme.typography.bodySmall.copy(fontFamily = FontFamily.Monospace),
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        color = MaterialTheme.colorScheme.onSurfaceVariant
                    )
                    Spacer(Modifier.height(4.dp))
                    Row(horizontalArrangement = Arrangement.spacedBy(16.dp)) {
                        if (result.cached != null) {
                            StatusChip(
                                if (result.cached) "CACHED" else "NOT CACHED",
                                if (result.cached) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.error
                            )
                        } else {
                            StatusChip(
                                if (result.fromCache) "HIT" else "MISS",
                                if (result.fromCache) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.tertiary
                            )
                            Text(
                                formatBytes(result.sizeBytes),
                                style = MaterialTheme.typography.bodySmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant
                            )
                            Text(
                                "${result.timeMs}ms",
                                style = MaterialTheme.typography.bodySmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant
                            )
                        }
                    }
                }
            }
        }

        item {
            AnimatedVisibility(visible = stats != null, enter = fadeIn()) {
                stats?.let { s ->
                    Card(
                        Modifier.fillMaxWidth(),
                        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.secondaryContainer)
                    ) {
                        Column(Modifier.padding(16.dp)) {
                            Text("Cache Stats", style = MaterialTheme.typography.titleMedium)
                            Spacer(Modifier.height(8.dp))
                            StatsRow("Total Size", formatBytes(s.totalSizeBytes))
                            StatsRow("Max Size", formatBytes(s.maxSizeBytes))
                            StatsRow("Entries", s.entryCount.toString())
                            StatsRow("Usage", "${"%.1f".format(s.usagePercent)}%")
                            Spacer(Modifier.height(8.dp))
                            LinearProgressIndicator(
                                progress = (s.usagePercent / 100.0).toFloat().coerceIn(0f, 1f),
                                modifier = Modifier.fillMaxWidth(),
                            )
                        }
                    }
                }
            }
        }

        item {
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                OutlinedButton(onClick = { refreshStats() }) {
                    Icon(Icons.Default.Refresh, contentDescription = null)
                    Spacer(Modifier.width(6.dp))
                    Text("Refresh Stats")
                }
                OutlinedButton(
                    onClick = {
                        cache.clear()
                        results.clear()
                        refreshStats()
                    },
                    colors = ButtonDefaults.outlinedButtonColors(
                        contentColor = MaterialTheme.colorScheme.error
                    )
                ) {
                    Icon(Icons.Default.Delete, contentDescription = null)
                    Spacer(Modifier.width(6.dp))
                    Text("Clear Cache")
                }
            }
        }

        item {
            Spacer(Modifier.height(16.dp))
            Text("Cache Entries", style = MaterialTheme.typography.titleMedium)
        }

        item {
            FilledTonalButton(onClick = {
                refreshStats()
                try {
                    val entries = cache.listAll()
                    val mapped = entries.map { entry ->
                        FetchResult(
                            url = entry.url.ifEmpty { entry.cacheKey },
                            fromCache = entry.complete,
                            sizeBytes = entry.cachedBytes,
                            timeMs = 0,
                            cached = entry.complete
                        )
                    }
                    results.clear()
                    results.addAll(mapped)
                } catch (_: Exception) {}
            }) {
                Text("List All Entries")
            }
        }

        item { Spacer(Modifier.height(80.dp)) }
    }
}

@Composable
private fun StatsRow(label: String, value: String) {
    Row(
        Modifier.fillMaxWidth().padding(vertical = 2.dp),
        horizontalArrangement = Arrangement.SpaceBetween
    ) {
        Text(label, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSecondaryContainer)
        Text(value, style = MaterialTheme.typography.bodyMedium.copy(fontFamily = FontFamily.Monospace))
    }
}

@Composable
internal fun StatusChip(text: String, color: androidx.compose.ui.graphics.Color) {
    androidx.compose.material3.SuggestionChip(
        onClick = {},
        label = {
            Text(text, style = MaterialTheme.typography.labelSmall, color = color)
        },
        modifier = Modifier.height(28.dp)
    )
}

internal fun formatBytes(bytes: Long): String = when {
    bytes < 1024 -> "${bytes} B"
    bytes < 1024 * 1024 -> "${"%.1f".format(bytes / 1024.0)} KB"
    bytes < 1024L * 1024 * 1024 -> "${"%.1f".format(bytes / (1024.0 * 1024.0))} MB"
    else -> "${"%.2f".format(bytes / (1024.0 * 1024.0 * 1024.0))} GB"
}
