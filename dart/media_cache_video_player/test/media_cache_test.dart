import 'dart:async';
import 'dart:convert';

import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:media_cache/media_cache.dart';
import 'package:media_cache_video_player/src/media_cache_source.dart';
import 'package:media_cache_video_player/video_player.dart';
import 'package:media_cache_video_player_android/media_cache_video_player_android.dart';
import 'package:media_cache_video_player_android/src/messages.g.dart'
    as android;
import 'package:media_cache_video_player_avfoundation/media_cache_video_player_avfoundation.dart';
import 'package:media_cache_video_player_avfoundation/src/messages.g.dart'
    as ios;
import 'package:video_player_platform_interface/video_player_platform_interface.dart'
    show VideoPlayerPlatform;

const int _cachePtr = 0x5eed;
final Uri _url = Uri.parse('https://cdn.test/clip.mp4');

class _FakeCache extends Fake implements MediaCache {
  _FakeCache({this.src = '/data/cache/clip.mp4', this.getError});

  final String src;
  final Object? getError;
  final List<(String, GetOptions?)> gets = <(String, GetOptions?)>[];
  Completer<void>? getGate;

  @override
  int get nativePointerAddress => _cachePtr;

  @override
  Future<CachedMedia?> get(String url, {GetOptions? options}) async {
    gets.add((url, options));
    await getGate?.future;
    if (getError != null) {
      throw getError!;
    }
    return CachedMedia(src: src, fromCache: false, sizeBytes: 1, cacheKey: url);
  }
}

class _FakeAndroidApi extends Fake implements android.AndroidVideoPlayerApi {
  final List<android.CreationOptions> created = <android.CreationOptions>[];

  @override
  Future<void> initialize() async {}

  @override
  Future<android.TexturePlayerIds> createForTextureView(
    android.CreationOptions options,
  ) async {
    created.add(options);
    return android.TexturePlayerIds(
      playerId: created.length,
      textureId: created.length,
    );
  }

  @override
  Future<void> dispose(int playerId) async {}
}

class _FakeAndroidPlayerApi extends Fake
    implements android.VideoPlayerInstanceApi {}

class _FakeIosApi extends Fake implements ios.AVFoundationVideoPlayerApi {
  final List<ios.CreationOptions> created = <ios.CreationOptions>[];

  @override
  Future<void> initialize() async {}

  @override
  Future<ios.TexturePlayerIds> createForTextureView(
    ios.CreationOptions params,
  ) async {
    created.add(params);
    return ios.TexturePlayerIds(
      playerId: created.length,
      textureId: created.length,
    );
  }
}

class _FakeIosPlayerApi extends Fake implements ios.VideoPlayerInstanceApi {
  @override
  Future<void> dispose() async {}
}

