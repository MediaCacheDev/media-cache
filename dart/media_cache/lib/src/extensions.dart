import 'dart:typed_data';

import 'log_vocabulary.dart';

/// Extensions written in Dart: storage and index adapters, eviction policies,
/// cache plugins and HTTP transports, passed to [CacheConfig] as instances.
///
/// Desktop only. They plug into the shared core through its C extension API,
/// which the core reaches from its own threads; each call is delivered to the
/// isolate that created the cache and answered when the returned future
/// completes. Android and iOS run the core inside their platform plugins,
/// where a Dart object cannot be reached, and reject them.
///
/// Every method may be asynchronous, but the core waits for each answer - up
/// to [MediaCacheExtension.callTimeout], after which the operation fails with
/// `EXTENSION_TIMEOUT` - often while holding a lock that the cache's other
/// work needs. Keep them quick, and never call the cache from inside one.
///
/// To report a failure, throw. An [ExtensionError] carries an error code
/// (one of [ErrorCodes]) and a message; any other exception fails the call
/// with `EXTENSION_FAILED` and its `toString()`. Throwing [UnsupportedError]
/// declines the call instead: the core then does what it would with no such
/// method, which is what an optional method's default does.
abstract class MediaCacheExtension {
  /// How long the core waits for any one answer. Null waits forever.
  Duration? get callTimeout => const Duration(seconds: 30);

  /// Called once per cache the instance is used by, before any other method.
  void attach(ExtensionHost host) {}

  /// Called when the last cache using the instance lets go of it.
  void dispose() {}
}

/// A failure an extension reports with a code of its own choosing, such as
/// [ErrorCodes.storageError], instead of `EXTENSION_FAILED`.
class ExtensionError implements Exception {
  const ExtensionError(this.message, {this.code});

  /// One of [ErrorCodes], or null for `EXTENSION_FAILED`.
  final String? code;
  final String message;

  @override
  String toString() => code == null ? message : '$code: $message';
}

/// What a cache offers the extensions it uses, from
/// [MediaCacheExtension.attach] until the extension is disposed.
abstract interface class ExtensionHost {
  /// Whether a record at [level] would reach the cache's logger.
  bool logEnabled(LogLevel level);

  /// Logs through the cache's logger, so the record carries its cacheId.
  /// Prefix [event] with the extension's name. Values must be strings,
  /// numbers or booleans; anything else is logged as its `toString()`.
  ///
  /// Records logged during [MediaCacheExtension.attach] come before the
  /// cache exists, and reach the process-wide native sink instead.
  void log(LogLevel level, String event, [Map<String, Object?> fields = const {}]);

  /// For a [StorageAdapter] that keeps its bytes in files of its own: the path
  /// the cache's layout gives [key]. Null when the key has no path, or this
  /// host is not a storage adapter's.
  String? resolvePath(String key);
}

/// Where a cache keeps its bytes.
///
/// The core keeps every piece of range logic and hands the adapter physical
/// keys - the cache key, or `<cacheKey>#seg<N>` for segmented video - to store
/// as random-access blobs. Every method runs with the cache's store lock
/// held, so a slow adapter slows every byte operation of that cache.
abstract class StorageAdapter extends MediaCacheExtension {
  /// Writes [data] at [offset], growing the object as needed.
  Future<void> writeAt(String key, int offset, Uint8List data);

  /// Up to [length] bytes at [offset]; fewer at the end of the object. Null
  /// when there is no such object, or nothing at [offset].
  Future<Uint8List?> readAt(String key, int offset, int length);

  /// Removes the object. Absent is not an error.
  Future<void> remove(String key);

  /// The object's size, or null when it is absent.
  Future<int?> size(String key) => throw UnsupportedError('size');

  /// Whether objects can live in files the cache may open itself - which lets
  /// a hit hand callers a file instead of bytes. When true, [filePath] is
  /// used.
  bool get keepsFiles => false;

  /// A file holding exactly the object's bytes, or null when this object has
  /// none. Used only when [keepsFiles] is true.
  Future<String?> filePath(String key) => throw UnsupportedError('filePath');

  /// Adopts the file at [sourcePath] as the object - moving it when [move] is
  /// true - and returns its size. The default declines, and the core reads
  /// the file and writes it through [writeAt] instead.
  Future<int> installFile(String key, String sourcePath, {required bool move}) =>
      throw UnsupportedError('installFile');
}

/// What an [IndexAdapter] can do beyond the required methods.
enum IndexCapability {
  /// One row per chunk of a composite entry: [IndexAdapter.putChunk],
  /// [IndexAdapter.removeChunk], [IndexAdapter.removeChunks] and
  /// [IndexAdapter.chunks].
  granularChunks,

  /// Ranking for eviction in the backend: [IndexAdapter.evictionCandidates].
  query,
}

