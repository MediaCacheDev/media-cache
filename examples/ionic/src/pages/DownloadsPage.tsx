import React, { useState, useEffect, useCallback, useRef } from 'react';
import {
  IonPage,
  IonHeader,
  IonToolbar,
  IonTitle,
  IonContent,
  IonButton,
} from '@ionic/react';
import { MediaCache } from 'media-cache-capacitor';
import type { CacheStats, CacheMetrics, CacheEntry, EventType } from 'media-cache-capacitor';
import { useCacheId } from '../App';
import { DemoConfig } from '../config';

// Event types we arm native emission for. `downloadProgress` (the firehose) is
// patched into the matching row from its payload — never re-pulls; the rest are
// structural (rows added/removed, aggregates change) and trigger one debounced
// snapshot reconcile. All are armed so the native side actually emits them.
const ARMED_EVENTS: EventType[] = [
  'downloadStarted',
  'downloadProgress',
  'downloadCompleted',
  'downloadFailed',
  'downloadCancelled',
  'cacheStored',
  'cacheEvicted',
  'cacheInvalidated',
  'cacheCleared',
];

function formatBytes(b: number): string {
  if (b < 1024) return `${b} B`;
  if (b < 1048576) return `${(b / 1024).toFixed(0)} KB`;
  return `${(b / 1048576).toFixed(1)} MB`;
}

