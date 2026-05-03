import 'dart:async';
import 'dart:convert';
import 'dart:ffi';
import 'dart:io' show File, Platform;
import 'dart:typed_data';
import 'package:ffi/ffi.dart';

import 'bindings.dart';
import 'media_cache_channel.dart';
import 'types.dart';
import 'watch_stream.dart';

class MediaCache {
  static MediaCacheBindings? _bindings;
  static final bool _useChannel = Platform.isAndroid || Platform.isIOS;

  // FFI state (desktop only)
  Pointer<Void> _native = Pointer.fromAddress(0);
  Pointer<Void> _connectivityObserver = Pointer.fromAddress(0);
  final List<int> _listenerIds = [];

  // MethodChannel state (Android/iOS)
  MediaCacheChannel? _channel;

  bool _disposed = false;
  SignedUrlResolver? _configResolver;

  MediaCache._();

  /// Async factory — works on all platforms.
  static Future<MediaCache> create({required CacheConfig config}) async {
    final mc = MediaCache._();
    mc._configResolver = config.resolveSignedUrl;
    if (_useChannel) {
      mc._channel = MediaCacheChannel();
      await mc._channel!.init(config);
    } else {
      mc._initNative(config);
    }
    return mc;
  }

  /// Sync constructor — only works on desktop platforms (macOS, Linux, Windows).
  factory MediaCache({required CacheConfig config}) {
    if (_useChannel) {
      throw StateError('On Android/iOS, use MediaCache.create() instead');
    }
    final mc = MediaCache._();
    mc._configResolver = config.resolveSignedUrl;
    mc._initNative(config);
    return mc;
  }

  factory MediaCache.simple({required String basePath, int maxSizeBytes = 500000000}) {
    return MediaCache(config: CacheConfig(basePath: basePath, maxSizeBytes: maxSizeBytes));
  }

  void _initNative(CacheConfig config) {
    _bindings ??= MediaCacheBindings();
    final b = _bindings!;

    final configPtr = calloc<McConfig>();
    final pathPtr = config.basePath.toNativeUtf8();
    configPtr.ref.basePath = pathPtr;
    configPtr.ref.maxSizeBytes = config.maxSizeBytes;
    configPtr.ref.defaultStrategy = config.defaultStrategy.value;
    configPtr.ref.defaultTTL = config.defaultTTL ?? -1;
    configPtr.ref.maxConcurrentDownloads = config.maxConcurrentDownloads;
    configPtr.ref.cleanupIntervalMs = config.cleanupIntervalMs;
    configPtr.ref.debug = config.debug ? 1 : 0;
    configPtr.ref.http = nullptr;

    Pointer<Utf8> retryJsonPtr = nullptr;
    if (config.retry != null) {
      retryJsonPtr = jsonEncode(config.retry!.toJson()).toNativeUtf8();
    }
    configPtr.ref.retryConfigJson = retryJsonPtr;

    // Wire a ConnectivityObserver when retry may wait for reconnect. We can't
    // cheaply introspect the full merged policy here, so create the observer
    // whenever any retry policy is set — the native core wakes it on destroy.
    if (config.retry != null &&
        (config.retry!.retryOnReconnect ?? true)) {
      _connectivityObserver = b.createConnectivityObserver();
      configPtr.ref.connectivity = _connectivityObserver;
    } else {
      configPtr.ref.connectivity = nullptr;
    }

    configPtr.ref.includeQueryString = config.includeQueryString ? 1 : 0;
    configPtr.ref.ignoreServerHeaders = config.ignoreServerHeaders ? 1 : 0;

    configPtr.ref.layout = switch (config.layout) {
      'flat' => 1,
      'hashed' => 2,
      _ => 0,
    };
    final defaultNamingPtr = config.defaultNaming.toNativeUtf8();
    configPtr.ref.defaultNaming = defaultNamingPtr;

    if ((Platform.isIOS || Platform.isMacOS) && b.createWithUrlsession != null) {
      _native = b.createWithUrlsession!(configPtr);
    } else {
      _native = b.create(configPtr);
    }

    calloc.free(pathPtr);
    if (retryJsonPtr != nullptr) calloc.free(retryJsonPtr);
    calloc.free(defaultNamingPtr);
    calloc.free(configPtr);

    if (_native == nullptr) {
      throw StateError('Failed to create MediaCache');
    }
  }

  Future<void> dispose() async {
    if (_disposed) return;
    _disposed = true;
    if (_useChannel) {
      await _channel!.dispose();
    } else {
      final b = _bindings!;
      for (final id in _listenerIds) {
        b.removeEvent(_native, id);
      }
      _listenerIds.clear();
      b.destroy(_native);
      if (_connectivityObserver != nullptr) {
        b.destroyConnectivityObserver(_connectivityObserver);
        _connectivityObserver = Pointer.fromAddress(0);
      }
    }
  }

  Future<void> setOnline(bool online) async {
    _checkDisposed();
    if (_useChannel) {
      await _channel!.setOnline(online);
    } else {
      if (_connectivityObserver != nullptr) {
        _bindings!.setOnline(_connectivityObserver, online ? 1 : 0);
      }
    }
  }

  void _checkDisposed() {
    if (_disposed) throw StateError('MediaCache has been disposed');
  }

  /// The raw native pointer address. Pass to the video player plugin.
  int get nativePointerAddress {
    _checkDisposed();
    if (_useChannel) return _channel!.nativePointerAddress;
    return _native.address;
  }

