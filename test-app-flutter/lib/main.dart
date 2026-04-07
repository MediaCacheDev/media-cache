import 'package:flutter/foundation.dart' show kIsWeb;
import 'package:flutter/material.dart';
import 'package:path_provider/path_provider.dart';
import 'package:flutter_media_cache/flutter_media_cache.dart';
import 'screens/basic_cache_screen.dart';
import 'screens/strategies_screen.dart';
import 'screens/downloads_screen.dart';
import 'screens/events_screen.dart';
import 'screens/video_streaming_screen.dart';

void main() => runApp(const MediaCacheDemoApp());

class MediaCacheDemoApp extends StatelessWidget {
  const MediaCacheDemoApp({super.key});

  @override
  Widget build(BuildContext context) {
    return MaterialApp(
      title: 'MediaCache Demo',
      debugShowCheckedModeBanner: false,
      theme: ThemeData(
        colorScheme: ColorScheme.fromSeed(
          seedColor: const Color(0xFF0f3460),
          brightness: Brightness.dark,
        ),
        useMaterial3: true,
      ),
      home: const DemoHome(),
    );
  }
}

class DemoHome extends StatefulWidget {
  const DemoHome({super.key});
  @override
  State<DemoHome> createState() => _DemoHomeState();
}

class _DemoHomeState extends State<DemoHome> {
  MediaCache? _cache;
  int _currentIndex = 0;

  @override
  void initState() {
    super.initState();
    _initCache();
  }

  Future<void> _initCache() async {
    String basePath;
    if (kIsWeb) {
      basePath = 'mediacache_demo';
    } else {
      final dir = await getApplicationCacheDirectory();
      basePath = '${dir.path}/mediacache_demo';
    }
    final cache = await MediaCache.create(
      config: CacheConfig(
        basePath: basePath,
        maxSizeBytes: 100 * 1024 * 1024,
        maxConcurrentDownloads: 6,
        debug: true,
      ),
    );
    setState(() => _cache = cache);
  }

  @override
  void dispose() {
    _cache?.dispose(); // Fire-and-forget; State.dispose() must be synchronous
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    if (_cache == null) {
      return const Scaffold(body: Center(child: CircularProgressIndicator()));
    }

    final screens = [
      BasicCacheScreen(cache: _cache!),
      StrategiesScreen(cache: _cache!),
      DownloadsScreen(cache: _cache!),
      EventsScreen(cache: _cache!),
      VideoStreamingScreen(cache: _cache!),
    ];

    return Scaffold(
      body: IndexedStack(index: _currentIndex, children: screens),
      bottomNavigationBar: NavigationBar(
        selectedIndex: _currentIndex,
        onDestinationSelected: (i) => setState(() => _currentIndex = i),
        destinations: const [
          NavigationDestination(icon: Icon(Icons.storage), label: 'Cache'),
          NavigationDestination(
              icon: Icon(Icons.swap_vert), label: 'Strategies'),
          NavigationDestination(
              icon: Icon(Icons.download), label: 'Downloads'),
          NavigationDestination(
              icon: Icon(Icons.notifications), label: 'Events'),
          NavigationDestination(
              icon: Icon(Icons.play_circle), label: 'Video'),
        ],
      ),
    );
  }
}
