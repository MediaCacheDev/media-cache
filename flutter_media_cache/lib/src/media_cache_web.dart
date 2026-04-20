import 'dart:async';
import 'dart:js_interop';
import 'dart:js_interop_unsafe';
import 'dart:typed_data';

import 'package:web/web.dart' as web;

import 'js_interop.dart';
import 'types.dart';

bool _scriptLoaded = false;

Future<void> _ensureScriptLoaded() async {
  if (_scriptLoaded) return;
  final mc = globalContext.getProperty('MediaCache'.toJS);
  if (mc != null && mc.isA<JSObject>()) {
    _scriptLoaded = true;
    return;
  }
  final completer = Completer<void>();
  final script =
      web.document.createElement('script') as web.HTMLScriptElement;
  script.src =
      'assets/packages/flutter_media_cache/lib/src/assets/media_cache_bundle.min.js';
  script.type = 'text/javascript';
  script.addEventListener(
    'load',
    ((web.Event e) {
      _scriptLoaded = true;
      completer.complete();
    }).toJS,
  );
  script.addEventListener(
    'error',
    ((web.Event e) {
      completer.completeError(StateError(
        'Failed to load media-cache JS bundle. '
        'Ensure media_cache_bundle.min.js is included in your web build.',
      ));
    }).toJS,
  );
  web.document.head!.append(script);
  return completer.future;
}

JSObject _createStorage(String name, WebStorageType storageType, String cacheName) {
  switch (storageType) {
    case WebStorageType.cacheApi:
      return MediaCacheGlobal.CacheApiStorageAdapter.callAsConstructor(
        JsCacheApiOptions(cacheName: cacheName),
      ) as JSObject;
    case WebStorageType.opfs:
      return MediaCacheGlobal.OPFSStorageAdapter.callAsConstructor(
        JsOPFSOptions(directoryName: name),
      ) as JSObject;
    case WebStorageType.indexeddb:
      return MediaCacheGlobal.IndexedDBStorageAdapter.callAsConstructor(
        JsIndexedDBOptions(dbName: name),
      ) as JSObject;
  }
}

Future<void> _registerServiceWorker(String scriptUrl) async {
  try {
    final config = JsSWRegisterConfig(waitForControl: true);
    final result = MediaCacheGlobal.registerMediaCacheSW
        .callAsFunction(null, scriptUrl.toJS, config);
    if (result != null && result.isA<JSPromise>()) {
      await (result as JSPromise).toDart;
    }
  } catch (e) {
    // SW registration is best-effort; log and continue
    web.console.warn('flutter_media_cache: SW registration failed: $e'.toJS);
  }
}

String _mapStrategy(CacheStrategy s) {
  switch (s) {
    case CacheStrategy.cacheFirst:
      return 'cache-first';
    case CacheStrategy.networkFirst:
      return 'network-first';
    case CacheStrategy.staleWhileRevalidate:
      return 'stale-while-revalidate';
    case CacheStrategy.cacheOnly:
      return 'cache-only';
    case CacheStrategy.networkOnly:
      return 'network-only';
  }
}

String _mapEvictionPolicy(Object p) =>
    p is EvictionPolicyWithConfig ? p.type : p.toString();

String _mapRetryBackoff(RetryBackoff b) {
  switch (b) {
    case RetryBackoff.fixed:
      return 'fixed';
    case RetryBackoff.exponential:
      return 'exponential';
    case RetryBackoff.linear:
      return 'linear';
  }
}

class MediaCache {
  JSObject? _jsCache;
  bool _disposed = false;

  MediaCache._();

  static Future<MediaCache> create({required CacheConfig config}) async {
    await _ensureScriptLoaded();
    if (config.webServiceWorkerUrl != null) {
      await _registerServiceWorker(config.webServiceWorkerUrl!);
    }
    final mc = MediaCache._();
    mc._initWeb(config);
    return mc;
  }

  factory MediaCache({required CacheConfig config}) {
    throw StateError('On web, use MediaCache.create() instead');
  }

  factory MediaCache.simple({required String basePath, int maxSizeBytes = 500000000}) {
    throw StateError('On web, use MediaCache.create() instead');
  }

