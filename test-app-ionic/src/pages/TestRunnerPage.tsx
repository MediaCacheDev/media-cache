/**
 * TestRunner page for Maestro integration tests.
 *
 * Exposes cache operations via buttons. Each operation writes its result to
 * an element with testID="result" that Maestro can assert against.
 *
 * Result format: JSON string with { ok: boolean, data?: any, error?: string }.
 */
import React, { useCallback, useState } from 'react';
import {
  IonContent,
  IonHeader,
  IonPage,
  IonTitle,
  IonToolbar,
  IonButton,
  IonText,
} from '@ionic/react';
import { MediaCache } from 'capacitor-media-cache';
import { useCacheId } from '../App';

const TEST_URL_A = 'https://picsum.photos/200/200';
const TEST_URL_B = 'https://picsum.photos/300/300';
const TEST_URL_C = 'https://picsum.photos/400/400';

type Result = { ok: boolean; data?: unknown; error?: string };

const TestRunnerPage: React.FC = () => {
  const cacheId = useCacheId();
  const [result, setResult] = useState('');
  const [log, setLog] = useState<string[]>([]);

  const addLog = useCallback((msg: string) => {
    setLog((prev) => [...prev.slice(-20), msg]);
  }, []);

  const run = useCallback(
    async (label: string, fn: () => Promise<Result>) => {
      setResult('');
      addLog(`▶ ${label}`);
      try {
        const r = await fn();
        const s = JSON.stringify(r);
        setResult(s);
        addLog(`✓ ${label}: ${s.slice(0, 120)}`);
      } catch (err: any) {
        const s = JSON.stringify({ ok: false, error: err.message });
        setResult(s);
        addLog(`✗ ${label}: ${err.message}`);
      }
    },
    [addLog],
  );

  const ops = [
    {
      id: 'get-miss',
      label: 'get (miss)',
      fn: async (): Promise<Result> => {
        await MediaCache.clear({ cacheId });
        const r = await MediaCache.get({ cacheId, url: TEST_URL_A });
        return { ok: r !== null && !r.fromCache, data: { fromCache: r?.fromCache } };
      },
    },
    {
      id: 'get-hit',
      label: 'get (hit)',
      fn: async (): Promise<Result> => {
        await MediaCache.get({ cacheId, url: TEST_URL_A });
        const r = await MediaCache.get({ cacheId, url: TEST_URL_A });
        return { ok: r !== null && r.fromCache, data: { fromCache: r?.fromCache } };
      },
    },
    {
      id: 'has-true',
      label: 'has (true)',
      fn: async (): Promise<Result> => {
        await MediaCache.get({ cacheId, url: TEST_URL_A });
        const { value } = await MediaCache.has({ cacheId, key: TEST_URL_A });
        return { ok: value, data: { has: value } };
      },
    },
    {
      id: 'has-false',
      label: 'has (false)',
      fn: async (): Promise<Result> => {
        await MediaCache.clear({ cacheId });
        const { value } = await MediaCache.has({ cacheId, key: 'nonexistent' });
        return { ok: !value, data: { has: value } };
      },
    },
    {
      id: 'invalidate',
      label: 'invalidate',
      fn: async (): Promise<Result> => {
        await MediaCache.get({ cacheId, url: TEST_URL_A });
        await MediaCache.invalidate({ cacheId, key: TEST_URL_A });
        const { value } = await MediaCache.has({ cacheId, key: TEST_URL_A });
        return { ok: !value, data: { hasAfter: value } };
      },
    },
    {
      id: 'clear',
      label: 'clear',
      fn: async (): Promise<Result> => {
        await MediaCache.get({ cacheId, url: TEST_URL_A });
        await MediaCache.get({ cacheId, url: TEST_URL_B });
        await MediaCache.clear({ cacheId });
        const { entries } = await MediaCache.listAll({ cacheId });
        return { ok: entries.length === 0, data: { count: entries.length } };
      },
    },
    {
      id: 'stats',
      label: 'stats',
      fn: async (): Promise<Result> => {
        await MediaCache.clear({ cacheId });
        await MediaCache.get({ cacheId, url: TEST_URL_A });
        const s = await MediaCache.getStats({ cacheId });
        return { ok: s.entryCount >= 1, data: s };
      },
    },
    {
      id: 'metrics',
      label: 'metrics',
      fn: async (): Promise<Result> => {
        await MediaCache.clear({ cacheId });
        await MediaCache.resetMetrics({ cacheId });
        await MediaCache.get({ cacheId, url: TEST_URL_A });
        await MediaCache.get({ cacheId, url: TEST_URL_A });
        const m = await MediaCache.getMetrics({ cacheId });
        return {
          ok: m.totalRequests >= 2 && m.cacheHits >= 1,
          data: { totalRequests: m.totalRequests, cacheHits: m.cacheHits },
        };
      },
    },
    {
      id: 'list',
      label: 'list',
      fn: async (): Promise<Result> => {
        await MediaCache.clear({ cacheId });
        await MediaCache.get({ cacheId, url: TEST_URL_A });
        await MediaCache.get({ cacheId, url: TEST_URL_B });
        const { entries } = await MediaCache.listAll({ cacheId });
        return {
          ok: entries.length === 2,
          data: { count: entries.length },
        };
      },
    },
    {
      id: 'events',
      label: 'events',
      fn: async (): Promise<Result> => {
        await MediaCache.clear({ cacheId });
        const { listenerId } = await MediaCache.on({ cacheId, eventType: 'downloadCompleted' });
        await MediaCache.get({ cacheId, url: TEST_URL_A });
        await MediaCache.removeCacheListener({ cacheId, listenerId });
        return { ok: true, data: { listenerId } };
      },
    },
    {
      id: 'network-only',
      label: 'strategy: network-only',
      fn: async (): Promise<Result> => {
        await MediaCache.get({ cacheId, url: TEST_URL_A });
        const r = await MediaCache.get({
          cacheId,
          url: TEST_URL_A,
          options: { strategy: 'network-only' },
        });
        return { ok: r !== null && !r.fromCache, data: { fromCache: r?.fromCache } };
      },
    },
    {
      id: 'streaming',
      label: 'streaming session',
      fn: async (): Promise<Result> => {
        await MediaCache.clear({ cacheId });
        const { sessionId } = await MediaCache.createStreamingSession({
          cacheId,
          key: TEST_URL_A,
          url: TEST_URL_A,
        });
        await MediaCache.destroyStreamingSession({ cacheId, sessionId });
        return { ok: true, data: { sessionId } };
      },
    },
    {
      id: 'eviction',
      label: 'eviction',
      fn: async (): Promise<Result> => {
        const { cacheId: smallId } = await MediaCache.create({
          config: { name: 'eviction_test', maxSizeBytes: 50 * 1024 },
        });
        try {
          await MediaCache.get({ cacheId: smallId, url: TEST_URL_A });
          await MediaCache.get({ cacheId: smallId, url: TEST_URL_B });
          await MediaCache.get({ cacheId: smallId, url: TEST_URL_C });
          const s = await MediaCache.getStats({ cacheId: smallId });
          const maxSize = 50 * 1024;
          return {
            ok: s.totalSize <= maxSize,
            data: { totalSize: s.totalSize, maxSize },
          };
        } finally {
          await MediaCache.destroy({ cacheId: smallId });
        }
      },
    },
    {
      id: 'ttl-expire',
      label: 'TTL: ttl=0 expires',
      fn: async (): Promise<Result> => {
        await MediaCache.clear({ cacheId });
        await MediaCache.get({ cacheId, url: TEST_URL_A, options: { ttl: 0 } });
        const r2 = await MediaCache.get({ cacheId, url: TEST_URL_A });
        return { ok: r2 !== null && !r2.fromCache, data: { fromCache: r2?.fromCache } };
      },
    },
    {
      id: 'network-first',
      label: 'strategy: network-first',
      fn: async (): Promise<Result> => {
        await MediaCache.clear({ cacheId });
        await MediaCache.get({ cacheId, url: TEST_URL_A });
        const r = await MediaCache.get({
          cacheId,
          url: TEST_URL_A,
          options: { strategy: 'network-first' },
        });
        const { value } = await MediaCache.has({ cacheId, key: TEST_URL_A });
        return { ok: value, data: { fromCache: r?.fromCache, hasEntry: value } };
      },
    },
    {
      id: 'cache-only',
      label: 'strategy: cache-only',
      fn: async (): Promise<Result> => {
        await MediaCache.clear({ cacheId });
        await MediaCache.get({ cacheId, url: TEST_URL_A });
        const r = await MediaCache.get({
          cacheId,
          url: TEST_URL_A,
          options: { strategy: 'cache-only' },
        });
        return { ok: r !== null && r.fromCache, data: { fromCache: r?.fromCache } };
      },
    },
    {
      id: 'swr',
      label: 'strategy: SWR',
      fn: async (): Promise<Result> => {
        await MediaCache.clear({ cacheId });
        await MediaCache.get({ cacheId, url: TEST_URL_A, options: { ttl: 0 } });
        const r = await MediaCache.get({
          cacheId,
          url: TEST_URL_A,
          options: { strategy: 'stale-while-revalidate' },
        });
        return { ok: r !== null && r.fromCache, data: { fromCache: r?.fromCache } };
      },
    },
    {
      id: 'swr-updates-cache',
      label: 'SWR: revalidation updates cache',
      fn: async (): Promise<Result> => {
        await MediaCache.clear({ cacheId });
        const r0 = await MediaCache.get({ cacheId, url: TEST_URL_A, options: { ttl: 0 } });
        const initialSize = r0?.sizeBytes ?? 0;
        const r1 = await MediaCache.get({
          cacheId,
          url: TEST_URL_A,
          options: { strategy: 'stale-while-revalidate' },
        });
        if (!r1?.fromCache) return { ok: false, error: 'SWR did not return stale' };
        if (r1.sizeBytes !== initialSize) return { ok: false, error: `SWR stale size mismatch: ${r1.sizeBytes} vs ${initialSize}` };
        await new Promise(res => setTimeout(res, 2000));
        const r2 = await MediaCache.get({ cacheId, url: TEST_URL_A });
        const sizeOk = (r2?.sizeBytes ?? 0) > 0 && r2?.sizeBytes === initialSize;
        return {
          ok: r2 !== null && r2.fromCache && sizeOk,
          data: { swrFromCache: r1.fromCache, afterRevalidation: r2?.fromCache, initialSize, afterSize: r2?.sizeBytes },
        };
      },
    },
    {
      id: 'invalidate-by-tag',
      label: 'invalidateByTag',
      fn: async (): Promise<Result> => {
        await MediaCache.clear({ cacheId });
        await MediaCache.get({ cacheId, url: TEST_URL_A, options: { tags: ['group-a'] } });
        await MediaCache.get({ cacheId, url: TEST_URL_B, options: { tags: ['group-a'] } });
        await MediaCache.get({ cacheId, url: TEST_URL_C, options: { tags: ['group-b'] } });
        const { removedCount } = await MediaCache.invalidateByTag({ cacheId, tag: 'group-a' });
        const { entries } = await MediaCache.listAll({ cacheId });
        return { ok: entries.length === 1, data: { removedCount, remaining: entries.length } };
      },
    },
    {
      id: 'sync',
      label: 'sync',
      fn: async (): Promise<Result> => {
        await MediaCache.clear({ cacheId });
        await MediaCache.get({ cacheId, url: TEST_URL_A });
        const syncResult = await MediaCache.sync({ cacheId });
        return { ok: true, data: syncResult };
      },
    },
    {
      id: 'pin-unpin',
      label: 'pin/unpin',
      fn: async (): Promise<Result> => {
        await MediaCache.clear({ cacheId });
        await MediaCache.get({ cacheId, url: TEST_URL_A });
        await MediaCache.pin({ cacheId, key: TEST_URL_A });
        const entryPinned = await MediaCache.getEntry({ cacheId, key: TEST_URL_A });
        await MediaCache.unpin({ cacheId, key: TEST_URL_A });
        const entryUnpinned = await MediaCache.getEntry({ cacheId, key: TEST_URL_A });
        return {
          ok: entryPinned?.pinned === true && entryUnpinned?.pinned === false,
          data: { pinned: entryPinned?.pinned, unpinned: entryUnpinned?.pinned },
        };
      },
    },
  ];

  return (
    <IonPage>
      <IonHeader>
        <IonToolbar>
          <IonTitle>Test Runner</IonTitle>
        </IonToolbar>
      </IonHeader>
      <IonContent className="ion-padding">
        {result ? (
          <IonButton
            data-testid="status"
            fill="outline"
            color={result.includes('"ok":true') ? 'success' : 'danger'}
            disabled
            size="small"
          >
            {result.includes('"ok":true') ? 'RESULT OK' : 'RESULT FAIL'}
          </IonButton>
        ) : null}
        <pre
          data-testid="result"
          style={{
            color: '#0f0',
            fontFamily: 'monospace',
            fontSize: 12,
            minHeight: 40,
            whiteSpace: 'pre-wrap',
          }}
        >
          {result}
        </pre>

        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
          {ops.map((op) => (
            <IonButton
              key={op.id}
              data-testid={`btn-${op.id}`}
              size="small"
              onClick={() => run(op.label, op.fn)}
            >
              {op.label}
            </IonButton>
          ))}
        </div>

        <div style={{ marginTop: 16 }}>
          {log.map((line, i) => (
            <IonText key={i} color="medium">
              <p style={{ fontSize: 11, margin: 2, fontFamily: 'monospace' }}>{line}</p>
            </IonText>
          ))}
        </div>
      </IonContent>
    </IonPage>
  );
};

export default TestRunnerPage;
