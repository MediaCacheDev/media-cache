import 'dart:async';
import 'package:flutter/services.dart';
import 'dart:convert';

import 'log_vocabulary.dart';
import 'logging.dart';
import 'strategy_wire.dart';
import 'types.dart';

const _channel = MethodChannel('media_cache');
const _eventChannel = EventChannel('media_cache/events');
const _logChannel = EventChannel('media_cache/logs');

// The native plugin (Android + iOS) has a single event sink: it streams every
// registered listener's events into one EventChannel. If we let each call to
// `events()` subscribe directly to that channel, the second call would race
// with the first and native plugins only honour the most-recent `onListen`.
// We therefore multiplex a single subscription into a broadcast stream that
// every `events()` call filters by cachePtr.
Stream<dynamic>? _sharedEventStream;
Stream<dynamic> _getSharedBroadcastStream() {
  return _sharedEventStream ??= _eventChannel
      .receiveBroadcastStream()
      .asBroadcastStream();
}

// Records from the native half ride their own channel rather than the event
// one: they have a different shape, a different cadence, and a subscriber who
// wants logs rarely wants to pay for cache events too. Multiplexed for the same
// reason as events - the plugin holds a single sink.
Stream<dynamic>? _sharedLogStream;
Stream<dynamic> _getSharedLogStream() {
  return _sharedLogStream ??= _logChannel
      .receiveBroadcastStream()
      .asBroadcastStream();
}

// Identifies one cache's log subscription. A cache pointer would be the natural
// key, but it does not exist yet when the first records (`lifecycle.created`,
// and anything explaining why creation failed) are emitted.
int _nextLogStreamId = 1;

/// Decode a flat `[fromBytes, toBytes, fromBytes, toBytes, ...]` range list (as emitted by the
/// native plugins on `cacheProgress` payloads) into [ByteRange]s. Returns
/// `null` when absent so consumers can distinguish "no ranges on payload"
/// (fall back to a round-trip) from "empty ranges".
List<ByteRange>? _decodeFlatRanges(Object? raw) {
  if (raw is! List) return null;
  final out = <ByteRange>[];
  for (int i = 0; i + 1 < raw.length; i += 2) {
    out.add(
      ByteRange(
        fromBytes: (raw[i] as num).toInt(),
        toBytes: (raw[i + 1] as num).toInt(),
      ),
    );
  }
  return out;
}

/// MethodChannel client used on Android and iOS. Desktop platforms bypass
/// this and talk to the native library directly via FFI (see bindings.dart).
class MediaCacheChannel {
  MediaCacheChannel(this._log);

  final Log _log;
  StreamSubscription<dynamic>? _logChannelSub;
  int _logStreamId = 0;

  int _cachePtr = 0;
  int _connectivityPtr = 0;
  bool _disposed = false;
  final List<int> _listenerIds = [];

  // Native listener IDs auto-registered at init() for full EventType coverage.
  // Tracked separately from _listenerIds (caller-owned) so we can clean them
  // up independently at dispose() time.
  final List<int> _autoListenerIds = [];
  StreamSubscription<dynamic>? _eventChannelSub;
  StreamController<CacheEvent>? _eventsController;

  int get nativePointerAddress => _cachePtr;

  CacheStrategy _strategy = CacheStrategy.cacheFirst;

  /// The cache-level strategy type the core resolved the config to; set by
  /// [init].
  CacheStrategy get strategy => _strategy;

  Future<void> init(CacheConfig config) async {
    // Before `create`, so the native sink is live in time for the records
    // construction itself emits.
    final forwardLogs =
        config.logger != null && config.logLevel != LogLevel.silent;
    if (forwardLogs) _subscribeToNativeLogs();

    final result = await _channel.invokeMapMethod<String, dynamic>('create', {
      // Null when the caller named a location instead of a path; the plugin
      // resolves `location` + `name` through the platform SDK, so Flutter,
      // React Native and Capacitor all land in the same directory for the same
      // name. Sent explicitly rather than omitted so the native side can tell
      // "not set" from "set to empty".
      'basePath': config.basePath,
      'location': config.location.wireValue,
      'name': config.name,
      'maxSizeBytes': config.maxSizeBytes,
      'strategy': strategyConfigValue(config.strategy),
      if (config.strategies.isNotEmpty)
        'strategies': config.strategies.map(strategyDescriptor).toList(),
      'ttl': config.ttl ?? -1,
      'maxConcurrentDownloads': config.maxConcurrentDownloads,
      'cleanupIntervalMs': config.cleanupIntervalMs,
      'downloadProgressIntervalMs': config.downloadProgressIntervalMs,
      'downloadProgressMinBytes': config.downloadProgressMinBytes,
      'cacheProgressIntervalMs': config.cacheProgressIntervalMs,
      'cacheProgressMinBytes': config.cacheProgressMinBytes,
      'logLevel': config.logLevel.name,
      'redactUrls': config.redactUrls,
      // With no host sink installed, the native half writes to logcat / os_log
      // instead - visible in `flutter run` either way, and nothing crosses a
      // channel nobody is listening on.
      'forwardLogs': forwardLogs,
      'forwardTrace': config.forwardTrace,
      if (forwardLogs) 'logStreamId': _logStreamId,
      'retryConfigJson': config.retry == null
          ? null
          : jsonEncode(config.retry!.toJson()),
      if (config.timeouts != null) 'timeouts': config.timeouts!.toJson(),
      'negativeCacheJson': config.negativeCache == null
          ? null
          : jsonEncode(config.negativeCache!.toJson()),
      'evictionPolicy': config.evictionPolicy is EvictionPolicyWithConfig
          ? {
              'type': (config.evictionPolicy as EvictionPolicyWithConfig).type,
              ...(config.evictionPolicy as EvictionPolicyWithConfig).config,
            }
          : config.evictionPolicy,
      'decayHalfLifeMs': config.decayHalfLifeMs,
      'sizeWeight': config.sizeWeight,
      'ageWeight': config.ageWeight,
      'proactiveSweepEnabled': config.proactiveSweep.enabled ? 1 : 0,
      'proactiveSweepTargetPct': config.proactiveSweep.targetPercent,
      'proactiveSweepIntervalHours': config.proactiveSweep.intervalHours,
      'idleDecayEnabled': config.idleCacheDecay.enabled ? 1 : 0,
      'idleDecayHalfLifeDays': config.idleCacheDecay.halfLifeDays,
      'idleDecayMinBudgetBytes': config.idleCacheDecay.minBudgetBytes,
      'idleDecaySweepIntervalHours': config.idleCacheDecay.sweepIntervalHours,
      // Only a shape the caller actually chose is sent. The core has to tell
      // "unset" from an explicit `whole`, because only the latter refuses a
      // chunk-eviction request rather than promoting storage to satisfy it.
      if (config.videoStorageMode != null)
        'videoStorageMode': config.videoStorageMode!.wireValue,
      if (config.videoEvictionMode != null)
        'videoEvictionMode': config.videoEvictionMode!.wireValue,
      'chunkSizeBytes': config.chunkSizeBytes,
      'videoPrefetchBytes': config.videoPrefetch?.prefetchBytes ?? 0,
      'videoPrefetchSeconds': config.videoPrefetch?.prefetchSeconds ?? 0,
      'videoFetchAheadSeconds': config.videoPrefetch?.fetchAheadSeconds ?? 0,
      'videoDownloadMode':
          (config.videoPrefetch?.downloadMode ?? VideoDownloadMode.progressive)
              .value,
      'includeQueryString': config.includeQueryString,
      'layout': config.layout,
      'naming': config.naming,
      'configIgnoreServerHeaders': config.ignoreServerHeaders ? 1 : 0,
      // Read by the plugins rather than the shared C++ parser: it selects the
      // platform HTTP transport, which each side builds for itself.
      'cookies': config.cookies,
      // stale-if-error (RFC 5861) - parsed by the shared C++ config parser
      // (`parseMediaCacheConfigJson`): 0 = never, >0 = seconds, omitted =
      // default (unlimited window).
      if (config.staleIfError != null) 'staleIfError': config.staleIfError,
      if (config.maxInMemoryBodyBytes != null)
        'maxInMemoryBodyBytes': config.maxInMemoryBodyBytes,
      'plugins': config.plugins.map((p) {
        if (p is CachePluginConfig) {
          return {'type': p.type, ...p.config};
        }
        if (p is String) {
          return {'type': p};
        }
        return {'type': p.toString()};
      }).toList(),
      // Pluggable storage/index backends (design §11): a type name + a scalar
      // JSON map. Only a name + scalars cross the channel - never bytes.
      'storageAdapterType': (config.storageAdapterType?.isNotEmpty ?? false)
          ? config.storageAdapterType
          : null,
      'storageAdapterConfigJson':
          (config.storageAdapterConfig?.isNotEmpty ?? false)
          ? jsonEncode(config.storageAdapterConfig)
          : null,
      'indexAdapterType': (config.indexAdapterType?.isNotEmpty ?? false)
          ? config.indexAdapterType
          : null,
      'indexAdapterConfigJson': (config.indexAdapterConfig?.isNotEmpty ?? false)
          ? jsonEncode(config.indexAdapterConfig)
          : null,
      // Index write cadence + cross-realm coherence (index-persistence §5) -
      // nested canonical shape parsed by the shared C++ config parser.
      'indexPersistence': config.indexPersistence?.toJson(),
      'indexCoherence': config.indexCoherence?.toJson(),
      // Storage-pressure eviction (storage-pressure design §2.1).
      'storagePressure': (config.storagePressure?.enabled ?? false)
          ? config.storagePressure!.toJson()
          : null,
      // Always sent, unlike the opt-in groups above: `onStartup` defaults to
      // on, so an omitted group would be indistinguishable from a host that
      // turned it off.
      'sync': config.sync.toJson(),
    });
    _cachePtr = (result!['cachePtr'] as num).toInt();
    _connectivityPtr = (result['connectivityPtr'] as num).toInt();
    if (_cachePtr == 0) {
      throw StateError('Failed to create MediaCache');
    }
    if (result['strategy'] case final String type when type.isNotEmpty) {
      _strategy = CacheStrategy.fromType(type);
    }

    await _initEventPipeline();
  }

