import 'dart:async';
import 'dart:io' show Platform;
import 'package:flutter/material.dart';
import 'package:media_cache/media_cache.dart';
import 'package:media_cache_video_player/media_cache_video_player.dart';
import 'package:video_player/video_player.dart';
import '../video_source_catalog.dart';

/// One-shot head-warm sizes, mirroring the RN showcase.
const int _kPrefetchBytes = 262144; // 256 KB
const int _kPrefetchSeconds = 3;

enum _Prefetch { none, bytes, seconds }

/// Video-tab showcase - drives the whole video surface from the shared catalog:
/// tier (stream-while-cache vs download-then-play), progressive MP4 formats +
/// HLS, `bitrate` cap, downloadMode, and one-shot prefetch - with a live cache
/// buffer bar, byte-range list, and push-driven cacheProgress stats. WebM/DASH
/// are excluded from the catalog subset so the demo is uniform on every platform.
class VideoStreamingScreen extends StatefulWidget {
  final MediaCache cache;
  const VideoStreamingScreen({super.key, required this.cache});
  @override
  State<VideoStreamingScreen> createState() => _VideoStreamingScreenState();
}

class _VideoStreamingScreenState extends State<VideoStreamingScreen> {
  // ── Source picker state ──
  String _assetId = 'faststart';
  bool _download = false; // false = stream-while-cache, true = download-then-play
  VideoDownloadMode _downloadMode = VideoDownloadMode.progressive;
  String _bitrate = 'auto'; // 'auto' | 'lowest' | '500k'
  _Prefetch _prefetch = _Prefetch.none;

  // ── Playback + stats state ──
  VideoPlayerController? _controller;
  Timer? _pollTimer;
  StreamSubscription<CacheProgress>? _progressSub;
  CacheStats? _stats;
  List<ByteRange> _cachedRanges = [];
  int _cachedBytes = 0;
  int _totalFileSize = 0;
  bool _initialized = false;
  bool _loading = false;
  Duration _position = Duration.zero;
  Duration _duration = Duration.zero;
  String _playerState = 'Idle';

  VideoAsset get _asset => videoAssets[_assetId]!;
  bool get _hls => isAdaptive(_assetId);
  // HLS/DASH are adaptive - download-then-play of a manifest is meaningless, so
  // adaptive sources are always the streaming tier.
  bool get _effectiveDownload => _hls ? false : _download;

  String get _url => assetUrl(_assetId);

  // Stable per-selection key so cold→warm replay is observable in the stats.
  String get _cacheKey =>
      'showcase-$_assetId-${_effectiveDownload ? 'download' : 'stream'}';

  bool get _iosBitrateHint => Platform.isIOS && _bitrate != 'auto';

  @override
  void initState() {
    super.initState();
    // Cache-wide stats + player position come from a light timer; per-video
    // cached ranges/bytes/total arrive via the push stream (re)subscribed below.
    _pollTimer = Timer.periodic(const Duration(milliseconds: 250), (_) {
      if (!mounted) return;
      _refreshCacheState();
    });
    _resubscribeProgress();
  }

  @override
  void dispose() {
    _pollTimer?.cancel();
    _progressSub?.cancel();
    _tearDown();
    super.dispose();
  }

  // Push-driven cache progress (cached bytes / percent / byte ranges) for the
  // buffer bar, keyed on the current selection's entry key.
  void _resubscribeProgress() {
    _progressSub?.cancel();
    _progressSub = widget.cache.cacheProgressStream(_cacheKey).listen((p) {
      if (!mounted) return;
      setState(() {
        _cachedRanges = p.ranges;
        _cachedBytes = p.cachedBytes;
        if (p.totalSize > 0) _totalFileSize = p.totalSize;
      });
    });
  }

  Future<void> _refreshCacheState() async {
    try {
      final stats = await widget.cache.stats();
      if (!mounted) return;
      setState(() => _stats = stats);
    } catch (_) {}

    if (_controller != null) {
      setState(() {
        _position = _controller!.value.position;
        _duration = _controller!.value.duration;
      });
    }
  }

  /// Reset the player (but NOT the cache) whenever the selection changes, so
  /// warm-replay is demonstrable: pick → play → stop → play again = cache hit.
  void _resetForSelection() {
    _tearDown();
    setState(() {
      _cachedRanges = [];
      _cachedBytes = 0;
      _totalFileSize = 0;
    });
    _resubscribeProgress();
  }

