import 'dart:async';
import 'package:flutter/material.dart';
import 'package:media_cache/media_cache.dart';
import '../demo_config.dart';

class EventsScreen extends StatefulWidget {
  final MediaCache cache;
  const EventsScreen({super.key, required this.cache});
  @override
  State<EventsScreen> createState() => _EventsScreenState();
}

class _EventLog {
  final DateTime time;
  final String type;
  final String message;
  final Color color;
  final IconData icon;

  const _EventLog({
    required this.time,
    required this.type,
    required this.message,
    required this.color,
    required this.icon,
  });
}

class _EventsScreenState extends State<EventsScreen> {
  StreamSubscription<CacheEvent>? _eventSub;
  CacheMetrics? _currentMetrics;
  final List<_EventLog> _events = [];
  bool _listening = true;
  bool _metricsRefreshScheduled = false;

  @override
  void initState() {
    super.initState();
    _refreshMetrics();
    _subscribe();
  }

  void _subscribe() {
    // Real push, no polling: `eventStream()` is backed by the native
    // EventChannel and emits an actual CacheEvent for every cache mutation.
    _eventSub = widget.cache.eventStream().listen(_onEvent);
    _listening = true;
  }

  Future<void> _unsubscribe() async {
    await _eventSub?.cancel();
    _eventSub = null;
    _listening = false;
  }

  void _onEvent(CacheEvent event) {
    if (!mounted) return;
    setState(() {
      _events.insert(0, _logFor(event));
      if (_events.length > 200) _events.removeLast();
    });
    // Refresh the aggregate metrics card off the same push signal (coalesced),
    // but skip the `downloadProgress` firehose - per-chunk ticks don't change
    // hit/miss/bytes-downloaded totals, so re-pulling metrics on each is waste.
    if (event.type != EventType.downloadProgress) _scheduleMetricsRefresh();
  }

  void _scheduleMetricsRefresh() {
    if (_metricsRefreshScheduled) return;
    _metricsRefreshScheduled = true;
    Future.delayed(const Duration(milliseconds: 200), () {
      _metricsRefreshScheduled = false;
      if (mounted) _refreshMetrics();
    });
  }

  @override
  void dispose() {
    _eventSub?.cancel();
    super.dispose();
  }

  Future<void> _refreshMetrics() async {
    final m = await widget.cache.metrics();
    if (!mounted) return;
    setState(() => _currentMetrics = m);
  }

  void _toggleListening() {
    if (_listening) {
      _unsubscribe();
    } else {
      _subscribe();
    }
    setState(() {});
  }

  _EventLog _logFor(CacheEvent e) {
    final (String label, Color color, IconData icon) = switch (e.type) {
      EventType.mediaRequested => ('REQUESTED', Colors.blueAccent, Icons.search),
      EventType.downloadStarted =>
        ('DL STARTED', Colors.lightBlueAccent, Icons.download),
      EventType.downloadProgress =>
        ('DL PROGRESS', Colors.cyanAccent, Icons.downloading),
      EventType.downloadCompleted =>
        ('DL DONE', Colors.greenAccent, Icons.check_circle),
      EventType.downloadFailed => ('DL FAILED', Colors.redAccent, Icons.error),
      EventType.downloadCancelled =>
        ('DL CANCELLED', Colors.orangeAccent, Icons.cancel),
      EventType.cacheHit => ('CACHE HIT', Colors.greenAccent, Icons.bolt),
      EventType.cacheMiss => ('CACHE MISS', Colors.orangeAccent, Icons.cloud_off),
      EventType.cacheStored => ('STORED', Colors.purpleAccent, Icons.save),
      EventType.cacheEvicted => ('EVICTED', Colors.amber, Icons.delete),
      EventType.cacheExpired => ('EXPIRED', Colors.brown, Icons.timer_off),
      EventType.cacheInvalidated =>
        ('INVALIDATED', Colors.blueGrey, Icons.block),
      EventType.cacheCleared =>
        ('CLEARED', Colors.pinkAccent, Icons.delete_sweep),
      EventType.entryRevalidated =>
        ('REVALIDATED', Colors.tealAccent, Icons.sync),
      EventType.cacheProgress => ('PROGRESS', Colors.cyan, Icons.timeline),
      EventType.cacheSyncOrphaned =>
        ('SYNC ORPHAN', Colors.blueGrey, Icons.link_off),
      EventType.cacheSyncCompleted =>
        ('SYNC DONE', Colors.tealAccent, Icons.done_all),
      EventType.fetchSuppressed =>
        ('SUPPRESSED', Colors.deepOrangeAccent, Icons.do_not_disturb_on),
      EventType.failureRemembered =>
        ('FAIL CACHED', Colors.deepOrange, Icons.report),
      EventType.failureCleared =>
        ('FAIL CLEARED', Colors.lightGreenAccent, Icons.restart_alt),
      EventType.error => ('ERROR', Colors.red, Icons.warning),
    };
    return _EventLog(
      time: DateTime.now(),
      type: label,
      message: _messageFor(e),
      color: color,
      icon: icon,
    );
  }

