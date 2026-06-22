import 'dart:async';
import 'package:flutter/material.dart';
import 'package:flutter_media_cache/flutter_media_cache.dart' hide VideoDownloadMode;
import 'package:flutter_cached_video_player/flutter_cached_video_player.dart';
import '../demo_config.dart';

class VideoStreamingScreen extends StatefulWidget {
  final MediaCache cache;
  const VideoStreamingScreen({super.key, required this.cache});
  @override
  State<VideoStreamingScreen> createState() => _VideoStreamingScreenState();
}

class _VideoStreamingScreenState extends State<VideoStreamingScreen> {
  CachedVideoPlayerController? _controller;
  Timer? _pollTimer;
  StreamSubscription<CacheProgress>? _progressSub;
  CacheStats? _stats;
  List<ByteRange> _cachedRanges = [];
  int _cachedBytes = 0;
  int _totalFileSize = 0;
  bool _initialized = false;
  bool _loading = false;
  bool _simpleTier = false;
  VideoDownloadMode _downloadMode = VideoDownloadMode.progressive;
  Duration _position = Duration.zero;
  Duration _duration = Duration.zero;
  String _playerState = 'Idle';

  @override
  void initState() {
    super.initState();
    // Cache-wide stats + player position still come from a light timer; the
    // per-video cached ranges/bytes/total now arrive via the push stream below.
    _pollTimer = Timer.periodic(const Duration(milliseconds: 250), (_) {
      if (!mounted) return;
      _refreshCacheState();
    });
    // Push-driven cache progress (cached bytes / percent / byte ranges) for the
    // buffer bar — replaces the old bufferedRanges()/getTotalSize() polling.
    _progressSub =
        widget.cache.cacheProgressStream(DemoConfig.videoUrl).listen((p) {
      if (!mounted) return;
      setState(() {
        _cachedRanges = p.ranges;
        _cachedBytes = p.cachedBytes;
        if (p.totalSize > 0) _totalFileSize = p.totalSize;
      });
    });
  }

  @override
  void dispose() {
    _pollTimer?.cancel();
    _progressSub?.cancel();
    _tearDown();
    super.dispose();
  }

  Future<void> _refreshCacheState() async {
    try {
      final stats = await widget.cache.stats();
      if (!mounted) return;
      setState(() {
        _stats = stats;
      });
    } catch (_) {}

    if (_controller != null) {
      setState(() {
        _position = _controller!.value.position;
        _duration = _controller!.value.duration;
      });
    }
  }

  Future<void> _startPlayback() async {
    if (_loading) return;
    setState(() => _loading = true);

    _tearDown();
    await widget.cache.clear();

    final controller = _simpleTier
        ? CachedVideoPlayerController.download(
            cache: widget.cache,
            url: DemoConfig.videoUrl,
          )
        : CachedVideoPlayerController(
            cache: widget.cache,
            url: DemoConfig.videoUrl,
            downloadMode: _downloadMode,
          );

    controller.addListener(() {
      if (!mounted) return;
      setState(() {
        _position = controller.value.position;
        _duration = controller.value.duration;
        _playerState = _describeState(controller.value);
      });
    });

    await controller.initialize();
    controller.play();

    if (!mounted) {
      controller.dispose();
      return;
    }

    setState(() {
      _controller = controller;
      _initialized = true;
      _loading = false;
    });
  }

  String _describeState(CachedVideoPlayerValue value) {
    if (value.isBuffering) return 'Buffering...';
    if (value.isPlaying) return 'Playing';
    if (value.state == CachedVideoPlayerState.ended) return 'Ended';
    if (value.state == CachedVideoPlayerState.ready ||
        value.state == CachedVideoPlayerState.paused) return 'Paused';
    if (value.state == CachedVideoPlayerState.error) return 'Error: ${value.errorMessage}';
    return 'Idle';
  }

  void _tearDown() {
    _controller?.dispose();
    _controller = null;
    setState(() {
      _initialized = false;
      _playerState = 'Idle';
      _position = Duration.zero;
      _duration = Duration.zero;
    });
  }

  Future<void> _changeStrategy(VideoDownloadMode strategy) async {
    if (strategy == _downloadMode) return;
    _tearDown();
    await widget.cache.clear();
    setState(() {
      _downloadMode = strategy;
      _cachedRanges = [];
      _cachedBytes = 0;
      _totalFileSize = 0;
    });
  }

