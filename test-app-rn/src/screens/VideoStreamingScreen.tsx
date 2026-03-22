import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  View,
  Text,
  StyleSheet,
  TouchableOpacity,
  ScrollView,
} from 'react-native';
import Video from 'react-native-video';
import type { OnProgressData, OnLoadData } from 'react-native-video';
import { useCache, DemoConfig } from '../../App';
import type { CacheStats, CacheEntry, VideoSource } from 'media-cache-react-native';

export function VideoStreamingScreen() {
  const cache = useCache();
  const videoRef = useRef<any>(null);

  const [videoSource, setVideoSource] = useState<VideoSource | null>(null);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [paused, setPaused] = useState(false);
  const [stats, setStats] = useState<CacheStats>(cache.stats());
  const [entries, setEntries] = useState<CacheEntry[]>(cache.listAll());

  useEffect(() => {
    const source = cache.createVideoSource('demo-video', DemoConfig.VIDEO_URL);
    setVideoSource(source);
  }, [cache]);

  useEffect(() => {
    const interval = setInterval(() => {
      setStats(cache.stats());
      setEntries(cache.listAll());
    }, 500);
    return () => clearInterval(interval);
  }, [cache]);

  const onProgress = useCallback((data: OnProgressData) => {
    setCurrentTime(data.currentTime);
  }, []);

  const onLoad = useCallback((data: OnLoadData) => {
    setDuration(data.duration);
  }, []);

  const seekTo = useCallback(
    (fraction: number) => {
      if (duration > 0) {
        videoRef.current?.seek(duration * fraction);
      }
    },
    [duration],
  );

  const videoEntry = entries.find(
    e => e.key === 'demo-video' || e.url?.includes('BigBuckBunny'),
  );
  const cachedPercent =
    videoEntry && videoEntry.totalSize > 0
      ? (videoEntry.cachedBytes / videoEntry.totalSize) * 100
      : 0;
  const cachedDisplay = cachedPercent.toFixed(1);

  return (
    <ScrollView style={styles.container}>
      <Text style={styles.title}>Video Streaming</Text>
      <Text style={styles.subtitle}>react-native-video + MediaCache</Text>

      {videoSource && (
        <Video
          ref={videoRef}
          source={videoSource}
          style={styles.video}
          controls
          paused={paused}
          onProgress={onProgress}
          onLoad={onLoad}
          resizeMode="contain"
        />
      )}

      <View style={styles.bufferBarContainer}>
        <Text style={styles.label}>Cache Buffer</Text>
        <View style={styles.bufferBarBg}>
          <View
            style={[styles.bufferBarFill, { width: `${cachedDisplay}%` }]}
          />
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
          <Text style={styles.bufferLabelText}>{cachedDisplay}% cached</Text>
          <Text style={styles.bufferLabelText}>{formatTime(duration)}</Text>
        </View>
      </View>

      <View style={styles.card}>
        <Text style={styles.cardTitle}>Playback</Text>
        <InfoRow
          label="Position"
          value={`${formatTime(currentTime)} / ${formatTime(duration)}`}
        />
        <InfoRow label="Cached" value={`${cachedDisplay}%`} />
        <InfoRow label="Status" value={paused ? 'Paused' : 'Playing'} />
        {videoEntry && (
          <InfoRow
            label="Downloaded"
            value={`${formatBytes(videoEntry.cachedBytes)} / ${formatBytes(videoEntry.totalSize)}`}
          />
        )}
      </View>

      <View style={styles.card}>
        <Text style={styles.cardTitle}>Cache</Text>
        <InfoRow label="Total Size" value={formatBytes(stats.totalSize)} />
        <InfoRow label="Entries" value={String(stats.entryCount)} />
        <InfoRow label="Active Downloads" value={String(stats.activeDownloads)} />
        <InfoRow label="Queued" value={String(stats.queuedDownloads)} />
      </View>

      <View style={styles.controls}>
        <TouchableOpacity
          style={[styles.btn, paused ? styles.btnSuccess : styles.btnSecondary]}
          onPress={() => setPaused(p => !p)}>
          <Text style={styles.btnText}>{paused ? 'Play' : 'Pause'}</Text>
        </TouchableOpacity>
        <TouchableOpacity style={styles.btn} onPress={() => seekTo(0)}>
          <Text style={styles.btnText}>Restart</Text>
        </TouchableOpacity>
        <TouchableOpacity style={styles.btn} onPress={() => seekTo(0.5)}>
          <Text style={styles.btnText}>50%</Text>
        </TouchableOpacity>
        <TouchableOpacity style={styles.btn} onPress={() => seekTo(0.75)}>
          <Text style={styles.btnText}>75%</Text>
        </TouchableOpacity>
      </View>

      <TouchableOpacity
        style={[styles.clearBtn]}
        onPress={() => cache.clear()}>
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
    backgroundColor: '#000',
    marginBottom: 12,
  },
  bufferBarContainer: { marginBottom: 12 },
  label: { fontSize: 12, color: '#aaa', marginBottom: 4 },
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
    left: 0,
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
