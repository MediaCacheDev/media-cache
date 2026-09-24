import React, { useState, useEffect, useCallback } from 'react';
import {
  View,
  Text,
  StyleSheet,
  TouchableOpacity,
  ScrollView,
} from 'react-native';
import {
  useCacheBackend,
  type BackendCacheStats,
  type BackendCacheMetrics,
  type BackendCacheEntry,
  type BackendCacheEvent,
  type BackendEventType,
} from 'media-cache/react-native';
import { NativeMediaCache } from 'media-cache-react-native';
import { DemoConfig } from '../cache-context';

// Structural events change the *shape* of the list (rows added/removed) or the
// aggregate stats/metrics. We pull a fresh, debounced snapshot on these only -
// never on the `downloadProgress` firehose, which is patched in place from the
// event payload (see below). This turns "N round-trips per event" into
// "1 snapshot on mount + O(1) local patches".
const STRUCTURAL_EVENTS: BackendEventType[] = [
  'downloadStarted',
  'downloadCompleted',
  'downloadFailed',
  'downloadCancelled',
  'cacheStored',
  'cacheEvicted',
  'cacheInvalidated',
  'cacheCleared',
];

const EMPTY_STATS: BackendCacheStats = {
  totalSizeBytes: 0,
  maxSizeBytes: 0,
  entryCount: 0,
  activeDownloads: 0,
  queuedDownloads: 0,
  usagePercent: 0,
};

const EMPTY_METRICS: BackendCacheMetrics = {
  totalRequests: 0,
  cacheHits: 0,
  cacheMisses: 0,
  hitRate: 0,
  totalBytesDownloaded: 0,
  totalBytesServedFromCache: 0,
  bandwidthSaved: 0,
  bandwidthSavedPercent: 0,
  avgCacheLatencyMs: 0,
  avgNetworkLatencyMs: 0,
  totalErrors: 0,
  totalRetries: 0,
  failedDownloads: 0,
  activeDownloads: 0,
  queuedDownloads: 0,
  completedDownloads: 0,
  suppressedRequests: 0,
  activeFailures: 0,
};