  void _selectAsset(String id) {
    if (id == _assetId) return;
    setState(() => _assetId = id);
    _resetForSelection();
  }

  void _selectTier(bool download) {
    if (download == _download) return;
    setState(() => _download = download);
    _resetForSelection();
  }

  void _selectDownloadMode(VideoDownloadMode mode) {
    if (mode == _downloadMode) return;
    setState(() => _downloadMode = mode);
    _resetForSelection();
  }

  void _selectBitrate(String bitrate) {
    if (bitrate == _bitrate) return;
    setState(() => _bitrate = bitrate);
    _resetForSelection();
  }

  void _selectPrefetch(_Prefetch prefetch) {
    if (prefetch == _prefetch) return;
    setState(() => _prefetch = prefetch);
    _resetForSelection();
  }

  Future<void> _startPlayback() async {
    if (_loading) return;
    setState(() => _loading = true);

    // Reset the player but preserve the cache so warm replay is observable.
    _tearDown();

    final url = _url;
    final cacheKey = _cacheKey;

    final VideoPlayerController controller;
    if (_effectiveDownload) {
      controller = CachedVideoPlayerController.download(
        widget.cache,
        Uri.parse(url),
        getOptions: GetOptions(cacheKey: cacheKey),
      );
    } else {
      controller = CachedVideoPlayerController.streaming(
        widget.cache,
        Uri.parse(url),
        downloadMode: _hls ? VideoDownloadMode.progressive : _downloadMode,
        formatHint: switch (_asset.format) {
          'hls' => VideoFormat.hls,
          'dash' => VideoFormat.dash,
          _ => null,
        },
        getOptions: StreamingSessionOptions(
          cacheKey: cacheKey,
          bitrate: _hls && _bitrate != 'auto' ? _bitrate : null,
          prefetchBytes:
              !_hls && _prefetch == _Prefetch.bytes ? _kPrefetchBytes : 0,
          prefetchSeconds:
              !_hls && _prefetch == _Prefetch.seconds ? _kPrefetchSeconds : 0,
        ),
      );
    }

    controller.addListener(() {
      if (!mounted) return;
      setState(() {
        _position = controller.value.position;
        _duration = controller.value.duration;
        _playerState = _describeState(controller.value);
      });
    });

    try {
      await controller.initialize();
    } catch (_) {
      // The error is on controller.value; keep the message, drop the player.
      final String state = _describeState(controller.value);
      unawaited(controller.dispose());
      if (mounted) {
        setState(() {
          _loading = false;
          _playerState = state;
        });
      }
      return;
    }
    // Muted by default - this demo screen asserts caching/streaming behaviour,
    // not audio, and keeps parity with the muted e2e harness.
    await controller.setVolume(0);
    controller.play();

    if (!mounted) {
      unawaited(controller.dispose());
      return;
    }

    setState(() {
      _controller = controller;
      _initialized = true;
      _loading = false;
    });
  }

  String _describeState(VideoPlayerValue value) {
    if (value.hasError) return 'Error: ${value.errorDescription}';
    if (value.isBuffering) return 'Buffering...';
    if (value.isPlaying) return 'Playing';
    if (value.isCompleted) return 'Ended';
    if (value.isInitialized) return 'Paused';
    return 'Idle';
  }

  void _tearDown() {
    final controller = _controller;
    if (controller != null) unawaited(controller.dispose());
    _controller = null;
    setState(() {
      _initialized = false;
      _loading = false;
      _playerState = 'Idle';
      _position = Duration.zero;
      _duration = Duration.zero;
    });
  }

  Future<void> _clearCache() async {
    _tearDown();
    await widget.cache.clear();
    if (!mounted) return;
    setState(() {
      _cachedRanges = [];
      _cachedBytes = 0;
      _totalFileSize = 0;
    });
  }

