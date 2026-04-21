enum CacheStrategy {
  cacheFirst(0),
  networkFirst(1),
  staleWhileRevalidate(2),
  cacheOnly(3),
  networkOnly(4);

  final int value;
  const CacheStrategy(this.value);
}

/// Storage backend for the web (Flutter web / JS) platform.
///
/// On native platforms this is ignored — the C++ core uses the filesystem.
enum WebStorageType {
  /// IndexedDB via `IndexedDBStorageAdapter` (default).
  indexeddb,

  /// Cache API via `CacheApiStorageAdapter`.
  /// Pairs with a Service Worker for zero-blob-URL image serving.
  cacheApi,

  /// Origin Private File System via `OPFSStorageAdapter`.
  /// Best for large files and video range serving through the SW.
  opfs,
}

enum DownloadPriority {
  high(0),
  normal(1),
  low(2),
  background(3);

  final int value;
  const DownloadPriority(this.value);
}

enum VideoDownloadMode {
  progressive(0),
  full(1);

  final int value;
  const VideoDownloadMode(this.value);
}

enum RetryBackoff {
  fixed(0),
  exponential(1),
  linear(2);

  final int value;
  const RetryBackoff(this.value);
}

enum EvictionPolicyType {
  lru('lru'),
  lfu('lfu'),
  decay('decay');

  final String value;
  const EvictionPolicyType(this.value);
}

/// Eviction policy with config parameters (for custom C++ policies).
///
/// [type] is **required** — it must match the factory name registered
/// in C++ via `registerEvictionPolicyFactory()`. Config values may be
/// `int`, `double`, `String`, or `bool`.
///
/// ```dart
/// CacheConfig(
///   evictionPolicy: EvictionPolicyWithConfig('priority', {
///     'threshold': 0.5,
///     'maxAge': 86400000,
///     'mode': 'strict',
///     'verbose': true,
///   }),
/// )
/// ```
class EvictionPolicyWithConfig {
  /// Required. The C++ factory name registered via `registerEvictionPolicyFactory()`.
  final String type;
  /// Config values: int, double, String, or bool.
  final Map<String, Object> config;

  const EvictionPolicyWithConfig(this.type, [this.config = const {}]);
}

/// Reference to a native C++ cache plugin registered via
/// `registerCachePluginFactory()` in your app's native code (iOS:
/// MediaCacheKit, Android: mediacache-android).
///
/// Plugin hook execution (encryption / hashing / signing / compression / …)
/// runs entirely in C++ — **no cache data ever crosses the Flutter method
/// channel** for plugin invocations. Only the [type] name and scalar
/// [config] map cross the channel once during [MediaCache.create].
///
/// Example:
/// ```dart
/// CachePluginConfig('my-encrypt', {'key': 42, 'mode': 'xor'})
/// ```
class CachePluginConfig {
  /// Required. The C++ factory name registered via `registerCachePluginFactory()`.
  final String type;
  /// Scalar config values: `int`, `double`, `String`, or `bool`.
  final Map<String, Object> config;

  const CachePluginConfig(this.type, [this.config = const {}]);
}

enum EventType {
  mediaRequested(0),
  downloadStarted(1),
  downloadProgress(2),
  downloadCompleted(3),
  downloadFailed(4),
  downloadCancelled(5),
  cacheHit(6),
  cacheMiss(7),
  cacheStored(8),
  cacheEvicted(9),
  cacheExpired(10),
  cacheInvalidated(11),
  cacheCleared(12),
  cacheSyncOrphaned(13),
  cacheSyncCompleted(14),
  error(15),
  entryRevalidated(16);

  final int value;
  const EventType(this.value);
}

class ProactiveSweepConfig {
  final bool enabled;
  final double targetPercent;
  final double intervalHours;

  const ProactiveSweepConfig({
    this.enabled = false,
    this.targetPercent = 50.0,
    this.intervalHours = 24.0,
  });
}

class IdleCacheDecayConfig {
  final bool enabled;
  final double halfLifeDays;
  final int minBudgetBytes;
  final double sweepIntervalHours;

  const IdleCacheDecayConfig({
    this.enabled = false,
    this.halfLifeDays = 7.0,
    this.minBudgetBytes = 0,
    this.sweepIntervalHours = 12.0,
  });
}

class VideoChunkingConfig {
  final bool enabled;
  final int chunkSizeBytes;
  final String defaultEvictionGranularity;

  const VideoChunkingConfig({
    this.enabled = false,
    this.chunkSizeBytes = 2 * 1024 * 1024,
    this.defaultEvictionGranularity = 'video',
  });
}

class SignedUrlResult {
  final String url;
  final int expiresAt;

  const SignedUrlResult({required this.url, this.expiresAt = 0});
}

typedef SignedUrlResolver = Future<SignedUrlResult> Function(String key);

