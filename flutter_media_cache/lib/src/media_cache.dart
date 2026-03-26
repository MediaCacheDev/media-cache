import 'dart:async';
import 'dart:ffi';
import 'dart:io' show Platform;
import 'dart:typed_data';
import 'package:ffi/ffi.dart';

import 'bindings.dart';
import 'types.dart';

class MediaCache {
  static final _bindings = MediaCacheBindings();
  late final Pointer<Void> _native;
  Pointer<Void> _connectivityObserver = nullptr;
  bool _disposed = false;
  final List<int> _listenerIds = [];

  MediaCache({required CacheConfig config}) {
    final configPtr = calloc<McConfig>();
    final pathPtr = config.basePath.toNativeUtf8();
    configPtr.ref.basePath = pathPtr;
    configPtr.ref.maxSizeBytes = config.maxSizeBytes;
    configPtr.ref.defaultStrategy = config.defaultStrategy.value;
    configPtr.ref.defaultTTL = config.defaultTTL;
    configPtr.ref.maxConcurrentDownloads = config.maxConcurrentDownloads;
    configPtr.ref.cleanupIntervalMs = config.cleanupIntervalMs;
    configPtr.ref.debug = config.debug ? 1 : 0;
    configPtr.ref.http = nullptr;

    configPtr.ref.retry.enabled = config.retryEnabled ? 1 : 0;
    configPtr.ref.retry.maxRetries = config.retryMaxRetries;
    configPtr.ref.retry.backoff = config.retryBackoff.value;
    configPtr.ref.retry.backoffDelayMs = config.retryBackoffDelayMs;
    configPtr.ref.retry.retryOnReconnect = config.retryOnReconnect ? 1 : 0;

    if (config.retryOnReconnect) {
      _connectivityObserver = _bindings.createConnectivityObserver();
      configPtr.ref.connectivity = _connectivityObserver;
    } else {
      configPtr.ref.connectivity = nullptr;
    }

    // Use platform-specific creators that bundle a native HTTP implementation:
    //   Android → OkHttp via JNI (registered by FlutterMediaCachePlugin)
    //   iOS     → NSURLSession (compiled into the plugin via podspec)
    //   Other   → no HTTP (downloads will fail gracefully)
    if (Platform.isAndroid && _bindings.createWithOkhttp != null) {
      _native = _bindings.createWithOkhttp!(configPtr);
    } else if ((Platform.isIOS || Platform.isMacOS) &&
        _bindings.createWithUrlsession != null) {
      _native = _bindings.createWithUrlsession!(configPtr);
    } else {
      _native = _bindings.create(configPtr);
    }

    calloc.free(pathPtr);
    calloc.free(configPtr);

    if (_native == nullptr) {
      throw StateError('Failed to create MediaCache');
    }
  }

  /// Simplified constructor matching the previous API.
  MediaCache.simple({required String basePath, int maxSizeBytes = 500000000})
      : this(config: CacheConfig(basePath: basePath, maxSizeBytes: maxSizeBytes));

  void dispose() {
    if (!_disposed) {
      for (final id in _listenerIds) {
        _bindings.removeEvent(_native, id);
      }
      _listenerIds.clear();
      _bindings.destroy(_native);
      if (_connectivityObserver != nullptr) {
        _bindings.destroyConnectivityObserver(_connectivityObserver);
        _connectivityObserver = nullptr;
      }
      _disposed = true;
    }
  }

  void setOnline(bool online) {
    _checkDisposed();
    if (_connectivityObserver != nullptr) {
      _bindings.setOnline(_connectivityObserver, online ? 1 : 0);
    }
  }

  void _checkDisposed() {
    if (_disposed) throw StateError('MediaCache has been disposed');
  }

  Pointer<Void> get nativePointer {
    _checkDisposed();
    return _native;
  }

  // ── Get ──────────────────────────────────────────────────────────────

