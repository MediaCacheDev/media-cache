// The cache calls desktop makes through [offload]: each runs on a worker
// isolate, so each is a top-level function over sendable arguments, finding
// the library through that isolate's own [mediaCacheBindings].
//
// Results come back as Dart values. Anything the core returns in a
// thread-local buffer is copied here, on the thread that owns the buffer.

import 'dart:ffi';
import 'dart:typed_data';

import 'package:ffi/ffi.dart';

import 'bindings.dart';
import 'types.dart';

typedef _Cache = Pointer<Void>;
typedef _Key = Pointer<Utf8>;

MediaCacheBindings get _b => mediaCacheBindings;

String? _copy(Pointer<Utf8> p) => p == nullptr ? null : p.toDartString();

// ── Lifecycle ─────────────────────────────────────────────────────────────

/// The cache, or null and why not - read here, since the reason is kept for
/// the thread that called.
(_Cache?, String) nativeCreate(Pointer<McConfig> config) {
  final cache = _b.create(config);
  if (cache != nullptr) return (cache, '');
  return (null, _lastError(''));
}

void nativeDestroy(_Cache cache) => _b.destroy(cache);

// ── Get / put ─────────────────────────────────────────────────────────────

/// `mc_get_result_t`, copied. [body] is owned by the caller.
typedef GetOutcome = ({
  String? uri,
  String? cacheKey,
  String? error,
  String? errorCode,
  bool fromCache,
  bool fromFallback,
  int sizeBytes,
  Pointer<Void> body,
});

GetOutcome nativeGet((_Cache, Pointer<Utf8>, Pointer<McGetOptions>) a) {
  final r = _b.get(a.$1, a.$2, a.$3);
  return (
    uri: _copy(r.uri),
    cacheKey: _copy(r.cacheKey),
    error: _copy(r.error),
    errorCode: _copy(r.errorCode),
    fromCache: r.fromCache != 0,
    fromFallback: r.fromFallback != 0,
    sizeBytes: r.sizeBytes,
    body: r.body,
  );
}

/// Null on success, else why the core refused - read here, since the reason
/// is kept for the thread that called.
String? nativePut(
    (_Cache, Pointer<Utf8>, Pointer<Uint8>, int, Pointer<McGetOptions>, Pointer<Utf8>, int) a) {
  final rc = _b.put!(a.$1, a.$2, a.$3, a.$4, a.$5, a.$6, a.$7);
  return rc == 0 ? null : _lastError('rc=$rc');
}

String? nativePutFromPath(
    (_Cache, Pointer<Utf8>, Pointer<Utf8>, int, Pointer<McGetOptions>, Pointer<Utf8>, int) a) {
  final rc = _b.putFromPath!(a.$1, a.$2, a.$3, a.$4, a.$5, a.$6, a.$7);
  return rc == 0 ? null : _lastError('rc=$rc');
}

/// `message (CODE)` from the core's last error on this thread, or [fallback].
String _lastError(String fallback) {
  final message = _b.lastError();
  final code = _b.lastErrorCode();
  final text = message == nullptr ? '' : message.toDartString();
  final codeText = code == nullptr ? '' : code.toDartString();
  if (text.isEmpty) return fallback;
  return codeText.isEmpty ? text : '$text ($codeText)';
}

// ── Lookup / invalidation ─────────────────────────────────────────────────

bool nativeHas((_Cache, _Key) a) => _b.has(a.$1, a.$2) != 0;

void nativeInvalidate((_Cache, _Key, int) a) => _b.invalidate(a.$1, a.$2, a.$3);

int nativeInvalidateMany((_Cache, Pointer<Pointer<Utf8>>, int, int) a) =>
    _b.invalidateMany(a.$1, a.$2, a.$3, a.$4);

int nativeInvalidateByTag((_Cache, _Key, int) a) => _b.invalidateByTag(a.$1, a.$2, a.$3);

