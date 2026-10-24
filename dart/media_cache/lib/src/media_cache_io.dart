import 'dart:async';
import 'dart:convert';
// dart:ffi exports its own `Handle` NativeType, which the one declared below
// would silently shadow; hidden so an FFI signature cannot bind to the wrong
// one.
import 'dart:ffi' hide Handle;
import 'dart:io' show File, Platform;
import 'dart:typed_data';
import 'package:ffi/ffi.dart';

import 'bindings.dart';
import 'cache_key.dart';
import 'cookies.dart';
import 'http_overrides_io.dart';
import 'log_vocabulary.dart';
import 'logging.dart';
import 'media_cache_channel.dart';
import 'prefetch.dart';
import 'progress_cadence.dart';
import 'strategy_wire.dart';
import 'types.dart';
import 'watch_stream.dart';

/// `mc_video_shape_t`: 0 unset, 1 whole, 2 chunk. Zero is "not specified" so a
/// calloc'd struct stays distinguishable from an explicit [VideoShape.whole],
/// which is the only one that refuses chunk eviction instead of promoting.
int _videoShapeAbi(VideoShape? shape) => switch (shape) {
      null => 0,
      VideoShape.whole => 1,
      VideoShape.chunk => 2,
    };

class MediaCache {
  static MediaCacheBindings? _bindings;
  static final bool _useChannel = Platform.isAndroid || Platform.isIOS;

  // FFI state (desktop only)
  Pointer<Void> _native = Pointer.fromAddress(0);
  Pointer<Void> _connectivityObserver = Pointer.fromAddress(0);
  final List<int> _listenerIds = [];

  // Open desktop FFI event bridges (one NativeCallable per active eventStream).
  // Tracked so dispose() closes them - an un-closed NativeCallable.listener
  // keeps the isolate alive indefinitely.
  final Set<NativeCallable<McEventCallbackNative>> _eventCallbacks = {};

  // The desktop-FFI log bridge, for the same reason: it must be closed at
  // dispose or the isolate never exits.
  NativeCallable<McLogRecordCallbackNative>? _logCallback;

  /// This instance's logger - the Dart SDK's own records go here, and so do the
  /// core's once the bridge is up. Silent until [create] configures it, so code
  /// that runs before then has somewhere safe to log.
  Log _log = Log.silent;

  // MethodChannel state (Android/iOS)
  MediaCacheChannel? _channel;

  bool _disposed = false;
  SignedUrlResolver? _configResolver;
  CacheStrategy _strategy = CacheStrategy.cacheFirst;
  bool _cookiesEnabled = true;

  /// Whether this cache put the `dart:io` cookie bridge in place, and so owes
  /// the app its removal at [dispose].
  bool _sharingDartCookies = false;

  /// The cookie store this cache's HTTP client draws on - the seam Flutter
  /// needs and the other SDKs don't, because Dart's `HttpClient` keeps its
  /// cookies where OkHttp and `URLSession` cannot see them. See
  /// [MediaCacheCookies], and [MediaCacheHttpOverrides] for the automatic
  /// version.
  late final MediaCacheCookies cookies = _ChannelCookies(this);

  /// Mints the per-`getLive` identity that makes [Handle.cancel]
  /// subscriber-aware. Starts at 1 because the engine reads 0 as "no identity".
  /// Dart is single-threaded per isolate, so `++` needs no synchronisation.
  int _requestIdCounter = 0;

  /// Subscription-driven native producer cadence (design §10). Fed by per-key
  /// `Handle.on(…, everyMs: …)` for progress events; pushes resolved
  /// intervals to native and relaxes them as observers leave. See
  /// [registerProgressCadence].
  late final ProgressCadence _cadence =
      ProgressCadence(_pushProgressCadence, _clearProgressCadence);

  MediaCache._();

  /// The one way to build a cache, on every platform.
  ///
  /// The config is positional and optional, so the common case is
  /// `await MediaCache.create()` and the label no longer has to be typed:
  ///
  /// ```dart
  /// final cache = await MediaCache.create();                    // defaults
  /// final videos = await MediaCache.create(CacheConfig(
  ///   location: CacheLocation.files,
  ///   maxSizeBytes: 2 * 1024 * 1024 * 1024,
  /// ));
  /// ```
  ///
  /// Asynchronous even on desktop, where the work underneath is synchronous.
  /// A second synchronous entry point would compile on Android and iOS and
  /// fail there at runtime, which is the trap this SDK used to ship.
  static Future<MediaCache> create([
    CacheConfig config = const CacheConfig(),
  ]) async {
    final mc = MediaCache._();
    mc._configResolver = config.resolveSignedUrl;
    mc._cookiesEnabled = config.cookies;
    mc._log = _logFor(config);
    if (_useChannel) {
      mc._channel = MediaCacheChannel(mc._log);
      await mc._channel!.init(config);
      mc._strategy = mc._channel!.strategy;
      mc._shareDartCookies(config);
    } else {
      mc._initNative(config);
    }
    return mc;
  }

  /// Joins `dart:io`'s cookies to the ones the cache's own client sends, which
  /// is the difference between a logged-in Flutter app and one that gets 401s
  /// from every media request. Every other SDK's HTTP client is already the
  /// cache's; Dart's keeps its jar in the VM.
  ///
  /// Off on desktop and on a `cookies: false` cache, where there is no shared
  /// store to reach - [MediaCacheCookies.available] is the same question.
  void _shareDartCookies(CacheConfig config) {
    if (!config.shareDartCookies || !cookies.available) return;
    MediaCacheHttpOverrides.install(cookies);
    _sharingDartCookies = true;
  }

  /// The SDK's own logger, built from the same config the native half gets so
  /// that both obey one level and reach one sink.
  static Log _logFor(CacheConfig config) => Log.forConfig(
        level: config.logLevel,
        logger: config.logger,
        redactUrls: config.redactUrls,
      );

  void _initNative(CacheConfig config) {
    _bindings ??= MediaCacheBindings();
    final b = _bindings!;

    // Desktop reaches the engine through FFI, with no platform plugin to turn
    // `location` into a directory - and this constructor is synchronous, so it
    // cannot await `path_provider` either. Say that, rather than passing a
    // relative path the engine will reject into a cache that fails every write
    // while looking configured, which is what the old `'mediacache'` default
    // did.
    final basePath = config.basePath;
    if (basePath == null || !basePath.startsWith('/')) {
      throw ArgumentError.value(
        config.basePath,
        'config.basePath',
        'an absolute path is required on desktop, where `location` cannot be '
            'resolved - e.g. `basePath: "${'\${(await getApplicationCacheDirectory()).path}'}/mediacache"` '
            'from package:path_provider',
      );
    }

    final configPtr = calloc<McConfig>();
    final pathPtr = basePath.toNativeUtf8();
    configPtr.ref.basePath = pathPtr;
    configPtr.ref.maxSizeBytes = config.maxSizeBytes;
    final strategyPtr = config.strategy.type.toNativeUtf8();
    configPtr.ref.strategy = strategyPtr;
    final strategyConfigPtr =
        strategyConfigJson(config.strategy)?.toNativeUtf8() ?? nullptr;
    configPtr.ref.strategyConfigJson = strategyConfigPtr;
    final strategiesPtr =
        strategiesJson(config.strategies)?.toNativeUtf8() ?? nullptr;
    configPtr.ref.strategiesJson = strategiesPtr;
    configPtr.ref.ttl = config.ttl ?? -1;
    configPtr.ref.maxConcurrentDownloads = config.maxConcurrentDownloads;
    configPtr.ref.cleanupIntervalMs = config.cleanupIntervalMs;
    configPtr.ref.downloadProgressIntervalMs = config.downloadProgressIntervalMs;
    configPtr.ref.downloadProgressMinBytes = config.downloadProgressMinBytes;
    configPtr.ref.cacheProgressIntervalMs = config.cacheProgressIntervalMs;
    configPtr.ref.cacheProgressMinBytes = config.cacheProgressMinBytes;
    // Trace that nobody will forward is trace nobody can see: unlike Android
    // and iOS, a desktop core has no platform log to fall back to, so the level
    // it runs at is exactly the level that reaches the isolate.
    configPtr.ref.logLevel =
        (config.logLevel == LogLevel.trace && !config.forwardTrace)
            ? LogLevel.debug.value
            : config.logLevel.value;
    configPtr.ref.logRawUrls = config.redactUrls ? 0 : 1;
    configPtr.ref.http = nullptr;

    Pointer<Utf8> retryJsonPtr = nullptr;
    if (config.retry != null) {
      retryJsonPtr = jsonEncode(config.retry!.toJson()).toNativeUtf8();
    }
    configPtr.ref.retryConfigJson = retryJsonPtr;
    configPtr.ref.connectTimeoutMs = config.timeouts?.connectMs ?? 0;
    configPtr.ref.stallTimeoutMs = config.timeouts?.stallMs ?? 0;

    Pointer<Utf8> negativeCacheJsonPtr = nullptr;
    if (config.negativeCache != null) {
      negativeCacheJsonPtr =
          jsonEncode(config.negativeCache!.toJson()).toNativeUtf8();
    }
    configPtr.ref.negativeCacheJson = negativeCacheJsonPtr;

    // Wire a ConnectivityObserver when the transport lane may wait for
    // reconnect (both default to true). The native core wakes it on destroy.
    if (config.retry != null &&
        (config.retry!.transport?.enabled ?? true) &&
        (config.retry!.transport?.waitForReconnect ?? true)) {
      _connectivityObserver = b.createConnectivityObserver();
      configPtr.ref.connectivity = _connectivityObserver;
    } else {
      configPtr.ref.connectivity = nullptr;
    }

    configPtr.ref.includeQueryString = config.includeQueryString ? 1 : 0;
    configPtr.ref.ignoreServerHeaders = config.ignoreServerHeaders ? 1 : 0;
    // stale-if-error, C ABI encoding: 0 (calloc default) = unlimited window,
    // -1 = never, >0 = seconds past expiry.
    configPtr.ref.staleIfError = switch (config.staleIfError) {
      null => 0,
      0 => -1,
      final v => v,
    };
    // 0 (calloc default) = the core default.
    configPtr.ref.maxInMemoryBodyBytes = config.maxInMemoryBodyBytes ?? 0;

    configPtr.ref.layout = switch (config.layout) {
      'flat' => 1,
      'hashed' => 2,
      _ => 0,
    };
    final namingPtr = config.naming.toNativeUtf8();
    configPtr.ref.naming = namingPtr;

    // Cache-level video defaults - mirror the MethodChannel (mobile) path so the
    // desktop FFI path also honors the video shape / videoPrefetch. Previously
    // these McConfig fields were left zero-initialised, so a cache-level
    // prefetchBytes/prefetchSeconds/fetchAheadSeconds/downloadMode/shape
    // default was silently ignored on desktop.
    final prefetch = config.videoPrefetch;
    configPtr.ref.videoStorageMode = _videoShapeAbi(config.videoStorageMode);
    configPtr.ref.videoEvictionMode = _videoShapeAbi(config.videoEvictionMode);
    configPtr.ref.chunkSizeBytes = config.chunkSizeBytes;
    configPtr.ref.prefetchBytes = prefetch?.prefetchBytes ?? 0;
    configPtr.ref.prefetchSeconds = prefetch?.prefetchSeconds ?? 0;
    configPtr.ref.fetchAheadSeconds = prefetch?.fetchAheadSeconds ?? 0;
    configPtr.ref.downloadMode =
        (prefetch?.downloadMode ?? VideoDownloadMode.progressive) ==
                VideoDownloadMode.full
            ? 1
            : 0;

    // Pluggable storage/index backends (design §11). Only a type name + a
    // scalar JSON object string cross the FFI boundary; the core injects
    // base_path and builds the adapter ("sqlite" or an app-registered factory).
    final storageAdapterTypePtr =
        (config.storageAdapterType?.isNotEmpty ?? false)
            ? config.storageAdapterType!.toNativeUtf8()
            : nullptr;
    final storageAdapterConfigPtr =
        (config.storageAdapterConfig?.isNotEmpty ?? false)
            ? jsonEncode(config.storageAdapterConfig).toNativeUtf8()
            : nullptr;
    final indexAdapterTypePtr =
        (config.indexAdapterType?.isNotEmpty ?? false)
            ? config.indexAdapterType!.toNativeUtf8()
            : nullptr;
    final indexAdapterConfigPtr =
        (config.indexAdapterConfig?.isNotEmpty ?? false)
            ? jsonEncode(config.indexAdapterConfig).toNativeUtf8()
            : nullptr;
    configPtr.ref.storageAdapterType = storageAdapterTypePtr;
    configPtr.ref.storageAdapterConfigJson = storageAdapterConfigPtr;
    configPtr.ref.indexAdapterType = indexAdapterTypePtr;
    configPtr.ref.indexAdapterConfigJson = indexAdapterConfigPtr;

    // The policy goes by name, so a built-in and an app-registered policy take
    // the same route; "decay" also reads the three decay fields.
    final policy = config.evictionPolicy;
    final policyType = switch (policy) {
      EvictionPolicyWithConfig(:final type) => type,
      EvictionPolicyType(:final value) => value,
      _ => policy.toString(),
    };
    final policyParams =
        policy is EvictionPolicyWithConfig ? policy.config : const <String, Object>{};
    final evictionPolicyTypePtr = policyType.toNativeUtf8();
    final evictionPolicyConfigPtr =
        policyParams.isNotEmpty ? jsonEncode(policyParams).toNativeUtf8() : nullptr;
    configPtr.ref.evictionPolicyType = evictionPolicyTypePtr;
    configPtr.ref.evictionPolicyConfigJson = evictionPolicyConfigPtr;
    configPtr.ref.decayHalfLifeMs = config.decayHalfLifeMs;
    configPtr.ref.sizeWeight = config.sizeWeight;
    configPtr.ref.ageWeight = config.ageWeight;

    // Index write cadence + cross-realm coherence (index-persistence §5) and
    // the storage-pressure group (storage-pressure design §2.1): one JSON doc
    // parsed by the shared C++ config parser.
    final indexTuning = <String, Object>{
      if (config.indexPersistence != null)
        'indexPersistence': config.indexPersistence!.toJson(),
      if (config.indexCoherence != null)
        'indexCoherence': config.indexCoherence!.toJson(),
      if (config.storagePressure?.enabled ?? false)
        'storagePressure': config.storagePressure!.toJson(),
      // Always sent, unlike the opt-in groups above: `onStartup` defaults to
      // on, so an omitted group would be indistinguishable from a host that
      // turned it off.
      'sync': config.sync.toJson(),
    };
    final indexTuningPtr =
        indexTuning.isNotEmpty ? jsonEncode(indexTuning).toNativeUtf8() : nullptr;
    configPtr.ref.indexTuningJson = indexTuningPtr;

    // Each plugin is built by name through the registry - a C++ factory or a C
    // vtable. A name nothing is registered under is left out, as on mobile.
    final pluginHandles = <Pointer<Void>>[];
    final unregisteredPlugins = <String>[];
    for (final plugin in config.plugins) {
      final (type, params) = plugin is CachePluginConfig
          ? (plugin.type, plugin.config)
          : (plugin.toString(), const <String, Object>{});
      final typePtr = type.toNativeUtf8();
      final paramsPtr = params.isNotEmpty ? jsonEncode(params).toNativeUtf8() : nullptr;
      final handle = b.cachePluginCreate(typePtr, paramsPtr);
      calloc.free(typePtr);
      if (paramsPtr != nullptr) calloc.free(paramsPtr);
      if (handle == nullptr) {
        unregisteredPlugins.add(type);
      } else {
        pluginHandles.add(handle);
      }
    }
    final pluginsPtr = pluginHandles.isEmpty
        ? nullptr
        : calloc<Pointer<Void>>(pluginHandles.length);
    for (var i = 0; i < pluginHandles.length; i++) {
      pluginsPtr[i] = pluginHandles[i];
    }
    configPtr.ref.plugins = pluginsPtr;
    configPtr.ref.pluginCount = pluginHandles.length;

    if ((Platform.isIOS || Platform.isMacOS) && b.createWithUrlsession != null) {
      _native = b.createWithUrlsession!(configPtr);
    } else {
      _native = b.create(configPtr);
    }

    calloc.free(pathPtr);
    calloc.free(strategyPtr);
    if (strategyConfigPtr != nullptr) calloc.free(strategyConfigPtr);
    if (strategiesPtr != nullptr) calloc.free(strategiesPtr);
    if (retryJsonPtr != nullptr) calloc.free(retryJsonPtr);
    if (negativeCacheJsonPtr != nullptr) calloc.free(negativeCacheJsonPtr);
    calloc.free(namingPtr);
    if (storageAdapterTypePtr != nullptr) calloc.free(storageAdapterTypePtr);
    if (storageAdapterConfigPtr != nullptr) calloc.free(storageAdapterConfigPtr);
    if (indexAdapterTypePtr != nullptr) calloc.free(indexAdapterTypePtr);
    if (indexAdapterConfigPtr != nullptr) calloc.free(indexAdapterConfigPtr);
    calloc.free(evictionPolicyTypePtr);
    if (evictionPolicyConfigPtr != nullptr) calloc.free(evictionPolicyConfigPtr);
    if (indexTuningPtr != nullptr) calloc.free(indexTuningPtr);
    if (pluginsPtr != nullptr) calloc.free(pluginsPtr);
    calloc.free(configPtr);

    if (_native == nullptr) {
      throw StateError('Failed to create MediaCache');
    }
    _strategy = CacheStrategy.fromType(
        _ffiReadString((buf, cap) => b.getStrategy(_native, buf, cap)));

    _installNativeLogBridge(config);
    for (final type in unregisteredPlugins) {
      _log.warn(LogEvents.configOptionDowngraded, () => {
            LogFields.field: 'plugins',
            LogFields.plugin: type,
            LogFields.reason: 'factory_not_registered',
          });
    }
  }

