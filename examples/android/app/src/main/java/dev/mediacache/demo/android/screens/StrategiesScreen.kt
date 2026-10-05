package dev.mediacache.demo.android.screens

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
import androidx.compose.foundation.selection.selectable
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Delete
import androidx.compose.material.icons.filled.PlayArrow
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.ExposedDropdownMenuBox
import androidx.compose.material3.ExposedDropdownMenuDefaults
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextField
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.unit.dp
import dev.mediacache.CacheStrategy
import dev.mediacache.MediaCache
import dev.mediacache.demo.android.DemoConfig
import dev.mediacache.demo.android.urlDisplayName
import kotlinx.coroutines.launch

private data class StrategyResult(
    val strategy: CacheStrategy,
    val fromCache: Boolean,
    val sizeBytes: Long,
    val timeMs: Long,
    val error: String? = null,
    val timestamp: Long = System.currentTimeMillis()
)

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun StrategiesScreen(cache: MediaCache) {
    val scope = rememberCoroutineScope()
    var selectedUrl by remember { mutableStateOf(DemoConfig.IMAGE_URLS.first()) }
    var selectedStrategy by remember { mutableStateOf<CacheStrategy>(CacheStrategy.CacheFirst) }
    var urlExpanded by remember { mutableStateOf(false) }
    var fetching by remember { mutableStateOf(false) }
    val history = remember { mutableStateListOf<StrategyResult>() }

    LazyColumn(
        modifier = Modifier.fillMaxSize().padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp)
    ) {
        item {
            Text("Cache Strategies", style = MaterialTheme.typography.headlineMedium)
            Text(
                "Compare how different strategies resolve requests",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant
            )
            Spacer(Modifier.height(8.dp))
        }

        item {
            ExposedDropdownMenuBox(
                expanded = urlExpanded,
                onExpandedChange = { urlExpanded = !urlExpanded }
            ) {
                TextField(
                    value = urlDisplayName(selectedUrl),
                    onValueChange = {},
                    readOnly = true,
                    label = { Text("URL") },
                    trailingIcon = { ExposedDropdownMenuDefaults.TrailingIcon(expanded = urlExpanded) },
                    modifier = Modifier.menuAnchor().fillMaxWidth()
                )
                ExposedDropdownMenu(
                    expanded = urlExpanded,
                    onDismissRequest = { urlExpanded = false }
                ) {
                    DemoConfig.IMAGE_URLS.forEach { url ->
                        DropdownMenuItem(
                            text = { Text(urlDisplayName(url)) },
                            onClick = { selectedUrl = url; urlExpanded = false }
                        )
                    }
                }
            }
        }

        item {
            Card(Modifier.fillMaxWidth()) {
                Column(Modifier.padding(12.dp)) {
                    Text("Strategy", style = MaterialTheme.typography.titleSmall)
                    Spacer(Modifier.height(4.dp))
                    STRATEGIES.forEach { strategy ->
                        Row(
                            Modifier
                                .fillMaxWidth()
                                .selectable(
                                    selected = selectedStrategy == strategy,
                                    onClick = { selectedStrategy = strategy },
                                    role = Role.RadioButton
                                )
                                .padding(vertical = 4.dp),
                            verticalAlignment = Alignment.CenterVertically
                        ) {
                            RadioButton(
                                selected = selectedStrategy == strategy,
                                onClick = null
                            )
                            Spacer(Modifier.width(8.dp))
                            Column {
                                Text(strategy.type, style = MaterialTheme.typography.bodyMedium)
                                Text(
                                    strategyDescription(strategy),
                                    style = MaterialTheme.typography.bodySmall,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant
                                )
                            }
                        }
                    }
                }
            }
        }

        item {
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Button(
                    onClick = {
                        fetching = true
                        scope.launch {
                            val t0 = System.currentTimeMillis()
                            try {
                                val result = cache.get(selectedUrl, strategy = selectedStrategy).await()
                                if (result != null) {
                                    history.add(
                                        0,
                                        StrategyResult(
                                            strategy = selectedStrategy,
                                            fromCache = result.fromCache,
                                            sizeBytes = result.sizeBytes,
                                            timeMs = System.currentTimeMillis() - t0
                                        )
                                    )
                                } else {
                                    // Soft miss only - hard failures (cache-only
                                    // miss, failed fetch with nothing servable)
                                    // throw MediaCacheException and land in the
                                    // catch below with the real error message.
                                    history.add(
                                        0,
                                        StrategyResult(
                                            strategy = selectedStrategy,
                                            fromCache = false,
                                            sizeBytes = 0,
                                            timeMs = System.currentTimeMillis() - t0,
                                            error = "Soft miss (no result)"
                                        )
                                    )
                                }
                            } catch (e: Exception) {
                                history.add(
                                    0,
                                    StrategyResult(
                                        strategy = selectedStrategy,
                                        fromCache = false,
                                        sizeBytes = 0,
                                        timeMs = System.currentTimeMillis() - t0,
                                        error = e.message ?: "Unknown error"
                                    )
                                )
                            }
                            fetching = false
                        }
                    },
                    enabled = !fetching
                ) {
                    Icon(Icons.Default.PlayArrow, contentDescription = null)
                    Spacer(Modifier.width(6.dp))
                    Text("Fetch")
                }

                OutlinedButton(
                    onClick = {
                        cache.clear()
                        history.clear()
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

        if (history.isNotEmpty()) {
            item {
                Spacer(Modifier.height(4.dp))
                Text("Fetch History (${history.size})", style = MaterialTheme.typography.titleMedium)
            }
        }

        items(history, key = { it.timestamp }) { result ->
            Card(
                modifier = Modifier.fillMaxWidth(),
                colors = CardDefaults.cardColors(
                    containerColor = when {
                        result.error != null -> MaterialTheme.colorScheme.errorContainer.copy(alpha = 0.4f)
                        result.fromCache -> MaterialTheme.colorScheme.primaryContainer.copy(alpha = 0.3f)
                        else -> MaterialTheme.colorScheme.tertiaryContainer.copy(alpha = 0.3f)
                    }
                )
            ) {
                Column(Modifier.padding(12.dp)) {
                    Row(
                        Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        Text(
                            result.strategy.type,
                            style = MaterialTheme.typography.titleSmall.copy(fontFamily = FontFamily.Monospace)
                        )
                        Text(
                            if (result.error != null) "ERROR" else if (result.fromCache) "CACHE HIT" else "NETWORK",
                            style = MaterialTheme.typography.labelSmall,
                            color = when {
                                result.error != null -> MaterialTheme.colorScheme.error
                                result.fromCache -> MaterialTheme.colorScheme.primary
                                else -> MaterialTheme.colorScheme.tertiary
                            }
                        )
                    }
                    if (result.error != null) {
                        Text(
                            result.error,
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.error
                        )
                    } else {
                        Row(horizontalArrangement = Arrangement.spacedBy(16.dp)) {
                            Text(
                                formatBytes(result.sizeBytes),
                                style = MaterialTheme.typography.bodySmall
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

        item { Spacer(Modifier.height(80.dp)) }
    }
}

private val STRATEGIES = listOf(
    CacheStrategy.CacheFirst,
    CacheStrategy.NetworkFirst(),
    CacheStrategy.StaleWhileRevalidate,
    CacheStrategy.CacheOnly,
    CacheStrategy.NetworkOnly,
)

private fun strategyDescription(strategy: CacheStrategy): String = when (strategy) {
    CacheStrategy.CacheFirst -> "Return cached data if available, otherwise fetch from network"
    is CacheStrategy.NetworkFirst -> "Always try network first, fall back to cache"
    CacheStrategy.StaleWhileRevalidate -> "Return cached data immediately, revalidate in background"
    CacheStrategy.CacheOnly -> "Only return data from cache, never use network"
    CacheStrategy.NetworkOnly -> "Always fetch from network, bypass cache"
    is CacheStrategy.Custom -> "Custom strategy registered with the core"
}
