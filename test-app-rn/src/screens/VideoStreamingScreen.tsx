import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  View,
  Text,
  StyleSheet,
  TouchableOpacity,
  ScrollView,
} from 'react-native';
import { CachedVideo } from 'media-cache-react-native';
import type { CachedVideoSource, PrefetchStrategy, ByteRange } from 'media-cache-react-native';
import { useCache, DemoConfig } from '../../App';

export function VideoStreamingScreen() {
  const cache = useCache();

  const [strategy, setStrategy] = useState<PrefetchStrategy>('progressive');
  const [paused, setPaused] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [totalSize, setTotalSize] = useState(-1);
  const [bufferedRanges, setBufferedRanges] = useState<ByteRange[]>([]);
  const [isPlaying, setIsPlaying] = useState(false);

  const videoKey = 'demo-video';

  const source: CachedVideoSource = {
    key: videoKey,
    url: DemoConfig.VIDEO_URL,
    prefetchStrategy: strategy,
  };

  useEffect(() => {
    const interval = setInterval(() => {
      try {
        setTotalSize(cache.getTotalSize(videoKey));
        setBufferedRanges(cache.getBufferedRanges(videoKey));
      } catch {}
    }, 500);
    return () => clearInterval(interval);
  }, [cache]);

  const onLoad = useCallback((data: { duration: number }) => {
    setDuration(data.duration);
  }, []);

  const onProgress = useCallback(
    (data: { currentTime: number; playableDuration: number }) => {
      setCurrentTime(data.currentTime);
    },
    [],
  );

  const onPlaybackStateChanged = useCallback(
    (data: { isPlaying: boolean }) => {
      setIsPlaying(data.isPlaying);
    },
    [],
  );

  const cachedBytes = bufferedRanges.reduce(
    (acc, r) => acc + (r.end - r.start),
    0,
  );
  const cachedPercent =
    totalSize > 0 ? (cachedBytes / totalSize) * 100 : 0;

  return (
    <ScrollView style={styles.container}>
      <Text style={styles.title}>Video Streaming</Text>
      <Text style={styles.subtitle}>
        CachedVideo + libmediacache ({strategy})
      </Text>

      <CachedVideo
        source={source}
        paused={paused}
        controls
        resizeMode="contain"
        style={styles.video}
        onLoad={onLoad}
        onProgress={onProgress}
        onPlaybackStateChanged={onPlaybackStateChanged}
      />

      <View style={styles.strategyRow}>
        <Text style={styles.label}>Strategy</Text>
        <View style={styles.strategyButtons}>
          {(['progressive', 'full'] as PrefetchStrategy[]).map(s => (
            <TouchableOpacity
              key={s}
              style={[
                styles.strategyBtn,
                strategy === s && styles.strategyBtnActive,
              ]}
              onPress={() => setStrategy(s)}>
              <Text
                style={[
                  styles.strategyText,
                  strategy === s && styles.strategyTextActive,
                ]}>
                {s}
              </Text>
            </TouchableOpacity>
          ))}
        </View>
      </View>

      <View style={styles.bufferBarContainer}>
        <Text style={styles.label}>Cache Buffer</Text>
        <View style={styles.bufferBarBg}>
          {totalSize > 0 &&
            bufferedRanges.map((r, i) => {
              const left = (r.start / totalSize) * 100;
              const width = ((r.end - r.start) / totalSize) * 100;
              return (
                <View
                  key={i}
                  style={[
                    styles.bufferBarFill,
                    { left: `${left}%`, width: `${Math.min(width, 100 - left)}%` },
                  ]}
                />
              );
            })}
          {duration > 0 && (
            <View
              style={[
                styles.playhead,
                { left: `${(currentTime / duration) * 100}%` },
              ]}
            />
          )}
        </View>
        <View style={styles.bufferLabels}>
          <Text style={styles.bufferLabelText}>{formatTime(currentTime)}</Text>
          <Text style={styles.bufferLabelText}>
            {cachedPercent.toFixed(1)}% cached
          </Text>
          <Text style={styles.bufferLabelText}>{formatTime(duration)}</Text>
        </View>
      </View>

      <View style={styles.card}>
        <Text style={styles.cardTitle}>Playback</Text>
        <InfoRow
          label="Position"
          value={`${formatTime(currentTime)} / ${formatTime(duration)}`}
        />
        <InfoRow label="Status" value={isPlaying ? 'Playing' : 'Paused'} />
        <InfoRow
          label="Downloaded"
          value={`${formatBytes(cachedBytes)} / ${
            totalSize > 0 ? formatBytes(totalSize) : '?'
          }`}
        />
        <InfoRow
          label="Strategy"
          value={strategy === 'progressive' ? 'Progressive (~30s window)' : 'Full (downloads entire file)'}
        />
      </View>

      <View style={styles.controls}>
        <TouchableOpacity
          style={[
            styles.btn,
            paused ? styles.btnSuccess : styles.btnSecondary,
          ]}
          onPress={() => setPaused(p => !p)}>
          <Text style={styles.btnText}>{paused ? 'Play' : 'Pause'}</Text>
        </TouchableOpacity>
      </View>

      <TouchableOpacity style={styles.clearBtn} onPress={() => cache.clear()}>
        <Text style={styles.clearBtnText}>Clear Cache</Text>
      </TouchableOpacity>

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
    paddingVertical: 3,
  },
  label: { fontSize: 13, color: '#888' },
  value: { fontSize: 13, color: '#fff', fontFamily: 'monospace' },
});