  /// Routes records emitted by the C++ core into this cache's Dart logger.
  ///
  /// Registered after construction rather than through `McConfig.logCallback`
  /// because a [NativeCallable.listener] runs on the isolate event loop *after*
  /// the emitting call has returned, so it needs the owned-delivery variant -
  /// the same reason the event bridge uses `mc_on_event_owned`. The cost is
  /// that records emitted during `mc_create` itself have nowhere to go yet.
  void _installNativeLogBridge(CacheConfig config) {
    if (config.logLevel == LogLevel.silent) return;
    final b = _bindings!;
    final install = b.setCacheLogCallbackOwned;
    final free = b.logRecordFree;
    if (install == null || free == null) {
      _log.debug(LogEvents.configOptionDowngraded, () => {
            LogFields.field: 'logger',
            LogFields.reason: 'native-log-bridge-unavailable',
          });
      return;
    }

    final log = _log;
    final callback = NativeCallable<McLogRecordCallbackNative>.listener(
      (Pointer<McLogRecord> record, Pointer<Void> _) {
        try {
          final rec = record.ref;
          log.deliver(
            LogLevel.fromValue(rec.level) ?? LogLevel.info,
            rec.event == nullptr ? '' : rec.event.toDartString(),
            _decodeLogFields(rec.fields, rec.fieldCount),
          );
        } finally {
          // Owned memory: the core hands it over and never looks at it again.
          free(record);
        }
      },
    );
    _logCallback = callback;
    install(_native, callback.nativeFunction, nullptr);
  }

  static Map<String, Object?> _decodeLogFields(
      Pointer<McLogField> fields, int count) {
    if (fields == nullptr || count <= 0) return const {};
    final out = <String, Object?>{};
    for (var i = 0; i < count; i++) {
      final field = fields[i];
      if (field.key == nullptr) continue;
      out[field.key.toDartString()] = switch (field.type) {
        McFieldType.str =>
          field.s == nullptr ? null : field.s.toDartString(),
        McFieldType.i64 => field.i,
        McFieldType.f64 => field.d,
        McFieldType.boolean => field.i != 0,
        _ => null,
      };
    }
    return out;
  }