class CacheConfig {
  /// Filesystem base path for native platforms, or IndexedDB database name on web.
  /// Defaults to `'mediacache'` when omitted (useful for web where no filesystem path is needed).
  final String basePath;
  final int maxSizeBytes;
  final CacheStrategy defaultStrategy;
  /// TTL in seconds for cached entries.
  ///
  /// * `null` (default) — use server Cache-Control / Expires headers. If no
  ///   headers, content lives until evicted by size/policy.
  /// * `0` — expire immediately (forces revalidation every time).
  /// * `> 0` — explicit TTL in seconds. Server headers are completely ignored.
  final int? defaultTTL;
  final int maxConcurrentDownloads;
  final int cleanupIntervalMs;
  final bool debug;
  final bool retryEnabled;
  final int retryMaxRetries;
  final RetryBackoff retryBackoff;
  final int retryBackoffDelayMs;
  final bool retryOnReconnect;
  /// Built-in: `EvictionPolicyType.lru`, `.lfu`, `.decay`.
  /// Custom C++ factory: pass the registered type name as a string,
  /// or use [EvictionPolicyWithConfig] for parameters:
  ///
  /// ```dart
  /// evictionPolicy: EvictionPolicyWithConfig('priority', {
  ///   'threshold': 0.5,
  ///   'mode': 'strict',
  /// })
  /// ```
  final Object evictionPolicy;
  final int decayHalfLifeMs;
  final double sizeWeight;
  final double ageWeight;
  final ProactiveSweepConfig proactiveSweep;
  final IdleCacheDecayConfig idleCacheDecay;
  final VideoChunkingConfig? videoChunking;
  final bool includeQueryString;
  /// When `true`, server `Cache-Control` / `Expires` headers are ignored for
  /// every request against this cache; only explicit [defaultTTL] (cache-level)
  /// or per-request [GetOptions.ttl] decides entry lifetime.
  ///
  /// Per-request [GetOptions.ignoreServerHeaders] can still override this on
  /// a per-call basis even when the cache-level default is `false`.
  ///
  /// Default: `false`.
  final bool ignoreServerHeaders;
  final SignedUrlResolver? resolveSignedUrl;

  /// Native C++ cache plugins registered via `registerCachePluginFactory()`
  /// in your app's native code. Each entry can be:
  ///
  /// * A `String` — factory name with default (empty) config.
  /// * A [CachePluginConfig] — factory name + scalar config map.
  ///
  /// Plugin hook logic runs entirely in C++; no cache data crosses the
  /// Flutter method channel during plugin execution. Only the factory name
  /// and scalar config cross the channel once, during [MediaCache.create].
  ///
  /// Ignored on Flutter web (plugins there are wired via the JS plugin
  /// interface from the web runtime instead).
  final List<Object> plugins;

  // ── Web-only configuration ──────────────────────────────────────────

  /// Storage backend for Flutter web. Ignored on native platforms.
  /// Defaults to [WebStorageType.indexeddb].
  final WebStorageType webStorageType;

  /// Cache API bucket name (used when [webStorageType] is [WebStorageType.cacheApi]).
  /// Must match the `cacheName` in the Service Worker handler config.
  /// Defaults to `'media-cache'`.
  final String webCacheName;

  /// URL of a media-cache Service Worker script to register on Flutter web.
  /// When set, the SW is registered during [MediaCache.create] and intercepts
  /// fetch requests to serve cached responses directly from the Cache API or
  /// OPFS. Set to `null` (default) to skip SW registration.
  final String? webServiceWorkerUrl;

  const CacheConfig({
    this.basePath = 'mediacache',
    this.maxSizeBytes = 500 * 1024 * 1024,
    this.defaultStrategy = CacheStrategy.cacheFirst,
    this.defaultTTL,
    this.maxConcurrentDownloads = 6,
    this.cleanupIntervalMs = 3600000,
    this.debug = false,
    this.retryEnabled = false,
    this.retryMaxRetries = 3,
    this.retryBackoff = RetryBackoff.exponential,
    this.retryBackoffDelayMs = 1000,
    this.retryOnReconnect = false,
    this.evictionPolicy = 'decay',
    this.decayHalfLifeMs = 604800000,
    this.sizeWeight = 0.0,
    this.ageWeight = 0.0,
    this.proactiveSweep = const ProactiveSweepConfig(),
    this.idleCacheDecay = const IdleCacheDecayConfig(),
    this.videoChunking,
    this.includeQueryString = true,
    this.ignoreServerHeaders = false,
    this.resolveSignedUrl,
    this.plugins = const [],
    this.webStorageType = WebStorageType.indexeddb,
    this.webCacheName = 'media-cache',
    this.webServiceWorkerUrl,
  });
}

