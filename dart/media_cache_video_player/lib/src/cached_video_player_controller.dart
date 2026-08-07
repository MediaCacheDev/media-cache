import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'package:flutter/foundation.dart';
import 'package:flutter/widgets.dart';
import 'package:media_cache/media_cache.dart';
import 'package:video_player_platform_interface/video_player_platform_interface.dart';
import 'package:media_cache_video_player_android/media_cache_video_player_android.dart';
import 'package:media_cache_video_player_avfoundation/media_cache_video_player_avfoundation.dart';

enum CachedVideoPlayerState { idle, initializing, ready, playing, paused, ended, error }

/// Which playback tier a [CachedVideoPlayerController] drives.
///
/// Mirrors the cross-platform two-tier split (React Native `<CachedVideo>` vs
/// `<StreamingVideo>`; Capacitor `<media-cache-player playback-mode>`):
///
/// * [streaming] — stream-while-cache. The native player reads through the
///   cache `MediaCacheDataSource` (Android) / `CacheResourceLoaderDelegate` (iOS),
///   downloading ranges on demand while playing. This is the existing default.
/// * [download] — download-then-play (simple tier). `cache.get()` fully
///   downloads the file first, then the **stock** player plays the finished
///   local file with no cache data source / resource loader in the playback
///   path. Truest decoupling → instant/exact seek, no streaming machinery.
/// * [file] — play an already-resolved local file directly (no cache fetch).
enum CachedVideoPlaybackTier { streaming, download, file }

class CachedVideoPlayerValue {
  final Duration position;
  final Duration duration;
  final CachedVideoPlayerState state;
  final bool isBuffering;
  final double aspectRatio;
  final String? errorMessage;

  const CachedVideoPlayerValue({
    this.position = Duration.zero,
    this.duration = Duration.zero,
    this.state = CachedVideoPlayerState.idle,
    this.isBuffering = false,
    this.aspectRatio = 16.0 / 9.0,
    this.errorMessage,
  });

  bool get isPlaying => state == CachedVideoPlayerState.playing;
  bool get isInitialized =>
      state != CachedVideoPlayerState.idle &&
      state != CachedVideoPlayerState.initializing;

  CachedVideoPlayerValue copyWith({
    Duration? position,
    Duration? duration,
    CachedVideoPlayerState? state,
    bool? isBuffering,
    double? aspectRatio,
    String? errorMessage,
  }) {
    return CachedVideoPlayerValue(
      position: position ?? this.position,
      duration: duration ?? this.duration,
      state: state ?? this.state,
      isBuffering: isBuffering ?? this.isBuffering,
      aspectRatio: aspectRatio ?? this.aspectRatio,
      errorMessage: errorMessage ?? this.errorMessage,
    );
  }
}

class CachedVideoPlayerController extends ChangeNotifier {
  /// The cache instance. Required for the [CachedVideoPlaybackTier.streaming]
  /// and [CachedVideoPlaybackTier.download] tiers; `null` for the pure
  /// [CachedVideoPlaybackTier.file] tier (which never touches the cache).
  final MediaCache? cache;

  /// Remote media URL for the streaming/download tiers, or a local file path /
  /// `file://` URI for the [CachedVideoPlaybackTier.file] tier.
  final String url;
  final VideoDownloadMode downloadMode;
  final CacheStrategy? cacheStrategy;

  /// Per-request options forwarded to `cache.get()` in the
  /// [CachedVideoPlaybackTier.download] tier (strategy / ttl / tags / priority
  /// / pinned / headers / retry / …). In the [CachedVideoPlaybackTier.streaming]
  /// tier these are threaded through `setCacheConfig` to the native cache
  /// session so the streamed video becomes a first-class cache entry (honouring
  /// TTL / tags / authed headers / priority / … on its range fetches). Ignored
  /// by the [CachedVideoPlaybackTier.file] tier.
  final GetOptions? getOptions;

  /// Per-call eviction unit for the [CachedVideoPlaybackTier.streaming] tier:
  /// [VideoShape.chunk] (reclaim individual chunks under disk pressure) or
  /// [VideoShape.whole] (evict the video as one unit). `null` inherits the
  /// cache-level `videoEvictionMode`, and stays distinct from an explicit
  /// [VideoShape.whole] — only the latter refuses a chunk-eviction request.
  /// Ignored by the other tiers.
  final VideoShape? videoEvictionMode;