  /// Legacy accessor. Wraps the address in a Pointer for FFI consumers.
  Pointer<Void> get nativePointer => Pointer.fromAddress(nativePointerAddress);

  /// Always false on native platforms — Service Workers are a web-only concept.
  bool get isServiceWorkerControlled => false;

  // ── Get ──────────────────────────────────────────────────────────────

  Future<CachedMedia?> get(String url, {GetOptions? options}) async {
    _checkDisposed();
    final opts = options ?? const GetOptions();

    final resolver = opts.resolveSignedUrl ?? _configResolver;
    var fetchUrl = url;
    final cacheKey = opts.cacheKey ?? url;

    if (resolver != null) {
      final resolved = await resolver(cacheKey);
      if (resolved.url.isNotEmpty) {
        fetchUrl = resolved.url;
      }
    }

    final effectiveOpts = resolver != null
        ? GetOptions(
            strategy: opts.strategy,
            ttl: opts.ttl,
            cacheKey: cacheKey,
            ignoreServerHeaders: opts.ignoreServerHeaders,
            tags: opts.tags,
            headers: opts.headers,
            includeQueryString: opts.includeQueryString,
            retry: opts.retry,
          )
        : opts;

    Future<CachedMedia?> callOnce(String u) async {
      try {
        if (_useChannel) return await _channel!.get(u, effectiveOpts);
        return _getNative(u, effectiveOpts);
      } catch (e) {
        final msg = e.toString();
        if (resolver != null &&
            (msg.contains('403') || msg.toLowerCase().contains('forbidden'))) {
          return null;
        }
        rethrow;
      }
    }

    var result = await callOnce(fetchUrl);
    final canRetry =
        resolver != null && opts.strategy != CacheStrategy.cacheOnly;
    if (result == null && canRetry) {
      final retry = await resolver!(cacheKey);
      if (retry.url.isNotEmpty && retry.url != fetchUrl) {
        result = await callOnce(retry.url);
      }
    }
    return result;
  }

  Future<CachedMedia?> getAsync(String url, {GetOptions? options}) => get(url, options: options);

  DownloadHandle getLive(String url, {GetOptions? options}) {
    return DownloadHandle._fromNativeFuture(get(url, options: options));
  }