function formatTime(s: number): string {
  const mins = Math.floor(s / 60);
  const secs = Math.floor(s % 60);
  return `${mins}:${secs.toString().padStart(2, '0')}`;
}

function formatBytes(b: number): string {
  if (b < 1024) return `${b} B`;
  if (b < 1048576) return `${(b / 1024).toFixed(0)} KB`;
  return `${(b / 1048576).toFixed(1)} MB`;
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#1a1a2e', padding: 16 },
  title: { fontSize: 24, fontWeight: 'bold', color: '#fff' },
  subtitle: { fontSize: 12, color: '#888', marginBottom: 12 },
  video: {
    width: '100%',
    height: 220,
    borderRadius: 12,
    marginBottom: 12,
    overflow: 'hidden',
  },
  strategyRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 12,
  },
  label: { fontSize: 12, color: '#aaa', marginBottom: 4 },
  strategyButtons: { flexDirection: 'row', gap: 6 },
  strategyBtn: {
    paddingHorizontal: 14,
    paddingVertical: 6,
    borderRadius: 8,
    backgroundColor: '#16213e',
    borderWidth: 1,
    borderColor: '#333',
  },
  strategyBtnActive: {
    backgroundColor: '#0f3460',
    borderColor: '#e94560',
  },
  strategyText: { fontSize: 12, color: '#888' },
  strategyTextActive: { color: '#fff', fontWeight: '700' },
  bufferBarContainer: { marginBottom: 12 },
  bufferBarBg: {
    height: 20,
    backgroundColor: '#333',
    borderRadius: 4,
    overflow: 'hidden',
    position: 'relative',
  },
  bufferBarFill: {
    position: 'absolute',
    top: 0,
    bottom: 0,
    backgroundColor: 'rgba(76,175,80,0.6)',
    borderRadius: 4,
  },
  playhead: {
    position: 'absolute',
    top: 0,
    bottom: 0,
    width: 2,
    backgroundColor: '#fff',
  },
  bufferLabels: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    marginTop: 4,
  },
  bufferLabelText: { fontSize: 10, color: '#666', fontFamily: 'monospace' },
  card: {
    backgroundColor: '#16213e',
    borderRadius: 8,
    padding: 12,
    marginBottom: 8,
  },
  cardTitle: {
    fontSize: 14,
    fontWeight: '600',
    color: '#fff',
    marginBottom: 6,
  },
  controls: {
    flexDirection: 'row',
    gap: 8,
    marginTop: 8,
    flexWrap: 'wrap',
  },
  btn: {
    backgroundColor: '#0f3460',
    paddingHorizontal: 16,
    paddingVertical: 10,
    borderRadius: 8,
  },
  btnSecondary: { backgroundColor: '#333' },
  btnSuccess: { backgroundColor: '#4caf50' },
  btnText: { color: '#fff', fontWeight: '600' },
  clearBtn: {
    backgroundColor: '#e94560',
    paddingVertical: 14,
    borderRadius: 10,
    alignItems: 'center',
    marginTop: 12,
  },
  clearBtnText: { color: '#fff', fontWeight: '700', fontSize: 14 },
});