void nativePin((_Cache, _Key) a) => _b.pin(a.$1, a.$2);

void nativeUnpin((_Cache, _Key) a) => _b.unpin(a.$1, a.$2);

void nativeClear(_Cache cache) => _b.clear(cache);

typedef RevalidateOutcome = ({int status, String? error, String? errorCode, String? reason});

RevalidateOutcome nativeRevalidate((_Cache, _Key, int) a) {
  final out = calloc<McRevalidateResult>();
  try {
    _b.revalidate(a.$1, a.$2, a.$3, out);
    return (
      status: out.ref.status,
      error: _copy(out.ref.error),
      errorCode: _copy(out.ref.errorCode),
      reason: _copy(out.ref.reason),
    );
  } finally {
    calloc.free(out);
  }
}

// ── Entries ───────────────────────────────────────────────────────────────

/// Points every string of `entries[0..count)` at a copy the caller owns, in
/// place of the thread-local buffers the core filled them from. Free them
/// with [freeEntryStrings].
void _ownEntryStrings(Pointer<McEntry> entries, int count) {
  Pointer<Utf8> own(Pointer<Utf8> p) => p == nullptr ? nullptr : p.toDartString().toNativeUtf8();
  for (var i = 0; i < count; i++) {
    final e = (entries + i).ref;
    e.cacheKey = own(e.cacheKey);
    e.url = own(e.url);
    e.videoEvictionMode = own(e.videoEvictionMode);
    e.filename = own(e.filename);
    e.strategy = own(e.strategy);
    e.credentials = own(e.credentials);
    e.naming = own(e.naming);
    e.version = own(e.version);
    e.retryConfigJson = own(e.retryConfigJson);
    e.requestHeadersJson = own(e.requestHeadersJson);
    e.tagsJson = own(e.tagsJson);
  }
}

void freeEntryStrings(Pointer<McEntry> entries, int count) {
  void free(Pointer<Utf8> p) {
    if (p != nullptr) calloc.free(p);
  }

  for (var i = 0; i < count; i++) {
    final e = (entries + i).ref;
    free(e.cacheKey);
    free(e.url);
    free(e.videoEvictionMode);
    free(e.filename);
    free(e.strategy);
    free(e.credentials);
    free(e.naming);
    free(e.version);
    free(e.retryConfigJson);
    free(e.requestHeadersJson);
    free(e.tagsJson);
  }
}

/// Fills `entry` and owns its strings; 0 when there is no such entry.
int nativeGetEntry((_Cache, _Key, Pointer<McEntry>) a) {
  final found = _b.getEntry(a.$1, a.$2, a.$3);
  if (found != 0) _ownEntryStrings(a.$3, 1);
  return found;
}

/// Every entry, in a buffer the caller frees with [freeEntryStrings] and then
/// `calloc.free`. Counted and listed in one call so the two agree.
(Pointer<McEntry>, int) nativeListAll(_Cache cache) {
  final count = _b.entryCount(cache);
  if (count <= 0) return (nullptr, 0);
  final entries = calloc<McEntry>(count);
  final listed = _b.listAll(cache, entries, count);
  _ownEntryStrings(entries, listed);
  return (entries, listed);
}

int nativeListChunks((_Cache, _Key, Pointer<McEntry>, int) a) {
  final listed = _b.listChunks!(a.$1, a.$2, a.$3, a.$4);
  _ownEntryStrings(a.$3, listed);
  return listed;
}

int nativeSetVideoEvictionMode((_Cache, _Key, int) a) =>
    _b.setVideoEvictionMode!(a.$1, a.$2, a.$3);

int nativeGetTotalSize((_Cache, _Key) a) => _b.getTotalSize(a.$1, a.$2);

int nativeGetBufferedRanges((_Cache, _Key, Pointer<Int64>, int) a) =>
    _b.getBufferedRanges(a.$1, a.$2, a.$3, a.$4);