  CachedMedia? _getNative(String url, GetOptions opts) {
    final b = _bindings!;
    final urlPtr = url.toNativeUtf8();
    final optsPtr = calloc<McGetOptions>();

    optsPtr.ref.strategy = opts.strategy.value;
    optsPtr.ref.ttl = opts.ttl ?? -1;
    optsPtr.ref.ignoreServerHeaders = opts.ignoreServerHeaders ? 1 : 0;

    Pointer<Utf8>? cacheKeyPtr;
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
      optsPtr.ref.pinned = opts.pinned ? 1 : 0;
      optsPtr.ref.includeQueryString = opts.includeQueryString == null
          ? -1
          : (opts.includeQueryString! ? 1 : 0);

      Pointer<Utf8> retryJsonPtr = nullptr;
      if (opts.retry != null) {
        retryJsonPtr = jsonEncode(opts.retry!.toJson()).toNativeUtf8();
      }
      optsPtr.ref.retryConfigJson = retryJsonPtr;
      optsPtr.ref.priority = opts.priority.value;

      final result = b.get(_native, urlPtr, optsPtr);

      final src = result.uri == nullptr ? '' : result.uri.toDartString();
      final fromCache = result.fromCache != 0;
      final sizeBytes = result.sizeBytes;

      if (src.isEmpty && !fromCache && sizeBytes == 0) {
        return null;
      }

      return CachedMedia(
        src: src,
        fromCache: fromCache,
        sizeBytes: sizeBytes,
        key: result.key == nullptr ? '' : result.key.toDartString(),
      );
    } finally {
      calloc.free(urlPtr);
      if (cacheKeyPtr != null) calloc.free(cacheKeyPtr);
      for (final p in tagPtrs) calloc.free(p);
      if (tagsArray != null) calloc.free(tagsArray);
      for (final p in hkPtrs) calloc.free(p);
      for (final p in hvPtrs) calloc.free(p);
      if (hkArray != null) calloc.free(hkArray);
      if (hvArray != null) calloc.free(hvArray);
      if (optsPtr.ref.retryConfigJson != nullptr) {
        calloc.free(optsPtr.ref.retryConfigJson);
      }
      calloc.free(optsPtr);
    }
  }

  // ── Put ──────────────────────────────────────────────────────────────

  /// Insert or replace a cache entry from caller-provided bytes. Mirrors
  /// the cross-platform `MediaCache.put` contract.
  ///
  /// `url` may be `null` for "URL-less" puts — in that case
  /// `options.cacheKey` is REQUIRED (throws [ArgumentError] otherwise).
  /// URL-less entries are evicted on TTL expiry instead of refetched.
  ///
  /// Returns the resolved cache key on success.
  Future<String> put(
    String? url,
    Uint8List data, {
    PutOptions? options,
  }) async {
    _checkDisposed();
    final opts = options ?? const PutOptions();
    final hasUrl = url != null && url.isNotEmpty;
    if (!hasUrl && (opts.cacheKey == null || opts.cacheKey!.isEmpty)) {
      throw ArgumentError(
          'MediaCache.put: cacheKey is required when url is null');
    }
    if (_useChannel) {
      return _channel!.put(url, data, opts);
    }
    return _putNative(url, data, opts);
  }

  /// File-install variant of [put] that adopts an existing on-disk file.
  /// Native side either renames (`move = true`; `rename(2)`, atomic on
  /// same FS, copy + unlink across FS) or copies. Bytes never enter
  /// user-space buffers — useful when integrating with downloads /
  /// share extensions / camera capture APIs that already write to disk.
  ///
  /// `srcPath` MUST be an absolute path to a regular file outside of the
  /// cache's storage tree. Default storage filename is the basename of
  /// `srcPath` unless [PutOptions.filename] overrides.
  Future<String> putFromPath(
    String? url,
    String srcPath, {
    bool move = false,
    PutOptions? options,
  }) async {
    _checkDisposed();
    final opts = options ?? const PutOptions();
    final hasUrl = url != null && url.isNotEmpty;
    if (!hasUrl && (opts.cacheKey == null || opts.cacheKey!.isEmpty)) {
      throw ArgumentError(
          'MediaCache.putFromPath: cacheKey is required when url is null');
    }
    if (srcPath.isEmpty) {
      throw ArgumentError(
          'MediaCache.putFromPath: srcPath must not be empty');
    }
    if (_useChannel) {
      return _channel!.putFromPath(url, srcPath, move, opts);
    }
    return _putFromPathNative(url, srcPath, move, opts);
  }

  String _putNative(String? url, Uint8List data, PutOptions opts) {
    final b = _bindings!;
    final fn = b.put;
    if (fn == null) {
      throw StateError(
          'mc_put is not available in the loaded native library');
    }
    final hasUrl = url != null && url.isNotEmpty;
    final urlPtr = hasUrl ? url.toNativeUtf8() : nullptr;
    final optsPtr = calloc<McGetOptions>();

    Pointer<Uint8> dataPtr = nullptr;
    final keyOutBuf = calloc<Uint8>(512);

    Pointer<Utf8>? cacheKeyPtr;
    final tagPtrs = <Pointer<Utf8>>[];
    Pointer<Pointer<Utf8>>? tagsArray;
    final hkPtrs = <Pointer<Utf8>>[];
    final hvPtrs = <Pointer<Utf8>>[];
    Pointer<Pointer<Utf8>>? hkArray;
    Pointer<Pointer<Utf8>>? hvArray;
    Pointer<Utf8> retryJsonPtr = nullptr;
    Pointer<Utf8>? credentialsPtr;
    Pointer<Utf8>? namingPtr;
    Pointer<Utf8>? filenamePtr;
    Pointer<Utf8>? versionPtr;

    try {
      optsPtr.ref.strategy = opts.strategy.value;
      // Always-set on `put` so the persisted defaults capture the explicit
      // intent — last-write-wins.
      optsPtr.ref.strategySet = 1;
      optsPtr.ref.ttl = opts.ttl ?? -1;
      optsPtr.ref.ignoreServerHeaders = opts.ignoreServerHeaders ? 1 : 0;
      optsPtr.ref.priority = opts.priority.value;
      optsPtr.ref.prioritySet = 1;
      optsPtr.ref.pinned = opts.pinned ? 1 : 0;
      optsPtr.ref.includeQueryString = opts.includeQueryString == null
          ? -1
          : (opts.includeQueryString! ? 1 : 0);

      if (opts.cacheKey != null) {
        cacheKeyPtr = opts.cacheKey!.toNativeUtf8();
        optsPtr.ref.cacheKey = cacheKeyPtr;
      } else {
        optsPtr.ref.cacheKey = nullptr;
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

      if (opts.retry != null) {
        retryJsonPtr = jsonEncode(opts.retry!.toJson()).toNativeUtf8();
      }
      optsPtr.ref.retryConfigJson = retryJsonPtr;

      if (opts.credentials != null) {
        credentialsPtr = opts.credentials!.toNativeUtf8();
        optsPtr.ref.credentials = credentialsPtr;
      } else {
        optsPtr.ref.credentials = nullptr;
      }
      if (opts.naming != null) {
        namingPtr = opts.naming!.toNativeUtf8();
        optsPtr.ref.naming = namingPtr;
      } else {
        optsPtr.ref.naming = nullptr;
      }
      if (opts.filename != null) {
        filenamePtr = opts.filename!.toNativeUtf8();
        optsPtr.ref.filename = filenamePtr;
      } else {
        optsPtr.ref.filename = nullptr;
      }
      if (opts.version != null) {
        versionPtr = opts.version!.toNativeUtf8();
        optsPtr.ref.version = versionPtr;
      } else {
        optsPtr.ref.version = nullptr;
      }

      if (data.isNotEmpty) {
        dataPtr = calloc<Uint8>(data.length);
        dataPtr.asTypedList(data.length).setAll(0, data);
      }

      final rc = fn(
        _native,
        urlPtr,
        dataPtr,
        data.length,
        optsPtr,
        keyOutBuf.cast<Utf8>(),
        512,
      );
      if (rc != 0) {
        throw StateError('mc_put failed (rc=$rc)');
      }
      // C returns a NUL-terminated string in `keyOutBuf`. `toDartString`
      // honours the NUL so we don't need to manually trim.
      return keyOutBuf.cast<Utf8>().toDartString();
    } finally {
      if (urlPtr != nullptr) calloc.free(urlPtr);
      if (cacheKeyPtr != null) calloc.free(cacheKeyPtr);
      for (final p in tagPtrs) calloc.free(p);
      if (tagsArray != null) calloc.free(tagsArray);
      for (final p in hkPtrs) calloc.free(p);
      for (final p in hvPtrs) calloc.free(p);
      if (hkArray != null) calloc.free(hkArray);
      if (hvArray != null) calloc.free(hvArray);
      if (retryJsonPtr != nullptr) calloc.free(retryJsonPtr);
      if (credentialsPtr != null) calloc.free(credentialsPtr);
      if (namingPtr != null) calloc.free(namingPtr);
      if (filenamePtr != null) calloc.free(filenamePtr);
      if (versionPtr != null) calloc.free(versionPtr);
      if (dataPtr != nullptr) calloc.free(dataPtr);
      calloc.free(keyOutBuf);
      calloc.free(optsPtr);
    }
  }

  String _putFromPathNative(
      String? url, String srcPath, bool move, PutOptions opts) {
    final b = _bindings!;
    final fn = b.putFromPath;
    if (fn == null) {
      throw StateError(
          'mc_put_from_path is not available in the loaded native library; '
          'rebuild libmediacache or fall through to the MethodChannel path.');
    }
    final hasUrl = url != null && url.isNotEmpty;
    final urlPtr = hasUrl ? url.toNativeUtf8() : nullptr;
    final srcPtr = srcPath.toNativeUtf8();
    final optsPtr = calloc<McGetOptions>();
    final keyOutBuf = calloc<Uint8>(512);

    Pointer<Utf8>? cacheKeyPtr;
    final tagPtrs = <Pointer<Utf8>>[];
    Pointer<Pointer<Utf8>>? tagsArray;
    final hkPtrs = <Pointer<Utf8>>[];
    final hvPtrs = <Pointer<Utf8>>[];
    Pointer<Pointer<Utf8>>? hkArray;
    Pointer<Pointer<Utf8>>? hvArray;
    Pointer<Utf8> retryJsonPtr = nullptr;
    Pointer<Utf8>? credentialsPtr;
    Pointer<Utf8>? namingPtr;
    Pointer<Utf8>? filenamePtr;
    Pointer<Utf8>? versionPtr;

    try {
      optsPtr.ref.strategy = opts.strategy.value;
      optsPtr.ref.strategySet = 1;
      optsPtr.ref.ttl = opts.ttl ?? -1;
      optsPtr.ref.ignoreServerHeaders = opts.ignoreServerHeaders ? 1 : 0;
      optsPtr.ref.priority = opts.priority.value;
      optsPtr.ref.prioritySet = 1;
      optsPtr.ref.pinned = opts.pinned ? 1 : 0;
      optsPtr.ref.includeQueryString = opts.includeQueryString == null
          ? -1
          : (opts.includeQueryString! ? 1 : 0);

      if (opts.cacheKey != null) {
        cacheKeyPtr = opts.cacheKey!.toNativeUtf8();
        optsPtr.ref.cacheKey = cacheKeyPtr;
      } else {
        optsPtr.ref.cacheKey = nullptr;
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

      if (opts.retry != null) {
        retryJsonPtr = jsonEncode(opts.retry!.toJson()).toNativeUtf8();
      }
      optsPtr.ref.retryConfigJson = retryJsonPtr;

      if (opts.credentials != null) {
        credentialsPtr = opts.credentials!.toNativeUtf8();
        optsPtr.ref.credentials = credentialsPtr;
      } else {
        optsPtr.ref.credentials = nullptr;
      }
      if (opts.naming != null) {
        namingPtr = opts.naming!.toNativeUtf8();
        optsPtr.ref.naming = namingPtr;
      } else {
        optsPtr.ref.naming = nullptr;
      }
      if (opts.filename != null) {
        filenamePtr = opts.filename!.toNativeUtf8();
        optsPtr.ref.filename = filenamePtr;
      } else {
        optsPtr.ref.filename = nullptr;
      }
      if (opts.version != null) {
        versionPtr = opts.version!.toNativeUtf8();
        optsPtr.ref.version = versionPtr;
      } else {
        optsPtr.ref.version = nullptr;
      }

      final rc = fn(
        _native,
        urlPtr,
        srcPtr,
        move ? 1 : 0,
        optsPtr,
        keyOutBuf.cast<Utf8>(),
        512,
      );
      if (rc != 0) {
        throw StateError('mc_put_from_path failed (rc=$rc)');
      }
      return keyOutBuf.cast<Utf8>().toDartString();
    } finally {
      if (urlPtr != nullptr) calloc.free(urlPtr);
      calloc.free(srcPtr);
      if (cacheKeyPtr != null) calloc.free(cacheKeyPtr);
      for (final p in tagPtrs) calloc.free(p);
      if (tagsArray != null) calloc.free(tagsArray);
      for (final p in hkPtrs) calloc.free(p);
      for (final p in hvPtrs) calloc.free(p);
      if (hkArray != null) calloc.free(hkArray);
      if (hvArray != null) calloc.free(hvArray);
      if (retryJsonPtr != nullptr) calloc.free(retryJsonPtr);
      if (credentialsPtr != null) calloc.free(credentialsPtr);
      if (namingPtr != null) calloc.free(namingPtr);
      if (filenamePtr != null) calloc.free(filenamePtr);
      if (versionPtr != null) calloc.free(versionPtr);
      calloc.free(keyOutBuf);
      calloc.free(optsPtr);
    }
  }

  // ── Has / Invalidate / Clear ─────────────────────────────────────────

  Future<bool> has(String key) async {
    _checkDisposed();
    if (_useChannel) return _channel!.has(key);
    final keyPtr = key.toNativeUtf8();
    final result = _bindings!.has(_native, keyPtr) != 0;
    calloc.free(keyPtr);
    return result;
  }

  Future<void> invalidate(String key) async {
    _checkDisposed();
    if (_useChannel) return _channel!.invalidate(key);
    final keyPtr = key.toNativeUtf8();
    _bindings!.invalidate(_native, keyPtr);
    calloc.free(keyPtr);
  }

  Future<void> pin(String key) async {
    _checkDisposed();
    if (_useChannel) return _channel!.pin(key);
    final keyPtr = key.toNativeUtf8();
    _bindings!.pin(_native, keyPtr);
    calloc.free(keyPtr);
  }

  Future<void> unpin(String key) async {
    _checkDisposed();
    if (_useChannel) return _channel!.unpin(key);
    final keyPtr = key.toNativeUtf8();
    _bindings!.unpin(_native, keyPtr);
    calloc.free(keyPtr);
  }

  Future<int> invalidateByTag(String tag) async {
    _checkDisposed();
    if (_useChannel) return _channel!.invalidateByTag(tag);
    final tagPtr = tag.toNativeUtf8();
    final count = _bindings!.invalidateByTag(_native, tagPtr);
    calloc.free(tagPtr);
    return count;
  }

  Future<void> clear() async {
    _checkDisposed();
    if (_useChannel) return _channel!.clear();
    _bindings!.clear(_native);
  }

  // ── Stats / Metrics ──────────────────────────────────────────────────

  Future<CacheStats> stats() async {
    _checkDisposed();
    if (_useChannel) return _channel!.stats();
    final s = _bindings!.getStats(_native);
    return CacheStats(
      totalSize: s.totalSize,
      maxSize: s.maxSize,
      entryCount: s.entryCount,
      usagePercent: s.maxSize > 0 ? s.totalSize / s.maxSize * 100.0 : 0,
      activeDownloads: s.activeDownloads,
      queuedDownloads: s.queuedDownloads,
    );
  }

  Future<CacheMetrics> metrics() async {
    _checkDisposed();
    if (_useChannel) return _channel!.metrics();
    final m = _bindings!.getMetrics(_native);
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

  Future<void> resetMetrics() async {
    _checkDisposed();
    if (_useChannel) return _channel!.resetMetrics();
    _bindings!.resetMetrics(_native);
  }

  // ── Sweeps / Activity / Cancellation ────────────────────────────────

  /// Signals user-facing activity so the idle-decay budget is reset and the
  /// proactive sweep cooldown is refreshed.
  Future<void> markActive() async {
    _checkDisposed();
    if (_useChannel) return _channel!.markActive();
    _bindings!.markActive(_native);
  }

  /// Cancels every in-flight and queued download owned by this cache.
  /// Useful when tearing down a screen / route to free sockets immediately.
  Future<void> cancelAllDownloads() async {
    _checkDisposed();
    if (_useChannel) return _channel!.cancelAllDownloads();
    final fn = _bindings!.cancelAllDownloads;
    if (fn == null) {
      throw StateError(
          'mc_cancel_all_downloads is not available in the loaded native library');
    }
    fn(_native);
  }

  /// Runs the proactive sweep now. Returns the number of entries evicted.
  Future<int> runProactiveSweep() async {
    _checkDisposed();
    if (_useChannel) return _channel!.runProactiveSweep();
    return _bindings!.runProactiveSweep(_native);
  }

  /// Runs the idle-decay sweep now. Returns the number of entries evicted.
  Future<int> runIdleSweep() async {
    _checkDisposed();
    if (_useChannel) return _channel!.runIdleSweep();
    return _bindings!.runIdleSweep(_native);
  }

  /// Runs the background sweep (TTL + size eviction). Returns entries evicted.
  Future<int> runBackgroundSweep() async {
    _checkDisposed();
    if (_useChannel) return _channel!.runBackgroundSweep();
    return _bindings!.runBackgroundSweep(_native);
  }

  // ── List / Sync ──────────────────────────────────────────────────────

  Future<List<CacheEntry>> listAll() async {
    _checkDisposed();
    if (_useChannel) return _channel!.listAll();

    final b = _bindings!;
    final count = b.entryCount(_native);
    if (count <= 0) return [];

    final entriesPtr = calloc<McEntry>(count);
    final actualCount = b.listAll(_native, entriesPtr, count);

    final entries = <CacheEntry>[];
    for (int i = 0; i < actualCount; i++) {
      final e = entriesPtr[i];
      entries.add(_entryFromStruct(e));
    }
    calloc.free(entriesPtr);
    return entries;
  }

  CacheEntry _entryFromStruct(McEntry e) => CacheEntry(
        key: e.key == nullptr ? '' : e.key.toDartString(),
        url: e.url == nullptr ? '' : e.url.toDartString(),
        totalSize: e.totalSize,
        cachedBytes: e.cachedBytes,
        complete: e.complete != 0,
        createdAt: e.createdAt,
        lastAccessedAt: e.lastAccessedAt,
        expiresAt: e.expiresAt,
        pinned: e.pinned != 0,
        chunkIndex: e.chunkIndex,
        chunkCount: e.chunkCount,
        cachedChunkCount: e.cachedChunkCount,
        evictionGranularity: e.evictionGranularity == nullptr
            ? null
            : e.evictionGranularity.toDartString(),
        filename: e.filename == nullptr ? null : e.filename.toDartString(),
        requestDefaults: _requestDefaultsFromStruct(e),
      );

  /// Build a [RequestDefaults] from the persisted-defaults tail of the
  /// `mc_entry_t` struct returned by the FFI binding. Defensive about
  /// older native libraries: if the tail is uninitialised (`-1` /
  /// `nullptr`) we return an empty bucket — matching the behaviour the
  /// 3-tier resolver expects (fall through to cache config).
  RequestDefaults _requestDefaultsFromStruct(McEntry e) {
    Map<String, String>? headers;
    if (e.requestHeadersJson != nullptr) {
      try {
        final raw = jsonDecode(e.requestHeadersJson.toDartString());
        if (raw is Map) {
          headers = <String, String>{};
          raw.forEach((k, v) {
            if (k is String && v is String) headers![k] = v;
          });
        }
      } catch (_) {/* leave null */}
    }
    CacheStrategy? strategy;
    if (e.strategy >= 0 && e.strategy < CacheStrategy.values.length) {
      strategy = CacheStrategy.values[e.strategy];
    }
    DownloadPriority? priority;
    if (e.priorityDefault >= 0 &&
        e.priorityDefault < DownloadPriority.values.length) {
      priority = DownloadPriority.values[e.priorityDefault];
    }
    bool? boolFromTri(int t) => t < 0 ? null : t == 1;
    return RequestDefaults(
      strategy: strategy,
      priority: priority,
      ignoreServerHeaders: boolFromTri(e.ignoreServerHeaders),
      includeQueryString: boolFromTri(e.includeQueryString),
      credentials:
          e.credentials == nullptr ? null : e.credentials.toDartString(),
      naming: e.naming == nullptr ? null : e.naming.toDartString(),
      headers: headers,
      refetchable: e.refetchable != 0,
    );
  }

  Future<CacheEntry?> getEntry(String key) async {
    _checkDisposed();
    if (_useChannel) return _channel!.getEntry(key);

    final b = _bindings!;
    final keyPtr = key.toNativeUtf8();
    final entryPtr = calloc<McEntry>(1);
    final found = b.getEntry(_native, keyPtr, entryPtr);
    calloc.free(keyPtr);

    if (found == 0) {
      calloc.free(entryPtr);
      return null;
    }
    final result = _entryFromStruct(entryPtr.ref);
    calloc.free(entryPtr);
    return result;
  }

  /// Lists the persisted chunks for a video entry keyed by [key]. Returns an
  /// empty list if the entry is not chunked or does not exist.
  Future<List<CacheEntry>> listChunks(String key) async {
    _checkDisposed();
    if (_useChannel) return _channel!.listChunks(key);
    final fn = _bindings!.listChunks;
    if (fn == null) {
      throw StateError(
          'mc_list_chunks is not available in the loaded native library');
    }
    // Video entries typically expose ≤ a few hundred chunks; 512 is a safe
    // upper bound that avoids a two-pass count+alloc.
    const maxEntries = 512;
    final keyPtr = key.toNativeUtf8();
    final entriesPtr = calloc<McEntry>(maxEntries);
    final actualCount = fn(_native, keyPtr, entriesPtr, maxEntries);
    calloc.free(keyPtr);

    final chunks = <CacheEntry>[];
    for (int i = 0; i < actualCount; i++) {
      chunks.add(_entryFromStruct(entriesPtr[i]));
    }
    calloc.free(entriesPtr);
    return chunks;
  }

  /// Switches the eviction granularity for the given video [key]. Accepted
  /// values are `'video'` (evict the whole video atomically) and `'chunk'`
  /// (evict chunks independently under LRU / TTL pressure).
  Future<void> setEvictionGranularity(String key, String granularity) async {
    _checkDisposed();
    if (_useChannel) {
      return _channel!.setEvictionGranularity(key, granularity);
    }
    final fn = _bindings!.setEvictionGranularity;
    if (fn == null) {
      throw StateError(
          'mc_set_video_eviction_granularity is not available in the loaded native library');
    }
    final keyPtr = key.toNativeUtf8();
    final granPtr = granularity.toNativeUtf8();
    fn(_native, keyPtr, granPtr);
    calloc.free(keyPtr);
    calloc.free(granPtr);
  }

  Future<SyncResult> sync({bool removeOrphans = true}) async {
    _checkDisposed();
    if (_useChannel) return _channel!.sync(removeOrphans: removeOrphans);
    final r = _bindings!.sync(_native, removeOrphans ? 1 : 0);
    return SyncResult(
      orphanedEntries: r.orphanedEntries,
      orphanedFiles: r.orphanedFiles,
      removedFiles: r.removedFiles,
    );
  }

  // ── Downloads ────────────────────────────────────────────────────────

  Future<void> enqueueDownload(
    String key,
    String url, {
    int rangeStart = -1,
    int rangeEnd = -1,
    DownloadPriority priority = DownloadPriority.normal,
  }) async {
    _checkDisposed();
    if (_useChannel) {
      return _channel!.enqueueDownload(key, url,
          rangeStart: rangeStart, rangeEnd: rangeEnd, priority: priority.value);
    }
    final keyPtr = key.toNativeUtf8();
    final urlPtr = url.toNativeUtf8();
    _bindings!.enqueueDownload(_native, keyPtr, urlPtr, rangeStart, rangeEnd, priority.value);
    calloc.free(keyPtr);
    calloc.free(urlPtr);
  }

  Future<void> cancelDownload(String key) async {
    _checkDisposed();
    if (_useChannel) return _channel!.cancelDownload(key);
    final keyPtr = key.toNativeUtf8();
    _bindings!.cancelDownload(_native, keyPtr);
    calloc.free(keyPtr);
  }

  // ── Streaming ────────────────────────────────────────────────────────

  Future<StreamingSession> createStreamingSession(
    String key,
    String url, {
    VideoDownloadMode downloadMode = VideoDownloadMode.progressive,
    CacheStrategy cacheStrategy = CacheStrategy.cacheFirst,
  }) async {
    _checkDisposed();
    if (_useChannel) {
      final sessionHandle = await _channel!.createSession(key, url, downloadMode.value, cacheStrategy.value);
      return StreamingSession._channel(this, sessionHandle, key);
    }
    final keyPtr = key.toNativeUtf8();
    final urlPtr = url.toNativeUtf8();
    final session = _bindings!.createSession(_native, keyPtr, urlPtr, downloadMode.value, cacheStrategy.value);
    calloc.free(keyPtr);
    calloc.free(urlPtr);
    return StreamingSession._native(this, session, key);
  }

  Future<Uint8List> readBlocking(String key, int start, int end) async {
    _checkDisposed();
    if (_useChannel) return _channel!.readBlocking(key, start, end);

    final size = end - start;
    if (size <= 0) return Uint8List(0);

    final keyPtr = key.toNativeUtf8();
    final buffer = calloc<Uint8>(size);
    final bytesRead = _bindings!.readBlocking(_native, keyPtr, start, end, buffer, size);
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

  Future<int> getTotalSize(String key) async {
    _checkDisposed();
    if (_useChannel) return _channel!.getTotalSize(key);
    final keyPtr = key.toNativeUtf8();
    final result = _bindings!.getTotalSize(_native, keyPtr);
    calloc.free(keyPtr);
    return result;
  }

  Future<List<ByteRange>> bufferedRanges(String key) async {
    _checkDisposed();
    if (_useChannel) return _channel!.bufferedRanges(key);

    const maxRanges = 256;
    final keyPtr = key.toNativeUtf8();
    final rangesPtr = calloc<Int64>(maxRanges * 2);
    final count = _bindings!.getBufferedRanges(_native, keyPtr, rangesPtr, maxRanges);
    calloc.free(keyPtr);

    final ranges = <ByteRange>[];
    for (int i = 0; i < count; i++) {
      ranges.add(ByteRange(start: rangesPtr[i * 2], end: rangesPtr[i * 2 + 1]));
    }
    calloc.free(rangesPtr);
    return ranges;
  }

  // ── Events ───────────────────────────────────────────────────────────

  Stream<CacheEvent> eventStream({
    Duration interval = const Duration(milliseconds: 750),
  }) {
    _checkDisposed();

    // On Android/iOS we have a real native EventChannel that surfaces every
    // EventType the C++ core emits (17 types, not just the 3 the metrics poll
    // can reconstruct). Desktop FFI has no EventChannel equivalent yet, so it
    // keeps the existing metric-delta polling fallback.
    if (_useChannel) {
      return _channel!.events();
    }

    late StreamController<CacheEvent> controller;
    Timer? timer;
    CacheMetrics? prev;

    controller = StreamController<CacheEvent>.broadcast(
      onListen: () {
        _startEventPolling(interval, controller);
      },
      onCancel: () {
        timer?.cancel();
      },
    );

    return controller.stream;
  }

  /// Watch a URL as a reactive [Stream] of [CachedMediaState].
  ///
  /// Emits an initial loading snapshot, then a resolved snapshot once the
  /// entry is on disk, then a fresh snapshot on every SWR background
  /// revalidation (200 swap or 304 TTL refresh). [CachedMediaState.version]
  /// flips on every meaningful mutation so widgets can use it as a
  /// `ValueKey` to force-rebuild.
  ///
  /// Cancel by cancelling the [StreamSubscription]; the underlying
  /// `entryRevalidated` listener is detached automatically.
  ///
  /// On desktop FFI builds the platform-side `eventStream()` only synthesises
  /// hit/miss/stored deltas from the metrics poll — `entryRevalidated` is
  /// only delivered on Android / iOS today. Initial resolution still works
  /// everywhere; reactive re-emission only fires on the channel-backed
  /// platforms.
  Stream<CachedMediaState> watch(String url, {GetOptions? options}) {
    _checkDisposed();
    return buildWatchStream(
      url: url,
      initialOpts: options ?? const GetOptions(),
      getFn: (u, o) => get(u, options: o),
      getEntryFn: getEntry,
      eventStreamFn: eventStream,
    );
  }

  void _startEventPolling(Duration interval, StreamController<CacheEvent> controller) {
    Timer? timer;
    CacheMetrics? prev;

    () async {
      prev = await metrics();
      timer = Timer.periodic(interval, (_) async {
        if (_disposed) {
          timer?.cancel();
          controller.close();
          return;
        }
        final m = await metrics();
        final p = prev!;
        if (m.cacheHits > p.cacheHits) {
          controller.add(CacheEvent(
            type: EventType.cacheHit, key: '', sizeBytes: 0, percent: 0,
          ));
        }
        if (m.cacheMisses > p.cacheMisses) {
          controller.add(CacheEvent(
            type: EventType.cacheMiss, key: '',
            sizeBytes: m.totalBytesDownloaded - p.totalBytesDownloaded, percent: 0,
          ));
        }
        if (m.totalErrors > p.totalErrors) {
          controller.add(CacheEvent(
            type: EventType.error, key: '', sizeBytes: 0, percent: 0,
          ));
        }
        prev = m;
      });
    }();
  }
}

/// Wraps a native streaming session.
class StreamingSession {
  final MediaCache _cache;
  final Pointer<Void>? _session; // FFI (desktop)
  final int _sessionHandle; // MethodChannel (Android/iOS)
  final String key;
  bool _destroyed = false;

  StreamingSession._native(this._cache, this._session, this.key) : _sessionHandle = 0;

  StreamingSession._channel(this._cache, this._sessionHandle, this.key) : _session = null;

  Future<void> requestRange(int start, int end) async {
    if (_destroyed) return;
    if (MediaCache._useChannel) {
      await _cache._channel!.requestRange(_sessionHandle, start, end);
    } else {
      MediaCache._bindings!.requestRange(_session!, start, end);
    }
  }

  Future<Uint8List> read(int start, int end) async {
    if (_destroyed) return Uint8List(0);
    return _cache.readBlocking(key, start, end);
  }

  Future<void> playerIdle() async {
    if (_destroyed) return;
    if (MediaCache._useChannel) {
      await _cache._channel!.sessionPlayerIdle(_sessionHandle);
    } else {
      MediaCache._bindings!.sessionPlayerIdle(_session!);
    }
  }

  Future<List<ByteRange>> bufferedRanges() async {
    if (_destroyed) return [];
    return _cache.bufferedRanges(key);
  }

  Future<void> destroy() async {
    if (!_destroyed) {
      _destroyed = true;
      if (MediaCache._useChannel) {
        await _cache._channel!.destroySession(_sessionHandle);
      } else {
        MediaCache._bindings!.destroySession(_session!);
      }
    }
  }
}

/// DownloadHandle wrapping a native Future for API parity with web.
class DownloadHandle {
  final StreamController<HandleState> _controller =
      StreamController<HandleState>.broadcast();
  HandleState _state;
  final Future<CachedMedia?> _future;

  DownloadHandle._fromNativeFuture(this._future)
      : _state = const HandleState(
          status: HandleStatus.downloading,
          loading: true,
        ) {
    _future.then((result) {
      if (result == null) {
        _state = const HandleState(
          status: HandleStatus.error,
          loading: false,
          error: 'cache-only: not in cache',
        );
      } else {
        _state = HandleState(
          src: result.src,
          status: HandleStatus.cached,
          loading: false,
          entry: result,
        );
      }
      _controller.add(_state);
    }, onError: (Object err) {
      _state = HandleState(
        status: HandleStatus.error,
        loading: false,
        error: err.toString(),
      );
      _controller.add(_state);
    });
  }

  HandleState get state => _state;
  /// Local file path (or null while loading / on error). Renamed from `uri`
  /// → `src` (April 2026) to match [HandleState.src] and the cross-platform
  /// `useCachedMedia` hook contract.
  String? get src => _state.src;
  bool get loading => _state.loading;
  HandleStatus get status => _state.status;
  Stream<HandleState> get changes => _controller.stream;
  Future<CachedMedia?> get asFuture => _future;

  void cancel() {}

  void dispose() {
    _controller.close();
  }
}

/// Body-reader extension on [CachedMedia] for `dart:io`-capable platforms
/// (Android, iOS, macOS, Linux, Windows). Mirrors the cross-platform
/// `data()` / `text()` / `json()` / `jsonList()` methods exposed on the
/// TS / Swift / Kotlin `CachedMedia` types.
///
/// Reads bytes directly from the on-disk cache file pointed to by [CachedMedia.src]
/// — bytes never round-trip through the FFI / MethodChannel boundary.
/// On Flutter Web this extension is unavailable; consumers should use the
/// `media-cache` JS-core directly from the web build (see `media_cache.dart`'s
/// conditional export).
extension CachedMediaBody on CachedMedia {
  File _srcAsFile() {
    final path = src.startsWith('file://') ? src.substring(7) : src;
    return File(path);
  }

  /// Read the cached body as raw bytes.
  ///
  /// Throws [FileSystemException] when the file is missing, unreadable,
  /// or [src] is a non-`file://` URI (e.g. an HLS proxy URL — those are
  /// streamed through the local proxy server, not materialised on disk).
  Future<Uint8List> data() => _srcAsFile().readAsBytes();

  /// Read the cached body as a UTF-8 string (mirrors `Response.text()`).
  Future<String> text({Encoding encoding = utf8}) =>
      _srcAsFile().readAsString(encoding: encoding);

  /// Read and JSON-parse the cached body as a [Map<String, dynamic>] —
  /// the common shape for JSON object payloads.
  Future<Map<String, dynamic>> json() async {
    final raw = await text();
    return jsonDecode(raw) as Map<String, dynamic>;
  }

  /// Read and JSON-parse the cached body as a [List<dynamic>] — for
  /// JSON array payloads.
  Future<List<dynamic>> jsonList() async {
    final raw = await text();
    return jsonDecode(raw) as List<dynamic>;
  }
}
