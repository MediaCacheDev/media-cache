import React, { useState, useEffect, useCallback, useRef } from 'react';
import {
  View,
  Text,
  StyleSheet,
  TouchableOpacity,
  ScrollView,
} from 'react-native';
// The engine-free entry, deliberately: this screen needs only the provider
// lookup and the event types, and one screen importing it keeps the subpath
// exercised by Metro and by tsc on every run of this app. The rest of the app
// uses the full entry because it drives the JS engine too.
import { useCacheBackend, type BackendCacheEvent, type BackendEventType } from 'media-cache/react-native/hooks';
import { DemoConfig } from '../cache-context';

const EVENT_TYPES: BackendEventType[] = [
  'downloadStarted',
  'downloadProgress',
  'downloadCompleted',
  'downloadFailed',
  'cacheHit',
  'cacheMiss',
  'cacheEvicted',
  'cacheCleared',
  'error',
];

const EVENT_COLORS: Record<string, string> = {
  downloadStarted: '#03a9f4',
  downloadProgress: '#00bcd4',
  downloadCompleted: '#4caf50',
  downloadFailed: '#f44336',
  cacheHit: '#8bc34a',
  cacheMiss: '#ff5722',
  cacheEvicted: '#9c27b0',
  cacheCleared: '#e91e63',
  error: '#f44336',
};

interface EventEntry {
  id: number;
  event: BackendCacheEvent;
  timestamp: Date;
}

export function EventsScreen() {
  const cache = useCacheBackend();
  const [events, setEvents] = useState<EventEntry[]>([]);
  const [listening, setListening] = useState(true);
  const scrollRef = useRef<ScrollView>(null);
  const counterRef = useRef(0);
  const unsubscribesRef = useRef<(() => void)[]>([]);

  const subscribe = useCallback(() => {
    const unsubs: (() => void)[] = [];
    EVENT_TYPES.forEach(eventType => {
      const unsub = cache.on(eventType, (event: BackendCacheEvent) => {
        const id = counterRef.current++;
        setEvents(prev => [...prev.slice(-200), { id, event, timestamp: new Date() }]);
      });
      unsubs.push(unsub);
    });
    unsubscribesRef.current = unsubs;
  }, [cache]);

  const unsubscribe = useCallback(() => {
    unsubscribesRef.current.forEach(unsub => unsub());
    unsubscribesRef.current = [];
  }, []);

  useEffect(() => {
    if (listening) {
      subscribe();
    }
    return () => unsubscribe();
  }, [listening, subscribe, unsubscribe]);

  const toggleListening = useCallback(() => {
    if (listening) {
      unsubscribe();
    }
    setListening(l => !l);
  }, [listening, unsubscribe]);

  const triggerSomeEvents = useCallback(async () => {
    const url = DemoConfig.IMAGE_URLS[Math.floor(Math.random() * DemoConfig.IMAGE_URLS.length)];
    try {
      await cache.get(url);
    } catch {}
  }, [cache]);

  return (
    <View style={styles.container}>
      <View style={styles.header}>
        <View style={styles.headerLeft}>
          <View
            style={[
              styles.liveDot,
              listening ? styles.liveDotOn : styles.liveDotOff,
            ]}
          />
          <Text style={styles.headerTitle}>
            {listening ? 'Live' : 'Paused'}
          </Text>
          <Text style={styles.eventCount}>{events.length} events</Text>
        </View>
        <View style={styles.headerRight}>
          <TouchableOpacity style={styles.headerBtn} onPress={triggerSomeEvents}>
            <Text style={styles.headerBtnText}>Trigger</Text>
          </TouchableOpacity>
          <TouchableOpacity style={styles.headerBtn} onPress={toggleListening}>
            <Text style={styles.headerBtnText}>
              {listening ? 'Pause' : 'Resume'}
            </Text>
          </TouchableOpacity>
          <TouchableOpacity
            style={[styles.headerBtn, styles.headerBtnDanger]}
            onPress={() => setEvents([])}>
            <Text style={styles.headerBtnText}>Clear</Text>
          </TouchableOpacity>
        </View>
      </View>

      <ScrollView
        ref={scrollRef}
        style={styles.eventList}
        onContentSizeChange={() =>
          scrollRef.current?.scrollToEnd({ animated: true })
        }>
        {events.length === 0 && (
          <Text style={styles.emptyText}>
            No events yet. Interact with other tabs to generate events.
          </Text>
        )}
        {events.map(entry => {
          const color = EVENT_COLORS[entry.event.type] ?? '#888';
          const time = formatTime(entry.timestamp);
          return (
            <View key={entry.id} style={styles.eventRow}>
              <View style={[styles.eventDot, { backgroundColor: color }]} />
              <View style={styles.eventContent}>
                <View style={styles.eventTop}>
                  <Text style={[styles.eventType, { color }]}>
                    {entry.event.type}
                  </Text>
                  <Text style={styles.eventTime}>{time}</Text>
                </View>
                <Text style={styles.eventCacheKey} numberOfLines={1}>
                  {entry.event.cacheKey || '\u2014'}
                </Text>
                {(entry.event.sizeBytes ?? 0) > 0 && (
                  <Text style={styles.eventDetail}>
                    {formatBytes(entry.event.sizeBytes!)}
                    {(entry.event.percent ?? 0) > 0 &&
                      ` \u00B7 ${entry.event.percent!.toFixed(0)}%`}
                  </Text>
                )}
              </View>
            </View>
          );
        })}
        <View style={{ height: 20 }} />
      </ScrollView>
    </View>
  );
}

function formatTime(d: Date): string {
  return (
    d.getHours().toString().padStart(2, '0') +
    ':' +
    d.getMinutes().toString().padStart(2, '0') +
    ':' +
    d.getSeconds().toString().padStart(2, '0') +
    '.' +
    d.getMilliseconds().toString().padStart(3, '0')
  );
}

function formatBytes(b: number): string {
  if (b < 1024) return `${b} B`;
  if (b < 1048576) return `${(b / 1024).toFixed(0)} KB`;
  return `${(b / 1048576).toFixed(1)} MB`;
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#1a1a2e' },
  header: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    padding: 16,
    paddingBottom: 8,
  },
  headerLeft: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  liveDot: { width: 10, height: 10, borderRadius: 5 },
  liveDotOn: { backgroundColor: '#4caf50' },
  liveDotOff: { backgroundColor: '#888' },
  headerTitle: { fontSize: 16, fontWeight: '700', color: '#fff' },
  eventCount: { fontSize: 12, color: '#888' },
  headerRight: { flexDirection: 'row', gap: 6 },
  headerBtn: {
    backgroundColor: '#0f3460',
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 6,
  },
  headerBtnDanger: { backgroundColor: '#e94560' },
  headerBtnText: { color: '#fff', fontSize: 12, fontWeight: '600' },
  eventList: { flex: 1, paddingHorizontal: 16 },
  emptyText: { color: '#555', fontSize: 13, textAlign: 'center', marginTop: 40 },
  eventRow: {
    flexDirection: 'row',
    marginBottom: 6,
    alignItems: 'flex-start',
  },
  eventDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
    marginTop: 5,
    marginRight: 10,
  },
  eventContent: { flex: 1 },
  eventTop: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  eventType: { fontSize: 13, fontWeight: '600', fontFamily: 'monospace' },
  eventTime: { fontSize: 10, color: '#555', fontFamily: 'monospace' },
  eventCacheKey: { fontSize: 11, color: '#888', fontFamily: 'monospace', marginTop: 1 },
  eventDetail: { fontSize: 11, color: '#666', marginTop: 1 },
});