const DownloadsPage: React.FC = () => {
  const cacheId = useCacheId();
  const [stats, setStats] = useState<CacheStats | null>(null);
  const [metrics, setMetrics] = useState<CacheMetrics | null>(null);
  const [entries, setEntries] = useState<CacheEntry[]>([]);
  const listenerIdsRef = useRef<string[]>([]);
  const pluginHandleRef = useRef<any>(null);

  // Payload-driven, not snapshot-per-event:
  //  • `downloadProgress` patches the matching row in place from the payload
  //    (`bytesReceived` / `totalBytes`) — zero round-trips on the hot path.
  //  • Structural events schedule ONE debounced snapshot reconcile to pick up
  //    rows/aggregates a single payload can't describe (URL, total size, stats).
  useEffect(() => {
    let cancelled = false;
    let scheduled = false;
    const reconcile = async () => {
      scheduled = false;
      try {
        const [s, m, e] = await Promise.all([
          MediaCache.getStats({ cacheId }),
          MediaCache.getMetrics({ cacheId }),
          MediaCache.listAll({ cacheId }),
        ]);
        if (cancelled) return;
        setStats(s);
        setMetrics(m);
        setEntries(e.entries);
      } catch {}
    };
    const scheduleReconcile = () => {
      if (scheduled || cancelled) return;
      scheduled = true;
      setTimeout(reconcile, 100);
    };

    // Hot path: patch the row from the payload. Upsert a minimal row if the
    // debounced reconcile hasn't landed it yet (progress can beat the debounce).
    const patchProgress = (data: any) => {
      if (cancelled || !data.key) return;
      const cachedBytes: number = data.bytesReceived ?? data.sizeBytes ?? 0;
      const totalBytes: number = data.totalBytes ?? 0;
      setEntries((prev) => {
        let found = false;
        const next = prev.map((row) => {
          if (row.key !== data.key) return row;
          found = true;
          return {
            ...row,
            cachedBytes,
            totalSize: totalBytes > 0 ? totalBytes : row.totalSize,
            complete: false,
          };
        });
        if (found) return next;
        return [
          ...next,
          { key: data.key, url: data.key, cachedBytes, totalSize: totalBytes, complete: false } as CacheEntry,
        ];
      });
    };

    const subscribe = async () => {
      const ids: string[] = [];
      for (const eventType of ARMED_EVENTS) {
        const { listenerId } = await MediaCache.on({ cacheId, eventType });
        ids.push(listenerId);
      }
      listenerIdsRef.current = ids;
      pluginHandleRef.current = await (MediaCache as any).addListener(
        'MediaCacheEvent',
        (data: any) => {
          if (data.cacheId !== cacheId) return;
          if (data.type === 'downloadProgress') patchProgress(data);
          else scheduleReconcile();
        },
      );
    };

    reconcile(); // initial snapshot on mount
    subscribe();

    return () => {
      cancelled = true;
      for (const listenerId of listenerIdsRef.current) {
        MediaCache.removeCacheListener({ cacheId, listenerId }).catch(() => {});
      }
      listenerIdsRef.current = [];
      pluginHandleRef.current?.remove?.();
      pluginHandleRef.current = null;
    };
  }, [cacheId]);

  const enqueueImages = useCallback(() => {
    DemoConfig.IMAGE_URLS.forEach((url) => {
      MediaCache.get({ cacheId, url }).catch(() => {});
    });
  }, [cacheId]);

  const enqueueVideo = useCallback(() => {
    MediaCache.get({ cacheId, url: DemoConfig.VIDEO_URL }).catch(() => {});
  }, [cacheId]);

  const enqueueAll = useCallback(() => {
    enqueueImages();
    enqueueVideo();
  }, [enqueueImages, enqueueVideo]);

  const cancelAll = useCallback(async () => {
    await MediaCache.cancelAllDownloads({ cacheId });
  }, [cacheId]);

  const clearAll = useCallback(async () => {
    await MediaCache.cancelAllDownloads({ cacheId });
    await MediaCache.clear({ cacheId });
    await MediaCache.resetMetrics({ cacheId });
  }, [cacheId]);

  return (
    <IonPage>
      <IonHeader>
        <IonToolbar>
          <IonTitle>Downloads</IonTitle>
        </IonToolbar>
      </IonHeader>
      <IonContent className="ion-padding">
        {/* Download Queue Stats */}
        {stats && (
          <div className="card">
            <div className="card-title">Download Queue</div>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, justifyContent: 'space-between' }}>
              <StatPill label="Active" value={stats.activeDownloads} color="#4caf50" />
              <StatPill label="Queued" value={stats.queuedDownloads} color="#ff9800" />
              <StatPill label="Entries" value={stats.entryCount} color="#2196f3" />
              <StatPill label="Size" value={formatBytes(stats.totalSizeBytes)} color="#e94560" />
            </div>
          </div>
        )}

        {/* Download Metrics */}
        {metrics && (
          <div className="card">
            <div className="card-title">Download Metrics</div>
            <InfoRow label="Downloaded" value={formatBytes(metrics.totalBytesDownloaded)} />
            <InfoRow label="Requests" value={String(metrics.totalRequests)} />
            <InfoRow label="Hit Rate" value={`${(metrics.hitRate * 100).toFixed(1)}%`} />
            <InfoRow label="Bandwidth Saved" value={formatBytes(metrics.bandwidthSaved)} />
            <InfoRow label="Avg Cache Lat." value={`${metrics.avgCacheLatencyMs.toFixed(1)}ms`} />
            <InfoRow label="Avg Network Lat." value={`${metrics.avgNetworkLatencyMs.toFixed(1)}ms`} />
            <InfoRow label="Failed" value={String(metrics.failedDownloads)} />
            <InfoRow label="Errors" value={String(metrics.totalErrors)} />
          </div>
        )}

        {/* Action buttons */}
        <div className="btn-row">
          <IonButton expand="block" color="primary" onClick={enqueueImages}>Images</IonButton>
          <IonButton expand="block" color="primary" onClick={enqueueVideo}>Video</IonButton>
          <IonButton expand="block" color="secondary" onClick={enqueueAll}>All</IonButton>
        </div>
        <div className="btn-row">
          <IonButton expand="block" color="warning" onClick={cancelAll}>Cancel All</IonButton>
          <IonButton expand="block" color="danger" onClick={clearAll}>Clear All</IonButton>
        </div>

        {/* Entry list */}
        <div className="section-title">Entries</div>
        {entries.length === 0 && (
          <p className="text-muted text-sm" style={{ textAlign: 'center', marginTop: 20 }}>
            No cache entries. Tap a button above to start downloads.
          </p>
        )}
        {entries.map((entry) => {
          const progress =
            entry.totalSize > 0
              ? (entry.cachedBytes / entry.totalSize) * 100
              : entry.complete
                ? 100
                : 0;
          const truncatedUrl = entry.url.length > 45 ? '...' + entry.url.slice(-42) : entry.url;

          return (
            <div key={entry.key} className="card">
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 4 }}>
                <span style={{ fontSize: 13, fontWeight: 600, color: '#fff', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1 }}>
                  {entry.key}
                </span>
                <div
                  style={{
                    width: 8,
                    height: 8,
                    borderRadius: 4,
                    marginLeft: 8,
                    background: entry.complete ? '#4caf50' : '#ff9800',
                  }}
                />
              </div>
              <div className="mono text-xs" style={{ color: '#555', marginBottom: 8 }}>
                {truncatedUrl}
              </div>

              {/* Progress bar */}
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 6 }}>
                <div style={{ flex: 1, height: 8, background: '#333', borderRadius: 4, overflow: 'hidden' }}>
                  <div
                    style={{
                      height: '100%',
                      width: `${Math.min(progress, 100)}%`,
                      background: entry.complete ? '#4caf50' : '#2196f3',
                      borderRadius: 4,
                    }}
                  />
                </div>
                <span className="mono text-muted text-sm" style={{ width: 36 }}>
                  {progress.toFixed(0)}%
                </span>
              </div>

              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <span className="text-muted text-xs">
                  {formatBytes(entry.cachedBytes)} / {formatBytes(entry.totalSize)}
                </span>
                {!entry.complete ? (
                  <span
                    style={{ background: 'rgba(233,69,96,0.2)', padding: '4px 10px', borderRadius: 6, fontSize: 11, color: '#e94560', fontWeight: 600, cursor: 'pointer' }}
                    onClick={() => MediaCache.cancelDownload({ cacheId, key: entry.key })}
                  >
                    Cancel
                  </span>
                ) : (
                  <span
                    style={{ background: 'rgba(136,136,136,0.2)', padding: '4px 10px', borderRadius: 6, fontSize: 11, color: '#888', fontWeight: 600, cursor: 'pointer' }}
                    onClick={() => MediaCache.invalidate({ cacheId, key: entry.key })}
                  >
                    Remove
                  </span>
                )}
              </div>
            </div>
          );
        })}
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

function StatPill({ label, value, color }: { label: string; value: number | string; color: string }) {
  return (
    <div style={{ border: `1px solid ${color}`, borderRadius: 10, padding: '8px 14px', textAlign: 'center', minWidth: 72 }}>
      <div style={{ fontSize: 18, fontWeight: 700, color }}>{value}</div>
      <div style={{ fontSize: 10, color: '#888', marginTop: 2 }}>{label}</div>
    </div>
  );
}

export default DownloadsPage;
