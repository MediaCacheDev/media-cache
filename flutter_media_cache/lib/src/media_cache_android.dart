import 'dart:async';
import 'dart:typed_data';
import 'package:flutter/services.dart';
import 'dart:convert';

import 'types.dart';

const _channel = MethodChannel('flutter_media_cache');

class MediaCacheAndroid {
  int _cachePtr = 0;
  int _connectivityPtr = 0;
  bool _disposed = false;
  final List<int> _listenerIds = [];

  int get nativePointerAddress => _cachePtr;

  Future<void> init(CacheConfig config) async {
    final result = await _channel.invokeMapMethod<String, dynamic>('create', {
      'basePath': config.basePath,
      'maxSizeBytes': config.maxSizeBytes,
      'defaultStrategy': config.defaultStrategy.value,
      'defaultTTL': config.defaultTTL ?? -1,
      'maxConcurrentDownloads': config.maxConcurrentDownloads,
      'cleanupIntervalMs': config.cleanupIntervalMs,
      'debug': config.debug ? 1 : 0,
      'retryEnabled': config.retryEnabled ? 1 : 0,
      'retryMaxRetries': config.retryMaxRetries,
      'retryBackoff': config.retryBackoff.value,
      'retryBackoffDelayMs': config.retryBackoffDelayMs,
      'retryOnReconnect': config.retryOnReconnect ? 1 : 0,
      'evictionPolicy': config.evictionPolicy is EvictionPolicyWithConfig
          ? {'type': (config.evictionPolicy as EvictionPolicyWithConfig).type, ...(config.evictionPolicy as EvictionPolicyWithConfig).config}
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
      'videoChunkingEnabled': (config.videoChunking?.enabled ?? false) ? 1 : 0,
      'videoChunkSizeBytes': config.videoChunking?.chunkSizeBytes ?? 2 * 1024 * 1024,
      'videoChunkDefaultEvictionGranularity': config.videoChunking?.defaultEvictionGranularity ?? 'video',
      'includeQueryString': config.includeQueryString,
    });
    _cachePtr = (result!['cachePtr'] as num).toInt();
    _connectivityPtr = (result['connectivityPtr'] as num).toInt();
    if (_cachePtr == 0) {
      throw StateError('Failed to create MediaCache');
    }
  }

  Future<void> dispose() async {
    if (!_disposed) {
      _disposed = true;
      for (final id in _listenerIds) {
        await _channel.invokeMethod('removeEvent', {
          'cachePtr': _cachePtr,
          'listenerId': id,
        });
      }
      _listenerIds.clear();
      await _channel.invokeMethod('destroy', {
        'cachePtr': _cachePtr,
        'connectivityPtr': _connectivityPtr,
      });
    }
  }

  Future<void> setOnline(bool online) async {
    if (_connectivityPtr != 0) {
      await _channel.invokeMethod('setOnline', {
        'ptr': _connectivityPtr,
        'online': online,
      });
    }
  }

  Future<CacheResult?> get(String url, GetOptions opts) async {
    _checkDisposed();
    final json = await _channel.invokeMethod<String>('get', {
      'cachePtr': _cachePtr,
      'url': url,
      'strategy': opts.strategy.value,
      'ttl': opts.ttl ?? -1,
      'cacheKey': opts.cacheKey,
      'ignoreServerHeaders': opts.ignoreServerHeaders ? 1 : 0,
      'integrity': opts.integrity,
      'tags': opts.tags,
      'headerKeys': opts.headers.keys.toList(),
      'headerValues': opts.headers.values.toList(),
      if (opts.includeQueryString != null) 'includeQueryString': opts.includeQueryString,
    });
    final map = jsonDecode(json!) as Map<String, dynamic>;
    final uri = map['uri'] as String? ?? '';
    final fromCache = map['fromCache'] as bool? ?? false;
    final sizeBytes = (map['sizeBytes'] as num?)?.toInt() ?? 0;

    if (uri.isEmpty && !fromCache && sizeBytes == 0) {
      return null;
    }
    return CacheResult(
      uri: uri,
      fromCache: fromCache,
      sizeBytes: sizeBytes,
      key: map['key'] as String? ?? '',
    );
  }