/// Starts [controller]'s initialize (which never completes here: the fakes
/// send no `initialized` event) and waits until the player has been created.
Future<void> _create(VideoPlayerController controller) async {
  unawaited(controller.initialize().catchError((Object _) {}));
  await pumpEventQueue();
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  tearDown(() {
    debugDefaultTargetPlatformOverride = null;
    CachedAndroidVideoPlayer.clearCacheConfig();
    CachedAVFoundationVideoPlayer.clearCacheConfig();
  });

  group('on Android', () {
    late _FakeAndroidApi api;

    setUp(() {
      debugDefaultTargetPlatformOverride = TargetPlatform.android;
      api = _FakeAndroidApi();
      VideoPlayerPlatform.instance = CachedAndroidVideoPlayer(
        pluginApi: api,
        playerApiProvider: (_) => _FakeAndroidPlayerApi(),
        videoEventStreamProvider: (_) =>
            const Stream<android.PlatformVideoEvent>.empty(),
      );
    });

    test('cached streams through the cache', () async {
      final controller = VideoPlayerController.cached(
        _FakeCache(),
        _url,
        downloadMode: VideoDownloadMode.full,
        cacheStrategy: CacheStrategy.networkOnly,
        videoEvictionMode: VideoShape.chunk,
        formatHint: VideoFormat.hls,
        getOptions: const StreamingSessionOptions(
          cacheKey: 'clip',
          prefetchBytes: 1024,
        ),
      );
      await _create(controller);

      final android.CreationOptions options = api.created.single;
      expect(options.uri, _url.toString());
      expect(options.cachePtr, _cachePtr);
      expect(options.downloadMode, VideoDownloadMode.full.value);
      expect(options.cacheStrategy, 'network-only');
      expect(options.videoEvictionMode, 'chunk');
      expect(options.formatHint, android.PlatformVideoFormat.hls);
      final Map<String, dynamic> json =
          jsonDecode(options.streamOptionsJson!) as Map<String, dynamic>;
      expect(json['cacheKey'], 'clip');
      expect(json['prefetchBytes'], 1024);
      expect(json['videoEvictionMode'], 'chunk');
      expect(json['format'], 'hls');
      await controller.dispose();
    });

    test('a later uncached player does not inherit the cache config', () async {
      final cached = VideoPlayerController.cached(_FakeCache(), _url);
      await _create(cached);
      final plain = VideoPlayerController.networkUrl(_url);
      await _create(plain);

      expect(api.created.first.cachePtr, _cachePtr);
      expect(api.created.last.cachePtr, isNull);
      expect(api.created.last.streamOptionsJson, isNull);
      await cached.dispose();
      await plain.dispose();
    });

    test('cachedDownload downloads, then plays the local file', () async {
      final cache = _FakeCache(src: '/data/cache/my clip.mp4');
      const getOptions = GetOptions(cacheKey: 'clip');
      final controller = VideoPlayerController.cachedDownload(
        cache,
        _url,
        getOptions: getOptions,
      );
      await _create(controller);

      expect(cache.gets.single.$1, _url.toString());
      expect(cache.gets.single.$2, same(getOptions));
      final android.CreationOptions options = api.created.single;
      expect(options.uri, 'file:///data/cache/my%20clip.mp4');
      expect(options.cachePtr, isNull);
      await controller.dispose();
    });

    test('cachedDownload passes an already-schemed src through', () async {
      final controller = VideoPlayerController.cachedDownload(
        _FakeCache(src: 'content://media/clip'),
        _url,
      );
      await _create(controller);

      expect(api.created.single.uri, 'content://media/clip');
      await controller.dispose();
    });

    test('a failed download errors the controller', () async {
      final controller = VideoPlayerController.cachedDownload(
        _FakeCache(getError: StateError('offline')),
        _url,
      );

      await expectLater(controller.initialize(), throwsStateError);
      expect(controller.value.hasError, isTrue);
      expect(controller.value.errorDescription, contains('offline'));
      expect(api.created, isEmpty);
      await controller.dispose().timeout(const Duration(seconds: 1));
    });

    test('disposing during the download creates no player', () async {
      final cache = _FakeCache()..getGate = Completer<void>();
      final controller = VideoPlayerController.cachedDownload(cache, _url);
      final Future<void> initializing = controller.initialize();
      await pumpEventQueue();
      await controller.dispose();
      cache.getGate!.complete();
      await initializing;

      expect(api.created, isEmpty);
    });
  });

  group('on iOS', () {
    late _FakeIosApi api;

    setUp(() {
      debugDefaultTargetPlatformOverride = TargetPlatform.iOS;
      api = _FakeIosApi();
      VideoPlayerPlatform.instance = CachedAVFoundationVideoPlayer(
        pluginApi: api,
        playerApiProvider: (_) => _FakeIosPlayerApi(),
      );
    });

    setUp(() {
      // The iOS implementation listens on a per-player event channel.
      for (int id = 1; id <= 2; id++) {
        TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
            .setMockStreamHandler(
              EventChannel('flutter.dev/videoPlayer/videoEvents$id'),
              MockStreamHandler.inline(onListen: (_, _) {}),
            );
      }
    });

    test('cached streams through the cache', () async {
      final controller = VideoPlayerController.cached(
        _FakeCache(),
        _url,
        formatHint: VideoFormat.hls,
        videoEvictionMode: VideoShape.whole,
      );
      await _create(controller);

      final ios.CreationOptions options = api.created.single;
      expect(options.uri, _url.toString());
      expect(options.cachePtr, _cachePtr);
      expect(options.downloadMode, VideoDownloadMode.progressive.value);
      expect(options.videoEvictionMode, 'whole');
      final Map<String, dynamic> json =
          jsonDecode(options.streamOptionsJson!) as Map<String, dynamic>;
      expect(json['format'], 'hls');
      await controller.dispose();
    });

    test('a later uncached player does not inherit the cache config', () async {
      final cached = VideoPlayerController.cached(_FakeCache(), _url);
      await _create(cached);
      final plain = VideoPlayerController.networkUrl(_url);
      await _create(plain);

      expect(api.created.first.cachePtr, _cachePtr);
      expect(api.created.last.cachePtr, isNull);
      await cached.dispose();
      await plain.dispose();
    });
  });

  group('serializeStreamOptions', () {
    test('returns null when there is nothing to send', () {
      expect(MediaCacheSource.serializeStreamOptions(null, null, null), isNull);
      expect(MediaCacheSource.serializeStreamOptions(null, '', null), isNull);
    });

    test('carries request and streaming options', () {
      final String? json = MediaCacheSource.serializeStreamOptions(
        const StreamingSessionOptions(
          ttl: 60,
          tags: <String>['a'],
          headers: <String, String>{'Authorization': 'Bearer x'},
          pinned: true,
          includeQueryString: false,
          prefetchSeconds: 3,
          bitrate: 'lowest',
          videoEvictionMode: VideoShape.chunk,
          maxInMemoryBodyBytes: 4096,
        ),
        'dash',
        null,
      );
      final map = jsonDecode(json!) as Map<String, dynamic>;
      expect(map['ttl'], 60);
      expect(map['maxInMemoryBodyBytes'], 4096);
      expect(map['tags'], <String>['a']);
      expect(map['headerKeys'], <String>['Authorization']);
      expect(map['headerValues'], <String>['Bearer x']);
      expect(map['pinned'], true);
      expect(map['includeQueryString'], false);
      expect(map['prefetchSeconds'], 3);
      expect(map['bitrate'], 'lowest');
      expect(map['videoEvictionMode'], 'chunk');
      expect(map['format'], 'dash');
      expect(map.containsKey('prefetchBytes'), isFalse);
      expect(map.containsKey('strategy'), isFalse);
    });

    test('carries the strategy as a type or a descriptor', () {
      Object? strategyOf(CacheStrategy strategy) => (jsonDecode(
            MediaCacheSource.serializeStreamOptions(
              GetOptions(strategy: strategy),
              null,
              null,
            )!,
          ) as Map<String, dynamic>)['strategy'];
      expect(strategyOf(CacheStrategy.cacheOnly), 'cache-only');
      expect(strategyOf(const NetworkFirst(fallbackAfterMs: 400)), {
        'type': 'network-first',
        'fallbackAfterMs': 400,
      });
    });

    test('carries only the timeouts that are set', () {
      Map<String, dynamic> mapOf(GetOptions opts) => jsonDecode(
            MediaCacheSource.serializeStreamOptions(opts, null, null)!,
          ) as Map<String, dynamic>;
      expect(
        mapOf(const GetOptions(timeouts: TransportTimeouts(stallMs: 60000)))[
            'timeouts'],
        {'stallMs': 60000},
      );
      expect(mapOf(const GetOptions()).containsKey('timeouts'), isFalse);
    });

    test('an explicit eviction mode wins over the options one', () {
      final String? json = MediaCacheSource.serializeStreamOptions(
        const StreamingSessionOptions(videoEvictionMode: VideoShape.chunk),
        null,
        VideoShape.whole,
      );
      expect(
        (jsonDecode(json!) as Map<String, dynamic>)['videoEvictionMode'],
        'whole',
      );
    });
  });
}
