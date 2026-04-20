import 'dart:async';
import 'dart:typed_data';

import 'types.dart';

class MediaCache {
  MediaCache._();

  static Future<MediaCache> create({required CacheConfig config}) async {
    throw UnsupportedError('MediaCache is not supported on this platform');
  }

  factory MediaCache({required CacheConfig config}) {
    throw UnsupportedError('MediaCache is not supported on this platform');
  }

  factory MediaCache.simple({required String basePath, int maxSizeBytes = 500000000}) {
    throw UnsupportedError('MediaCache is not supported on this platform');
  }

  Future<void> dispose() async => throw UnsupportedError('Not supported');
  Future<void> setOnline(bool online) async => throw UnsupportedError('Not supported');
  int get nativePointerAddress => throw UnsupportedError('Not supported');
  bool get isServiceWorkerControlled => false;

  Future<CacheResult?> get(String url, {GetOptions? options}) async =>
      throw UnsupportedError('Not supported');
  Future<CacheResult?> getAsync(String url, {GetOptions? options}) =>
      get(url, options: options);
  DownloadHandle getLive(String url, {GetOptions? options}) =>
      throw UnsupportedError('Not supported');
  Future<bool> has(String key) async => throw UnsupportedError('Not supported');
  Future<void> invalidate(String key) async => throw UnsupportedError('Not supported');
  Future<void> pin(String key) async => throw UnsupportedError('Not supported');
  Future<void> unpin(String key) async => throw UnsupportedError('Not supported');
  Future<int> invalidateByTag(String tag) async => throw UnsupportedError('Not supported');
  Future<void> clear() async => throw UnsupportedError('Not supported');
  Future<CacheStats> stats() async => throw UnsupportedError('Not supported');
  Future<CacheMetrics> metrics() async => throw UnsupportedError('Not supported');
  Future<void> resetMetrics() async => throw UnsupportedError('Not supported');
  Future<void> markActive() async => throw UnsupportedError('Not supported');
  Future<void> cancelAllDownloads() async => throw UnsupportedError('Not supported');
  Future<int> runProactiveSweep() async => throw UnsupportedError('Not supported');
  Future<int> runIdleSweep() async => throw UnsupportedError('Not supported');
  Future<int> runBackgroundSweep() async => throw UnsupportedError('Not supported');
  Future<List<CacheEntry>> listAll() async => throw UnsupportedError('Not supported');
  Future<CacheEntry?> getEntry(String key) async => throw UnsupportedError('Not supported');
  Future<SyncResult> sync({bool removeOrphans = true}) async =>
      throw UnsupportedError('Not supported');
  Future<void> enqueueDownload(String key, String url,
          {int rangeStart = -1,
          int rangeEnd = -1,
          DownloadPriority priority = DownloadPriority.normal}) async =>
      throw UnsupportedError('Not supported');
  Future<void> cancelDownload(String key) async => throw UnsupportedError('Not supported');
  Future<StreamingSession> createStreamingSession(String key, String url,
          {VideoPrefetchStrategy prefetchStrategy = VideoPrefetchStrategy.progressive,
          CacheStrategy cacheStrategy = CacheStrategy.cacheFirst}) async =>
      throw UnsupportedError('Not supported');
  Future<Uint8List> readBlocking(String key, int start, int end) async =>
      throw UnsupportedError('Not supported');
  Future<int> getTotalSize(String key) async => throw UnsupportedError('Not supported');
  Future<List<ByteRange>> bufferedRanges(String key) async =>
      throw UnsupportedError('Not supported');
  Stream<CacheEvent> eventStream({Duration interval = const Duration(milliseconds: 750)}) =>
      throw UnsupportedError('Not supported');
}

class StreamingSession {
  final String key;
  StreamingSession._(this.key);

  Future<void> requestRange(int start, int end) async =>
      throw UnsupportedError('Not supported');
  Future<Uint8List> read(int start, int end) async =>
      throw UnsupportedError('Not supported');
  Future<void> playerIdle() async => throw UnsupportedError('Not supported');
  Future<List<ByteRange>> bufferedRanges() async =>
      throw UnsupportedError('Not supported');
  Future<void> destroy() async => throw UnsupportedError('Not supported');
}

class DownloadHandle {
  HandleState get state => throw UnsupportedError('Not supported');
  String? get uri => throw UnsupportedError('Not supported');
  bool get loading => throw UnsupportedError('Not supported');
  HandleStatus get status => throw UnsupportedError('Not supported');
  Stream<HandleState> get changes => throw UnsupportedError('Not supported');
  Future<CacheResult> get asFuture => throw UnsupportedError('Not supported');
  void cancel() => throw UnsupportedError('Not supported');
  void dispose() => throw UnsupportedError('Not supported');
}
