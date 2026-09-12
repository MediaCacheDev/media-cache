package dev.mediacache.demo.android.screens

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.ExperimentalLayoutApi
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
import androidx.compose.runtime.rememberCoroutineScope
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
import dev.mediacache.ByteRange
import dev.mediacache.MediaCacheDataSourceFactory
import dev.mediacache.CacheStats
import dev.mediacache.GetOptions
import dev.mediacache.MediaCache
import dev.mediacache.ProgressiveBufferController
import dev.mediacache.StreamingSessionOptions
import dev.mediacache.VideoDownloadMode
import dev.mediacache.VideoMemberDataSourceFactory
import dev.mediacache.VideoMemberStoreConfig
import dev.mediacache.applyBitrate
import dev.mediacache.demo.android.VideoSourceCatalog
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/** Stream-while-cache vs download-then-play. */
private enum class Tier { STREAM, DOWNLOAD }

/** Adaptive (HLS) ABR cap selection. */
private enum class Bitrate { AUTO, LOWEST, K500 }

/** One-shot head-warm preset (progressive stream only). */
private enum class Prefetch { NONE, BYTES, SECONDS }

private const val PREFETCH_BYTES = 262_144L
private const val PREFETCH_SECONDS = 3L

private fun Bitrate.toOption(): String = when (this) {
    Bitrate.AUTO -> "auto"
    Bitrate.LOWEST -> "lowest"
    Bitrate.K500 -> "500k"
}

/**
 * Video-tab showcase — drives the whole native video surface from the shared
 * [VideoSourceCatalog]: tier (stream-while-cache vs download-then-play),
 * progressive MP4 formats + adaptive HLS, `bitrate` ABR cap, downloadMode
 * (progressive window vs full file), and one-shot prefetch — with a live cache
 * buffer bar, byte-range list, and push-driven `onCacheProgress` stats. WebM/DASH
 * are excluded from the catalog subset so the demo is uniform on every platform.
 */
