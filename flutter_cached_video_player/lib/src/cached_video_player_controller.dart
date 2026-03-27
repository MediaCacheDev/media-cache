import 'dart:async';
import 'dart:io';
import 'package:flutter/foundation.dart';
import 'package:flutter/widgets.dart';
import 'package:flutter_media_cache/flutter_media_cache.dart';
import 'package:video_player_platform_interface/video_player_platform_interface.dart';
import 'package:cached_video_player_android/cached_video_player_android.dart';
import 'package:cached_video_player_avfoundation/cached_video_player_avfoundation.dart';

enum CachedVideoPlayerState { idle, initializing, ready, playing, paused, ended, error }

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
  final MediaCache cache;
  final String url;
  final VideoPrefetchStrategy prefetchStrategy;
  final CacheStrategy? cacheStrategy;

  CachedVideoPlayerValue _value = const CachedVideoPlayerValue();
  CachedVideoPlayerValue get value => _value;

  int? _playerId;
  int? get playerId => _playerId;

  bool _disposed = false;
  StreamSubscription<VideoEvent>? _eventSubscription;
  Timer? _positionTimer;

  VideoPlayerPlatform get _platform => VideoPlayerPlatform.instance;

  CachedVideoPlayerController({
    required this.cache,
    required this.url,
    this.prefetchStrategy = VideoPrefetchStrategy.progressive,
    this.cacheStrategy,
  });

  Future<void> initialize() async {
    if (_disposed) return;
    _value = _value.copyWith(state: CachedVideoPlayerState.initializing);
    notifyListeners();

    await _platform.init();

    final int strategyInt = prefetchStrategy == VideoPrefetchStrategy.full ? 1 : 0;

    final int cacheStrategyInt = cacheStrategy?.value ?? 0;

    if (Platform.isAndroid) {
      CachedAndroidVideoPlayer.setCacheConfig(
        cachePtr: cache.nativePointerAddress,
        prefetchStrategy: strategyInt,
        cacheStrategy: cacheStrategyInt,
      );
    } else if (Platform.isIOS) {
      CachedAVFoundationVideoPlayer.setCacheConfig(
        cachePtr: cache.nativePointerAddress,
        prefetchStrategy: strategyInt,
        cacheStrategy: cacheStrategyInt,
      );
    }

    _playerId = await _platform.create(
      DataSource(
        sourceType: DataSourceType.network,
        uri: url,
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
