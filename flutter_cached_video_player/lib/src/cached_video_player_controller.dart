import 'dart:async';
import 'package:flutter/services.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter_media_cache/flutter_media_cache.dart';

enum VideoPlayerState { idle, initializing, ready, playing, paused, ended, error }

class CachedVideoPlayerValue {
  final Duration position;
  final Duration duration;
  final VideoPlayerState state;
  final bool isBuffering;
  final int totalFileSize;
  final double aspectRatio;
  final String? errorMessage;

  const CachedVideoPlayerValue({
    this.position = Duration.zero,
    this.duration = Duration.zero,
    this.state = VideoPlayerState.idle,
    this.isBuffering = false,
    this.totalFileSize = 0,
    this.aspectRatio = 16.0 / 9.0,
    this.errorMessage,
  });

  bool get isPlaying => state == VideoPlayerState.playing;

  CachedVideoPlayerValue copyWith({
    Duration? position,
    Duration? duration,
    VideoPlayerState? state,
    bool? isBuffering,
    int? totalFileSize,
    double? aspectRatio,
    String? errorMessage,
  }) {
    return CachedVideoPlayerValue(
      position: position ?? this.position,
      duration: duration ?? this.duration,
      state: state ?? this.state,
      isBuffering: isBuffering ?? this.isBuffering,
      totalFileSize: totalFileSize ?? this.totalFileSize,
      aspectRatio: aspectRatio ?? this.aspectRatio,
      errorMessage: errorMessage ?? this.errorMessage,
    );
  }
}

class CachedVideoPlayerController extends ChangeNotifier {
  static const _channel = MethodChannel('cached_video_player');
  static const _eventChannel = EventChannel('cached_video_player/events');
  static bool _listenerRegistered = false;
  static final Map<int, CachedVideoPlayerController> _controllers = {};

  final MediaCache cache;
  final String url;
  final String? cacheKey;
  final VideoPrefetchStrategy prefetchStrategy;

  CachedVideoPlayerValue _value = const CachedVideoPlayerValue();
  CachedVideoPlayerValue get value => _value;

  int? _textureId;
  int? get textureId => _textureId;

  int? _playerId;
  StreamSubscription? _eventSubscription;
  bool _disposed = false;

  CachedVideoPlayerController({
    required this.cache,
    required this.url,
    this.cacheKey,
    this.prefetchStrategy = VideoPrefetchStrategy.progressive,
  });

  static Future<void> _ensureEventListener() async {
    if (_listenerRegistered) return;
    _listenerRegistered = true;
    final completer = Completer<void>();
    _eventChannel.receiveBroadcastStream().listen(
      (event) {
        if (!completer.isCompleted) completer.complete();
        if (event is Map) {
          final playerId = event['playerId'] as int?;
          if (playerId != null) {
            _controllers[playerId]?._handleEvent(event);
          }
        }
      },
      onError: (e) {
        if (!completer.isCompleted) completer.complete();
      },
    );
    // Give the EventChannel time to establish the native connection.
    // The actual handshake happens on the next platform message cycle.
    await Future<void>.delayed(Duration.zero);
  }

  Future<void> initialize() async {
    if (_disposed) return;
    _value = _value.copyWith(state: VideoPlayerState.initializing);
    notifyListeners();

    await _ensureEventListener();

    final result = await _channel.invokeMethod<Map>('create', {
      'url': url,
      'cacheKey': cacheKey ?? url,
      'cachePtr': cache.nativePointer.address,
      'prefetchStrategy': prefetchStrategy == VideoPrefetchStrategy.full ? 1 : 0,
    });

    if (_disposed) return;

    _playerId = result!['playerId'] as int;
    _textureId = result['textureId'] as int;
    _controllers[_playerId!] = this;

    final durationMs = result['durationMs'] as int? ?? 0;
    final width = result['width'] as int? ?? 0;
    final height = result['height'] as int? ?? 0;

    _value = _value.copyWith(
      state: VideoPlayerState.ready,
      duration: Duration(milliseconds: durationMs),
      aspectRatio: (width > 0 && height > 0) ? width / height : 16.0 / 9.0,
    );
    notifyListeners();
  }

  Future<void> play() async {
    if (_playerId == null || _disposed) return;
    _value = _value.copyWith(state: VideoPlayerState.playing);
    notifyListeners();
    await _channel.invokeMethod('play', {'playerId': _playerId});
  }

  Future<void> pause() async {
    if (_playerId == null || _disposed) return;
    _value = _value.copyWith(state: VideoPlayerState.paused);
    notifyListeners();
    await _channel.invokeMethod('pause', {'playerId': _playerId});
  }

  Future<void> seekTo(Duration position) async {
    if (_playerId == null || _disposed) return;
    await _channel.invokeMethod('seekTo', {
      'playerId': _playerId,
      'positionMs': position.inMilliseconds,
    });
  }

  void _handleEvent(Map event) {
    if (_disposed) return;
    final type = event['event'] as String?;
    switch (type) {
      case 'positionChanged':
        _value = _value.copyWith(
          position: Duration(milliseconds: event['positionMs'] as int? ?? 0),
        );
        break;
      case 'durationChanged':
        _value = _value.copyWith(
          duration: Duration(milliseconds: event['durationMs'] as int? ?? 0),
        );
        break;
      case 'stateChanged':
        final stateStr = event['state'] as String? ?? '';
        _value = _value.copyWith(
          state: _parseState(stateStr),
          isBuffering: stateStr == 'buffering',
        );
        break;
      case 'videoSizeChanged':
        final w = event['width'] as int? ?? 0;
        final h = event['height'] as int? ?? 0;
        if (w > 0 && h > 0) {
          _value = _value.copyWith(aspectRatio: w / h);
        }
        break;
      case 'error':
        _value = _value.copyWith(
          state: VideoPlayerState.error,
          errorMessage: event['message'] as String?,
        );
        break;
    }
    notifyListeners();
  }

  VideoPlayerState _parseState(String state) {
    switch (state) {
      case 'playing': return VideoPlayerState.playing;
      case 'paused': return VideoPlayerState.paused;
      case 'ended': return VideoPlayerState.ended;
      case 'buffering': return VideoPlayerState.playing;
      case 'ready': return VideoPlayerState.ready;
      case 'error': return VideoPlayerState.error;
      default: return VideoPlayerState.idle;
    }
  }

  @override
  void dispose() {
    if (!_disposed) {
      _disposed = true;
      if (_playerId != null) {
        _controllers.remove(_playerId);
        _channel.invokeMethod('dispose', {'playerId': _playerId});
      }
      _eventSubscription?.cancel();
    }
    super.dispose();
  }
}
