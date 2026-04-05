import 'dart:js_interop';
import 'dart:js_interop_unsafe';

/// The global `window.MediaCache` namespace exposed by media-cache.global.min.js.
@JS('MediaCache')
extension type MediaCacheGlobal._(JSObject _) implements JSObject {
  external static JSFunction get createMediaCache;
  external static JSFunction get IndexedDBStorageAdapter;
  external static JSFunction get CacheApiStorageAdapter;
  external static JSFunction get OPFSStorageAdapter;
  external static JSFunction get registerMediaCacheSW;
  external static JSFunction get isServiceWorkerControlling;
  external static JSFunction get resolveImageSrc;
  external static JSFunction get createVideoSession;
  external static JSFunction get createMsePlayer;
}

/// JS cache config object passed to `createMediaCache()`.
extension type JsCacheConfig._(JSObject _) implements JSObject {
  external factory JsCacheConfig({
    String name,
    JSObject storage,
    int maxCacheSize,
    String? defaultStrategy,
    int? defaultTtl,
    JSObject? concurrency,
    int? cleanupInterval,
    bool? debug,
    JSObject? retry,
    String? evictionPolicy,
    JSObject? decayPolicy,
    JSObject? proactiveSweep,
    JSObject? idleCacheDecay,
    JSObject? videoChunking,
  });
}

/// JS concurrency config.
extension type JsConcurrencyConfig._(JSObject _) implements JSObject {
  external factory JsConcurrencyConfig({int maxConcurrent});
}

/// JS retry config.
extension type JsRetryConfig._(JSObject _) implements JSObject {
  external factory JsRetryConfig({
    bool enabled,
    int maxRetries,
    String backoff,
    int backoffDelay,
    bool retryOnReconnect,
  });
}

/// JS decay policy config.
extension type JsDecayPolicy._(JSObject _) implements JSObject {
  external factory JsDecayPolicy({
    int? decayHalfLifeMs,
    double? sizeWeight,
    double? ageWeight,
  });
}

/// JS proactive sweep config.
extension type JsProactiveSweep._(JSObject _) implements JSObject {
  external factory JsProactiveSweep({
    bool enabled,
    double targetPercent,
    double intervalHours,
  });
}

/// JS idle cache decay config.
extension type JsIdleCacheDecay._(JSObject _) implements JSObject {
  external factory JsIdleCacheDecay({
    bool enabled,
    double halfLifeDays,
    int minBudgetBytes,
    double sweepIntervalHours,
  });
}

/// JS video chunking config.
extension type JsVideoChunking._(JSObject _) implements JSObject {
  external factory JsVideoChunking({
    bool enabled,
    int chunkSizeBytes,
    String defaultEvictionGranularity,
  });
}

/// JS get options.
extension type JsGetOptions._(JSObject _) implements JSObject {
  external factory JsGetOptions({
    String? strategy,
    int? ttl,
    String? cacheKey,
    bool? ignoreServerHeaders,
    String? integrity,
    JSArray<JSString>? tags,
    JSObject? headers,
  });
}

/// JS IndexedDB storage adapter options.
extension type JsIndexedDBOptions._(JSObject _) implements JSObject {
  external factory JsIndexedDBOptions({String dbName});
}

/// JS CacheAPI storage adapter options.
extension type JsCacheApiOptions._(JSObject _) implements JSObject {
  external factory JsCacheApiOptions({String cacheName});
}

/// JS OPFS storage adapter options.
extension type JsOPFSOptions._(JSObject _) implements JSObject {
  external factory JsOPFSOptions({String directoryName});
}

/// JS SW registration config.
extension type JsSWRegisterConfig._(JSObject _) implements JSObject {
  external factory JsSWRegisterConfig({
    String? scope,
    bool? waitForControl,
  });
}

/// Helpers for reading properties from generic JS objects returned by the cache.
extension JsObjectHelpers on JSObject {
  @JS('uri')
  external JSAny? get _uri;
  String? get uri => _uri?.isA<JSString>() == true ? (_uri as JSString).toDart : null;

  @JS('fromCache')
  external JSAny? get _fromCache;
  bool get fromCache {
    final v = _fromCache;
    if (v == null) return false;
    if (v.isA<JSBoolean>()) return (v as JSBoolean).toDart;
    return false;
  }

  @JS('sizeBytes')
  external JSAny? get _sizeBytes;
  int get sizeBytes {
    final v = _sizeBytes;
    if (v == null) return 0;
    if (v.isA<JSNumber>()) return (v as JSNumber).toDartInt;
    return 0;
  }

  @JS('key')
  external JSAny? get _key;
  String get keyStr {
    final v = _key;
    if (v == null) return '';
    if (v.isA<JSString>()) return (v as JSString).toDart;
    return '';
  }

  @JS('url')
  external JSAny? get _url;
  String get urlStr {
    final v = _url;
    if (v == null) return '';
    if (v.isA<JSString>()) return (v as JSString).toDart;
    return '';
  }

  int getInt(String prop) {
    final v = getProperty(prop.toJS);
    if (v == null) return 0;
    if (v.isA<JSNumber>()) return (v as JSNumber).toDartInt;
    return 0;
  }

  double getDouble(String prop) {
    final v = getProperty(prop.toJS);
    if (v == null) return 0.0;
    if (v.isA<JSNumber>()) return (v as JSNumber).toDartDouble;
    return 0.0;
  }

  bool getBool(String prop) {
    final v = getProperty(prop.toJS);
    if (v == null) return false;
    if (v.isA<JSBoolean>()) return (v as JSBoolean).toDart;
    return false;
  }

  String getString(String prop) {
    final v = getProperty(prop.toJS);
    if (v == null) return '';
    if (v.isA<JSString>()) return (v as JSString).toDart;
    return '';
  }
}
