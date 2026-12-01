// Fallback MediaCache stub for Flutter platforms without `dart:io`.
//
// In practice this is only reached on **Flutter Web**, which is not
// supported. Every method throws `UnsupportedError` so callers get a
// clear error at runtime instead of a silent no-op.

import 'dart:async';
import 'dart:typed_data';

import 'cookies.dart';
import 'types.dart';

const String _kUnsupported =
    'media_cache does not support Flutter Web. '
    'Use the `media-cache` npm package directly from your web build, or '
    'target Android/iOS/macOS/Linux/Windows.';

class MediaCache {
  MediaCache._();

  static Future<MediaCache> create([
    CacheConfig config = const CacheConfig(),
  ]) async {
    throw UnsupportedError(_kUnsupported);
  }

  MediaCacheCookies get cookies => throw UnsupportedError(_kUnsupported);

  Future<void> dispose() async => throw UnsupportedError(_kUnsupported);
  Future<void> setOnline(bool online) async =>
      throw UnsupportedError(_kUnsupported);
  int get nativePointerAddress => throw UnsupportedError(_kUnsupported);
  bool get isServiceWorkerControlled => false;

  Future<CachedMedia?> get(String url, {GetOptions? options}) async =>
      throw UnsupportedError(_kUnsupported);
  Future<CachedMedia?> getAsync(String url, {GetOptions? options}) =>
      get(url, options: options);
  Handle getLive(String url, {GetOptions? options}) =>
      throw UnsupportedError(_kUnsupported);
  Handle getHandle(String url, {GetOptions? options}) =>
      getLive(url, options: options);
  Future<String> put(
    String? url,
    Uint8List data, {
    PutOptions? options,
  }) async => throw UnsupportedError(_kUnsupported);
  Future<String> putFromPath(
    String? url,
    String srcPath, {
    bool move = false,
    PutOptions? options,
  }) async => throw UnsupportedError(_kUnsupported);
  Future<bool> has(String urlOrCacheKey) async =>
      throw UnsupportedError(_kUnsupported);
  Future<void> invalidate(
    String cacheKey, {
    InvalidationMode mode = InvalidationMode.hard,
  }) async => throw UnsupportedError(_kUnsupported);
  Future<void> pin(String cacheKey) async =>
      throw UnsupportedError(_kUnsupported);
  Future<void> unpin(String cacheKey) async =>
      throw UnsupportedError(_kUnsupported);
  Future<int> invalidateMany(
    List<String> cacheKeys, {
    InvalidationMode mode = InvalidationMode.hard,
  }) async => throw UnsupportedError(_kUnsupported);
  Future<int> invalidateByTag(
    String tag, {
    InvalidationMode mode = InvalidationMode.hard,
  }) async => throw UnsupportedError(_kUnsupported);
  Future<RevalidateResult> revalidate(
    String cacheKey, {
    bool force = false,
  }) async => throw UnsupportedError(_kUnsupported);
  Future<void> clear() async => throw UnsupportedError(_kUnsupported);
  Future<CacheStats> stats() async => throw UnsupportedError(_kUnsupported);
  Future<CacheMetrics> metrics() async => throw UnsupportedError(_kUnsupported);
  Future<void> resetMetrics() async => throw UnsupportedError(_kUnsupported);
  Future<FailureRecord?> getFailure(String urlOrCacheKey) async =>
      throw UnsupportedError(_kUnsupported);
  Future<bool> clearFailure(String urlOrCacheKey) async =>
      throw UnsupportedError(_kUnsupported);
  Future<int> clearFailures() async => throw UnsupportedError(_kUnsupported);
  Future<void> markActive() async => throw UnsupportedError(_kUnsupported);
  Future<void> flushIndex() async => throw UnsupportedError(_kUnsupported);
  Future<int> checkStoragePressure({
    int deviceFreeBytes = -1,
    bool signalled = false,
  }) async => throw UnsupportedError(_kUnsupported);
  Future<void> cancelAllDownloads() async =>
      throw UnsupportedError(_kUnsupported);
  Future<int> runProactiveSweep() async =>
      throw UnsupportedError(_kUnsupported);
  Future<int> runIdleSweep() async => throw UnsupportedError(_kUnsupported);
  Future<int> runBackgroundSweep() async =>
      throw UnsupportedError(_kUnsupported);
  Future<List<CacheEntry>> listAll() async =>
      throw UnsupportedError(_kUnsupported);
  Future<CacheEntry?> getEntry(String cacheKey) async =>
      throw UnsupportedError(_kUnsupported);
  Future<List<CacheEntry>> listChunks(String cacheKey) async =>
      throw UnsupportedError(_kUnsupported);
  Future<bool> setVideoEvictionMode(String cacheKey, VideoShape mode) async =>
      throw UnsupportedError(_kUnsupported);
  Future<SyncResult> sync({bool? removeOrphans}) async =>
      throw UnsupportedError(_kUnsupported);
  Future<void> enqueueDownload(
    String cacheKey,
    String url, {
    int fromBytes = -1,
    int toBytes = -1,
    DownloadPriority priority = DownloadPriority.normal,
  }) async => throw UnsupportedError(_kUnsupported);
  Future<void> cancelDownload(String cacheKey) async =>
      throw UnsupportedError(_kUnsupported);
  Future<StreamingSession> createStreamingSession(
    String cacheKey,
    String url, {
    StreamingSessionOptions? options,
  }) async => throw UnsupportedError(_kUnsupported);
  Future<StreamingSession> stream(
    String cacheKey,
    String url, {
    StreamingSessionOptions? options,
  }) async => throw UnsupportedError(_kUnsupported);
  Future<void> prefetchStream(
    String url, {
    StreamingSessionOptions? options,
  }) async => throw UnsupportedError(_kUnsupported);
  Future<WarmSectionResult> warmVideoSection(
    String url, {
    WarmVideoSectionOptions options = const WarmVideoSectionOptions(),
  }) async => throw UnsupportedError(_kUnsupported);
  Future<void> prefetch(List<PrefetchItem> items, {GetOptions? shared}) async =>
      throw UnsupportedError(_kUnsupported);
  Future<void> prefetchUrl(String url, {GetOptions? options}) async =>
      throw UnsupportedError(_kUnsupported);
  Future<void> prefetchUrls(List<String> urls, {GetOptions? options}) async =>
      throw UnsupportedError(_kUnsupported);
  Future<Uint8List> readBlocking(
    String cacheKey,
    int fromBytes,
    int toBytes,
  ) async => throw UnsupportedError(_kUnsupported);
  Future<int> getTotalSize(String cacheKey) async =>
      throw UnsupportedError(_kUnsupported);
  Future<List<ByteRange>> bufferedRanges(String cacheKey) async =>
      throw UnsupportedError(_kUnsupported);
  Stream<CacheEvent> eventStream({
    Duration interval = const Duration(milliseconds: 750),
  }) => throw UnsupportedError(_kUnsupported);
  Stream<CacheProgress> cacheProgressStream(
    String cacheKey, {
    Duration interval = const Duration(milliseconds: 250),
  }) => throw UnsupportedError(_kUnsupported);
  Stream<CachedMediaState> watch(String url, {GetOptions? options}) =>
      throw UnsupportedError(_kUnsupported);