  Future<bool> has(String key) async {
    _checkDisposed();
    return await _channel.invokeMethod<bool>('has', {
      'cachePtr': _cachePtr,
      'key': key,
    }) ?? false;
  }

  Future<void> invalidate(String key) async {
    _checkDisposed();
    await _channel.invokeMethod('invalidate', {
      'cachePtr': _cachePtr,
      'key': key,
    });
  }

  Future<void> pin(String key) async {
    _checkDisposed();
    await _channel.invokeMethod('pin', {
      'cachePtr': _cachePtr,
      'key': key,
    });
  }

  Future<void> unpin(String key) async {
    _checkDisposed();
    await _channel.invokeMethod('unpin', {
      'cachePtr': _cachePtr,
      'key': key,
    });
  }

  Future<List<CacheEntry>> listChunks(String key) async {
    _checkDisposed();
    final result = await _channel.invokeMethod('listChunks', {
      'cachePtr': _cachePtr,
      'key': key,
    });
    final arr = (result is String ? jsonDecode(result) : result) as List;
    return arr.map((e) {
      final m = e as Map<String, dynamic>;
      return CacheEntry(
        key: m['key'] as String? ?? '',
        url: m['url'] as String? ?? '',
        totalSize: (m['totalSize'] as num?)?.toInt() ?? 0,
        cachedBytes: (m['cachedBytes'] as num?)?.toInt() ?? 0,
        complete: m['complete'] as bool? ?? false,
        createdAt: (m['createdAt'] as num?)?.toInt() ?? 0,
        lastAccessedAt: (m['lastAccessedAt'] as num?)?.toInt() ?? 0,
        expiresAt: (m['expiresAt'] as num?)?.toInt() ?? 0,
        pinned: m['pinned'] as bool? ?? false,
        chunkIndex: (m['chunkIndex'] as num?)?.toInt() ?? -1,
        filename: m['filename'] as String?,
      );
    }).toList();
  }

  Future<void> setEvictionGranularity(String key, String granularity) async {
    _checkDisposed();
    await _channel.invokeMethod('setEvictionGranularity', {
      'cachePtr': _cachePtr,
      'key': key,
      'granularity': granularity,
    });
  }

