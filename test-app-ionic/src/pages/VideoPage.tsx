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
import type { CacheStats, ByteRange, VideoPrefetchStrategy } from 'capacitor-media-cache';
import { useCacheId } from '../App';
import { DemoConfig } from '../config';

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

const PROGRESSIVE_WINDOW = 5 * 1024 * 1024; // 5 MB ahead

const VideoPage: React.FC = () => {
  const cacheId = useCacheId();
  const [strategy, setStrategy] = useState<VideoPrefetchStrategy>('progressive');
  const [playing, setPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [totalSize, setTotalSize] = useState(-1);
  const [bufferedRanges, setBufferedRanges] = useState<ByteRange[]>([]);
  const [stats, setStats] = useState<CacheStats | null>(null);
  const [sessionId, setSessionId] = useState<string | null>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const requestedUpToRef = useRef(0);
  const videoKey = 'demo-video';

  useEffect(() => {
    const refresh = async () => {
      try {
        const [s, sz, br] = await Promise.all([
          MediaCache.getStats({ cacheId }),
          MediaCache.getTotalSize({ cacheId, key: videoKey }),
          MediaCache.getBufferedRanges({ cacheId, key: videoKey }),
        ]);
        setStats(s);
        setTotalSize(sz.size);
        setBufferedRanges(br.ranges);
      } catch {}
    };
    const interval = setInterval(refresh, 500);
    return () => clearInterval(interval);
  }, [cacheId]);

  // Extend progressive download window as playback advances
  useEffect(() => {
    if (strategy !== 'progressive' || !sessionId || totalSize <= 0 || duration <= 0) return;

    const bytesPerSecond = totalSize / duration;
    const currentByte = Math.floor(currentTime * bytesPerSecond);
    const threshold = requestedUpToRef.current - PROGRESSIVE_WINDOW / 3;

    if (currentByte >= threshold && requestedUpToRef.current < totalSize) {
      const newEnd = Math.min(requestedUpToRef.current + PROGRESSIVE_WINDOW, totalSize);
      requestedUpToRef.current = newEnd;
      MediaCache.requestRange({
        cacheId,
        sessionId,
        start: requestedUpToRef.current - PROGRESSIVE_WINDOW,
        end: newEnd,
      }).catch(() => {});
    }
  }, [currentTime, strategy, sessionId, totalSize, duration, cacheId]);

  const handlePlay = useCallback(async () => {
    if (sessionId && videoRef.current) {
      videoRef.current.play().catch(() => {});
      setPlaying(true);
      return;
    }

    try {
      const session = await MediaCache.createStreamingSession({
        cacheId,
        key: videoKey,
        url: DemoConfig.VIDEO_URL,
        prefetchStrategy: strategy,
      });

      const sid = session.sessionId;
      setSessionId(sid);

      if (strategy === 'full') {
        await MediaCache.requestRange({ cacheId, sessionId: sid, start: 0, end: -1 });
        requestedUpToRef.current = Number.MAX_SAFE_INTEGER;
      } else {
        await MediaCache.requestRange({ cacheId, sessionId: sid, start: 0, end: PROGRESSIVE_WINDOW });
        requestedUpToRef.current = PROGRESSIVE_WINDOW;
      }

      if (videoRef.current) {
        videoRef.current.src = DemoConfig.VIDEO_URL;
        videoRef.current.play().catch(() => {});
      }
      setPlaying(true);
    } catch (e) {
      console.error('Failed to start video:', e);
    }
  }, [cacheId, sessionId, strategy]);

  const handlePause = useCallback(() => {
    if (videoRef.current) videoRef.current.pause();
    setPlaying(false);
  }, []);

  const handleClear = useCallback(async () => {
    if (sessionId) {
      await MediaCache.destroyStreamingSession({ cacheId, sessionId }).catch(() => {});
      setSessionId(null);
    }
    if (videoRef.current) {
      videoRef.current.pause();
      videoRef.current.removeAttribute('src');
      videoRef.current.load();
    }
    setPlaying(false);
    setCurrentTime(0);
    setDuration(0);
    setTotalSize(-1);
    setBufferedRanges([]);
    requestedUpToRef.current = 0;
    await MediaCache.clear({ cacheId });
  }, [cacheId, sessionId]);

  const handleChangeStrategy = useCallback(
    async (s: VideoPrefetchStrategy) => {
      if (s === strategy) return;
      await handleClear();
      setStrategy(s);
    },
    [strategy, handleClear],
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
      <IonContent className="ion-padding">
        <p className="text-muted text-sm" style={{ marginBottom: 12 }}>
          Cache-backed video with single HTTP stream
        </p>

        {/* Strategy selector */}
        <div style={{ display: 'flex', gap: 8, marginBottom: 4 }}>
          {(['progressive', 'full'] as VideoPrefetchStrategy[]).map((s) => (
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

        {/* Video element */}
        <div
          style={{
            width: '100%',
            borderRadius: 12,
            overflow: 'hidden',
            marginBottom: 12,
            background: '#111',
            position: 'relative',
          }}
        >
          <video
            ref={videoRef}
            controls
            playsInline
            style={{ width: '100%', height: 220, display: 'block', background: '#000' }}
            onLoadedMetadata={(e) => setDuration((e.target as HTMLVideoElement).duration)}
            onTimeUpdate={(e) => setCurrentTime((e.target as HTMLVideoElement).currentTime)}
            onPlay={() => setPlaying(true)}
            onPause={() => setPlaying(false)}
          />
          {!playing && !sessionId && (
            <div
              style={{
                position: 'absolute',
                inset: 0,
                display: 'flex',
                flexDirection: 'column',
                justifyContent: 'center',
                alignItems: 'center',
                cursor: 'pointer',
              }}
              onClick={handlePlay}
            >
              <span style={{ fontSize: 48, color: 'rgba(255,255,255,0.5)', marginBottom: 8 }}>{'\u25B6'}</span>
              <span style={{ fontSize: 13, color: 'rgba(255,255,255,0.5)' }}>Tap Play to start streaming</span>
            </div>
          )}
        </div>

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
            value={strategy === 'progressive' ? 'Progressive (~5 MB window)' : 'Full (entire file)'}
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
            onClick={() => { if (videoRef.current) videoRef.current.currentTime = duration * 0.5; }}
          >
            Seek 50%
          </IonButton>
          <IonButton
            expand="block"
            color="primary"
            disabled={duration <= 0}
            onClick={() => { if (videoRef.current) videoRef.current.currentTime = duration * 0.75; }}
          >
            Seek 75%
          </IonButton>
        </div>

        <IonButton expand="block" color="danger" onClick={handleClear} style={{ marginTop: 8 }}>
          Clear Cache
        </IonButton>

        <div style={{ height: 40 }} />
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