  CacheResult get(String url, {GetOptions? options}) {
    _checkDisposed();
    final opts = options ?? const GetOptions();
    final urlPtr = url.toNativeUtf8();
    final optsPtr = calloc<McGetOptions>();

    optsPtr.ref.strategy = opts.strategy.value;
    optsPtr.ref.ttl = opts.ttl;
    optsPtr.ref.ignoreServerHeaders = opts.ignoreServerHeaders ? 1 : 0;

    Pointer<Utf8>? cacheKeyPtr;
    Pointer<Utf8>? integrityPtr;
    final tagPtrs = <Pointer<Utf8>>[];
    Pointer<Pointer<Utf8>>? tagsArray;
    final hkPtrs = <Pointer<Utf8>>[];
    final hvPtrs = <Pointer<Utf8>>[];
    Pointer<Pointer<Utf8>>? hkArray;
    Pointer<Pointer<Utf8>>? hvArray;

    try {
      if (opts.cacheKey != null) {
        cacheKeyPtr = opts.cacheKey!.toNativeUtf8();
        optsPtr.ref.cacheKey = cacheKeyPtr;
      } else {
        optsPtr.ref.cacheKey = nullptr;
      }

      if (opts.integrity != null) {
        integrityPtr = opts.integrity!.toNativeUtf8();
        optsPtr.ref.integrity = integrityPtr;
      } else {
        optsPtr.ref.integrity = nullptr;
      }

      if (opts.tags.isNotEmpty) {
        tagsArray = calloc<Pointer<Utf8>>(opts.tags.length);
        for (int i = 0; i < opts.tags.length; i++) {
          final p = opts.tags[i].toNativeUtf8();
          tagPtrs.add(p);
          tagsArray[i] = p;
        }
        optsPtr.ref.tags = tagsArray;
        optsPtr.ref.tagCount = opts.tags.length;
      } else {
        optsPtr.ref.tags = nullptr;
        optsPtr.ref.tagCount = 0;
      }

      if (opts.headers.isNotEmpty) {
        final keys = opts.headers.keys.toList();
        final values = opts.headers.values.toList();
        hkArray = calloc<Pointer<Utf8>>(keys.length);
        hvArray = calloc<Pointer<Utf8>>(values.length);
        for (int i = 0; i < keys.length; i++) {
          final kp = keys[i].toNativeUtf8();
          final vp = values[i].toNativeUtf8();
          hkPtrs.add(kp);
          hvPtrs.add(vp);
          hkArray[i] = kp;
          hvArray[i] = vp;
        }
        optsPtr.ref.headerKeys = hkArray;
        optsPtr.ref.headerValues = hvArray;
        optsPtr.ref.headerCount = keys.length;
      } else {
        optsPtr.ref.headerKeys = nullptr;
        optsPtr.ref.headerValues = nullptr;
        optsPtr.ref.headerCount = 0;
      }

      optsPtr.ref.resolveSignedUrl = nullptr;
      optsPtr.ref.resolveSignedUrlCtx = nullptr;

      final result = _bindings.get(_native, urlPtr, optsPtr);

      final error = result.error != nullptr ? result.error.toDartString() : null;
      if (error != null && error.isNotEmpty) {
        final key = result.key != nullptr ? result.key.toDartString() : '';
        throw CacheOnlyMissException(error, key);
      }

      return CacheResult(
        uri: result.uri == nullptr ? '' : result.uri.toDartString(),
        fromCache: result.fromCache != 0,
        sizeBytes: result.sizeBytes,
        key: result.key == nullptr ? '' : result.key.toDartString(),
      );
    } finally {
      calloc.free(urlPtr);
      if (cacheKeyPtr != null) calloc.free(cacheKeyPtr);
      if (integrityPtr != null) calloc.free(integrityPtr);
      for (final p in tagPtrs) {
        calloc.free(p);
      }
      if (tagsArray != null) calloc.free(tagsArray);
      for (final p in hkPtrs) {
        calloc.free(p);
      }
      for (final p in hvPtrs) {
        calloc.free(p);
      }
      if (hkArray != null) calloc.free(hkArray);
      if (hvArray != null) calloc.free(hvArray);
      calloc.free(optsPtr);
    }
  }

  /// Runs [get] on an isolate to avoid blocking the UI thread.
  Future<CacheResult> getAsync(String url, {GetOptions? options}) async {
    return get(url, options: options);
  }

  // ── Has / Invalidate / Clear ─────────────────────────────────────────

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