class GetOptions {
  final CacheStrategy strategy;
  /// TTL in seconds for this request.
  ///
  /// * `null` (default) — fall through to [CacheConfig.defaultTTL], then
  ///   server headers. If nothing is set, content lives until evicted.
  /// * `0` — expire immediately (forces revalidation every time).
  /// * `> 0` — explicit TTL in seconds. Server headers are completely ignored.
  final int? ttl;
  final String? cacheKey;
  final bool ignoreServerHeaders;
  final List<String> tags;
  final Map<String, String> headers;
  final bool? includeQueryString;
  final SignedUrlResolver? resolveSignedUrl;

  const GetOptions({
    this.strategy = CacheStrategy.cacheFirst,
    this.ttl,
    this.cacheKey,
    this.ignoreServerHeaders = false,
    this.tags = const [],
    this.headers = const {},
    this.includeQueryString,
    this.resolveSignedUrl,
  });
}

class CacheResult {
  final String uri;
  final bool fromCache;
  final int sizeBytes;
  final String key;
  final String? error;

  const CacheResult({
    required this.uri,
    required this.fromCache,
    required this.sizeBytes,
    required this.key,
    this.error,
  });
}

class CacheStats {
  final int totalSize;
  final int maxSize;
  final int entryCount;
  final double usagePercent;
  final int activeDownloads;
  final int queuedDownloads;

  const CacheStats({
    required this.totalSize,
    required this.maxSize,
    required this.entryCount,
    required this.usagePercent,
    required this.activeDownloads,
    required this.queuedDownloads,
  });
}

class CacheEntry {
  final String key;
  final String url;
  final int totalSize;
  final int cachedBytes;
  final bool complete;
  final int createdAt;
  final int lastAccessedAt;
  final int expiresAt;
  final bool pinned;
  final int chunkIndex;
  final int chunkCount;
  final int cachedChunkCount;
  final String? evictionGranularity;
  final String? filename;

  const CacheEntry({
    required this.key,
    required this.url,
    required this.totalSize,
    required this.cachedBytes,
    required this.complete,
    required this.createdAt,
    required this.lastAccessedAt,
    required this.expiresAt,
    this.pinned = false,
    this.chunkIndex = -1,
    this.chunkCount = 0,
    this.cachedChunkCount = 0,
    this.evictionGranularity,
    this.filename,
  });

  double get cachedPercent =>
      totalSize > 0 ? cachedBytes / totalSize * 100.0 : 0.0;
}

class CacheMetrics {
  final int totalRequests;
  final int cacheHits;
  final int cacheMisses;
  final double hitRate;
  final int totalBytesDownloaded;
  final int totalBytesServedFromCache;
  final int bandwidthSaved;
  final double bandwidthSavedPercent;
  final double avgCacheLatencyMs;
  final double avgNetworkLatencyMs;
  final int totalErrors;
  final int failedDownloads;
  final int activeDownloads;
  final int completedDownloads;

  const CacheMetrics({
    required this.totalRequests,
    required this.cacheHits,
    required this.cacheMisses,
    required this.hitRate,
    required this.totalBytesDownloaded,
    required this.totalBytesServedFromCache,
    required this.bandwidthSaved,
    required this.bandwidthSavedPercent,
    required this.avgCacheLatencyMs,
    required this.avgNetworkLatencyMs,
    required this.totalErrors,
    required this.failedDownloads,
    required this.activeDownloads,
    required this.completedDownloads,
  });
}

class SyncResult {
  final int orphanedEntries;
  final int orphanedFiles;
  final int removedFiles;

  const SyncResult({
    required this.orphanedEntries,
    required this.orphanedFiles,
    required this.removedFiles,
  });
}

class CacheEvent {
  final EventType type;
  final String key;
  final int sizeBytes;
  final double percent;

  const CacheEvent({
    required this.type,
    required this.key,
    required this.sizeBytes,
    required this.percent,
  });
}

class ByteRange {
  final int start;
  final int end;

  const ByteRange({required this.start, required this.end});

  int get length => end - start;
}


// ── DownloadHandle & live state ─────────────────────────────────────────

enum HandleStatus {
  idle,
  downloading,
  cached,
  error,
}

HandleStatus parseHandleStatus(String s) {
  switch (s) {
    case 'cached':
      return HandleStatus.cached;
    case 'downloading':
      return HandleStatus.downloading;
    case 'error':
      return HandleStatus.error;
    default:
      return HandleStatus.idle;
  }
}

class HandleState {
  final String? uri;
  final HandleStatus status;
  final bool loading;
  final String? error;
  final CacheResult? result;

  const HandleState({
    this.uri,
    this.status = HandleStatus.idle,
    this.loading = false,
    this.error,
    this.result,
  });

  HandleState copyWith({
    String? uri,
    HandleStatus? status,
    bool? loading,
    String? error,
    CacheResult? result,
  }) {
    return HandleState(
      uri: uri ?? this.uri,
      status: status ?? this.status,
      loading: loading ?? this.loading,
      error: error ?? this.error,
      result: result ?? this.result,
    );
  }
}

