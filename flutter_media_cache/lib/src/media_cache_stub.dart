// Fallback MediaCache stub for Flutter platforms without `dart:io`.
//
// In practice this is only reached on **Flutter Web**, which is not
// supported. Every method throws `UnsupportedError` so callers get a
// clear error at runtime instead of a silent no-op.

import 'dart:async';
import 'dart:typed_data';

import 'types.dart';

const String _kUnsupported =
    'flutter_media_cache does not support Flutter Web. '
    'Use the `media-cache` npm package directly from your web build, or '
    'target Android/iOS/macOS/Linux/Windows.';

class MediaCache {
  MediaCache._();

  static Future<MediaCache> create({required CacheConfig config}) async {
    throw UnsupportedError(_kUnsupported);
  }

  factory MediaCache({required CacheConfig config}) {
    throw UnsupportedError(_kUnsupported);
  }

  factory MediaCache.simple(
      {required String basePath, int maxSizeBytes = 500000000}) {
    throw UnsupportedError(_kUnsupported);
  }

  Future<void> dispose() async => throw UnsupportedError(_kUnsupported);
  Future<void> setOnline(bool online) async =>
      throw UnsupportedError(_kUnsupported);
  int get nativePointerAddress => throw UnsupportedError(_kUnsupported);
  bool get isServiceWorkerControlled => false;

  Future<CacheEntry?> get(String url, {GetOptions? options}) async =>
      throw UnsupportedError(_kUnsupported);
  Future<CacheEntry?> getAsync(String url, {GetOptions? options}) =>
      get(url, options: options);
  DownloadHandle getLive(String url, {GetOptions? options}) =>
      throw UnsupportedError(_kUnsupported);
  Future<bool> has(String key) async => throw UnsupportedError(_kUnsupported);
  Future<void> invalidate(String key) async =>
      throw UnsupportedError(_kUnsupported);
  Future<void> pin(String key) async => throw UnsupportedError(_kUnsupported);
  Future<void> unpin(String key) async =>
      throw UnsupportedError(_kUnsupported);
  Future<int> invalidateByTag(String tag) async =>
      throw UnsupportedError(_kUnsupported);
  Future<void> clear() async => throw UnsupportedError(_kUnsupported);
  Future<CacheStats> stats() async => throw UnsupportedError(_kUnsupported);
  Future<CacheMetrics> metrics() async => throw UnsupportedError(_kUnsupported);
  Future<void> resetMetrics() async => throw UnsupportedError(_kUnsupported);
  Future<void> markActive() async => throw UnsupportedError(_kUnsupported);
  Future<void> cancelAllDownloads() async =>
      throw UnsupportedError(_kUnsupported);
  Future<int> runProactiveSweep() async =>
      throw UnsupportedError(_kUnsupported);
  Future<int> runIdleSweep() async => throw UnsupportedError(_kUnsupported);
  Future<int> runBackgroundSweep() async =>
      throw UnsupportedError(_kUnsupported);
  Future<List<CacheEntryMetadata>> listAll() async =>
      throw UnsupportedError(_kUnsupported);
  Future<CacheEntryMetadata?> getEntry(String key) async =>
      throw UnsupportedError(_kUnsupported);
  Future<List<CacheEntryMetadata>> listChunks(String key) async =>
      throw UnsupportedError(_kUnsupported);
  Future<void> setEvictionGranularity(String key, String granularity) async =>
      throw UnsupportedError(_kUnsupported);
  Future<SyncResult> sync({bool removeOrphans = true}) async =>
      throw UnsupportedError(_kUnsupported);
  Future<void> enqueueDownload(String key, String url,
          {int rangeStart = -1,
          int rangeEnd = -1,
          DownloadPriority priority = DownloadPriority.normal}) async =>
      throw UnsupportedError(_kUnsupported);
  Future<void> cancelDownload(String key) async =>
      throw UnsupportedError(_kUnsupported);
  Future<StreamingSession> createStreamingSession(String key, String url,
          {VideoDownloadMode downloadMode =
              VideoDownloadMode.progressive,
          CacheStrategy cacheStrategy = CacheStrategy.cacheFirst}) async =>
      throw UnsupportedError(_kUnsupported);
  Future<Uint8List> readBlocking(String key, int start, int end) async =>
      throw UnsupportedError(_kUnsupported);
  Future<int> getTotalSize(String key) async =>
      throw UnsupportedError(_kUnsupported);
  Future<List<ByteRange>> bufferedRanges(String key) async =>
      throw UnsupportedError(_kUnsupported);
  Stream<CacheEvent> eventStream(
          {Duration interval = const Duration(milliseconds: 750)}) =>
      throw UnsupportedError(_kUnsupported);
  Stream<CachedMediaState> watch(String url, {GetOptions? options}) =>
      throw UnsupportedError(_kUnsupported);
}

class StreamingSession {
  final String key;
  StreamingSession._(this.key);

  Future<void> requestRange(int start, int end) async =>
      throw UnsupportedError(_kUnsupported);
  Future<Uint8List> read(int start, int end) async =>
      throw UnsupportedError(_kUnsupported);
  Future<void> playerIdle() async => throw UnsupportedError(_kUnsupported);
  Future<List<ByteRange>> bufferedRanges() async =>
      throw UnsupportedError(_kUnsupported);
  Future<void> destroy() async => throw UnsupportedError(_kUnsupported);
}

class DownloadHandle {
  HandleState get state => throw UnsupportedError(_kUnsupported);
  String? get src => throw UnsupportedError(_kUnsupported);
  bool get loading => throw UnsupportedError(_kUnsupported);
  HandleStatus get status => throw UnsupportedError(_kUnsupported);
  Stream<HandleState> get changes => throw UnsupportedError(_kUnsupported);
  Future<CacheEntry> get asFuture => throw UnsupportedError(_kUnsupported);
  void cancel() => throw UnsupportedError(_kUnsupported);
  void dispose() => throw UnsupportedError(_kUnsupported);
}