  String _messageFor(CacheEvent e) {
    final cacheKey = e.cacheKey.isEmpty
        ? '-'
        : (e.cacheKey.length > 40 ? '…${e.cacheKey.substring(e.cacheKey.length - 38)}' : e.cacheKey);
    if (e.type == EventType.downloadProgress || e.type == EventType.cacheProgress) {
      final total = e.totalBytes > 0 ? _formatBytes(e.totalBytes) : '?';
      final got = e.bytesReceived > 0 ? e.bytesReceived : e.sizeBytes;
      return '$cacheKey · ${_formatBytes(got)}/$total (${e.percent.toStringAsFixed(0)}%)';
    }
    if (e.sizeBytes > 0) return '$cacheKey · ${_formatBytes(e.sizeBytes)}';
    return cacheKey;
  }

  Future<void> _triggerFetches() async {
    // No manual refresh needed - the resulting cacheHit/cacheMiss/download
    // events flow back through the event stream and update the log + metrics.
    for (final url in DemoConfig.imageUrls) {
      try {
        await widget.cache.get(url);
      } on MediaCacheException {
        // Failed fetches now throw; the downloadFailed event already
        // surfaces it in the log, so just keep iterating.
      }
    }
  }

  Future<void> _triggerDownloads() async {
    await widget.cache.enqueueDownload(
      'event-video',
      DemoConfig.videoUrl,
      priority: DownloadPriority.normal,
    );
    for (int i = 0; i < DemoConfig.imageUrls.length; i++) {
      await widget.cache.enqueueDownload(
        'event-img-$i',
        DemoConfig.imageUrls[i],
      );
    }
  }

  Future<void> _resetMetrics() async {
    await widget.cache.resetMetrics();
    await _refreshMetrics();
  }

