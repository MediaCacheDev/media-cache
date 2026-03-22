package com.mediacache.demo.screens

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilterChip
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.media3.common.MediaItem
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory
import androidx.media3.ui.PlayerView
import com.mediacache.ByteRange
import com.mediacache.CacheStats
import com.mediacache.MediaCache
import com.mediacache.VideoPrefetchStrategy
import com.mediacache.demo.DemoConfig
import kotlinx.coroutines.delay

@OptIn(ExperimentalMaterial3Api::class)
@androidx.annotation.OptIn(UnstableApi::class)
@Composable
fun VideoStreamingScreen(cache: MediaCache) {
    var prefetchStrategy by remember { mutableStateOf(VideoPrefetchStrategy.FULL_PREFETCH) }

    Column(
        Modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(16.dp)
    ) {
        Text("Video Streaming", style = MaterialTheme.typography.headlineMedium)
        Text(
            "Play-while-cache · ExoPlayer + libmediacache",
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant
        )

        Spacer(Modifier.height(8.dp))

        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            FilterChip(
                selected = prefetchStrategy == VideoPrefetchStrategy.FULL_PREFETCH,
                onClick = {
                    if (prefetchStrategy != VideoPrefetchStrategy.FULL_PREFETCH) {
                        cache.clear()
                        prefetchStrategy = VideoPrefetchStrategy.FULL_PREFETCH
                    }
                },
                label = { Text("Full Prefetch") }
            )
            FilterChip(
                selected = prefetchStrategy == VideoPrefetchStrategy.PROGRESSIVE,
                onClick = {
                    if (prefetchStrategy != VideoPrefetchStrategy.PROGRESSIVE) {
                        cache.clear()
                        prefetchStrategy = VideoPrefetchStrategy.PROGRESSIVE
                    }
                },
                label = { Text("Progressive") }
            )
        }
        Text(
            if (prefetchStrategy == VideoPrefetchStrategy.FULL_PREFETCH)
                "Downloads the entire file from byte 0 — caches for offline."
            else
                "Downloads only what the player needs — saves bandwidth.",
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant
        )

        Spacer(Modifier.height(12.dp))

        key(prefetchStrategy) {
            VideoPlayerContent(cache = cache, prefetchStrategy = prefetchStrategy)
        }

        Spacer(Modifier.height(80.dp))
    }
}

