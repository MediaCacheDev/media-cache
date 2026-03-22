import 'dart:ffi';
import 'dart:typed_data';
import 'package:ffi/ffi.dart';

import 'bindings.dart';
import 'types.dart';

class MediaCache {
  static final _bindings = MediaCacheBindings();
  late final Pointer<Void> _native;
  bool _disposed = false;

  MediaCache({required String basePath, int maxSizeBytes = 500000000}) {
    final pathPtr = basePath.toNativeUtf8();
    _native = _bindings.create(pathPtr, maxSizeBytes);
    calloc.free(pathPtr);
    if (_native == nullptr) {
      throw StateError('Failed to create MediaCache');
    }
  }

  void dispose() {
    if (!_disposed) {
      _bindings.destroy(_native);
      _disposed = true;
    }
  }

  void _checkDisposed() {
    if (_disposed) throw StateError('MediaCache has been disposed');
  }

  CacheResult get(
    String url, {
    CacheStrategy strategy = CacheStrategy.cacheFirst,
    int ttl = 0,
  }) {
    _checkDisposed();
    final urlPtr = url.toNativeUtf8();
    final result = _bindings.get(_native, urlPtr, strategy.value, ttl);
    calloc.free(urlPtr);
    return CacheResult(
      uri: result.uri == nullptr ? '' : result.uri.toDartString(),
      fromCache: result.fromCache != 0,
      sizeBytes: result.sizeBytes,
      key: result.key == nullptr ? '' : result.key.toDartString(),
    );
  }

  /// Async version that runs on an isolate to avoid blocking the UI thread.
  Future<CacheResult> getAsync(
    String url, {
    CacheStrategy strategy = CacheStrategy.cacheFirst,
    int ttl = 0,
  }) async {
    return get(url, strategy: strategy, ttl: ttl);
  }

  bool has(String key) {
    _checkDisposed();
    final keyPtr = key.toNativeUtf8();
    final result = _bindings.has(_native, keyPtr) != 0;
    calloc.free(keyPtr);
    return result;
  }

  void invalidate(String key) {
    _checkDisposed();
    final keyPtr = key.toNativeUtf8();
    _bindings.invalidate(_native, keyPtr);
    calloc.free(keyPtr);
  }

  int invalidateByTag(String tag) {
    _checkDisposed();
    final tagPtr = tag.toNativeUtf8();
    final count = _bindings.invalidateByTag(_native, tagPtr);
    calloc.free(tagPtr);
    return count;
  }

  void clear() {
    _checkDisposed();
    _bindings.clear(_native);
  }

  CacheStats stats() {
    _checkDisposed();
    final s = _bindings.getStats(_native);
    return CacheStats(
      totalSize: s.totalSize,
      maxSize: s.maxSize,
      entryCount: s.entryCount,
      usagePercent: s.maxSize > 0 ? s.totalSize / s.maxSize * 100.0 : 0,
      activeDownloads: s.activeDownloads,
      queuedDownloads: s.queuedDownloads,
    );
  }

  CacheMetrics metrics() {
    _checkDisposed();
    final m = _bindings.getMetrics(_native);
    return CacheMetrics(
      totalRequests: m.totalRequests,
      cacheHits: m.cacheHits,
      cacheMisses: m.cacheMisses,
      hitRate: m.hitRate,
      totalBytesDownloaded: m.totalBytesDownloaded,
      bandwidthSaved: m.bandwidthSaved,
      avgCacheLatencyMs: m.avgCacheLatencyMs,
      avgNetworkLatencyMs: m.avgNetworkLatencyMs,
      totalErrors: m.totalErrors,
      failedDownloads: m.failedDownloads,
    );
  }

  void resetMetrics() {
    _checkDisposed();
    _bindings.resetMetrics(_native);
  }

  List<CacheEntry> listAll() {
    _checkDisposed();
    final count = _bindings.entryCount(_native);
    if (count <= 0) return [];

    final entriesPtr = calloc<McEntry>(count);
    final actualCount = _bindings.listAll(_native, entriesPtr, count);

    final entries = <CacheEntry>[];
    for (int i = 0; i < actualCount; i++) {
      final e = entriesPtr[i];
      entries.add(CacheEntry(
        key: e.key == nullptr ? '' : e.key.toDartString(),
        url: e.url == nullptr ? '' : e.url.toDartString(),
        totalSize: e.totalSize,
        cachedBytes: e.cachedBytes,
        complete: e.complete != 0,
        createdAt: e.createdAt,
        lastAccessedAt: e.lastAccessedAt,
        expiresAt: e.expiresAt,
      ));
    }
    calloc.free(entriesPtr);
    return entries;
  }

  SyncResult sync({bool removeOrphans = true}) {
    _checkDisposed();
    final r = _bindings.sync(_native, removeOrphans ? 1 : 0);
    return SyncResult(
      orphanedEntries: r.orphanedEntries,
      orphanedFiles: r.orphanedFiles,
      removedFiles: r.removedFiles,
    );
  }

  void enqueueDownload(
    String key,
    String url, {
    int rangeStart = -1,
    int rangeEnd = -1,
    DownloadPriority priority = DownloadPriority.normal,
  }) {
    _checkDisposed();
    final keyPtr = key.toNativeUtf8();
    final urlPtr = url.toNativeUtf8();
    _bindings.enqueueDownload(
        _native, keyPtr, urlPtr, rangeStart, rangeEnd, priority.value);
    calloc.free(keyPtr);
    calloc.free(urlPtr);
  }

  void cancelDownload(String key) {
    _checkDisposed();
    final keyPtr = key.toNativeUtf8();
    _bindings.cancelDownload(_native, keyPtr);
    calloc.free(keyPtr);
  }

  Uint8List readBlocking(String key, int start, int end) {
    _checkDisposed();
    final size = end - start;
    if (size <= 0) return Uint8List(0);

    final keyPtr = key.toNativeUtf8();
    final buffer = calloc<Uint8>(size);
    final bytesRead =
        _bindings.readBlocking(_native, keyPtr, start, end, buffer, size);
    calloc.free(keyPtr);

    if (bytesRead <= 0) {
      calloc.free(buffer);
      return Uint8List(0);
    }

    final result = Uint8List(bytesRead);
    for (int i = 0; i < bytesRead; i++) {
      result[i] = buffer[i];
    }
    calloc.free(buffer);
    return result;
  }

  Pointer<Void> createSession(String key, String url) {
    _checkDisposed();
    final keyPtr = key.toNativeUtf8();
    final urlPtr = url.toNativeUtf8();
    final session = _bindings.createSession(_native, keyPtr, urlPtr);
    calloc.free(keyPtr);
    calloc.free(urlPtr);
    return session;
  }

  void destroySession(Pointer<Void> session) {
    _bindings.destroySession(session);
  }

  void requestRange(Pointer<Void> session, int start, int end) {
    _bindings.requestRange(session, start, end);
  }

  int onEvent(
    EventType eventType,
    Pointer<NativeFunction<McEventCallbackNative>> callback, {
    Pointer<Void>? userData,
  }) {
    _checkDisposed();
    return _bindings.onEvent(
        _native, eventType.value, callback, userData ?? nullptr);
  }

  void removeEvent(int listenerId) {
    _checkDisposed();
    _bindings.removeEvent(_native, listenerId);
  }
}
