import 'dart:async';
import 'package:flutter/material.dart';
import 'package:media_cache/media_cache.dart';
import '../demo_config.dart';

class DownloadsScreen extends StatefulWidget {
  final MediaCache cache;
  const DownloadsScreen({super.key, required this.cache});
  @override
  State<DownloadsScreen> createState() => _DownloadsScreenState();
}

class _DownloadTask {
  final String cacheKey;
  final String url;
  final String label;
  DownloadPriority priority;
  bool enqueued;

  _DownloadTask({
    required this.cacheKey,
    required this.url,
    required this.label,
    this.priority = DownloadPriority.normal,
    this.enqueued = false,
  });
}

class _DownloadsScreenState extends State<DownloadsScreen> {
  late final List<_DownloadTask> _tasks;
  StreamSubscription<CacheEvent>? _eventSub;
  bool _refreshScheduled = false;
  CacheStats? _stats;
  CacheMetrics? _metrics;
  List<CacheEntry> _entries = [];

  // Live progress overlay patched from the `downloadProgress` payload (the
  // firehose) so the per-row buffer bar updates with zero SDK round-trips.
  // Structural events reconcile the full snapshot; terminal events clear the
  // overlay so the reconciled entry wins.
  final Map<String, int> _liveCached = {};
  final Map<String, int> _liveTotal = {};

  @override
  void initState() {
    super.initState();
    _tasks = [
      _DownloadTask(
        cacheKey: 'dl-video',
        url: DemoConfig.videoUrl,
        label: 'Big Buck Bunny (video)',
        priority: DownloadPriority.high,
      ),
      ...List.generate(
        DemoConfig.imageUrls.length,
        (i) => _DownloadTask(
          cacheKey: 'dl-img-$i',
          url: DemoConfig.imageUrls[i],
          label: 'Image ${i + 1}',
        ),
      ),
    ];

    _refresh();
    // Payload-driven, not snapshot-per-event: `downloadProgress` patches the
    // live overlay from its payload (no re-pull); structural events schedule one
    // debounced snapshot reconcile.
    _eventSub = widget.cache.eventStream().listen(_onEvent);
  }

  void _onEvent(CacheEvent e) {
    if (e.type == EventType.downloadProgress) {
      if (!mounted || e.cacheKey.isEmpty) return;
      setState(() {
        _liveCached[e.cacheKey] = e.bytesReceived;
        if (e.totalBytes > 0) _liveTotal[e.cacheKey] = e.totalBytes;
      });
      return;
    }
    // Terminal events: drop the overlay so the reconciled snapshot is authoritative.
    if (e.type == EventType.downloadCompleted ||
        e.type == EventType.downloadFailed ||
        e.type == EventType.downloadCancelled) {
      _liveCached.remove(e.cacheKey);
      _liveTotal.remove(e.cacheKey);
    }
    _scheduleRefresh();
  }

  void _scheduleRefresh() {
    if (_refreshScheduled) return;
    _refreshScheduled = true;
    Future.delayed(const Duration(milliseconds: 100), () {
      _refreshScheduled = false;
      if (mounted) _refresh();
    });
  }

  @override
  void dispose() {
    _eventSub?.cancel();
    super.dispose();
  }

  Future<void> _refresh() async {
    final stats = await widget.cache.stats();
    final metrics = await widget.cache.metrics();
    final entries = await widget.cache.listAll();
    if (!mounted) return;
    setState(() {
      _stats = stats;
      _metrics = metrics;
      _entries = entries;
    });
  }

  CacheEntry? _entryForKey(String cacheKey) {
    for (final e in _entries) {
      if (e.cacheKey == cacheKey) return e;
    }
    return null;
  }

  Future<void> _enqueue(_DownloadTask task) async {
    await widget.cache.enqueueDownload(task.cacheKey, task.url, priority: task.priority);
    setState(() => task.enqueued = true);
    _refresh();
  }

  Future<void> _enqueueAll() async {
    for (final task in _tasks) {
      if (!task.enqueued) {
        await widget.cache.enqueueDownload(task.cacheKey, task.url,
            priority: task.priority);
        task.enqueued = true;
      }
    }
    _refresh();
  }

  Future<void> _cancel(_DownloadTask task) async {
    await widget.cache.cancelDownload(task.cacheKey);
    _refresh();
  }

