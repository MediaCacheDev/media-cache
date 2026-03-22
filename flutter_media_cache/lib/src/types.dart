enum CacheStrategy {
  cacheFirst(0),
  networkFirst(1),
  staleWhileRevalidate(2),
  cacheOnly(3),
  networkOnly(4);

  final int value;
  const CacheStrategy(this.value);
}

enum DownloadPriority {
  high(0),
  normal(1),
  low(2),
  background(3);

  final int value;
  const DownloadPriority(this.value);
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
  error(13);

  final int value;
  const EventType(this.value);
}

class CacheResult {
  final String uri;
  final bool fromCache;
  final int sizeBytes;
  final String key;

  const CacheResult({
    required this.uri,
    required this.fromCache,
    required this.sizeBytes,
    required this.key,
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

  const CacheEntry({
    required this.key,
    required this.url,
    required this.totalSize,
    required this.cachedBytes,
    required this.complete,
    required this.createdAt,
    required this.lastAccessedAt,
    required this.expiresAt,
  });
}

class CacheMetrics {
  final int totalRequests;
  final int cacheHits;
  final int cacheMisses;
  final double hitRate;
  final int totalBytesDownloaded;
  final int bandwidthSaved;
  final double avgCacheLatencyMs;
  final double avgNetworkLatencyMs;
  final int totalErrors;
  final int failedDownloads;

  const CacheMetrics({
    required this.totalRequests,
    required this.cacheHits,
    required this.cacheMisses,
    required this.hitRate,
    required this.totalBytesDownloaded,
    required this.bandwidthSaved,
    required this.avgCacheLatencyMs,
    required this.avgNetworkLatencyMs,
    required this.totalErrors,
    required this.failedDownloads,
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