  /// Optional explicit adaptive-streaming format hint for the
  /// [CachedVideoPlaybackTier.streaming] tier: `'hls'`, `'dash'`, or
  /// `'progressive'`. Needed when a signed manifest URL carries no `.m3u8`/`.mpd`
  /// extension (the native players otherwise sniff the URL extension). Mirrors
  /// Android's Pigeon `formatHint`; on iOS only `'hls'` is meaningful (no DASH).
  /// `null` falls back to extension sniffing.
  final String? format;

  /// Which playback tier this controller drives. See [CachedVideoPlaybackTier].
  final CachedVideoPlaybackTier tier;

  CachedVideoPlayerValue _value = const CachedVideoPlayerValue();
  CachedVideoPlayerValue get value => _value;

  int? _playerId;
  int? get playerId => _playerId;

  bool _disposed = false;
  StreamSubscription<VideoEvent>? _eventSubscription;
  Timer? _positionTimer;

  VideoPlayerPlatform get _platform => VideoPlayerPlatform.instance;

  /// Streaming tier (stream-while-cache) — the default, backwards-compatible
  /// behaviour. The native player reads through the cache data source /
  /// resource loader, downloading ranges on demand while playing.
  CachedVideoPlayerController({
    required MediaCache this.cache,
    required this.url,
    this.downloadMode = VideoDownloadMode.progressive,
    this.cacheStrategy,
    this.getOptions,
    this.videoEvictionMode,
    this.format,
  }) : tier = CachedVideoPlaybackTier.streaming;

  /// Download-then-play (simple tier). Fully downloads [url] into the cache via
  /// `cache.get()`, then plays the finished local file with the **stock**
  /// player — no `MediaCacheDataSource` / resource-loader in the playback path.
  ///
  /// Mirrors React Native's `<CachedVideo>` and Capacitor's
  /// `<media-cache-player playback-mode="download">`. Routing the download
  /// through `cache.get()` inherits full [GetOptions] parity for free.
  CachedVideoPlayerController.download({
    required MediaCache this.cache,
    required this.url,
    this.getOptions,
  })  : downloadMode = VideoDownloadMode.full,
        cacheStrategy = null,
        videoEvictionMode = null,
        format = null,
        tier = CachedVideoPlaybackTier.download;

  /// Play an already-resolved local file directly — no cache fetch, no cache
  /// data source. Pass a filesystem path or `file://` URI (e.g. a previously
  /// resolved `CachedMedia.src`). Useful when you've already run `cache.get()`
  /// yourself and just want the decoupled plain-file player.
  CachedVideoPlayerController.file(
    String path, {
    this.cache,
  })  : url = path,
        downloadMode = VideoDownloadMode.full,
        cacheStrategy = null,
        getOptions = null,
        videoEvictionMode = null,
        format = null,
        tier = CachedVideoPlaybackTier.file;

  /// Normalise a cache `src` (filesystem path or URI) into a player-ready URI.
  /// Already-schemed values (`file://`, `content://`, …) pass through; bare
  /// absolute paths are encoded via `Uri.file` so spaces/special chars survive.
  static String _toPlayableUri(String src) {
    if (src.contains('://')) return src;
    return Uri.file(src).toString();
  }

