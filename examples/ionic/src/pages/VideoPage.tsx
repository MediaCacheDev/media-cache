import React, { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import {
  IonPage,
  IonHeader,
  IonToolbar,
  IonTitle,
  IonContent,
  IonButton,
  IonChip,
} from '@ionic/react';
import { Capacitor } from '@capacitor/core';
import { MediaCache } from 'media-cache-capacitor';
import type {
  CacheStats,
  ByteRange,
  VideoDownloadMode,
  VideoPlaybackEvent,
  VideoCacheProgressEvent,
  StreamingSessionOptions,
} from 'media-cache-capacitor';
import { mapBytesToTimeline } from 'media-cache/video';
import { useCache } from '../App';
import {
  VIDEO_ASSETS,
  SHOWCASE_ASSET_IDS,
  assetUrl,
  isAdaptive,
  type VideoAssetId,
} from '../video-source-catalog';

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace JSX {
    interface IntrinsicElements {
      'media-cache-player': React.DetailedHTMLProps<
        React.HTMLAttributes<HTMLElement> & {
          url?: string;
          'prefetch-strategy'?: string;
          'playback-mode'?: 'stream' | 'download';
          'player-id'?: string;
          'player-position'?: 'overlay' | 'behind';
        },
        HTMLElement
      >;
    }
  }
}

type Tier = 'stream' | 'download';
type Bitrate = 'auto' | 'lowest' | '500k';
type Prefetch = 'none' | 'bytes' | 'seconds';

const BITRATE_VALUE: Record<Bitrate, string> = {
  auto: 'auto',
  lowest: 'lowest',
  '500k': '500k',
};

const PREFETCH_BYTES = 256 * 1024;
const PREFETCH_SECONDS = 3;

function formatBytes(b: number): string {
  if (b < 1024) return `${b} B`;
  if (b < 1048576) return `${(b / 1024).toFixed(0)} KB`;
  return `${(b / 1048576).toFixed(1)} MB`;
}

function formatTime(s: number): string {
  const mins = Math.floor(s / 60);
  const secs = Math.floor(s % 60);
  return `${mins}:${secs.toString().padStart(2, '0')}`;
}

/**
 * Video-tab showcase - drives the whole video surface from the shared catalog:
 * tier (stream-while-cache vs download-then-play), progressive MP4 formats +
 * HLS, `bitrate` cap, downloadMode, and one-shot prefetch - with a live cache
 * buffer bar, byte-range list, and push-driven videoCacheProgress stats. WebM/DASH
 * are excluded from the catalog subset so the demo is uniform on every platform.
 *
 * Uses the hybrid `<media-cache-player>` element (bounds sync) + imperative
 * `MediaCache.createPlayer`. The player is reset (but the cache is NOT) whenever
 * the selection changes, so cold→warm replay is observable in the stats.
 */