  @override
  Widget build(BuildContext context) {
    final tt = Theme.of(context).textTheme;
    final cs = Theme.of(context).colorScheme;

    final displayTotal = _totalFileSize > 0
        ? _totalFileSize
        : (_cachedRanges.isNotEmpty
            ? _cachedRanges.map((r) => r.toBytes).reduce((a, b) => a > b ? a : b)
            : 0);
    final cachedPercent =
        displayTotal > 0 ? _cachedBytes / displayTotal * 100 : 0.0;

    return Scaffold(
      appBar: AppBar(
        title: const Text('Video Showcase'),
        actions: [
          IconButton(
            icon: const Icon(Icons.delete_outline),
            tooltip: 'Clear Cache',
            onPressed: _clearCache,
          ),
        ],
      ),
      body: SingleChildScrollView(
        padding: const EdgeInsets.all(16),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text(
              'Manual showcase of the video surface - cache-backed streaming, '
              'adaptive HLS, bitrate, prefetch, and live cache introspection.',
              style: tt.bodySmall?.copyWith(color: cs.onSurfaceVariant),
            ),
            const SizedBox(height: 12),

            // ── Source picker ──
            Card(
              child: Padding(
                padding: const EdgeInsets.all(12),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text('Source', style: tt.titleSmall),
                    const SizedBox(height: 8),
                    _chipRow<String>(
                      value: _assetId,
                      options: [
                        for (final id in showcaseAssetIds)
                          (id, videoAssets[id]!.label),
                      ],
                      onChanged: _selectAsset,
                    ),

                    _sectionLabel(tt, 'Tier'),
                    _chipRow<bool>(
                      value: _effectiveDownload,
                      disabled: _hls,
                      options: const [
                        (false, 'Stream while caching'),
                        (true, 'Download then play'),
                      ],
                      onChanged: _selectTier,
                    ),
                    if (_hls)
                      _hint(
                        tt,
                        cs,
                        'HLS is adaptive - always stream-while-cache (segments '
                        'cached as composite members).',
                      ),

                    if (!_effectiveDownload && !_hls) ...[
                      _sectionLabel(tt, 'Download mode'),
                      _chipRow<VideoDownloadMode>(
                        value: _downloadMode,
                        options: const [
                          (VideoDownloadMode.progressive,
                              'Progressive (~30s window)'),
                          (VideoDownloadMode.full, 'Full (entire file)'),
                        ],
                        onChanged: _selectDownloadMode,
                      ),
                      _sectionLabel(tt, 'Prefetch head'),
                      _chipRow<_Prefetch>(
                        value: _prefetch,
                        options: const [
                          (_Prefetch.none, 'None'),
                          (_Prefetch.bytes, '256KB'),
                          (_Prefetch.seconds, '3s'),
                        ],
                        onChanged: _selectPrefetch,
                      ),
                    ],

                    if (_hls) ...[
                      _sectionLabel(tt, 'Bitrate'),
                      _chipRow<String>(
                        value: _bitrate,
                        options: const [
                          ('auto', 'Auto (highest)'),
                          ('lowest', 'Lowest'),
                          ('500k', '500k cap'),
                        ],
                        onChanged: _selectBitrate,
                      ),
                      _hint(
                        tt,
                        cs,
                        _iosBitrateHint
                            ? 'iOS: bitrate is a hint (AVPlayer preferredPeakBitRate), not an exact cap.'
                            : 'Exact cap on ExoPlayer; a hint on iOS AVPlayer.',
                      ),
                    ],
                  ],
                ),
              ),
            ),

            const SizedBox(height: 12),

            // ── Player ──
            if (_initialized && _controller != null)
              GestureDetector(
                onTap: () {
                  if (_controller!.value.isPlaying) {
                    _controller!.pause();
                  } else {
                    _controller!.play();
                  }
                },
                child: ClipRRect(
                  borderRadius: BorderRadius.circular(12),
                  child: Stack(
                    alignment: Alignment.bottomCenter,
                    children: [
                      AspectRatio(
                        aspectRatio: _controller!.value.aspectRatio,
                        child: VideoPlayer(_controller!),
                      ),
                      _VideoOverlay(controller: _controller!),
                      _SeekableProgressBar(
                        position: _position,
                        duration: _duration,
                        onSeek: (fraction) {
                          if (_duration > Duration.zero) {
                            _controller!.seekTo(Duration(
                              milliseconds:
                                  (fraction * _duration.inMilliseconds).toInt(),
                            ));
                          }
                        },
                      ),
                    ],
                  ),
                ),
              )
            else
              GestureDetector(
                onTap: _loading ? null : _startPlayback,
                child: AspectRatio(
                  aspectRatio: 16 / 9,
                  child: Container(
                    decoration: BoxDecoration(
                      color: Colors.grey.shade900,
                      borderRadius: BorderRadius.circular(12),
                    ),
                    child: Center(
                      child: _loading
                          ? const CircularProgressIndicator()
                          : Column(
                              mainAxisSize: MainAxisSize.min,
                              children: [
                                Icon(
                                  Icons.play_arrow,
                                  size: 48,
                                  color: Colors.white.withValues(alpha: 0.5),
                                ),
                                const SizedBox(height: 8),
                                Text(
                                  'Tap to ${_effectiveDownload ? 'download & play' : 'stream'} ${_asset.label}',
                                  textAlign: TextAlign.center,
                                  style: tt.bodySmall?.copyWith(
                                    color: Colors.white.withValues(alpha: 0.5),
                                  ),
                                ),
                              ],
                            ),
                    ),
                  ),
                ),
              ),

            const SizedBox(height: 12),

            // ── Cache buffer bar ──
            Text('Cache Buffer', style: tt.labelMedium),
            const SizedBox(height: 4),
            _SparseBufferBar(
              cachedRanges: _cachedRanges,
              totalSize: displayTotal,
              playbackPosition: _position,
              playbackDuration: _duration,
            ),
            if (_cachedBytes > 0)
              Padding(
                padding: const EdgeInsets.only(top: 4),
                child: Row(
                  mainAxisAlignment: MainAxisAlignment.spaceBetween,
                  children: [
                    Text('${_formatBytes(_cachedBytes)} cached',
                        style: tt.bodySmall),
                    Text('${cachedPercent.toStringAsFixed(1)}%',
                        style: tt.bodySmall),
                    Text(displayTotal > 0 ? _formatBytes(displayTotal) : '?',
                        style: tt.bodySmall),
                  ],
                ),
              ),

            const SizedBox(height: 12),

            // ── Playback card ──
            Card(
              child: Padding(
                padding: const EdgeInsets.all(12),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text('Playback', style: tt.titleSmall),
                    const SizedBox(height: 4),
                    _InfoRow(
                      label: 'Position',
                      value:
                          '${_formatDuration(_position)} / ${_formatDuration(_duration)}',
                    ),
                    _InfoRow(
                      label: 'Buffered',
                      value: displayTotal > 0
                          ? '${cachedPercent.toStringAsFixed(1)}%'
                          : '-',
                    ),
                    _InfoRow(label: 'State', value: _playerState),
                    _InfoRow(
                      label: 'Tier',
                      value: _effectiveDownload
                          ? 'Download then play'
                          : 'Stream while caching',
                    ),
                    _InfoRow(label: 'Entry key', value: _cacheKey),
                  ],
                ),
              ),
            ),

            const SizedBox(height: 8),

            // ── Cache stats card ──
            if (_stats != null)
              Card(
                child: Padding(
                  padding: const EdgeInsets.all(12),
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text('Cache Stats', style: tt.titleSmall),
                      const SizedBox(height: 4),
                      _InfoRow(
                        label: 'Total Cached',
                        value: _formatBytes(_stats!.totalSizeBytes),
                      ),
                      _InfoRow(label: 'Entries', value: '${_stats!.entryCount}'),
                      _InfoRow(
                          label: 'Active DL',
                          value: '${_stats!.activeDownloads}'),
                      _InfoRow(
                          label: 'Queued DL',
                          value: '${_stats!.queuedDownloads}'),
                      if (_cachedBytes > 0 || _totalFileSize > 0) ...[
                        const Divider(height: 12),
                        _InfoRow(
                          label: 'Video Cached',
                          value: _formatBytes(_cachedBytes),
                        ),
                        _InfoRow(
                          label: 'Video Total',
                          value: _totalFileSize > 0
                              ? _formatBytes(_totalFileSize)
                              : 'Unknown',
                        ),
                      ],
                    ],
                  ),
                ),
              ),

            const SizedBox(height: 8),

            // ── Cached ranges ──
            if (_cachedRanges.isNotEmpty)
              Card(
                child: Padding(
                  padding: const EdgeInsets.all(12),
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(
                        'Cached Ranges (${_cachedRanges.length})',
                        style: tt.titleSmall,
                      ),
                      const SizedBox(height: 4),
                      ..._cachedRanges
                          .take(10)
                          .toList()
                          .asMap()
                          .entries
                          .map((e) {
                        final i = e.key;
                        final r = e.value;
                        return Text(
                          '#${i + 1}: ${_formatBytes(r.fromBytes)} -> ${_formatBytes(r.toBytes)} (${_formatBytes(r.length)})',
                          style:
                              tt.bodySmall?.copyWith(fontFamily: 'monospace'),
                        );
                      }),
                      if (_cachedRanges.length > 10)
                        Text(
                          '... and ${_cachedRanges.length - 10} more',
                          style: tt.bodySmall
                              ?.copyWith(color: cs.onSurfaceVariant),
                        ),
                    ],
                  ),
                ),
              ),

            const SizedBox(height: 12),

            // ── Transport ──
            Row(
              children: [
                Expanded(
                  child: FilledButton.icon(
                    onPressed: _loading
                        ? null
                        : () {
                            if (_controller == null) {
                              _startPlayback();
                            } else if (_controller!.value.isPlaying) {
                              _controller!.pause();
                            } else {
                              _controller!.play();
                            }
                          },
                    icon: Icon(_controller?.value.isPlaying == true
                        ? Icons.pause
                        : Icons.play_arrow),
                    label: Text(
                        _controller?.value.isPlaying == true ? 'Pause' : 'Play'),
                  ),
                ),
                const SizedBox(width: 8),
                Expanded(
                  child: OutlinedButton(
                    onPressed: _controller != null
                        ? () => _controller!.seekTo(Duration.zero)
                        : null,
                    child: const Text('Restart'),
                  ),
                ),
              ],
            ),
            const SizedBox(height: 8),
            Row(
              children: [
                Expanded(
                  child: OutlinedButton(
                    onPressed: _controller != null && _duration > Duration.zero
                        ? () => _controller!.seekTo(Duration(
                            milliseconds:
                                (_duration.inMilliseconds * 0.5).toInt()))
                        : null,
                    child: const Text('Seek 50%'),
                  ),
                ),
                const SizedBox(width: 8),
                Expanded(
                  child: OutlinedButton(
                    onPressed: _controller != null && _duration > Duration.zero
                        ? () => _controller!.seekTo(Duration(
                            milliseconds:
                                (_duration.inMilliseconds * 0.75).toInt()))
                        : null,
                    child: const Text('Seek 75%'),
                  ),
                ),
              ],
            ),
            const SizedBox(height: 8),
            OutlinedButton(
              onPressed: _clearCache,
              style: OutlinedButton.styleFrom(foregroundColor: cs.error),
              child: const SizedBox(
                width: double.infinity,
                child: Center(child: Text('Clear Cache')),
              ),
            ),

            const SizedBox(height: 80),
          ],
        ),
      ),
    );
  }

  Widget _sectionLabel(TextTheme tt, String text) {
    return Padding(
      padding: const EdgeInsets.only(top: 12, bottom: 4),
      child: Text(text, style: tt.labelMedium),
    );
  }

  Widget _hint(TextTheme tt, ColorScheme cs, String text) {
    return Padding(
      padding: const EdgeInsets.only(top: 6),
      child: Text(
        text,
        style: tt.bodySmall
            ?.copyWith(color: cs.onSurfaceVariant, fontStyle: FontStyle.italic),
      ),
    );
  }

  Widget _chipRow<T>({
    required T value,
    required List<(T, String)> options,
    required ValueChanged<T> onChanged,
    bool disabled = false,
  }) {
    return Wrap(
      spacing: 8,
      runSpacing: 8,
      children: [
        for (final option in options)
          ChoiceChip(
            selected: option.$1 == value,
            onSelected: disabled ? null : (_) => onChanged(option.$1),
            label: Text(option.$2),
          ),
      ],
    );
  }

  String _formatBytes(int bytes) {
    if (bytes < 1024) return '$bytes B';
    if (bytes < 1048576) return '${(bytes / 1024).toStringAsFixed(0)} KB';
    return '${(bytes / 1048576).toStringAsFixed(1)} MB';
  }

  String _formatDuration(Duration d) {
    final m = d.inMinutes.remainder(60).toString().padLeft(2, '0');
    final s = d.inSeconds.remainder(60).toString().padLeft(2, '0');
    return '${d.inHours > 0 ? "${d.inHours}:" : ""}$m:$s';
  }
}

