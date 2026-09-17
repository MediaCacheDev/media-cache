import React, { useState, useCallback } from 'react';
import {
  IonPage,
  IonHeader,
  IonToolbar,
  IonTitle,
  IonContent,
  IonButton,
  IonChip,
} from '@ionic/react';
import { MediaCache } from 'media-cache-capacitor';
import type { CacheStrategy, CachedMediaWire } from 'media-cache-capacitor';
import { useCacheId } from '../App';
import { DemoConfig } from '../config';

const STRATEGIES: CacheStrategy[] = [
  'cache-first',
  'network-first',
  'stale-while-revalidate',
  'cache-only',
  'network-only',
];

interface HistoryEntry {
  id: number;
  strategy: CacheStrategy;
  url: string;
  result?: CachedMediaWire;
  error?: string;
  elapsedMs: number;
}

function formatBytes(b: number): string {
  if (b < 1024) return `${b} B`;
  if (b < 1048576) return `${(b / 1024).toFixed(0)} KB`;
  return `${(b / 1048576).toFixed(1)} MB`;
}

const StrategiesPage: React.FC = () => {
  const cacheId = useCacheId();
  const [selected, setSelected] = useState<CacheStrategy>('cache-first');
  const [urlIndex, setUrlIndex] = useState(0);
  const [history, setHistory] = useState<HistoryEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [counter, setCounter] = useState(0);

  const currentUrl = DemoConfig.IMAGE_URLS[urlIndex];

  const doFetch = useCallback(async () => {
    setLoading(true);
    const start = Date.now();
    const id = counter;
    setCounter((c) => c + 1);

    try {
      const result = await MediaCache.get({
        cacheId,
        url: currentUrl,
        options: { strategy: selected },
      });
      const elapsedMs = Date.now() - start;
      // `null` is a SOFT miss only (e.g. an unresolvable seconds-range
      // window) - hard failures, including cache-only misses, reject with
      // the real native error and land in the catch below.
      setHistory((prev) => [
        result
          ? { id, strategy: selected, url: currentUrl, result, elapsedMs }
          : { id, strategy: selected, url: currentUrl, error: 'Soft miss (no result)', elapsedMs },
        ...prev,
      ]);
    } catch (e: any) {
      const elapsedMs = Date.now() - start;
      setHistory((prev) => [
        { id, strategy: selected, url: currentUrl, error: e?.message ?? 'Unknown error', elapsedMs },
        ...prev,
      ]);
    }
    setLoading(false);
  }, [cacheId, currentUrl, selected, counter]);

  const cycleUrl = useCallback(() => {
    setUrlIndex((i) => (i + 1) % DemoConfig.IMAGE_URLS.length);
  }, []);

  return (
    <IonPage>
      <IonHeader>
        <IonToolbar>
          <IonTitle>Strategies</IonTitle>
        </IonToolbar>
      </IonHeader>
      <IonContent className="ion-padding">
        <div className="section-title">Strategy</div>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 16 }}>
          {STRATEGIES.map((s) => (
            <IonChip
              key={s}
              color={selected === s ? 'danger' : 'medium'}
              onClick={() => setSelected(s)}
              style={{ fontFamily: 'monospace', fontSize: 12 }}
            >
              {s}
            </IonChip>
          ))}
        </div>

        <div className="section-title">URL</div>
        <div className="card" onClick={cycleUrl} style={{ cursor: 'pointer' }}>
          <div className="mono text-sm" style={{ color: '#ccc', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {currentUrl}
          </div>
          <div className="text-muted text-xs" style={{ marginTop: 4 }}>Tap to cycle</div>
        </div>

        <IonButton expand="block" color="primary" onClick={doFetch} disabled={loading} style={{ marginTop: 16 }}>
          {loading ? 'Fetching...' : 'Fetch'}
        </IonButton>

        {history.length > 0 && (
          <>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <div className="section-title">History</div>
              <span
                style={{ color: '#e94560', fontSize: 13, fontWeight: 600, cursor: 'pointer' }}
                onClick={() => setHistory([])}
              >
                Clear
              </span>
            </div>
            {history.map((entry) => (
              <div key={entry.id} className="card">
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
                  <span
                    style={{
                      background: entry.error ? '#e94560' : '#0f3460',
                      padding: '3px 8px',
                      borderRadius: 6,
                      fontSize: 11,
                      color: '#fff',
                      fontFamily: 'monospace',
                    }}
                  >
                    {entry.strategy}
                  </span>
                  <span className="mono text-muted text-sm">{entry.elapsedMs}ms</span>
                </div>
                {entry.result ? (
                  <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 4 }}>
                    <span className={entry.result.fromCache ? 'badge-cached' : 'badge-network'}>
                      {entry.result.fromCache ? 'Cache Hit' : 'Network'}
                    </span>
                    <span className="text-muted text-sm">{formatBytes(entry.result.sizeBytes)}</span>
                  </div>
                ) : (
                  <div style={{ fontSize: 12, color: '#e94560' }}>{entry.error}</div>
                )}
                <div className="mono text-xs" style={{ color: '#555', marginTop: 4, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {entry.url}
                </div>
              </div>
            ))}
          </>
        )}
      </IonContent>
    </IonPage>
  );
};

export default StrategiesPage;