  Future<void> _clearAll() async {
    await widget.cache.clear();
    for (final t in _tasks) {
      t.enqueued = false;
    }
    _refresh();
  }

  String _priorityLabel(DownloadPriority p) {
    return switch (p) {
      DownloadPriority.high => 'High',
      DownloadPriority.normal => 'Normal',
      DownloadPriority.low => 'Low',
      DownloadPriority.background => 'Background',
    };
  }

  Color _priorityColor(DownloadPriority p) {
    return switch (p) {
      DownloadPriority.high => Colors.redAccent,
      DownloadPriority.normal => Colors.blueAccent,
      DownloadPriority.low => Colors.grey,
      DownloadPriority.background => Colors.grey.shade600,
    };
  }

  @override
  Widget build(BuildContext context) {
    final tt = Theme.of(context).textTheme;

    return Scaffold(
      appBar: AppBar(
        title: const Text('Downloads'),
        actions: [
          IconButton(
            icon: const Icon(Icons.refresh),
            onPressed: _refresh,
            tooltip: 'Refresh',
          ),
          IconButton(
            icon: const Icon(Icons.delete_outline),
            onPressed: _clearAll,
            tooltip: 'Clear All',
          ),
        ],
      ),
      body: ListView(
        padding: const EdgeInsets.all(16),
        children: [
          // Stats card
          if (_stats != null)
            Card(
              child: Padding(
                padding: const EdgeInsets.all(16),
                child: Row(
                  children: [
                    _MiniStat(
                      label: 'Active',
                      value: '${_stats!.activeDownloads}',
                      icon: Icons.downloading,
                      color: Colors.orangeAccent,
                    ),
                    const SizedBox(width: 16),
                    _MiniStat(
                      label: 'Queued',
                      value: '${_stats!.queuedDownloads}',
                      icon: Icons.queue,
                      color: Colors.cyanAccent,
                    ),
                    const SizedBox(width: 16),
                    _MiniStat(
                      label: 'Entries',
                      value: '${_stats!.entryCount}',
                      icon: Icons.storage,
                      color: Colors.greenAccent,
                    ),
                    const SizedBox(width: 16),
                    _MiniStat(
                      label: 'Size',
                      value: _formatBytes(_stats!.totalSizeBytes),
                      icon: Icons.data_usage,
                      color: Colors.purpleAccent,
                    ),
                  ],
                ),
              ),
            ),

          // Metrics summary
          if (_metrics != null)
            Padding(
              padding: const EdgeInsets.only(top: 8),
              child: Card(
                child: Padding(
                  padding: const EdgeInsets.all(12),
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text('Download Metrics', style: tt.titleSmall),
                      const SizedBox(height: 4),
                      _InfoRow(
                        label: 'Downloaded',
                        value: _formatBytes(_metrics!.totalBytesDownloaded),
                      ),
                      _InfoRow(
                        label: 'Completed',
                        value: '${_metrics!.completedDownloads}',
                      ),
                      _InfoRow(
                        label: 'Failed',
                        value: '${_metrics!.failedDownloads}',
                      ),
                      _InfoRow(
                        label: 'Avg Network Lat.',
                        value: '${_metrics!.avgNetworkLatencyMs.toStringAsFixed(1)}ms',
                      ),
                    ],
                  ),
                ),
              ),
            ),

          const SizedBox(height: 12),

          Wrap(
            spacing: 8,
            runSpacing: 8,
            children: [
              FilledButton.icon(
                onPressed: _enqueueAll,
                icon: const Icon(Icons.playlist_add),
                label: const Text('Enqueue All'),
              ),
              OutlinedButton.icon(
                onPressed: _clearAll,
                icon: const Icon(Icons.delete_sweep),
                label: const Text('Clear All'),
              ),
            ],
          ),
          const SizedBox(height: 16),

          Text('Download Queue', style: tt.titleMedium),
          const SizedBox(height: 8),

          ..._tasks.map((task) {
            final entry = _entryForKey(task.cacheKey);
            // Prefer the live overlay (patched from the downloadProgress
            // payload) over the last snapshot so the bar tracks in real time.
            final liveCached = _liveCached[task.cacheKey];
            final cachedBytes = liveCached ?? entry?.cachedBytes ?? 0;
            final totalSize = _liveTotal[task.cacheKey] ?? entry?.totalSize ?? 0;
            final progress = totalSize > 0 ? cachedBytes / totalSize : 0.0;
            final isComplete = entry?.complete ?? false;
            final hasEntry = entry != null || liveCached != null;

            return Card(
              margin: const EdgeInsets.only(bottom: 8),
              child: Padding(
                padding: const EdgeInsets.all(12),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Row(
                      children: [
                        Icon(
                          isComplete
                              ? Icons.check_circle
                              : hasEntry
                                  ? Icons.downloading
                                  : Icons.circle_outlined,
                          color: isComplete
                              ? Colors.greenAccent
                              : hasEntry
                                  ? Colors.orangeAccent
                                  : Colors.grey,
                          size: 20,
                        ),
                        const SizedBox(width: 8),
                        Expanded(
                          child: Text(task.label, style: tt.bodyMedium),
                        ),
                        Chip(
                          label: Text(
                            _priorityLabel(task.priority),
                            style: tt.labelSmall?.copyWith(
                              color: _priorityColor(task.priority),
                            ),
                          ),
                          side: BorderSide(
                            color: _priorityColor(task.priority)
                                .withValues(alpha: 0.3),
                          ),
                          visualDensity: VisualDensity.compact,
                        ),
                      ],
                    ),
                    if (hasEntry) ...[
                      const SizedBox(height: 8),
                      ClipRRect(
                        borderRadius: BorderRadius.circular(4),
                        child: LinearProgressIndicator(
                          value: progress,
                          minHeight: 8,
                          backgroundColor: Colors.grey.shade800,
                          valueColor: AlwaysStoppedAnimation(
                            isComplete
                                ? Colors.greenAccent
                                : Colors.orangeAccent,
                          ),
                        ),
                      ),
                      const SizedBox(height: 4),
                      Text(
                        '${_formatBytes(cachedBytes)} / '
                        '${_formatBytes(totalSize)} '
                        '(${(progress * 100).toStringAsFixed(1)}%)',
                        style: tt.bodySmall,
                      ),
                    ],
                    const SizedBox(height: 8),
                    Row(
                      mainAxisAlignment: MainAxisAlignment.end,
                      children: [
                        if (!task.enqueued)
                          FilledButton.icon(
                            onPressed: () => _enqueue(task),
                            icon: const Icon(Icons.download, size: 16),
                            label: const Text('Enqueue'),
                          )
                        else if (!isComplete)
                          OutlinedButton.icon(
                            onPressed: () => _cancel(task),
                            icon: const Icon(Icons.cancel, size: 16),
                            label: const Text('Cancel'),
                          ),
                        if (hasEntry) ...[
                          const SizedBox(width: 8),
                          OutlinedButton.icon(
                            onPressed: () async {
                              await widget.cache.invalidate(task.cacheKey);
                              task.enqueued = false;
                              _refresh();
                            },
                            icon: const Icon(Icons.delete_outline, size: 16),
                            label: const Text('Remove'),
                          ),
                        ],
                      ],
                    ),
                  ],
                ),
              ),
            );
          }),
        ],
      ),
    );
  }

  String _formatBytes(int bytes) {
    if (bytes < 1024) return '$bytes B';
    if (bytes < 1048576) return '${(bytes / 1024).toStringAsFixed(0)} KB';
    return '${(bytes / 1048576).toStringAsFixed(1)} MB';
  }
}

class _MiniStat extends StatelessWidget {
  final String label;
  final String value;
  final IconData icon;
  final Color color;

  const _MiniStat({
    required this.label,
    required this.value,
    required this.icon,
    required this.color,
  });

  @override
  Widget build(BuildContext context) {
    return Expanded(
      child: Column(
        children: [
          Icon(icon, color: color, size: 20),
          const SizedBox(height: 4),
          Text(
            value,
            style: Theme.of(context)
                .textTheme
                .titleSmall
                ?.copyWith(fontWeight: FontWeight.bold),
          ),
          Text(label, style: Theme.of(context).textTheme.labelSmall),
        ],
      ),
    );
  }
}

class _InfoRow extends StatelessWidget {
  final String label;
  final String value;
  const _InfoRow({required this.label, required this.value});

  @override
  Widget build(BuildContext context) {
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 1),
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
