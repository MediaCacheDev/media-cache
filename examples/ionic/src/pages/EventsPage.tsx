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
import type { EventType } from 'media-cache-capacitor';
import { useCacheId } from '../App';
import { DemoConfig } from '../config';

const EVENT_TYPES: EventType[] = [
  'mediaRequested',
  'downloadStarted',
  'downloadProgress',
  'downloadCompleted',
  'downloadFailed',
  'downloadCancelled',
  'cacheHit',
  'cacheMiss',
  'cacheStored',
  'cacheEvicted',
  'cacheExpired',
  'cacheInvalidated',
  'cacheCleared',
  'error',
];

const EVENT_COLORS: Record<string, string> = {
  mediaRequested: '#2196f3',
  downloadStarted: '#03a9f4',
  downloadProgress: '#00bcd4',
  downloadCompleted: '#4caf50',
  downloadFailed: '#f44336',
  downloadCancelled: '#ff9800',
  cacheHit: '#8bc34a',
  cacheMiss: '#ff5722',
  cacheStored: '#4caf50',
  cacheEvicted: '#9c27b0',
  cacheExpired: '#795548',
  cacheInvalidated: '#607d8b',
  cacheCleared: '#e91e63',
  error: '#f44336',
};

interface EventEntry {
  id: number;
  type: string;
  key: string;
  sizeBytes: number;
  percent: number;
  timestamp: Date;
}

function formatTime(d: Date): string {
  return (
    d.getHours().toString().padStart(2, '0') +
    ':' +
    d.getMinutes().toString().padStart(2, '0') +
    ':' +
    d.getSeconds().toString().padStart(2, '0') +
    '.' +
    d.getMilliseconds().toString().padStart(3, '0')
  );
}

function formatBytes(b: number): string {
  if (b < 1024) return `${b} B`;
  if (b < 1048576) return `${(b / 1024).toFixed(0)} KB`;
  return `${(b / 1048576).toFixed(1)} MB`;
}

const EventsPage: React.FC = () => {
  const cacheId = useCacheId();
  const [events, setEvents] = useState<EventEntry[]>([]);
  const [listening, setListening] = useState(true);
  const scrollRef = useRef<HTMLDivElement>(null);
  const counterRef = useRef(0);
  const listenerIdsRef = useRef<string[]>([]);
  const pluginHandleRef = useRef<any>(null);

  const subscribe = useCallback(async () => {
    const ids: string[] = [];
    for (const eventType of EVENT_TYPES) {
      const { listenerId } = await MediaCache.on({ cacheId, eventType });
      ids.push(listenerId);
    }
    listenerIdsRef.current = ids;

    const handle = await (MediaCache as any).addListener('MediaCacheEvent', (data: any) => {
      if (data.cacheId !== cacheId) return;
      const id = counterRef.current++;
      setEvents((prev) => [
        ...prev.slice(-200),
        {
          id,
          type: data.type,
          key: data.key ?? '',
          sizeBytes: data.sizeBytes ?? 0,
          percent: data.percent ?? 0,
          timestamp: new Date(),
        },
      ]);
    });
    pluginHandleRef.current = handle;
  }, [cacheId]);

  const unsubscribe = useCallback(async () => {
    for (const listenerId of listenerIdsRef.current) {
      await MediaCache.removeCacheListener({ cacheId, listenerId }).catch(() => {});
    }
    listenerIdsRef.current = [];
    if (pluginHandleRef.current?.remove) {
      await pluginHandleRef.current.remove();
      pluginHandleRef.current = null;
    }
  }, [cacheId]);

  useEffect(() => {
    if (listening) {
      subscribe();
    }
    return () => {
      unsubscribe();
    };
  }, [listening, subscribe, unsubscribe]);

  useEffect(() => {
    scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight, behavior: 'smooth' });
  }, [events]);

  const toggleListening = useCallback(async () => {
    if (listening) {
      await unsubscribe();
    }
    setListening((l) => !l);
  }, [listening, unsubscribe]);

  const triggerSomeEvents = useCallback(async () => {
    const url = DemoConfig.IMAGE_URLS[Math.floor(Math.random() * DemoConfig.IMAGE_URLS.length)];
    try {
      await MediaCache.get({ cacheId, url });
    } catch {}
  }, [cacheId]);

  return (
    <IonPage>
      <IonHeader>
        <IonToolbar>
          <IonTitle>Events</IonTitle>
        </IonToolbar>
      </IonHeader>
      <IonContent>
        <div style={{ padding: 16, paddingBottom: 8, display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <div
              style={{
                width: 10,
                height: 10,
                borderRadius: 5,
                background: listening ? '#4caf50' : '#888',
              }}
            />
            <span style={{ fontSize: 16, fontWeight: 700, color: '#fff' }}>
              {listening ? 'Live' : 'Paused'}
            </span>
            <span className="text-muted text-sm">{events.length} events</span>
          </div>
          <div style={{ display: 'flex', gap: 6 }}>
            <IonButton size="small" color="primary" onClick={triggerSomeEvents}>
              Trigger
            </IonButton>
            <IonButton size="small" color="primary" onClick={toggleListening}>
              {listening ? 'Pause' : 'Resume'}
            </IonButton>
            <IonButton size="small" color="danger" onClick={() => setEvents([])}>
              Clear
            </IonButton>
          </div>
        </div>

        <div
          ref={scrollRef}
          style={{
            flex: 1,
            overflowY: 'auto',
            padding: '0 16px 20px',
            maxHeight: 'calc(100vh - 200px)',
          }}
        >
          {events.length === 0 && (
            <p className="text-muted text-sm" style={{ textAlign: 'center', marginTop: 40 }}>
              No events yet. Interact with other tabs to generate events.
            </p>
          )}
          {events.map((entry) => {
            const color = EVENT_COLORS[entry.type] ?? '#888';
            return (
              <div key={entry.id} style={{ display: 'flex', marginBottom: 6, alignItems: 'flex-start' }}>
                <div
                  style={{
                    width: 8,
                    height: 8,
                    borderRadius: 4,
                    marginTop: 5,
                    marginRight: 10,
                    background: color,
                    flexShrink: 0,
                  }}
                />
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <span className="mono" style={{ fontSize: 13, fontWeight: 600, color }}>
                      {entry.type}
                    </span>
                    <span className="mono text-xs" style={{ color: '#555' }}>
                      {formatTime(entry.timestamp)}
                    </span>
                  </div>
                  <div className="mono text-xs" style={{ color: '#888', marginTop: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {entry.key || '\u2014'}
                  </div>
                  {entry.sizeBytes > 0 && (
                    <div className="text-xs" style={{ color: '#666', marginTop: 1 }}>
                      {formatBytes(entry.sizeBytes)}
                      {entry.percent > 0 && ` \u00B7 ${entry.percent.toFixed(0)}%`}
                    </div>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </IonContent>
    </IonPage>
  );
};

export default EventsPage;