  Future<void> dispose() async {
    if (_disposed) return;
    _disposed = true;
    if (_sharingDartCookies) {
      _sharingDartCookies = false;
      MediaCacheHttpOverrides.uninstall(cookies);
    }
    if (_useChannel) {
      await _channel!.dispose();
    } else {
      final b = _bindings!;
      for (final id in _listenerIds) {
        b.removeEvent(_native, id);
      }
      _listenerIds.clear();
      // Close any still-open event bridges so their NativeCallables stop
      // keeping the isolate alive. mc_destroy also drops the native listeners.
      for (final cb in _eventCallbacks) {
        cb.close();
      }
      _eventCallbacks.clear();
      b.destroy(_native);
      if (_connectivityObserver != nullptr) {
        b.destroyConnectivityObserver(_connectivityObserver);
        _connectivityObserver = Pointer.fromAddress(0);
      }
      final logCallback = _logCallback;
      if (logCallback != null) {
        _logCallback = null;
        // One turn of the event loop before closing, so the teardown records
        // `mc_destroy` just posted are delivered rather than dropped. Safe by
        // then: ~MediaCache has joined every thread that could emit.
        await Future<void>.delayed(Duration.zero);
        logCallback.close();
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

  /// Always false on native platforms - Service Workers are a web-only concept.
  bool get isServiceWorkerControlled => false;

  // ── Get ──────────────────────────────────────────────────────────────

  Future<CachedMedia?> get(String url, {GetOptions? options}) =>
      _getWithRequestId(url, options, 0);

  /// [requestId] identifies this caller to the engine's cancel bookkeeping so
  /// that [Handle.cancel] withdraws one caller rather than stopping a
  /// download other callers still want. `0` = no identity, which is what a plain
  /// [get] or a [prefetch] passes: the fetch still holds the shared download up
  /// while it runs, it just cannot be withdrawn individually.
  Future<CachedMedia?> _getWithRequestId(
      String url, GetOptions? options, int requestId) async {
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

    final effectiveOpts =
        resolver != null ? resolvedGetOptions(opts, cacheKey) : opts;

    Future<CachedMedia?> callOnce(String u) async {
      try {
        final media = _useChannel
            ? await _channel!.get(u, effectiveOpts,
                requestId: requestId, onEmptySrcRead: _warnSrcUnavailable)
            : _getNative(u, effectiveOpts, requestId);
        return _withStoredBodyReader(media, effectiveOpts);
      } catch (e) {
        final msg = e.toString();
        if (resolver != null &&
            (msg.contains('403') || msg.toLowerCase().contains('forbidden'))) {
          // Recovered, not swallowed: the caller sees a re-resolve attempt
          // below. Logged because a resolver that keeps handing back expired
          // URLs turns every request into two.
          _log.info(LogEvents.signedUrlExpired, () => {
                LogFields.cacheKey: cacheKey,
                LogFields.error: msg,
              });
          return null;
        }
        rethrow;
      }
    }

    var result = await callOnce(fetchUrl);
    final canRetry =
        resolver != null && opts.strategy?.type != CacheStrategy.cacheOnly.type;
    if (result == null && canRetry) {
      final retry = await resolver(cacheKey);
      if (retry.url.isNotEmpty && retry.url != fetchUrl) {
        result = await callOnce(retry.url);
      }
    }
    return result;
  }

  Future<CachedMedia?> getAsync(String url, {GetOptions? options}) => get(url, options: options);

  // Prefetch ────────────────────────────────────────────────────────────

  /// Warm the cache with N whole files, low priority, fire-and-forget. Each URL
  /// is fetched exactly like [get] (cache-first by default → **idempotent**, a
  /// no-op for already-fresh entries) at [DownloadPriority.low] unless the
  /// caller sets another priority explicitly. Returns immediately once the
  /// batch is dispatched; per-URL failures are swallowed (fire-and-forget).
  ///
  /// [items] is the canonical shape: each [PrefetchItem]'s `options` override
  /// [shared] (item wins per field; `tags` are unioned). It is the only form
  /// that can set a per-URL [GetOptions.cacheKey] - a `cacheKey` on [shared] is
  /// ignored (it would collide across URLs). See [prefetchUrl] / [prefetchUrls]
  /// for the single-URL and shared-batch sugar.
  Future<void> prefetch(List<PrefetchItem> items, {GetOptions? shared}) async {
    _checkDisposed();
    for (final item in items) {
      final merged = mergePrefetchOptions(shared, item.options);
      // Fire-and-forget: kick each get() off and swallow failures so an
      // unreachable URL can't surface as an unhandled async error.
      unawaited(get(item.url, options: merged).catchError((_) => null));
    }
  }

  /// Single-URL sugar - `options` are that URL's own (a per-URL
  /// [GetOptions.cacheKey] is allowed here).
  Future<void> prefetchUrl(String url, {GetOptions? options}) =>
      prefetch([PrefetchItem(url, options: options)]);

  /// Shared-batch sugar - `options` apply to every URL. A [GetOptions.cacheKey]
  /// on `options` is ignored (it would collide across URLs).
  Future<void> prefetchUrls(List<String> urls, {GetOptions? options}) =>
      prefetch([for (final u in urls) PrefetchItem(u)], shared: options);

  /// Resolve the cache key for `(url, opts)` *without* dispatching a
  /// fetch. `opts.cacheKey` (when set) wins; otherwise the URL is
  /// normalised honouring `opts.includeQueryString` (with the
  /// cache-level default as fallback).
  ///
  /// Pure Dart - does NOT round-trip through the platform channel.
  /// Mirrors the canonical `resolveCacheKey` rules on Swift / Kotlin /
  /// JS / RN bit-for-bit so cross-platform tests can compare the same
  /// `(url, opts)` -> key without per-platform translation.
  String cacheKey(String url, [GetOptions? opts]) {
    final explicit = opts?.cacheKey;
    if (explicit != null && explicit.isNotEmpty) return explicit;
    // `null` opts.includeQueryString means "inherit cache default";
    // we don't expose the cache-level value to Dart yet, so we treat
    // missing/null as "include query string" (the C++ default). Pass
    // an explicit `cacheKey` if you need a different behaviour.
    return normalizeUrl(url,
        includeQueryString: opts?.includeQueryString ?? true);
  }

  /// Returns a {@link Handle} with full event / state /
  /// cancel / setPriority surface - the Flutter equivalent of
  /// `cache.get(url)` returning a Handle on Swift / Kotlin / JS / RN.
  ///
  /// `cache.get(...)` continues to return `Future<CachedMedia?>` for
  /// idiomatic Dart awaitability; use `getLive(...)` (or the new
  /// `getHandle(...)` alias) when you need observation hooks.
  Handle getLive(String url, {GetOptions? options}) {
    final opts = options ?? const GetOptions();
    final resolvedCacheKey = cacheKey(url, opts);
    // Identity for this one fetch, so [Handle.cancel] can say "*this*
    // caller is done" rather than "stop this key". Several handles on the same
    // key share one download in the native engine; without an id the first
    // cancel would abort it for all of them and discard the bytes.
    final requestId = ++_requestIdCounter;
    return Handle.internalFromCacheGet(
      cache: this,
      url: url,
      cacheKey: resolvedCacheKey,
      options: opts,
      requestId: requestId,
      future: _getWithRequestId(url, opts, requestId),
    );
  }

  /// Alias of [getLive] - matches the naming on the cross-platform
  /// React hook (`useCachedMedia`) and the JS package's
  /// `cache.handle(url)` helper. Subscribe-only callers (no fetch
  /// needed because another call site initiated the download) can
  /// rely on the C++ engine's de-duplication: a parallel
  /// `cache.get(url)` and `cache.getHandle(url)` for the same key
  /// share a single underlying download.
  Handle getHandle(String url, {GetOptions? options}) =>
      getLive(url, options: options);

  /// Reprioritise an in-flight download. No-op when no in-flight
  /// download exists for [cacheKey]. `priority` is one of the
  /// [DownloadPriority] enum values; mapped to the C++
  /// `DownloadPriority` int via [DownloadPriority.value].
  ///
  /// **Platform support.** Implemented on Android and iOS (the
  /// dominant Flutter targets) via the platform channel. Desktop FFI
  /// builds (macOS / Linux / Windows) silently no-op until the C ABI
  /// gains a `mc_set_priority` symbol - track the C++
  /// `MediaCache::setPriority` rollout. This keeps app code
  /// portable: callers don't need to branch on `Platform.isAndroid`
  /// to call `setPriority`.
  Future<void> setPriority(String cacheKey, DownloadPriority priority) async {
    _checkDisposed();
    if (_useChannel) {
      await _channel!.setPriority(cacheKey, priority);
      return;
    }
    // Desktop FFI: not yet exposed through the C ABI. Silently
    // no-op so app code doesn't have to branch - when the binding
    // lands, this drops in seamlessly.
  }

  /// Progress-event kind for the native cadence registry (design §10):
  /// `0` = downloadProgress, `1` = cacheProgress. `null` for every other event
  /// type - those have no source-side gate to retune.
  static int? _progressKind(EventType eventType) {
    switch (eventType) {
      case EventType.downloadProgress:
        return 0;
      case EventType.cacheProgress:
        return 1;
      default:
        return null;
    }
  }

  /// Register a subscriber's requested producer cadence for [eventType]
  /// (design §10). No-op (inert disposer) for non-progress event types or a
  /// non-positive [everyMs]. [cacheKey] `null` registers a global (keyless) floor.
  /// Returns a disposer that relaxes the native producer once the finest
  /// observer of that rate unsubscribes. Used by [Handle.on].
  void Function() registerProgressCadence(
      EventType eventType, String? cacheKey, int everyMs) {
    if (_disposed) return () {};
    final kind = _progressKind(eventType);
    if (kind == null) return () {};
    return _cadence.register(kind, cacheKey, everyMs);
  }

  /// Push a resolved cadence to native - channel on mobile, FFI on desktop.
  /// Fire-and-forget; degrades to a no-op when the native side lacks the
  /// symbol/method (older embedded libmediacache), leaving the per-subscriber
  /// client-side throttle as the only gate.
  void _pushProgressCadence(int kind, String cacheKey, int intervalMs) {
    if (_disposed) return;
    if (_useChannel) {
      unawaited(
          _channel!.setProgressCadence(kind, cacheKey, intervalMs, -1).catchError((_) {}));
      return;
    }
    final fn = _bindings?.setProgressCadence;
    if (fn == null) return;
    final cacheKeyPtr = cacheKey.toNativeUtf8();
    try {
      fn(_native, kind, cacheKeyPtr, intervalMs, -1);
    } finally {
      calloc.free(cacheKeyPtr);
    }
  }

  void _clearProgressCadence(int kind, String cacheKey) {
    if (_disposed) return;
    if (_useChannel) {
      unawaited(_channel!.clearProgressCadence(kind, cacheKey).catchError((_) {}));
      return;
    }
    final fn = _bindings?.clearProgressCadence;
    if (fn == null) return;
    final cacheKeyPtr = cacheKey.toNativeUtf8();
    try {
      fn(_native, kind, cacheKeyPtr);
    } finally {
      calloc.free(cacheKeyPtr);
    }
  }

  /// A view over a result's in-memory body, which owns it: the C++ buffer is
  /// released when the view is garbage-collected, and is never copied.
  Uint8List _bodyView(Pointer<Void> body) {
    final b = _bindings!;
    final size = b.bodySize(body);
    if (size == 0) {
      b.bodyRelease(body);
      return Uint8List(0);
    }
    return b
        .bodyData(body)
        .asTypedList(size, finalizer: b.bodyReleasePtr, token: body);
  }

  /// A whole-file result with neither a file nor an in-memory body was stored
  /// by an adapter that keeps no files: give it a reader through the cache. A
  /// ranged result is a window into the entry, so it never stands for "the
  /// body".
  CachedMedia? _withStoredBodyReader(CachedMedia? media, GetOptions opts) {
    if (media == null ||
        rawSrcOf(media).isNotEmpty ||
        inMemoryBodyOf(media) != null ||
        opts.range != null ||
        opts.rangeSeconds != null) {
      return media;
    }
    final cacheKey = media.cacheKey;
    return CachedMedia(
      src: '',
      fromCache: media.fromCache,
      fromFallback: media.fromFallback,
      sizeBytes: media.sizeBytes,
      cacheKey: cacheKey,
      error: media.error,
      // Sized when read, not now: a revalidation can replace the body.
      readStored: () async {
        final size = (await getEntry(cacheKey))?.totalSize;
        if (size == null) return null;
        final bytes = await readBlocking(cacheKey, 0, size);
        return bytes.length == size ? bytes : null;
      },
      onEmptySrcRead: () => _warnSrcUnavailable(cacheKey, inMemory: false),
    );
  }

  bool _warnedSrcUnavailable = false;

  void _warnSrcUnavailable(String cacheKey, {bool inMemory = true}) {
    if (_warnedSrcUnavailable) return;
    _warnedSrcUnavailable = true;
    _log.warn(LogEvents.storageSrcUnavailable, () => {
          LogFields.cacheKey: cacheKey,
          LogFields.message: inMemory
              ? 'src is empty: a network-only result is held in memory, not in '
                  'a file, so no path points at it. Read it with data() / text() '
                  '/ json() - e.g. Image.memory(await media.data()). Warned once '
                  'per cache.'
              : 'src is empty: the storage adapter keeps no files, so no path '
                  'points at the bytes. Read them with data() / text() / json() - '
                  'e.g. Image.memory(await media.data()) - or configure a '
                  'file-backed adapter. Warned once per cache.',
          LogFields.reason:
              inMemory ? 'network_only_in_memory' : 'storage_not_file_backed',
        });
  }

  CachedMedia? _getNative(String url, GetOptions opts, [int requestId = 0]) {
    final b = _bindings!;
    final urlPtr = url.toNativeUtf8();
    final optsPtr = calloc<McGetOptions>();

    _setStrategy(optsPtr, opts.strategy);
    optsPtr.ref.ttl = opts.ttl ?? -1;
    optsPtr.ref.ignoreServerHeaders = opts.ignoreServerHeaders ? 1 : 0;
    // Per-call identity for subscriber-aware cancellation; 0 = none.
    optsPtr.ref.requestId = requestId;

    Pointer<Utf8>? cacheKeyPtr;
    Pointer<Utf8>? versionPtr;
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
      optsPtr.ref.connectTimeoutMs = opts.timeouts?.connectMs ?? 0;
      optsPtr.ref.stallTimeoutMs = opts.timeouts?.stallMs ?? 0;
      optsPtr.ref.maxInMemoryBodyBytes = opts.maxInMemoryBodyBytes ?? 0;
      if (opts.negativeCache != null) {
        optsPtr.ref.negativeCacheJson =
            jsonEncode(opts.negativeCache!.toJson()).toNativeUtf8();
      }
      optsPtr.ref.priority = opts.priority.value;
      // Byte-range slice get(): -1/-1 = whole resource (calloc zero-inits the
      // trailing fields, but be explicit). `mc_get` routes into the composite
      // offset path when toBytes > fromBytes >= 0.
      optsPtr.ref.fromBytes = opts.range?.fromBytes ?? -1;
      optsPtr.ref.toBytes = opts.range?.toBytes ?? -1;
      // Seconds window (progressive-MP4 slice get): -1/-1 = unset. Honoured only
      // when no byte range is given - `mc_get` resolves it via the moov.
      optsPtr.ref.fromSeconds = opts.rangeSeconds?.fromSeconds ?? -1.0;
      optsPtr.ref.toSeconds = opts.rangeSeconds?.toSeconds ?? -1.0;
      // Change-detection re-render stamp - accepted on get() for full parity
      // with put(); the C++ core writes it onto the entry on every resolve.
      // Freed in the finally block below.
      if (opts.version != null) {
        versionPtr = opts.version!.toNativeUtf8();
        optsPtr.ref.version = versionPtr;
      } else {
        optsPtr.ref.version = nullptr;
      }

      final result = b.get(_native, urlPtr, optsPtr);

      // The C++ core reports failures on `mc_get_result_t.error` (download
      // failure, cache-only miss, range fetch failure). Throw the real cause
      // - aligns with the JS core's rejection contract ("response or throw").
      if (result.error != nullptr) {
        final message = result.error.toDartString();
        if (message.isNotEmpty) {
          throw MediaCacheException(
            message,
            result.errorCode == nullptr
                ? null
                : result.errorCode.toDartString(),
          );
        }
      }

      final body = result.body == nullptr ? null : _bodyView(result.body);
      final src = result.uri == nullptr ? '' : result.uri.toDartString();
      final fromCache = result.fromCache != 0;
      final sizeBytes = result.sizeBytes;

      if (src.isEmpty && !fromCache && sizeBytes == 0 && body == null) {
        // Soft miss (no error) - e.g. an unresolvable seconds-range window.
        return null;
      }

      final cacheKey = result.cacheKey == nullptr ? '' : result.cacheKey.toDartString();
      return CachedMedia(
        src: src,
        fromCache: fromCache,
        fromFallback: result.fromFallback != 0,
        sizeBytes: sizeBytes,
        cacheKey: cacheKey,
        body: body,
        onEmptySrcRead: () => _warnSrcUnavailable(cacheKey),
      );
    } finally {
      calloc.free(urlPtr);
      if (cacheKeyPtr != null) calloc.free(cacheKeyPtr);
      if (versionPtr != null) calloc.free(versionPtr);
      for (final p in tagPtrs) calloc.free(p);
      if (tagsArray != null) calloc.free(tagsArray);
      for (final p in hkPtrs) calloc.free(p);
      for (final p in hvPtrs) calloc.free(p);
      if (hkArray != null) calloc.free(hkArray);
      if (hvArray != null) calloc.free(hvArray);
      if (optsPtr.ref.retryConfigJson != nullptr) {
        calloc.free(optsPtr.ref.retryConfigJson);
      }
      if (optsPtr.ref.negativeCacheJson != nullptr) {
        calloc.free(optsPtr.ref.negativeCacheJson);
      }
      _freeStrategy(optsPtr);
      calloc.free(optsPtr);
    }
  }

  // ── Put ──────────────────────────────────────────────────────────────

  /// Insert or replace a cache entry from caller-provided bytes. Mirrors
  /// the cross-platform `MediaCache.put` contract.
  ///
  /// `url` may be `null` for "URL-less" puts - in that case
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
  /// user-space buffers - useful when integrating with downloads /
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
    final cacheKeyOutBuf = calloc<Uint8>(512);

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
      // Always set on `put` so the persisted defaults capture the explicit
      // intent - last-write-wins.
      _setStrategy(optsPtr, opts.strategy);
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
        cacheKeyOutBuf.cast<Utf8>(),
        512,
      );
      if (rc != 0) {
        throw StateError('mc_put failed (rc=$rc)');
      }
      // C returns a NUL-terminated string in `cacheKeyOutBuf`. `toDartString`
      // honours the NUL so we don't need to manually trim.
      return cacheKeyOutBuf.cast<Utf8>().toDartString();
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
      calloc.free(cacheKeyOutBuf);
      _freeStrategy(optsPtr);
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
    final cacheKeyOutBuf = calloc<Uint8>(512);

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
      _setStrategy(optsPtr, opts.strategy);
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
        cacheKeyOutBuf.cast<Utf8>(),
        512,
      );
      if (rc != 0) {
        throw StateError('mc_put_from_path failed (rc=$rc)');
      }
      return cacheKeyOutBuf.cast<Utf8>().toDartString();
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
      calloc.free(cacheKeyOutBuf);
      _freeStrategy(optsPtr);
      calloc.free(optsPtr);
    }
  }

  // ── Has / Invalidate / Clear ─────────────────────────────────────────

  /// Is there an entry for this URL or cache key?
  ///
  /// Accepts either - the argument is tried as a key first, then resolved as a
  /// URL - so passing the URL you called [get] with is always correct.
  ///
  /// Existence only: an expired entry returns `true`, and so does a video with
  /// a single byte range cached. For "can I play this offline?" inspect the
  /// entry's coverage instead.
  Future<bool> has(String urlOrCacheKey) async {
    _checkDisposed();
    if (_useChannel) return _channel!.has(urlOrCacheKey);
    final cacheKeyPtr = urlOrCacheKey.toNativeUtf8();
    final result = _bindings!.has(_native, cacheKeyPtr) != 0;
    calloc.free(cacheKeyPtr);
    return result;
  }

  Future<void> invalidate(String cacheKey,
      {InvalidationMode mode = InvalidationMode.hard}) async {
    _checkDisposed();
    if (_useChannel) return _channel!.invalidate(cacheKey, mode: mode);
    final cacheKeyPtr = cacheKey.toNativeUtf8();
    _bindings!.invalidate(_native, cacheKeyPtr, mode.value);
    calloc.free(cacheKeyPtr);
  }

  Future<void> pin(String cacheKey) async {
    _checkDisposed();
    if (_useChannel) return _channel!.pin(cacheKey);
    final cacheKeyPtr = cacheKey.toNativeUtf8();
    _bindings!.pin(_native, cacheKeyPtr);
    calloc.free(cacheKeyPtr);
  }

  Future<void> unpin(String cacheKey) async {
    _checkDisposed();
    if (_useChannel) return _channel!.unpin(cacheKey);
    final cacheKeyPtr = cacheKey.toNativeUtf8();
    _bindings!.unpin(_native, cacheKeyPtr);
    calloc.free(cacheKeyPtr);
  }

  /// Invalidate a known set of keys in one call, returning how many of them
  /// had an entry. The bytes go one file at a time, but the index rows drop
  /// together, so a reader never sees half a batch.
  Future<int> invalidateMany(List<String> cacheKeys,
      {InvalidationMode mode = InvalidationMode.hard}) async {
    _checkDisposed();
    if (cacheKeys.isEmpty) return 0;
    if (_useChannel) return _channel!.invalidateMany(cacheKeys, mode: mode);
    final cacheKeyPtrs = <Pointer<Utf8>>[];
    final array = calloc<Pointer<Utf8>>(cacheKeys.length);
    try {
      for (int i = 0; i < cacheKeys.length; i++) {
        final p = cacheKeys[i].toNativeUtf8();
        cacheKeyPtrs.add(p);
        array[i] = p;
      }
      return _bindings!.invalidateMany(_native, array, cacheKeys.length, mode.value);
    } finally {
      for (final p in cacheKeyPtrs) {
        calloc.free(p);
      }
      calloc.free(array);
    }
  }

  Future<int> invalidateByTag(String tag,
      {InvalidationMode mode = InvalidationMode.hard}) async {
    _checkDisposed();
    if (_useChannel) return _channel!.invalidateByTag(tag, mode: mode);
    final tagPtr = tag.toNativeUtf8();
    final count = _bindings!.invalidateByTag(_native, tagPtr, mode.value);
    calloc.free(tagPtr);
    return count;
  }

  /// Fetch the most recent version of a cached entry now, whatever its
  /// strategy or TTL. Sends the entry's ETag / Last-Modified unless [force], so
  /// a 304 renews the entry and a 200 replaces it. Partial, video and composite
  /// entries come back [RevalidateStatus.unsupported].
  ///
  /// Never throws for a failed fetch: that is a [RevalidateStatus.failed]
  /// result. The old bytes are kept unless a new body broke off mid-download,
  /// which drops the entry as a failed `get()` refetch does.
  Future<RevalidateResult> revalidate(String cacheKey, {bool force = false}) async {
    _checkDisposed();
    if (_useChannel) return _channel!.revalidate(cacheKey, force: force);
    final cacheKeyPtr = cacheKey.toNativeUtf8();
    final out = calloc<McRevalidateResult>();
    final RevalidateResult result;
    try {
      _bindings!.revalidate(_native, cacheKeyPtr, force ? 1 : 0, out);
      String? read(Pointer<Utf8> p) => p == nullptr ? null : p.toDartString();
      result = RevalidateResult(
        status: RevalidateStatus.fromNative(out.ref.status),
        cacheKey: cacheKey,
        error: read(out.ref.error),
        errorCode: read(out.ref.errorCode),
        reason: read(out.ref.reason),
      );
    } finally {
      calloc.free(cacheKeyPtr);
      calloc.free(out);
    }
    if (!result.settled) return result;
    return RevalidateResult(
      status: result.status,
      cacheKey: cacheKey,
      entry: await getEntry(cacheKey),
    );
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
      totalSizeBytes: s.totalSizeBytes,
      maxSizeBytes: s.maxSizeBytes,
      entryCount: s.entryCount,
      usagePercent:
          s.maxSizeBytes > 0 ? s.totalSizeBytes / s.maxSizeBytes * 100.0 : 0,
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
      totalRetries: m.totalRetries,
      failedDownloads: m.failedDownloads,
      activeDownloads: m.activeDownloads,
      queuedDownloads: m.queuedDownloads,
      completedDownloads: m.completedDownloads,
      suppressedRequests: m.suppressedRequests,
      activeFailures: m.activeFailures,
    );
  }

  /// The negative cache's record for a URL or key, or `null` if none is held.
  /// See [NegativeCacheConfig].
  Future<FailureRecord?> getFailure(String urlOrCacheKey) async {
    _checkDisposed();
    if (_useChannel) return _channel!.getFailure(urlOrCacheKey);
    final cacheKeyPtr = urlOrCacheKey.toNativeUtf8();
    Pointer<Utf8> json = nullptr;
    try {
      json = _bindings!.getFailureJson(_native, cacheKeyPtr);
      if (json == nullptr) return null;
      return FailureRecord.fromJson(
        jsonDecode(json.toDartString()) as Map<String, dynamic>,
      );
    } finally {
      calloc.free(cacheKeyPtr);
      // The core malloc'd it; only the core knows which allocator to give it
      // back to.
      if (json != nullptr) _bindings!.freeString(json);
    }
  }

  /// Forget the failure record for one URL or key, so the next request goes to
  /// the origin. Returns true if a record was held. This is what a "try again"
  /// button calls; a single request that should ignore the window without
  /// erasing the history wants `GetOptions(negativeCache: ...consult: false)`
  /// instead.
  Future<bool> clearFailure(String urlOrCacheKey) async {
    _checkDisposed();
    if (_useChannel) return _channel!.clearFailure(urlOrCacheKey);
    final cacheKeyPtr = urlOrCacheKey.toNativeUtf8();
    try {
      return _bindings!.clearFailure(_native, cacheKeyPtr) != 0;
    } finally {
      calloc.free(cacheKeyPtr);
    }
  }

  /// Forget every failure record. Returns how many were dropped.
  Future<int> clearFailures() async {
    _checkDisposed();
    if (_useChannel) return _channel!.clearFailures();
    return _bindings!.clearFailures(_native);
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

  /// Flushes coalesced index changes to the backing store now - the explicit
  /// lifecycle durability point (index-persistence design §5.6). Call from an
  /// `AppLifecycleState.paused` handler; clean shutdown already flushes on
  /// [dispose].
  Future<void> flushIndex() async {
    _checkDisposed();
    if (_useChannel) return _channel!.flushIndex();
    _bindings!.flushIndex(_native);
  }

  /// Pushes a storage-pressure check (storage-pressure design §2.2). No-op
  /// (returns `0`) unless [CacheConfig.storagePressure] is enabled.
  ///
  /// [deviceFreeBytes] is the free space on the volume holding the cache;
  /// omit (or pass a negative value) to let the native layer measure it.
  /// [signalled] marks an authoritative host low-storage signal - it bypasses
  /// the configured `thresholdBytes` gate. Returns bytes evicted.
  Future<int> checkStoragePressure({
    int deviceFreeBytes = -1,
    bool signalled = false,
  }) async {
    _checkDisposed();
    if (_useChannel) {
      return _channel!.checkStoragePressure(
        deviceFreeBytes: deviceFreeBytes,
        signalled: signalled,
      );
    }
    return _bindings!
        .checkStoragePressure(_native, deviceFreeBytes, signalled ? 1 : 0);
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
        cacheKey: e.cacheKey == nullptr ? '' : e.cacheKey.toDartString(),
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
        videoEvictionMode: e.videoEvictionMode == nullptr
            ? null
            : VideoShape.fromWire(e.videoEvictionMode.toDartString()),
        filename: e.filename == nullptr ? null : e.filename.toDartString(),
        tags: _tagsFromStruct(e),
        requestDefaults: _requestDefaultsFromStruct(e),
      );

  /// Decode the entry's tags from `mc_entry_t.tags_json`, which the C ABI has
  /// populated for every platform all along. Same tolerance as the headers
  /// decode below: a tag list that no longer parses costs the caller its tags,
  /// not the entry.
  List<String> _tagsFromStruct(McEntry e) {
    if (e.tagsJson == nullptr) return const [];
    try {
      final raw = jsonDecode(e.tagsJson.toDartString());
      if (raw is List) return raw.whereType<String>().toList(growable: false);
    } catch (err) {
      _log.debug(LogEvents.storageCorrupt, () => {
            LogFields.field: 'tags',
            LogFields.error: err,
          });
    }
    return const [];
  }

  /// Build a [RequestDefaults] from the persisted-defaults tail of the
  /// `mc_entry_t` struct returned by the FFI binding. Defensive about
  /// older native libraries: if the tail is uninitialised (`-1` /
  /// `nullptr`) we return an empty bucket - matching the behaviour the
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
      } catch (e) {
        // Persisted headers that no longer parse: the entry still refetches,
        // just without the auth/accept headers it was stored with.
        _log.debug(LogEvents.storageCorrupt, () => {
              LogFields.field: 'requestHeaders',
              LogFields.error: e,
            });
      }
    }
    final strategyType = e.strategy == nullptr ? '' : e.strategy.toDartString();
    final strategy =
        strategyType.isEmpty ? null : CacheStrategy.fromType(strategyType);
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
      version: e.version == nullptr ? null : e.version.toDartString(),
      headers: headers,
      retry: _retryFromJsonPtr(e.retryConfigJson),
      refetchable: e.refetchable != 0,
    );
  }

  /// Decode `mc_entry_t.retry_config_json`. Declared on [RequestDefaults] all
  /// along and never filled, because there was no decoder to fill it with.
  RetryConfig? _retryFromJsonPtr(Pointer<Utf8> ptr) {
    if (ptr == nullptr) return null;
    try {
      final raw = jsonDecode(ptr.toDartString());
      if (raw is Map) return RetryConfig.fromJson(Map<String, dynamic>.from(raw));
    } catch (err) {
      _log.debug(LogEvents.storageCorrupt, () => {
            LogFields.field: 'retry',
            LogFields.error: err,
          });
    }
    return null;
  }

  Future<CacheEntry?> getEntry(String cacheKey) async {
    _checkDisposed();
    if (_useChannel) return _channel!.getEntry(cacheKey);

    final b = _bindings!;
    final cacheKeyPtr = cacheKey.toNativeUtf8();
    final entryPtr = calloc<McEntry>(1);
    final found = b.getEntry(_native, cacheKeyPtr, entryPtr);
    calloc.free(cacheKeyPtr);

    if (found == 0) {
      calloc.free(entryPtr);
      return null;
    }
    final result = _entryFromStruct(entryPtr.ref);
    calloc.free(entryPtr);
    return result;
  }

  /// Lists the persisted chunks for a video entry keyed by [cacheKey]. Returns an
  /// empty list if the entry is not chunked or does not exist.
  Future<List<CacheEntry>> listChunks(String cacheKey) async {
    _checkDisposed();
    if (_useChannel) return _channel!.listChunks(cacheKey);
    final fn = _bindings!.listChunks;
    if (fn == null) {
      throw StateError(
          'mc_list_chunks is not available in the loaded native library');
    }
    // Video entries typically expose ≤ a few hundred chunks; 512 is a safe
    // upper bound that avoids a two-pass count+alloc.
    const maxEntries = 512;
    final cacheKeyPtr = cacheKey.toNativeUtf8();
    final entriesPtr = calloc<McEntry>(maxEntries);
    final actualCount = fn(_native, cacheKeyPtr, entriesPtr, maxEntries);
    calloc.free(cacheKeyPtr);

    final chunks = <CacheEntry>[];
    for (int i = 0; i < actualCount; i++) {
      chunks.add(_entryFromStruct(entriesPtr[i]));
    }
    calloc.free(entriesPtr);
    return chunks;
  }

  /// Change what unit an existing video [cacheKey] evicts by.
  ///
  /// Returns `false` when the entry cannot honour it: a video stored as one
  /// whole file has no chunks to reclaim, so [VideoShape.chunk] eviction is
  /// refused rather than silently recorded and never acted on. Decide the
  /// shape at stream time if you need chunk eviction.
  Future<bool> setVideoEvictionMode(String cacheKey, VideoShape mode) async {
    _checkDisposed();
    if (_useChannel) {
      return _channel!.setVideoEvictionMode(cacheKey, mode);
    }
    final fn = _bindings!.setVideoEvictionMode;
    if (fn == null) {
      throw StateError(
          'mc_set_video_eviction_mode is not available in the loaded native library');
    }
    final cacheKeyPtr = cacheKey.toNativeUtf8();
    final ok = fn(_native, cacheKeyPtr, _videoShapeAbi(mode));
    calloc.free(cacheKeyPtr);
    return ok != 0;
  }

  /// Reconcile the index against the disk.
  ///
  /// Stricter than the automatic pass the cache runs at launch, which only
  /// repairs accounting: here the caller has picked the moment, so a row whose
  /// bytes are gone is taken at face value and dropped.
  ///
  /// [removeOrphans] decides whether to also reclaim files no index entry
  /// claims. Omitted inherits [SyncConfig.removeOrphanedFiles], which is not
  /// the same as `false` - an app that configured deletion still gets it from a
  /// bare `sync()`.
  Future<SyncResult> sync({bool? removeOrphans}) async {
    _checkDisposed();
    if (_useChannel) return _channel!.sync(removeOrphans: removeOrphans);
    // The C ABI reads a negative argument as "use the configured policy".
    final r = _bindings!.sync(_native, removeOrphans == null ? -1 : (removeOrphans ? 1 : 0));
    return SyncResult(
      orphanedEntries: r.orphanedEntries,
      orphanedFiles: r.orphanedFiles,
      removedFiles: r.removedFiles,
      repairedEntries: r.repairedEntries,
    );
  }

  // ── Downloads ────────────────────────────────────────────────────────

  Future<void> enqueueDownload(
    String cacheKey,
    String url, {
    int fromBytes = -1,
    int toBytes = -1,
    DownloadPriority priority = DownloadPriority.normal,
  }) async {
    _checkDisposed();
    if (_useChannel) {
      return _channel!.enqueueDownload(cacheKey, url,
          fromBytes: fromBytes, toBytes: toBytes, priority: priority.value);
    }
    final cacheKeyPtr = cacheKey.toNativeUtf8();
    final urlPtr = url.toNativeUtf8();
    _bindings!.enqueueDownload(_native, cacheKeyPtr, urlPtr, fromBytes, toBytes, priority.value);
    calloc.free(cacheKeyPtr);
    calloc.free(urlPtr);
  }

  /// Stop the download for [cacheKey] outright. The transfer is aborted and its
  /// partial bytes discarded even if other `get()` calls were sharing it, and
  /// those callers get a cancelled result - this is an imperative statement about
  /// the download. [Handle.cancel] is the one that expresses a single
  /// caller's waning interest and leaves the download alone while others want it.
  Future<void> cancelDownload(String cacheKey) async {
    _checkDisposed();
    if (_useChannel) return _channel!.cancelDownload(cacheKey);
    final cacheKeyPtr = cacheKey.toNativeUtf8();
    _bindings!.cancelDownload(_native, cacheKeyPtr);
    calloc.free(cacheKeyPtr);
  }

  /// Withdraw one caller's interest, identified by the [requestId] its `get()`
  /// carried, stopping the download only if nobody else is waiting on it. Backs
  /// [Handle.cancel]; see [cancelDownload] for the unconditional form.
  Future<void> _cancelDownloadRequest(String cacheKey, int requestId) async {
    _checkDisposed();
    if (requestId == 0) return cancelDownload(cacheKey);
    if (_useChannel) {
      return _channel!.cancelDownload(cacheKey, requestId: requestId);
    }
    final fn = _bindings!.cancelDownloadRequest;
    // An older embedded library without the symbol keeps the pre-refcount
    // behaviour rather than failing the cancel outright.
    if (fn == null) return cancelDownload(cacheKey);
    final cacheKeyPtr = cacheKey.toNativeUtf8();
    fn(_native, cacheKeyPtr, requestId);
    calloc.free(cacheKeyPtr);
  }

  // ── Streaming ────────────────────────────────────────────────────────

  Future<StreamingSession> createStreamingSession(
    String cacheKey,
    String url, {
    StreamingSessionOptions? options,
  }) async {
    _checkDisposed();

    // No options bundle → narrow legacy path (default downloadMode + strategy).
    if (options == null) {
      const downloadMode = VideoDownloadMode.progressive;
      final cacheStrategy = _strategy;
      if (_useChannel) {
        final sessionHandle = await _channel!.createSession(cacheKey, url, downloadMode.value, cacheStrategy);
        return StreamingSession._channel(this, sessionHandle, cacheKey);
      }
      final cacheKeyPtr = cacheKey.toNativeUtf8();
      final urlPtr = url.toNativeUtf8();
      // A null strategy is the cache level, which is what `_strategy` holds.
      final session = _bindings!.createSession(_native, cacheKeyPtr, urlPtr, downloadMode.value, nullptr);
      calloc.free(cacheKeyPtr);
      calloc.free(urlPtr);
      return StreamingSession._native(this, session, cacheKey);
    }

    // Full per-request option bundle → first-class cache entry. Signed-URL
    // resolution runs in Dart (mirrors `get()`); the resolved URL is passed to
    // native.
    final opts = options;
    final downloadMode = opts.downloadMode;
    // A session has no entry to inherit from, so an unset strategy resolves to
    // the cache default here.
    final cacheStrategy = opts.strategy ?? _strategy;
    final resolver = opts.resolveSignedUrl ?? _configResolver;
    var fetchUrl = url;
    final resolvedCacheKey = opts.cacheKey ?? cacheKey;
    if (resolver != null) {
      final resolved = await resolver(resolvedCacheKey);
      if (resolved.url.isNotEmpty) fetchUrl = resolved.url;
    }
    final effectiveOpts = resolver != null || opts.strategy == null
        ? StreamingSessionOptions(
            strategy: cacheStrategy,
            ttl: opts.ttl,
            cacheKey: resolvedCacheKey,
            ignoreServerHeaders: opts.ignoreServerHeaders,
            tags: opts.tags,
            headers: opts.headers,
            pinned: opts.pinned,
            includeQueryString: opts.includeQueryString,
            retry: opts.retry,
            timeouts: opts.timeouts,
            maxInMemoryBodyBytes: opts.maxInMemoryBodyBytes,
            priority: opts.priority,
            downloadMode: opts.downloadMode,
            prefetchBytes: opts.prefetchBytes,
            prefetchSeconds: opts.prefetchSeconds,
            fetchAheadSeconds: opts.fetchAheadSeconds,
            videoStorageMode: opts.videoStorageMode,
            videoEvictionMode: opts.videoEvictionMode,
            chunkSizeBytes: opts.chunkSizeBytes,
          )
        : opts;

    if (_useChannel) {
      final sessionHandle = await _channel!.createSessionWithOptions(
        cacheKey, fetchUrl, downloadMode.value, cacheStrategy, effectiveOpts);
      return StreamingSession._channel(this, sessionHandle, cacheKey);
    }
    final session =
        _createSessionNative(cacheKey, fetchUrl, downloadMode.value, effectiveOpts);
    return StreamingSession._native(this, session, cacheKey);
  }

  /// `stream()` - the native counterpart of web `cache.stream()`. A thin,
  /// web-symmetric alias for [createStreamingSession]: creates a session
  /// (registering [cacheKey] as a first-class cache entry and auto-warming the head
  /// from `options.prefetchBytes`/`prefetchSeconds`) and returns its
  /// [StreamingSession] handle. For feed warming without keeping a session open,
  /// prefer [prefetchStream].
  Future<StreamingSession> stream(
    String cacheKey,
    String url, {
    StreamingSessionOptions? options,
  }) =>
      createStreamingSession(cacheKey, url, options: options);

  /// Feed-style stream prefetch - url-first: the cache key comes from
  /// `options.cacheKey` (falling back to the URL), matching `cache.get` and the
  /// JS core `cache.prefetchStream(url, options)`.
  Future<void> prefetchStream(
    String url, {
    StreamingSessionOptions? options,
  }) async {
    _checkDisposed();

    final opts = options ?? const StreamingSessionOptions();
    final resolver = opts.resolveSignedUrl ?? _configResolver;
    var fetchUrl = url;
    final cacheKey = opts.cacheKey ?? url;
    if (resolver != null) {
      final resolved = await resolver(cacheKey);
      if (resolved.url.isNotEmpty) fetchUrl = resolved.url;
    }
    final effectiveOpts = resolver != null || opts.strategy == null
        ? StreamingSessionOptions(
            strategy: opts.strategy ?? _strategy,
            ttl: opts.ttl,
            cacheKey: cacheKey,
            ignoreServerHeaders: opts.ignoreServerHeaders,
            tags: opts.tags,
            headers: opts.headers,
            pinned: opts.pinned,
            includeQueryString: opts.includeQueryString,
            retry: opts.retry,
            timeouts: opts.timeouts,
            maxInMemoryBodyBytes: opts.maxInMemoryBodyBytes,
            priority: opts.priority,
            downloadMode: opts.downloadMode,
            prefetchBytes: opts.prefetchBytes,
            prefetchSeconds: opts.prefetchSeconds,
            fetchAheadSeconds: opts.fetchAheadSeconds,
            videoStorageMode: opts.videoStorageMode,
            videoEvictionMode: opts.videoEvictionMode,
            chunkSizeBytes: opts.chunkSizeBytes,
            bitrate: opts.bitrate,
          )
        : opts;

    if (_useChannel) {
      await _channel!.prefetchStream(cacheKey, fetchUrl, effectiveOpts);
      return;
    }
    _prefetchStreamNative(cacheKey, fetchUrl, effectiveOpts);
  }

  Pointer<Void> _createSessionNative(String cacheKey, String url, int downloadMode,
      StreamingSessionOptions opts) {
    final b = _bindings!;
    final cacheKeyPtr = cacheKey.toNativeUtf8();
    final urlPtr = url.toNativeUtf8();
    try {
      // The strategy travels in the options, which win over the positional one.
      return _withMarshalledOpts(opts, (optsPtr) =>
          b.createSessionOpts(_native, cacheKeyPtr, urlPtr, downloadMode, nullptr, optsPtr));
    } finally {
      calloc.free(cacheKeyPtr);
      calloc.free(urlPtr);
    }
  }

  /// Detached feed-warm: registers the entry + warms the head
  /// (`options.prefetchBytes`/`prefetchSeconds`), then forgets it. Mirrors
  /// `_createSessionNative`'s option marshalling but calls `mc_prefetch_stream`
  /// and returns nothing.
  void _prefetchStreamNative(
      String cacheKey, String url, StreamingSessionOptions opts) {
    final b = _bindings!;
    final cacheKeyPtr = cacheKey.toNativeUtf8();
    final urlPtr = url.toNativeUtf8();
    // Adaptive (HLS/DASH) URLs warm the rendition the player's ABR cap selects -
    // parse `bitrate` to the native wire pair. No-op for progressive URLs.
    final bitrate = BitrateWire.parse(opts.bitrate);
    try {
      _withMarshalledOpts(opts, (optsPtr) {
        b.prefetchStream(_native, cacheKeyPtr, urlPtr, opts.prefetchBytes,
            opts.prefetchSeconds, optsPtr, bitrate.preference,
            bitrate.maxBitrate);
        return null;
      });
    } finally {
      calloc.free(cacheKeyPtr);
      calloc.free(urlPtr);
    }
  }

  /// Build a native `McGetOptions` from a Dart [StreamingSessionOptions],
  /// invoke [body], and free every allocation afterwards. Shared by the
  /// streaming-session and prefetch-stream FFI paths.
  T _withMarshalledOpts<T>(StreamingSessionOptions opts,
      T Function(Pointer<McGetOptions> optsPtr) body) {
    final optsPtr = calloc<McGetOptions>();

    // Callers resolve an unset strategy to the cache default before reaching
    // here, so the session always gets an explicit one.
    _setStrategy(optsPtr, opts.strategy ?? _strategy);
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
      optsPtr.ref.connectTimeoutMs = opts.timeouts?.connectMs ?? 0;
      optsPtr.ref.stallTimeoutMs = opts.timeouts?.stallMs ?? 0;
      optsPtr.ref.maxInMemoryBodyBytes = opts.maxInMemoryBodyBytes ?? 0;
      optsPtr.ref.priority = opts.priority.value;
      optsPtr.ref.prefetchBytes = opts.prefetchBytes;
      optsPtr.ref.prefetchSeconds = opts.prefetchSeconds;
      // Seconds - the C++ core converts to ms internally. Do NOT scale here.
      optsPtr.ref.fetchAheadSeconds = opts.fetchAheadSeconds;

      optsPtr.ref.videoStorageMode = _videoShapeAbi(opts.videoStorageMode);
      optsPtr.ref.videoEvictionMode = _videoShapeAbi(opts.videoEvictionMode);
      optsPtr.ref.chunkSizeBytes = opts.chunkSizeBytes;

      return body(optsPtr);
    } finally {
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
      _freeStrategy(optsPtr);
      calloc.free(optsPtr);
    }
  }

  Future<Uint8List> readBlocking(String cacheKey, int fromBytes, int toBytes) async {
    _checkDisposed();
    if (_useChannel) return _channel!.readBlocking(cacheKey, fromBytes, toBytes);

    final size = toBytes - fromBytes;
    if (size <= 0) return Uint8List(0);

    final cacheKeyPtr = cacheKey.toNativeUtf8();
    final buffer = calloc<Uint8>(size);
    final bytesRead = _bindings!.readBlocking(_native, cacheKeyPtr, fromBytes, toBytes, buffer, size);
    calloc.free(cacheKeyPtr);

    if (bytesRead <= 0) {
      calloc.free(buffer);
      // A negative count is a failed read; zero is a legitimate "nothing
      // there". Both return empty bytes, which a player reads as end-of-input,
      // so the distinction only survives if it is logged.
      if (bytesRead < 0) {
        _log.warn(LogEvents.storageReadFailed, () => {
              LogFields.cacheKey: cacheKey,
              LogFields.fromBytes: fromBytes,
              LogFields.rangeLength: size,
              LogFields.reason: 'native-read-failed',
            });
      }
      return Uint8List(0);
    }

    final result = Uint8List(bytesRead);
    result.setAll(0, buffer.asTypedList(bytesRead));
    calloc.free(buffer);
    return result;
  }

  Future<int> getTotalSize(String cacheKey) async {
    _checkDisposed();
    if (_useChannel) return _channel!.getTotalSize(cacheKey);
    final cacheKeyPtr = cacheKey.toNativeUtf8();
    final result = _bindings!.getTotalSize(_native, cacheKeyPtr);
    calloc.free(cacheKeyPtr);
    return result;
  }

  Future<List<ByteRange>> bufferedRanges(String cacheKey) async {
    _checkDisposed();
    if (_useChannel) return _channel!.bufferedRanges(cacheKey);

    const maxRanges = 256;
    final cacheKeyPtr = cacheKey.toNativeUtf8();
    final rangesPtr = calloc<Int64>(maxRanges * 2);
    final count = _bindings!.getBufferedRanges(_native, cacheKeyPtr, rangesPtr, maxRanges);
    calloc.free(cacheKeyPtr);

    final ranges = <ByteRange>[];
    for (int i = 0; i < count; i++) {
      ranges.add(ByteRange(fromBytes: rangesPtr[i * 2], toBytes: rangesPtr[i * 2 + 1]));
    }
    calloc.free(rangesPtr);
    return ranges;
  }

  // ── Composite / VideoMemberStore ───────────────────────────────────────

  /// "One cache entry, many parts" - id-addressed members + offset-addressed
  /// Layer-1 chunks under a single [parentCacheKey]. Mirrors the web
  /// `cache.composite(parentKey)` and the native SDKs' `CompositeEntry`.
  /// Control-plane verbs (`has`/`list`/`evict`, and warming via `get(range:)`)
  /// keep bytes native-side; bytes only cross the bridge on explicit
  /// `read`/`write`/`readChunk`/`writeChunk`.
  CompositeEntry composite(String parentCacheKey) => CompositeEntry._(this, parentCacheKey);

  /// Canonical (Phase 4) explicit-window adaptive warm on the **cache** - the
  /// member store is implicit (auto-created from [options], used, and closed
  /// internally), matching `cache.warmVideoSection(url, opts)` on the JS core
  /// and the other SDKs. Parses the manifest, selects the `bitrate` rendition,
  /// windows the segments to `[fromSeconds, toSeconds)` (omit to warm the whole video),
  /// and warms init/map + segments (+ HLS keys) - bytes never cross the bridge.
  /// To reuse a member store across sections/renditions, call
  /// [VideoMemberStore.warmSection] directly instead.
  Future<WarmSectionResult> warmVideoSection(String url,
      {WarmVideoSectionOptions options = const WarmVideoSectionOptions()}) async {
    _checkDisposed();
    final req = options.request;
    final store = await createVideoMemberStore(
      config: VideoMemberStoreConfig(
        strategy: req.strategy ?? _strategy,
        ttl: req.ttl,
        cacheKey: req.cacheKey,
        headers: req.headers,
        includeQueryString: req.includeQueryString ?? true,
        tags: req.tags,
        pinned: req.pinned,
        priority: req.priority,
        version: req.version,
        ignoreServerHeaders: req.ignoreServerHeaders,
        retry: req.retry,
        timeouts: req.timeouts,
        format: options.format,
      ),
    );
    try {
      return await store.warmSection(url,
          fromSeconds: options.fromSeconds, toSeconds: options.toSeconds, bitrate: options.bitrate);
    } finally {
      await store.close();
    }
  }

  /// Per-video member store ("one cache entry per video") - the control-plane
  /// for HLS/DASH section warming + offline. Borrows the cache's storage + HTTP
  /// client, so [VideoMemberStore.close] it BEFORE disposing this cache. The
  /// store inherits the cache-level signed-URL resolver (per-store resolvers
  /// are a documented follow-up on Flutter).
  Future<VideoMemberStore> createVideoMemberStore(
      {VideoMemberStoreConfig config = const VideoMemberStoreConfig()}) async {
    _checkDisposed();
    if (_useChannel) {
      final ptr = await _channel!.createVideoMemberStore(config);
      return VideoMemberStore.channel(this, ptr);
    }
    final b = _bindings!;
    final create = b.videoMemberCreate;
    if (create == null) {
      throw StateError(
          'VideoMemberStore requires a newer embedded libmediacache (composite C-API)');
    }
    final cfgPtr = calloc<McVideoMemberConfig>();
    final hk = config.headers.keys.toList();
    final hv = config.headers.values.toList();
    final hkPtrs = <Pointer<Utf8>>[];
    final hvPtrs = <Pointer<Utf8>>[];
    Pointer<Pointer<Utf8>> hkArr = nullptr;
    Pointer<Pointer<Utf8>> hvArr = nullptr;
    Pointer<Utf8> formatPtr = nullptr;
    final tagPtrs = <Pointer<Utf8>>[];
    Pointer<Pointer<Utf8>> tagArr = nullptr;
    Pointer<Utf8> credentialsPtr = nullptr;
    Pointer<Utf8> versionPtr = nullptr;
    Pointer<Utf8> retryJsonPtr = nullptr;
    Pointer<Utf8> cacheKeyPtr = nullptr;
    try {
      cfgPtr.ref.strategy = config.strategy.type.toNativeUtf8();
      cfgPtr.ref.manifestTtlSec = config.manifestTtl ?? -1;
      cfgPtr.ref.segmentTtlSec = config.segmentTtl ?? -1;
      cfgPtr.ref.keyTtlSec = config.keyTtl ?? -1;
      if (hk.isNotEmpty) {
        hkArr = calloc<Pointer<Utf8>>(hk.length);
        hvArr = calloc<Pointer<Utf8>>(hv.length);
        for (int i = 0; i < hk.length; i++) {
          final kp = hk[i].toNativeUtf8();
          final vp = hv[i].toNativeUtf8();
          hkPtrs.add(kp);
          hvPtrs.add(vp);
          hkArr[i] = kp;
          hvArr[i] = vp;
        }
      }
      cfgPtr.ref.headerKeys = hkArr;
      cfgPtr.ref.headerValues = hvArr;
      cfgPtr.ref.headerCount = hk.length;
      cfgPtr.ref.includeQueryString = config.includeQueryString ? 1 : 0;
      // Adaptive members are already separate objects at manifest sizes, so an
      // adaptive parent is always chunk-stored - the physical shape is not a
      // caller choice here, only the eviction unit and the chunk unit are.
      cfgPtr.ref.videoEvictionMode = _videoShapeAbi(config.videoEvictionMode);
      cfgPtr.ref.chunkSizeBytes = config.chunkSizeBytes;
      formatPtr = config.format == null ? nullptr : config.format!.toNativeUtf8();
      cfgPtr.ref.format = formatPtr;
      cfgPtr.ref.resolveSignedUrl = nullptr; // inherit cache-level resolver
      cfgPtr.ref.resolveSignedUrlCtx = nullptr;
      // Parent-entry request defaults. `null` is the only absent value, and it
      // is the only one that becomes the `-1` sentinel: a `> 0` test also sent
      // `0` there, which reads as "no TTL set, use server headers" rather than
      // the "expire immediately" the caller asked for.
      cfgPtr.ref.ttlSec = config.ttl ?? -1;
      final tags = config.tags;
      if (tags.isNotEmpty) {
        tagArr = calloc<Pointer<Utf8>>(tags.length);
        for (int i = 0; i < tags.length; i++) {
          final tp = tags[i].toNativeUtf8();
          tagPtrs.add(tp);
          tagArr[i] = tp;
        }
      }
      cfgPtr.ref.tags = tagArr;
      cfgPtr.ref.tagCount = tags.length;
      cfgPtr.ref.pinned = config.pinned ? 1 : 0;
      cfgPtr.ref.priority = config.priority?.value ?? -1;
      cfgPtr.ref.prioritySet = config.priority != null ? 1 : 0;
      credentialsPtr =
          config.credentials == null ? nullptr : config.credentials!.toNativeUtf8();
      cfgPtr.ref.credentials = credentialsPtr;
      versionPtr =
          config.version == null ? nullptr : config.version!.toNativeUtf8();
      cfgPtr.ref.version = versionPtr;
      cfgPtr.ref.ignoreServerHeaders =
          config.ignoreServerHeaders == true ? 1 : -1;
      retryJsonPtr = config.retry == null
          ? nullptr
          : jsonEncode(config.retry!.toJson()).toNativeUtf8();
      cfgPtr.ref.retryConfigJson = retryJsonPtr;
      cfgPtr.ref.connectTimeoutMs = config.timeouts?.connectMs ?? 0;
      cfgPtr.ref.stallTimeoutMs = config.timeouts?.stallMs ?? 0;
      cacheKeyPtr = (config.cacheKey == null || config.cacheKey!.isEmpty)
          ? nullptr
          : config.cacheKey!.toNativeUtf8();
      cfgPtr.ref.cacheKey = cacheKeyPtr;
      final vms = create(_native, cfgPtr);
      return VideoMemberStore.native(this, vms);
    } finally {
      for (final p in hkPtrs) calloc.free(p);
      for (final p in hvPtrs) calloc.free(p);
      for (final p in tagPtrs) calloc.free(p);
      if (hkArr != nullptr) calloc.free(hkArr);
      if (hvArr != nullptr) calloc.free(hvArr);
      if (tagArr != nullptr) calloc.free(tagArr);
      if (formatPtr != nullptr) calloc.free(formatPtr);
      if (credentialsPtr != nullptr) calloc.free(credentialsPtr);
      if (versionPtr != nullptr) calloc.free(versionPtr);
      if (retryJsonPtr != nullptr) calloc.free(retryJsonPtr);
      if (cacheKeyPtr != nullptr) calloc.free(cacheKeyPtr);
      if (cfgPtr.ref.strategy != nullptr) calloc.free(cfgPtr.ref.strategy);
      calloc.free(cfgPtr);
    }
  }

  MediaCacheBindings get _b {
    final b = _bindings;
    if (b == null) throw StateError('FFI bindings unavailable');
    return b;
  }

  StateError _needsNewerLib() => StateError(
      'composite/VideoMemberStore requires a newer embedded libmediacache (composite C-API)');

  // ── Composite: Layer-2 members ─────────────────────────────────────────

  Future<void> compositeWriteMember(
      String parentCacheKey, String memberId, Uint8List data, int ttlSec) async {
    _checkDisposed();
    if (_useChannel) {
      return _channel!.compositeWriteMember(parentCacheKey, memberId, data, ttlSec);
    }
    final fn = _b.compositeWriteMember ?? (throw _needsNewerLib());
    final pk = parentCacheKey.toNativeUtf8();
    final mid = memberId.toNativeUtf8();
    final buf = calloc<Uint8>(data.isEmpty ? 1 : data.length);
    if (data.isNotEmpty) buf.asTypedList(data.length).setAll(0, data);
    fn(_native, pk, mid, buf, data.length, ttlSec);
    calloc.free(buf);
    calloc.free(mid);
    calloc.free(pk);
  }

  Future<Uint8List?> compositeReadMember(
      String parentCacheKey, String memberId) async {
    _checkDisposed();
    if (_useChannel) return _channel!.compositeReadMember(parentCacheKey, memberId);
    final fn = _b.compositeReadMember ?? (throw _needsNewerLib());
    // The C-API read_member returns bytes-copied (not full length), so size the
    // buffer from the member's recorded length via the listing.
    final members = await compositeListMembers(parentCacheKey);
    final info = members.where((m) => m.id == memberId).cast<CompositeMemberInfo?>().firstWhere(
        (m) => true,
        orElse: () => null);
    if (info == null || !info.present) return null;
    final pk = parentCacheKey.toNativeUtf8();
    final mid = memberId.toNativeUtf8();
    final cap = info.length <= 0 ? 1 : info.length;
    final buf = calloc<Uint8>(cap);
    final n = fn(_native, pk, mid, buf, cap);
    calloc.free(mid);
    calloc.free(pk);
    if (n < 0) {
      calloc.free(buf);
      return null;
    }
    final out = Uint8List(n)..setAll(0, buf.asTypedList(n));
    calloc.free(buf);
    return out;
  }

  Future<bool> compositeHasMember(String parentCacheKey, String memberId) async {
    _checkDisposed();
    if (_useChannel) return _channel!.compositeHasMember(parentCacheKey, memberId);
    final fn = _b.compositeHasMember ?? (throw _needsNewerLib());
    final pk = parentCacheKey.toNativeUtf8();
    final mid = memberId.toNativeUtf8();
    final r = fn(_native, pk, mid);
    calloc.free(mid);
    calloc.free(pk);
    return r != 0;
  }

  Future<List<CompositeMemberInfo>> compositeListMembers(String parentCacheKey) async {
    _checkDisposed();
    if (_useChannel) return _channel!.compositeListMembers(parentCacheKey);
    final fn = _b.compositeListMembers ?? (throw _needsNewerLib());
    const maxMembers = 4096;
    final pk = parentCacheKey.toNativeUtf8();
    final out = calloc<McMember>(maxMembers);
    final count = fn(_native, pk, out, maxMembers);
    final list = <CompositeMemberInfo>[];
    for (int i = 0; i < count; i++) {
      final m = out[i];
      list.add(CompositeMemberInfo(
        id: m.id == nullptr ? '' : m.id.toDartString(),
        offset: m.offset,
        length: m.len,
        present: m.present != 0,
      ));
    }
    calloc.free(out);
    calloc.free(pk);
    return list;
  }

  Future<void> compositeEvictMember(String parentCacheKey, String memberId) async {
    _checkDisposed();
    if (_useChannel) return _channel!.compositeEvictMember(parentCacheKey, memberId);
    final fn = _b.compositeEvictMember ?? (throw _needsNewerLib());
    final pk = parentCacheKey.toNativeUtf8();
    final mid = memberId.toNativeUtf8();
    fn(_native, pk, mid);
    calloc.free(mid);
    calloc.free(pk);
  }

  // ── Composite: Layer-1 offset chunks ───────────────────────────────────

  Future<void> compositeWriteChunk(
      String cacheKey, int offset, Uint8List data) async {
    _checkDisposed();
    if (_useChannel) return _channel!.compositeWriteChunk(cacheKey, offset, data);
    final fn = _b.compositeWriteChunk ?? (throw _needsNewerLib());
    final kp = cacheKey.toNativeUtf8();
    final buf = calloc<Uint8>(data.isEmpty ? 1 : data.length);
    if (data.isNotEmpty) buf.asTypedList(data.length).setAll(0, data);
    fn(_native, kp, offset, buf, data.length);
    calloc.free(buf);
    calloc.free(kp);
  }

  Future<Uint8List?> compositeReadChunk(
      String cacheKey, int offset, int length) async {
    _checkDisposed();
    if (_useChannel) return _channel!.compositeReadChunk(cacheKey, offset, length);
    final fn = _b.compositeReadChunk ?? (throw _needsNewerLib());
    if (length <= 0) return Uint8List(0);
    final kp = cacheKey.toNativeUtf8();
    final buf = calloc<Uint8>(length);
    final n = fn(_native, kp, offset, length, buf, length);
    calloc.free(kp);
    if (n < 0) {
      calloc.free(buf);
      return null;
    }
    final out = Uint8List(n)..setAll(0, buf.asTypedList(n));
    calloc.free(buf);
    return out;
  }

  Future<List<ByteRange>> compositeRanges(String cacheKey) async {
    _checkDisposed();
    if (_useChannel) return _channel!.compositeRanges(cacheKey);
    final fn = _b.compositeGetRanges ?? (throw _needsNewerLib());
    const maxRanges = 256;
    final kp = cacheKey.toNativeUtf8();
    final rangesPtr = calloc<Int64>(maxRanges * 2);
    final count = fn(_native, kp, rangesPtr, maxRanges);
    final ranges = <ByteRange>[];
    for (int i = 0; i < count; i++) {
      ranges.add(ByteRange(fromBytes: rangesPtr[i * 2], toBytes: rangesPtr[i * 2 + 1]));
    }
    calloc.free(rangesPtr);
    calloc.free(kp);
    return ranges;
  }

  Future<void> compositeEvictChunk(String cacheKey, int offset, int length) async {
    _checkDisposed();
    if (_useChannel) return _channel!.compositeEvictChunk(cacheKey, offset, length);
    final fn = _b.compositeEvictChunk ?? (throw _needsNewerLib());
    final kp = cacheKey.toNativeUtf8();
    fn(_native, kp, offset, length);
    calloc.free(kp);
  }

  // ── VideoMemberStore internal ops (handle = channel storePtr or FFI addr) ──

  Future<void> vmsNote(int handle, String url, bool isManifest) async {
    if (_useChannel) return _channel!.videoMemberNote(handle, url, isManifest);
    final fn = _b.videoMemberNote ?? (throw _needsNewerLib());
    final up = url.toNativeUtf8();
    fn(Pointer.fromAddress(handle), up, isManifest ? 1 : 0);
    calloc.free(up);
  }

  Future<String> vmsParentCacheKey(int handle) async {
    if (_useChannel) return _channel!.videoMemberParentCacheKey(handle);
    final fn = _b.videoMemberParentCacheKey ?? (throw _needsNewerLib());
    return _ffiReadString((buf, cap) => fn(Pointer.fromAddress(handle), buf, cap));
  }

  Future<String> vmsId(int handle, String url, int fromBytes, int toBytes) async {
    if (_useChannel) return _channel!.videoMemberId(handle, url, fromBytes, toBytes);
    final fn = _b.videoMemberId ?? (throw _needsNewerLib());
    final up = url.toNativeUtf8();
    final s = _ffiReadString(
        (buf, cap) => fn(Pointer.fromAddress(handle), up, fromBytes, toBytes, buf, cap));
    calloc.free(up);
    return s;
  }

  Future<Uint8List?> vmsRead(int handle, String url, int fromBytes, int toBytes) async {
    if (_useChannel) return _channel!.videoMemberRead(handle, url, fromBytes, toBytes);
    final fn = _b.videoMemberRead ?? (throw _needsNewerLib());
    final up = url.toNativeUtf8();
    final out = _ffiReadBytes(
        (buf, cap) => fn(Pointer.fromAddress(handle), up, fromBytes, toBytes, buf, cap));
    calloc.free(up);
    return out;
  }

  Future<void> vmsWrite(int handle, String url, Uint8List data, int kind,
      int fromBytes, int toBytes) async {
    if (_useChannel) {
      return _channel!.videoMemberWrite(handle, url, data, kind, fromBytes, toBytes);
    }
    final fn = _b.videoMemberWrite ?? (throw _needsNewerLib());
    final up = url.toNativeUtf8();
    final buf = calloc<Uint8>(data.isEmpty ? 1 : data.length);
    if (data.isNotEmpty) buf.asTypedList(data.length).setAll(0, data);
    fn(Pointer.fromAddress(handle), up, buf, data.length, kind, fromBytes, toBytes);
    calloc.free(buf);
    calloc.free(up);
  }

  Future<Uint8List> vmsFetchThrough(
      int handle, String url, int kind, int fromBytes, int toBytes) async {
    if (_useChannel) {
      final r = await _channel!.videoMemberFetchThrough(handle, url, kind, fromBytes, toBytes);
      if (r == null) {
        throw VideoMemberException(
            'fetchThrough failed for "$url" (cache-only miss or network error)');
      }
      return r;
    }
    final fn = _b.videoMemberFetchThrough ?? (throw _needsNewerLib());
    final readFn = _b.videoMemberRead;
    final up = url.toNativeUtf8();
    try {
      int cap = 256 * 1024;
      Pointer<Uint8> buf = calloc<Uint8>(cap);
      int full = fn(Pointer.fromAddress(handle), up, kind, fromBytes, toBytes, buf, cap);
      if (full < 0) {
        calloc.free(buf);
        throw VideoMemberException(
            'fetchThrough failed for "$url" (cache-only miss or network error)');
      }
      if (full > cap && readFn != null) {
        // Already cached by the fetch - re-read (no second network fetch).
        calloc.free(buf);
        cap = full;
        buf = calloc<Uint8>(cap);
        full = readFn(Pointer.fromAddress(handle), up, fromBytes, toBytes, buf, cap);
      }
      final n = full < cap ? full : cap;
      final out = Uint8List(n)..setAll(0, buf.asTypedList(n));
      calloc.free(buf);
      return out;
    } finally {
      calloc.free(up);
    }
  }

  Future<String> vmsSignUrl(int handle, String url, bool forceRefresh) async {
    if (_useChannel) return _channel!.videoMemberSignUrl(handle, url, forceRefresh);
    final fn = _b.videoMemberSignUrl ?? (throw _needsNewerLib());
    final up = url.toNativeUtf8();
    final s = _ffiReadString(
        (buf, cap) => fn(Pointer.fromAddress(handle), up, forceRefresh ? 1 : 0, buf, cap));
    calloc.free(up);
    return s.isEmpty ? url : s;
  }

  Future<void> vmsInvalidateSignedUrl(int handle, String url) async {
    if (_useChannel) return _channel!.videoMemberInvalidateSignedUrl(handle, url);
    final fn = _b.videoMemberInvalidateSignedUrl ?? (throw _needsNewerLib());
    final up = url.toNativeUtf8();
    fn(Pointer.fromAddress(handle), up);
    calloc.free(up);
  }

  Future<void> vmsDestroy(int handle) async {
    if (_useChannel) return _channel!.destroyVideoMemberStore(handle);
    final fn = _b.videoMemberDestroy ?? (throw _needsNewerLib());
    fn(Pointer.fromAddress(handle));
  }

  Future<WarmSectionResult> vmsWarmSection(int handle, String url,
      double fromSeconds, double toSeconds, BitrateWire wire) async {
    if (_useChannel) {
      return _channel!.warmVideoSection(handle, url, fromSeconds, toSeconds, wire);
    }
    final fn = _b.warmVideoSection ?? (throw _needsNewerLib());
    final up = url.toNativeUtf8();
    final outW = calloc<Int32>();
    final outF = calloc<Int32>();
    try {
      final rc = fn(_native, Pointer.fromAddress(handle), up, fromSeconds, toSeconds,
          wire.preference, wire.maxBitrate, outW, outF);
      if (rc != 0) return const WarmSectionResult(0, 0);
      return WarmSectionResult(outW.value, outF.value);
    } finally {
      calloc.free(up);
      calloc.free(outW);
      calloc.free(outF);
    }
  }

  /// snprintf-style FFI string read: call [fn(buffer, cap)] which returns the
  /// full length excl. NUL; grow + retry once if truncated.
  String _ffiReadString(int Function(Pointer<Utf8> buf, int cap) fn) {
    int cap = 1024;
    Pointer<Uint8> raw = calloc<Uint8>(cap);
    int full = fn(raw.cast<Utf8>(), cap);
    if (full >= cap) {
      calloc.free(raw);
      cap = full + 1;
      raw = calloc<Uint8>(cap);
      full = fn(raw.cast<Utf8>(), cap);
    }
    final s = full <= 0 ? '' : raw.cast<Utf8>().toDartString();
    calloc.free(raw);
    return s;
  }

  /// FFI byte read where [fn(buffer, cap)] returns the FULL byte length
  /// (copying up to cap), or < 0 on miss. Grows + retries once if truncated.
  Uint8List? _ffiReadBytes(int Function(Pointer<Uint8> buf, int cap) fn) {
    int cap = 256 * 1024;
    Pointer<Uint8> buf = calloc<Uint8>(cap);
    int full = fn(buf, cap);
    if (full < 0) {
      calloc.free(buf);
      return null;
    }
    if (full > cap) {
      calloc.free(buf);
      cap = full;
      buf = calloc<Uint8>(cap);
      full = fn(buf, cap);
    }
    final n = full < cap ? full : cap;
    final out = Uint8List(n)..setAll(0, buf.asTypedList(n));
    calloc.free(buf);
    return out;
  }

  // ── Events ───────────────────────────────────────────────────────────

  Stream<CacheEvent> eventStream({
    Duration interval = const Duration(milliseconds: 750),
  }) {
    _checkDisposed();

    // On Android/iOS we have a real native EventChannel that surfaces every
    // EventType the C++ core emits.
    if (_useChannel) {
      return _channel!.events();
    }

    // Desktop FFI: real push for every EventType via the owned-delivery C ABI
    // bridge (`mc_on_event_owned` + `NativeCallable.listener`). This replaces
    // the old metrics-delta poll, which could only reconstruct hit/miss/error
    // (empty keys) and never `cacheProgress`/`entryRevalidated`. We only keep
    // the poll as a fallback for an embedded libmediacache that predates the
    // owned-event symbols.
    final b = _bindings!;
    final onOwned = b.onEventOwned;
    final free = b.eventFree;

    if (onOwned == null || free == null) {
      late StreamController<CacheEvent> pollController;
      pollController = StreamController<CacheEvent>.broadcast(
        onListen: () => _startEventPolling(interval, pollController),
      );
      return pollController.stream;
    }

    final ids = <int>[];
    NativeCallable<McEventCallbackNative>? callback;
    late StreamController<CacheEvent> controller;

    // Invoked on the isolate event loop for every core event. `ev` is a
    // heap-owned, deep-copied `mc_event_t` (see mc_on_event_owned) - copy the
    // fields out, then hand it back with `mc_event_free`. Freeing in the
    // callback (not before) is the required NativeCallable.listener contract.
    void onNative(Pointer<McEvent> ev, Pointer<Void> _) {
      try {
        if (ev == nullptr) return;
        final e = ev.ref;
        final typeIdx = e.eventType;
        if (!controller.isClosed &&
            typeIdx >= 0 &&
            typeIdx < EventType.values.length) {
          controller.add(CacheEvent(
            type: EventType.values[typeIdx],
            cacheKey: e.cacheKey == nullptr ? '' : e.cacheKey.toDartString(),
            sizeBytes: e.sizeBytes,
            percent: e.percent,
            bytesReceived: e.bytesReceived,
            totalBytes: e.totalBytes,
            reason: e.reason == nullptr ? null : e.reason.toDartString(),
            httpStatus: e.httpStatus,
            consecutiveFailures: e.consecutiveFailures,
            suppressUntil: e.suppressUntil,
          ));
        }
      } finally {
        if (ev != nullptr) free(ev);
      }
    }

    controller = StreamController<CacheEvent>.broadcast(
      onListen: () {
        if (_disposed) return;
        final cb = NativeCallable<McEventCallbackNative>.listener(onNative);
        callback = cb;
        _eventCallbacks.add(cb);
        // Register one owned subscription per EventType so desktop receives the
        // full taxonomy (mirrors the mobile channel's per-type registration).
        for (final t in EventType.values) {
          if (_disposed) break;
          final id = onOwned(_native, t.value, cb.nativeFunction, nullptr);
          if (id > 0) ids.add(id);
        }
      },
      onCancel: () {
        // Detach native listeners BEFORE closing the callback: after close(),
        // any native invocation of nativeFunction is undefined behavior.
        if (!_disposed) {
          for (final id in ids) {
            b.removeEvent(_native, id);
          }
        }
        ids.clear();
        final cb = callback;
        if (cb != null) {
          _eventCallbacks.remove(cb);
          cb.close();
          callback = null;
        }
      },
    );

    return controller.stream;
  }

  /// Push subscription for **cache** progress on a streamed/cached [cacheKey],
  /// enriched with the cached byte [ranges]. Built on the first-class,
  /// emit-side-coalesced core [EventType.cacheProgress] event (no client
  /// polling): the core pushes cachedBytes (`bytesReceived`) + totalSize
  /// (`totalBytes`) as streamed bytes land, coalesced per key by
  /// `progressIntervalMs`. Each event pulls the current [ranges] (bounded by the
  /// coalescer) so a "bring-your-own player" app can drive a buffer bar. Mirrors
  /// the web `cacheProgress` event shape.
  ///
  /// Works on every platform: mobile via the EventChannel, desktop via the
  /// `mc_on_event_owned` FFI push bridge (both deliver [EventType.cacheProgress]
  /// as a real, coalesced core event - no polling).
  Stream<CacheProgress> cacheProgressStream(
    String cacheKey, {
    Duration interval = const Duration(milliseconds: 250),
  }) {
    _checkDisposed();
    return eventStream(interval: interval)
        .where((e) => e.type == EventType.cacheProgress && e.cacheKey == cacheKey)
        .asyncMap<CacheProgress>((e) async {
          // CacheProgress payload: bytesReceived = cachedBytes,
          // totalBytes = totalSize (0 = unknown → fall back to the entry).
          final cached = e.bytesReceived;
          final total = e.totalBytes > 0 ? e.totalBytes : await getTotalSize(cacheKey);
          // Mobile plugins ride the merged ranges on the payload; only the
          // desktop FFI push path (which can't cheaply attach the full array
          // to the C ABI event) falls back to a lazy round-trip.
          final ranges = e.ranges ?? await bufferedRanges(cacheKey);
          return CacheProgress(
            cacheKey: cacheKey,
            cachedBytes: cached,
            totalSize: total,
            percent: total > 0 ? (cached / total) * 100.0 : 0.0,
            ranges: ranges,
          );
        });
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
  /// Reactive re-emission works on every platform: `entryRevalidated` (and all
  /// other events) arrive via the EventChannel on mobile and via the
  /// `mc_on_event_owned` FFI push bridge on desktop.
  Stream<CachedMediaState> watch(String url, {GetOptions? options}) {
    _checkDisposed();
    return buildWatchStream(
      url: url,
      initialOpts: options ?? const GetOptions(),
      getFn: (u, o) => get(u, options: o),
      getEntryFn: getEntry,
      eventStreamFn: eventStream,
      log: _log,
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
            type: EventType.cacheHit, cacheKey: '', sizeBytes: 0, percent: 0,
          ));
        }
        if (m.cacheMisses > p.cacheMisses) {
          controller.add(CacheEvent(
            type: EventType.cacheMiss, cacheKey: '',
            sizeBytes: m.totalBytesDownloaded - p.totalBytesDownloaded, percent: 0,
          ));
        }
        if (m.totalErrors > p.totalErrors) {
          controller.add(CacheEvent(
            type: EventType.error, cacheKey: '', sizeBytes: 0, percent: 0,
          ));
        }
        prev = m;
      });
    }();
  }
}