  /// Serialize [GetOptions] to the JSON bundle the native plugins parse into a
  /// cache `GetOptions` / `mc_get_options_t`. Returns `null` when there are no
  /// options, so the native side takes the narrow (downloadMode + strategy)
  /// path. Wire keys mirror the `media_cache` MethodChannel `get()`
  /// payload so the same field semantics apply. `resolveSignedUrl` is omitted
  /// (a callback can't cross the player boundary — resolve the URL in Dart and
  /// pass the resolved `url` for signed streaming).
  static String? _serializeStreamOptions(
    GetOptions? opts,
    String? format,
    VideoShape? videoEvictionMode,
  ) {
    // Emit a bundle if there are options OR a format hint to thread (the iOS
    // player reads `format` from this same JSON to override extension sniffing)
    // OR a controller-level eviction unit, which travels inside the bundle on
    // Android (the data-source factory reads it off the parsed session options).
    if (opts == null &&
        (format == null || format.isEmpty) &&
        videoEvictionMode == null) {
      return null;
    }
    final shape = videoEvictionMode ??
        (opts is StreamingSessionOptions ? opts.videoEvictionMode : null);
    final map = <String, dynamic>{
      if (shape != null) 'videoEvictionMode': shape.wireValue,
      if (format != null && format.isNotEmpty) 'format': format,
      if (opts != null) ...{
        'strategy': opts.strategy.value,
        'ttl': opts.ttl ?? -1,
        if (opts.cacheKey != null) 'cacheKey': opts.cacheKey,
        'ignoreServerHeaders': opts.ignoreServerHeaders ? 1 : 0,
        if (opts.tags.isNotEmpty) 'tags': opts.tags,
        if (opts.headers.isNotEmpty) 'headerKeys': opts.headers.keys.toList(),
        if (opts.headers.isNotEmpty) 'headerValues': opts.headers.values.toList(),
        'pinned': opts.pinned,
        'priority': opts.priority.value,
        if (opts.includeQueryString != null)
          'includeQueryString': opts.includeQueryString,
        if (opts.retry != null)
          'retryConfigJson': jsonEncode(opts.retry!.toJson()),
        // Streaming-only knobs live on the StreamingSessionOptions subclass
        // (GetOptions was split so get()/put() don't carry stream fields).
        // Only emit them when the caller actually passed a streaming bundle.
        if (opts is StreamingSessionOptions) ...{
          if (opts.prefetchBytes != 0) 'prefetchBytes': opts.prefetchBytes,
          if (opts.prefetchSeconds != 0) 'prefetchSeconds': opts.prefetchSeconds,
          if (opts.fetchAheadSeconds != 0)
            'fetchAheadSeconds': opts.fetchAheadSeconds,
          if (opts.videoStorageMode != null)
            'videoStorageMode': opts.videoStorageMode!.wireValue,
          if (opts.chunkSizeBytes != 0) 'chunkSizeBytes': opts.chunkSizeBytes,
          if (opts.bitrate != null && opts.bitrate!.isNotEmpty)
            'bitrate': opts.bitrate,
        },
      },
    };
    return jsonEncode(map);
  }

  void _clearPendingCacheConfig() {
    if (Platform.isAndroid) {
      CachedAndroidVideoPlayer.clearCacheConfig();
    } else if (Platform.isIOS) {
      CachedAVFoundationVideoPlayer.clearCacheConfig();
    }
  }

  void _failInitialize(String message) {
    if (_disposed) return;
    _value = _value.copyWith(
      state: CachedVideoPlayerState.error,
      errorMessage: message,
    );
    notifyListeners();
  }

  Future<void> initialize() async {
    if (_disposed) return;
    _value = _value.copyWith(state: CachedVideoPlayerState.initializing);
    notifyListeners();

    await _platform.init();
    if (_disposed) return;

    final String playUri;
    final DataSourceType sourceType;

    switch (tier) {
      case CachedVideoPlaybackTier.streaming:
        final mc = cache!;
        final int strategyInt =
            downloadMode == VideoDownloadMode.full ? 1 : 0;
        final int cacheStrategyInt = cacheStrategy?.value ?? 0;
        // Serialize the full per-request option bundle so the native cache
        // session honours TTL / tags / authed headers / priority / retry /
        // pinned on its range fetches — making the streamed video a first-class
        // cache entry, matching the imperative `createStreamingSession` path.
        final String? streamOptionsJson =
            _serializeStreamOptions(getOptions, format, videoEvictionMode);
        if (Platform.isAndroid) {
          CachedAndroidVideoPlayer.setCacheConfig(
            cachePtr: mc.nativePointerAddress,
            downloadMode: strategyInt,
            cacheStrategy: cacheStrategyInt,
            streamOptionsJson: streamOptionsJson,
            videoEvictionMode: videoEvictionMode?.wireValue,
          );
        } else if (Platform.isIOS) {
          CachedAVFoundationVideoPlayer.setCacheConfig(
            cachePtr: mc.nativePointerAddress,
            downloadMode: strategyInt,
            cacheStrategy: cacheStrategyInt,
            streamOptionsJson: streamOptionsJson,
            videoEvictionMode: videoEvictionMode?.wireValue,
          );
        }
        playUri = url;
        sourceType = DataSourceType.network;
        break;

      case CachedVideoPlaybackTier.download:
        CachedMedia? media;
        try {
          media = await cache!.get(url, options: getOptions);
        } catch (e) {
          _failInitialize('Download failed: $e');
          return;
        }
        if (_disposed) return;
        final src = media?.src;
        if (src == null || src.isEmpty) {
          _failInitialize('Download produced no local file for $url');
          return;
        }
        // Drop any cache config left pending by a previous (streaming) player
        // so we hit the stock plain-file branch (cachePtr null) — decoupled
        // from the cache during playback.
        _clearPendingCacheConfig();
        playUri = _toPlayableUri(src);
        sourceType = DataSourceType.file;
        break;

      case CachedVideoPlaybackTier.file:
        _clearPendingCacheConfig();
        playUri = _toPlayableUri(url);
        sourceType = DataSourceType.file;
        break;
    }

    _playerId = await _platform.create(
      DataSource(
        sourceType: sourceType,
        uri: playUri,
      ),
    );

    if (_disposed || _playerId == null) return;

    _eventSubscription = _platform.videoEventsFor(_playerId!).listen(
      _onVideoEvent,
      onError: (Object e) {
        _value = _value.copyWith(
          state: CachedVideoPlayerState.error,
          errorMessage: e.toString(),
        );
        notifyListeners();
      },
    );

    _startPositionPolling();
  }