export function DownloadsScreen() {
  const cache = useCacheBackend();
  const [stats, setStats] = useState<BackendCacheStats>(EMPTY_STATS);
  const [metrics, setMetrics] = useState<BackendCacheMetrics>(EMPTY_METRICS);
  const [entries, setEntries] = useState<BackendCacheEntry[]>([]);

  // Payload-driven, not snapshot-per-event:
  //  • `downloadProgress` (the firehose) patches the matching row in place from
  //    the event payload (`bytesReceived` / `totalBytes` / `percent`) - zero SDK
  //    round-trips on the hot path.
  //  • Structural events (add/remove/evict/clear) schedule ONE debounced
  //    `list()` + `stats()` + `metrics()` reconcile to pick up rows/aggregates a
  //    single payload can't describe (e.g. URL on first insert, total size).
  useEffect(() => {
    let cancelled = false;
    let scheduled = false;
    const reconcile = async () => {
      scheduled = false;
      try {
        const [s, m, e] = await Promise.all([
          cache.stats(),
          cache.metrics(),
          cache.listAll(),
        ]);
        if (cancelled) return;
        setStats(s);
        setMetrics(m);
        setEntries(e);
      } catch {}
    };
    const scheduleReconcile = () => {
      if (scheduled || cancelled) return;
      scheduled = true;
      setTimeout(reconcile, 100);
    };

    // Hot path: patch the row from the payload. Upsert a minimal row if the
    // structural reconcile hasn't landed it yet (progress can beat the debounce).
    // On `downloadProgress`, `sizeBytes` carries bytesReceived and `totalBytes`
    // the advertised content length (see BackendCacheEvent docs).
    const onProgress = (event: BackendCacheEvent) => {
      if (cancelled || !event.key) return;
      const cachedBytes = event.sizeBytes ?? 0;
      const totalBytes = event.totalBytes ?? 0;
      setEntries(prev => {
        let found = false;
        const next = prev.map(row => {
          if (row.key !== event.key) return row;
          found = true;
          return {
            ...row,
            cachedBytes,
            totalSize: totalBytes > 0 ? totalBytes : row.totalSize,
            complete: false,
          };
        });
        if (found) return next;
        return [
          ...next,
          {
            key: event.key,
            url: event.key,
            cachedBytes,
            totalSize: totalBytes,
            complete: false,
          } as BackendCacheEntry,
        ];
      });
    };

    reconcile(); // initial snapshot on mount
    const unsubs = STRUCTURAL_EVENTS.map(t => cache.on(t, scheduleReconcile));
    unsubs.push(cache.on('downloadProgress', onProgress));
    return () => {
      cancelled = true;
      unsubs.forEach(u => u());
    };
  }, [cache]);

  const enqueueImages = useCallback(() => {
    DemoConfig.IMAGE_URLS.forEach(url => {
      cache.get(url).catch(() => {});
    });
  }, [cache]);

  const enqueueVideo = useCallback(() => {
    cache.get(DemoConfig.VIDEO_URL).catch(() => {});
  }, [cache]);

  const enqueueAll = useCallback(() => {
    enqueueImages();
    enqueueVideo();
  }, [enqueueImages, enqueueVideo]);

  // Cancelling is native-only; the JS engine has no cache-wide download list to stop.
  const cancelAll = useCallback(() => {
    if (cache instanceof NativeMediaCache) void cache.cancelAllDownloads();
  }, [cache]);

  const clearAll = useCallback(async () => {
    if (cache instanceof NativeMediaCache) void cache.cancelAllDownloads();
    await cache.clear();
  }, [cache]);

  return (
    <ScrollView style={styles.container}>
      <View style={styles.statsCard}>
        <Text style={styles.statsTitle}>Download Queue</Text>
        <View style={styles.statsGrid}>
          <StatPill label="Active" value={stats.activeDownloads} color="#4caf50" />
          <StatPill label="Queued" value={stats.queuedDownloads} color="#ff9800" />
          <StatPill label="Entries" value={stats.entryCount} color="#2196f3" />
          <StatPill label="Size" value={formatBytes(stats.totalSizeBytes)} color="#e94560" />
        </View>
      </View>

      <View style={styles.metricsCard}>
        <Text style={styles.statsTitle}>Download Metrics</Text>
        <InfoRow label="Downloaded" value={formatBytes(metrics.totalBytesDownloaded)} />
        <InfoRow label="Requests" value={String(metrics.totalRequests)} />
        <InfoRow
          label="Hit Rate"
          value={`${(metrics.hitRate * 100).toFixed(1)}%`}
        />
        <InfoRow
          label="Bandwidth Saved"
          value={formatBytes(metrics.bandwidthSaved)}
        />
        <InfoRow
          label="Avg Cache Lat."
          value={`${metrics.avgCacheLatencyMs.toFixed(1)}ms`}
        />
        <InfoRow
          label="Avg Network Lat."
          value={`${metrics.avgNetworkLatencyMs.toFixed(1)}ms`}
        />
        <InfoRow label="Failed" value={String(metrics.failedDownloads)} />
        <InfoRow label="Errors" value={String(metrics.totalErrors)} />
      </View>

      <View style={styles.buttonRow}>
        <TouchableOpacity style={[styles.btn, styles.btnPrimary]} onPress={enqueueImages}>
          <Text style={styles.btnText}>Images</Text>
        </TouchableOpacity>
        <TouchableOpacity style={[styles.btn, styles.btnPrimary]} onPress={enqueueVideo}>
          <Text style={styles.btnText}>Video</Text>
        </TouchableOpacity>
        <TouchableOpacity style={[styles.btn, styles.btnAccent]} onPress={enqueueAll}>
          <Text style={styles.btnText}>All</Text>
        </TouchableOpacity>
      </View>

      <View style={styles.buttonRow}>
        <TouchableOpacity style={[styles.btn, styles.btnWarn]} onPress={cancelAll}>
          <Text style={styles.btnText}>Cancel All</Text>
        </TouchableOpacity>
        <TouchableOpacity style={[styles.btn, styles.btnDanger]} onPress={clearAll}>
          <Text style={styles.btnText}>Clear All</Text>
        </TouchableOpacity>
      </View>

      <Text style={styles.sectionTitle}>Entries</Text>
      {entries.length === 0 && (
        <Text style={styles.emptyText}>
          No cache entries. Tap a button above to start downloads.
        </Text>
      )}
      {entries.map(entry => {
        const progress =
          entry.totalSize > 0
            ? (entry.cachedBytes / entry.totalSize) * 100
            : entry.complete
              ? 100
              : 0;
        const truncatedUrl =
          entry.url.length > 45 ? '...' + entry.url.slice(-42) : entry.url;

        return (
          <View key={entry.key} style={styles.entryCard}>
            <View style={styles.entryHeader}>
              <Text style={styles.entryKey} numberOfLines={1}>
                {entry.key}
              </Text>
              <View
                style={[
                  styles.statusDot,
                  entry.complete ? styles.dotComplete : styles.dotPending,
                ]}
              />
            </View>
            <Text style={styles.entryUrl} numberOfLines={1}>
              {truncatedUrl}
            </Text>

            <View style={styles.progressContainer}>
              <View style={styles.progressBg}>
                <View
                  style={[
                    styles.progressFill,
                    { width: `${Math.min(progress, 100)}%` },
                    entry.complete ? styles.progressComplete : {},
                  ]}
                />
              </View>
              <Text style={styles.progressText}>{progress.toFixed(0)}%</Text>
            </View>

            <View style={styles.entryMeta}>
              <Text style={styles.metaText}>
                {formatBytes(entry.cachedBytes)} / {formatBytes(entry.totalSize)}
              </Text>
              {!entry.complete && (
                <TouchableOpacity
                  style={styles.cancelBtn}
                  onPress={() => {
                    if (cache instanceof NativeMediaCache) void cache.cancelDownload(entry.key);
                  }}>
                  <Text style={styles.cancelBtnText}>Cancel</Text>
                </TouchableOpacity>
              )}
              {entry.complete && (
                <TouchableOpacity
                  style={styles.removeBtn}
                  onPress={() => cache.invalidate(entry.key)}>
                  <Text style={styles.removeBtnText}>Remove</Text>
                </TouchableOpacity>
              )}
            </View>
          </View>
        );
      })}

      <View style={{ height: 40 }} />
    </ScrollView>
  );
}

