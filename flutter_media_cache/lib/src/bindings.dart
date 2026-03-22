import 'dart:ffi';
import 'dart:io' show Platform;
import 'package:ffi/ffi.dart';

typedef McCreateNative = Pointer<Void> Function(
    Pointer<Utf8> basePath, Int64 maxSize);
typedef McCreateDart = Pointer<Void> Function(
    Pointer<Utf8> basePath, int maxSize);

typedef McDestroyNative = Void Function(Pointer<Void> cache);
typedef McDestroyDart = void Function(Pointer<Void> cache);

final class McGetResult extends Struct {
  external Pointer<Utf8> uri;
  @Int32()
  external int fromCache;
  @Int64()
  external int sizeBytes;
  external Pointer<Utf8> key;
}

typedef McGetNative = McGetResult Function(
    Pointer<Void> cache, Pointer<Utf8> url, Int32 strategy, Int64 ttl);
typedef McGetDart = McGetResult Function(
    Pointer<Void> cache, Pointer<Utf8> url, int strategy, int ttl);

typedef McHasNative = Int32 Function(Pointer<Void> cache, Pointer<Utf8> key);
typedef McHasDart = int Function(Pointer<Void> cache, Pointer<Utf8> key);

typedef McInvalidateNative = Void Function(
    Pointer<Void> cache, Pointer<Utf8> key);
typedef McInvalidateDart = void Function(
    Pointer<Void> cache, Pointer<Utf8> key);

typedef McInvalidateByTagNative = Int32 Function(
    Pointer<Void> cache, Pointer<Utf8> tag);
typedef McInvalidateByTagDart = int Function(
    Pointer<Void> cache, Pointer<Utf8> tag);

typedef McClearNative = Void Function(Pointer<Void> cache);
typedef McClearDart = void Function(Pointer<Void> cache);

final class McStats extends Struct {
  @Int64()
  external int totalSize;
  @Int64()
  external int maxSize;
  @Int32()
  external int entryCount;
  @Int32()
  external int activeDownloads;
  @Int32()
  external int queuedDownloads;
}

typedef McGetStatsNative = McStats Function(Pointer<Void> cache);
typedef McGetStatsDart = McStats Function(Pointer<Void> cache);

final class McMetrics extends Struct {
  @Int64()
  external int totalRequests;
  @Int64()
  external int cacheHits;
  @Int64()
  external int cacheMisses;
  @Double()
  external double hitRate;
  @Int64()
  external int totalBytesDownloaded;
  @Int64()
  external int totalBytesServedFromCache;
  @Int64()
  external int bandwidthSaved;
  @Double()
  external double bandwidthSavedPercent;
  @Double()
  external double avgCacheLatencyMs;
  @Double()
  external double avgNetworkLatencyMs;
  @Int64()
  external int totalErrors;
  @Int64()
  external int failedDownloads;
  @Int32()
  external int activeDownloads;
  @Int32()
  external int completedDownloads;
}

typedef McGetMetricsNative = McMetrics Function(Pointer<Void> cache);
typedef McGetMetricsDart = McMetrics Function(Pointer<Void> cache);

typedef McResetMetricsNative = Void Function(Pointer<Void> cache);
typedef McResetMetricsDart = void Function(Pointer<Void> cache);

final class McEntry extends Struct {
  external Pointer<Utf8> key;
  external Pointer<Utf8> url;
  @Int64()
  external int totalSize;
  @Int64()
  external int cachedBytes;
  @Int32()
  external int complete;
  @Int64()
  external int createdAt;
  @Int64()
  external int lastAccessedAt;
  @Int64()
  external int expiresAt;
}

typedef McEntryCountNative = Int32 Function(Pointer<Void> cache);
typedef McEntryCountDart = int Function(Pointer<Void> cache);

typedef McListAllNative = Int32 Function(
    Pointer<Void> cache, Pointer<McEntry> entries, Int32 maxEntries);
typedef McListAllDart = int Function(
    Pointer<Void> cache, Pointer<McEntry> entries, int maxEntries);

final class McSyncResult extends Struct {
  @Int32()
  external int orphanedEntries;
  @Int32()
  external int orphanedFiles;
  @Int32()
  external int removedFiles;
}

typedef McSyncNative = McSyncResult Function(
    Pointer<Void> cache, Int32 removeOrphans);
typedef McSyncDart = McSyncResult Function(
    Pointer<Void> cache, int removeOrphans);

typedef McEnqueueDownloadNative = Void Function(
    Pointer<Void> cache,
    Pointer<Utf8> key,
    Pointer<Utf8> url,
    Int64 rangeStart,
    Int64 rangeEnd,
    Int32 priority);
typedef McEnqueueDownloadDart = void Function(Pointer<Void> cache,
    Pointer<Utf8> key, Pointer<Utf8> url, int rangeStart, int rangeEnd, int priority);

typedef McCancelDownloadNative = Void Function(
    Pointer<Void> cache, Pointer<Utf8> key);
typedef McCancelDownloadDart = void Function(
    Pointer<Void> cache, Pointer<Utf8> key);

typedef McCreateSessionNative = Pointer<Void> Function(
    Pointer<Void> cache, Pointer<Utf8> key, Pointer<Utf8> url);
typedef McCreateSessionDart = Pointer<Void> Function(
    Pointer<Void> cache, Pointer<Utf8> key, Pointer<Utf8> url);

typedef McDestroySessionNative = Void Function(Pointer<Void> session);
typedef McDestroySessionDart = void Function(Pointer<Void> session);