/// [MediaCacheCookies] over the platform channel - see that class for why
/// Flutter is the only SDK that needs one.
class _ChannelCookies extends MediaCacheCookies {
  _ChannelCookies(this._cache);

  final MediaCache _cache;

  @override
  bool get available =>
      MediaCache._useChannel && _cache._cookiesEnabled && !_cache._disposed;

  @override
  Future<String?> load(Uri url) async {
    _requireAvailable();
    final header = await _cache._channel!.cookiesLoad(url.toString());
    return header.isEmpty ? null : header;
  }

  @override
  Future<void> store(Uri url, List<String> setCookieHeaders) async {
    if (setCookieHeaders.isEmpty) return;
    _requireAvailable();
    await _cache._channel!.cookiesStore(url.toString(), setCookieHeaders);
  }

  /// Refusing beats no-oping: a silently dropped session is indistinguishable
  /// from an origin that rejected it, and the two are fixed very differently.
  void _requireAvailable() {
    if (_cache._disposed) {
      throw StateError('MediaCache has been disposed');
    }
    if (!MediaCache._useChannel) {
      throw CookieSharingUnavailableError(
        'Cookie sharing is available on Android and iOS only. The desktop '
        'build reaches the network through curl, which has no cookie store in '
        "common with the app's HTTP client. Pass a Cookie header on the "
        'request instead: get(url, options: GetOptions(headers: {...})).',
      );
    }
    if (!_cache._cookiesEnabled) {
      throw CookieSharingUnavailableError(
        'This cache was created with cookies: false, so it takes no part in '
        "the app's cookie store - including through this API. Create it with "
        'cookies: true, or pass a Cookie header per request.',
      );
    }
  }
}