class _SparseBufferBar extends StatelessWidget {
  final List<ByteRange> cachedRanges;
  final int totalSize;
  final Duration playbackPosition;
  final Duration playbackDuration;

  const _SparseBufferBar({
    required this.cachedRanges,
    required this.totalSize,
    required this.playbackPosition,
    required this.playbackDuration,
  });

  @override
  Widget build(BuildContext context) {
    return SizedBox(
      height: 24,
      child: LayoutBuilder(builder: (context, constraints) {
        final barWidth = constraints.maxWidth;
        return ClipRRect(
          borderRadius: BorderRadius.circular(4),
          child: Stack(
            children: [
              Container(color: const Color(0xFF333333)),
              if (totalSize > 0)
                ...cachedRanges.map((range) {
                  final startFrac = (range.fromBytes / totalSize).clamp(0.0, 1.0);
                  final endFrac = (range.toBytes / totalSize).clamp(0.0, 1.0);
                  final widthFrac = (endFrac - startFrac).clamp(0.002, 1.0);
                  return Positioned(
                    left: startFrac * barWidth,
                    width: widthFrac * barWidth,
                    top: 0,
                    bottom: 0,
                    child: Container(
                      color: const Color(0xFF4CAF50).withValues(alpha: 0.7),
                    ),
                  );
                }),
              if (playbackDuration > Duration.zero)
                Positioned(
                  left: (playbackPosition.inMilliseconds /
                              playbackDuration.inMilliseconds)
                          .clamp(0.0, 1.0) *
                      barWidth,
                  width: 2,
                  top: 0,
                  bottom: 0,
                  child: Container(color: Colors.white),
                ),
            ],
          ),
        );
      }),
    );
  }
}

