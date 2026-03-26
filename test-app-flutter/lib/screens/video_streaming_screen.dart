import 'dart:async';
import 'package:flutter/material.dart';
import 'package:video_player/video_player.dart';
import 'package:flutter_media_cache/flutter_media_cache.dart';
import '../demo_config.dart';

class VideoStreamingScreen extends StatefulWidget {
  final MediaCache cache;
  const VideoStreamingScreen({super.key, required this.cache});
  @override
  State<VideoStreamingScreen> createState() => _VideoStreamingScreenState();
}

class _VideoStreamingScreenState extends State<VideoStreamingScreen> {
  VideoPlayerController? _controller;
  StreamingSession? _session;
  Timer? _pollTimer;
  CacheStats? _stats;
  List<ByteRange> _cachedRanges = [];
  int _cachedBytes = 0;
  int _totalFileSize = 0;
  bool _initialized = false;
  bool _loading = false;
  VideoPrefetchStrategy _prefetchStrategy = VideoPrefetchStrategy.progressive;
  Duration _position = Duration.zero;
  Duration _duration = Duration.zero;
  String _playerState = 'Idle';

  @override
  void initState() {
    super.initState();
    _pollTimer = Timer.periodic(const Duration(milliseconds: 250), (_) {
      if (!mounted) return;
      _refreshCacheState();
    });
  }

  @override
  void dispose() {
    _pollTimer?.cancel();
    _tearDown();
    super.dispose();
  }

  void _refreshCacheState() {
    try {
      final stats = widget.cache.stats();
      final ranges = widget.cache.bufferedRanges(DemoConfig.videoUrl);
      final bytes = ranges.fold<int>(0, (sum, r) => sum + r.length);

      int resolvedTotal = _totalFileSize;
      try {
        final ts = widget.cache.getTotalSize(DemoConfig.videoUrl);
        if (ts > 0) resolvedTotal = ts;
      } catch (_) {}

      setState(() {
        _stats = stats;
        _cachedRanges = ranges;
        _cachedBytes = bytes;
        if (resolvedTotal > 0) _totalFileSize = resolvedTotal;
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
    widget.cache.clear();

    final session = widget.cache.createStreamingSession(
      DemoConfig.videoUrl,
      DemoConfig.videoUrl,
      prefetchStrategy: _prefetchStrategy,
    );
    _session = session;

    if (_prefetchStrategy == VideoPrefetchStrategy.full) {
      session.requestRange(0, -1);
    } else {
      session.requestRange(0, 5 * 1024 * 1024);
    }

    await Future.delayed(const Duration(milliseconds: 500));

    final controller =
        VideoPlayerController.networkUrl(Uri.parse(DemoConfig.videoUrl));
    await controller.initialize();

    controller.addListener(() {
      if (!mounted) return;
      final value = controller.value;
      setState(() {
        _position = value.position;
        _duration = value.duration;
        _playerState = _describeState(value);
      });

      if (_prefetchStrategy == VideoPrefetchStrategy.progressive &&
          _session != null) {
        _requestProgressiveRange(value.position, value.duration);
      }
    });

    controller.play();

    setState(() {
      _controller = controller;
      _initialized = true;
      _loading = false;
    });
  }

  void _requestProgressiveRange(Duration position, Duration duration) {
    if (duration.inMilliseconds <= 0) return;
    final posBytes = _estimateByteOffset(position, duration);
    final windowEnd = posBytes + 5 * 1024 * 1024;
    _session!.requestRange(posBytes, windowEnd);
  }

  int _estimateByteOffset(Duration position, Duration duration) {
    if (duration.inMilliseconds <= 0) return 0;

    final total = _totalFileSize > 0
        ? _totalFileSize
        : (_cachedRanges.isNotEmpty
            ? _cachedRanges.map((r) => r.end).reduce((a, b) => a > b ? a : b)
            : 0);
    if (total <= 0) return 0;

    return (position.inMilliseconds / duration.inMilliseconds * total).round();
  }

  String _describeState(VideoPlayerValue value) {
    if (value.isBuffering) return 'Buffering...';
    if (value.isPlaying) return 'Playing';
    if (value.position >= value.duration &&
        value.duration > Duration.zero) return 'Ended';
    if (value.isInitialized) return 'Paused';
    return 'Idle';
  }

  void _tearDown() {
    _controller?.dispose();
    _controller = null;
    _session?.destroy();
    _session = null;
    setState(() {
      _initialized = false;
      _playerState = 'Idle';
      _position = Duration.zero;
      _duration = Duration.zero;
    });
  }

  void _changeStrategy(VideoPrefetchStrategy strategy) {
    if (strategy == _prefetchStrategy) return;
    _tearDown();
    widget.cache.clear();
    setState(() {
      _prefetchStrategy = strategy;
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
            onPressed: () {
              _tearDown();
              widget.cache.clear();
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
              'Play-while-cache · libmediacache',
              style: tt.bodySmall?.copyWith(color: cs.onSurfaceVariant),
            ),
            const SizedBox(height: 12),

            Row(
              children: [
                FilterChip(
                  selected:
                      _prefetchStrategy == VideoPrefetchStrategy.progressive,
                  onSelected: (_) =>
                      _changeStrategy(VideoPrefetchStrategy.progressive),
                  label: const Text('Progressive'),
                ),
                const SizedBox(width: 8),
                FilterChip(
                  selected: _prefetchStrategy == VideoPrefetchStrategy.full,
                  onSelected: (_) =>
                      _changeStrategy(VideoPrefetchStrategy.full),
                  label: const Text('Full'),
                ),
              ],
            ),
            const SizedBox(height: 4),
            Text(
              _prefetchStrategy == VideoPrefetchStrategy.full
                  ? 'Downloads entire file from byte 0 — caches for offline.'
                  : 'Downloads ~30s ahead of playback. Pauses when player pauses.',
              style: tt.bodySmall?.copyWith(color: cs.onSurfaceVariant),
            ),

            const SizedBox(height: 12),

            if (_initialized && _controller != null)
              AspectRatio(
                aspectRatio: _controller!.value.aspectRatio,
                child: ClipRRect(
                  borderRadius: BorderRadius.circular(12),
                  child: Stack(
                    alignment: Alignment.bottomCenter,
                    children: [
                      VideoPlayer(_controller!),
                      _VideoOverlay(controller: _controller!),
                      VideoProgressIndicator(
                        _controller!,
                        allowScrubbing: true,
                        padding: const EdgeInsets.only(top: 24),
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
                              _session?.playerIdle();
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
              onPressed: () {
                _tearDown();
                widget.cache.clear();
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

class _VideoOverlay extends StatelessWidget {
  final VideoPlayerController controller;
  const _VideoOverlay({required this.controller});

  @override
  Widget build(BuildContext context) {
    return ValueListenableBuilder(
      valueListenable: controller,
      builder: (context, value, child) {
        final pos = value.position;
        final dur = value.duration;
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
