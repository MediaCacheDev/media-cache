import 'package:flutter/material.dart';
import 'package:media_cache/media_cache.dart';
import '../demo_config.dart';

class StrategiesScreen extends StatefulWidget {
  final MediaCache cache;
  const StrategiesScreen({super.key, required this.cache});
  @override
  State<StrategiesScreen> createState() => _StrategiesScreenState();
}

class _LogEntry {
  final DateTime time;
  final CacheStrategy strategy;
  final String url;
  final bool fromCache;
  final int sizeBytes;
  final Duration elapsed;
  final String? error;

  const _LogEntry({
    required this.time,
    required this.strategy,
    required this.url,
    required this.fromCache,
    required this.sizeBytes,
    required this.elapsed,
    this.error,
  });
}

const _strategies = [
  CacheStrategy.cacheFirst,
  CacheStrategy.networkFirst,
  CacheStrategy.staleWhileRevalidate,
  CacheStrategy.cacheOnly,
  CacheStrategy.networkOnly,
];

class _StrategiesScreenState extends State<StrategiesScreen> {
  CacheStrategy _selectedStrategy = CacheStrategy.cacheFirst;
  String _selectedUrl = DemoConfig.imageUrls.first;
  CachedMedia? _lastResult;
  Duration? _lastElapsed;
  String? _lastError;
  final List<_LogEntry> _history = [];
  bool _fetching = false;

  Future<void> _fetch() async {
    setState(() {
      _fetching = true;
      _lastError = null;
    });

    try {
      final sw = Stopwatch()..start();
      final result = await widget.cache.get(
        _selectedUrl,
        options: GetOptions(strategy: _selectedStrategy),
      );
      sw.stop();

      if (result == null) {
        // Soft miss only (e.g. an unresolvable seconds-range window) -
        // hard failures, including cache-only misses, throw
        // MediaCacheException and land in the catch below.
        setState(() {
          _lastResult = null;
          _lastError = 'soft miss (no result)';
          _lastElapsed = null;
          _fetching = false;
          _history.insert(
            0,
            _LogEntry(
              time: DateTime.now(),
              strategy: _selectedStrategy,
              url: _selectedUrl,
              fromCache: false,
              sizeBytes: 0,
              elapsed: Duration.zero,
              error: 'soft miss (no result)',
            ),
          );
        });
      } else {
        setState(() {
          _lastResult = result;
          _lastElapsed = sw.elapsed;
          _fetching = false;
          _history.insert(
            0,
            _LogEntry(
              time: DateTime.now(),
              strategy: _selectedStrategy,
              url: _selectedUrl,
              fromCache: result.fromCache,
              sizeBytes: result.sizeBytes,
              elapsed: sw.elapsed,
            ),
          );
        });
      }
    } catch (e) {
      // Real failures: cache-only miss / failed fetch with nothing servable
      // cached (MediaCacheException), plus anything unexpected.
      setState(() {
        _lastResult = null;
        _lastError = e.toString();
        _lastElapsed = null;
        _fetching = false;
        _history.insert(
          0,
          _LogEntry(
            time: DateTime.now(),
            strategy: _selectedStrategy,
            url: _selectedUrl,
            fromCache: false,
            sizeBytes: 0,
            elapsed: Duration.zero,
            error: e.toString(),
          ),
        );
      });
    }
  }

  String _strategyLabel(CacheStrategy s) {
    return switch (s) {
      CacheStrategy.cacheFirst => 'Cache First',
      CacheStrategy.networkFirst => 'Network First',
      CacheStrategy.staleWhileRevalidate => 'Stale-While-Revalidate',
      CacheStrategy.cacheOnly => 'Cache Only',
      CacheStrategy.networkOnly => 'Network Only',
      _ => s.type,
    };
  }

  Color _strategyColor(CacheStrategy s) {
    return switch (s) {
      CacheStrategy.cacheFirst => Colors.greenAccent,
      CacheStrategy.networkFirst => Colors.orangeAccent,
      CacheStrategy.staleWhileRevalidate => Colors.cyanAccent,
      CacheStrategy.cacheOnly => Colors.purpleAccent,
      CacheStrategy.networkOnly => Colors.redAccent,
      _ => Colors.grey,
    };
  }