int nativeReadBlocking((_Cache, _Key, int, int, Pointer<Uint8>, int) a) =>
    _b.readBlocking(a.$1, a.$2, a.$3, a.$4, a.$5, a.$6);

// ── Stats / metrics / failures ────────────────────────────────────────────

CacheStats nativeStats(_Cache cache) {
  final s = _b.getStats(cache);
  return CacheStats(
    totalSizeBytes: s.totalSizeBytes,
    maxSizeBytes: s.maxSizeBytes,
    entryCount: s.entryCount,
    usagePercent: s.maxSizeBytes > 0 ? s.totalSizeBytes / s.maxSizeBytes * 100.0 : 0,
    activeDownloads: s.activeDownloads,
    queuedDownloads: s.queuedDownloads,
  );
}

CacheMetrics nativeMetrics(_Cache cache) {
  final m = _b.getMetrics(cache);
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

void nativeResetMetrics(_Cache cache) => _b.resetMetrics(cache);

/// The failure record's JSON, or null when none is held.
String? nativeGetFailureJson((_Cache, _Key) a) {
  final json = _b.getFailureJson(a.$1, a.$2);
  if (json == nullptr) return null;
  try {
    return json.toDartString();
  } finally {
    // The core malloc'd it; only the core knows which allocator to give it
    // back to.
    _b.freeString(json);
  }
}

bool nativeClearFailure((_Cache, _Key) a) => _b.clearFailure(a.$1, a.$2) != 0;

int nativeClearFailures(_Cache cache) => _b.clearFailures(cache);

// ── Maintenance ───────────────────────────────────────────────────────────

void nativeMarkActive(_Cache cache) => _b.markActive(cache);

void nativeFlushIndex(_Cache cache) => _b.flushIndex(cache);

int nativeCheckStoragePressure((_Cache, int, int) a) =>
    _b.checkStoragePressure(a.$1, a.$2, a.$3);

void nativeCancelAllDownloads(_Cache cache) => _b.cancelAllDownloads!(cache);

int nativeRunProactiveSweep(_Cache cache) => _b.runProactiveSweep(cache);

int nativeRunIdleSweep(_Cache cache) => _b.runIdleSweep(cache);

int nativeRunBackgroundSweep(_Cache cache) => _b.runBackgroundSweep(cache);

SyncResult nativeSync((_Cache, int) a) {
  final r = _b.sync(a.$1, a.$2);
  return SyncResult(
    orphanedEntries: r.orphanedEntries,
    orphanedFiles: r.orphanedFiles,
    removedFiles: r.removedFiles,
    repairedEntries: r.repairedEntries,
  );
}

// ── Downloads ─────────────────────────────────────────────────────────────

void nativeEnqueueDownload((_Cache, _Key, Pointer<Utf8>, int, int, int) a) =>
    _b.enqueueDownload(a.$1, a.$2, a.$3, a.$4, a.$5, a.$6);

void nativeCancelDownload((_Cache, _Key) a) => _b.cancelDownload(a.$1, a.$2);

void nativeCancelDownloadRequest((_Cache, _Key, int) a) =>
    _b.cancelDownloadRequest!(a.$1, a.$2, a.$3);

// ── Streaming ─────────────────────────────────────────────────────────────

Pointer<Void> nativeCreateSession((_Cache, _Key, Pointer<Utf8>, int) a) =>
    _b.createSession(a.$1, a.$2, a.$3, a.$4, nullptr);

Pointer<Void> nativeCreateSessionOpts((_Cache, _Key, Pointer<Utf8>, int, Pointer<McGetOptions>) a) =>
    _b.createSessionOpts(a.$1, a.$2, a.$3, a.$4, nullptr, a.$5);

void nativePrefetchStream(
        (_Cache, _Key, Pointer<Utf8>, int, int, Pointer<McGetOptions>, int, int) a) =>
    _b.prefetchStream(a.$1, a.$2, a.$3, a.$4, a.$5, a.$6, a.$7, a.$8);

void nativeRequestRange((Pointer<Void>, int, int) a) => _b.requestRange(a.$1, a.$2, a.$3);

int nativeSessionReadBlocking((_Cache, Pointer<Void>, int, int, Pointer<Uint8>, int) a) =>
    _b.sessionReadBlocking(a.$1, a.$2, a.$3, a.$4, a.$5, a.$6);

int nativeSessionTotalSize(Pointer<Void> session) => _b.sessionTotalSize(session);

void nativeSessionPlayerIdle(Pointer<Void> session) => _b.sessionPlayerIdle(session);

void nativeDestroySession(Pointer<Void> session) => _b.destroySession(session);

// ── Composite entries ─────────────────────────────────────────────────────

void nativeCompositeWriteMember((_Cache, _Key, Pointer<Utf8>, Pointer<Uint8>, int, int) a) =>
    _b.compositeWriteMember!(a.$1, a.$2, a.$3, a.$4, a.$5, a.$6);

int nativeCompositeReadMember((_Cache, _Key, Pointer<Utf8>, Pointer<Uint8>, int) a) =>
    _b.compositeReadMember!(a.$1, a.$2, a.$3, a.$4, a.$5);

bool nativeCompositeHasMember((_Cache, _Key, Pointer<Utf8>) a) =>
    _b.compositeHasMember!(a.$1, a.$2, a.$3) != 0;

List<CompositeMemberInfo> nativeCompositeListMembers((_Cache, _Key, int) a) {
  final out = calloc<McMember>(a.$3);
  try {
    final count = _b.compositeListMembers!(a.$1, a.$2, out, a.$3);
    return [
      for (var i = 0; i < count; i++)
        CompositeMemberInfo(
          id: _copy(out[i].id) ?? '',
          offset: out[i].offset,
          length: out[i].len,
          present: out[i].present != 0,
        ),
    ];
  } finally {
    calloc.free(out);
  }
}

void nativeCompositeEvictMember((_Cache, _Key, Pointer<Utf8>) a) =>
    _b.compositeEvictMember!(a.$1, a.$2, a.$3);

void nativeCompositeWriteChunk((_Cache, _Key, int, Pointer<Uint8>, int) a) =>
    _b.compositeWriteChunk!(a.$1, a.$2, a.$3, a.$4, a.$5);

int nativeCompositeReadChunk((_Cache, _Key, int, int, Pointer<Uint8>, int) a) =>
    _b.compositeReadChunk!(a.$1, a.$2, a.$3, a.$4, a.$5, a.$6);

int nativeCompositeGetRanges((_Cache, _Key, Pointer<Int64>, int) a) =>
    _b.compositeGetRanges!(a.$1, a.$2, a.$3, a.$4);

void nativeCompositeEvictChunk((_Cache, _Key, int, int) a) =>
    _b.compositeEvictChunk!(a.$1, a.$2, a.$3, a.$4);

// ── Video member stores ───────────────────────────────────────────────────

Pointer<Void> nativeVideoMemberCreate((_Cache, Pointer<McVideoMemberConfig>) a) =>
    _b.videoMemberCreate!(a.$1, a.$2);

void nativeVideoMemberNote((Pointer<Void>, Pointer<Utf8>, int) a) =>
    _b.videoMemberNote!(a.$1, a.$2, a.$3);

String nativeVideoMemberParentCacheKey(Pointer<Void> store) =>
    readNativeString((buf, cap) => _b.videoMemberParentCacheKey!(store, buf, cap));

String nativeVideoMemberId((Pointer<Void>, Pointer<Utf8>, int, int) a) =>
    readNativeString((buf, cap) => _b.videoMemberId!(a.$1, a.$2, a.$3, a.$4, buf, cap));

Uint8List? nativeVideoMemberRead((Pointer<Void>, Pointer<Utf8>, int, int) a) =>
    readNativeBytes((buf, cap) => _b.videoMemberRead!(a.$1, a.$2, a.$3, a.$4, buf, cap));

void nativeVideoMemberWrite((Pointer<Void>, Pointer<Utf8>, Pointer<Uint8>, int, int, int, int) a) =>
    _b.videoMemberWrite!(a.$1, a.$2, a.$3, a.$4, a.$5, a.$6, a.$7);

/// The member's bytes, or null when the fetch failed. A body bigger than the
/// first buffer is cached by then, so it is re-read rather than refetched.
Uint8List? nativeVideoMemberFetchThrough((Pointer<Void>, Pointer<Utf8>, int, int, int) a) {
  final (store, url, kind, from, to) = a;
  var cap = 256 * 1024;
  var buf = calloc<Uint8>(cap);
  try {
    var full = _b.videoMemberFetchThrough!(store, url, kind, from, to, buf, cap);
    if (full < 0) return null;
    final read = _b.videoMemberRead;
    if (full > cap && read != null) {
      calloc.free(buf);
      cap = full;
      buf = calloc<Uint8>(cap);
      full = read(store, url, from, to, buf, cap);
    }
    final n = full < cap ? full : cap;
    return Uint8List(n)..setAll(0, buf.asTypedList(n));
  } finally {
    calloc.free(buf);
  }
}

String nativeVideoMemberSignUrl((Pointer<Void>, Pointer<Utf8>, int) a) =>
    readNativeString((buf, cap) => _b.videoMemberSignUrl!(a.$1, a.$2, a.$3, buf, cap));

void nativeVideoMemberInvalidateSignedUrl((Pointer<Void>, Pointer<Utf8>) a) =>
    _b.videoMemberInvalidateSignedUrl!(a.$1, a.$2);

void nativeVideoMemberDestroy(Pointer<Void> store) => _b.videoMemberDestroy!(store);

/// `(written, failed)`, or null when the warm could not start.
(int, int)? nativeWarmVideoSection(
    (_Cache, Pointer<Void>, Pointer<Utf8>, double, double, int, int) a) {
  final written = calloc<Int32>();
  final failed = calloc<Int32>();
  try {
    final rc = _b.warmVideoSection!(a.$1, a.$2, a.$3, a.$4, a.$5, a.$6, a.$7, written, failed);
    return rc == 0 ? (written.value, failed.value) : null;
  } finally {
    calloc.free(written);
    calloc.free(failed);
  }
}

// ── Buffers ───────────────────────────────────────────────────────────────

/// snprintf-style read: [fn] fills `buf` and returns the full length without
/// the NUL. Grows and retries once when that did not fit.
String readNativeString(int Function(Pointer<Utf8> buf, int cap) fn) {
  var cap = 1024;
  var raw = calloc<Uint8>(cap);
  try {
    var full = fn(raw.cast<Utf8>(), cap);
    if (full >= cap) {
      calloc.free(raw);
      cap = full + 1;
      raw = calloc<Uint8>(cap);
      full = fn(raw.cast<Utf8>(), cap);
    }
    return full <= 0 ? '' : raw.cast<Utf8>().toDartString();
  } finally {
    calloc.free(raw);
  }
}

/// Byte read where [fn] returns the full length, copying up to `cap`, or < 0
/// on a miss. Grows and retries once when that did not fit.
Uint8List? readNativeBytes(int Function(Pointer<Uint8> buf, int cap) fn) {
  var cap = 256 * 1024;
  var buf = calloc<Uint8>(cap);
  try {
    var full = fn(buf, cap);
    if (full < 0) return null;
    if (full > cap) {
      calloc.free(buf);
      cap = full;
      buf = calloc<Uint8>(cap);
      full = fn(buf, cap);
    }
    final n = full < cap ? full : cap;
    return Uint8List(n)..setAll(0, buf.asTypedList(n));
  } finally {
    calloc.free(buf);
  }
}