@UnstableApi
@Composable
private fun VideoPlayerContent(cache: MediaCache, prefetchStrategy: VideoPrefetchStrategy) {
    val context = LocalContext.current

    val player = remember {
        val dataSourceFactory = cache.dataSourceFactory(prefetchStrategy)
        ExoPlayer.Builder(context)
            .setMediaSourceFactory(DefaultMediaSourceFactory(dataSourceFactory))
            .build()
            .apply {
                setMediaItem(MediaItem.fromUri(DemoConfig.VIDEO_URL))
                playWhenReady = true
                prepare()
            }
    }

    DisposableEffect(Unit) {
        onDispose { player.release() }
    }

    var position by remember { mutableLongStateOf(0L) }
    var duration by remember { mutableLongStateOf(0L) }
    var bufferedPercent by remember { mutableIntStateOf(0) }
    var isPlaying by remember { mutableStateOf(false) }
    var playerState by remember { mutableStateOf("Idle") }
    var cacheStats by remember { mutableStateOf<CacheStats?>(null) }
    var cachedRanges by remember { mutableStateOf(emptyList<ByteRange>()) }
    var cachedBytes by remember { mutableLongStateOf(0L) }

    LaunchedEffect(player) {
        while (true) {
            position = player.currentPosition
            duration = player.duration.coerceAtLeast(0)
            bufferedPercent = player.bufferedPercentage
            isPlaying = player.isPlaying
            playerState = when (player.playbackState) {
                Player.STATE_IDLE -> "Idle"
                Player.STATE_BUFFERING -> "Buffering..."
                Player.STATE_READY -> if (player.isPlaying) "▶ Playing" else "⏸ Paused"
                Player.STATE_ENDED -> "Ended"
                else -> "Unknown"
            }
            try { cacheStats = cache.stats() } catch (_: Exception) {}
            try { cachedRanges = cache.bufferedRanges(DemoConfig.VIDEO_URL) } catch (_: Exception) {}
            try { cachedBytes = cache.cachedBytes(DemoConfig.VIDEO_URL) } catch (_: Exception) {}
            delay(250)
        }
    }

    val totalFileSize = cachedRanges.maxOfOrNull { it.end } ?: 0L

    AndroidView(
        factory = { ctx ->
            PlayerView(ctx).apply {
                this.player = player
                useController = true
            }
        },
        modifier = Modifier
            .fillMaxWidth()
            .aspectRatio(16f / 9f)
            .clip(RoundedCornerShape(12.dp))
    )

    Spacer(Modifier.height(12.dp))

    Text("Cache Buffer", style = MaterialTheme.typography.labelMedium)
    Spacer(Modifier.height(4.dp))
    BufferBar(
        cachedRanges = cachedRanges,
        totalSize = totalFileSize,
        playbackPosition = position,
        playbackDuration = duration,
        modifier = Modifier.fillMaxWidth().height(24.dp)
    )
    if (totalFileSize > 0) {
        Text(
            "${formatBytes(cachedBytes)} / ${formatBytes(totalFileSize)} cached",
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant
        )
    }

    Spacer(Modifier.height(12.dp))

    Card(
        Modifier.fillMaxWidth(),
        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.5f))
    ) {
        Column(Modifier.padding(12.dp)) {
            Text("Playback", style = MaterialTheme.typography.titleSmall)
            Spacer(Modifier.height(4.dp))
            InfoRow("Position", "${formatTime(position)} / ${formatTime(duration)}")
            InfoRow("Buffered", "${bufferedPercent}%")
            InfoRow("State", playerState)
        }
    }

    Spacer(Modifier.height(8.dp))

    cacheStats?.let { s ->
        Card(
            Modifier.fillMaxWidth(),
            colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.secondaryContainer.copy(alpha = 0.5f))
        ) {
            Column(Modifier.padding(12.dp)) {
                Text("Cache Stats", style = MaterialTheme.typography.titleSmall)
                Spacer(Modifier.height(4.dp))
                InfoRow("Total Cached", formatBytes(s.totalSize))
                InfoRow("Entries", s.entryCount.toString())
                InfoRow("Active DL", s.activeDownloads.toString())
                InfoRow("Queued DL", s.queuedDownloads.toString())
            }
        }
    }

    Spacer(Modifier.height(8.dp))

    if (cachedRanges.isNotEmpty()) {
        Card(
            Modifier.fillMaxWidth(),
            colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.tertiaryContainer.copy(alpha = 0.4f))
        ) {
            Column(Modifier.padding(12.dp)) {
                Text("Cached Ranges (${cachedRanges.size})", style = MaterialTheme.typography.titleSmall)
                Spacer(Modifier.height(4.dp))
                cachedRanges.take(10).forEachIndexed { i, range ->
                    Text(
                        "#${i + 1}: ${formatBytes(range.start)} → ${formatBytes(range.end)} (${formatBytes(range.end - range.start)})",
                        style = MaterialTheme.typography.bodySmall.copy(fontFamily = FontFamily.Monospace)
                    )
                }
                if (cachedRanges.size > 10) {
                    Text(
                        "... and ${cachedRanges.size - 10} more",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant
                    )
                }
            }
        }
    }

    Spacer(Modifier.height(12.dp))

    Row(
        horizontalArrangement = Arrangement.spacedBy(8.dp),
        modifier = Modifier.fillMaxWidth()
    ) {
        Button(onClick = { player.seekTo(0) }, modifier = Modifier.weight(1f)) {
            Text("Restart")
        }
        Button(
            onClick = {
                if (duration > 0) player.seekTo(duration / 2)
            },
            modifier = Modifier.weight(1f)
        ) {
            Text("Seek 50%")
        }
        Button(
            onClick = {
                if (duration > 0) player.seekTo(duration * 3 / 4)
            },
            modifier = Modifier.weight(1f)
        ) {
            Text("Seek 75%")
        }
    }

    Spacer(Modifier.height(8.dp))

    OutlinedButton(
        onClick = {
            player.stop()
            cache.clear()
            player.setMediaItem(MediaItem.fromUri(DemoConfig.VIDEO_URL))
            player.prepare()
            player.playWhenReady = true
        },
        modifier = Modifier.fillMaxWidth(),
        colors = ButtonDefaults.outlinedButtonColors(contentColor = MaterialTheme.colorScheme.error)
    ) {
        Text("Clear & Restart (stream from scratch)")
    }
}

@Composable
private fun BufferBar(
    cachedRanges: List<ByteRange>,
    totalSize: Long,
    playbackPosition: Long,
    playbackDuration: Long,
    modifier: Modifier
) {
    var barSize by remember { mutableStateOf(IntSize.Zero) }

    Box(
        modifier
            .clip(RoundedCornerShape(4.dp))
            .background(Color(0xFF333333))
            .onSizeChanged { barSize = it }
    ) {
        val barWidth = barSize.width.toFloat()
        if (totalSize > 0 && barWidth > 0) {
            cachedRanges.forEach { range ->
                val startFrac = (range.start.toFloat() / totalSize).coerceIn(0f, 1f)
                val endFrac = (range.end.toFloat() / totalSize).coerceIn(0f, 1f)
                val widthFrac = (endFrac - startFrac).coerceAtLeast(0.002f)
                Box(
                    Modifier
                        .fillMaxHeight()
                        .fillMaxWidth(widthFrac)
                        .offset(x = with(LocalDensity.current) { (startFrac * barWidth).toInt().toDp() })
                        .background(Color(0xFF4CAF50).copy(alpha = 0.7f))
                )
            }

            if (playbackDuration > 0) {
                val posFrac = (playbackPosition.toFloat() / playbackDuration).coerceIn(0f, 1f)
                Box(
                    Modifier
                        .fillMaxHeight()
                        .width(2.dp)
                        .offset(x = with(LocalDensity.current) { (posFrac * barWidth).toInt().toDp() })
                        .background(Color.White)
                )
            }
        }
    }
}

@Composable
private fun InfoRow(label: String, value: String) {
    Row(
        Modifier.fillMaxWidth().padding(vertical = 1.dp),
        horizontalArrangement = Arrangement.SpaceBetween
    ) {
        Text(label, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        Text(value, style = MaterialTheme.typography.bodySmall.copy(fontFamily = FontFamily.Monospace))
    }
}

private fun formatTime(ms: Long): String {
    val s = ms / 1000
    return "${s / 60}:${(s % 60).toString().padStart(2, '0')}"
}
