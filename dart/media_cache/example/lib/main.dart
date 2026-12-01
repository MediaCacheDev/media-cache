import 'dart:io';

import 'package:flutter/material.dart';
import 'package:media_cache/media_cache.dart';

const _imageUrl = 'https://picsum.photos/id/1015/800/500';

void main() => runApp(const ExampleApp());

class ExampleApp extends StatefulWidget {
  const ExampleApp({super.key});

  @override
  State<ExampleApp> createState() => _ExampleAppState();
}

class _ExampleAppState extends State<ExampleApp> {
  MediaCache? _cache;
  CachedMedia? _image;
  String _status = 'Creating the cache…';

  @override
  void initState() {
    super.initState();
    _start();
  }

  Future<void> _start() async {
    // The config is optional: `MediaCache.create()` alone gives the defaults.
    final cache = await MediaCache.create(
      CacheConfig(
        location: CacheLocation.cache,
        maxSizeBytes: 200 * 1024 * 1024,
      ),
    );
    if (!mounted) {
      await cache.dispose();
      return;
    }
    setState(() => _cache = cache);
    await _load();
  }

  Future<void> _load() async {
    final cache = _cache;
    if (cache == null) return;
    setState(() => _status = 'Fetching…');
    final image = await cache.get(_imageUrl);
    final stats = await cache.stats();
    if (!mounted) return;
    setState(() {
      _image = image;
      _status = image == null
          ? 'Fetch failed'
          : '${image.fromCache ? 'From the cache' : 'From the network'} · '
                '${stats.entryCount} entries, ${stats.totalSizeBytes} bytes';
    });
  }

  Future<void> _clear() async {
    await _cache?.clear();
    if (!mounted) return;
    setState(() {
      _image = null;
      _status = 'Cache cleared';
    });
  }

  @override
  void dispose() {
    _cache?.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final image = _image;
    return MaterialApp(
      home: Scaffold(
        appBar: AppBar(title: const Text('media_cache')),
        body: ListView(
          padding: const EdgeInsets.all(16),
          children: [
            if (image != null && image.src.isNotEmpty)
              Image.file(File(image.src)),
            const SizedBox(height: 16),
            Text(_status),
            const SizedBox(height: 16),
            Row(
              children: [
                FilledButton(onPressed: _load, child: const Text('Get')),
                const SizedBox(width: 12),
                OutlinedButton(onPressed: _clear, child: const Text('Clear')),
              ],
            ),
          ],
        ),
      ),
    );
  }
}