class _SeekableProgressBar extends StatelessWidget {
  final Duration position;
  final Duration duration;
  final ValueChanged<double>? onSeek;

  const _SeekableProgressBar({
    required this.position,
    required this.duration,
    this.onSeek,
  });

  @override
  Widget build(BuildContext context) {
    final progress = duration.inMilliseconds > 0
        ? (position.inMilliseconds / duration.inMilliseconds).clamp(0.0, 1.0)
        : 0.0;
    return GestureDetector(
      behavior: HitTestBehavior.opaque,
      onTapDown: (details) => _seekFromTap(details, context),
      onHorizontalDragUpdate: (details) => _seekFromDrag(details, context),
      child: SizedBox(
        height: 24,
        child: Align(
          alignment: Alignment.bottomCenter,
          child: SizedBox(
            height: 4,
            child: LinearProgressIndicator(
              value: progress,
              backgroundColor: Colors.white24,
              valueColor: const AlwaysStoppedAnimation(Colors.white),
            ),
          ),
        ),
      ),
    );
  }

  void _seekFromTap(TapDownDetails details, BuildContext context) {
    final box = context.findRenderObject() as RenderBox;
    final fraction = (details.localPosition.dx / box.size.width).clamp(0.0, 1.0);
    onSeek?.call(fraction);
  }