typedef McReadBlockingNative = Int32 Function(Pointer<Void> cache,
    Pointer<Utf8> key, Int64 start, Int64 end, Pointer<Uint8> buffer, Size bufferSize);
typedef McReadBlockingDart = int Function(Pointer<Void> cache,
    Pointer<Utf8> key, int start, int end, Pointer<Uint8> buffer, int bufferSize);

typedef McRequestRangeNative = Void Function(
    Pointer<Void> session, Int64 start, Int64 end);
typedef McRequestRangeDart = void Function(
    Pointer<Void> session, int start, int end);

typedef McEventCallbackNative = Void Function(Int32 eventType,
    Pointer<Utf8> key, Int64 sizeBytes, Double percent, Pointer<Void> userData);

typedef McOnEventNative = Int32 Function(
    Pointer<Void> cache,
    Int32 eventType,
    Pointer<NativeFunction<McEventCallbackNative>> callback,
    Pointer<Void> userData);
typedef McOnEventDart = int Function(
    Pointer<Void> cache,
    int eventType,
    Pointer<NativeFunction<McEventCallbackNative>> callback,
    Pointer<Void> userData);

typedef McRemoveEventNative = Void Function(
    Pointer<Void> cache, Int32 listenerId);
typedef McRemoveEventDart = void Function(Pointer<Void> cache, int listenerId);

/// Loads the native library and provides access to all C API functions.
class MediaCacheBindings {
  late final DynamicLibrary _lib;

  late final McCreateDart create;
  late final McDestroyDart destroy;
  late final McGetDart get;
  late final McHasDart has;
  late final McInvalidateDart invalidate;
  late final McInvalidateByTagDart invalidateByTag;
  late final McClearDart clear;
  late final McGetStatsDart getStats;
  late final McGetMetricsDart getMetrics;
  late final McResetMetricsDart resetMetrics;
  late final McEntryCountDart entryCount;
  late final McListAllDart listAll;
  late final McSyncDart sync;
  late final McEnqueueDownloadDart enqueueDownload;
  late final McCancelDownloadDart cancelDownload;
  late final McCreateSessionDart createSession;
  late final McDestroySessionDart destroySession;
  late final McReadBlockingDart readBlocking;
  late final McRequestRangeDart requestRange;
  late final McOnEventDart onEvent;
  late final McRemoveEventDart removeEvent;

  MediaCacheBindings() {
    _lib = _loadLibrary();
    create = _lib.lookupFunction<McCreateNative, McCreateDart>('mc_create');
    destroy =
        _lib.lookupFunction<McDestroyNative, McDestroyDart>('mc_destroy');
    get = _lib.lookupFunction<McGetNative, McGetDart>('mc_get');
    has = _lib.lookupFunction<McHasNative, McHasDart>('mc_has');
    invalidate = _lib
        .lookupFunction<McInvalidateNative, McInvalidateDart>('mc_invalidate');
    invalidateByTag =
        _lib.lookupFunction<McInvalidateByTagNative, McInvalidateByTagDart>(
            'mc_invalidate_by_tag');
    clear = _lib.lookupFunction<McClearNative, McClearDart>('mc_clear');
    getStats =
        _lib.lookupFunction<McGetStatsNative, McGetStatsDart>('mc_get_stats');
    getMetrics = _lib
        .lookupFunction<McGetMetricsNative, McGetMetricsDart>('mc_get_metrics');
    resetMetrics =
        _lib.lookupFunction<McResetMetricsNative, McResetMetricsDart>(
            'mc_reset_metrics');
    entryCount = _lib
        .lookupFunction<McEntryCountNative, McEntryCountDart>('mc_entry_count');
    listAll =
        _lib.lookupFunction<McListAllNative, McListAllDart>('mc_list_all');
    sync = _lib.lookupFunction<McSyncNative, McSyncDart>('mc_sync');
    enqueueDownload =
        _lib.lookupFunction<McEnqueueDownloadNative, McEnqueueDownloadDart>(
            'mc_enqueue_download');
    cancelDownload =
        _lib.lookupFunction<McCancelDownloadNative, McCancelDownloadDart>(
            'mc_cancel_download');
    createSession =
        _lib.lookupFunction<McCreateSessionNative, McCreateSessionDart>(
            'mc_create_session');
    destroySession =
        _lib.lookupFunction<McDestroySessionNative, McDestroySessionDart>(
            'mc_destroy_session');
    readBlocking =
        _lib.lookupFunction<McReadBlockingNative, McReadBlockingDart>(
            'mc_read_blocking');
    requestRange =
        _lib.lookupFunction<McRequestRangeNative, McRequestRangeDart>(
            'mc_request_range');
    onEvent =
        _lib.lookupFunction<McOnEventNative, McOnEventDart>('mc_on_event');
    removeEvent = _lib
        .lookupFunction<McRemoveEventNative, McRemoveEventDart>(
            'mc_remove_event');
  }

  static DynamicLibrary _loadLibrary() {
    if (Platform.isAndroid) return DynamicLibrary.open('libmediacache.so');
    if (Platform.isIOS || Platform.isMacOS) return DynamicLibrary.process();
    if (Platform.isLinux) return DynamicLibrary.open('libmediacache.so');
    if (Platform.isWindows) return DynamicLibrary.open('mediacache.dll');
    throw UnsupportedError(
        'Unsupported platform: ${Platform.operatingSystem}');
  }
}