  CompositeEntry composite(String parentCacheKey) =>
      throw UnsupportedError(_kUnsupported);
  // Flat composite (Layer-2 member / Layer-1 chunk) convenience methods - mirror
  // the `media_cache_io.dart` public surface so the stub (used on unsupported
  // platforms and by bare `dart analyze`) type-checks against the same API.
  Future<void> compositeWriteMember(
    String parentCacheKey,
    String memberId,
    Uint8List data,
    int ttlSec,
  ) async => throw UnsupportedError(_kUnsupported);
  Future<Uint8List?> compositeReadMember(
    String parentCacheKey,
    String memberId,
  ) async => throw UnsupportedError(_kUnsupported);
  Future<bool> compositeHasMember(
    String parentCacheKey,
    String memberId,
  ) async => throw UnsupportedError(_kUnsupported);
  Future<List<CompositeMemberInfo>> compositeListMembers(
    String parentCacheKey,
  ) async => throw UnsupportedError(_kUnsupported);
  Future<void> compositeEvictMember(
    String parentCacheKey,
    String memberId,
  ) async => throw UnsupportedError(_kUnsupported);
  Future<void> compositeWriteChunk(
    String cacheKey,
    int offset,
    Uint8List data,
  ) async => throw UnsupportedError(_kUnsupported);
  Future<Uint8List?> compositeReadChunk(
    String cacheKey,
    int offset,
    int length,
  ) async => throw UnsupportedError(_kUnsupported);
  Future<VideoMemberStore> createVideoMemberStore({
    VideoMemberStoreConfig config = const VideoMemberStoreConfig(),
  }) async => throw UnsupportedError(_kUnsupported);
}

class CompositeEntry {
  Future<void> write(
    String memberId,
    Uint8List data, {
    int ttlSec = -1,
  }) async => throw UnsupportedError(_kUnsupported);
  Future<Uint8List?> read(String memberId) async =>
      throw UnsupportedError(_kUnsupported);
  Future<bool> has(String memberId) async =>
      throw UnsupportedError(_kUnsupported);
  Future<List<CompositeMemberInfo>> list() async =>
      throw UnsupportedError(_kUnsupported);
  Future<void> evict(String memberId) async =>
      throw UnsupportedError(_kUnsupported);
  Future<void> writeChunk(int offset, Uint8List data) async =>
      throw UnsupportedError(_kUnsupported);
  Future<Uint8List?> readChunk(int offset, int length) async =>
      throw UnsupportedError(_kUnsupported);
  Future<List<ByteRange>> ranges() async =>
      throw UnsupportedError(_kUnsupported);
  Future<void> evictChunk(int offset, int length) async =>
      throw UnsupportedError(_kUnsupported);
  static String byteRangeMemberId(String url, int fromBytes, int toBytes) =>
      '$url#$fromBytes-$toBytes';
}