  Future<int> invalidateByTag(String tag) async {
    _checkDisposed();
    return await _channel.invokeMethod<int>('invalidateByTag', {
      'cachePtr': _cachePtr,
      'tag': tag,
    }) ?? 0;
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
      totalSize: (s['totalSize'] as num?)?.toInt() ?? 0,
      maxSize: (s['maxSize'] as num?)?.toInt() ?? 0,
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
      totalBytesServedFromCache: (m['totalBytesServedFromCache'] as num?)?.toInt() ?? 0,
      bandwidthSaved: (m['bandwidthSaved'] as num?)?.toInt() ?? 0,
      bandwidthSavedPercent: (m['bandwidthSavedPercent'] as num?)?.toDouble() ?? 0,
      avgCacheLatencyMs: (m['avgCacheLatencyMs'] as num?)?.toDouble() ?? 0,
      avgNetworkLatencyMs: (m['avgNetworkLatencyMs'] as num?)?.toDouble() ?? 0,
      totalErrors: (m['totalErrors'] as num?)?.toInt() ?? 0,
      failedDownloads: (m['failedDownloads'] as num?)?.toInt() ?? 0,
      activeDownloads: (m['activeDownloads'] as num?)?.toInt() ?? 0,
      completedDownloads: (m['completedDownloads'] as num?)?.toInt() ?? 0,
    );
  }

  Future<void> resetMetrics() async {
    _checkDisposed();
    await _channel.invokeMethod('resetMetrics', {'cachePtr': _cachePtr});
  }

  Future<List<CacheEntry>> listAll() async {
    _checkDisposed();
    final json = await _channel.invokeMethod<String>('listAll', {
      'cachePtr': _cachePtr,
    });
    final arr = jsonDecode(json!) as List<dynamic>;
    return arr.map((e) {
      final m = e as Map<String, dynamic>;
      return CacheEntry(
        key: m['key'] as String? ?? '',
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
        evictionGranularity: m['evictionGranularity'] as String?,
        filename: m['filename'] as String?,
      );
    }).toList();
  }

  Future<CacheEntry?> getEntry(String key) async {
    _checkDisposed();
    final json = await _channel.invokeMethod<String?>('getEntry', {
      'cachePtr': _cachePtr,
      'key': key,
    });
    if (json == null) return null;
    final m = jsonDecode(json) as Map<String, dynamic>;
    return CacheEntry(
      key: m['key'] as String? ?? '',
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
      evictionGranularity: m['evictionGranularity'] as String?,
      filename: m['filename'] as String?,
    );
  }

  Future<SyncResult> sync({bool removeOrphans = true}) async {
    _checkDisposed();
    final json = await _channel.invokeMethod<String>('sync', {
      'cachePtr': _cachePtr,
      'removeOrphans': removeOrphans,
    });
    final s = jsonDecode(json!) as Map<String, dynamic>;
    return SyncResult(
      orphanedEntries: (s['orphanedEntries'] as num?)?.toInt() ?? 0,
      orphanedFiles: (s['orphanedFiles'] as num?)?.toInt() ?? 0,
      removedFiles: (s['removedFiles'] as num?)?.toInt() ?? 0,
    );
  }

  Future<void> enqueueDownload(String key, String url,
      {int rangeStart = -1, int rangeEnd = -1, int priority = 1}) async {
    _checkDisposed();
    await _channel.invokeMethod('enqueueDownload', {
      'cachePtr': _cachePtr,
      'key': key,
      'url': url,
      'rangeStart': rangeStart,
      'rangeEnd': rangeEnd,
      'priority': priority,
    });
  }

  Future<void> cancelDownload(String key) async {
    _checkDisposed();
    await _channel.invokeMethod('cancelDownload', {
      'cachePtr': _cachePtr,
      'key': key,
    });
  }

  Future<int> createSession(String key, String url, int prefetchStrategy, int cacheStrategy) async {
    _checkDisposed();
    return await _channel.invokeMethod<int>('createSession', {
      'cachePtr': _cachePtr,
      'key': key,
      'url': url,
      'prefetchStrategy': prefetchStrategy,
      'cacheStrategy': cacheStrategy,
    }) ?? 0;
  }

  Future<void> destroySession(int sessionPtr) async {
    await _channel.invokeMethod('destroySession', {
      'sessionPtr': sessionPtr,
    });
  }

  Future<Uint8List> readBlocking(String key, int start, int end) async {
    _checkDisposed();
    final size = end - start;
    if (size <= 0) return Uint8List(0);
    final result = await _channel.invokeMethod<Uint8List>('readBlocking', {
      'cachePtr': _cachePtr,
      'key': key,
      'offset': start,
      'length': size,
    });
    return result ?? Uint8List(0);
  }

  Future<void> requestRange(int sessionPtr, int start, int end) async {
    await _channel.invokeMethod('requestRange', {
      'sessionPtr': sessionPtr,
      'start': start,
      'end': end,
    });
  }

  Future<void> sessionPlayerIdle(int sessionPtr) async {
    await _channel.invokeMethod('sessionPlayerIdle', {
      'sessionPtr': sessionPtr,
    });
  }

  Future<int> getTotalSize(String key) async {
    _checkDisposed();
    return await _channel.invokeMethod<int>('getTotalSize', {
      'cachePtr': _cachePtr,
      'key': key,
    }) ?? 0;
  }

  Future<List<ByteRange>> bufferedRanges(String key) async {
    _checkDisposed();
    final result = await _channel.invokeMethod<List>('getBufferedRanges', {
      'cachePtr': _cachePtr,
      'key': key,
    });
    if (result == null || result.isEmpty) return [];
    final ranges = <ByteRange>[];
    for (int i = 0; i < result.length - 1; i += 2) {
      ranges.add(ByteRange(
        start: (result[i] as num).toInt(),
        end: (result[i + 1] as num).toInt(),
      ));
    }
    return ranges;
  }

  Future<int> onEvent(int eventType) async {
    _checkDisposed();
    final id = await _channel.invokeMethod<int>('onEvent', {
      'cachePtr': _cachePtr,
      'eventType': eventType,
    }) ?? 0;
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