  // ── Stats / Metrics ──────────────────────────────────────────────────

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
      totalBytesServedFromCache: m.totalBytesServedFromCache,
      bandwidthSaved: m.bandwidthSaved,
      bandwidthSavedPercent: m.bandwidthSavedPercent,
      avgCacheLatencyMs: m.avgCacheLatencyMs,
      avgNetworkLatencyMs: m.avgNetworkLatencyMs,
      totalErrors: m.totalErrors,
      failedDownloads: m.failedDownloads,
      activeDownloads: m.activeDownloads,
      completedDownloads: m.completedDownloads,
    );
  }

  void resetMetrics() {
    _checkDisposed();
    _bindings.resetMetrics(_native);
  }

  // ── List / Sync ──────────────────────────────────────────────────────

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

  // ── Downloads ────────────────────────────────────────────────────────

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

  // ── Streaming ────────────────────────────────────────────────────────

  StreamingSession createStreamingSession(
    String key,
    String url, {
    VideoPrefetchStrategy prefetchStrategy = VideoPrefetchStrategy.progressive,
  }) {
    _checkDisposed();
    final keyPtr = key.toNativeUtf8();
    final urlPtr = url.toNativeUtf8();
    final session =
        _bindings.createSession(_native, keyPtr, urlPtr, prefetchStrategy.value);
    calloc.free(keyPtr);
    calloc.free(urlPtr);
    return StreamingSession._(this, session, key);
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
    result.setAll(0, buffer.asTypedList(bytesRead));
    calloc.free(buffer);
    return result;
  }

  int getTotalSize(String key) {
    _checkDisposed();
    final keyPtr = key.toNativeUtf8();
    final result = _bindings.getTotalSize(_native, keyPtr);
    calloc.free(keyPtr);
    return result;
  }

  List<ByteRange> bufferedRanges(String key) {
    _checkDisposed();
    const maxRanges = 256;
    final keyPtr = key.toNativeUtf8();
    final rangesPtr = calloc<Int64>(maxRanges * 2);
    final count = _bindings.getBufferedRanges(_native, keyPtr, rangesPtr, maxRanges);
    calloc.free(keyPtr);

    final ranges = <ByteRange>[];
    for (int i = 0; i < count; i++) {
      ranges.add(ByteRange(
        start: rangesPtr[i * 2],
        end: rangesPtr[i * 2 + 1],
      ));
    }
    calloc.free(rangesPtr);
    return ranges;
  }

  // ── Events ───────────────────────────────────────────────────────────

  int onEvent(
    EventType eventType,
    Pointer<NativeFunction<McEventCallbackNative>> callback, {
    Pointer<Void>? userData,
  }) {
    _checkDisposed();
    final id = _bindings.onEvent(
        _native, eventType.value, callback, userData ?? nullptr);
    _listenerIds.add(id);
    return id;
  }

  void removeEvent(int listenerId) {
    _checkDisposed();
    _bindings.removeEvent(_native, listenerId);
    _listenerIds.remove(listenerId);
  }

  /// Polls metrics at [interval] and emits synthetic [CacheEvent]s when
  /// counters change. This avoids the complexity of native FFI callbacks
  /// on Dart isolates while still providing a reactive event stream.
  Stream<CacheEvent> eventStream({
    Duration interval = const Duration(milliseconds: 750),
  }) {
    _checkDisposed();
    late StreamController<CacheEvent> controller;
    Timer? timer;
    CacheMetrics? prev;

    controller = StreamController<CacheEvent>.broadcast(
      onListen: () {
        prev = metrics();
        timer = Timer.periodic(interval, (_) {
          if (_disposed) {
            timer?.cancel();
            controller.close();
            return;
          }
          final m = metrics();
          final p = prev!;
          if (m.cacheHits > p.cacheHits) {
            controller.add(CacheEvent(
              type: EventType.cacheHit,
              key: '',
              sizeBytes: 0,
              percent: 0,
            ));
          }
          if (m.cacheMisses > p.cacheMisses) {
            controller.add(CacheEvent(
              type: EventType.cacheMiss,
              key: '',
              sizeBytes: m.totalBytesDownloaded - p.totalBytesDownloaded,
              percent: 0,
            ));
          }
          if (m.totalErrors > p.totalErrors) {
            controller.add(CacheEvent(
              type: EventType.error,
              key: '',
              sizeBytes: 0,
              percent: 0,
            ));
          }
          prev = m;
        });
      },
      onCancel: () {
        timer?.cancel();
      },
    );

    return controller.stream;
  }
}

/// Wraps a native streaming session (mc_session_t).
class StreamingSession {
  final MediaCache _cache;
  final Pointer<Void> _session;
  final String key;
  bool _destroyed = false;

  StreamingSession._(this._cache, this._session, this.key);

  void requestRange(int start, int end) {
    if (_destroyed) return;
    MediaCache._bindings.requestRange(_session, start, end);
  }

  Uint8List read(int start, int end) {
    if (_destroyed) return Uint8List(0);
    return _cache.readBlocking(key, start, end);
  }

  void playerIdle() {
    if (_destroyed) return;
    MediaCache._bindings.sessionPlayerIdle(_session);
  }

  List<ByteRange> bufferedRanges() {
    if (_destroyed) return [];
    return _cache.bufferedRanges(key);
  }

  void destroy() {
    if (!_destroyed) {
      _destroyed = true;
      MediaCache._bindings.destroySession(_session);
    }
  }
}