function InfoRow({ label, value }: { label: string; value: string }) {
  return (
    <View style={infoStyles.row}>
      <Text style={infoStyles.label}>{label}</Text>
      <Text style={infoStyles.value}>{value}</Text>
    </View>
  );
}

const infoStyles = StyleSheet.create({
  row: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    paddingVertical: 2,
  },
  label: { fontSize: 13, color: '#888' },
  value: { fontSize: 13, color: '#fff', fontFamily: 'monospace' },
});

function StatPill({
  label,
  value,
  color,
}: {
  label: string;
  value: number | string;
  color: string;
}) {
  return (
    <View style={[statPillStyles.pill, { borderColor: color }]}>
      <Text style={[statPillStyles.value, { color }]}>
        {typeof value === 'number' ? value : value}
      </Text>
      <Text style={statPillStyles.label}>{label}</Text>
    </View>
  );
}

const statPillStyles = StyleSheet.create({
  pill: {
    borderWidth: 1,
    borderRadius: 10,
    paddingHorizontal: 14,
    paddingVertical: 8,
    alignItems: 'center',
    minWidth: 72,
  },
  value: { fontSize: 18, fontWeight: '700' },
  label: { fontSize: 10, color: '#888', marginTop: 2 },
});

function formatBytes(b: number): string {
  if (b < 1024) return `${b} B`;
  if (b < 1048576) return `${(b / 1024).toFixed(0)} KB`;
  return `${(b / 1048576).toFixed(1)} MB`;
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#1a1a2e', padding: 16 },
  statsCard: {
    backgroundColor: '#16213e',
    borderRadius: 12,
    padding: 16,
    marginBottom: 8,
  },
  metricsCard: {
    backgroundColor: '#16213e',
    borderRadius: 12,
    padding: 16,
    marginBottom: 12,
  },
  statsTitle: { fontSize: 16, fontWeight: '700', color: '#fff', marginBottom: 12 },
  statsGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
    justifyContent: 'space-between',
  },
  buttonRow: {
    flexDirection: 'row',
    gap: 8,
    marginBottom: 8,
  },
  btn: { flex: 1, paddingVertical: 12, borderRadius: 10, alignItems: 'center' },
  btnPrimary: { backgroundColor: '#0f3460' },
  btnAccent: { backgroundColor: '#533483' },
  btnWarn: { backgroundColor: '#ff9800' },
  btnDanger: { backgroundColor: '#e94560' },
  btnText: { color: '#fff', fontWeight: '700', fontSize: 14 },
  sectionTitle: {
    fontSize: 14,
    fontWeight: '700',
    color: '#aaa',
    textTransform: 'uppercase',
    letterSpacing: 1,
    marginTop: 16,
    marginBottom: 8,
  },
  emptyText: { color: '#555', fontSize: 13, textAlign: 'center', marginTop: 20 },
  entryCard: {
    backgroundColor: '#16213e',
    borderRadius: 10,
    padding: 14,
    marginBottom: 8,
  },
  entryHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 4,
  },
  entryKey: { fontSize: 13, fontWeight: '600', color: '#fff', flex: 1 },
  statusDot: { width: 8, height: 8, borderRadius: 4, marginLeft: 8 },
  dotComplete: { backgroundColor: '#4caf50' },
  dotPending: { backgroundColor: '#ff9800' },
  entryUrl: { fontSize: 11, color: '#555', fontFamily: 'monospace', marginBottom: 8 },
  progressContainer: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    marginBottom: 6,
  },
  progressBg: {
    flex: 1,
    height: 8,
    backgroundColor: '#333',
    borderRadius: 4,
    overflow: 'hidden',
  },
  progressFill: {
    height: '100%',
    backgroundColor: '#2196f3',
    borderRadius: 4,
  },
  progressComplete: { backgroundColor: '#4caf50' },
  progressText: { fontSize: 12, color: '#888', fontFamily: 'monospace', width: 36 },
  entryMeta: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  metaText: { fontSize: 11, color: '#888' },
  cancelBtn: {
    backgroundColor: 'rgba(233,69,96,0.2)',
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 6,
  },
  cancelBtnText: { fontSize: 11, color: '#e94560', fontWeight: '600' },
  removeBtn: {
    backgroundColor: 'rgba(136,136,136,0.2)',
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 6,
  },
  removeBtnText: { fontSize: 11, color: '#888', fontWeight: '600' },
});