  void _seekFromDrag(DragUpdateDetails details, BuildContext context) {
    final box = context.findRenderObject() as RenderBox;
    final fraction = (details.localPosition.dx / box.size.width).clamp(0.0, 1.0);
    onSeek?.call(fraction);
  }
}

class _VideoOverlay extends StatelessWidget {
  final VideoPlayerController controller;
  const _VideoOverlay({required this.controller});

  @override
  Widget build(BuildContext context) {
    return ListenableBuilder(
      listenable: controller,
      builder: (context, _) {
        final pos = controller.value.position;
        final dur = controller.value.duration;
        return Positioned(
          top: 8,
          right: 8,
          child: Container(
            padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 4),
            decoration: BoxDecoration(
              color: Colors.black54,
              borderRadius: BorderRadius.circular(4),
            ),
            child: Text(
              '${_formatDuration(pos)} / ${_formatDuration(dur)}',
              style: const TextStyle(color: Colors.white, fontSize: 12),
            ),
          ),
        );
      },
    );
  }

  String _formatDuration(Duration d) {
    final m = d.inMinutes.remainder(60).toString().padLeft(2, '0');
    final s = d.inSeconds.remainder(60).toString().padLeft(2, '0');
    return '${d.inHours > 0 ? "${d.inHours}:" : ""}$m:$s';
  }
}

class _InfoRow extends StatelessWidget {
  final String label;
  final String value;
  const _InfoRow({required this.label, required this.value});

  @override
  Widget build(BuildContext context) {
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 2),
      child: Row(
        mainAxisAlignment: MainAxisAlignment.spaceBetween,
        children: [
          Text(label, style: Theme.of(context).textTheme.bodySmall),
          Flexible(
            child: Text(
              value,
              textAlign: TextAlign.right,
              overflow: TextOverflow.ellipsis,
              style: Theme.of(context).textTheme.bodySmall?.copyWith(
                    fontWeight: FontWeight.bold,
                    fontFamily: 'monospace',
                  ),
            ),
          ),
        ],
      ),
    );
  }
}