class VideoMemberStore {
  Future<void> note(String url, {bool isManifest = false}) async =>
      throw UnsupportedError(_kUnsupported);
  Future<String> parentCacheKey() async =>
      throw UnsupportedError(_kUnsupported);
  Future<String> memberId(String url, {ByteRange? range}) async =>
      throw UnsupportedError(_kUnsupported);
  Future<Uint8List?> read(String url, {ByteRange? range}) async =>
      throw UnsupportedError(_kUnsupported);
  Future<void> write(
    String url,
    Uint8List data, {
    MemberKind kind = MemberKind.segment,
    ByteRange? range,
  }) async => throw UnsupportedError(_kUnsupported);
  Future<Uint8List> fetchThrough(
    String url, {
    MemberKind kind = MemberKind.segment,
    ByteRange? range,
  }) async => throw UnsupportedError(_kUnsupported);
  Future<String> signUrl(String url, {bool forceRefresh = false}) async =>
      throw UnsupportedError(_kUnsupported);
  Future<void> invalidateSignedUrl(String url) async =>
      throw UnsupportedError(_kUnsupported);
  Future<WarmSectionResult> warmSection(
    String manifestUrl, {
    double? fromSeconds,
    double? toSeconds,
    String bitrate = 'highest',
  }) async => throw UnsupportedError(_kUnsupported);
  Future<void> close() async => throw UnsupportedError(_kUnsupported);
}

class StreamingSession {
  final String cacheKey;
  StreamingSession._(this.cacheKey);

  Future<void> requestRange(int fromBytes, int toBytes) async =>
      throw UnsupportedError(_kUnsupported);
  Future<Uint8List> read(int fromBytes, int toBytes) async =>
      throw UnsupportedError(_kUnsupported);
  Future<int> totalSize() async => throw UnsupportedError(_kUnsupported);
  Future<void> playerIdle() async => throw UnsupportedError(_kUnsupported);
  Future<List<ByteRange>> bufferedRanges() async =>
      throw UnsupportedError(_kUnsupported);
  Future<void> destroy() async => throw UnsupportedError(_kUnsupported);
}

class Handle {
  String get url => throw UnsupportedError(_kUnsupported);
  String get cacheKey => throw UnsupportedError(_kUnsupported);

  HandleState get state => throw UnsupportedError(_kUnsupported);
  String? get src => throw UnsupportedError(_kUnsupported);
  bool get loading => throw UnsupportedError(_kUnsupported);
  HandleStatus get status => throw UnsupportedError(_kUnsupported);
  String? get error => throw UnsupportedError(_kUnsupported);
  CachedMedia? get entry => throw UnsupportedError(_kUnsupported);
  Stream<HandleState> get changes => throw UnsupportedError(_kUnsupported);

  Future<CachedMedia?> get asFuture => throw UnsupportedError(_kUnsupported);
  Future<String?> srcAsync() async => throw UnsupportedError(_kUnsupported);
  Future<CachedMedia?> entryAsync() async =>
      throw UnsupportedError(_kUnsupported);
  Future<RevalidateResult> revalidate({bool force = false}) async =>
      throw UnsupportedError(_kUnsupported);

  void Function() onChange(void Function(HandleState) listener) =>
      throw UnsupportedError(_kUnsupported);
  void Function() on(
    EventType eventType,
    void Function(CacheEvent) listener, {
    SubscribeOptions? options,
  }) => throw UnsupportedError(_kUnsupported);
  Future<CacheEvent> once(
    EventType eventType, {
    Duration timeout = Duration.zero,
  }) => throw UnsupportedError(_kUnsupported);

  void setPriority(DownloadPriority priority) =>
      throw UnsupportedError(_kUnsupported);
  void cancel() => throw UnsupportedError(_kUnsupported);
  void dispose() => throw UnsupportedError(_kUnsupported);
}

/// Body-reader extension stub for Flutter Web. Exists for static API
/// surface parity with the `dart:io` build (see `media_cache_io.dart`)
/// - every method throws [UnsupportedError] at runtime since web Dart
/// cannot read on-disk cache files.
extension CachedMediaBody on CachedMedia {
  Future<Uint8List> data() => throw UnsupportedError(_kUnsupported);
  Future<String> text() => throw UnsupportedError(_kUnsupported);
  Future<Map<String, dynamic>> json() => throw UnsupportedError(_kUnsupported);
  Future<List<dynamic>> jsonList() => throw UnsupportedError(_kUnsupported);
}