  /// Feeds records emitted by the Kotlin/Swift SDKs and the C++ core into this
  /// cache's Dart logger, so one installed sink sees the whole stack rather
  /// than only the half that happens to run in Dart.
  ///
  /// They arrive already levelled and already redacted by the side that emitted
  /// them; [Log.deliver] adds this cache's bound fields and the same
  /// throwing-sink protection every other record gets.
  void _subscribeToNativeLogs() {
    _logStreamId = _nextLogStreamId++;
    _logChannelSub = _getSharedLogStream().listen(
      (raw) {
        if (raw is! Map) return;
        if ((raw['logStreamId'] as num?)?.toInt() != _logStreamId) return;
        final level = LogLevel.fromValue((raw['level'] as num?)?.toInt() ?? 0);
        final event = raw['event'] as String?;
        if (level == null || event == null) return;
        final context = raw['context'];
        _log.deliver(
          level,
          event,
          context is Map
              ? {
                  for (final entry in context.entries)
                    entry.key.toString(): entry.value,
                }
              : const {},
        );
      },
      onError: (Object error) {
        // The channel itself broke - report it through the sink that is still
        // working rather than losing the fact that logs stopped arriving.
        _log.warn(
          LogEvents.bridgeCallFailed,
          () => {LogFields.method: 'logStream', LogFields.error: error},
        );
      },
    );
  }

  /// Subscribe to the shared EventChannel and register a native listener per
  /// EventType so the instance is ready to receive every event type before
  /// the first call to [events]. This avoids a race where the caller kicks
  /// off a `get()` immediately after `eventStream().listen(...)` and events
  /// fire on native before per-type listeners finish registering.
  Future<void> _initEventPipeline() async {
    final controller = StreamController<CacheEvent>.broadcast();
    _eventsController = controller;

    // Subscribing to the shared broadcast FIRST ensures the native eventSink
    // is active by the time we register listeners below - otherwise early
    // events could be dropped on the native side.
    _eventChannelSub = _getSharedBroadcastStream().listen((raw) {
      if (raw is! Map) return;
      final cp = (raw['cachePtr'] as num?)?.toInt() ?? 0;
      if (cp != _cachePtr) return;
      final typeIdx = (raw['type'] as num?)?.toInt() ?? -1;
      if (typeIdx < 0 || typeIdx >= EventType.values.length) return;
      if (controller.isClosed) return;
      controller.add(
        CacheEvent(
          type: EventType.values[typeIdx],
          cacheKey: (raw['cacheKey'] as String?) ?? '',
          sizeBytes: (raw['sizeBytes'] as num?)?.toInt() ?? 0,
          percent: (raw['percent'] as num?)?.toDouble() ?? 0.0,
          // `bytesReceived` / `totalBytes` come through on every native
          // build now (added with the unified Handle API). Older native
          // plugins omit them; default to zero in that case so the wire
          // shape stays forward-compatible.
          bytesReceived: (raw['bytesReceived'] as num?)?.toInt() ?? 0,
          totalBytes: (raw['totalBytes'] as num?)?.toInt() ?? 0,
          // `ranges` rides `cacheProgress` payloads (flat [fromBytes,toBytes,...] longs)
          // so `cacheProgressStream` skips a per-event round-trip. Absent on
          // other event types / older native plugins.
          ranges: _decodeFlatRanges(raw['ranges']),
          // Negative cache (types 18-20). Absent on every other event type and
          // on older native plugins.
          reason: raw['reason'] as String?,
          httpStatus: (raw['httpStatus'] as num?)?.toInt() ?? 0,
          consecutiveFailures:
              (raw['consecutiveFailures'] as num?)?.toInt() ?? 0,
          suppressUntil: (raw['suppressUntil'] as num?)?.toInt() ?? 0,
        ),
      );
    });

    for (final t in EventType.values) {
      if (_disposed) break;
      try {
        final id =
            await _channel.invokeMethod<int>('onEvent', {
              'cachePtr': _cachePtr,
              'eventType': t.value,
            }) ??
            0;
        if (id > 0) _autoListenerIds.add(id);
      } catch (e) {
        // Registration failure doesn't fail init - the other types still
        // deliver - but it means this one silently never will, which is
        // otherwise indistinguishable from "nothing happened".
        _log.warn(
          LogEvents.bridgeCallFailed,
          () => {
            LogFields.method: 'onEvent',
            LogFields.field: t.name,
            LogFields.error: e,
          },
        );
      }
    }
  }

  /// Stream of every cache event emitted by this instance's native pointer.
  /// Returns a broadcast stream backed by a single pre-registered native
  /// listener set, so there's no registration race for callers.
  Stream<CacheEvent> events() {
    _checkDisposed();
    final controller = _eventsController;
    if (controller == null) {
      return const Stream<CacheEvent>.empty();
    }
    return controller.stream;
  }