@OptIn(ExperimentalMaterial3Api::class, ExperimentalLayoutApi::class)
@UnstableApi
@Composable
fun VideoStreamingScreen(cache: MediaCache) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()

    // ── Source picker state ──
    var assetId by remember { mutableStateOf(VideoSourceCatalog.SHOWCASE_ASSET_IDS.first()) }
    var tier by remember { mutableStateOf(Tier.STREAM) }
    var downloadMode by remember { mutableStateOf(VideoDownloadMode.PROGRESSIVE) }
    var bitrate by remember { mutableStateOf(Bitrate.AUTO) }
    var prefetch by remember { mutableStateOf(Prefetch.NONE) }

    // ── Player + engines ──
    var player by remember { mutableStateOf<ExoPlayer?>(null) }
    var bufferController by remember { mutableStateOf<ProgressiveBufferController?>(null) }
    var streamFactory by remember { mutableStateOf<MediaCacheDataSourceFactory?>(null) }
    var hlsFactory by remember { mutableStateOf<VideoMemberDataSourceFactory?>(null) }

    // ── Playback + stats state ──
    var position by remember { mutableLongStateOf(0L) }
    var duration by remember { mutableLongStateOf(0L) }
    var isPlaying by remember { mutableStateOf(false) }
    var playerState by remember { mutableStateOf("Idle") }
    var cacheStats by remember { mutableStateOf<CacheStats?>(null) }
    var cachedRanges by remember { mutableStateOf(emptyList<ByteRange>()) }
    var cachedBytes by remember { mutableLongStateOf(0L) }
    var resolvedTotalSize by remember { mutableLongStateOf(-1L) }

    val asset = VideoSourceCatalog.ASSETS.getValue(assetId)
    val hls = VideoSourceCatalog.isAdaptive(assetId)
    // HLS is adaptive — download-then-play of a manifest is meaningless, so
    // adaptive sources are always the streaming tier.
    val effectiveTier = if (hls) Tier.STREAM else tier
    val url = VideoSourceCatalog.assetUrl(assetId)
    // Stable per-selection key so cold→warm replay is observable in the stats.
    val cacheKey = "showcase-$assetId-${if (effectiveTier == Tier.DOWNLOAD) "download" else "stream"}"

    fun tearDown() {
        bufferController?.stop()
        bufferController = null
        player?.stop()
        player?.release()
        player = null
        // FULL mode keeps a persistent background session on the factory.
        streamFactory?.destroyBackgroundSession()
        streamFactory = null
        hlsFactory?.close()
        hlsFactory = null
    }

    fun resetUIState() {
        position = 0L
        duration = 0L
        isPlaying = false
        playerState = "Idle"
        cachedRanges = emptyList()
        cachedBytes = 0L
        resolvedTotalSize = -1L
        try { cacheStats = cache.stats() } catch (_: Exception) {}
    }

    fun startPlayer() {
        when {
            // ── Download-then-play: resolve the whole entry, then play from disk. ──
            effectiveTier == Tier.DOWNLOAD -> {
                scope.launch {
                    val entry = withContext(Dispatchers.IO) {
                        try { cache.getBlocking(url, GetOptions(cacheKey = cacheKey)) } catch (_: Exception) { null }
                    } ?: return@launch
                    player = ExoPlayer.Builder(context).build().apply {
                        volume = 0f // muted by default — demo asserts caching, not audio
                        setMediaItem(MediaItem.fromUri(entry.src))
                        playWhenReady = true
                        prepare()
                    }
                }
            }
            // ── Adaptive HLS: route every manifest/segment/key through one member store. ──
            hls -> {
                val dsf = cache.videoMemberDataSourceFactory(VideoMemberStoreConfig(format = "hls"))
                hlsFactory = dsf
                player = ExoPlayer.Builder(context)
                    .setMediaSourceFactory(DefaultMediaSourceFactory(dsf))
                    .applyBitrate(context, bitrate.toOption())
                    .build()
                    .apply {
                        volume = 0f // muted by default — demo asserts caching, not audio
                        setMediaItem(MediaItem.fromUri(url))
                        playWhenReady = true
                        prepare()
                    }
            }
            // ── Progressive / full stream-while-cache. ──
            else -> {
                val options = StreamingSessionOptions(
                    request = GetOptions(cacheKey = cacheKey),
                    downloadMode = downloadMode,
                    prefetchBytes = if (prefetch == Prefetch.BYTES) PREFETCH_BYTES else 0L,
                    prefetchSeconds = if (prefetch == Prefetch.SECONDS) PREFETCH_SECONDS else 0L,
                )
                val factory = cache.dataSourceFactory(
                    downloadMode = downloadMode,
                    options = options,
                    cacheKey = cacheKey,
                ) as MediaCacheDataSourceFactory
                streamFactory = factory
                val exo = ExoPlayer.Builder(context)
                    .setMediaSourceFactory(DefaultMediaSourceFactory(factory))
                    .applyBitrate(context, bitrate.toOption())
                    .build()
                    .apply {
                        volume = 0f // muted by default — demo asserts caching, not audio
                        setMediaItem(MediaItem.fromUri(url))
                        playWhenReady = true
                        prepare()
                    }
                if (downloadMode == VideoDownloadMode.PROGRESSIVE) {
                    val ctrl = ProgressiveBufferController(exo, factory, cache, cacheKey)
                    ctrl.start()
                    bufferController = ctrl
                }
                player = exo
            }
        }
    }

    // Reset the player (but NOT the cache) whenever the selection changes, so
    // warm-replay is demonstrable: pick → play → stop → play again = cache hit.
    LaunchedEffect(assetId, tier, downloadMode, bitrate, prefetch) {
        tearDown()
        resetUIState()
    }

    // Push-driven cache progress (cached bytes / percent / byte ranges) for the
    // buffer bar. Re-subscribes when the entry key changes with the selection.
    DisposableEffect(cacheKey) {
        val unsubscribe = cache.onCacheProgress(cacheKey) { progress ->
            cachedRanges = progress.ranges
            cachedBytes = progress.cachedBytes
            if (progress.totalSize > 0) resolvedTotalSize = progress.totalSize
        }
        onDispose { unsubscribe() }
    }

    // Final teardown when the screen leaves the composition: stop the buffer
    // controller, close the HLS factory, and release the player.
    DisposableEffect(Unit) {
        onDispose { tearDown() }
    }

    // Poll cache-wide stats + player transport on a 250ms tick. Per-entry cache
    // progress arrives via onCacheProgress (push) above — no per-tick polling.
    LaunchedEffect(player) {
        while (true) {
            val p = player
            if (p != null) {
                position = p.currentPosition
                duration = p.duration.coerceAtLeast(0)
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
            delay(250)
        }
    }

    val totalFileSize = if (resolvedTotalSize > 0) resolvedTotalSize else 0L
    val displayTotalSize = cachedRanges.maxOfOrNull { it.toBytes } ?: 0L
    val cachedPercent = if (totalFileSize > 0) cachedBytes.toDouble() / totalFileSize * 100 else 0.0
    val isActive = player != null

    Column(
        Modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(16.dp)
    ) {
        Text("Video Streaming", style = MaterialTheme.typography.headlineMedium)
        Text(
            "Manual showcase — cache-backed streaming, adaptive HLS, bitrate, prefetch, and live cache introspection.",
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant
        )

        Spacer(Modifier.height(12.dp))

        // ── Source picker ──
        Card(
            Modifier.fillMaxWidth(),
            colors = CardDefaults.cardColors(
                containerColor = MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.5f)
            )
        ) {
            Column(Modifier.padding(12.dp)) {
                Text("Source", style = MaterialTheme.typography.titleSmall)
                ChipRow(
                    options = VideoSourceCatalog.SHOWCASE_ASSET_IDS.map { it to VideoSourceCatalog.ASSETS.getValue(it).label },
                    selected = assetId,
                    onSelect = { assetId = it },
                )

                PickerLabel("Tier")
                ChipRow(
                    options = listOf(
                        Tier.STREAM to "Stream while caching",
                        Tier.DOWNLOAD to "Download then play",
                    ),
                    selected = effectiveTier,
                    enabled = !hls,
                    onSelect = { tier = it },
                )
                if (hls) {
                    Hint("HLS is adaptive — always stream-while-cache (segments cached as composite members).")
                }

                if (effectiveTier == Tier.STREAM && !hls) {
                    PickerLabel("Download mode")
                    ChipRow(
                        options = listOf(
                            VideoDownloadMode.PROGRESSIVE to "Progressive (~window)",
                            VideoDownloadMode.FULL to "Full (entire file)",
                        ),
                        selected = downloadMode,
                        onSelect = { downloadMode = it },
                    )

                    PickerLabel("Prefetch head")
                    ChipRow(
                        options = listOf(
                            Prefetch.NONE to "None",
                            Prefetch.BYTES to "${PREFETCH_BYTES / 1024}KB",
                            Prefetch.SECONDS to "${PREFETCH_SECONDS}s",
                        ),
                        selected = prefetch,
                        onSelect = { prefetch = it },
                    )
                }

                if (hls) {
                    PickerLabel("Bitrate")
                    ChipRow(
                        options = listOf(
                            Bitrate.AUTO to "Auto (highest)",
                            Bitrate.LOWEST to "Lowest",
                            Bitrate.K500 to "500k cap",
                        ),
                        selected = bitrate,
                        onSelect = { bitrate = it },
                    )
                    Hint("Exact cap on ExoPlayer (DefaultTrackSelector.setMaxVideoBitrate).")
                }
            }
        }

        Spacer(Modifier.height(12.dp))

        // ── Player ──
        if (isActive) {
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
                        "Tap Play to ${if (effectiveTier == Tier.DOWNLOAD) "download & play" else "stream"} ${asset.label}",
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
        Row(
            Modifier.fillMaxWidth().padding(top = 4.dp),
            horizontalArrangement = Arrangement.SpaceBetween
        ) {
            Text(
                "${formatBytes(cachedBytes)} cached",
                style = MaterialTheme.typography.bodySmall.copy(fontFamily = FontFamily.Monospace),
                color = MaterialTheme.colorScheme.onSurfaceVariant
            )
            Text(
                String.format("%.1f%%", cachedPercent),
                style = MaterialTheme.typography.bodySmall.copy(fontFamily = FontFamily.Monospace),
                color = MaterialTheme.colorScheme.onSurfaceVariant
            )
            Text(
                if (totalFileSize > 0) formatBytes(totalFileSize) else "?",
                style = MaterialTheme.typography.bodySmall.copy(fontFamily = FontFamily.Monospace),
                color = MaterialTheme.colorScheme.onSurfaceVariant
            )
        }

        Spacer(Modifier.height(12.dp))

        // ── Playback card ──
        Card(
            Modifier.fillMaxWidth(),
            colors = CardDefaults.cardColors(
                containerColor = MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.5f)
            )
        ) {
            Column(Modifier.padding(12.dp)) {
                Text("Playback", style = MaterialTheme.typography.titleSmall)
                Spacer(Modifier.height(4.dp))
                InfoRow("Position", "${formatTime(position)} / ${formatTime(duration)}")
                InfoRow("Buffered", if (totalFileSize > 0) String.format("%.1f%%", cachedPercent) else "—")
                InfoRow("State", playerState)
                InfoRow(
                    "Tier",
                    if (effectiveTier == Tier.DOWNLOAD) "Download then play" else "Stream while caching"
                )
                InfoRow("Entry key", cacheKey)
            }
        }

        Spacer(Modifier.height(8.dp))

        // ── Cache stats card ──
        cacheStats?.let { s ->
            Card(
                Modifier.fillMaxWidth(),
                colors = CardDefaults.cardColors(
                    containerColor = MaterialTheme.colorScheme.secondaryContainer.copy(alpha = 0.5f)
                )
            ) {
                Column(Modifier.padding(12.dp)) {
                    Text("Cache Stats", style = MaterialTheme.typography.titleSmall)
                    Spacer(Modifier.height(4.dp))
                    InfoRow("Total Cached", formatBytes(s.totalSizeBytes))
                    InfoRow("Entries", s.entryCount.toString())
                    InfoRow("Active DL", s.activeDownloads.toString())
                    InfoRow("Queued DL", s.queuedDownloads.toString())

                    if (cachedBytes > 0 || totalFileSize > 0) {
                        Spacer(Modifier.height(4.dp))
                        InfoRow("Video Cached", formatBytes(cachedBytes))
                        InfoRow(
                            "Video Total",
                            if (totalFileSize > 0) formatBytes(totalFileSize) else "Unknown"
                        )
                    }
                }
            }
        }

        Spacer(Modifier.height(8.dp))

        // ── Cached ranges ──
        if (cachedRanges.isNotEmpty()) {
            Card(
                Modifier.fillMaxWidth(),
                colors = CardDefaults.cardColors(
                    containerColor = MaterialTheme.colorScheme.tertiaryContainer.copy(alpha = 0.4f)
                )
            ) {
                Column(Modifier.padding(12.dp)) {
                    Text("Cached Ranges (${cachedRanges.size})", style = MaterialTheme.typography.titleSmall)
                    Spacer(Modifier.height(4.dp))
                    cachedRanges.take(10).forEachIndexed { i, range ->
                        Text(
                            "#${i + 1}: ${formatBytes(range.fromBytes)} → ${formatBytes(range.toBytes)} (${formatBytes(range.toBytes - range.fromBytes)})",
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

        // ── Transport ──
        Row(
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            modifier = Modifier.fillMaxWidth()
        ) {
            Button(
                onClick = {
                    val p = player
                    if (p == null) startPlayer()
                    else if (p.isPlaying) p.pause() else p.play()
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
                enabled = isActive,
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
                enabled = isActive && duration > 0,
                modifier = Modifier.weight(1f)
            ) {
                Text("Seek 50%")
            }
            Button(
                onClick = { if (duration > 0) player?.seekTo(duration * 3 / 4) },
                enabled = isActive && duration > 0,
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

@OptIn(ExperimentalMaterial3Api::class, ExperimentalLayoutApi::class)
@Composable
private fun <T> ChipRow(
    options: List<Pair<T, String>>,
    selected: T,
    enabled: Boolean = true,
    onSelect: (T) -> Unit,
) {
    FlowRow(
        modifier = Modifier.fillMaxWidth().padding(top = 4.dp),
        horizontalArrangement = Arrangement.spacedBy(8.dp)
    ) {
        options.forEach { (value, label) ->
            FilterChip(
                selected = value == selected,
                enabled = enabled,
                onClick = { if (value != selected) onSelect(value) },
                label = { Text(label) }
            )
        }
    }
}

@Composable
private fun PickerLabel(text: String) {
    Spacer(Modifier.height(8.dp))
    Text(
        text,
        style = MaterialTheme.typography.labelMedium,
        color = MaterialTheme.colorScheme.onSurfaceVariant
    )
}

@Composable
private fun Hint(text: String) {
    Text(
        text,
        style = MaterialTheme.typography.bodySmall,
        color = MaterialTheme.colorScheme.onSurfaceVariant,
        modifier = Modifier.padding(top = 4.dp)
    )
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
                val startFrac = (range.fromBytes.toFloat() / totalSize).coerceIn(0f, 1f)
                val endFrac = (range.toBytes.toFloat() / totalSize).coerceIn(0f, 1f)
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