/// One chunk row of an [IndexAdapter] with [IndexCapability.granularChunks].
typedef IndexChunk = ({String parent, String chunkId, String record});

/// How an eviction policy ranks entries, for an [IndexAdapter] with
/// [IndexCapability.query] to rank in its backend. [orderBy] is an entry field
/// (`lastAccessedAt`, `accessCount`) or `decayRank`: ln(score) + lambda *
/// lastAccessedAt, ascending, with rows whose score <= 0 first. [params]
/// holds the numbers a derived order needs, such as `lambda`.
class IndexQuery {
  const IndexQuery({required this.orderBy, this.ascending = true, this.params = const {}});

  final String orderBy;
  final bool ascending;
  final Map<String, Object?> params;

  Map<String, Object?> toJson() => {'orderBy': orderBy, 'ascending': ascending, 'params': params};
}

/// Where a cache keeps its metadata.
///
/// The core owns the in-memory index, the flush cadence and all
/// serialisation; the adapter stores opaque records keyed by cache key and
/// never parses them. Called mostly from the cache's flush thread, and while
/// the cache loads.
abstract class IndexAdapter extends MediaCacheExtension {
  /// Which optional groups of methods this adapter implements.
  Set<IndexCapability> get capabilities => const {};

  /// The record stored under [key], or null.
  Future<String?> getEntry(String key);

  /// Inserts or replaces the record.
  Future<void> putEntry(String key, String record);

  /// Removes the record. Absent is not an error.
  Future<void> removeEntry(String key);

  /// Every record, by key.
  Future<Map<String, String>> entries();

  /// The index-wide meta document, or null when none has been written.
  Future<String?> getMeta();

  Future<void> putMeta(String json);

  /// "These are all the records": store exactly these, dropping any others.
  /// The default declines, and the core puts each record and removes the rest
  /// itself.
  Future<void> replaceAll(Map<String, String> records) => throw UnsupportedError('replaceAll');

  /// Another process or cache may write the same store, so anything cached
  /// about it can go stale between calls.
  void setFollowsExternalWrites(bool follows) {}

  /// [IndexCapability.granularChunks]: inserts or replaces one chunk row.
  Future<void> putChunk(String parent, String chunkId, String record) =>
      throw UnsupportedError('putChunk');

  Future<void> removeChunk(String parent, String chunkId) => throw UnsupportedError('removeChunk');

  Future<void> removeChunks(String parent) => throw UnsupportedError('removeChunks');

  /// Every chunk row.
  Future<List<IndexChunk>> chunks() => throw UnsupportedError('chunks');

  /// [IndexCapability.query]: up to [count] keys in eviction order, first to
  /// go first, skipping pinned entries when [excludePinned] and expired ones
  /// when [notExpired]. An empty list - for an [IndexQuery.orderBy] the
  /// adapter does not know - makes the core rank in memory.
  Future<List<String>> evictionCandidates(IndexQuery query, int count,
          {required bool excludePinned, required bool notExpired}) =>
      throw UnsupportedError('evictionCandidates');
}

/// What an [EvictionPolicy] sees of an entry.
///
/// Pinned entries and downloads in flight are never candidates. A candidate
/// with a [parentKey] stands for one chunk of a chunk-evicted video, under a
/// key the core made up: rank it like any other.
class PolicyEntry {
  const PolicyEntry({
    required this.key,
    required this.url,
    required this.parentKey,
    required this.tags,
    required this.totalSize,
    required this.cachedBytes,
    required this.createdAt,
    required this.lastAccessedAt,
    required this.expiresAt,
    required this.accessCount,
    required this.score,
    required this.pinned,
    required this.complete,
    required this.stale,
  });

  final String key;

  /// Empty for a chunk.
  final String url;

  /// Set for a chunk.
  final String? parentKey;
  final List<String> tags;

  /// Null when unknown.
  final int? totalSize;
  final int cachedBytes;

  /// Epoch milliseconds, as are [lastAccessedAt] and [expiresAt].
  final int createdAt;
  final int lastAccessedAt;

  /// Null for no expiry.
  final int? expiresAt;
  final int accessCount;

  /// The decay score the core's bookkeeping maintains.
  final double score;
  final bool pinned;
  final bool complete;
  final bool stale;
}

/// Which entries go first when a cache is over budget.
///
/// The core keeps the budget, the pass, pins, in-flight downloads and plugin
/// vetoes; the policy only ranks the candidates it is shown. Per-hit
/// bookkeeping stays the core's (score, access count, last access), since it
/// runs on every hit where nothing can wait for Dart.
abstract class EvictionPolicy extends MediaCacheExtension {
  /// Up to [count] keys from [entries] in eviction order, first to go first.
  /// An empty list ends the pass with nothing evicted.
  Future<List<String>> evictionCandidates(List<PolicyEntry> entries, int count);