  Future<void> dispose() async {
    if (_disposed) return;
    _disposed = true;

    // Tear down the auto-registered event pipeline first. Iterate over a
    // copy to avoid concurrent-modification if any in-flight callback also
    // mutates the list.
    final autoIds = List<int>.from(_autoListenerIds);
    _autoListenerIds.clear();
    for (final id in autoIds) {
      try {
        await _channel.invokeMethod('removeEvent', {
          'cachePtr': _cachePtr,
          'listenerId': id,
        });
      } catch (e) {
        // Best-effort: continue cleaning up the rest. Worth a record - a
        // listener that outlives its cache is how a teardown leak starts.
        _log.debug(
          LogEvents.bridgeCallFailed,
          () => {LogFields.method: 'removeEvent', LogFields.error: e},
        );
      }
    }

    await _eventChannelSub?.cancel();
    _eventChannelSub = null;
    await _eventsController?.close();
    _eventsController = null;

    // Caller-owned listener IDs (anyone who called onEvent() directly).
    // Same copy-first pattern for safety.
    final callerIds = List<int>.from(_listenerIds);
    _listenerIds.clear();
    for (final id in callerIds) {
      try {
        await _channel.invokeMethod('removeEvent', {
          'cachePtr': _cachePtr,
          'listenerId': id,
        });
      } catch (e) {
        _log.debug(
          LogEvents.bridgeCallFailed,
          () => {LogFields.method: 'removeEvent', LogFields.error: e},
        );
      }
    }

    await _channel.invokeMethod('destroy', {
      'cachePtr': _cachePtr,
      'connectivityPtr': _connectivityPtr,
    });

    // Last, so the records native emits while tearing down still have a route.
    await _logChannelSub?.cancel();
    _logChannelSub = null;
  }

  Future<void> setOnline(bool online) async {
    if (_connectivityPtr != 0) {
      await _channel.invokeMethod('setOnline', {
        'ptr': _connectivityPtr,
        'online': online,
      });
    }
  }

  Future<CachedMedia?> get(
    String url,
    GetOptions opts, {
    int requestId = 0,
    void Function(String cacheKey)? onEmptySrcRead,
  }) async {
    _checkDisposed();
    final reply = await _channel.invokeMapMethod<String, Object?>('get', {
      'cachePtr': _cachePtr,
      'url': url,
      // Per-call identity for subscriber-aware cancellation; omitted when 0 so
      // the wire shape is unchanged for plain gets. The plugin's handleGet maps
      // it to mc_get_options_t.request_id.
      if (requestId != 0) 'requestId': requestId,
      ..._strategyArgs(opts.strategy),
      'ttl': opts.ttl ?? -1,
      'cacheKey': opts.cacheKey,
      'ignoreServerHeaders': opts.ignoreServerHeaders ? 1 : 0,
      'tags': opts.tags,
      'headerKeys': opts.headers.keys.toList(),
      'headerValues': opts.headers.values.toList(),
      // `pinned` + `priority` - closes the Bucket B5 channel-path gap
      // where the FFI direct path (`media_cache_io.dart`) was already
      // wiring these but the MethodChannel fallback (used on iOS today
      // and Android-debug-without-prefab) silently dropped both fields.
      // Maps to `mc_get_options_t.pinned` / `mc_get_options_t.priority`
      // on the native side via the platform plugin's `handleGet`.
      'pinned': opts.pinned,
      'priority': opts.priority.value,
      if (opts.includeQueryString != null)
        'includeQueryString': opts.includeQueryString,
      if (opts.retry != null)
        'retryConfigJson': jsonEncode(opts.retry!.toJson()),
      ..._timeoutArgs(opts.timeouts),
      if (opts.maxInMemoryBodyBytes != null)
        'maxInMemoryBodyBytes': opts.maxInMemoryBodyBytes,
      if (opts.negativeCache != null)
        'negativeCacheJson': jsonEncode(opts.negativeCache!.toJson()),
      // Byte-range slice get() - half-open [fromBytes, toBytes). The platform plugin's
      // handleGet maps these to mc_get_options_t.from_bytes/to_bytes.
      if (opts.range != null) 'fromBytes': opts.range!.fromBytes,
      if (opts.range != null) 'toBytes': opts.range!.toBytes,
      // Seconds window (progressive-MP4 slice get) - half-open [fromSeconds, toSeconds).
      // Maps to mc_get_options_t.from_seconds/to_seconds; native resolves it
      // against the moov. Honoured only when no byte range is given.
      if (opts.rangeSeconds != null)
        'fromSeconds': opts.rangeSeconds!.fromSeconds,
      if (opts.rangeSeconds != null) 'toSeconds': opts.rangeSeconds!.toSeconds,
      // Change-detection re-render stamp - accepted on get() for full parity
      // with put() (the FFI direct path already wires it). The platform
      // plugin's handleGet maps it to mc_get_options_t.version.
      if (opts.version != null) 'version': opts.version,
    });
    final map = jsonDecode(reply!['json'] as String) as Map<String, dynamic>;
    // Set only for a network-only result, which is held in memory.
    final body = reply['body'] as Uint8List?;
    // The C++ core reports failures on the wire `error` key (download
    // failure, cache-only miss, range fetch failure). Throw the real cause
    // - aligns with the JS core's rejection contract ("response or throw").
    final error = map['error'] as String?;
    if (error != null && error.isNotEmpty) {
      throw MediaCacheException(error);
    }
    // Wire-format key is `src` (Android JNI: `jni_bridge.cpp` writes
    // `obj["src"] = result.uri;`; iOS plugin: `FlutterMediaCachePlugin.mm`
    // emits `@"src"` likewise) - the C++ struct field stays `uri`
    // historically, but every cross-platform binding (JS, TS, Swift,
    // Kotlin, Dart `CachedMedia.src`) now uses `src` for parity with the
    // `useCachedMedia` hooks. Stage 5 (April 2026).
    final src = map['src'] as String? ?? '';
    final fromCache = map['fromCache'] as bool? ?? false;
    final sizeBytes = (map['sizeBytes'] as num?)?.toInt() ?? 0;

    if (src.isEmpty && body == null && !fromCache && sizeBytes == 0) {
      // Soft miss (no error) - e.g. an unresolvable seconds-range window.
      return null;
    }
    final cacheKey = map['cacheKey'] as String? ?? '';
    return CachedMedia(
      src: src,
      fromCache: fromCache,
      fromFallback: map['fromFallback'] as bool? ?? false,
      sizeBytes: sizeBytes,
      cacheKey: cacheKey,
      body: body,
      onEmptySrcRead: onEmptySrcRead == null
          ? null
          : () => onEmptySrcRead(cacheKey),
    );
  }

  /// Insert or replace a cache entry from caller-provided bytes via the
  /// platform `MethodChannel`. Mirrors the cross-SDK `MediaCache.put`
  /// contract - `url` may be null/empty for "key-only" entries (no
  /// refetch on expiry); `cacheKey` is mandatory in that case (Dart-side
  /// validation lives in [MediaCache.put] before we get here).
  ///
  /// Bytes cross the channel as a `Uint8List` (the standard Flutter
  /// codec carries it as a typed-data binary payload, so no base64
  /// round-trip is needed on the channel path - only the JS / RN bridge
  /// has to base64 because RN's old-arch JSON bridge can't carry
  /// binary data).
  Future<String> put(String? url, Uint8List data, PutOptions opts) async {
    _checkDisposed();
    final result = await _channel.invokeMethod<String>('put', {
      'cachePtr': _cachePtr,
      'url': url,
      'data': data,
      ..._serialisePutOpts(opts),
    });
    if (result == null || result.isEmpty) {
      throw StateError('put: native plugin returned empty key');
    }
    return result;
  }

  /// File-install variant of [put]. The native side either renames the
  /// file at [srcPath] into the cache (`move = true`; `rename(2)`,
  /// atomic on the same filesystem, copy + unlink across filesystems)
  /// or copies it. Bytes never cross the channel.
  Future<String> putFromPath(
    String? url,
    String srcPath,
    bool move,
    PutOptions opts,
  ) async {
    _checkDisposed();
    final result = await _channel.invokeMethod<String>('putFromPath', {
      'cachePtr': _cachePtr,
      'url': url,
      'srcPath': srcPath,
      'move': move,
      ..._serialisePutOpts(opts),
    });
    if (result == null || result.isEmpty) {
      throw StateError('putFromPath: native plugin returned empty key');
    }
    return result;
  }