/// Wraps a native streaming session.
class StreamingSession {
  final MediaCache _cache;
  final Pointer<Void>? _session; // FFI (desktop)
  final int _sessionHandle; // MethodChannel (Android/iOS)
  final String cacheKey;
  bool _destroyed = false;

  StreamingSession._native(this._cache, this._session, this.cacheKey) : _sessionHandle = 0;

  StreamingSession._channel(this._cache, this._sessionHandle, this.cacheKey) : _session = null;

  Future<void> requestRange(int fromBytes, int toBytes) async {
    if (_destroyed) return;
    if (MediaCache._useChannel) {
      await _cache._channel!.requestRange(_sessionHandle, fromBytes, toBytes);
    } else {
      MediaCache._bindings!.requestRange(_session!, fromBytes, toBytes);
    }
  }

  /// Reads what this session streams, waiting for the bytes to land. A
  /// network-only session's bytes live only in its memory buffer, so they
  /// are read here and never by [MediaCache.readBlocking] on the key.
  Future<Uint8List> read(int fromBytes, int toBytes) async {
    if (_destroyed) return Uint8List(0);
    _cache._checkDisposed();
    if (MediaCache._useChannel) {
      return _cache._channel!.sessionReadBlocking(_sessionHandle, fromBytes, toBytes);
    }
    final size = toBytes - fromBytes;
    if (size <= 0) return Uint8List(0);
    final buffer = calloc<Uint8>(size);
    try {
      final bytesRead = MediaCache._bindings!.sessionReadBlocking(
          _cache._native, _session!, fromBytes, toBytes, buffer, size);
      if (bytesRead <= 0) return Uint8List(0);
      return Uint8List.fromList(buffer.asTypedList(bytesRead));
    } finally {
      calloc.free(buffer);
    }
  }

