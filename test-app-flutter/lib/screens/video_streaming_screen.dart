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
  late VideoPlayerController _controller;
  Timer? _pollTimer;
  CacheStats? _stats;
  List<CacheEntry> _entries = [];
  bool _cacheTriggered = false;
  bool _initialized = false;

  @override
  void initState() {
    super.initState();
    _controller =
        VideoPlayerController.networkUrl(Uri.parse(DemoConfig.videoUrl))
          ..initialize().then((_) {
            if (mounted) setState(() => _initialized = true);
          });

    _pollTimer = Timer.periodic(const Duration(milliseconds: 500), (_) {
      if (!mounted) return;
      setState(() {
        _stats = widget.cache.stats();
        _entries = widget.cache.listAll();
      });
    });
  }

  @override
  void dispose() {
    _pollTimer?.cancel();
    _controller.dispose();
    super.dispose();
  }

  void _triggerCaching() {
    widget.cache.enqueueDownload('demo-video', DemoConfig.videoUrl);
    setState(() => _cacheTriggered = true);
  }

  @override
  Widget build(BuildContext context) {
    final tt = Theme.of(context).textTheme;
    final videoEntry = _entries
        .where((e) => e.url.contains('BigBuckBunny'))
        .firstOrNull;
    final cachedPercent = videoEntry != null && videoEntry.totalSize > 0
        ? (videoEntry.cachedBytes / videoEntry.totalSize * 100)
        : 0.0;

    return Scaffold(
      appBar: AppBar(title: const Text('Video Streaming')),
      body: SingleChildScrollView(
        padding: const EdgeInsets.all(16),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text('video_player + MediaCache',
                style: tt.bodySmall?.copyWith(color: Colors.grey)),
            const SizedBox(height: 12),

            // Player
            if (_initialized)
              AspectRatio(
                aspectRatio: _controller.value.aspectRatio,
                child: ClipRRect(
                  borderRadius: BorderRadius.circular(12),
                  child: Stack(
                    alignment: Alignment.bottomCenter,
                    children: [
                      VideoPlayer(_controller),
                      _VideoOverlay(controller: _controller),
                      VideoProgressIndicator(
                        _controller,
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
                  child: const Center(child: CircularProgressIndicator()),
                ),
              ),

            const SizedBox(height: 16),

            // Cache buffer bar
            Text('Cache Buffer', style: tt.labelMedium),
            const SizedBox(height: 4),
            ClipRRect(
              borderRadius: BorderRadius.circular(4),
              child: LinearProgressIndicator(
                value: cachedPercent / 100,
                backgroundColor: Colors.grey.shade800,
                valueColor:
                    AlwaysStoppedAnimation(Colors.green.withValues(alpha: 0.7)),
                minHeight: 20,
              ),
            ),
            const SizedBox(height: 4),
            Row(
              mainAxisAlignment: MainAxisAlignment.spaceBetween,
              children: [
                Text(
                  '${cachedPercent.toStringAsFixed(1)}% cached',
                  style: tt.bodySmall,
                ),
                if (videoEntry != null)
                  Text(
                    '${_formatBytes(videoEntry.cachedBytes)} / ${_formatBytes(videoEntry.totalSize)}',
                    style: tt.bodySmall,
                  ),
              ],
            ),

            const SizedBox(height: 16),

            // Stats card
            Card(
              child: Padding(
                padding: const EdgeInsets.all(16),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text('Cache Stats', style: tt.titleSmall),
                    const SizedBox(height: 8),
                    if (_stats != null) ...[
                      _StatRow(
                          label: 'Total Size',
                          value: _formatBytes(_stats!.totalSize)),
                      _StatRow(
                          label: 'Entries',
                          value: '${_stats!.entryCount}'),
                      _StatRow(
                          label: 'Active DL',
                          value: '${_stats!.activeDownloads}'),
                      _StatRow(
                          label: 'Queued',
                          value: '${_stats!.queuedDownloads}'),
                      _StatRow(
                          label: 'Usage',
                          value:
                              '${_stats!.usagePercent.toStringAsFixed(1)}%'),
                    ],
                  ],
                ),
              ),
            ),

            const SizedBox(height: 16),

            // Controls
            Wrap(
              spacing: 8,
              runSpacing: 8,
              children: [
                FilledButton.icon(
                  onPressed: () {
                    setState(() {
                      _controller.value.isPlaying
                          ? _controller.pause()
                          : _controller.play();
                    });
                  },
                  icon: Icon(_controller.value.isPlaying
                      ? Icons.pause
                      : Icons.play_arrow),
                  label: Text(
                      _controller.value.isPlaying ? 'Pause' : 'Play'),
                ),
                OutlinedButton(
                  onPressed: () => _controller.seekTo(Duration.zero),
                  child: const Text('Restart'),
                ),
                OutlinedButton(
                  onPressed: () => _controller.seekTo(Duration(
                    milliseconds:
                        (_controller.value.duration.inMilliseconds * 0.5)
                            .toInt(),
                  )),
                  child: const Text('Seek 50%'),
                ),
                if (!_cacheTriggered)
                  FilledButton.tonal(
                    onPressed: _triggerCaching,
                    child: const Row(
                      mainAxisSize: MainAxisSize.min,
                      children: [
                        Icon(Icons.download, size: 18),
                        SizedBox(width: 6),
                        Text('Cache Video'),
                      ],
                    ),
                  ),
                OutlinedButton(
                  onPressed: () {
                    widget.cache.clear();
                    setState(() => _cacheTriggered = false);
                  },
                  child: const Text('Clear Cache'),
                ),
              ],
            ),

            const SizedBox(height: 16),

            // Entry list
            if (_entries.isNotEmpty) ...[
              Text('All Cache Entries', style: tt.titleSmall),
              const SizedBox(height: 8),
              ..._entries.map((e) {
                final pct = e.totalSize > 0
                    ? (e.cachedBytes / e.totalSize * 100)
                    : 0.0;
                return Card(
                  margin: const EdgeInsets.only(bottom: 4),
                  child: ListTile(
                    dense: true,
                    leading: Icon(
                      e.complete ? Icons.check_circle : Icons.downloading,
                      color: e.complete
                          ? Colors.greenAccent
                          : Colors.orangeAccent,
                      size: 18,
                    ),
                    title: Text(
                      e.key,
                      style: tt.bodySmall,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                    ),
                    subtitle: Text(
                      '${_formatBytes(e.cachedBytes)} / ${_formatBytes(e.totalSize)} (${pct.toStringAsFixed(1)}%)',
                      style: tt.labelSmall,
                    ),
                  ),
                );
              }),
            ],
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

class _StatRow extends StatelessWidget {
  final String label;
  final String value;
  const _StatRow({required this.label, required this.value});

  @override
  Widget build(BuildContext context) {
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 2),
      child: Row(
        mainAxisAlignment: MainAxisAlignment.spaceBetween,
        children: [
          Text(label, style: Theme.of(context).textTheme.bodySmall),
          Text(value,
              style: Theme.of(context)
                  .textTheme
                  .bodySmall
                  ?.copyWith(fontWeight: FontWeight.bold)),
        ],
      ),
    );
  }
}