  /// The `strategy` type and its `strategyConfigJson` options; empty when
  /// [strategy] is null, so the native side resolves it.
  static Map<String, String> _strategyArgs(CacheStrategy? strategy) {
    if (strategy == null) return const {};
    final configJson = strategyConfigJson(strategy);
    return {'strategy': strategy.type, 'strategyConfigJson': ?configJson};
  }

  /// Absent keys tell the plugin to inherit, which it sends to native as 0.
  static Map<String, int> _timeoutArgs(TransportTimeouts? t) => {
    if (t?.connectMs != null) 'connectTimeoutMs': t!.connectMs!,
    if (t?.stallMs != null) 'stallTimeoutMs': t!.stallMs!,
  };

  /// Shared option marshaller for put + putFromPath - keeps the wire
  /// format identical so the native handlers can reuse one decoder.
  Map<String, dynamic> _serialisePutOpts(PutOptions opts) => {
    ..._strategyArgs(opts.strategy),
    'ttl': opts.ttl ?? -1,
    'cacheKey': opts.cacheKey,
    'ignoreServerHeaders': opts.ignoreServerHeaders ? 1 : 0,
    'tags': opts.tags,
    'headerKeys': opts.headers.keys.toList(),
    'headerValues': opts.headers.values.toList(),
    'pinned': opts.pinned,
    'priority': opts.priority.value,
    'prioritySet': 1,
    if (opts.includeQueryString != null)
      'includeQueryString': opts.includeQueryString,
    if (opts.retry != null) 'retryConfigJson': jsonEncode(opts.retry!.toJson()),
    if (opts.credentials != null) 'credentials': opts.credentials,
    if (opts.naming != null) 'naming': opts.naming,
    if (opts.filename != null) 'filename': opts.filename,
    if (opts.version != null) 'version': opts.version,
  };

  /// The `Cookie` header the native client would send to [url], empty when it
  /// has nothing to send. See `MediaCacheCookies`.
  Future<String> cookiesLoad(String url) async {
    _checkDisposed();
    return await _channel.invokeMethod<String>('cookiesLoad', {
          'cachePtr': _cachePtr,
          'url': url,
        }) ??
        '';
  }

  /// Teaches the native cookie store the `Set-Cookie` lines [url] answered
  /// with, as if this cache had made the request itself.
  Future<void> cookiesStore(String url, List<String> setCookie) async {
    _checkDisposed();
    await _channel.invokeMethod('cookiesStore', {
      'cachePtr': _cachePtr,
      'url': url,
      'setCookie': setCookie,
    });
  }

  /// See `MediaCache.has` - accepts a URL or a cache key.
  Future<bool> has(String urlOrCacheKey) async {
    _checkDisposed();
    return await _channel.invokeMethod<bool>('has', {
          'cachePtr': _cachePtr,
          'cacheKey': urlOrCacheKey,
        }) ??
        false;
  }

  Future<void> invalidate(
    String cacheKey, {
    InvalidationMode mode = InvalidationMode.hard,
  }) async {
    _checkDisposed();
    await _channel.invokeMethod('invalidate', {
      'cachePtr': _cachePtr,
      'cacheKey': cacheKey,
      'soft': mode == InvalidationMode.soft,
    });
  }

  Future<void> pin(String cacheKey) async {
    _checkDisposed();
    await _channel.invokeMethod('pin', {
      'cachePtr': _cachePtr,
      'cacheKey': cacheKey,
    });
  }

  Future<void> unpin(String cacheKey) async {
    _checkDisposed();
    await _channel.invokeMethod('unpin', {
      'cachePtr': _cachePtr,
      'cacheKey': cacheKey,
    });
  }

  Future<List<CacheEntry>> listChunks(String cacheKey) async {
    _checkDisposed();
    final result = await _channel.invokeMethod('listChunks', {
      'cachePtr': _cachePtr,
      'cacheKey': cacheKey,
    });
    final arr = (result is String ? jsonDecode(result) : result) as List;
    return arr.map((e) => _entryFromMap(e as Map<String, dynamic>)).toList();
  }

  /// Shared deserialiser used by `listAll`, `listChunks`, and `getEntry`
  /// so the `requestDefaults` parsing only lives in one place. Native
  /// plugins emit the same JSON shape (see `entryToDict` /
  /// `appendRequestDefaultsJson`) regardless of which call surfaced it.
  CacheEntry _entryFromMap(Map<String, dynamic> m) {
    final rawDefaults = m['requestDefaults'];
    final defaults = rawDefaults is Map
        ? RequestDefaults.fromMap(Map<String, dynamic>.from(rawDefaults))
        : const RequestDefaults();
    return CacheEntry(
      cacheKey: m['cacheKey'] as String? ?? '',
      url: m['url'] as String? ?? '',
      totalSize: (m['totalSize'] as num?)?.toInt() ?? 0,
      cachedBytes: (m['cachedBytes'] as num?)?.toInt() ?? 0,
      complete: m['complete'] as bool? ?? false,
      createdAt: (m['createdAt'] as num?)?.toInt() ?? 0,
      lastAccessedAt: (m['lastAccessedAt'] as num?)?.toInt() ?? 0,
      expiresAt: (m['expiresAt'] as num?)?.toInt() ?? 0,
      pinned: m['pinned'] as bool? ?? false,
      chunkIndex: (m['chunkIndex'] as num?)?.toInt() ?? -1,
      chunkCount: (m['chunkCount'] as num?)?.toInt() ?? 0,
      cachedChunkCount: (m['cachedChunkCount'] as num?)?.toInt() ?? 0,
      videoEvictionMode: VideoShape.fromWire(m['videoEvictionMode'] as String?),
      filename: m['filename'] as String?,
      tags:
          (m['tags'] as List?)?.whereType<String>().toList(growable: false) ??
          const [],
      requestDefaults: defaults,
    );
  }

  Future<bool> setVideoEvictionMode(String cacheKey, VideoShape mode) async {
    _checkDisposed();
    return await _channel.invokeMethod<bool>('setVideoEvictionMode', {
          'cachePtr': _cachePtr,
          'cacheKey': cacheKey,
          'mode': mode.wireValue,
        }) ??
        false;
  }

  Future<void> markActive() async {
    _checkDisposed();
    await _channel.invokeMethod('markActive', {'cachePtr': _cachePtr});
  }

  Future<void> flushIndex() async {
    _checkDisposed();
    await _channel.invokeMethod('flushIndex', {'cachePtr': _cachePtr});
  }

  Future<int> checkStoragePressure({
    int deviceFreeBytes = -1,
    bool signalled = false,
  }) async {
    _checkDisposed();
    final result = await _channel.invokeMethod('checkStoragePressure', {
      'cachePtr': _cachePtr,
      'deviceFreeBytes': deviceFreeBytes,
      'signalled': signalled,
    });
    return (result as num?)?.toInt() ?? 0;
  }

  Future<void> cancelAllDownloads() async {
    _checkDisposed();
    await _channel.invokeMethod('cancelAllDownloads', {'cachePtr': _cachePtr});
  }

  Future<int> runProactiveSweep() async {
    _checkDisposed();
    return await _channel.invokeMethod<int>('runProactiveSweep', {
          'cachePtr': _cachePtr,
        }) ??
        0;
  }

  Future<int> runIdleSweep() async {
    _checkDisposed();
    return await _channel.invokeMethod<int>('runIdleSweep', {
          'cachePtr': _cachePtr,
        }) ??
        0;
  }

  Future<int> runBackgroundSweep() async {
    _checkDisposed();
    return await _channel.invokeMethod<int>('runBackgroundSweep', {
          'cachePtr': _cachePtr,
        }) ??
        0;
  }

