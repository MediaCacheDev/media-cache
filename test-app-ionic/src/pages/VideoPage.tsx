import React, { useState, useEffect, useCallback, useRef } from 'react';
import {
  IonPage,
  IonHeader,
  IonToolbar,
  IonTitle,
  IonContent,
  IonButton,
  IonChip,
} from '@ionic/react';
import { MediaCache } from 'capacitor-media-cache';
import type {
  CacheStats,
  ByteRange,
  VideoDownloadMode,
  VideoPlaybackEvent,
  VideoCacheProgressEvent,
} from 'capacitor-media-cache';
import { useCacheId } from '../App';
import { DemoConfig } from '../config';

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace JSX {
    interface IntrinsicElements {
      'media-cache-player': React.DetailedHTMLProps<
        React.HTMLAttributes<HTMLElement> & {
          url?: string;
          'cache-id'?: string;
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

const VideoPage: React.FC = () => {
  const cacheId = useCacheId();
  const [tier, setTier] = useState<'stream' | 'download'>('stream');
  const [strategy, setStrategy] = useState<VideoDownloadMode>('progressive');
  const [playerPosition, setPlayerPosition] = useState<'overlay' | 'behind'>('overlay');
  const [playing, setPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [totalSize, setTotalSize] = useState(-1);
  const [bufferedRanges, setBufferedRanges] = useState<ByteRange[]>([]);
  const [stats, setStats] = useState<CacheStats | null>(null);
  const [playerId, setPlayerId] = useState<string | null>(null);
  const [cacheKey, setCacheKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const playerRef = useRef<any>(null);

  // Listen for playback + cache-progress events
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
      MediaCache.addListener('videoPlaybackEvent', (event: VideoPlaybackEvent) => {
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
    // buffer bar — replaces the old getBufferedRanges()/getTotalSize() polling.
    track(
      MediaCache.addListener('videoCacheProgress', (event: VideoCacheProgressEvent) => {
        let total = event.totalSize;
        if (total <= 0 && event.ranges.length > 0) {
          total = Math.max(...event.ranges.map((r: ByteRange) => r.end));
        }
        if (total > 0) setTotalSize(total);
        setBufferedRanges(event.ranges);
      }),
    );

    return () => {
      removed = true;
      removeFns.forEach((fn) => fn());
    };
  }, []);

  // Poll cache-wide stats only (cheap) — per-video ranges come from the push event.
  useEffect(() => {
    const refresh = async () => {
      try {
        setStats(await MediaCache.getStats({ cacheId }));
      } catch {}
    };
    const interval = setInterval(refresh, 500);
    return () => clearInterval(interval);
  }, [cacheId]);

  const handlePlay = useCallback(async () => {
    if (playerId) {
      await MediaCache.playerPlay({ playerId });
      setPlaying(true);
      return;
    }

    try {
      setError(null);

      // Both tiers use the native overlay player (same hole-punch stacking).
      // Download-then-play just runs get() first to fully fetch the file, then
      // hands the resolved local path to the player with playbackMode:'download'
      // (no cache data source in the playback path).
      let localSrc: string | undefined;
      if (tier === 'download') {
        const media = await MediaCache.get({ cacheId, url: DemoConfig.VIDEO_URL });
        if (!media?.src) {
          setError('Download produced no local file');
          return;
        }
        localSrc = media.src;
      }

      const result = await MediaCache.createPlayer({
        cacheId,
        url: DemoConfig.VIDEO_URL,
        downloadMode: strategy,
        playerPosition,
        mimeType: DemoConfig.VIDEO_MIME_TYPE,
        playbackMode: tier,
        localSrc,
      });
      setPlayerId(result.playerId);
      setCacheKey(result.cacheKey);

      if (playerRef.current) {
        playerRef.current.setAttribute('player-position', playerPosition);
        playerRef.current.setAttribute('player-id', result.playerId);
      }

      await MediaCache.playerPlay({ playerId: result.playerId });
      setPlaying(true);
    } catch (e: any) {
      console.error('Failed to start video:', e);
      setError(e?.message || 'Failed to start');
    }
  }, [cacheId, playerId, strategy, playerPosition, tier]);

  const handlePause = useCallback(async () => {
    if (playerId) {
      await MediaCache.playerPause({ playerId });
    }
    setPlaying(false);
  }, [playerId]);

  const handleSeek = useCallback(async (fraction: number) => {
    if (duration <= 0 || !playerId) return;
    const posMs = Math.round(duration * fraction * 1000);
    await MediaCache.playerSeek({ playerId, positionMs: posMs });
  }, [playerId, duration]);

  const handleClear = useCallback(async () => {
    if (playerId) {
      await MediaCache.destroyPlayer({ playerId }).catch(() => {});
      setPlayerId(null);
      setCacheKey(null);
    }
    setPlaying(false);
    setCurrentTime(0);
    setDuration(0);
    setTotalSize(-1);
    setBufferedRanges([]);
    setError(null);
    await MediaCache.clear({ cacheId });
  }, [cacheId, playerId]);

  const handleChangeStrategy = useCallback(
    async (s: VideoDownloadMode) => {
      if (s === strategy) return;
      await handleClear();
      setStrategy(s);
    },
    [strategy, handleClear],
  );

  const handleChangeTier = useCallback(
    async (t: 'stream' | 'download') => {
      if (t === tier) return;
      await handleClear();
      setTier(t);
    },
    [tier, handleClear],
  );

  const cachedBytes = bufferedRanges.reduce((acc, r) => acc + (r.end - r.start), 0);
  const cachedPercent = totalSize > 0 ? (cachedBytes / totalSize) * 100 : 0;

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
          Cache-backed video via native AVPlayer / ExoPlayer
        </p>

        {/* Tier selector */}
        <div style={{ display: 'flex', gap: 8, marginBottom: 4 }}>
          {(['stream', 'download'] as const).map((t) => (
            <IonChip
              key={t}
              color={tier === t ? 'success' : 'medium'}
              onClick={() => handleChangeTier(t)}
            >
              {t === 'stream' ? 'Stream while caching' : 'Download then play'}
            </IonChip>
          ))}
        </div>
        <p className="text-xs" style={{ color: '#666', marginBottom: 12 }}>
          {tier === 'download'
            ? 'cache.get() the whole file, then play the finished local file in the native overlay player (same hole-punch stacking) \u2014 no cache data source in the playback path.'
            : 'Native overlay player streams ranges from the cache while playing.'}
        </p>

        {/* Strategy selector (streaming tier only) */}
        {tier === 'stream' && (
          <>
            <div style={{ display: 'flex', gap: 8, marginBottom: 4 }}>
              {(['progressive', 'full'] as VideoDownloadMode[]).map((s) => (
                <IonChip
                  key={s}
                  color={strategy === s ? 'danger' : 'medium'}
                  onClick={() => handleChangeStrategy(s)}
                >
                  {s.charAt(0).toUpperCase() + s.slice(1)}
                </IonChip>
              ))}
            </div>
            <p className="text-xs" style={{ color: '#666', marginBottom: 12 }}>
              {strategy === 'full'
                ? 'Downloads entire file from byte 0 \u2014 caches for offline.'
                : 'Downloads ~5 MB ahead of playback position.'}
            </p>
          </>
        )}

        {/* Player position selector (both tiers use the native overlay) */}
        <div style={{ display: 'flex', gap: 8, marginBottom: 4 }}>
          {(['overlay', 'behind'] as const).map((pos) => (
            <IonChip
              key={pos}
              color={playerPosition === pos ? 'tertiary' : 'medium'}
              onClick={() => { if (!playerId) setPlayerPosition(pos); }}
              disabled={!!playerId}
            >
              {pos.charAt(0).toUpperCase() + pos.slice(1)}
            </IonChip>
          ))}
        </div>
        <p className="text-xs" style={{ color: '#666', marginBottom: 12 }}>
          {playerPosition === 'behind'
            ? 'Player behind WebView \u2014 clips under nav bars and status bar.'
            : 'Player above WebView \u2014 always visible, may overlap nav bars.'}
        </p>

        {/* Inline player */}
        <media-cache-player
          ref={playerRef}
          url={DemoConfig.VIDEO_URL}
          cache-id={cacheId}
          prefetch-strategy={strategy}
          playback-mode={tier}
          player-position={playerPosition}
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
              }}
              onClick={handlePlay}
            >
              <span style={{ fontSize: 48, color: 'rgba(255,255,255,0.5)', marginBottom: 8 }}>{'\u25B6'}</span>
              <span style={{ fontSize: 13, color: 'rgba(255,255,255,0.5)' }}>Tap to start cached playback</span>
            </div>
          )}
          {error && (
            <div style={{ position: 'absolute', bottom: 8, left: 8, right: 8, color: '#f44', fontSize: 12, zIndex: 2 }}>
              {error}
            </div>
          )}
        </media-cache-player>

        {/* Cache Buffer Bar */}
        <div style={{ marginBottom: 12 }}>
          <div className="text-sm" style={{ color: '#aaa', marginBottom: 4 }}>Cache Buffer</div>
          <div style={{ height: 24, background: '#333', borderRadius: 4, overflow: 'hidden', position: 'relative' }}>
            {totalSize > 0 &&
              bufferedRanges.map((r, i) => {
                const left = (r.start / totalSize) * 100;
                const width = ((r.end - r.start) / totalSize) * 100;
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

        {/* Playback card */}
        <div className="card">
          <div className="card-title">Playback</div>
          <InfoRow label="Position" value={`${formatTime(currentTime)} / ${formatTime(duration)}`} />
          <InfoRow label="Buffered" value={totalSize > 0 ? `${cachedPercent.toFixed(1)}%` : '\u2014'} />
          <InfoRow label="State" value={playing ? 'Playing' : duration > 0 ? 'Paused' : 'Idle'} />
          <InfoRow
            label="Strategy"
            value={strategy === 'progressive' ? 'Progressive (on-demand)' : 'Full (entire file)'}
          />
        </div>

        {/* Cache Stats card */}
        {stats && (
          <div className="card">
            <div className="card-title">Cache Stats</div>
            <InfoRow label="Total Cached" value={formatBytes(stats.totalSize)} />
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

        {/* Cached Ranges */}
        {bufferedRanges.length > 0 && (
          <div className="card">
            <div className="card-title">Cached Ranges ({bufferedRanges.length})</div>
            {bufferedRanges.slice(0, 10).map((r, i) => (
              <div key={i} className="mono text-xs" style={{ color: '#aaa', padding: '1px 0' }}>
                #{i + 1}: {formatBytes(r.start)} {'\u2192'} {formatBytes(r.end)} ({formatBytes(r.end - r.start)})
              </div>
            ))}
            {bufferedRanges.length > 10 && (
              <div className="text-xs" style={{ color: '#666', marginTop: 2 }}>
                ... and {bufferedRanges.length - 10} more
              </div>
            )}
          </div>
        )}

        {/* Controls */}
        <div className="btn-row" style={{ marginTop: 8 }}>
          <IonButton
            expand="block"
            color={playing ? 'medium' : 'success'}
            onClick={playing ? handlePause : handlePlay}
          >
            {playing ? 'Pause' : 'Play'}
          </IonButton>
          <IonButton expand="block" color="medium" onClick={handleClear}>
            Restart
          </IonButton>
        </div>

        {/* Seek controls */}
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