  void _startPositionPolling() {
    _positionTimer?.cancel();
    _positionTimer = Timer.periodic(const Duration(milliseconds: 200), (_) {
      _pollPosition();
    });
  }

  Future<void> _pollPosition() async {
    if (_disposed || _playerId == null) return;
    final pos = await _platform.getPosition(_playerId!);
    if (_disposed) return;
    if (pos != _value.position) {
      _value = _value.copyWith(position: pos);
      notifyListeners();
    }
  }

  void _onVideoEvent(VideoEvent event) {
    if (_disposed) return;
    switch (event.eventType) {
      case VideoEventType.initialized:
        final size = event.size;
        double ratio = 16.0 / 9.0;
        if (size != null && size.width > 0 && size.height > 0) {
          ratio = size.width / size.height;
        }
        final dur = event.duration ?? Duration.zero;
        _value = _value.copyWith(
          state: CachedVideoPlayerState.ready,
          duration: dur,
          aspectRatio: ratio,
        );
        break;
      case VideoEventType.completed:
        _value = _value.copyWith(state: CachedVideoPlayerState.ended);
        break;
      case VideoEventType.bufferingStart:
        _value = _value.copyWith(isBuffering: true);
        break;
      case VideoEventType.bufferingEnd:
        _value = _value.copyWith(isBuffering: false);
        break;
      case VideoEventType.isPlayingStateUpdate:
        _value = _value.copyWith(
          state: event.isPlaying == true
              ? CachedVideoPlayerState.playing
              : CachedVideoPlayerState.paused,
        );
        break;
      default:
        break;
    }
    notifyListeners();
  }

  Widget buildView() {
    if (_playerId == null) return const SizedBox.shrink();
    return _platform.buildView(_playerId!);
  }

  Future<void> play() async {
    if (_playerId == null || _disposed) return;
    _value = _value.copyWith(state: CachedVideoPlayerState.playing);
    notifyListeners();
    await _platform.play(_playerId!);
  }

  Future<void> pause() async {
    if (_playerId == null || _disposed) return;
    _value = _value.copyWith(state: CachedVideoPlayerState.paused);
    notifyListeners();
    await _platform.pause(_playerId!);
  }

  Future<void> seekTo(Duration position) async {
    if (_playerId == null || _disposed) return;
    await _platform.seekTo(_playerId!, position);
  }

  Future<void> setVolume(double volume) async {
    if (_playerId == null || _disposed) return;
    await _platform.setVolume(_playerId!, volume);
  }

  Future<void> setPlaybackSpeed(double speed) async {
    if (_playerId == null || _disposed) return;
    await _platform.setPlaybackSpeed(_playerId!, speed);
  }

  Future<void> setLooping(bool looping) async {
    if (_playerId == null || _disposed) return;
    await _platform.setLooping(_playerId!, looping);
  }

  Future<Duration> get position async {
    if (_playerId == null || _disposed) return Duration.zero;
    return _platform.getPosition(_playerId!);
  }

  @override
  void dispose() {
    if (!_disposed) {
      _disposed = true;
      _positionTimer?.cancel();
      _eventSubscription?.cancel();
      if (_playerId != null) {
        _platform.dispose(_playerId!);
      }
    }
    super.dispose();
  }
}
