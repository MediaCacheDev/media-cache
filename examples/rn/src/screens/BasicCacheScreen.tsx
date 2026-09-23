import React, { useState, useCallback, useEffect } from 'react';
import {
  View,
  Text,
  StyleSheet,
  FlatList,
  TouchableOpacity,
  ActivityIndicator,
} from 'react-native';
import {
  useCacheBackend,
  type BackendCachedMedia,
  type BackendCacheStats,
  type BackendEventType,
} from 'media-cache/react-native';
import { DemoConfig } from '../cache-context';

// Events after which the stats card / usage bar should re-pull - keeps the
// header live via push instead of a polling timer.
const STATS_EVENTS: BackendEventType[] = [
  'downloadCompleted',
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

interface CacheItem {
  url: string;
  result?: BackendCachedMedia;
  loading: boolean;
  elapsedMs?: number;
}

export function BasicCacheScreen() {
  const cache = useCacheBackend();
  const [items, setItems] = useState<CacheItem[]>(
    DemoConfig.IMAGE_URLS.map(url => ({ url, loading: false })),
  );
  const [stats, setStats] = useState<BackendCacheStats>(EMPTY_STATS);
  const [fetchingAll, setFetchingAll] = useState(false);

  const refreshStats = useCallback(() => {
    cache.stats().then(setStats).catch(() => {});
  }, [cache]);

  // Live stats via push: refresh once on mount, then whenever a cache-mutating
  // event fires (from this tab or any other). No polling timer.
  useEffect(() => {
    refreshStats();
    const unsubs = STATS_EVENTS.map(t => cache.on(t, () => refreshStats()));
    return () => unsubs.forEach(u => u());
  }, [cache, refreshStats]);

  const fetchOne = useCallback(
    async (index: number) => {
      setItems(prev =>
        prev.map((item, i) => (i === index ? { ...item, loading: true } : item)),
      );
      const start = Date.now();
      try {
        const result = await cache.get(items[index].url);
        const elapsedMs = Date.now() - start;
        setItems(prev =>
          prev.map((item, i) =>
            i === index ? { ...item, result, loading: false, elapsedMs } : item,
          ),
        );
      } catch {
        setItems(prev =>
          prev.map((item, i) =>
            i === index ? { ...item, loading: false } : item,
          ),
        );
      }
      refreshStats();
    },
    [cache, items, refreshStats],
  );

  const fetchAll = useCallback(async () => {
    setFetchingAll(true);
    for (let i = 0; i < items.length; i++) {
      await fetchOne(i);
    }
    setFetchingAll(false);
    refreshStats();
  }, [items.length, fetchOne, refreshStats]);

  const clearCache = useCallback(async () => {
    await cache.clear();
    setItems(prev =>
      prev.map(item => ({ url: item.url, loading: false })),
    );
    refreshStats();
  }, [cache, refreshStats]);

  const renderItem = useCallback(
    ({ item, index }: { item: CacheItem; index: number }) => {
      const truncatedUrl =
        item.url.length > 40 ? '...' + item.url.slice(-37) : item.url;
      return (
        <TouchableOpacity style={styles.row} onPress={() => fetchOne(index)}>
          <View style={styles.rowLeft}>
            <Text style={styles.urlText} numberOfLines={1}>
              {truncatedUrl}
            </Text>
            {item.result && (
              <View style={styles.rowMeta}>
                <Text style={styles.metaText}>
                  {formatBytes(item.result.sizeBytes)}
                </Text>
                {item.elapsedMs !== undefined && (
                  <Text style={styles.metaText}>{item.elapsedMs}ms</Text>
                )}
              </View>
            )}
          </View>
          <View style={styles.rowRight}>
            {item.loading ? (
              <ActivityIndicator size="small" color="#e94560" />
            ) : item.result ? (
              <View
                style={[
                  styles.badge,
                  item.result.fromCache ? styles.badgeCached : styles.badgeNetwork,
                ]}>
                <Text style={styles.badgeText}>
                  {item.result.fromCache ? 'Cached' : 'Network'}
                </Text>
              </View>
            ) : (
              <Text style={styles.tapHint}>Tap</Text>
            )}
          </View>
        </TouchableOpacity>
      );
    },
    [fetchOne],
  );

  return (
    <View style={styles.container}>
      <View style={styles.statsCard}>
        <Text style={styles.statsTitle}>Cache Stats</Text>
        <View style={styles.statsRow}>
          <StatBox label="Size" value={formatBytes(stats.totalSizeBytes)} />
          <StatBox label="Entries" value={String(stats.entryCount)} />
          <StatBox
            label="Usage"
            value={
              stats.maxSizeBytes > 0
                ? `${((stats.totalSizeBytes / stats.maxSizeBytes) * 100).toFixed(1)}%`
                : '0.0%'
            }
          />
        </View>
        <View style={styles.usageBar}>
          <View
            style={[
              styles.usageFill,
              {
                width: `${stats.maxSizeBytes > 0 ? Math.min((stats.totalSizeBytes / stats.maxSizeBytes) * 100, 100) : 0}%`,
              },
            ]}
          />
        </View>
      </View>

      <FlatList
        data={items}
        renderItem={renderItem}
        keyExtractor={item => item.url}
        style={styles.list}
        contentContainerStyle={styles.listContent}
      />

      <View style={styles.actions}>
        <TouchableOpacity
          style={[styles.btn, styles.btnPrimary]}
          onPress={fetchAll}
          disabled={fetchingAll}>
          {fetchingAll ? (
            <ActivityIndicator size="small" color="#fff" />
          ) : (
            <Text style={styles.btnText}>Fetch All</Text>
          )}
        </TouchableOpacity>
        <TouchableOpacity style={[styles.btn, styles.btnDanger]} onPress={clearCache}>
          <Text style={styles.btnText}>Clear Cache</Text>
        </TouchableOpacity>
        <TouchableOpacity style={[styles.btn, styles.btnSecondary]} onPress={refreshStats}>
          <Text style={styles.btnText}>Refresh</Text>
        </TouchableOpacity>
      </View>
    </View>
  );
}

function StatBox({ label, value }: { label: string; value: string }) {
  return (
    <View style={styles.statBox}>
      <Text style={styles.statValue}>{value}</Text>
      <Text style={styles.statLabel}>{label}</Text>
    </View>
  );
}

function formatBytes(b: number): string {
  if (b < 1024) return `${b} B`;
  if (b < 1048576) return `${(b / 1024).toFixed(0)} KB`;
  return `${(b / 1048576).toFixed(1)} MB`;
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#1a1a2e' },
  statsCard: {
    backgroundColor: '#16213e',
    margin: 16,
    marginBottom: 8,
    borderRadius: 12,
    padding: 16,
  },
  statsTitle: { fontSize: 16, fontWeight: '700', color: '#fff', marginBottom: 12 },
  statsRow: { flexDirection: 'row', justifyContent: 'space-around', marginBottom: 12 },
  statBox: { alignItems: 'center' },
  statValue: { fontSize: 20, fontWeight: '700', color: '#e94560' },
  statLabel: { fontSize: 11, color: '#888', marginTop: 2 },
  usageBar: {
    height: 6,
    backgroundColor: '#333',
    borderRadius: 3,
    overflow: 'hidden',
  },
  usageFill: { height: '100%', backgroundColor: '#4caf50', borderRadius: 3 },
  list: { flex: 1 },
  listContent: { paddingHorizontal: 16 },
  row: {
    flexDirection: 'row',
    backgroundColor: '#16213e',
    borderRadius: 10,
    padding: 14,
    marginBottom: 8,
    alignItems: 'center',
  },
  rowLeft: { flex: 1, marginRight: 12 },
  urlText: { fontSize: 13, color: '#ccc', fontFamily: 'monospace' },
  rowMeta: { flexDirection: 'row', gap: 12, marginTop: 4 },
  metaText: { fontSize: 11, color: '#888' },
  rowRight: { alignItems: 'flex-end' },
  badge: { paddingHorizontal: 10, paddingVertical: 4, borderRadius: 12 },
  badgeCached: { backgroundColor: 'rgba(76,175,80,0.2)' },
  badgeNetwork: { backgroundColor: 'rgba(255,152,0,0.2)' },
  badgeText: { fontSize: 12, fontWeight: '600', color: '#fff' },
  tapHint: { fontSize: 12, color: '#555' },
  actions: {
    flexDirection: 'row',
    gap: 8,
    padding: 16,
    paddingBottom: 24,
  },
  btn: { flex: 1, paddingVertical: 14, borderRadius: 10, alignItems: 'center' },
  btnPrimary: { backgroundColor: '#0f3460' },
  btnSecondary: { backgroundColor: '#333' },
  btnDanger: { backgroundColor: '#e94560' },
  btnText: { color: '#fff', fontWeight: '700', fontSize: 14 },
});