  bool get isServiceWorkerControlled {
    _checkDisposed();
    final v = _cache.getProperty('isServiceWorkerControlled'.toJS);
    if (v != null && v.isA<JSBoolean>()) return (v as JSBoolean).toDart;
    return false;
  }

  void _initWeb(CacheConfig config) {
    final name = config.basePath.isNotEmpty ? config.basePath : 'mediacache';
    final storage = _createStorage(name, config.webStorageType, config.webCacheName);

    final jsConfig = JsCacheConfig(
      name: name,
      storage: storage,
      maxCacheSize: config.maxSizeBytes,
      defaultStrategy: _mapStrategy(config.defaultStrategy),
      defaultTtl: config.defaultTTL,
      concurrency: JsConcurrencyConfig(maxConcurrent: config.maxConcurrentDownloads),
      cleanupInterval: config.cleanupIntervalMs,
      debug: config.debug,
      retry: config.retryEnabled
          ? JsRetryConfig(
              enabled: true,
              maxRetries: config.retryMaxRetries,
              backoff: _mapRetryBackoff(config.retryBackoff),
              backoffDelay: config.retryBackoffDelayMs,
              retryOnReconnect: config.retryOnReconnect,
            )
          : null,
      evictionPolicy: _mapEvictionPolicy(config.evictionPolicy),
      decayPolicy: _mapEvictionPolicy(config.evictionPolicy) == 'decay'
          ? JsDecayPolicy(
              decayHalfLifeMs: config.decayHalfLifeMs,
              sizeWeight: config.sizeWeight,
              ageWeight: config.ageWeight,
            )
          : null,
      proactiveSweep: config.proactiveSweep.enabled
          ? JsProactiveSweep(
              enabled: true,
              targetPercent: config.proactiveSweep.targetPercent,
              intervalHours: config.proactiveSweep.intervalHours,
            )
          : null,
      idleCacheDecay: config.idleCacheDecay.enabled
          ? JsIdleCacheDecay(
              enabled: true,
              halfLifeDays: config.idleCacheDecay.halfLifeDays,
              minBudgetBytes: config.idleCacheDecay.minBudgetBytes,
              sweepIntervalHours: config.idleCacheDecay.sweepIntervalHours,
            )
          : null,
      videoChunking: config.videoChunking != null && config.videoChunking!.enabled
          ? JsVideoChunking(
              enabled: true,
              chunkSizeBytes: config.videoChunking!.chunkSizeBytes,
              defaultEvictionGranularity: config.videoChunking!.defaultEvictionGranularity,
            )
          : null,
    );

    _jsCache = MediaCacheGlobal.createMediaCache.callAsFunction(null, jsConfig) as JSObject;
  }

  void _checkDisposed() {
    if (_disposed) throw StateError('MediaCache has been disposed');
  }

  JSObject get _cache {
    _checkDisposed();
    return _jsCache!;
  }

  Future<void> dispose() async {
    if (_disposed) return;
    _disposed = true;
    final destroy = _jsCache?.getProperty('destroy'.toJS);
    if (destroy != null && destroy.isA<JSFunction>()) {
      (destroy as JSFunction).callAsFunction(_jsCache);
    }
    _jsCache = null;
  }

  Future<void> setOnline(bool online) async {
    _checkDisposed();
  }

  int get nativePointerAddress {
    _checkDisposed();
    return 0;
  }

  // ── Get ──────────────────────────────────────────────────────────────

