import 'dart:async';
import 'package:flutter/material.dart';
import 'package:flutter_media_cache/flutter_media_cache.dart';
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
  Timer? _pollTimer;
  CacheMetrics? _prevMetrics;
  CacheMetrics? _currentMetrics;
  int _prevEntryCount = 0;
  final List<_EventLog> _events = [];

  @override
  void initState() {
    super.initState();
    _initMetrics();
    _pollTimer = Timer.periodic(const Duration(milliseconds: 750), (_) async {
      if (!mounted) return;
      await _detectChanges();
      _refresh();
    });
  }

  Future<void> _initMetrics() async {
    _prevMetrics = await widget.cache.metrics();
    final entries = await widget.cache.listAll();
    _prevEntryCount = entries.length;
    _refresh();
  }

  @override
  void dispose() {
    _pollTimer?.cancel();
    super.dispose();
  }

  Future<void> _refresh() async {
    final m = await widget.cache.metrics();
    if (!mounted) return;
    setState(() {
      _currentMetrics = m;
    });
  }

  Future<void> _detectChanges() async {
    final m = await widget.cache.metrics();
    final prev = _prevMetrics;
    if (prev == null) {
      _prevMetrics = m;
      return;
    }

    final now = DateTime.now();
    final entries = await widget.cache.listAll();

    final newHits = m.cacheHits - prev.cacheHits;
    if (newHits > 0) {
      _addEvent(_EventLog(
        time: now,
        type: 'CACHE HIT',
        message: '$newHits new cache hit${newHits > 1 ? 's' : ''}',
        color: Colors.greenAccent,
        icon: Icons.bolt,
      ));
    }

    final newMisses = m.cacheMisses - prev.cacheMisses;
    if (newMisses > 0) {
      _addEvent(_EventLog(
        time: now,
        type: 'CACHE MISS',
        message: '$newMisses new cache miss${newMisses > 1 ? 'es' : ''}',
        color: Colors.orangeAccent,
        icon: Icons.cloud_off,
      ));
    }

    final newBytes = m.totalBytesDownloaded - prev.totalBytesDownloaded;
    if (newBytes > 0) {
      _addEvent(_EventLog(
        time: now,
        type: 'DOWNLOAD',
        message: '${_formatBytes(newBytes)} downloaded',
        color: Colors.cyanAccent,
        icon: Icons.download,
      ));
    }

    final newErrors = m.totalErrors - prev.totalErrors;
    if (newErrors > 0) {
      _addEvent(_EventLog(
        time: now,
        type: 'ERROR',
        message: '$newErrors new error${newErrors > 1 ? 's' : ''}',
        color: Colors.redAccent,
        icon: Icons.error,
      ));
    }

    final newFailed = m.failedDownloads - prev.failedDownloads;
    if (newFailed > 0) {
      _addEvent(_EventLog(
        time: now,
        type: 'FAILED',
        message: '$newFailed download${newFailed > 1 ? 's' : ''} failed',
        color: Colors.red,
        icon: Icons.cancel,
      ));
    }

    final currentEntryCount = entries.length;
    if (currentEntryCount > _prevEntryCount) {
      final diff = currentEntryCount - _prevEntryCount;
      _addEvent(_EventLog(
        time: now,
        type: 'STORED',
        message: '$diff new entr${diff > 1 ? 'ies' : 'y'} cached',
        color: Colors.purpleAccent,
        icon: Icons.save,
      ));
    } else if (currentEntryCount < _prevEntryCount) {
      final diff = _prevEntryCount - currentEntryCount;
      _addEvent(_EventLog(
        time: now,
        type: 'EVICTED',
        message: '$diff entr${diff > 1 ? 'ies' : 'y'} removed',
        color: Colors.amber,
        icon: Icons.delete,
      ));
    }

    _prevMetrics = m;
    _prevEntryCount = currentEntryCount;
  }

  void _addEvent(_EventLog event) {
    _events.insert(0, event);
    if (_events.length > 200) _events.removeLast();
  }

  Future<void> _triggerFetches() async {
    for (final url in DemoConfig.imageUrls) {
      await widget.cache.get(url);
    }
    await _detectChanges();
    _refresh();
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
    _refresh();
  }

  Future<void> _resetMetrics() async {
    await widget.cache.resetMetrics();
    _prevMetrics = await widget.cache.metrics();
    if (!mounted) return;
    setState(() => _currentMetrics = _prevMetrics);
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