  /// The resource size this session knows, -1 while unknown.
  Future<int> totalSize() async {
    if (_destroyed) return -1;
    if (MediaCache._useChannel) {
      return _cache._channel!.sessionTotalSize(_sessionHandle);
    }
    return MediaCache._bindings!.sessionTotalSize(_session!);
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
    return _cache.bufferedRanges(cacheKey);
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

/// Terminal events that conclude a handle's request lifecycle.
/// Per-handle subscribers registered through [Handle.on] are
/// torn down right after one of these fires so short-lived handles
/// don't leak listeners on the cache-level event stream.
const _terminalEvents = <EventType>{
  EventType.downloadCompleted,
  EventType.downloadFailed,
  EventType.downloadCancelled,
};

/// Wrap a user listener with throttling rules. Mirrors
/// `makeThrottled` in the canonical JS package and the
/// equivalent on Swift / Kotlin / RN - same leading/trailing
/// semantics, same ORed gates, same terminal-event bypass. The
/// implementation is intentionally a verbatim port so cross-platform
/// tests for handle throttling compare snapshot-for-snapshot.
void Function(CacheEvent) _makeThrottled(
  void Function(CacheEvent) listener,
  SubscribeOptions? opts,
) {
  final everyMs = opts?.everyMs ?? 0;
  final deltaPercent = opts?.deltaPercent ?? 0;
  final deltaBytes = opts?.deltaBytes ?? 0;
  final leading = opts?.leading ?? true;
  final trailing = opts?.trailing ?? true;

  if (everyMs <= 0 && deltaPercent <= 0 && deltaBytes <= 0) return listener;

  var lastAt = 0;
  var lastPercent = double.negativeInfinity;
  var lastBytes = -1 << 53; // close to -Infinity for ints
  var firstSeen = false;

  return (CacheEvent event) {
    if (trailing && _terminalEvents.contains(event.type)) {
      listener(event);
      return;
    }

    final now = DateTime.now().millisecondsSinceEpoch;
    if (!firstSeen) {
      firstSeen = true;
      if (leading) {
        lastAt = now;
        if (event.type == EventType.downloadProgress) {
          lastPercent = event.percent;
          lastBytes = event.bytesReceived;
        }
        listener(event);
        return;
      }
    }

    var allow = false;
    if (everyMs > 0 && now - lastAt >= everyMs) allow = true;
    if (!allow && event.type == EventType.downloadProgress) {
      final pct = event.percent;
      final bytes = event.bytesReceived;
      if (deltaPercent > 0 && pct - lastPercent >= deltaPercent) allow = true;
      if (deltaBytes > 0 && bytes - lastBytes >= deltaBytes) allow = true;
    }
    if (!allow) return;

    lastAt = now;
    if (event.type == EventType.downloadProgress) {
      lastPercent = event.percent;
      lastBytes = event.bytesReceived;
    }
    listener(event);
  };
}

/// Awaitable + observable handle returned by `MediaCache.getLive(url)`.
///
/// Implements `Future<CachedMedia?>` (via [asFuture]) so callers can
/// `await handle.asFuture` for the resolved entry; richer consumers
/// use [on] / [once] / [onChange] / [cancel] / [setPriority] / [state]
/// for live observation.
///
/// Mirrors the canonical `Handle` shape from the JS package
/// (`packages/media-cache/src/handle.ts`) and its Swift /
/// Kotlin / RN twins - same field names, same defaults, same
/// terminal-event teardown rules so cross-platform tests can compare
/// without translation.
class Handle {
  /// Original URL passed to `cache.get(...)`. Useful for logging and
  /// for the rare consumer that wants to differentiate between two
  /// handles whose `cacheKey` collapsed to the same canonical form.
  final String url;

  /// Resolved cache key. Used by [on] / [once] to filter cache-level
  /// events down to this handle's request. Resolved synchronously from
  /// `(url, options)` via [MediaCache.cacheKey]; the channel-side
  /// `resolveCacheKey` round-trip is reserved for the rare case where
  /// the JS-side rules disagree with the C++ engine (e.g. exotic URL
  /// normalisation). For the common case the synchronous path is
  /// sufficient and avoids one bridge hop per `get()` call.
  final String cacheKey;

  // Internal - the cache instance that produced this handle. Stored as a
  // Dynamic ref to avoid a circular import from media_cache_io.dart.
  final MediaCache _cache;
  final Future<CachedMedia?> _future;

  HandleState _state = const HandleState(
    status: HandleStatus.downloading,
    loading: true,
    version: 0,
  );
  final StreamController<HandleState> _controller =
      StreamController<HandleState>.broadcast();
  bool _cancelled = false;
  bool _disposed = false;

  /// Identity of this handle's fetch, used by [cancel] so that withdrawing one
  /// handle does not abort a download that sibling handles on the same key are
  /// still waiting for. `0` for subscribe-only handles, which own no fetch.
  final int _requestId;

  Handle._({
    required MediaCache cache,
    required this.url,
    required this.cacheKey,
    required Future<CachedMedia?> future,
    int requestId = 0,
  })  : _cache = cache,
        _requestId = requestId,
        _future = future {
    _emit(_state);

    // No event subscription here. The initial state already reports
    // `downloading`, and every later transition comes off `_future` settling,
    // so a handle costs nothing to hold. This used to listen to the *whole*
    // cache event stream - every type, every key - purely to keep
    // `bytesReceived` on the state fresh, which satisfied the core's
    // subscriber gate for `downloadProgress` on every handle ever created.
    // The byte counts are gone from `HandleState` (as on the JS core and
    // Swift); progress is an explicit `on()` subscription now.
    _future.then((result) {
      if (_cancelled) return;
      if (result == null) {
        // `null` is a SOFT miss only (e.g. an unresolvable seconds-range
        // window) - hard failures, including cache-only misses, reject with
        // the real native error and land in `onError` below. Mirrors the web
        // core's handle null path (settles idle, no synthetic error).
        _setState(_state.copyWith(
          status: HandleStatus.idle,
          loading: false,
        ));
      } else {
        _setState(_state.copyWith(
          src: rawSrcOf(result),
          status: HandleStatus.cached,
          loading: false,
          entry: result,
        ));
      }
    }, onError: (Object err) {
      if (_cancelled) return;
      _setState(_state.copyWith(
        status: HandleStatus.error,
        loading: false,
        error: err.toString(),
      ));
    });
  }

  // ─── Awaitable surface ────────────────────────────────────────────────

  /// Resolves with the [CachedMedia] entry once the download finishes
  /// (or `null` for a `cache-only` miss). Errors propagate through
  /// the future. This is the canonical "I just want the bytes / src"
  /// path - equivalent to `await cache.get(url)` on every other
  /// platform.
  Future<CachedMedia?> get asFuture => _future;

  /// Convenience getter - the resolved local path or `null`. Throws if
  /// the underlying future rejected.
  Future<String?> srcAsync() async => (await _future)?.src;

  /// Convenience getter - the resolved [CachedMedia] entry or `null`
  /// (for cache-only misses).
  Future<CachedMedia?> entryAsync() => _future;

  // ─── Live state ──────────────────────────────────────────────────────

  /// Current snapshot. Updated on every observable transition; the
  /// [version] field flips so consumers can branch on identity.
  HandleState get state => _state;

  HandleStatus get status => _state.status;

  bool get loading => _state.loading;

  String? get error => _state.error;

  /// Synchronous accessor for the resolved local path. Mirrors the
  /// JS / Swift / Kotlin handles where the field is sync and `null`
  /// before resolution. Use [srcAsync] when you need to await
  /// completion explicitly.
  String? get src => _state.entry?.src ?? _state.src;

  /// Synchronous accessor for the resolved [CachedMedia] entry. `null`
  /// while loading / cancelled / errored. Same parity rationale as
  /// [src].
  CachedMedia? get entry => _state.entry;

  /// Broadcast stream of state transitions. Emits the current state on
  /// subscription so consumers don't need to bootstrap separately. Use
  /// [HandleState.version] as a `ValueKey` to force-rebuild widgets on
  /// every meaningful transition.
  Stream<HandleState> get changes async* {
    yield _state;
    yield* _controller.stream;
  }

  /// Subscribe to state transitions with a callback. Fires immediately
  /// with the current state, then again on every transition. Returns a
  /// disposer that detaches the listener. Mirrors `onChange` on every
  /// other binding.
  void Function() onChange(void Function(HandleState) listener) {
    listener(_state);
    final sub = _controller.stream.listen(listener);
    return () {
      sub.cancel();
    };
  }

  // ─── Lifecycle control ──────────────────────────────────────────────

  /// Cancel the in-flight fetch. Idempotent - second call is a no-op.
  /// Marks the handle [HandleStatus.cancelled] immediately; the
  /// underlying native download is aborted asynchronously through the
  /// channel. The [asFuture] resolves with whatever the native side
  /// happened to produce (typically `null` or an error). Cross-platform
  /// parity note: Swift and JS surface a `CancellationError`, but Dart
  /// has no equivalent in `Future`'s standard error space - rely on
  /// `state.status == HandleStatus.cancelled` to branch.
  ///
  /// This handle is cancelled either way. The *download* stops only if no other
  /// caller is still waiting on it - several `get()` calls for one key share a
  /// single transfer, so closing one screen must not abandon the same asset for
  /// the rest of the UI. Use [MediaCache.cancelDownload] to stop a download
  /// regardless of who is waiting.
  void cancel() {
    if (_cancelled) return;
    _cancelled = true;
    _setState(_state.copyWith(
      status: HandleStatus.cancelled,
      loading: false,
      error: 'cancelled',
    ));
    // Best-effort: the channel call may reject if the native side has
    // already finalised the download. There's no useful action from
    // Dart so we swallow the error.
    unawaited(
        _cache._cancelDownloadRequest(cacheKey, _requestId).catchError((_) {}));
  }

  /// Reprioritise the in-flight download. No-op when the engine has
  /// already finalised it. `priority` uses the same int mapping as the
  /// rest of the SDK.
  /// Fetch the most recent version of this handle's entry now - see
  /// [MediaCache.revalidate].
  Future<RevalidateResult> revalidate({bool force = false}) =>
      _cache.revalidate(cacheKey, force: force);

  void setPriority(DownloadPriority priority) {
    unawaited(_cache.setPriority(cacheKey, priority).catchError((_) {}));
  }

  /// Cleanup. Closes the broadcast controller - call from a
  /// `dispose()` method when wrapping the handle in a stateful widget.
  /// Idempotent.
  void dispose() {
    if (_disposed) return;
    _disposed = true;
    _controller.close();
  }

  // ─── Per-handle event subscription ──────────────────────────────────

  /// Per-key event subscription with optional throttling. Filters
  /// cache-level events down to this handle's [cacheKey]. Listeners
  /// registered for terminal events (`downloadCompleted` /
  /// `downloadFailed` / `downloadCancelled`) are torn down right after
  /// they fire so short-lived handles don't accumulate dead
  /// subscribers on the cache-level stream. Returns a disposer.
  void Function() on(
    EventType eventType,
    void Function(CacheEvent) listener, {
    SubscribeOptions? options,
  }) {
    final throttled = _makeThrottled(listener, options);
    StreamSubscription<CacheEvent>? sub;
    sub = _cache.eventStream().listen((event) {
      if (event.type != eventType) return;
      if (event.cacheKey != cacheKey) return;
      throttled(event);
      if (_terminalEvents.contains(event.type)) {
        sub?.cancel();
        sub = null;
      }
    });
    // Retune the per-key native producer to this subscriber's requested rate
    // (progress events only; no-op otherwise). `throttled` still filters this
    // view on top - the producer just emits at the finest rate any live
    // observer of the key wants, and relaxes when they leave (design §10).
    final offCadence =
        _cache.registerProgressCadence(eventType, cacheKey, options?.everyMs ?? 0);
    return () {
      offCadence();
      sub?.cancel();
      sub = null;
    };
  }

  /// Promise-like companion to [on]. Resolves with the next event of
  /// the given type for this handle's [cacheKey], or rejects after
  /// [timeout] elapses (`Duration.zero` = no timeout). Mirrors `once`
  /// on every other binding.
  Future<CacheEvent> once(
    EventType eventType, {
    Duration timeout = Duration.zero,
  }) {
    final completer = Completer<CacheEvent>();
    Timer? timer;
    late final void Function() off;
    off = on(eventType, (event) {
      if (completer.isCompleted) return;
      timer?.cancel();
      off();
      completer.complete(event);
    });
    if (timeout > Duration.zero) {
      timer = Timer(timeout, () {
        if (completer.isCompleted) return;
        off();
        completer.completeError(
          TimeoutException('once($eventType) timed out', timeout),
        );
      });
    }
    return completer.future;
  }

  // ─── Internal ───────────────────────────────────────────────────────

  void _setState(HandleState next) {
    _state = next.copyWith(version: _state.version + 1);
    _emit(_state);
  }

  void _emit(HandleState s) {
    if (_controller.isClosed) return;
    _controller.add(s);
  }

  /// Internal factory used by [MediaCache.getLive] / [MediaCache.get].
  /// Builds a handle with a pre-resolved `cacheKey` so per-key listeners
  /// can attach before the fetch starts.
  static Handle internalFromCacheGet({
    required MediaCache cache,
    required String url,
    required String cacheKey,
    required GetOptions options,
    required Future<CachedMedia?> future,
    int requestId = 0,
  }) {
    // `options` is currently descriptive - it shapes the underlying
    // `future` that's already in flight. Reserved for future
    // refresh()/replay() calls that need the original options.
    return Handle._(
      cache: cache,
      url: url,
      cacheKey: cacheKey,
      future: future,
      requestId: requestId,
    );
  }
}

/// Body-reader extension on [CachedMedia] for `dart:io`-capable platforms
/// (Android, iOS, macOS, Linux, Windows). Mirrors the cross-platform
/// `data()` / `text()` / `json()` / `jsonList()` methods exposed on the
/// TS / Swift / Kotlin `CachedMedia` types.
///
/// Reads bytes directly from the on-disk cache file pointed to by [CachedMedia.src]
/// - bytes never round-trip through the FFI / MethodChannel boundary.
/// On Flutter Web this extension is unavailable; consumers should use the
/// `media-cache` JS-core directly from the web build (see `media_cache.dart`'s
/// conditional export).
extension CachedMediaBody on CachedMedia {
  File _srcAsFile() {
    final src = rawSrcOf(this);
    final path = src.startsWith('file://') ? src.substring(7) : src;
    return File(path);
  }

  /// Read the body as raw bytes - from memory for a result that was never
  /// stored (`network-only`), through the cache for a stored body with no
  /// file (a storage adapter that keeps no files), otherwise from the cached
  /// file.
  ///
  /// Throws [FileSystemException] when the file is missing, unreadable,
  /// or [src] is a non-`file://` URI (e.g. an HLS proxy URL - those are
  /// streamed through the local proxy server, not materialised on disk), and
  /// [MediaCacheException] when a body with no file is no longer stored.
  Future<Uint8List> data() async {
    final body = inMemoryBodyOf(this);
    if (body != null) return body;
    final readStored = storedBodyReaderOf(this);
    if (readStored == null) return _srcAsFile().readAsBytes();
    return await readStored() ??
        (throw MediaCacheException("'$cacheKey' is no longer stored"));
  }

  /// Read the body as a string (mirrors `Response.text()`), UTF-8 by default.
  Future<String> text({Encoding encoding = utf8}) async =>
      encoding.decode(await data());

  /// Read and JSON-parse the cached body as a [Map<String, dynamic>] -
  /// the common shape for JSON object payloads.
  Future<Map<String, dynamic>> json() async {
    final raw = await text();
    return jsonDecode(raw) as Map<String, dynamic>;
  }

  /// Read and JSON-parse the cached body as a [List<dynamic>] - for
  /// JSON array payloads.
  Future<List<dynamic>> jsonList() async {
    final raw = await text();
    return jsonDecode(raw) as List<dynamic>;
  }
}

/// Fluent handle for one composite entry - id-addressed Layer-2 members plus
/// offset-addressed Layer-1 chunks under a single [parentCacheKey]. Mirrors the web
/// `cache.composite(parent)` and the native SDKs' `CompositeEntry`. Obtain via
/// [MediaCache.composite].
class CompositeEntry {
  final MediaCache _cache;
  final String parentCacheKey;
  CompositeEntry._(this._cache, this.parentCacheKey);

  // ── Layer-2 members ────────────────────────────────────────────────────
  /// Persist a member's bytes. [ttlSec] `-1` = inherit cache default.
  Future<void> write(String memberId, Uint8List data, {int ttlSec = -1}) =>
      _cache.compositeWriteMember(parentCacheKey, memberId, data, ttlSec);

  /// Member bytes, or `null` if unknown / not fully present.
  Future<Uint8List?> read(String memberId) =>
      _cache.compositeReadMember(parentCacheKey, memberId);

  Future<bool> has(String memberId) =>
      _cache.compositeHasMember(parentCacheKey, memberId);

  Future<List<CompositeMemberInfo>> list() =>
      _cache.compositeListMembers(parentCacheKey);

  Future<void> evict(String memberId) =>
      _cache.compositeEvictMember(parentCacheKey, memberId);

  // ── Layer-1 offset chunks ──────────────────────────────────────────────
  /// Write [data] at [offset] (half-open `[offset, offset+data.length)`).
  Future<void> writeChunk(int offset, Uint8List data) =>
      _cache.compositeWriteChunk(parentCacheKey, offset, data);

  /// Read the `[offset, offset+length)` slot, or `null` if not fully present.
  Future<Uint8List?> readChunk(int offset, int length) =>
      _cache.compositeReadChunk(parentCacheKey, offset, length);

  /// The cached byte ranges under [parentCacheKey].
  Future<List<ByteRange>> ranges() => _cache.compositeRanges(parentCacheKey);

  /// Drop the bytes in the `[offset, offset+length)` slot.
  Future<void> evictChunk(int offset, int length) =>
      _cache.compositeEvictChunk(parentCacheKey, offset, length);

  /// The shared byte-range member-id convention (`"<url>#<fromBytes>-<toBytes>"`).
  static String byteRangeMemberId(String url, int fromBytes, int toBytes) =>
      '$url#$fromBytes-$toBytes';
}

/// Stateful per-video member store ("one cache entry per video"; mirror of C++
/// `VideoMemberStore`). Control-plane for HLS/DASH section warming + offline:
/// [fetchThrough] runs the network fetch + persist natively. Borrows the
/// cache's storage + HTTP client, so [close] it BEFORE the owning [MediaCache].
/// Obtain via [MediaCache.createVideoMemberStore].
class VideoMemberStore {
  final MediaCache _cache;

  /// Channel `storePtr` (mobile) or FFI `Pointer` address (desktop).
  final int _handle;
  bool _closed = false;

  VideoMemberStore.channel(this._cache, this._handle);
  VideoMemberStore.native(this._cache, Pointer<Void> ptr) : _handle = ptr.address;

  void _check() {
    if (_closed) throw StateError('VideoMemberStore is closed');
  }

  /// Note a request so the parent key / master manifest can be established.
  Future<void> note(String url, {bool isManifest = false}) {
    _check();
    return _cache.vmsNote(_handle, url, isManifest);
  }

  /// Resolved parent key (empty until the first note/fetch).
  Future<String> parentCacheKey() {
    _check();
    return _cache.vmsParentCacheKey(_handle);
  }

  /// Member id for [url] (+ optional half-open byte [range]).
  Future<String> memberId(String url, {ByteRange? range}) {
    _check();
    return _cache.vmsId(_handle, url, range?.fromBytes ?? -1, range?.toBytes ?? -1);
  }

  /// Cache read honouring strategy; `null` on miss / network-first|only gate.
  Future<Uint8List?> read(String url, {ByteRange? range}) {
    _check();
    return _cache.vmsRead(_handle, url, range?.fromBytes ?? -1, range?.toBytes ?? -1);
  }

  /// Persist a member (no-op for cache-only strategy).
  Future<void> write(String url, Uint8List data,
      {MemberKind kind = MemberKind.segment, ByteRange? range}) {
    _check();
    return _cache.vmsWrite(
        _handle, url, data, kind.value, range?.fromBytes ?? -1, range?.toBytes ?? -1);
  }

  /// Read-or-fetch a member honouring strategy. Fetches over the network on a
  /// miss (re-signing + retrying once on 401/403, writing fetched bytes back).
  /// Throws [VideoMemberException] on a cache-only miss / network error.
  Future<Uint8List> fetchThrough(String url,
      {MemberKind kind = MemberKind.segment, ByteRange? range}) {
    _check();
    return _cache.vmsFetchThrough(
        _handle, url, kind.value, range?.fromBytes ?? -1, range?.toBytes ?? -1);
  }

  /// Mint the network fetch URL via the resolver (reuse-until-expiry). Returns
  /// [url] unchanged when no resolver is configured.
  Future<String> signUrl(String url, {bool forceRefresh = false}) {
    _check();
    return _cache.vmsSignUrl(_handle, url, forceRefresh);
  }

  /// Drop any cached signed URL for [url] so the next sign re-resolves.
  Future<void> invalidateSignedUrl(String url) {
    _check();
    return _cache.vmsInvalidateSignedUrl(_handle, url);
  }

  /// Warm a time SECTION of an HLS/DASH video into this store's single composite
  /// entry - the native control-plane. The manifest is parsed natively, the
  /// rendition selected per [bitrate] and its segments windowed to
  /// `[fromSeconds, toSeconds)` (omit both, or pass `toSeconds <= fromSeconds`, to warm the
  /// whole video); the init/map + distinct keys + windowed segments are fetched
  /// as members. Bytes NEVER cross the FFI/channel boundary - a later player or
  /// byte-range read on the same video reuses them. Best-effort: a single failed
  /// segment is counted in [WarmSectionResult.membersFailed], not fatal.
  ///
  /// [bitrate] is the same string form as [StreamingSessionOptions.bitrate]:
  /// `'highest'` (default) / `'lowest'` / `'auto'`, or a bits/sec cap
  /// (`'2500000'`/`'2500k'`/`'2.5M'`).
  Future<WarmSectionResult> warmSection(String manifestUrl,
      {double? fromSeconds, double? toSeconds, String bitrate = 'highest'}) {
    _check();
    return _cache.vmsWarmSection(_handle, manifestUrl, fromSeconds ?? -1.0,
        toSeconds ?? -1.0, BitrateWire.parse(bitrate));
  }

  /// Release the native store. MUST be called before disposing the cache.
  Future<void> close() async {
    if (!_closed) {
      _closed = true;
      await _cache.vmsDestroy(_handle);
    }
  }
}

/// Sets [optsPtr]'s strategy type and options from [strategy]; both stay null
/// when it is null.
void _setStrategy(Pointer<McGetOptions> optsPtr, CacheStrategy? strategy) {
  if (strategy == null) return;
  optsPtr.ref.strategy = strategy.type.toNativeUtf8();
  final configJson = strategyConfigJson(strategy);
  if (configJson != null) optsPtr.ref.strategyConfigJson = configJson.toNativeUtf8();
}

void _freeStrategy(Pointer<McGetOptions> optsPtr) {
  if (optsPtr.ref.strategy != nullptr) calloc.free(optsPtr.ref.strategy);
  if (optsPtr.ref.strategyConfigJson != nullptr) {
    calloc.free(optsPtr.ref.strategyConfigJson);
  }
}