  Future<CacheResult?> get(String url, {GetOptions? options}) async {
    final opts = options ?? const GetOptions();
    final jsOpts = JsGetOptions(
      strategy: _mapStrategy(opts.strategy),
      ttl: opts.ttl,
      cacheKey: opts.cacheKey,
      ignoreServerHeaders: opts.ignoreServerHeaders,
      integrity: opts.integrity,
      tags: opts.tags.isNotEmpty
          ? opts.tags.map((t) => t.toJS).toList().toJS
          : null,
      headers: opts.headers.isNotEmpty ? _mapToJsObject(opts.headers) : null,
    );

    final getFn = _cache.getProperty('get'.toJS) as JSFunction;
    final jsResult = getFn.callAsFunction(_cache, url.toJS, jsOpts);

    JSObject? result;
    if (jsResult != null && jsResult.isA<JSPromise>()) {
      final resolved = await (jsResult as JSPromise).toDart;
      result = resolved is JSObject ? resolved : null;
    } else if (jsResult != null) {
      result = jsResult as JSObject;
    }

    if (result == null || result.isNull) {
      return null;
    }

    final metadata = result.getProperty('metadata'.toJS) as JSObject;
    return CacheResult(
      uri: result.uri ?? '',
      fromCache: result.fromCache,
      sizeBytes: metadata.getInt('size'),
      key: metadata.getString('key'),
    );
  }

  Future<CacheResult?> getAsync(String url, {GetOptions? options}) =>
      get(url, options: options);

  // ── getLive ─────────────────────────────────────────────────────────

  DownloadHandle getLive(String url, {GetOptions? options}) {
    final opts = options ?? const GetOptions();
    final jsOpts = JsGetOptions(
      strategy: _mapStrategy(opts.strategy),
      ttl: opts.ttl,
      cacheKey: opts.cacheKey,
      ignoreServerHeaders: opts.ignoreServerHeaders,
      integrity: opts.integrity,
      tags: opts.tags.isNotEmpty
          ? opts.tags.map((t) => t.toJS).toList().toJS
          : null,
      headers: opts.headers.isNotEmpty ? _mapToJsObject(opts.headers) : null,
    );

    final getFn = _cache.getProperty('get'.toJS) as JSFunction;
    final jsHandle = getFn.callAsFunction(_cache, url.toJS, jsOpts) as JSObject;
    return DownloadHandle._fromJsHandle(jsHandle);
  }

  // ── Has / Invalidate / Clear ─────────────────────────────────────────

  Future<bool> has(String key) async {
    final fn = _cache.getProperty('has'.toJS) as JSFunction;
    final jsResult = fn.callAsFunction(_cache, key.toJS);
    if (jsResult != null && jsResult.isA<JSPromise>()) {
      final val = await (jsResult as JSPromise).toDart;
      if (val != null && val.isA<JSBoolean>()) return (val as JSBoolean).toDart;
      return false;
    }
    if (jsResult != null && jsResult.isA<JSBoolean>()) {
      return (jsResult as JSBoolean).toDart;
    }
    return false;
  }

  Future<void> invalidate(String key) async {
    final fn = _cache.getProperty('invalidate'.toJS) as JSFunction;
    final jsResult = fn.callAsFunction(_cache, key.toJS);
    if (jsResult != null && jsResult.isA<JSPromise>()) {
      await (jsResult as JSPromise).toDart;
    }
  }

  Future<void> pin(String key) async {
    final fn = _cache.getProperty('pin'.toJS);
    if (fn != null && fn.isA<JSFunction>()) {
      final jsResult = (fn as JSFunction).callAsFunction(_cache, key.toJS);
      if (jsResult != null && jsResult.isA<JSPromise>()) {
        await (jsResult as JSPromise).toDart;
      }
    }
  }

  Future<void> unpin(String key) async {
    final fn = _cache.getProperty('unpin'.toJS);
    if (fn != null && fn.isA<JSFunction>()) {
      final jsResult = (fn as JSFunction).callAsFunction(_cache, key.toJS);
      if (jsResult != null && jsResult.isA<JSPromise>()) {
        await (jsResult as JSPromise).toDart;
      }
    }
  }

  Future<int> invalidateByTag(String tag) async {
    final fn = _cache.getProperty('invalidateByTag'.toJS);
    if (fn != null && fn.isA<JSFunction>()) {
      final jsResult = (fn as JSFunction).callAsFunction(_cache, tag.toJS);
      if (jsResult != null && jsResult.isA<JSPromise>()) {
        await (jsResult as JSPromise).toDart;
      }
    }
    return 0;
  }

  Future<void> clear() async {
    final fn = _cache.getProperty('clear'.toJS) as JSFunction;
    final jsResult = fn.callAsFunction(_cache);
    if (jsResult != null && jsResult.isA<JSPromise>()) {
      await (jsResult as JSPromise).toDart;
    }
  }