  @override
  Widget build(BuildContext context) {
    final tt = Theme.of(context).textTheme;
    final cs = Theme.of(context).colorScheme;

    return Scaffold(
      appBar: AppBar(
        title: const Text('Events & Metrics'),
        actions: [
          IconButton(
            icon: Icon(_listening ? Icons.pause_circle : Icons.play_circle),
            onPressed: _toggleListening,
            tooltip: _listening ? 'Pause (unsubscribe)' : 'Resume (subscribe)',
          ),
          IconButton(
            icon: const Icon(Icons.restart_alt),
            onPressed: _resetMetrics,
            tooltip: 'Reset Metrics',
          ),
          IconButton(
            icon: const Icon(Icons.delete_sweep),
            onPressed: () => setState(() => _events.clear()),
            tooltip: 'Clear Log',
          ),
          IconButton(
            icon: const Icon(Icons.delete_outline),
            onPressed: () async {
              await widget.cache.clear();
              await _resetMetrics();
              setState(() => _events.clear());
            },
            tooltip: 'Clear Cache',
          ),
        ],
      ),
      body: Column(
        children: [
          // Metrics summary
          if (_currentMetrics != null)
            Padding(
              padding: const EdgeInsets.fromLTRB(16, 8, 16, 0),
              child: Card(
                child: Padding(
                  padding: const EdgeInsets.all(16),
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text('Live Metrics', style: tt.titleMedium),
                      const SizedBox(height: 12),
                      Row(
                        children: [
                          _MetricChip(
                            label: 'Requests',
                            value: '${_currentMetrics!.totalRequests}',
                            color: cs.primary,
                          ),
                          const SizedBox(width: 8),
                          _MetricChip(
                            label: 'Hits',
                            value: '${_currentMetrics!.cacheHits}',
                            color: Colors.greenAccent,
                          ),
                          const SizedBox(width: 8),
                          _MetricChip(
                            label: 'Misses',
                            value: '${_currentMetrics!.cacheMisses}',
                            color: Colors.orangeAccent,
                          ),
                          const SizedBox(width: 8),
                          _MetricChip(
                            label: 'Hit Rate',
                            value:
                                '${_currentMetrics!.hitRate.toStringAsFixed(1)}%',
                            color: Colors.cyanAccent,
                          ),
                        ],
                      ),
                      const SizedBox(height: 8),
                      Row(
                        children: [
                          _MetricChip(
                            label: 'Downloaded',
                            value: _formatBytes(
                                _currentMetrics!.totalBytesDownloaded),
                            color: Colors.blueAccent,
                          ),
                          const SizedBox(width: 8),
                          _MetricChip(
                            label: 'Saved',
                            value: _formatBytes(
                                _currentMetrics!.bandwidthSaved),
                            color: Colors.purpleAccent,
                          ),
                          const SizedBox(width: 8),
                          _MetricChip(
                            label: 'Errors',
                            value: '${_currentMetrics!.totalErrors}',
                            color: Colors.redAccent,
                          ),
                        ],
                      ),
                      const SizedBox(height: 8),
                      Row(
                        children: [
                          _MetricChip(
                            label: 'Cache Lat.',
                            value:
                                '${_currentMetrics!.avgCacheLatencyMs.toStringAsFixed(1)}ms',
                            color: Colors.greenAccent,
                          ),
                          const SizedBox(width: 8),
                          _MetricChip(
                            label: 'Net Lat.',
                            value:
                                '${_currentMetrics!.avgNetworkLatencyMs.toStringAsFixed(1)}ms',
                            color: Colors.orangeAccent,
                          ),
                          const SizedBox(width: 8),
                          _MetricChip(
                            label: 'Completed',
                            value: '${_currentMetrics!.completedDownloads}',
                            color: Colors.tealAccent,
                          ),
                        ],
                      ),
                    ],
                  ),
                ),
              ),
            ),

          // Trigger buttons
          Padding(
            padding: const EdgeInsets.fromLTRB(16, 8, 16, 0),
            child: Wrap(
              spacing: 8,
              runSpacing: 8,
              children: [
                FilledButton.icon(
                  onPressed: _triggerFetches,
                  icon: const Icon(Icons.cloud_download, size: 18),
                  label: const Text('Trigger Fetches'),
                ),
                FilledButton.tonal(
                  onPressed: _triggerDownloads,
                  child: const Row(
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      Icon(Icons.download, size: 18),
                      SizedBox(width: 6),
                      Text('Enqueue Downloads'),
                    ],
                  ),
                ),
              ],
            ),
          ),

          // Event log header
          Padding(
            padding: const EdgeInsets.fromLTRB(16, 12, 16, 0),
            child: Row(
              children: [
                Text('Event Log', style: tt.titleMedium),
                const Spacer(),
                Text(
                  '${_events.length} events',
                  style: tt.labelSmall,
                ),
              ],
            ),
          ),
          const SizedBox(height: 8),

          // Event list
          Expanded(
            child: _events.isEmpty
                ? Center(
                    child: Column(
                      mainAxisSize: MainAxisSize.min,
                      children: [
                        Icon(Icons.hourglass_empty,
                            size: 48, color: Colors.grey.shade600),
                        const SizedBox(height: 12),
                        Text(
                          'No events yet.\nUse other tabs to generate cache activity.',
                          textAlign: TextAlign.center,
                          style: tt.bodyMedium
                              ?.copyWith(color: Colors.grey.shade500),
                        ),
                      ],
                    ),
                  )
                : ListView.builder(
                    padding: const EdgeInsets.symmetric(horizontal: 16),
                    itemCount: _events.length,
                    itemBuilder: (context, index) {
                      final event = _events[index];
                      return Card(
                        margin: const EdgeInsets.only(bottom: 4),
                        child: ListTile(
                          dense: true,
                          leading:
                              Icon(event.icon, color: event.color, size: 20),
                          title: Text(
                            event.type,
                            style: tt.labelMedium
                                ?.copyWith(color: event.color),
                          ),
                          subtitle: Text(event.message, style: tt.bodySmall),
                          trailing: Text(
                            '${event.time.hour.toString().padLeft(2, '0')}:'
                            '${event.time.minute.toString().padLeft(2, '0')}:'
                            '${event.time.second.toString().padLeft(2, '0')}',
                            style: tt.labelSmall,
                          ),
                        ),
                      );
                    },
                  ),
          ),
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

class _MetricChip extends StatelessWidget {
  final String label;
  final String value;
  final Color color;

  const _MetricChip({
    required this.label,
    required this.value,
    required this.color,
  });

  @override
  Widget build(BuildContext context) {
    return Expanded(
      child: Container(
        padding: const EdgeInsets.symmetric(vertical: 8, horizontal: 4),
        decoration: BoxDecoration(
          borderRadius: BorderRadius.circular(8),
          color: color.withValues(alpha: 0.1),
          border: Border.all(color: color.withValues(alpha: 0.2)),
        ),
        child: Column(
          children: [
            Text(
              value,
              style: Theme.of(context).textTheme.titleSmall?.copyWith(
                    color: color,
                    fontWeight: FontWeight.bold,
                  ),
              textAlign: TextAlign.center,
            ),
            const SizedBox(height: 2),
            Text(
              label,
              style: Theme.of(context).textTheme.labelSmall,
              textAlign: TextAlign.center,
              overflow: TextOverflow.ellipsis,
            ),
          ],
        ),
      ),
    );
  }
}
