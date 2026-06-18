import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  View,
  Text,
  StyleSheet,
  TouchableOpacity,
  ScrollView,
  Platform,
} from 'react-native';
import { StreamingVideo } from 'media-cache-react-native';
import type {
  StreamingVideoSource,
  StreamingVideoHandle,
  DownloadMode,
} from 'media-cache-react-native';
import { useCacheBackend, type BackendCacheStats } from 'media-cache/react-native';
import { DemoConfig } from '../cache-context';

interface ByteRange {
  start: number;
  end: number;
}

const EMPTY_STATS: BackendCacheStats = {
  totalSize: 0,
  maxSize: 0,
  entryCount: 0,
  activeDownloads: 0,
  queuedDownloads: 0,
};

const CACHE_KEY = 'demo-video';

export function VideoStreamingScreen() {
  const cache = useCacheBackend();

  const [strategy, setStrategy] = useState<DownloadMode>('progressive');
  const [paused, setPaused] = useState(true);
  const [playing, setPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [stats, setStats] = useState<BackendCacheStats>(EMPTY_STATS);
  const [isActive, setIsActive] = useState(false);
  const [bufferedRanges, setBufferedRanges] = useState<ByteRange[]>([]);
  const [totalSize, setTotalSize] = useState(0);
  const [cachedBytes, setCachedBytes] = useState(0);
  const videoRef = useRef<StreamingVideoHandle>(null);

  const source: StreamingVideoSource = {
    key: CACHE_KEY,
    url: DemoConfig.VIDEO_URL,
    mimeType: DemoConfig.VIDEO_MIME_TYPE,
    downloadMode: strategy,
  };

  // Poll cache stats + buffered ranges
  useEffect(() => {
    const refresh = async () => {
      try {
        setStats(await cache.stats());
      } catch {}

      let ranges: ByteRange[] = [];
      let total = 0;

      if (Platform.OS === 'web') {
        // On web, get ranges from the StreamingVideo handle via the video ref
        const handle = videoRef.current;
        if (handle) {
          try { ranges = await handle.getBufferedRanges(); } catch {}
          try { total = handle.totalSize; } catch {}
        }
      } else {
        // On native, query the native SDK directly.
        // Android CacheDataSource stores under the URL; iOS CachedVideoResourceLoader
        // creates a StreamingSession keyed by source.key.
        const nativeKey = Platform.OS === 'android' ? DemoConfig.VIDEO_URL : CACHE_KEY;
        try {
          if (cache.getBufferedRanges) {
            ranges = await cache.getBufferedRanges(nativeKey);
            if (isActive) console.log('[VideoDebug] ranges:', JSON.stringify(ranges).slice(0, 200), 'len:', ranges?.length);
          }
        } catch (e: any) {
          console.error('[VideoDebug] getBufferedRanges error:', e?.message);
        }
        try {
          if (cache.getTotalSize) {
            total = await cache.getTotalSize(nativeKey);
            if (isActive) console.log('[VideoDebug] totalSize:', total);
          }
        } catch (e: any) {
          console.error('[VideoDebug] getTotalSize error:', e?.message);
        }
      }

      setBufferedRanges(ranges);
      if (total > 0) setTotalSize(total);
      const cb = ranges.reduce((acc, r) => acc + (r.end - r.start), 0);
      setCachedBytes(cb);
    };
    refresh();
    const interval = setInterval(refresh, 500);
    return () => clearInterval(interval);
  }, [cache, isActive]);

  const onLoad = useCallback((data: { duration: number }) => {
    setDuration(data.duration);
    setIsActive(true);
  }, []);

  const onProgress = useCallback(
    (data: { currentTime: number; playableDuration: number }) => {
      setCurrentTime(data.currentTime);
    },
    [],
  );

  const onPlaybackStateChanged = useCallback(
    (data: { isPlaying: boolean }) => {
      setPlaying(data.isPlaying);
    },
    [],
  );

  const handlePlay = useCallback(() => {
    setPaused(false);
    setIsActive(true);
  }, []);

  const handleChangeStrategy = useCallback(
    async (s: DownloadMode) => {
      if (s === strategy) return;
      setPaused(true);
      setPlaying(false);
      setIsActive(false);
      setCurrentTime(0);
      setDuration(0);
      setBufferedRanges([]);
      setTotalSize(0);
      setCachedBytes(0);
      await cache.clear();
      setStrategy(s);
    },
    [strategy, cache],
  );

  const handleClear = useCallback(async () => {
    setPaused(true);
    setPlaying(false);
    setIsActive(false);
    setCurrentTime(0);
    setDuration(0);
      setBufferedRanges([]);
      setTotalSize(0);
      setCachedBytes(0);
      await cache.clear();
  }, [cache]);

  const playerState = playing
    ? 'Playing'
    : isActive
      ? 'Paused'
      : 'Idle';

  const cachedPercent = totalSize > 0 ? (cachedBytes / totalSize) * 100 : 0;

  // On Android, prevent ScrollView from stealing touches over the native PlayerView
  const videoTouchProps = Platform.OS === 'android'
    ? {
        onStartShouldSetResponder: () => true,
        onMoveShouldSetResponder: () => true,
      }
    : {};

  return (
    <ScrollView style={styles.container}>
      <Text style={styles.subtitle}>
        Cache-backed video with single HTTP stream
      </Text>

      <View style={styles.strategyRow}>
        {(['progressive', 'full'] as DownloadMode[]).map(s => (
          <TouchableOpacity
            key={s}
            style={[
              styles.strategyBtn,
              strategy === s && styles.strategyBtnActive,
            ]}
            onPress={() => handleChangeStrategy(s)}>
            <Text
              style={[
                styles.strategyText,
                strategy === s && styles.strategyTextActive,
              ]}>
              {s.charAt(0).toUpperCase() + s.slice(1)}
            </Text>
          </TouchableOpacity>
        ))}
      </View>
      <Text style={styles.strategyDesc}>
        {strategy === 'full'
          ? 'Downloads entire file from byte 0 \u2014 caches for offline.'
          : 'Downloads ~30s ahead of playback. Pauses when player pauses.'}
      </Text>

      {isActive ? (
        <View {...videoTouchProps}>
          <StreamingVideo
            ref={videoRef}
            source={source}
            cacheInstanceId={cache.cacheInstanceId ?? 0}
            paused={paused}
            controls
            resizeMode="contain"
            style={styles.video}
            onLoad={onLoad}
            onProgress={onProgress}
            onPlaybackStateChanged={onPlaybackStateChanged}
          />
        </View>
      ) : (
        <TouchableOpacity style={styles.videoPlaceholder} onPress={handlePlay}>
          <Text style={styles.playIcon}>{'\u25B6'}</Text>
          <Text style={styles.placeholderText}>Tap Play to start streaming</Text>
        </TouchableOpacity>
      )}

      {/* Cache Buffer Bar */}
      <View style={styles.bufferBarContainer}>
        <Text style={styles.bufferBarLabel}>Cache Buffer</Text>
        <View style={styles.bufferBar}>
          {totalSize > 0 &&
            bufferedRanges.map((r, i) => {
              const left = (r.start / totalSize) * 100;
              const width = ((r.end - r.start) / totalSize) * 100;
              return (
                <View
                  key={i}
                  style={[
                    styles.bufferSegment,
                    {
                      left: `${left}%` as any,
                      width: `${Math.min(width, 100 - left)}%` as any,
                    },
                  ]}
                />
              );
            })}
          {duration > 0 && (
            <View
              style={[
                styles.playheadMarker,
                { left: `${(currentTime / duration) * 100}%` as any },
              ]}
            />
          )}
        </View>
        <View style={styles.bufferBarFooter}>
          <Text style={styles.bufferBarStat}>{formatBytes(cachedBytes)} cached</Text>
          <Text style={styles.bufferBarStat}>{cachedPercent.toFixed(1)}%</Text>
          <Text style={styles.bufferBarStat}>{totalSize > 0 ? formatBytes(totalSize) : '?'}</Text>
        </View>
      </View>

      {/* Playback card */}
      <View style={styles.card}>
        <Text style={styles.cardTitle}>Playback</Text>
        <InfoRow
          label="Position"
          value={`${formatTime(currentTime)} / ${formatTime(duration)}`}
        />
        <InfoRow
          label="Buffered"
          value={totalSize > 0 ? `${cachedPercent.toFixed(1)}%` : '\u2014'}
        />
        <InfoRow label="State" value={playerState} />
        <InfoRow
          label="Strategy"
          value={
            strategy === 'progressive'
              ? 'Progressive (~30s window)'
              : 'Full (entire file)'
          }
        />
      </View>

      {/* Cache Stats card */}
      <View style={styles.card}>
        <Text style={styles.cardTitle}>Cache Stats</Text>
        <InfoRow label="Total Cached" value={formatBytes(stats.totalSize)} />
        <InfoRow label="Entries" value={String(stats.entryCount)} />
        <InfoRow label="Active DL" value={String(stats.activeDownloads)} />
        <InfoRow label="Queued DL" value={String(stats.queuedDownloads)} />
        {(cachedBytes > 0 || totalSize > 0) && (
          <>
            <View style={styles.divider} />
            <InfoRow label="Video Cached" value={formatBytes(cachedBytes)} />
            <InfoRow label="Video Total" value={totalSize > 0 ? formatBytes(totalSize) : 'Unknown'} />
          </>
        )}
      </View>

      {/* Cached Ranges */}
      {bufferedRanges.length > 0 && (
        <View style={styles.card}>
          <Text style={styles.cardTitle}>Cached Ranges ({bufferedRanges.length})</Text>
          {bufferedRanges.slice(0, 10).map((r, i) => (
            <Text key={i} style={styles.rangeText}>
              #{i + 1}: {formatBytes(r.start)} {'\u2192'} {formatBytes(r.end)} ({formatBytes(r.end - r.start)})
            </Text>
          ))}
          {bufferedRanges.length > 10 && (
            <Text style={styles.rangeOverflow}>
              ... and {bufferedRanges.length - 10} more
            </Text>
          )}
        </View>
      )}

      {/* Controls */}
      <View style={styles.controls}>
        <TouchableOpacity
          style={[styles.btn, isActive ? (paused ? styles.btnSuccess : styles.btnSecondary) : styles.btnSuccess]}
          onPress={() => {
            if (!isActive) {
              handlePlay();
            } else {
              setPaused(p => !p);
            }
          }}>
          <Text style={styles.btnText}>
            {!isActive ? 'Play' : paused ? 'Play' : 'Pause'}
          </Text>
        </TouchableOpacity>
        <TouchableOpacity
          style={[styles.btn, styles.btnSecondary]}
          disabled={!isActive}
          onPress={() => {
            setPaused(true);
            setPlaying(false);
            setIsActive(false);
            setCurrentTime(0);
          }}>
          <Text style={[styles.btnText, !isActive && styles.btnTextDisabled]}>
            Restart
          </Text>
        </TouchableOpacity>
      </View>

      {/* Seek controls */}
      <View style={styles.controls}>
        <TouchableOpacity
          style={[styles.btn, styles.btnSeek]}
          disabled={!isActive || duration <= 0}
          onPress={() => videoRef.current?.seekTo(duration * 0.5)}>
          <Text style={[styles.btnText, (!isActive || duration <= 0) && styles.btnTextDisabled]}>
            Seek 50%
          </Text>
        </TouchableOpacity>
        <TouchableOpacity
          style={[styles.btn, styles.btnSeek]}
          disabled={!isActive || duration <= 0}
          onPress={() => videoRef.current?.seekTo(duration * 0.75)}>
          <Text style={[styles.btnText, (!isActive || duration <= 0) && styles.btnTextDisabled]}>
            Seek 75%
          </Text>
        </TouchableOpacity>
      </View>

      <TouchableOpacity style={styles.clearBtn} onPress={handleClear}>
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
  subtitle: { fontSize: 12, color: '#888', marginBottom: 12 },
  video: {
    width: '100%',
    height: 220,
    borderRadius: 12,
    marginBottom: 12,
    overflow: 'hidden',
  },
  videoPlaceholder: {
    width: '100%',
    height: 220,
    borderRadius: 12,
    marginBottom: 12,
    backgroundColor: '#111',
    justifyContent: 'center',
    alignItems: 'center',
  },
  playIcon: { fontSize: 48, color: 'rgba(255,255,255,0.5)', marginBottom: 8 },
  placeholderText: { fontSize: 13, color: 'rgba(255,255,255,0.5)' },
  strategyRow: {
    flexDirection: 'row',
    gap: 8,
    marginBottom: 4,
  },
  strategyBtn: {
    paddingHorizontal: 16,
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
  strategyText: { fontSize: 13, color: '#888' },
  strategyTextActive: { color: '#fff', fontWeight: '700' },
  strategyDesc: { fontSize: 11, color: '#666', marginBottom: 12 },

  // Buffer bar
  bufferBarContainer: { marginBottom: 12 },
  bufferBarLabel: { fontSize: 12, color: '#aaa', marginBottom: 4 },
  bufferBar: {
    height: 24,
    backgroundColor: '#333',
    borderRadius: 4,
    overflow: 'hidden',
    position: 'relative',
  },
  bufferSegment: {
    position: 'absolute',
    top: 0,
    bottom: 0,
    backgroundColor: 'rgba(76,175,80,0.7)',
    borderRadius: 4,
  },
  playheadMarker: {
    position: 'absolute',
    top: 0,
    bottom: 0,
    width: 2,
    backgroundColor: '#fff',
  },
  bufferBarFooter: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    marginTop: 4,
  },
  bufferBarStat: { fontSize: 11, color: '#666', fontFamily: 'monospace' },

  // Cards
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
  divider: {
    height: 1,
    backgroundColor: '#333',
    marginVertical: 4,
  },
  rangeText: {
    fontSize: 11,
    color: '#aaa',
    fontFamily: 'monospace',
    paddingVertical: 1,
  },
  rangeOverflow: {
    fontSize: 11,
    color: '#666',
    marginTop: 2,
  },

  // Controls
  controls: {
    flexDirection: 'row',
    gap: 8,
    marginTop: 8,
  },
  btn: {
    flex: 1,
    paddingVertical: 12,
    borderRadius: 8,
    alignItems: 'center',
  },
  btnSecondary: { backgroundColor: '#333' },
  btnSuccess: { backgroundColor: '#4caf50' },
  btnSeek: { backgroundColor: '#0f3460' },
  btnText: { color: '#fff', fontWeight: '600', fontSize: 14 },
  btnTextDisabled: { opacity: 0.4 },
  clearBtn: {
    backgroundColor: '#e94560',
    paddingVertical: 14,
    borderRadius: 10,
    alignItems: 'center',
    marginTop: 12,
  },
  clearBtnText: { color: '#fff', fontWeight: '700', fontSize: 14 },
});
