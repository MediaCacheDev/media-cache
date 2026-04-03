import React, { useState, useCallback } from 'react';
import {
  View,
  Text,
  StyleSheet,
  TouchableOpacity,
  ScrollView,
} from 'react-native';
import { useCacheBackend, type BackendCacheResult } from 'media-cache/react-native';
import type { CacheStrategy } from 'media-cache-react-native';
import { DemoConfig } from '../cache-context';

const STRATEGIES: CacheStrategy[] = [
  'cache-first',
  'network-first',
  'stale-while-revalidate',
  'cache-only',
  'network-only',
];

interface HistoryEntry {
  id: number;
  strategy: CacheStrategy;
  url: string;
  result?: BackendCacheResult;
  error?: string;
  elapsedMs: number;
}

export function StrategiesScreen() {
  const cache = useCacheBackend();
  const [selected, setSelected] = useState<CacheStrategy>('cache-first');
  const [urlIndex, setUrlIndex] = useState(0);
  const [history, setHistory] = useState<HistoryEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [counter, setCounter] = useState(0);

  const currentUrl = DemoConfig.IMAGE_URLS[urlIndex];

  const doFetch = useCallback(async () => {
    setLoading(true);
    const start = Date.now();
    const id = counter;
    setCounter(c => c + 1);

    try {
      const result = await cache.get(currentUrl, { strategy: selected });
      const elapsedMs = Date.now() - start;
      setHistory(prev => [
        { id, strategy: selected, url: currentUrl, result, elapsedMs },
        ...prev,
      ]);
    } catch (e: any) {
      const elapsedMs = Date.now() - start;
      setHistory(prev => [
        {
          id,
          strategy: selected,
          url: currentUrl,
          error: e?.message ?? 'Unknown error',
          elapsedMs,
        },
        ...prev,
      ]);
    }
    setLoading(false);
  }, [cache, currentUrl, selected, counter]);

  const cycleUrl = useCallback(() => {
    setUrlIndex(i => (i + 1) % DemoConfig.IMAGE_URLS.length);
  }, []);

  return (
    <ScrollView style={styles.container}>
      <Text style={styles.sectionTitle}>Strategy</Text>
      <View style={styles.strategyRow}>
        {STRATEGIES.map(s => (
          <TouchableOpacity
            key={s}
            style={[styles.strategyBtn, selected === s && styles.strategyBtnActive]}
            onPress={() => setSelected(s)}>
            <Text
              style={[
                styles.strategyText,
                selected === s && styles.strategyTextActive,
              ]}>
              {s}
            </Text>
          </TouchableOpacity>
        ))}
      </View>

      <Text style={styles.sectionTitle}>URL</Text>
      <TouchableOpacity style={styles.urlCard} onPress={cycleUrl}>
        <Text style={styles.urlText} numberOfLines={1}>
          {currentUrl}
        </Text>
        <Text style={styles.urlHint}>Tap to cycle</Text>
      </TouchableOpacity>

      <TouchableOpacity
        style={[styles.fetchBtn, loading && styles.fetchBtnDisabled]}
        onPress={doFetch}
        disabled={loading}>
        <Text style={styles.fetchBtnText}>
          {loading ? 'Fetching...' : 'Fetch'}
        </Text>
      </TouchableOpacity>

      {history.length > 0 && (
        <>
          <View style={styles.historyHeader}>
            <Text style={styles.sectionTitle}>History</Text>
            <TouchableOpacity onPress={() => setHistory([])}>
              <Text style={styles.clearText}>Clear</Text>
            </TouchableOpacity>
          </View>
          {history.map(entry => (
            <View key={entry.id} style={styles.historyCard}>
              <View style={styles.historyTop}>
                <View
                  style={[
                    styles.strategyTag,
                    entry.error ? styles.tagError : {},
                  ]}>
                  <Text style={styles.strategyTagText}>{entry.strategy}</Text>
                </View>
                <Text style={styles.timingText}>{entry.elapsedMs}ms</Text>
              </View>
              {entry.result ? (
                <View style={styles.resultRow}>
                  <View
                    style={[
                      styles.badge,
                      entry.result.fromCache
                        ? styles.badgeCached
                        : styles.badgeNetwork,
                    ]}>
                    <Text style={styles.badgeText}>
                      {entry.result.fromCache ? 'Cache Hit' : 'Network'}
                    </Text>
                  </View>
                  <Text style={styles.sizeText}>
                    {formatBytes(entry.result.sizeBytes)}
                  </Text>
                </View>
              ) : (
                <Text style={styles.errorText}>{entry.error}</Text>
              )}
              <Text style={styles.urlSmall} numberOfLines={1}>
                {entry.url}
              </Text>
            </View>
          ))}
        </>
      )}

      <View style={{ height: 40 }} />
    </ScrollView>
  );
}

function formatBytes(b: number): string {
  if (b < 1024) return `${b} B`;
  if (b < 1048576) return `${(b / 1024).toFixed(0)} KB`;
  return `${(b / 1048576).toFixed(1)} MB`;
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#1a1a2e', padding: 16 },
  sectionTitle: {
    fontSize: 14,
    fontWeight: '700',
    color: '#aaa',
    textTransform: 'uppercase',
    letterSpacing: 1,
    marginBottom: 8,
    marginTop: 16,
  },
  strategyRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
  strategyBtn: {
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 8,
    backgroundColor: '#16213e',
    borderWidth: 1,
    borderColor: '#333',
  },
  strategyBtnActive: {
    backgroundColor: '#0f3460',
    borderColor: '#e94560',
  },
  strategyText: { fontSize: 12, color: '#888', fontFamily: 'monospace' },
  strategyTextActive: { color: '#fff', fontWeight: '700' },
  urlCard: {
    backgroundColor: '#16213e',
    padding: 14,
    borderRadius: 10,
  },
  urlText: { fontSize: 13, color: '#ccc', fontFamily: 'monospace' },
  urlHint: { fontSize: 11, color: '#555', marginTop: 4 },
  fetchBtn: {
    backgroundColor: '#0f3460',
    paddingVertical: 14,
    borderRadius: 10,
    alignItems: 'center',
    marginTop: 16,
  },
  fetchBtnDisabled: { opacity: 0.5 },
  fetchBtnText: { color: '#fff', fontWeight: '700', fontSize: 16 },
  historyHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  clearText: { color: '#e94560', fontSize: 13, fontWeight: '600' },
  historyCard: {
    backgroundColor: '#16213e',
    borderRadius: 10,
    padding: 14,
    marginBottom: 8,
  },
  historyTop: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 8,
  },
  strategyTag: {
    backgroundColor: '#0f3460',
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 6,
  },
  tagError: { backgroundColor: '#e94560' },
  strategyTagText: { fontSize: 11, color: '#fff', fontFamily: 'monospace' },
  timingText: { fontSize: 12, color: '#888', fontFamily: 'monospace' },
  resultRow: { flexDirection: 'row', alignItems: 'center', gap: 10, marginBottom: 4 },
  badge: { paddingHorizontal: 10, paddingVertical: 3, borderRadius: 10 },
  badgeCached: { backgroundColor: 'rgba(76,175,80,0.2)' },
  badgeNetwork: { backgroundColor: 'rgba(255,152,0,0.2)' },
  badgeText: { fontSize: 12, fontWeight: '600', color: '#fff' },
  sizeText: { fontSize: 12, color: '#888' },
  errorText: { fontSize: 12, color: '#e94560' },
  urlSmall: { fontSize: 11, color: '#555', fontFamily: 'monospace', marginTop: 4 },
});
