import 'dart:async';
import 'package:flutter/material.dart';
import 'package:media_cache/media_cache.dart';
import '../demo_config.dart';

class BasicCacheScreen extends StatefulWidget {
  final MediaCache cache;
  const BasicCacheScreen({super.key, required this.cache});
  @override
  State<BasicCacheScreen> createState() => _BasicCacheScreenState();
}

class _FetchResult {
  final String url;
  final bool fromCache;
  final int sizeBytes;
  final Duration elapsed;
  final bool? hasCacheEntry;

  const _FetchResult({
    required this.url,
    required this.fromCache,
    required this.sizeBytes,
    required this.elapsed,
    this.hasCacheEntry,
  });
}

class _BasicCacheScreenState extends State<BasicCacheScreen> {
  final List<_FetchResult> _results = [];
  CacheStats? _stats;
  List<CacheEntry> _entries = [];
  bool _fetching = false;
  StreamSubscription<CacheEvent>? _eventSub;
  bool _refreshScheduled = false;

  @override
  void initState() {
    super.initState();
    _refreshStats();
    // Live stats via push: the native EventChannel pushes a CacheEvent on every
    // cache mutation. We coalesce bursts into ≤1 refresh per 150ms instead of
    // polling on a timer, so the card is idle when the cache is idle.
    _eventSub = widget.cache.eventStream().listen((_) => _scheduleRefresh());
  }

  void _scheduleRefresh() {
    if (_refreshScheduled) return;
    _refreshScheduled = true;
    Future.delayed(const Duration(milliseconds: 150), () {
      _refreshScheduled = false;
      if (mounted) _refreshStats();
    });
  }

  @override
  void dispose() {
    _eventSub?.cancel();
    super.dispose();
  }

  Future<void> _refreshStats() async {
    final stats = await widget.cache.stats();
    final entries = await widget.cache.listAll();
    if (!mounted) return;
    setState(() {
      _stats = stats;
      _entries = entries;
    });
  }

  Future<void> _fetchAll() async {
    setState(() {
      _fetching = true;
      _results.clear();
    });

    for (final url in DemoConfig.imageUrls) {
      final sw = Stopwatch()..start();
      final CachedMedia? result;
      try {
        result = await widget.cache.get(url);
      } on MediaCacheException {
        // Failed fetch with nothing servable cached now throws - skip it.
        continue;
      }
      sw.stop();

      final media = result;
      if (media == null) continue;

      final hasCached = await widget.cache.has(media.cacheKey);

      setState(() {
        _results.add(_FetchResult(
          url: url,
          fromCache: media.fromCache,
          sizeBytes: media.sizeBytes,
          elapsed: sw.elapsed,
          hasCacheEntry: hasCached,
        ));
      });
    }

    _refreshStats();
    setState(() => _fetching = false);
  }

  Future<void> _checkCache() async {
    setState(() {
      _results.clear();
    });

    for (final url in DemoConfig.imageUrls) {
      final cacheKey = Uri.parse(url).toString();
      final hasCached = await widget.cache.has(cacheKey);

      setState(() {
        _results.add(_FetchResult(
          url: url,
          fromCache: hasCached,
          sizeBytes: 0,
          elapsed: Duration.zero,
          hasCacheEntry: hasCached,
        ));
      });
    }
  }

  Future<void> _clearCache() async {
    await widget.cache.clear();
    setState(() {
      _results.clear();
    });
    _refreshStats();
  }

