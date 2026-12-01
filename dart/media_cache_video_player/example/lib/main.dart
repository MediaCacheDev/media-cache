import 'package:flutter/material.dart';
import 'package:media_cache/media_cache.dart';
import 'package:media_cache_video_player/media_cache_video_player.dart';

final _videoUrl = Uri.parse(
  'https://flutter.github.io/assets-for-api-docs/assets/videos/butterfly.mp4',
);

void main() => runApp(const MaterialApp(home: ExamplePage()));

class ExamplePage extends StatefulWidget {
  const ExamplePage({super.key});

  @override
  State<ExamplePage> createState() => _ExamplePageState();
}

class _ExamplePageState extends State<ExamplePage> {
  MediaCache? _cache;
  VideoPlayerController? _controller;

  @override
  void initState() {
    super.initState();
    _start();
  }

  Future<void> _start() async {
    final cache = await MediaCache.create();
    // Stream-while-caching: playback starts at once, the cache fills behind
    // the playhead, and the next play comes from disk.
    final controller = VideoPlayerController.cached(
      cache,
      _videoUrl,
      downloadMode: VideoDownloadMode.progressive,
    );
    await controller.initialize();
    await controller.setLooping(true);
    await controller.play();
    if (!mounted) {
      await controller.dispose();
      await cache.dispose();
      return;
    }
    setState(() {
      _cache = cache;
      _controller = controller;
    });
  }

  @override
  void dispose() {
    _controller?.dispose();
    _cache?.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final controller = _controller;
    return Scaffold(
      appBar: AppBar(title: const Text('media_cache_video_player')),
      body: Center(
        child: controller == null
            ? const CircularProgressIndicator()
            : AspectRatio(
                aspectRatio: controller.value.aspectRatio,
                child: VideoPlayer(controller),
              ),
      ),
    );
  }
}