  // ── Stats / Metrics ──────────────────────────────────────────────────

  Future<CacheStats> stats() async {
    final fn = _cache.getProperty('stats'.toJS) as JSFunction;
    final jsResult = fn.callAsFunction(_cache);
    JSObject s;
    if (jsResult != null && jsResult.isA<JSPromise>()) {
      s = (await (jsResult as JSPromise).toDart) as JSObject;
    } else {
      s = jsResult as JSObject;
    }
    final totalSize = s.getInt('totalSize');
    final maxSize = s.getInt('maxSize');
    return CacheStats(
      totalSize: totalSize,
      maxSize: maxSize,
      entryCount: s.getInt('totalFiles'),
      usagePercent: maxSize > 0 ? totalSize / maxSize * 100.0 : 0,
      activeDownloads: s.getInt('activeDownloads'),
      queuedDownloads: s.getInt('queuedDownloads'),
    );
  }

  Future<CacheMetrics> metrics() async {
    final fn = _cache.getProperty('getMetrics'.toJS);
    if (fn == null || !fn.isA<JSFunction>()) {
      return const CacheMetrics(
        totalRequests: 0, cacheHits: 0, cacheMisses: 0, hitRate: 0,
        totalBytesDownloaded: 0, totalBytesServedFromCache: 0,
        bandwidthSaved: 0, bandwidthSavedPercent: 0,
        avgCacheLatencyMs: 0, avgNetworkLatencyMs: 0,
        totalErrors: 0, failedDownloads: 0,
        activeDownloads: 0, completedDownloads: 0,
      );
    }
    final m = (fn as JSFunction).callAsFunction(_cache) as JSObject;
    return CacheMetrics(
      totalRequests: m.getInt('totalRequests'),
      cacheHits: m.getInt('cacheHits'),
      cacheMisses: m.getInt('cacheMisses'),
      hitRate: m.getDouble('hitRate'),
      totalBytesDownloaded: m.getInt('totalBytesDownloaded'),
      totalBytesServedFromCache: m.getInt('totalBytesServedFromCache'),
      bandwidthSaved: m.getInt('bandwidthSaved'),
      bandwidthSavedPercent: m.getDouble('bandwidthSavedPercent'),
      avgCacheLatencyMs: m.getDouble('avgCacheLatencyMs'),
      avgNetworkLatencyMs: m.getDouble('avgNetworkLatencyMs'),
      totalErrors: m.getInt('totalErrors'),
      failedDownloads: m.getInt('failedDownloads'),
      activeDownloads: m.getInt('activeDownloads'),
      completedDownloads: m.getInt('completedDownloads'),
    );
  }

  Future<void> resetMetrics() async {
    final fn = _cache.getProperty('resetMetrics'.toJS);
    if (fn != null && fn.isA<JSFunction>()) {
      (fn as JSFunction).callAsFunction(_cache);
    }
  }

  Future<void> markActive() async {
    final fn = _cache.getProperty('markActive'.toJS);
    if (fn != null && fn.isA<JSFunction>()) {
      (fn as JSFunction).callAsFunction(_cache);
    }
  }

  Future<void> cancelAllDownloads() async {
    final fn = _cache.getProperty('cancelAllDownloads'.toJS);
    if (fn != null && fn.isA<JSFunction>()) {
      final res = (fn as JSFunction).callAsFunction(_cache);
      if (res != null && res.isA<JSPromise>()) {
        await (res as JSPromise).toDart;
      }
    }
  }

  Future<int> _runSweep(String name) async {
    final fn = _cache.getProperty(name.toJS);
    if (fn == null || !fn.isA<JSFunction>()) return 0;
    final res = (fn as JSFunction).callAsFunction(_cache);
    if (res == null) return 0;
    if (res.isA<JSPromise>()) {
      final awaited = await (res as JSPromise).toDart;
      return (awaited as JSNumber?)?.toDartInt ?? 0;
    }
    return (res as JSNumber).toDartInt;
  }