  @override
  Widget build(BuildContext context) {
    final cs = Theme.of(context).colorScheme;
    final tt = Theme.of(context).textTheme;

    return Scaffold(
      appBar: AppBar(
        title: const Text('Basic Cache'),
        actions: [
          IconButton(
            icon: const Icon(Icons.refresh),
            onPressed: _refreshStats,
            tooltip: 'Refresh Stats',
          ),
          IconButton(
            icon: const Icon(Icons.delete_outline),
            onPressed: _clearCache,
            tooltip: 'Clear Cache',
          ),
        ],
      ),
      body: ListView(
        padding: const EdgeInsets.all(16),
        children: [
          // Stats card
          Card(
            child: Padding(
              padding: const EdgeInsets.all(16),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text('Cache Stats', style: tt.titleMedium),
                  const SizedBox(height: 12),
                  if (_stats != null) ...[
                    _StatRow(
                        label: 'Total Size',
                        value: _formatBytes(_stats!.totalSizeBytes)),
                    _StatRow(
                        label: 'Max Size',
                        value: _formatBytes(_stats!.maxSizeBytes)),
                    _StatRow(
                        label: 'Entries',
                        value: '${_stats!.entryCount}'),
                    _StatRow(
                        label: 'Usage',
                        value:
                            '${_stats!.usagePercent.toStringAsFixed(1)}%'),
                    _StatRow(
                        label: 'Active DL',
                        value: '${_stats!.activeDownloads}'),
                    _StatRow(
                        label: 'Queued DL',
                        value: '${_stats!.queuedDownloads}'),
                    const SizedBox(height: 8),
                    ClipRRect(
                      borderRadius: BorderRadius.circular(4),
                      child: LinearProgressIndicator(
                        value: _stats!.usagePercent / 100,
                        minHeight: 8,
                        backgroundColor: cs.surfaceContainerHighest,
                      ),
                    ),
                  ] else
                    const Text('Loading...'),
                ],
              ),
            ),
          ),
          const SizedBox(height: 12),

          // Action buttons
          Wrap(
            spacing: 8,
            runSpacing: 8,
            children: [
              FilledButton.icon(
                onPressed: _fetching ? null : _fetchAll,
                icon: _fetching
                    ? const SizedBox(
                        width: 16,
                        height: 16,
                        child: CircularProgressIndicator(strokeWidth: 2),
                      )
                    : const Icon(Icons.cloud_download),
                label: const Text('Fetch All Images'),
              ),
              OutlinedButton.icon(
                onPressed: _checkCache,
                icon: const Icon(Icons.search),
                label: const Text('Check Cache'),
              ),
              OutlinedButton.icon(
                onPressed: _clearCache,
                icon: const Icon(Icons.delete_outline),
                label: const Text('Clear Cache'),
              ),
            ],
          ),
          const SizedBox(height: 16),

          // Fetch results
          if (_results.isNotEmpty) ...[
            Text('Fetch Results', style: tt.titleMedium),
            const SizedBox(height: 8),
            ..._results.map((r) => Card(
                  child: ListTile(
                    leading: Icon(
                      r.fromCache ? Icons.check_circle : Icons.cloud,
                      color:
                          r.fromCache ? Colors.greenAccent : Colors.orangeAccent,
                    ),
                    title: Text(
                      Uri.parse(r.url).pathSegments.last,
                      style: tt.bodyMedium,
                    ),
                    subtitle: Text(
                      r.sizeBytes > 0
                          ? '${_formatBytes(r.sizeBytes)} · ${r.elapsed.inMilliseconds}ms'
                          : r.hasCacheEntry == true
                              ? 'In cache'
                              : 'Not in cache',
                      style: tt.bodySmall,
                    ),
                    trailing: Chip(
                      label: Text(
                        r.fromCache ? 'Cached' : 'Network',
                        style: tt.labelSmall?.copyWith(
                          color: r.fromCache
                              ? Colors.greenAccent
                              : Colors.orangeAccent,
                        ),
                      ),
                      side: BorderSide(
                        color: r.fromCache
                            ? Colors.greenAccent.withValues(alpha: 0.3)
                            : Colors.orangeAccent.withValues(alpha: 0.3),
                      ),
                      backgroundColor: (r.fromCache
                              ? Colors.greenAccent
                              : Colors.orangeAccent)
                          .withValues(alpha: 0.1),
                    ),
                  ),
                )),
          ],

          // Cached entries
          if (_entries.isNotEmpty) ...[
            const SizedBox(height: 16),
            Text('Cached Entries', style: tt.titleMedium),
            const SizedBox(height: 8),
            ..._entries.map((e) => Card(
                  child: ListTile(
                    leading: Icon(
                      e.complete
                          ? Icons.check_circle_outline
                          : Icons.downloading,
                      color: e.complete
                          ? Colors.greenAccent
                          : cs.primary,
                    ),
                    title: Text(
                      e.cacheKey,
                      style: tt.bodyMedium,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                    ),
                    subtitle: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Text(
                          '${_formatBytes(e.cachedBytes)} / ${_formatBytes(e.totalSize)}',
                          style: tt.bodySmall,
                        ),
                        if (e.totalSize > 0)
                          ClipRRect(
                            borderRadius: BorderRadius.circular(2),
                            child: LinearProgressIndicator(
                              value: e.cachedBytes / e.totalSize,
                              minHeight: 4,
                            ),
                          ),
                      ],
                    ),
                    trailing: IconButton(
                      icon: const Icon(Icons.delete_outline, size: 20),
                      onPressed: () async {
                        await widget.cache.invalidate(e.cacheKey);
                        _refreshStats();
                      },
                    ),
                  ),
                )),
          ],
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
          Text(label, style: Theme.of(context).textTheme.bodyMedium),
          Text(value,
              style: Theme.of(context)
                  .textTheme
                  .bodyMedium
                  ?.copyWith(fontWeight: FontWeight.bold)),
        ],
      ),
    );
  }
}