  Future<int> invalidateMany(
    List<String> cacheKeys, {
    InvalidationMode mode = InvalidationMode.hard,
  }) async {
    _checkDisposed();
    if (cacheKeys.isEmpty) return 0;
    return await _channel.invokeMethod<int>('invalidateMany', {
          'cachePtr': _cachePtr,
          'cacheKeys': cacheKeys,
          'soft': mode == InvalidationMode.soft,
        }) ??
        0;
  }

  Future<int> invalidateByTag(
    String tag, {
    InvalidationMode mode = InvalidationMode.hard,
  }) async {
    _checkDisposed();
    return await _channel.invokeMethod<int>('invalidateByTag', {
          'cachePtr': _cachePtr,
          'tag': tag,
          'soft': mode == InvalidationMode.soft,
        }) ??
        0;
  }

  /// The native side answers with the core's result as JSON - see
  /// `NativeBridge.revalidate` / `revalidate` in the iOS plugin.
  Future<RevalidateResult> revalidate(
    String cacheKey, {
    bool force = false,
  }) async {
    _checkDisposed();
    final json = await _channel.invokeMethod<String>('revalidate', {
      'cachePtr': _cachePtr,
      'cacheKey': cacheKey,
      'force': force,
    });
    final r = jsonDecode(json!) as Map<String, dynamic>;
    final status = RevalidateStatus.fromWireName(r['status'] as String?);
    final result = RevalidateResult(
      status: status,
      cacheKey: r['cacheKey'] as String? ?? cacheKey,
      error: r['error'] as String?,
      errorCode: r['errorCode'] as String?,
      reason: r['reason'] as String?,
    );
    if (!result.settled) return result;
    return RevalidateResult(
      status: status,
      cacheKey: result.cacheKey,
      entry: await getEntry(result.cacheKey),
    );
  }

  Future<void> clear() async {
    _checkDisposed();
    await _channel.invokeMethod('clear', {'cachePtr': _cachePtr});
  }

  Future<CacheStats> stats() async {
    _checkDisposed();
    final json = await _channel.invokeMethod<String>('getStats', {
      'cachePtr': _cachePtr,
    });
    final s = jsonDecode(json!) as Map<String, dynamic>;
    return CacheStats(
      totalSizeBytes: (s['totalSizeBytes'] as num?)?.toInt() ?? 0,
      maxSizeBytes: (s['maxSizeBytes'] as num?)?.toInt() ?? 0,
      entryCount: (s['entryCount'] as num?)?.toInt() ?? 0,
      usagePercent: (s['usagePercent'] as num?)?.toDouble() ?? 0,
      activeDownloads: (s['activeDownloads'] as num?)?.toInt() ?? 0,
      queuedDownloads: (s['queuedDownloads'] as num?)?.toInt() ?? 0,
    );
  }

  Future<CacheMetrics> metrics() async {
    _checkDisposed();
    final json = await _channel.invokeMethod<String>('getMetrics', {
      'cachePtr': _cachePtr,
    });
    final m = jsonDecode(json!) as Map<String, dynamic>;
    return CacheMetrics(
      totalRequests: (m['totalRequests'] as num?)?.toInt() ?? 0,
      cacheHits: (m['cacheHits'] as num?)?.toInt() ?? 0,
      cacheMisses: (m['cacheMisses'] as num?)?.toInt() ?? 0,
      hitRate: (m['hitRate'] as num?)?.toDouble() ?? 0,
      totalBytesDownloaded: (m['totalBytesDownloaded'] as num?)?.toInt() ?? 0,
      totalBytesServedFromCache:
          (m['totalBytesServedFromCache'] as num?)?.toInt() ?? 0,
      bandwidthSaved: (m['bandwidthSaved'] as num?)?.toInt() ?? 0,
      bandwidthSavedPercent:
          (m['bandwidthSavedPercent'] as num?)?.toDouble() ?? 0,
      avgCacheLatencyMs: (m['avgCacheLatencyMs'] as num?)?.toDouble() ?? 0,
      avgNetworkLatencyMs: (m['avgNetworkLatencyMs'] as num?)?.toDouble() ?? 0,
      totalErrors: (m['totalErrors'] as num?)?.toInt() ?? 0,
      totalRetries: (m['totalRetries'] as num?)?.toInt() ?? 0,
      failedDownloads: (m['failedDownloads'] as num?)?.toInt() ?? 0,
      activeDownloads: (m['activeDownloads'] as num?)?.toInt() ?? 0,
      queuedDownloads: (m['queuedDownloads'] as num?)?.toInt() ?? 0,
      completedDownloads: (m['completedDownloads'] as num?)?.toInt() ?? 0,
      suppressedRequests: (m['suppressedRequests'] as num?)?.toInt() ?? 0,
      activeFailures: (m['activeFailures'] as num?)?.toInt() ?? 0,
    );
  }

  Future<void> resetMetrics() async {
    _checkDisposed();
    await _channel.invokeMethod('resetMetrics', {'cachePtr': _cachePtr});
  }

  Future<FailureRecord?> getFailure(String urlOrCacheKey) async {
    _checkDisposed();
    final json = await _channel.invokeMethod<String>('getFailure', {
      'cachePtr': _cachePtr,
      'urlOrCacheKey': urlOrCacheKey,
    });
    if (json == null || json.isEmpty) return null;
    return FailureRecord.fromJson(jsonDecode(json) as Map<String, dynamic>);
  }

  Future<bool> clearFailure(String urlOrCacheKey) async {
    _checkDisposed();
    final cleared = await _channel.invokeMethod<bool>('clearFailure', {
      'cachePtr': _cachePtr,
      'urlOrCacheKey': urlOrCacheKey,
    });
    return cleared ?? false;
  }

  Future<int> clearFailures() async {
    _checkDisposed();
    final count = await _channel.invokeMethod<int>('clearFailures', {
      'cachePtr': _cachePtr,
    });
    return count ?? 0;
  }

  Future<List<CacheEntry>> listAll() async {
    _checkDisposed();
    final json = await _channel.invokeMethod<String>('listAll', {
      'cachePtr': _cachePtr,
    });
    final arr = jsonDecode(json!) as List<dynamic>;
    return arr
        .map((e) => _entryFromMap(Map<String, dynamic>.from(e as Map)))
        .toList();
  }

  Future<CacheEntry?> getEntry(String cacheKey) async {
    _checkDisposed();
    final json = await _channel.invokeMethod<String?>('getEntry', {
      'cachePtr': _cachePtr,
      'cacheKey': cacheKey,
    });
    if (json == null) return null;
    final m = jsonDecode(json) as Map<String, dynamic>;
    return _entryFromMap(m);
  }

  Future<SyncResult> sync({bool? removeOrphans}) async {
    _checkDisposed();
    final json = await _channel.invokeMethod<String>('sync', {
      'cachePtr': _cachePtr,
      // Omitted stays omitted, so the plugin can tell "I didn't say" from
      // "I said no" and fall back to the cache's configured policy.
      'removeOrphans': ?removeOrphans,
    });
    final s = jsonDecode(json!) as Map<String, dynamic>;
    return SyncResult(
      orphanedEntries: (s['orphanedEntries'] as num?)?.toInt() ?? 0,
      orphanedFiles: (s['orphanedFiles'] as num?)?.toInt() ?? 0,
      removedFiles: (s['removedFiles'] as num?)?.toInt() ?? 0,
      repairedEntries: (s['repairedEntries'] as num?)?.toInt() ?? 0,
    );
  }

  Future<void> enqueueDownload(
    String cacheKey,
    String url, {
    int fromBytes = -1,
    int toBytes = -1,
    int priority = 1,
  }) async {
    _checkDisposed();
    await _channel.invokeMethod('enqueueDownload', {
      'cachePtr': _cachePtr,
      'cacheKey': cacheKey,
      'url': url,
      'fromBytes': fromBytes,
      'toBytes': toBytes,
      'priority': priority,
    });
  }