  @override
  Widget build(BuildContext context) {
    final tt = Theme.of(context).textTheme;

    return Scaffold(
      appBar: AppBar(
        title: const Text('Cache Strategies'),
        actions: [
          IconButton(
            icon: const Icon(Icons.delete_outline),
            onPressed: () async {
              await widget.cache.clear();
              setState(() {
                _history.clear();
                _lastResult = null;
                _lastError = null;
              });
            },
            tooltip: 'Clear Cache',
          ),
        ],
      ),
      body: ListView(
        padding: const EdgeInsets.all(16),
        children: [
          Text('Strategy', style: tt.titleMedium),
          const SizedBox(height: 8),
          SingleChildScrollView(
            scrollDirection: Axis.horizontal,
            child: SegmentedButton<CacheStrategy>(
              segments: _strategies.map((s) {
                return ButtonSegment(
                  value: s,
                  label: Text(
                    _strategyLabel(s),
                    style: tt.labelSmall,
                  ),
                );
              }).toList(),
              selected: {_selectedStrategy},
              onSelectionChanged: (s) =>
                  setState(() => _selectedStrategy = s.first),
            ),
          ),
          const SizedBox(height: 16),

          Text('URL', style: tt.titleMedium),
          const SizedBox(height: 8),
          DropdownButtonFormField<String>(
            value: _selectedUrl,
            decoration: const InputDecoration(
              border: OutlineInputBorder(),
              contentPadding:
                  EdgeInsets.symmetric(horizontal: 12, vertical: 8),
            ),
            isExpanded: true,
            items: DemoConfig.imageUrls
                .map((url) => DropdownMenuItem(
                      value: url,
                      child: Text(
                        Uri.parse(url).pathSegments.join('/'),
                        overflow: TextOverflow.ellipsis,
                      ),
                    ))
                .toList(),
            onChanged: (v) {
              if (v != null) setState(() => _selectedUrl = v);
            },
          ),
          const SizedBox(height: 16),

          FilledButton.icon(
            onPressed: _fetching ? null : _fetch,
            icon: _fetching
                ? const SizedBox(
                    width: 16,
                    height: 16,
                    child: CircularProgressIndicator(strokeWidth: 2),
                  )
                : const Icon(Icons.send),
            label: Text('Fetch with ${_strategyLabel(_selectedStrategy)}'),
          ),
          const SizedBox(height: 16),

          // Result card
          if (_lastResult != null)
            Card(
              child: Padding(
                padding: const EdgeInsets.all(16),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text('Last Result', style: tt.titleMedium),
                    const SizedBox(height: 8),
                    _ResultRow(
                        label: 'Source',
                        value: _lastResult!.fromCache ? 'Cache' : 'Network',
                        color: _lastResult!.fromCache
                            ? Colors.greenAccent
                            : Colors.orangeAccent),
                    _ResultRow(label: 'Key', value: _lastResult!.cacheKey),
                    _ResultRow(
                        label: 'Size',
                        value: _formatBytes(_lastResult!.sizeBytes)),
                    _ResultRow(
                        label: 'Time',
                        value: '${_lastElapsed!.inMilliseconds}ms'),
                  ],
                ),
              ),
            ),

          if (_lastError != null)
            Card(
              color: Colors.redAccent.withValues(alpha: 0.1),
              child: Padding(
                padding: const EdgeInsets.all(16),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text('Error', style: tt.titleMedium?.copyWith(color: Colors.redAccent)),
                    const SizedBox(height: 8),
                    Text(_lastError!, style: tt.bodyMedium),
                  ],
                ),
              ),
            ),

          const SizedBox(height: 16),
          if (_history.isNotEmpty) ...[
            Row(
              children: [
                Text('History', style: tt.titleMedium),
                const Spacer(),
                TextButton(
                  onPressed: () => setState(() => _history.clear()),
                  child: const Text('Clear'),
                ),
              ],
            ),
            const SizedBox(height: 8),
            ..._history.map((entry) => Card(
                  child: ListTile(
                    leading: CircleAvatar(
                      radius: 6,
                      backgroundColor: entry.error != null
                          ? Colors.redAccent
                          : _strategyColor(entry.strategy),
                    ),
                    title: Text(
                      _strategyLabel(entry.strategy),
                      style: tt.bodyMedium?.copyWith(
                        color: entry.error != null
                            ? Colors.redAccent
                            : _strategyColor(entry.strategy),
                      ),
                    ),
                    subtitle: Text(
                      entry.error != null
                          ? 'ERROR: ${entry.error}'
                          : '${entry.fromCache ? "HIT" : "MISS"} · '
                              '${_formatBytes(entry.sizeBytes)} · '
                              '${entry.elapsed.inMilliseconds}ms',
                      style: tt.bodySmall,
                    ),
                    trailing: Text(
                      '${entry.time.hour.toString().padLeft(2, '0')}:'
                      '${entry.time.minute.toString().padLeft(2, '0')}:'
                      '${entry.time.second.toString().padLeft(2, '0')}',
                      style: tt.labelSmall,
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

class _ResultRow extends StatelessWidget {
  final String label;
  final String value;
  final Color? color;
  const _ResultRow({required this.label, required this.value, this.color});

  @override
  Widget build(BuildContext context) {
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 2),
      child: Row(
        children: [
          SizedBox(
            width: 80,
            child: Text(label, style: Theme.of(context).textTheme.bodySmall),
          ),
          Expanded(
            child: Text(
              value,
              style: Theme.of(context).textTheme.bodyMedium?.copyWith(
                    fontWeight: FontWeight.bold,
                    color: color,
                  ),
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
            ),
          ),
        ],
      ),
    );
  }
}
