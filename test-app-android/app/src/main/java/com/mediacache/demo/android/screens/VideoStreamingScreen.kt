package com.mediacache.demo.android.screens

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
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Pause
import androidx.compose.material.icons.filled.PlayArrow
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilterChip
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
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
import com.mediacache.CacheDataSourceFactory
import com.mediacache.CacheStats
import com.mediacache.MediaCache
import com.mediacache.ProgressiveBufferController
import com.mediacache.VideoDownloadMode
import com.mediacache.demo.android.DemoConfig
import kotlinx.coroutines.delay

@OptIn(ExperimentalMaterial3Api::class)
@UnstableApi
@Composable
fun VideoStreamingScreen(cache: MediaCache) {
    var downloadMode by remember { mutableStateOf(VideoDownloadMode.PROGRESSIVE) }
    var player by remember { mutableStateOf<ExoPlayer?>(null) }
    var bufferController by remember { mutableStateOf<ProgressiveBufferController?>(null) }
    val context = LocalContext.current

    var position by remember { mutableLongStateOf(0L) }
    var duration by remember { mutableLongStateOf(0L) }
    var bufferedPercent by remember { mutableIntStateOf(0) }
    var isPlaying by remember { mutableStateOf(false) }
    var playerState by remember { mutableStateOf("Idle") }
    var cacheStats by remember { mutableStateOf<CacheStats?>(null) }
    var cachedRanges by remember { mutableStateOf(emptyList<ByteRange>()) }
    var cachedBytes by remember { mutableLongStateOf(0L) }
    var resolvedTotalSize by remember { mutableLongStateOf(-1L) }
    var downloadsPaused by remember { mutableStateOf(false) }

    fun createPlayer(): ExoPlayer {
        val factory = CacheDataSourceFactory(cache.getNativePtr(), downloadMode)
        val exo = ExoPlayer.Builder(context)
            .setMediaSourceFactory(DefaultMediaSourceFactory(factory))
            .build()
            .apply {
                setMediaItem(MediaItem.fromUri(DemoConfig.VIDEO_URL))
                playWhenReady = true
                prepare()
            }

        if (downloadMode == VideoDownloadMode.PROGRESSIVE) {
            val ctrl = ProgressiveBufferController(
                player = exo,
                factory = factory,
                cache = cache,
                key = DemoConfig.VIDEO_URL,
            )
            ctrl.start()
            bufferController = ctrl
        }

        return exo
    }

    fun tearDown() {
        bufferController?.stop()
        bufferController = null
        player?.stop()
        player?.release()
        player = null
    }

    fun resetUIState() {
        position = 0L
        duration = 0L
        bufferedPercent = 0
        isPlaying = false
        playerState = "Idle"
        cachedRanges = emptyList()
        cachedBytes = 0L
        resolvedTotalSize = -1L
        try { cacheStats = cache.stats() } catch (_: Exception) {}
    }

    // Push-driven cache progress (cached bytes / percent / byte ranges) for the
    // buffer bar — replaces the old per-tick polling. The key is constant for
    // this screen, so we subscribe once for its whole lifetime.
    DisposableEffect(Unit) {
        val unsubscribe = cache.onCacheProgress(DemoConfig.VIDEO_URL) { progress ->
            cachedRanges = progress.ranges
            cachedBytes = progress.cachedBytes
            if (progress.totalSize > 0) resolvedTotalSize = progress.totalSize
        }
        onDispose {
            unsubscribe()
            bufferController?.stop()
            player?.release()
        }
    }

    LaunchedEffect(player) {
        while (true) {
            val p = player
            if (p != null) {
                position = p.currentPosition
                duration = p.duration.coerceAtLeast(0)
                bufferedPercent = p.bufferedPercentage
                isPlaying = p.isPlaying
                playerState = when (p.playbackState) {
                    Player.STATE_IDLE -> "Idle"
                    Player.STATE_BUFFERING -> "Buffering..."
                    Player.STATE_READY -> if (p.isPlaying) "▶ Playing" else "⏸ Paused"
                    Player.STATE_ENDED -> "Ended"
                    else -> "Unknown"
                }
            }
            try { cacheStats = cache.stats() } catch (_: Exception) {}
            // Cached ranges / bytes / total size now arrive via cache.onCacheProgress
            // (push) below — no per-tick bufferedRanges()/getTotalSize() polling.
            downloadsPaused = bufferController?.isPaused ?: false
            delay(250)
        }
    }

    val totalFileSize = if (resolvedTotalSize > 0) resolvedTotalSize else 0L
    val displayTotalSize = cachedRanges.maxOfOrNull { it.end } ?: 0L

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
                selected = downloadMode == VideoDownloadMode.PROGRESSIVE,
                onClick = {
                    if (downloadMode != VideoDownloadMode.PROGRESSIVE) {
                        tearDown()
                        cache.clear()
                        resetUIState()
                        downloadMode = VideoDownloadMode.PROGRESSIVE
                    }
                },
                label = { Text("Progressive") }
            )
            FilterChip(
                selected = downloadMode == VideoDownloadMode.FULL,
                onClick = {
                    if (downloadMode != VideoDownloadMode.FULL) {
                        tearDown()
                        cache.clear()
                        resetUIState()
                        downloadMode = VideoDownloadMode.FULL
                    }
                },
                label = { Text("Full") }
            )
        }
        Text(
            if (downloadMode == VideoDownloadMode.FULL)
                "Downloads the entire file from byte 0 — caches for offline."
            else
                "Downloads ~30 s ahead of playback. Pauses downloads when player pauses.",
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant
        )

        Spacer(Modifier.height(12.dp))

        if (player != null) {
            AndroidView(
                factory = { ctx ->
                    PlayerView(ctx).apply {
                        this.player = player
                        useController = true
                    }
                },
                update = { view -> view.player = player },
                modifier = Modifier
                    .fillMaxWidth()
                    .aspectRatio(16f / 9f)
                    .clip(RoundedCornerShape(12.dp))
            )
        } else {
            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .aspectRatio(16f / 9f)
                    .clip(RoundedCornerShape(12.dp))
                    .background(Color(0xFF1A1A1A)),
                contentAlignment = Alignment.Center
            ) {
                Column(horizontalAlignment = Alignment.CenterHorizontally) {
                    Icon(
                        Icons.Filled.PlayArrow,
                        contentDescription = "Play",
                        tint = Color.White.copy(alpha = 0.5f),
                        modifier = Modifier.height(48.dp).width(48.dp)
                    )
                    Spacer(Modifier.height(8.dp))
                    Text(
                        "Select strategy, then tap Play",
                        style = MaterialTheme.typography.bodySmall,
                        color = Color.White.copy(alpha = 0.5f)
                    )
                }
            }
        }

        Spacer(Modifier.height(12.dp))

        Text("Cache Buffer", style = MaterialTheme.typography.labelMedium)
        Spacer(Modifier.height(4.dp))
        BufferBar(
            cachedRanges = cachedRanges,
            totalSize = if (totalFileSize > 0) totalFileSize else displayTotalSize,
            playbackPosition = position,
            playbackDuration = duration,
            modifier = Modifier.fillMaxWidth().height(24.dp)
        )
        if (cachedBytes > 0) {
            Text(
                if (totalFileSize > 0)
                    "${formatBytes(cachedBytes)} / ${formatBytes(totalFileSize)} cached"
                else
                    "${formatBytes(cachedBytes)} / ? cached",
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
                val buffPct = if (totalFileSize > 0)
                    String.format("%.1f%%", cachedBytes.toDouble() / totalFileSize * 100)
                else "—"
                InfoRow("Buffered", buffPct)
                InfoRow("State", playerState)
                if (downloadMode == VideoDownloadMode.PROGRESSIVE) {
                    InfoRow("Downloads", if (downloadsPaused) "⏸ Paused" else "▶ Active")
                }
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

                    if (cachedBytes > 0 || totalFileSize > 0) {
                        Spacer(Modifier.height(4.dp))
                        InfoRow("Video Cached", formatBytes(cachedBytes))
                        InfoRow("Video Total",
                            if (totalFileSize > 0) formatBytes(totalFileSize) else "Unknown")
                    }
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
            Button(
                onClick = {
                    val p = player
                    if (p == null) {
                        player = createPlayer()
                    } else if (p.isPlaying) {
                        p.pause()
                    } else {
                        p.play()
                    }
                },
                modifier = Modifier.weight(1f)
            ) {
                Icon(
                    if (isPlaying) Icons.Filled.Pause else Icons.Filled.PlayArrow,
                    contentDescription = null
                )
                Spacer(Modifier.width(4.dp))
                Text(if (isPlaying) "Pause" else "Play")
            }
            Button(
                onClick = { player?.seekTo(0) },
                enabled = player != null,
                modifier = Modifier.weight(1f)
            ) {
                Text("Restart")
            }
        }

        Row(
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            modifier = Modifier.fillMaxWidth()
        ) {
            Button(
                onClick = { if (duration > 0) player?.seekTo(duration / 2) },
                enabled = player != null,
                modifier = Modifier.weight(1f)
            ) {
                Text("Seek 50%")
            }
            Button(
                onClick = { if (duration > 0) player?.seekTo(duration * 3 / 4) },
                enabled = player != null,
                modifier = Modifier.weight(1f)
            ) {
                Text("Seek 75%")
            }
        }

        Spacer(Modifier.height(8.dp))

        OutlinedButton(
            onClick = {
                tearDown()
                cache.clear()
                resetUIState()
            },
            modifier = Modifier.fillMaxWidth(),
            colors = ButtonDefaults.outlinedButtonColors(contentColor = MaterialTheme.colorScheme.error)
        ) {
            Text("Clear Cache")
        }

        Spacer(Modifier.height(80.dp))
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