  /// [requestId] withdraws just that caller, stopping the download only if
  /// nobody else is waiting on it. Omitted / 0 = stop it regardless.
  Future<void> cancelDownload(String cacheKey, {int requestId = 0}) async {
    _checkDisposed();
    await _channel.invokeMethod('cancelDownload', {
      'cachePtr': _cachePtr,
      'cacheKey': cacheKey,
      if (requestId != 0) 'requestId': requestId,
    });
  }

  /// Reprioritise an in-flight download. `priority` uses the same int
  /// mapping as [DownloadPriority.value] (0=high, 1=normal, 2=low,
  /// 3=background). No-op when the key has no in-flight download
  /// (engine-side guard) so the channel call is always safe.
  Future<void> setPriority(String cacheKey, DownloadPriority priority) async {
    _checkDisposed();
    await _channel.invokeMethod('setPriority', {
      'cachePtr': _cachePtr,
      'cacheKey': cacheKey,
      'priority': priority.value,
    });
  }

  /// Subscription-driven producer cadence (design §10). The Dart aggregator
  /// (`ProgressCadence`) computed the finest `everyMs` across live subscribers
  /// of `(kind, key)` and pushes the resolved value here; the native plugin
  /// forwards it to the C++ coalescer. `kind`: 0=downloadProgress,
  /// 1=cacheProgress; `cacheKey` = cache key or `"*"`; a negative `intervalMs` /
  /// `minBytes` inherits the configured default. Fire-and-forget.
  Future<void> setProgressCadence(
    int kind,
    String cacheKey,
    int intervalMs,
    int minBytes,
  ) async {
    _checkDisposed();
    await _channel.invokeMethod('setProgressCadence', {
      'cachePtr': _cachePtr,
      'kind': kind,
      'cacheKey': cacheKey,
      'intervalMs': intervalMs,
      'minBytes': minBytes,
    });
  }

  /// Relax a cadence override set via [setProgressCadence] back to the default.
  Future<void> clearProgressCadence(int kind, String cacheKey) async {
    _checkDisposed();
    await _channel.invokeMethod('clearProgressCadence', {
      'cachePtr': _cachePtr,
      'kind': kind,
      'cacheKey': cacheKey,
    });
  }

  /// Resolve the cache key for `(url, options)` *without* dispatching
  /// a fetch. Honours the explicit-cacheKey precedence and the
  /// `includeQueryString` cache-default fallback exactly as `get(...)`
  /// does. Used by [Handle] to install per-key listeners
  /// before the fetch dispatches so a fast cache-hit can't fire
  /// events between the two calls.
  Future<String> resolveCacheKey(String url, GetOptions opts) async {
    _checkDisposed();
    final resolved = await _channel.invokeMethod<String>('resolveCacheKey', {
      'cachePtr': _cachePtr,
      'url': url,
      'cacheKey': opts.cacheKey,
      // Tri-state: -1 = inherit cache default, 0 = false, 1 = true.
      // Matches the C++ `GetOptions.includeQueryString` field directly
      // so the channel call doesn't need to massage the value.
      'includeQueryString': opts.includeQueryString == null
          ? -1
          : (opts.includeQueryString! ? 1 : 0),
    });
    if (resolved == null) {
      // Falling back to the raw URL is right - a key is better than an
      // exception here - but it silently changes which key a listener attaches
      // to, so the mismatch is worth a record.
      _log.warn(
        LogEvents.bridgeCallFailed,
        () => {
          LogFields.method: 'resolveCacheKey',
          LogFields.url: url,
          LogFields.reason: 'null-result',
        },
      );
    }
    return resolved ?? url;
  }

  Future<int> createSession(
    String cacheKey,
    String url,
    int downloadMode,
    CacheStrategy cacheStrategy,
  ) async {
    _checkDisposed();
    final ptr = await _channel.invokeMethod<int>('createSession', {
      'cachePtr': _cachePtr,
      'cacheKey': cacheKey,
      'url': url,
      'downloadMode': downloadMode,
      'cacheStrategy': cacheStrategy.type,
    });
    return _checkedSessionPtr(ptr, cacheKey, 'createSession');
  }

  /// A session handle of 0 is a failed `createSession` that every later call
  /// will quietly no-op against, which is a hard thing to diagnose from the
  /// symptom (a video that simply never buffers).
  int _checkedSessionPtr(int? ptr, String cacheKey, String method) {
    if (ptr == null || ptr == 0) {
      _log.error(
        LogEvents.bridgeCallFailed,
        () => {
          LogFields.method: method,
          LogFields.cacheKey: cacheKey,
          LogFields.reason: ptr == null ? 'null-result' : 'null-session',
        },
      );
      return 0;
    }
    return ptr;
  }

  /// Streaming with the full per-request option bundle, serialized the same
  /// way as [get] so the native plugin can reuse its option marshalling and
  /// the streamed video becomes a first-class cache entry. Streaming-only
  /// knobs (the video shape, prefetch, `fetchAheadSeconds`) all live on
  /// [StreamingSessionOptions].
  Future<int> createSessionWithOptions(
    String cacheKey,
    String url,
    int downloadMode,
    CacheStrategy cacheStrategy,
    StreamingSessionOptions opts,
  ) async {
    _checkDisposed();
    final ptr = await _channel.invokeMethod<int>('createSessionWithOptions', {
      'cachePtr': _cachePtr,
      'cacheKey': cacheKey,
      'url': url,
      'downloadMode': downloadMode,
      ..._strategyArgs(opts.strategy ?? cacheStrategy),
      'ttl': opts.ttl ?? -1,
      'optionsCacheKey': opts.cacheKey,
      'ignoreServerHeaders': opts.ignoreServerHeaders ? 1 : 0,
      'tags': opts.tags,
      'headerKeys': opts.headers.keys.toList(),
      'headerValues': opts.headers.values.toList(),
      'pinned': opts.pinned,
      'priority': opts.priority.value,
      if (opts.includeQueryString != null)
        'includeQueryString': opts.includeQueryString,
      if (opts.retry != null)
        'retryConfigJson': jsonEncode(opts.retry!.toJson()),
      ..._timeoutArgs(opts.timeouts),
      if (opts.maxInMemoryBodyBytes != null)
        'maxInMemoryBodyBytes': opts.maxInMemoryBodyBytes,
      if (opts.prefetchBytes != 0) 'prefetchBytes': opts.prefetchBytes,
      if (opts.prefetchSeconds != 0) 'prefetchSeconds': opts.prefetchSeconds,
      // Seconds - the C++ core converts to ms internally. Do NOT scale here.
      if (opts.fetchAheadSeconds != 0)
        'fetchAheadSeconds': opts.fetchAheadSeconds,
      // Omitted when unset, so the core keeps "not specified" apart from an
      // explicit `whole` (only the latter refuses chunk eviction).
      if (opts.videoStorageMode != null)
        'videoStorageMode': opts.videoStorageMode!.wireValue,
      if (opts.videoEvictionMode != null)
        'videoEvictionMode': opts.videoEvictionMode!.wireValue,
      if (opts.chunkSizeBytes != 0) 'chunkSizeBytes': opts.chunkSizeBytes,
    });
    return _checkedSessionPtr(ptr, cacheKey, 'createSessionWithOptions');
  }

