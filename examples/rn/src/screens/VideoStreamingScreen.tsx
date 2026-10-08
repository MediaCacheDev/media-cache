import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  View,
  Text,
  StyleSheet,
  TouchableOpacity,
  ScrollView,
  Platform,
} from 'react-native';
import {
  StreamingVideo,
  CachedVideo,
  CacheBufferBar,
  mapBytesToTimeline,
  NativeMediaCache,
} from 'media-cache-react-native';
import type {
  StreamingVideoSource,
  StreamingVideoHandle,
  CachedVideoSource,
  CachedVideoHandle,
  DownloadMode,
  VideoCacheProgressEvent,
  ByteRange,
} from 'media-cache-react-native';
import { useCacheBackend, type BackendCacheStats } from 'media-cache/react-native';
import {
  VIDEO_ASSETS,
  SHOWCASE_ASSET_IDS,
  assetUrl,
  isAdaptive,
  type VideoAssetId,
} from '../video-source-catalog';

type Tier = 'stream' | 'download';
type Bitrate = 'auto' | 'lowest' | '500k';
type Prefetch = 'none' | 'bytes' | 'seconds';

const EMPTY_STATS: BackendCacheStats = {
  totalSizeBytes: 0,
  maxSizeBytes: 0,
  entryCount: 0,
  activeDownloads: 0,
  queuedDownloads: 0,
  usagePercent: 0,
};

const BITRATE_VALUE: Record<Bitrate, string> = {
  auto: 'auto',
  lowest: 'lowest',
  '500k': '500k',
};

const PREFETCH_BYTES = 256 * 1024;
const PREFETCH_SECONDS = 3;

/**
 * Video-tab showcase - drives the whole video surface from the shared catalog:
 * tier (stream-while-cache vs download-then-play), progressive MP4 formats +
 * HLS, `bitrate` cap, downloadMode, and one-shot prefetch - with a live cache
 * buffer bar, byte-range list, and push-driven cacheProgress stats. WebM/DASH
 * are excluded from the catalog subset so the demo is uniform on every platform.
 */