  /// The ranking as one sort key, so an index adapter with
  /// [IndexCapability.query] can rank in its backend instead. Null when the
  /// ranking cannot be put that way.
  Future<IndexQuery?> queryDescriptor() async => null;
}

/// The hooks a [CachePlugin] implements. Only the ones it lists are called.
enum CachePluginHook {
  requestWillStart,
  cacheKeyWillResolve,
  cacheWillRead,
  cacheWillWrite,
  cacheWillEvict,
  handlerDidError,
}

/// The request a [CachePlugin] hook is called for. Valid until the hook's
/// future completes.
abstract interface class PluginContext {
  String get url;
  String get cacheKey;

  /// Size of the stored body in [CachePlugin.cacheWillRead] and
  /// [CachePlugin.cacheWillWrite]; null in the other hooks.
  int? get size;

  /// Bytes [from, to) of that body, read through the storage adapter - so it
  /// works when there is no file. Cut short at the end of the body. Null when
  /// the range is not stored, or in the other hooks.
  Future<Uint8List?> readRange(int from, int to);
}

/// Hooks around every get, run in the order [CacheConfig.plugins] lists them.
///
/// A hook that throws does what a throwing native hook does:
/// [requestWillStart], [cacheKeyWillResolve] and [cacheWillRead] fail the
/// get, [cacheWillWrite] discards the download, [cacheWillEvict] keeps the
/// entry, and a failed get is then offered to [handlerDidError]. The read and
/// write hooks observe or reject; they never change the bytes.
abstract class CachePlugin extends MediaCacheExtension {
  /// The hooks to call. Others are skipped as if not implemented.
  Set<CachePluginHook> get hooks;

  /// Once per get, before the cache or the network is consulted. Throw to
  /// refuse the request.
  Future<void> requestWillStart(PluginContext context) async {}

  /// The key to use instead of [key], or null to keep it. [key] is the
  /// previous plugin's answer.
  Future<String?> cacheKeyWillResolve(PluginContext context, String key) async => null;

  /// A whole-file hit, before it is returned. Throwing fails the get; the
  /// entry stays cached. [filePath] is null when the storage adapter keeps no
  /// files: use [PluginContext.readRange] instead.
  Future<void> cacheWillRead(PluginContext context, String? filePath) async {}

  /// A whole-file download, stored but not yet indexed. Throwing discards it
  /// and fails the get.
  Future<void> cacheWillWrite(PluginContext context, String? filePath) async {}

  /// Before [key] is evicted: false keeps it, and the pass moves on to the
  /// next candidate.
  Future<bool> cacheWillEvict(PluginContext context, String key) async => true;

  /// A get failed with [error]. Return the key of a stored entry - a
  /// placeholder, an offline page - to answer it with that entry, whatever its
  /// freshness; null lets the next plugin try.
  Future<String?> handlerDidError(PluginContext context, String error) async => null;
}

/// A request an [HttpTransport] is asked to make.
class HttpTransportRequest {
  const HttpTransportRequest({
    required this.url,
    required this.method,
    required this.headers,
    this.connectTimeout,
    this.stallTimeout,
  });

  final String url;

  /// `GET`, `HEAD`, ...
  final String method;

  /// In order; a name may repeat.
  final List<(String, String)> headers;

  /// TCP and TLS handshake. Null for the transport's default.
  final Duration? connectTimeout;

  /// No bytes received for this long. Null for the transport's default.
  final Duration? stallTimeout;
}

/// The response side of one request, fed as it arrives: [headers] once, then
/// [body] chunks in order, then exactly one [complete].
abstract interface class HttpExchange {
  /// The status and headers, once, before any body. A name may repeat.
  void headers(int status, List<(String, String)> headers);

  /// The next chunk of body. False means stop: the request was cancelled or
  /// abandoned, so [complete] it (any error will do) and send nothing more.
  Future<bool> body(Uint8List chunk);

  /// Ends the exchange. [error] is null when the response arrived whole -
  /// whatever its status - and otherwise says why the transfer failed; the
  /// core retries such failures as transport errors.
  Future<void> complete([String? error]);
}

/// The client a cache fetches with.
///
/// An exchange that sends nothing for the request's connect plus stall
/// timeout is abandoned: the fetch fails as a timeout, [cancel] is called,
/// and later calls on the exchange are ignored. Answering the timeouts in
/// [HttpTransportRequest] yourself gives a better error sooner.
abstract class HttpTransport extends MediaCacheExtension {
  /// Not used: an exchange is bounded by its request's timeouts instead.
  @override
  Duration? get callTimeout => null;

  /// Begins the request.
  void start(HttpTransportRequest request, HttpExchange exchange);

  /// Stops every request in flight for [url]: complete them, with an error.
  /// Without it, cancellation reaches a request only through
  /// [HttpExchange.body] returning false.
  void cancel(String url) {}
}