  /// Detached feed-warm - registers the entry + warms the head
  /// (`opts.prefetchBytes`/`prefetchSeconds`), then forgets it. Serialized like
  /// [createSessionWithOptions] minus the download mode (always progressive for
  /// a feed warm); returns nothing.
  Future<void> prefetchStream(
    String cacheKey,
    String url,
    StreamingSessionOptions opts,
  ) async {
    _checkDisposed();
    await _channel.invokeMethod('prefetchStream', {
      'cachePtr': _cachePtr,
      'cacheKey': cacheKey,
      'url': url,
      'bytes': opts.prefetchBytes,
      'seconds': opts.prefetchSeconds,
      ..._strategyArgs(opts.strategy),
      'ttl': opts.ttl ?? -1,
      'optionsCacheKey': opts.cacheKey,
      'ignoreServerHeaders': opts.ignoreServerHeaders ? 1 : 0,
      'tags': opts.tags,
      'headerKeys': opts.headers.keys.toList(),
      'headerValues': opts.headers.values.toList(),
      'pinned': opts.pinned,
      'priority': opts.priority.value,
      if (opts.includeQueryString != null)
        'includeQueryString': opts.includeQueryString,
      if (opts.retry != null)
        'retryConfigJson': jsonEncode(opts.retry!.toJson()),
      ..._timeoutArgs(opts.timeouts),
      if (opts.maxInMemoryBodyBytes != null)
        'maxInMemoryBodyBytes': opts.maxInMemoryBodyBytes,
      if (opts.prefetchBytes != 0) 'prefetchBytes': opts.prefetchBytes,
      if (opts.prefetchSeconds != 0) 'prefetchSeconds': opts.prefetchSeconds,
      // Seconds - the C++ core converts to ms internally. Do NOT scale here.
      if (opts.fetchAheadSeconds != 0)
        'fetchAheadSeconds': opts.fetchAheadSeconds,
      // Omitted when unset, so the core keeps "not specified" apart from an
      // explicit `whole` (only the latter refuses chunk eviction).
      if (opts.videoStorageMode != null)
        'videoStorageMode': opts.videoStorageMode!.wireValue,
      if (opts.videoEvictionMode != null)
        'videoEvictionMode': opts.videoEvictionMode!.wireValue,
      if (opts.chunkSizeBytes != 0) 'chunkSizeBytes': opts.chunkSizeBytes,
      // Adaptive (HLS/DASH) URLs warm the rendition the player's ABR cap
      // selects; the native side parses it. No-op for progressive URLs.
      if (opts.bitrate != null && opts.bitrate!.isNotEmpty)
        'bitrate': opts.bitrate,
    });
  }

  Future<void> destroySession(int sessionPtr) async {
    await _channel.invokeMethod('destroySession', {'sessionPtr': sessionPtr});
  }

  Future<Uint8List> readBlocking(
    String cacheKey,
    int fromBytes,
    int toBytes,
  ) async {
    _checkDisposed();
    final size = toBytes - fromBytes;
    if (size <= 0) return Uint8List(0);
    final result = await _channel.invokeMethod<Uint8List>('readBlocking', {
      'cachePtr': _cachePtr,
      'cacheKey': cacheKey,
      'offset': fromBytes,
      'length': size,
    });
    if (result == null) {
      // Zero bytes is how this reports both "read failed" and "nothing there",
      // and a player treats the second as end-of-stream. Say which it was.
      _log.warn(
        LogEvents.storageReadFailed,
        () => {
          LogFields.cacheKey: cacheKey,
          LogFields.fromBytes: fromBytes,
          LogFields.rangeLength: size,
          LogFields.reason: 'null-result',
        },
      );
      return Uint8List(0);
    }
    if (result.length < size) {
      _log.debug(
        LogEvents.storageReadFailed,
        () => {
          LogFields.cacheKey: cacheKey,
          LogFields.fromBytes: fromBytes,
          LogFields.rangeLength: size,
          LogFields.bytes: result.length,
          LogFields.reason: 'short-read',
        },
      );
    }
    return result;
  }

  Future<void> requestRange(int sessionPtr, int fromBytes, int toBytes) async {
    await _channel.invokeMethod('requestRange', {
      'sessionPtr': sessionPtr,
      'fromBytes': fromBytes,
      'toBytes': toBytes,
    });
  }

  Future<void> sessionPlayerIdle(int sessionPtr) async {
    await _channel.invokeMethod('sessionPlayerIdle', {
      'sessionPtr': sessionPtr,
    });
  }

  /// A player's read of what the session streams - a network-only session's
  /// bytes live in its memory buffer, never under the key.
  Future<Uint8List> sessionReadBlocking(
    int sessionPtr,
    int fromBytes,
    int toBytes,
  ) async {
    _checkDisposed();
    final size = toBytes - fromBytes;
    if (size <= 0) return Uint8List(0);
    final result = await _channel
        .invokeMethod<Uint8List>('sessionReadBlocking', {
          'cachePtr': _cachePtr,
          'sessionPtr': sessionPtr,
          'offset': fromBytes,
          'length': size,
        });
    if (result == null) {
      _log.warn(
        LogEvents.storageReadFailed,
        () => {
          LogFields.fromBytes: fromBytes,
          LogFields.rangeLength: size,
          LogFields.reason: 'null-result',
        },
      );
      return Uint8List(0);
    }
    return result;
  }

  Future<int> sessionTotalSize(int sessionPtr) async {
    return await _channel.invokeMethod<int>('sessionTotalSize', {
          'sessionPtr': sessionPtr,
        }) ??
        -1;
  }

  Future<int> getTotalSize(String cacheKey) async {
    _checkDisposed();
    return await _channel.invokeMethod<int>('getTotalSize', {
          'cachePtr': _cachePtr,
          'cacheKey': cacheKey,
        }) ??
        0;
  }

  Future<List<ByteRange>> bufferedRanges(String cacheKey) async {
    _checkDisposed();
    final result = await _channel.invokeMethod<List>('getBufferedRanges', {
      'cachePtr': _cachePtr,
      'cacheKey': cacheKey,
    });
    if (result == null || result.isEmpty) return [];
    final ranges = <ByteRange>[];
    for (int i = 0; i < result.length - 1; i += 2) {
      ranges.add(
        ByteRange(
          fromBytes: (result[i] as num).toInt(),
          toBytes: (result[i + 1] as num).toInt(),
        ),
      );
    }
    return ranges;
  }

  // ── Composite / members (Layer 2) ──────────────────────────────────────

  Future<void> compositeWriteMember(
    String parentCacheKey,
    String memberId,
    Uint8List data,
    int ttlSec,
  ) async {
    _checkDisposed();
    await _channel.invokeMethod('compositeWriteMember', {
      'cachePtr': _cachePtr,
      'parentCacheKey': parentCacheKey,
      'memberId': memberId,
      'data': data,
      'ttlSec': ttlSec,
    });
  }

  Future<Uint8List?> compositeReadMember(
    String parentCacheKey,
    String memberId,
  ) async {
    _checkDisposed();
    return _channel.invokeMethod<Uint8List>('compositeReadMember', {
      'cachePtr': _cachePtr,
      'parentCacheKey': parentCacheKey,
      'memberId': memberId,
    });
  }

  Future<bool> compositeHasMember(
    String parentCacheKey,
    String memberId,
  ) async {
    _checkDisposed();
    return await _channel.invokeMethod<bool>('compositeHasMember', {
          'cachePtr': _cachePtr,
          'parentCacheKey': parentCacheKey,
          'memberId': memberId,
        }) ??
        false;
  }

  Future<List<CompositeMemberInfo>> compositeListMembers(
    String parentCacheKey,
  ) async {
    _checkDisposed();
    final json = await _channel.invokeMethod<String>('compositeListMembers', {
      'cachePtr': _cachePtr,
      'parentCacheKey': parentCacheKey,
    });
    if (json == null || json.isEmpty) return [];
    final arr = jsonDecode(json) as List<dynamic>;
    return arr.map((e) {
      final m = e as Map<String, dynamic>;
      return CompositeMemberInfo(
        id: m['id'] as String,
        offset: (m['offset'] as num).toInt(),
        length: (m['len'] as num).toInt(),
        present: m['present'] == true || m['present'] == 1,
      );
    }).toList();
  }

