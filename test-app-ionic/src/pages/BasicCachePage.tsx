import React, { useState, useCallback } from 'react';
import {
  IonPage,
  IonHeader,
  IonToolbar,
  IonTitle,
  IonContent,
  IonButton,
  IonSpinner,
} from '@ionic/react';
import { MediaCache } from 'capacitor-media-cache';
import type { CachedMedia, CacheStats } from 'capacitor-media-cache';
import { useCacheId } from '../App';
import { DemoConfig } from '../config';

interface CacheItem {
  url: string;
  result?: CachedMedia;
  loading: boolean;
  elapsedMs?: number;
}

function formatBytes(b: number): string {
  if (b < 1024) return `${b} B`;
  if (b < 1048576) return `${(b / 1024).toFixed(0)} KB`;
  return `${(b / 1048576).toFixed(1)} MB`;
}

const BasicCachePage: React.FC = () => {
  const cacheId = useCacheId();
  const [items, setItems] = useState<CacheItem[]>(
    DemoConfig.IMAGE_URLS.map((url) => ({ url, loading: false })),
  );
  const [stats, setStats] = useState<CacheStats | null>(null);
  const [fetchingAll, setFetchingAll] = useState(false);

  const refreshStats = useCallback(async () => {
    const s = await MediaCache.getStats({ cacheId });
    setStats(s);
  }, [cacheId]);

  const fetchOne = useCallback(
    async (index: number) => {
      setItems((prev) =>
        prev.map((item, i) => (i === index ? { ...item, loading: true } : item)),
      );
      const start = Date.now();
      try {
        const result = await MediaCache.get({ cacheId, url: items[index].url });
        const elapsedMs = Date.now() - start;
        setItems((prev) =>
          prev.map((item, i) =>
            i === index ? { ...item, result, loading: false, elapsedMs } : item,
          ),
        );
      } catch {
        setItems((prev) =>
          prev.map((item, i) =>
            i === index ? { ...item, loading: false } : item,
          ),
        );
      }
      await refreshStats();
    },
    [cacheId, items, refreshStats],
  );

  const fetchAll = useCallback(async () => {
    setFetchingAll(true);
    for (let i = 0; i < items.length; i++) {
      await fetchOne(i);
    }
    setFetchingAll(false);
    await refreshStats();
  }, [items.length, fetchOne, refreshStats]);

  const clearCache = useCallback(async () => {
    await MediaCache.clear({ cacheId });
    setItems((prev) => prev.map((item) => ({ url: item.url, loading: false })));
    await refreshStats();
  }, [cacheId, refreshStats]);

  return (
    <IonPage>
      <IonHeader>
        <IonToolbar>
          <IonTitle>Cache</IonTitle>
        </IonToolbar>
      </IonHeader>
      <IonContent className="ion-padding">
        {/* Stats Card */}
        <div className="card">
          <div className="card-title">Cache Stats</div>
          {stats ? (
            <>
              <div style={{ display: 'flex', justifyContent: 'space-around', marginBottom: 12 }}>
                <StatBox label="Size" value={formatBytes(stats.totalSize)} />
                <StatBox label="Entries" value={String(stats.entryCount)} />
                <StatBox label="Usage" value={`${stats.usagePercent.toFixed(1)}%`} />
              </div>
              <div style={{ height: 6, background: '#333', borderRadius: 3, overflow: 'hidden' }}>
                <div
                  style={{
                    height: '100%',
                    width: `${Math.min(stats.usagePercent, 100)}%`,
                    background: '#4caf50',
                    borderRadius: 3,
                  }}
                />
              </div>
            </>
          ) : (
            <p className="text-muted text-sm">Tap Refresh to load stats</p>
          )}
        </div>

        {/* Item List */}
        {items.map((item, index) => {
          const truncatedUrl = item.url.length > 40 ? '...' + item.url.slice(-37) : item.url;
          return (
            <div
              key={item.url}
              className="card"
              onClick={() => fetchOne(index)}
              style={{ cursor: 'pointer', display: 'flex', alignItems: 'center', gap: 12 }}
            >
              <div style={{ flex: 1, minWidth: 0 }}>
                <div className="mono text-sm" style={{ color: '#ccc', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {truncatedUrl}
                </div>
                {item.result && (
                  <div style={{ display: 'flex', gap: 12, marginTop: 4 }}>
                    <span className="text-muted text-xs">{formatBytes(item.result.sizeBytes)}</span>
                    {item.elapsedMs !== undefined && (
                      <span className="text-muted text-xs">{item.elapsedMs}ms</span>
                    )}
                  </div>
                )}
              </div>
              <div>
                {item.loading ? (
                  <IonSpinner name="crescent" style={{ width: 20, height: 20 }} />
                ) : item.result ? (
                  <span className={item.result.fromCache ? 'badge-cached' : 'badge-network'}>
                    {item.result.fromCache ? 'Cached' : 'Network'}
                  </span>
                ) : (
                  <span className="text-muted text-sm">Tap</span>
                )}
              </div>
            </div>
          );
        })}

        {/* Actions */}
        <div className="btn-row" style={{ marginTop: 16 }}>
          <IonButton expand="block" color="primary" onClick={fetchAll} disabled={fetchingAll}>
            {fetchingAll ? <IonSpinner name="crescent" /> : 'Fetch All'}
          </IonButton>
          <IonButton expand="block" color="danger" onClick={clearCache}>
            Clear Cache
          </IonButton>
          <IonButton expand="block" color="medium" onClick={refreshStats}>
            Refresh
          </IonButton>
        </div>
      </IonContent>
    </IonPage>
  );
};

function StatBox({ label, value }: { label: string; value: string }) {
  return (
    <div style={{ textAlign: 'center' }}>
      <div style={{ fontSize: 20, fontWeight: 700, color: '#e94560' }}>{value}</div>
      <div style={{ fontSize: 11, color: '#888', marginTop: 2 }}>{label}</div>
    </div>
  );
}

export default BasicCachePage;