  Future<int> runProactiveSweep() => _runSweep('runProactiveSweep');
  Future<int> runIdleSweep() => _runSweep('runIdleSweep');
  Future<int> runBackgroundSweep() => _runSweep('runBackgroundSweep');

  // ── List / Sync ──────────────────────────────────────────────────────

  Future<List<CacheEntry>> listAll() async {
    final fn = _cache.getProperty('list'.toJS);
    if (fn == null || !fn.isA<JSFunction>()) return [];
    final jsResult = (fn as JSFunction).callAsFunction(_cache);
    JSArray<JSObject> arr;
    if (jsResult != null && jsResult.isA<JSPromise>()) {
      arr = (await (jsResult as JSPromise).toDart) as JSArray<JSObject>;
    } else {
      arr = jsResult as JSArray<JSObject>;
    }
    return arr.toDart.map(_jsEntryToDart).toList();
  }

  Future<CacheEntry?> getEntry(String key) async {
    final fn = _cache.getProperty('getEntrySync'.toJS);
    if (fn == null || !fn.isA<JSFunction>()) return null;
    final entry = (fn as JSFunction).callAsFunction(_cache, key.toJS);
    if (entry == null || !entry.isA<JSObject>()) return null;
    return _jsEntryToDart(entry as JSObject);
  }

  Future<SyncResult> sync({bool removeOrphans = true}) async {
    final fn = _cache.getProperty('sync'.toJS);
    if (fn == null || !fn.isA<JSFunction>()) {
      return const SyncResult(orphanedEntries: 0, orphanedFiles: 0, removedFiles: 0);
    }
    final opts = JSObject();
    opts.setProperty('removeOrphans'.toJS, removeOrphans.toJS);
    final jsResult = (fn as JSFunction).callAsFunction(_cache, opts);
    if (jsResult != null && jsResult.isA<JSPromise>()) {
      final r = (await (jsResult as JSPromise).toDart) as JSObject;
      return SyncResult(
        orphanedEntries: r.getInt('orphanedEntries'),
        orphanedFiles: r.getInt('orphanedFiles'),
        removedFiles: r.getInt('removedFiles'),
      );
    }
    return const SyncResult(orphanedEntries: 0, orphanedFiles: 0, removedFiles: 0);
  }

  // ── Downloads ────────────────────────────────────────────────────────

  Future<void> enqueueDownload(
    String key,
    String url, {
    int rangeStart = -1,
    int rangeEnd = -1,
    DownloadPriority priority = DownloadPriority.normal,
  }) async {
    await get(url, options: GetOptions(cacheKey: key));
  }

  Future<void> cancelDownload(String key) async {
    // JS core does not expose cancel-by-key
  }

  // ── Streaming ────────────────────────────────────────────────────────

  Future<StreamingSession> createStreamingSession(
    String key,
    String url, {
    VideoPrefetchStrategy prefetchStrategy = VideoPrefetchStrategy.progressive,
    CacheStrategy cacheStrategy = CacheStrategy.cacheFirst,
  }) async {
    _checkDisposed();
    final fn = _cache.getProperty('createStreamingSession'.toJS);
    JSObject? jsSession;
    if (fn != null && fn.isA<JSFunction>()) {
      jsSession = (fn as JSFunction).callAsFunction(
        _cache,
        key.toJS,
        url.toJS,
        (prefetchStrategy == VideoPrefetchStrategy.progressive
                ? 'progressive'
                : 'full')
            .toJS,
      ) as JSObject?;
    }
    return StreamingSession._web(this, jsSession, key);
  }

  Future<Uint8List> readBlocking(String key, int start, int end) async {
    _checkDisposed();
    return Uint8List(0);
  }

  Future<int> getTotalSize(String key) async {
    _checkDisposed();
    final fn = _cache.getProperty('getEntrySync'.toJS);
    if (fn != null && fn.isA<JSFunction>()) {
      final entry = (fn as JSFunction).callAsFunction(_cache, key.toJS);
      if (entry != null && entry.isA<JSObject>()) {
        final size = (entry as JSObject).getInt('totalBytes');
        if (size > 0) return size;
        return (entry).getInt('size');
      }
    }
    return 0;
  }