  Future<void> compositeEvictMember(
    String parentCacheKey,
    String memberId,
  ) async {
    _checkDisposed();
    await _channel.invokeMethod('compositeEvictMember', {
      'cachePtr': _cachePtr,
      'parentCacheKey': parentCacheKey,
      'memberId': memberId,
    });
  }

  // ── Composite Layer-1 offset chunks ────────────────────────────────────

  Future<void> compositeWriteChunk(
    String cacheKey,
    int offset,
    Uint8List data,
  ) async {
    _checkDisposed();
    await _channel.invokeMethod('compositeWriteChunk', {
      'cachePtr': _cachePtr,
      'cacheKey': cacheKey,
      'offset': offset,
      'data': data,
    });
  }

  Future<Uint8List?> compositeReadChunk(
    String cacheKey,
    int offset,
    int length,
  ) async {
    _checkDisposed();
    return _channel.invokeMethod<Uint8List>('compositeReadChunk', {
      'cachePtr': _cachePtr,
      'cacheKey': cacheKey,
      'offset': offset,
      'length': length,
    });
  }

  Future<List<ByteRange>> compositeRanges(String cacheKey) async {
    _checkDisposed();
    final result = await _channel.invokeMethod<List>('compositeGetRanges', {
      'cachePtr': _cachePtr,
      'cacheKey': cacheKey,
    });
    if (result == null || result.isEmpty) return [];
    final ranges = <ByteRange>[];
    for (int i = 0; i < result.length - 1; i += 2) {
      ranges.add(
        ByteRange(
          fromBytes: (result[i] as num).toInt(),
          toBytes: (result[i + 1] as num).toInt(),
        ),
      );
    }
    return ranges;
  }

  Future<void> compositeEvictChunk(
    String cacheKey,
    int offset,
    int length,
  ) async {
    _checkDisposed();
    await _channel.invokeMethod('compositeEvictChunk', {
      'cachePtr': _cachePtr,
      'cacheKey': cacheKey,
      'offset': offset,
      'length': length,
    });
  }

  // ── VideoMemberStore ───────────────────────────────────────────────────

  Future<int> createVideoMemberStore(VideoMemberStoreConfig config) async {
    _checkDisposed();
    return await _channel.invokeMethod<int>('createVideoMemberStore', {
          'cachePtr': _cachePtr,
          'strategy': config.strategy.type,
          'manifestTtl': config.manifestTtl ?? -1,
          'segmentTtl': config.segmentTtl ?? -1,
          'keyTtl': config.keyTtl ?? -1,
          'headerKeys': config.headers.keys.toList(),
          'headerValues': config.headers.values.toList(),
          'includeQueryString': config.includeQueryString ? 1 : 0,
          'cacheKey': config.cacheKey,
          'videoEvictionMode': config.videoEvictionMode?.wireValue,
          'chunkSizeBytes': config.chunkSizeBytes,
          'format': config.format,
          'ttl': config.ttl ?? -1,
          'tags': config.tags,
          'pinned': config.pinned ? 1 : 0,
          'priority': config.priority?.value ?? -1,
          'credentials': config.credentials,
          'version': config.version,
          'ignoreServerHeaders': config.ignoreServerHeaders == null
              ? -1
              : (config.ignoreServerHeaders! ? 1 : 0),
          'retryConfigJson': config.retry == null
              ? null
              : jsonEncode(config.retry!.toJson()),
          ..._timeoutArgs(config.timeouts),
        }) ??
        0;
  }

  Future<void> destroyVideoMemberStore(int storePtr) async {
    await _channel.invokeMethod('destroyVideoMemberStore', {
      'storePtr': storePtr,
    });
  }

  Future<void> videoMemberNote(
    int storePtr,
    String url,
    bool isManifest,
  ) async {
    await _channel.invokeMethod('videoMemberNote', {
      'storePtr': storePtr,
      'url': url,
      'isManifest': isManifest,
    });
  }

  Future<String> videoMemberParentCacheKey(int storePtr) async {
    return await _channel.invokeMethod<String>('videoMemberParentCacheKey', {
          'storePtr': storePtr,
        }) ??
        '';
  }

  Future<String> videoMemberId(
    int storePtr,
    String url,
    int fromBytes,
    int toBytes,
  ) async {
    return await _channel.invokeMethod<String>('videoMemberId', {
          'storePtr': storePtr,
          'url': url,
          'fromBytes': fromBytes,
          'toBytes': toBytes,
        }) ??
        '';
  }

  Future<Uint8List?> videoMemberRead(
    int storePtr,
    String url,
    int fromBytes,
    int toBytes,
  ) async {
    return _channel.invokeMethod<Uint8List>('videoMemberRead', {
      'storePtr': storePtr,
      'url': url,
      'fromBytes': fromBytes,
      'toBytes': toBytes,
    });
  }

  Future<void> videoMemberWrite(
    int storePtr,
    String url,
    Uint8List data,
    int kind,
    int fromBytes,
    int toBytes,
  ) async {
    await _channel.invokeMethod('videoMemberWrite', {
      'storePtr': storePtr,
      'url': url,
      'data': data,
      'kind': kind,
      'fromBytes': fromBytes,
      'toBytes': toBytes,
    });
  }

  Future<Uint8List?> videoMemberFetchThrough(
    int storePtr,
    String url,
    int kind,
    int fromBytes,
    int toBytes,
  ) async {
    return _channel.invokeMethod<Uint8List>('videoMemberFetchThrough', {
      'storePtr': storePtr,
      'url': url,
      'kind': kind,
      'fromBytes': fromBytes,
      'toBytes': toBytes,
    });
  }

  Future<String> videoMemberSignUrl(
    int storePtr,
    String url,
    bool forceRefresh,
  ) async {
    final signed = await _channel.invokeMethod<String>('videoMemberSignUrl', {
      'storePtr': storePtr,
      'url': url,
      'forceRefresh': forceRefresh,
    });
    if (signed == null) {
      // The unsigned URL is the only fallback available, and it will very
      // likely 403 - which reads as a network failure unless this says why.
      _log.warn(
        LogEvents.signedUrlResolveFailed,
        () => {LogFields.url: url, LogFields.reason: 'null-result'},
      );
    }
    return signed ?? url;
  }

  Future<void> videoMemberInvalidateSignedUrl(int storePtr, String url) async {
    await _channel.invokeMethod('videoMemberInvalidateSignedUrl', {
      'storePtr': storePtr,
      'url': url,
    });
  }

  Future<WarmSectionResult> warmVideoSection(
    int storePtr,
    String url,
    double fromSeconds,
    double toSeconds,
    BitrateWire wire,
  ) async {
    final r = await _channel
        .invokeMethod<Map<dynamic, dynamic>>('warmVideoSection', {
          'cachePtr': _cachePtr,
          'storePtr': storePtr,
          'manifestUrl': url,
          'fromSeconds': fromSeconds,
          'toSeconds': toSeconds,
          'variantPreference': wire.preference,
          'maxBitrate': wire.maxBitrate,
        });
    return WarmSectionResult(
      (r?['membersWarmed'] as num?)?.toInt() ?? 0,
      (r?['membersFailed'] as num?)?.toInt() ?? 0,
    );
  }

  Future<int> onEvent(int eventType) async {
    _checkDisposed();
    final id =
        await _channel.invokeMethod<int>('onEvent', {
          'cachePtr': _cachePtr,
          'eventType': eventType,
        }) ??
        0;
    _listenerIds.add(id);
    return id;
  }

  Future<void> removeEvent(int listenerId) async {
    _checkDisposed();
    await _channel.invokeMethod('removeEvent', {
      'cachePtr': _cachePtr,
      'listenerId': listenerId,
    });
    _listenerIds.remove(listenerId);
  }

  void _checkDisposed() {
    if (_disposed) throw StateError('MediaCache has been disposed');
  }
}