export function VideoStreamingScreen() {
  const cache = useCacheBackend();
  const cacheInstanceId = cache instanceof NativeMediaCache ? cache.instanceId : 0;

  // ── Source picker state ──
  const [assetId, setAssetId] = useState<VideoAssetId>('faststart');
  const [tier, setTier] = useState<Tier>('stream');
  const [downloadMode, setDownloadMode] = useState<DownloadMode>('progressive');
  const [bitrate, setBitrate] = useState<Bitrate>('auto');
  const [prefetch, setPrefetch] = useState<Prefetch>('none');

  // ── Playback + stats state ──
  const [paused, setPaused] = useState(true);
  const [playing, setPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [stats, setStats] = useState<BackendCacheStats>(EMPTY_STATS);
  const [isActive, setIsActive] = useState(false);
  const [bufferedRanges, setBufferedRanges] = useState<ByteRange[]>([]);
  const [totalSize, setTotalSize] = useState(0);
  const [cachedBytes, setCachedBytes] = useState(0);
  const streamRef = useRef<StreamingVideoHandle>(null);
  const downloadRef = useRef<CachedVideoHandle>(null);

  const asset = VIDEO_ASSETS[assetId];
  const hls = isAdaptive(assetId);
  // HLS/DASH are adaptive - download-then-play of a manifest is meaningless, so
  // adaptive sources are always the streaming tier.
  const effectiveTier: Tier = hls ? 'stream' : tier;
  const url = assetUrl(assetId);
  // Stable per-selection key so cold→warm replay is observable in the stats.
  const cacheKey = `showcase-${assetId}-${effectiveTier}`;

  const iosBitrateHint = Platform.OS === 'ios' && bitrate !== 'auto';

  // Reset the player (but NOT the cache) whenever the selection changes, so
  // warm-replay is demonstrable: pick → play → stop → play again = cache hit.
  const resetPlayback = useCallback(() => {
    setPaused(true);
    setPlaying(false);
    setIsActive(false);
    setCurrentTime(0);
    setDuration(0);
    setBufferedRanges([]);
    setTotalSize(0);
    setCachedBytes(0);
  }, []);

  useEffect(() => {
    resetPlayback();
  }, [assetId, tier, downloadMode, bitrate, prefetch, resetPlayback]);

  // Poll cache-wide stats only (cheap). Per-video progress arrives via the
  // component's onCacheProgress push event below - no per-video polling.
  useEffect(() => {
    const refresh = async () => {
      try {
        setStats(await cache.stats());
      } catch {}
    };
    refresh();
    const interval = setInterval(refresh, 500);
    return () => clearInterval(interval);
  }, [cache]);

  const streamSource: StreamingVideoSource = useMemo(() => {
    const options: NonNullable<StreamingVideoSource['options']> = {};
    if (hls && bitrate !== 'auto') options.bitrate = BITRATE_VALUE[bitrate];
    if (!hls) {
      if (prefetch === 'bytes') options.prefetchBytes = PREFETCH_BYTES;
      else if (prefetch === 'seconds') options.prefetchSeconds = PREFETCH_SECONDS;
    }
    return {
      cacheKey: cacheKey,
      url,
      mimeType: asset.mimeType,
      downloadMode: hls ? undefined : downloadMode,
      format: asset.format,
      options: Object.keys(options).length > 0 ? options : undefined,
    };
  }, [cacheKey, url, asset.mimeType, asset.format, hls, bitrate, prefetch, downloadMode]);

  const downloadSource: CachedVideoSource = useMemo(
    () => ({ cacheKey: cacheKey, url, mimeType: asset.mimeType }),
    [cacheKey, url, asset.mimeType],
  );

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

  const onCacheProgress = useCallback((data: VideoCacheProgressEvent) => {
    setBufferedRanges(data.ranges);
    if (data.totalSize > 0) setTotalSize(data.totalSize);
    setCachedBytes(data.cachedBytes);
  }, []);

  const onPlaybackStateChanged = useCallback(
    (data: { isPlaying: boolean }) => setPlaying(data.isPlaying),
    [],
  );

  const timeline = useMemo(
    () =>
      totalSize > 0 && duration > 0
        ? mapBytesToTimeline(bufferedRanges, totalSize, duration)
        : [],
    [bufferedRanges, totalSize, duration],
  );

  const handlePlay = useCallback(() => {
    setPaused(false);
    setIsActive(true);
  }, []);

  const handleClear = useCallback(async () => {
    resetPlayback();
    await cache.clear();
  }, [cache, resetPlayback]);

  const seekTo = useCallback((sec: number) => {
    streamRef.current?.seekTo(sec);
    downloadRef.current?.seekTo(sec);
  }, []);

  const playerState = playing ? 'Playing' : isActive ? 'Paused' : 'Idle';
  const cachedPercent = totalSize > 0 ? (cachedBytes / totalSize) * 100 : 0;

  // On Android, keep ScrollView from stealing touches over the native surface.
  const videoTouchProps =
    Platform.OS === 'android'
      ? {
          onStartShouldSetResponder: () => true,
          onMoveShouldSetResponder: () => true,
        }
      : {};

  return (
    <ScrollView style={styles.container}>
      <Text style={styles.subtitle}>
        Manual showcase of the video surface - cache-backed streaming, adaptive
        HLS, bitrate, prefetch, and live cache introspection.
      </Text>

      {/* ── Source picker ── */}
      <View style={styles.card}>
        <Text style={styles.cardTitle}>Source</Text>
        <Chips
          value={assetId}
          options={SHOWCASE_ASSET_IDS.map(id => ({
            value: id,
            label: VIDEO_ASSETS[id].label,
          }))}
          onChange={setAssetId}
        />

        <Text style={styles.pickerLabel}>Tier</Text>
        <Chips
          value={effectiveTier}
          disabled={hls}
          options={[
            { value: 'stream', label: 'Stream while caching' },
            { value: 'download', label: 'Download then play' },
          ]}
          onChange={setTier}
        />
        {hls && (
          <Text style={styles.hint}>
            HLS is adaptive - always stream-while-cache (segments cached as
            composite members).
          </Text>
        )}

        {effectiveTier === 'stream' && !hls && (
          <>
            <Text style={styles.pickerLabel}>Download mode</Text>
            <Chips
              value={downloadMode}
              options={[
                { value: 'progressive', label: 'Progressive (~30s window)' },
                { value: 'full', label: 'Full (entire file)' },
              ]}
              onChange={setDownloadMode}
            />

            <Text style={styles.pickerLabel}>Prefetch head</Text>
            <Chips
              value={prefetch}
              options={[
                { value: 'none', label: 'None' },
                { value: 'bytes', label: `${PREFETCH_BYTES / 1024}KB` },
                { value: 'seconds', label: `${PREFETCH_SECONDS}s` },
              ]}
              onChange={setPrefetch}
            />
          </>
        )}

        {hls && (
          <>
            <Text style={styles.pickerLabel}>Bitrate</Text>
            <Chips
              value={bitrate}
              options={[
                { value: 'auto', label: 'Auto (highest)' },
                { value: 'lowest', label: 'Lowest' },
                { value: '500k', label: '500k cap' },
              ]}
              onChange={setBitrate}
            />
            <Text style={styles.hint}>
              {iosBitrateHint
                ? 'iOS: bitrate is a hint (AVPlayer preferredPeakBitRate), not an exact cap.'
                : 'Exact cap on ExoPlayer / hls.js; a hint on iOS AVPlayer.'}
            </Text>
          </>
        )}
      </View>

      {/* ── Player ── */}
      {isActive ? (
        <View {...videoTouchProps}>
          {effectiveTier === 'download' ? (
            <CachedVideo
              ref={downloadRef}
              source={downloadSource}
              cacheInstanceId={cacheInstanceId}
              paused={paused}
              controls
              resizeMode="contain"
              style={styles.video}
              onLoad={onLoad}
              onProgress={onProgress}
              onCacheProgress={onCacheProgress}
              onPlaybackStateChanged={onPlaybackStateChanged}
            />
          ) : (
            <StreamingVideo
              ref={streamRef}
              source={streamSource}
              cacheInstanceId={cacheInstanceId}
              paused={paused}
              controls
              resizeMode="contain"
              style={styles.video}
              onLoad={onLoad}
              onProgress={onProgress}
              onCacheProgress={onCacheProgress}
              onPlaybackStateChanged={onPlaybackStateChanged}
            />
          )}
        </View>
      ) : (
        <TouchableOpacity style={styles.videoPlaceholder} onPress={handlePlay}>
          <Text style={styles.playIcon}>{'\u25B6'}</Text>
          <Text style={styles.placeholderText}>
            Tap to {effectiveTier === 'download' ? 'download & play' : 'stream'}{' '}
            {asset.label}
          </Text>
        </TouchableOpacity>
      )}

      {/* ── Cache buffer bar ── */}
      <View style={styles.bufferBarContainer}>
        <Text style={styles.bufferBarLabel}>Cache Buffer</Text>
        <CacheBufferBar
          timeline={timeline}
          durationSeconds={duration}
          currentTimeSeconds={currentTime}
          height={24}
          trackColor="#333"
          bufferedColor="rgba(76,175,80,0.7)"
          playheadColor="#fff"
        />
        <View style={styles.bufferBarFooter}>
          <Text style={styles.bufferBarStat}>{formatBytes(cachedBytes)} cached</Text>
          <Text style={styles.bufferBarStat}>{cachedPercent.toFixed(1)}%</Text>
          <Text style={styles.bufferBarStat}>
            {totalSize > 0 ? formatBytes(totalSize) : '?'}
          </Text>
        </View>
      </View>

      {/* ── Playback card ── */}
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
          label="Tier"
          value={
            effectiveTier === 'download'
              ? 'Download then play'
              : 'Stream while caching'
          }
        />
        <InfoRow label="Entry key" value={cacheKey} />
      </View>

      {/* ── Cache stats card ── */}
      <View style={styles.card}>
        <Text style={styles.cardTitle}>Cache Stats</Text>
        <InfoRow label="Total Cached" value={formatBytes(stats.totalSizeBytes)} />
        <InfoRow label="Entries" value={String(stats.entryCount)} />
        <InfoRow label="Active DL" value={String(stats.activeDownloads)} />
        <InfoRow label="Queued DL" value={String(stats.queuedDownloads)} />
        {(cachedBytes > 0 || totalSize > 0) && (
          <>
            <View style={styles.divider} />
            <InfoRow label="Video Cached" value={formatBytes(cachedBytes)} />
            <InfoRow
              label="Video Total"
              value={totalSize > 0 ? formatBytes(totalSize) : 'Unknown'}
            />
          </>
        )}
      </View>

      {/* ── Cached ranges ── */}
      {bufferedRanges.length > 0 && (
        <View style={styles.card}>
          <Text style={styles.cardTitle}>
            Cached Ranges ({bufferedRanges.length})
          </Text>
          {bufferedRanges.slice(0, 10).map((r, i) => (
            <Text key={i} style={styles.rangeText}>
              #{i + 1}: {formatBytes(r.fromBytes)} {'\u2192'} {formatBytes(r.toBytes)} (
              {formatBytes(r.toBytes - r.fromBytes)})
            </Text>
          ))}
          {bufferedRanges.length > 10 && (
            <Text style={styles.rangeOverflow}>
              ... and {bufferedRanges.length - 10} more
            </Text>
          )}
        </View>
      )}

      {/* ── Transport ── */}
      <View style={styles.controls}>
        <TouchableOpacity
          style={[
            styles.btn,
            isActive
              ? paused
                ? styles.btnSuccess
                : styles.btnSecondary
              : styles.btnSuccess,
          ]}
          onPress={() => {
            if (!isActive) handlePlay();
            else setPaused(p => !p);
          }}>
          <Text style={styles.btnText}>
            {!isActive ? 'Play' : paused ? 'Play' : 'Pause'}
          </Text>
        </TouchableOpacity>
        <TouchableOpacity
          style={[styles.btn, styles.btnSecondary]}
          disabled={!isActive}
          onPress={resetPlayback}>
          <Text style={[styles.btnText, !isActive && styles.btnTextDisabled]}>
            Restart
          </Text>
        </TouchableOpacity>
      </View>

      <View style={styles.controls}>
        <TouchableOpacity
          style={[styles.btn, styles.btnSeek]}
          disabled={!isActive || duration <= 0}
          onPress={() => seekTo(duration * 0.5)}>
          <Text
            style={[
              styles.btnText,
              (!isActive || duration <= 0) && styles.btnTextDisabled,
            ]}>
            Seek 50%
          </Text>
        </TouchableOpacity>
        <TouchableOpacity
          style={[styles.btn, styles.btnSeek]}
          disabled={!isActive || duration <= 0}
          onPress={() => seekTo(duration * 0.75)}>
          <Text
            style={[
              styles.btnText,
              (!isActive || duration <= 0) && styles.btnTextDisabled,
            ]}>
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

function Chips<T extends string>({
  value,
  options,
  onChange,
  disabled,
}: {
  value: T;
  options: Array<{ value: T; label: string }>;
  onChange: (v: T) => void;
  disabled?: boolean;
}) {
  return (
    <View style={styles.chipRow}>
      {options.map(o => {
        const active = o.value === value;
        return (
          <TouchableOpacity
            key={o.value}
            disabled={disabled}
            style={[
              styles.chip,
              active && styles.chipActive,
              disabled && styles.chipDisabled,
            ]}
            onPress={() => onChange(o.value)}>
            <Text style={[styles.chipText, active && styles.chipTextActive]}>
              {o.label}
            </Text>
          </TouchableOpacity>
        );
      })}
    </View>
  );
}

function InfoRow({ label, value }: { label: string; value: string }) {
  return (
    <View style={infoStyles.row}>
      <Text style={infoStyles.label}>{label}</Text>
      <Text style={infoStyles.value} numberOfLines={1}>
        {value}
      </Text>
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
  value: {
    fontSize: 13,
    color: '#fff',
    fontFamily: 'monospace',
    flexShrink: 1,
    marginLeft: 12,
    textAlign: 'right',
  },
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
    paddingHorizontal: 16,
  },
  playIcon: { fontSize: 48, color: 'rgba(255,255,255,0.5)', marginBottom: 8 },
  placeholderText: {
    fontSize: 13,
    color: 'rgba(255,255,255,0.5)',
    textAlign: 'center',
  },

  // Picker
  pickerLabel: {
    fontSize: 12,
    color: '#aaa',
    marginTop: 10,
    marginBottom: 4,
    fontWeight: '600',
  },
  chipRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  chip: {
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 8,
    backgroundColor: '#16213e',
    borderWidth: 1,
    borderColor: '#333',
  },
  chipActive: { backgroundColor: '#0f3460', borderColor: '#e94560' },
  chipDisabled: { opacity: 0.4 },
  chipText: { fontSize: 12, color: '#888' },
  chipTextActive: { color: '#fff', fontWeight: '700' },
  hint: { fontSize: 11, color: '#666', marginTop: 6, fontStyle: 'italic' },

  // Buffer bar
  bufferBarContainer: { marginBottom: 12 },
  bufferBarLabel: { fontSize: 12, color: '#aaa', marginBottom: 4 },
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
  divider: { height: 1, backgroundColor: '#333', marginVertical: 4 },
  rangeText: {
    fontSize: 11,
    color: '#aaa',
    fontFamily: 'monospace',
    paddingVertical: 1,
  },
  rangeOverflow: { fontSize: 11, color: '#666', marginTop: 2 },

  // Controls
  controls: { flexDirection: 'row', gap: 8, marginTop: 8 },
  btn: { flex: 1, paddingVertical: 12, borderRadius: 8, alignItems: 'center' },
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