const VideoPage: React.FC = () => {
  const cache = useCache();

  // ── Source picker state ──
  const [assetId, setAssetId] = useState<VideoAssetId>('faststart');
  const [tier, setTier] = useState<Tier>('stream');
  const [downloadMode, setDownloadMode] = useState<VideoDownloadMode>('progressive');
  const [bitrate, setBitrate] = useState<Bitrate>('auto');
  const [prefetch, setPrefetch] = useState<Prefetch>('none');

  // ── Playback + stats state ──
  const [playing, setPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [totalSize, setTotalSize] = useState(0);
  const [cachedBytes, setCachedBytes] = useState(0);
  const [bufferedRanges, setBufferedRanges] = useState<ByteRange[]>([]);
  const [stats, setStats] = useState<CacheStats | null>(null);
  const [playerId, setPlayerId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const playerRef = useRef<HTMLElement | null>(null);
  // Live playerId for effects / event filtering without stale closures.
  const playerIdRef = useRef<string | null>(null);

  const asset = VIDEO_ASSETS[assetId];
  const adaptive = isAdaptive(assetId);
  // HLS/DASH are adaptive - download-then-play of a manifest is meaningless, so
  // adaptive sources are always the streaming tier.
  const effectiveTier: Tier = adaptive ? 'stream' : tier;
  const url = assetUrl(assetId);
  // Stable per-selection key so cold→warm replay is observable in the stats.
  const cacheKey = `showcase-${assetId}-${effectiveTier}`;
  const iosBitrateHint = Capacitor.getPlatform() === 'ios' && bitrate !== 'auto';

  // Reset the native player (but NOT the cache) - used on selection change and
  // "Restart". Destroys any live player and clears playback/stat state so a
  // fresh play() cold-starts, letting warm-replay show up in the stats.
  const resetPlayer = useCallback(async () => {
    const pid = playerIdRef.current;
    if (pid) {
      await cache.destroyPlayer({ playerId: pid }).catch(() => {});
    }
    playerIdRef.current = null;
    setPlayerId(null);
    setPlaying(false);
    setCurrentTime(0);
    setDuration(0);
    setTotalSize(0);
    setCachedBytes(0);
    setBufferedRanges([]);
    setError(null);
    playerRef.current?.removeAttribute('player-id');
  }, []);

  // The element has no ambient cache: hand it this page's instance so its own
  // play() path can create a player without going through this page.
  useEffect(() => {
    const el = playerRef.current as (HTMLElement & { cache?: unknown }) | null;
    if (el) el.cache = cache;
  }, [cache]);

  // Reset the player whenever the selection changes so warm-replay is
  // demonstrable: pick → play → stop → play again = cache hit.
  useEffect(() => {
    resetPlayer();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [assetId, tier, downloadMode, bitrate, prefetch]);

  // Listen for playback + cache-progress events.
  useEffect(() => {
    let removed = false;
    const removeFns: Array<() => Promise<void>> = [];
    const track = (p: Promise<{ remove: () => Promise<void> }>) => {
      p.then((handle) => {
        if (removed) handle.remove();
        else removeFns.push(handle.remove);
      });
    };

    track(
      cache.addListener('videoPlaybackEvent', (event: VideoPlaybackEvent) => {
        if (playerIdRef.current && event.playerId && event.playerId !== playerIdRef.current) {
          return;
        }
        if (event.error) {
          setError(event.error);
          setPlaying(false);
          return;
        }
        if (event.currentTime !== undefined) setCurrentTime(event.currentTime);
        if (event.duration !== undefined && event.duration > 0) setDuration(event.duration);
        if (event.isPlaying !== undefined) setPlaying(event.isPlaying);
      }),
    );

    // Push-driven cache progress (cached bytes / percent / byte ranges) for the
    // buffer bar - no per-video polling.
    track(
      cache.addListener('videoCacheProgress', (event: VideoCacheProgressEvent) => {
        if (playerIdRef.current && event.playerId && event.playerId !== playerIdRef.current) {
          return;
        }
        let total = event.totalSize;
        if (total <= 0 && event.ranges.length > 0) {
          total = Math.max(...event.ranges.map((r) => r.toBytes));
        }
        if (total > 0) setTotalSize(total);
        setCachedBytes(event.cachedBytes);
        setBufferedRanges(event.ranges);
      }),
    );

    return () => {
      removed = true;
      removeFns.forEach((fn) => fn());
    };
  }, []);

  // Poll cache-wide stats only (cheap) - per-video ranges come from the push event.
  useEffect(() => {
    const refresh = async () => {
      try {
        setStats(await cache.getStats());
      } catch {}
    };
    refresh();
    const interval = setInterval(refresh, 500);
    return () => clearInterval(interval);
  }, [cache]);

  const handlePlay = useCallback(async () => {
    if (playerIdRef.current) {
      await cache.playerPlay({ playerId: playerIdRef.current });
      setPlaying(true);
      return;
    }

    try {
      setError(null);

      // Streaming knobs travel inside `options: StreamingSessionOptions` (NOT as
      // top-level `downloadMode`). `cacheKey` lives in the bundle too so warm-replay
      // keys stay stable across cold→warm plays.
      const options: StreamingSessionOptions = { cacheKey };
      if (adaptive) {
        if (asset.format) options.format = asset.format;
        // `bitrate` is newer than the published media-cache-capacitor types on
        // some installs - cast so the forwarded knob stays strict-clean here and
        // is a no-op on builds whose native layer doesn't read it yet.
        if (bitrate !== 'auto') {
          (options as StreamingSessionOptions & { bitrate?: string }).bitrate =
            BITRATE_VALUE[bitrate];
        }
      } else {
        options.downloadMode = downloadMode;
        if (prefetch === 'bytes') options.prefetchBytes = PREFETCH_BYTES;
        else if (prefetch === 'seconds') options.prefetchSeconds = PREFETCH_SECONDS;
      }

      // Download-then-play: fully fetch the file first, then hand the resolved
      // local path to the player (no cache data source in the playback path).
      let localSrc: string | undefined;
      if (effectiveTier === 'download') {
        const media = await cache.get(url, { cacheKey });
        if (!media?.src) {
          setError('Download produced no local file');
          return;
        }
        localSrc = media.src;
      }

      const result = await cache.createPlayer({ url, mimeType: asset.mimeType, playbackMode: effectiveTier, playerPosition: 'overlay', localSrc, // Muted by default - this demo asserts caching/streaming behaviour, not
        // audio, and keeps parity with the muted TestRunner e2e harness.
        muted: true, options });

      playerIdRef.current = result.playerId;
      setPlayerId(result.playerId);

      if (playerRef.current) {
        playerRef.current.setAttribute('player-position', 'overlay');
        playerRef.current.setAttribute('player-id', result.playerId);
      }

      await cache.playerPlay({ playerId: result.playerId });
      setPlaying(true);
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'Failed to start';
      console.error('Failed to start video:', e);
      setError(msg);
    }
  }, [cache, url, asset, adaptive, bitrate, downloadMode, prefetch, effectiveTier, cacheKey]);

  const handlePause = useCallback(async () => {
    if (playerIdRef.current) {
      await cache.playerPause({ playerId: playerIdRef.current });
    }
    setPlaying(false);
  }, []);

  const handleSeek = useCallback(
    async (fraction: number) => {
      if (duration <= 0 || !playerIdRef.current) return;
      const posMs = Math.round(duration * fraction * 1000);
      await cache.playerSeek({ playerId: playerIdRef.current, positionMs: posMs });
    },
    [duration],
  );

  const handleClear = useCallback(async () => {
    await resetPlayer();
    await cache.clear();
  }, [cache, resetPlayer]);

  const timeline = useMemo(
    () =>
      totalSize > 0 && duration > 0
        ? mapBytesToTimeline(bufferedRanges, totalSize, duration)
        : [],
    [bufferedRanges, totalSize, duration],
  );

  const cachedPercent = totalSize > 0 ? (cachedBytes / totalSize) * 100 : 0;
  const playerState = playing ? 'Playing' : playerId ? 'Paused' : 'Idle';

  return (
    <IonPage>
      <IonHeader>
        <IonToolbar>
          <IonTitle>Video</IonTitle>
        </IonToolbar>
      </IonHeader>
      <IonContent className="ion-padding" scrollEvents={true}>
        {/* Extra space to test scrolling the video under the header */}
        <div style={{ height: 400, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
          <p className="text-muted text-sm" style={{ textAlign: 'center' }}>
            Scroll down to find the video player.{'\n'}
            Then scroll it back up to test header/tab bar clipping.
          </p>
        </div>

        <p className="text-muted text-sm" style={{ marginBottom: 12 }}>
          Manual showcase of the video surface - cache-backed streaming, adaptive
          HLS, bitrate, prefetch, and live cache introspection.
        </p>

        {/* ── Source picker ── */}
        <div className="card">
          <div className="card-title">Source</div>

          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginBottom: 4 }}>
            {SHOWCASE_ASSET_IDS.map((id) => (
              <IonChip
                key={id}
                color={assetId === id ? 'danger' : 'medium'}
                onClick={() => setAssetId(id)}
              >
                {VIDEO_ASSETS[id].label}
              </IonChip>
            ))}
          </div>

          <div className="text-xs" style={{ color: '#aaa', fontWeight: 600, marginTop: 10, marginBottom: 4 }}>
            Tier
          </div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
            {([
              { value: 'stream', label: 'Stream while caching' },
              { value: 'download', label: 'Download then play' },
            ] as Array<{ value: Tier; label: string }>).map((o) => (
              <IonChip
                key={o.value}
                color={effectiveTier === o.value ? 'success' : 'medium'}
                disabled={adaptive}
                onClick={() => { if (!adaptive) setTier(o.value); }}
              >
                {o.label}
              </IonChip>
            ))}
          </div>
          {adaptive && (
            <p className="text-xs" style={{ color: '#666', fontStyle: 'italic', marginTop: 6 }}>
              HLS is adaptive - always stream-while-cache (segments cached as
              composite members).
            </p>
          )}

          {effectiveTier === 'stream' && !adaptive && (
            <>
              <div className="text-xs" style={{ color: '#aaa', fontWeight: 600, marginTop: 10, marginBottom: 4 }}>
                Download mode
              </div>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                {([
                  { value: 'progressive', label: 'Progressive (~30s window)' },
                  { value: 'full', label: 'Full (entire file)' },
                ] as Array<{ value: VideoDownloadMode; label: string }>).map((o) => (
                  <IonChip
                    key={o.value}
                    color={downloadMode === o.value ? 'tertiary' : 'medium'}
                    onClick={() => setDownloadMode(o.value)}
                  >
                    {o.label}
                  </IonChip>
                ))}
              </div>

              <div className="text-xs" style={{ color: '#aaa', fontWeight: 600, marginTop: 10, marginBottom: 4 }}>
                Prefetch head
              </div>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                {([
                  { value: 'none', label: 'None' },
                  { value: 'bytes', label: `${PREFETCH_BYTES / 1024}KB` },
                  { value: 'seconds', label: `${PREFETCH_SECONDS}s` },
                ] as Array<{ value: Prefetch; label: string }>).map((o) => (
                  <IonChip
                    key={o.value}
                    color={prefetch === o.value ? 'tertiary' : 'medium'}
                    onClick={() => setPrefetch(o.value)}
                  >
                    {o.label}
                  </IonChip>
                ))}
              </div>
            </>
          )}

          {adaptive && (
            <>
              <div className="text-xs" style={{ color: '#aaa', fontWeight: 600, marginTop: 10, marginBottom: 4 }}>
                Bitrate
              </div>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                {([
                  { value: 'auto', label: 'Auto (highest)' },
                  { value: 'lowest', label: 'Lowest' },
                  { value: '500k', label: '500k cap' },
                ] as Array<{ value: Bitrate; label: string }>).map((o) => (
                  <IonChip
                    key={o.value}
                    color={bitrate === o.value ? 'tertiary' : 'medium'}
                    onClick={() => setBitrate(o.value)}
                  >
                    {o.label}
                  </IonChip>
                ))}
              </div>
              <p className="text-xs" style={{ color: '#666', fontStyle: 'italic', marginTop: 6 }}>
                {iosBitrateHint
                  ? 'iOS: bitrate is a hint (AVPlayer preferredPeakBitRate), not an exact cap.'
                  : 'Exact cap on ExoPlayer / hls.js; a hint on iOS AVPlayer.'}
              </p>
            </>
          )}
        </div>

        {/* ── Player ── */}
        <media-cache-player
          ref={playerRef}
          url={url}
          playback-mode={effectiveTier}
          player-position="overlay"
          style={{
            width: '100%',
            aspectRatio: '16/9',
            borderRadius: 12,
            overflow: 'hidden',
            marginBottom: 12,
            background: 'transparent',
            display: 'block',
          }}
        >
          {!playing && !playerId && (
            <div
              style={{
                position: 'absolute',
                inset: 0,
                display: 'flex',
                flexDirection: 'column',
                justifyContent: 'center',
                alignItems: 'center',
                cursor: 'pointer',
                zIndex: 1,
                background: '#111',
                padding: 16,
                textAlign: 'center',
              }}
              onClick={handlePlay}
            >
              <span style={{ fontSize: 48, color: 'rgba(255,255,255,0.5)', marginBottom: 8 }}>{'\u25B6'}</span>
              <span style={{ fontSize: 13, color: 'rgba(255,255,255,0.5)' }}>
                Tap to {effectiveTier === 'download' ? 'download & play' : 'stream'} {asset.label}
              </span>
            </div>
          )}
          {error && (
            <div style={{ position: 'absolute', bottom: 8, left: 8, right: 8, color: '#f44', fontSize: 12, zIndex: 2 }}>
              {error}
            </div>
          )}
        </media-cache-player>

        {/* ── Cache Buffer Bar ── */}
        <div style={{ marginBottom: 12 }}>
          <div className="text-sm" style={{ color: '#aaa', marginBottom: 4 }}>Cache Buffer</div>
          <div style={{ height: 24, background: '#333', borderRadius: 4, overflow: 'hidden', position: 'relative' }}>
            {duration > 0 &&
              timeline.map((t, i) => {
                const left = (t.fromSeconds / duration) * 100;
                const width = ((t.toSeconds - t.fromSeconds) / duration) * 100;
                return (
                  <div
                    key={i}
                    style={{
                      position: 'absolute',
                      top: 0,
                      bottom: 0,
                      left: `${left}%`,
                      width: `${Math.min(width, 100 - left)}%`,
                      background: 'rgba(76,175,80,0.7)',
                      borderRadius: 4,
                    }}
                  />
                );
              })}
            {duration > 0 && (
              <div
                style={{
                  position: 'absolute',
                  top: 0,
                  bottom: 0,
                  left: `${(currentTime / duration) * 100}%`,
                  width: 2,
                  background: '#fff',
                }}
              />
            )}
          </div>
          <div style={{ display: 'flex', justifyContent: 'space-between', marginTop: 4 }}>
            <span className="mono text-xs" style={{ color: '#666' }}>{formatBytes(cachedBytes)} cached</span>
            <span className="mono text-xs" style={{ color: '#666' }}>{cachedPercent.toFixed(1)}%</span>
            <span className="mono text-xs" style={{ color: '#666' }}>{totalSize > 0 ? formatBytes(totalSize) : '?'}</span>
          </div>
        </div>

        {/* ── Playback card ── */}
        <div className="card">
          <div className="card-title">Playback</div>
          <InfoRow label="Position" value={`${formatTime(currentTime)} / ${formatTime(duration)}`} />
          <InfoRow label="Buffered" value={totalSize > 0 ? `${cachedPercent.toFixed(1)}%` : '\u2014'} />
          <InfoRow label="State" value={playerState} />
          <InfoRow
            label="Tier"
            value={effectiveTier === 'download' ? 'Download then play' : 'Stream while caching'}
          />
          <InfoRow label="Entry key" value={cacheKey} />
        </div>

        {/* ── Cache Stats card ── */}
        {stats && (
          <div className="card">
            <div className="card-title">Cache Stats</div>
            <InfoRow label="Total Cached" value={formatBytes(stats.totalSizeBytes)} />
            <InfoRow label="Entries" value={String(stats.entryCount)} />
            <InfoRow label="Active DL" value={String(stats.activeDownloads)} />
            <InfoRow label="Queued DL" value={String(stats.queuedDownloads)} />
            {(cachedBytes > 0 || totalSize > 0) && (
              <>
                <div style={{ height: 1, background: '#333', margin: '4px 0' }} />
                <InfoRow label="Video Cached" value={formatBytes(cachedBytes)} />
                <InfoRow label="Video Total" value={totalSize > 0 ? formatBytes(totalSize) : 'Unknown'} />
              </>
            )}
          </div>
        )}

        {/* ── Cached Ranges ── */}
        {bufferedRanges.length > 0 && (
          <div className="card">
            <div className="card-title">Cached Ranges ({bufferedRanges.length})</div>
            {bufferedRanges.slice(0, 10).map((r, i) => (
              <div key={i} className="mono text-xs" style={{ color: '#aaa', padding: '1px 0' }}>
                #{i + 1}: {formatBytes(r.fromBytes)} {'\u2192'} {formatBytes(r.toBytes)} ({formatBytes(r.toBytes - r.fromBytes)})
              </div>
            ))}
            {bufferedRanges.length > 10 && (
              <div className="text-xs" style={{ color: '#666', marginTop: 2 }}>
                ... and {bufferedRanges.length - 10} more
              </div>
            )}
          </div>
        )}

        {/* ── Transport ── */}
        <div className="btn-row" style={{ marginTop: 8 }}>
          <IonButton
            expand="block"
            color={playing ? 'medium' : 'success'}
            onClick={playing ? handlePause : handlePlay}
          >
            {playing ? 'Pause' : 'Play'}
          </IonButton>
          <IonButton expand="block" color="medium" disabled={!playerId} onClick={resetPlayer}>
            Restart
          </IonButton>
        </div>

        <div className="btn-row">
          <IonButton
            expand="block"
            color="primary"
            disabled={duration <= 0}
            onClick={() => handleSeek(0.5)}
          >
            Seek 50%
          </IonButton>
          <IonButton
            expand="block"
            color="primary"
            disabled={duration <= 0}
            onClick={() => handleSeek(0.75)}
          >
            Seek 75%
          </IonButton>
        </div>

        <IonButton expand="block" color="danger" onClick={handleClear} style={{ marginTop: 8 }}>
          Clear Cache
        </IonButton>

        {/* Extra space to test scrolling the video under the tab bar */}
        <div style={{ height: 600, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
          <p className="text-muted text-sm" style={{ textAlign: 'center' }}>
            Extra scroll space to test bottom clipping.
          </p>
        </div>
      </IonContent>
    </IonPage>
  );
};

function InfoRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="info-row">
      <span className="label">{label}</span>
      <span className="value">{value}</span>
    </div>
  );
}

export default VideoPage;