  Future<void> _changeTier(bool simple) async {
    if (simple == _simpleTier) return;
    _tearDown();
    await widget.cache.clear();
    setState(() {
      _simpleTier = simple;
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
            ? _cachedRanges.map((r) => r.end).reduce((a, b) => a > b ? a : b)
            : 0);

    return Scaffold(
      appBar: AppBar(
        title: const Text('Video Streaming'),
        actions: [
          IconButton(
            icon: const Icon(Icons.delete_outline),
            tooltip: 'Clear Cache',
            onPressed: () async {
              _tearDown();
              await widget.cache.clear();
              setState(() {
                _cachedRanges = [];
                _cachedBytes = 0;
                _totalFileSize = 0;
              });
            },
          ),
        ],
      ),
      body: SingleChildScrollView(
        padding: const EdgeInsets.all(16),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text(
              'Cache-backed video · single HTTP stream',
              style: tt.bodySmall?.copyWith(color: cs.onSurfaceVariant),
            ),
            const SizedBox(height: 12),

            Row(
              children: [
                ChoiceChip(
                  selected: !_simpleTier,
                  onSelected: (_) => _changeTier(false),
                  label: const Text('Stream while caching'),
                ),
                const SizedBox(width: 8),
                ChoiceChip(
                  selected: _simpleTier,
                  onSelected: (_) => _changeTier(true),
                  label: const Text('Download then play'),
                ),
              ],
            ),
            const SizedBox(height: 8),

            if (!_simpleTier) ...[
              Row(
                children: [
                  FilterChip(
                    selected:
                        _downloadMode == VideoDownloadMode.progressive,
                    onSelected: (_) =>
                        _changeStrategy(VideoDownloadMode.progressive),
                    label: const Text('Progressive'),
                  ),
                  const SizedBox(width: 8),
                  FilterChip(
                    selected: _downloadMode == VideoDownloadMode.full,
                    onSelected: (_) =>
                        _changeStrategy(VideoDownloadMode.full),
                    label: const Text('Full'),
                  ),
                ],
              ),
              const SizedBox(height: 4),
              Text(
                _downloadMode == VideoDownloadMode.full
                    ? 'Downloads entire file from byte 0 — caches for offline.'
                    : 'Downloads ~30s ahead of playback. Pauses when player pauses.',
                style: tt.bodySmall?.copyWith(color: cs.onSurfaceVariant),
              ),
            ] else
              Text(
                'Downloads the whole file via cache.get(), then plays the '
                'finished local file with the stock player — no cache data '
                'source in the playback path.',
                style: tt.bodySmall?.copyWith(color: cs.onSurfaceVariant),
              ),

            const SizedBox(height: 12),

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
                      CachedVideoPlayer(controller: _controller!),
                      _VideoOverlay(controller: _controller!),
                      _SeekableProgressBar(
                        position: _position,
                        duration: _duration,
                        onSeek: (fraction) {
                          if (_duration > Duration.zero) {
                            _controller!.seekTo(Duration(
                              milliseconds: (fraction * _duration.inMilliseconds).toInt(),
                            ));
                          }
                        },
                      ),
                    ],
                  ),
                ),
              )
            else
              AspectRatio(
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
                                'Tap Play to start streaming',
                                style: tt.bodySmall?.copyWith(
                                  color: Colors.white.withValues(alpha: 0.5),
                                ),
                              ),
                            ],
                          ),
                  ),
                ),
              ),

            const SizedBox(height: 12),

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
                    Text(
                      '${_formatBytes(_cachedBytes)} cached',
                      style: tt.bodySmall,
                    ),
                    if (displayTotal > 0)
                      Text(
                        '/ ${_formatBytes(displayTotal)}',
                        style: tt.bodySmall,
                      ),
                  ],
                ),
              ),

            const SizedBox(height: 12),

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
                          ? '${(_cachedBytes / displayTotal * 100).toStringAsFixed(1)}%'
                          : '-',
                    ),
                    _InfoRow(label: 'State', value: _playerState),
                  ],
                ),
              ),
            ),

            const SizedBox(height: 8),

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
                        value: _formatBytes(_stats!.totalSize),
                      ),
                      _InfoRow(
                        label: 'Entries',
                        value: '${_stats!.entryCount}',
                      ),
                      _InfoRow(
                        label: 'Active DL',
                        value: '${_stats!.activeDownloads}',
                      ),
                      _InfoRow(
                        label: 'Queued DL',
                        value: '${_stats!.queuedDownloads}',
                      ),
                      if (_cachedBytes > 0 || _totalFileSize > 0) ...[
                        const SizedBox(height: 4),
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
                          '#${i + 1}: ${_formatBytes(r.start)} -> ${_formatBytes(r.end)} (${_formatBytes(r.length)})',
                          style: tt.bodySmall?.copyWith(
                            fontFamily: 'monospace',
                          ),
                        );
                      }),
                      if (_cachedRanges.length > 10)
                        Text(
                          '... and ${_cachedRanges.length - 10} more',
                          style: tt.bodySmall?.copyWith(
                            color: cs.onSurfaceVariant,
                          ),
                        ),
                    ],
                  ),
                ),
              ),

            const SizedBox(height: 12),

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
                    label: Text(_controller?.value.isPlaying == true
                        ? 'Pause'
                        : 'Play'),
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
              onPressed: () async {
                _tearDown();
                await widget.cache.clear();
                setState(() {
                  _cachedRanges = [];
                  _cachedBytes = 0;
                  _totalFileSize = 0;
                });
              },
              style: OutlinedButton.styleFrom(
                foregroundColor: Theme.of(context).colorScheme.error,
              ),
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
                  final startFrac =
                      (range.start / totalSize).clamp(0.0, 1.0);
                  final endFrac = (range.end / totalSize).clamp(0.0, 1.0);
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
  final CachedVideoPlayerController controller;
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
          Text(
            value,
            style: Theme.of(context).textTheme.bodySmall?.copyWith(
                  fontWeight: FontWeight.bold,
                  fontFamily: 'monospace',
                ),
          ),
        ],
      ),
    );
  }
}