  Future<List<ByteRange>> bufferedRanges(String key) async {
    _checkDisposed();
    final fn = _cache.getProperty('getBufferedRanges'.toJS);
    if (fn == null || !fn.isA<JSFunction>()) return [];
    final jsResult = (fn as JSFunction).callAsFunction(_cache, key.toJS);
    if (jsResult == null) return [];
    JSArray<JSObject> arr;
    if (jsResult.isA<JSPromise>()) {
      arr = (await (jsResult as JSPromise).toDart) as JSArray<JSObject>;
    } else {
      arr = jsResult as JSArray<JSObject>;
    }
    return arr.toDart.map((r) => ByteRange(
          start: r.getInt('start'),
          end: r.getInt('end'),
        )).toList();
  }

  // ── Events ───────────────────────────────────────────────────────────

  Stream<CacheEvent> eventStream({
    Duration interval = const Duration(milliseconds: 750),
  }) {
    _checkDisposed();
    late StreamController<CacheEvent> controller;
    CacheMetrics? prev;

    controller = StreamController<CacheEvent>.broadcast(
      onListen: () {
        () async {
          prev = await metrics();
          Timer.periodic(interval, (_) async {
            if (_disposed) {
              controller.close();
              return;
            }
            final m = await metrics();
            final p = prev!;
            if (m.cacheHits > p.cacheHits) {
              controller.add(const CacheEvent(
                type: EventType.cacheHit, key: '', sizeBytes: 0, percent: 0,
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
              controller.add(const CacheEvent(
                type: EventType.error, key: '', sizeBytes: 0, percent: 0,
              ));
            }
            prev = m;
          });
        }();
      },
    );

    return controller.stream;
  }
}

// ── StreamingSession (web) ───────────────────────────────────────────────

class StreamingSession {
  final MediaCache _cache;
  final JSObject? _jsSession;
  final String key;
  bool _destroyed = false;

  StreamingSession._web(this._cache, this._jsSession, this.key);

  Future<void> requestRange(int start, int end) async {
    if (_destroyed || _jsSession == null) return;
    final fn = _jsSession.getProperty('requestRange'.toJS);
    if (fn != null && fn.isA<JSFunction>()) {
      (fn as JSFunction).callAsFunction(_jsSession, start.toJS, end.toJS);
    }
  }

  Future<Uint8List> read(int start, int end) async {
    if (_destroyed) return Uint8List(0);
    return _cache.readBlocking(key, start, end);
  }

  Future<void> playerIdle() async {
    if (_destroyed || _jsSession == null) return;
    final fn = _jsSession.getProperty('playerIdle'.toJS);
    if (fn != null && fn.isA<JSFunction>()) {
      (fn as JSFunction).callAsFunction(_jsSession);
    }
  }

  Future<List<ByteRange>> bufferedRanges() async {
    if (_destroyed) return [];
    return _cache.bufferedRanges(key);
  }

  Future<void> destroy() async {
    if (!_destroyed) {
      _destroyed = true;
      if (_jsSession != null) {
        final fn = _jsSession.getProperty('destroy'.toJS);
        if (fn != null && fn.isA<JSFunction>()) {
          (fn as JSFunction).callAsFunction(_jsSession);
        }
      }
    }
  }
}

// ── DownloadHandle (web) ─────────────────────────────────────────────────

class DownloadHandle {
  final JSObject _jsHandle;
  final StreamController<HandleState> _controller =
      StreamController<HandleState>.broadcast();
  late HandleState _state;
  JSFunction? _unsubscribe;

  DownloadHandle._fromJsHandle(this._jsHandle) {
    _state = _readCurrentState();

    final onChange = _jsHandle.getProperty('onChange'.toJS);
    if (onChange != null && onChange.isA<JSFunction>()) {
      final callback = ((JSObject snapshot) {
        _state = _snapshotToState(snapshot);
        _controller.add(_state);
      }).toJS;
      final unsub = (onChange as JSFunction).callAsFunction(_jsHandle, callback);
      if (unsub != null && unsub.isA<JSFunction>()) {
        _unsubscribe = unsub as JSFunction;
      }
    }
  }

  HandleState _readCurrentState() {
    return HandleState(
      uri: _jsHandle.uri,
      status: parseHandleStatus(_jsHandle.getString('status')),
      loading: _jsHandle.getBool('loading'),
      error: _readError(),
      result: null,
    );
  }

  String? _readError() {
    final e = _jsHandle.getProperty('error'.toJS);
    if (e == null || !e.isA<JSObject>()) return null;
    final msg = (e as JSObject).getProperty('message'.toJS);
    if (msg != null && msg.isA<JSString>()) return (msg as JSString).toDart;
    return 'Unknown error';
  }

  HandleState _snapshotToState(JSObject snapshot) {
    final uriVal = snapshot.uri;
    final statusStr = snapshot.getString('status');
    final loading = snapshot.getBool('loading');

    String? error;
    final errVal = snapshot.getProperty('error'.toJS);
    if (errVal != null && errVal.isA<JSObject>()) {
      final msg = (errVal as JSObject).getProperty('message'.toJS);
      error = msg != null && msg.isA<JSString>() ? (msg as JSString).toDart : 'Unknown error';
    }

    CacheResult? result;
    final resVal = snapshot.getProperty('result'.toJS);
    if (resVal != null && resVal.isA<JSObject>()) {
      final r = resVal as JSObject;
      result = CacheResult(
        uri: r.uri ?? '',
        fromCache: r.fromCache,
        sizeBytes: r.sizeBytes,
        key: r.keyStr,
      );
    }

    return HandleState(
      uri: uriVal,
      status: parseHandleStatus(statusStr),
      loading: loading,
      error: error,
      result: result,
    );
  }

  /// Current state snapshot (synchronous).
  HandleState get state => _state;

  /// Convenience: immediately-usable URI (null until resolved).
  String? get uri => _state.uri;

  /// Whether the operation is still in progress.
  bool get loading => _state.loading;

  /// Current status (idle, downloading, cached, error).
  HandleStatus get status => _state.status;

  /// Stream of state changes — use with StreamBuilder in Flutter.
  Stream<HandleState> get changes => _controller.stream;

  /// Await the underlying Promise for the full CacheResult.
  Future<CacheResult> get asFuture async {
    final thenFn = _jsHandle.getProperty('then'.toJS);
    if (thenFn != null && thenFn.isA<JSFunction>()) {
      final jsResult = await (_jsHandle as JSPromise).toDart;
      final result = jsResult as JSObject;
      return CacheResult(
        uri: result.uri ?? '',
        fromCache: result.fromCache,
        sizeBytes: result.sizeBytes,
        key: result.keyStr,
      );
    }
    throw StateError('JS handle is not thenable');
  }

  /// Cancel the download.
  void cancel() {
    final fn = _jsHandle.getProperty('cancel'.toJS);
    if (fn != null && fn.isA<JSFunction>()) {
      (fn as JSFunction).callAsFunction(_jsHandle);
    }
  }

  /// Clean up the subscription.
  void dispose() {
    _unsubscribe?.callAsFunction(null);
    _unsubscribe = null;
    _controller.close();
  }
}

// ── Helpers ──────────────────────────────────────────────────────────────

CacheEntry _jsEntryToDart(JSObject e) {
  return CacheEntry(
    key: e.keyStr,
    url: e.urlStr,
    totalSize: e.getInt('totalBytes'),
    cachedBytes: e.getInt('bytesReceived'),
    complete: e.getBool('complete'),
    createdAt: e.getInt('createdAt'),
    lastAccessedAt: e.getInt('lastAccessedAt'),
    expiresAt: e.getInt('expiresAt'),
    pinned: e.getBool('pinned'),
    chunkIndex: e.getInt('chunkIndex'),
    chunkCount: e.getInt('chunkCount'),
    cachedChunkCount: e.getInt('cachedChunkCount'),
    evictionGranularity: e.getString('evictionGranularity'),
    filename: e.getString('filename'),
  );
}

JSObject _mapToJsObject(Map<String, String> map) {
  final obj = JSObject();
  for (final entry in map.entries) {
    obj.setProperty(entry.key.toJS, entry.value.toJS);
  }
  return obj;
}
