/**
 * TestRunner screen for Detox integration tests.
 *
 * Exposes cache operations via buttons. Each operation writes its result to a
 * <Text testID="result"> element that Detox can assert against.
 *
 * Result format: JSON string with { ok: boolean, data?: any, error?: string }.
 */
import React, { useCallback, useRef, useState } from 'react';
import {
  ScrollView,
  Text,
  TouchableOpacity,
  View,
  StyleSheet,
  Platform,
} from 'react-native';
import { useCacheBackend } from 'media-cache/react-native';
import { createNativeBackend } from 'media-cache-react-native';

const TEST_URL_A = 'https://picsum.photos/200/200';
const TEST_URL_B = 'https://picsum.photos/300/300';
const TEST_URL_C = 'https://picsum.photos/400/400';

type Result = { ok: boolean; data?: unknown; error?: string };

function json(r: Result): string {
  return JSON.stringify(r);
}

export function TestRunnerScreen() {
  const backend = useCacheBackend();
  const [result, setResult] = useState<string>('');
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
        const s = json(r);
        setResult(s);
        addLog(`✓ ${label}: ${s.slice(0, 120)}`);
      } catch (err: any) {
        const s = json({ ok: false, error: err.message });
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
      fn: async () => {
        await backend.clear();
        const r = await backend.get(TEST_URL_A);
        return { ok: !r.fromCache, data: { fromCache: r.fromCache, sizeBytes: r.sizeBytes } };
      },
    },
    {
      id: 'get-hit',
      label: 'get (hit)',
      fn: async () => {
        await backend.get(TEST_URL_A);
        const r = await backend.get(TEST_URL_A);
        return { ok: r.fromCache, data: { fromCache: r.fromCache } };
      },
    },
    {
      id: 'has-true',
      label: 'has (true)',
      fn: async () => {
        await backend.get(TEST_URL_A);
        const v = await backend.has(TEST_URL_A);
        return { ok: v, data: { has: v } };
      },
    },
    {
      id: 'has-false',
      label: 'has (false)',
      fn: async () => {
        await backend.clear();
        const v = await backend.has('nonexistent-key');
        return { ok: !v, data: { has: v } };
      },
    },
    {
      id: 'invalidate',
      label: 'invalidate',
      fn: async () => {
        await backend.get(TEST_URL_A);
        await backend.invalidate(TEST_URL_A);
        const entry = await backend.getEntry(TEST_URL_A);
        return { ok: entry === null, data: { entryAfter: entry } };
      },
    },
    {
      id: 'clear',
      label: 'clear',
      fn: async () => {
        await backend.get(TEST_URL_A);
        await backend.get(TEST_URL_B);
        await backend.clear();
        const list = await backend.list();
        return { ok: list.length === 0, data: { count: list.length } };
      },
    },
    {
      id: 'stats',
      label: 'stats',
      fn: async () => {
        await backend.clear();
        await backend.get(TEST_URL_A);
        const s = await backend.stats();
        return { ok: s.entryCount >= 1, data: s };
      },
    },
    {
      id: 'metrics',
      label: 'metrics',
      fn: async () => {
        await backend.clear();
        await backend.get(TEST_URL_A);
        await backend.get(TEST_URL_A);
        const m = await backend.metrics();
        return {
          ok: m.totalRequests >= 2 && m.cacheHits >= 1,
          data: { totalRequests: m.totalRequests, cacheHits: m.cacheHits },
        };
      },
    },
    {
      id: 'events',
      label: 'events',
      fn: async () => {
        await backend.clear();
        const events: string[] = [];
        const unsub = backend.on('downloadCompleted', () => events.push('downloadCompleted'));
        await backend.get(TEST_URL_A);
        unsub();
        return { ok: events.length >= 1, data: { events } };
      },
    },
    {
      id: 'list',
      label: 'list',
      fn: async () => {
        await backend.clear();
        await backend.get(TEST_URL_A);
        await backend.get(TEST_URL_B);
        const list = await backend.list();
        return {
          ok: list.length === 2,
          data: { count: list.length, keys: list.map((e) => e.key) },
        };
      },
    },
    {
      id: 'network-only',
      label: 'strategy: network-only',
      fn: async () => {
        await backend.get(TEST_URL_A);
        const r = await backend.get(TEST_URL_A, { strategy: 'network-only' });
        return { ok: !r.fromCache, data: { fromCache: r.fromCache } };
      },
    },
    {
      id: 'get-entry',
      label: 'getEntry',
      fn: async () => {
        await backend.clear();
        await backend.get(TEST_URL_A);
        const entry = await backend.getEntry(TEST_URL_A);
        return {
          ok: entry !== null && entry.complete,
          data: entry ? { key: entry.key, complete: entry.complete, totalSize: entry.totalSize } : null,
        };
      },
    },
    {
      id: 'eviction',
      label: 'eviction',
      fn: async () => {
        const smallCache = await createNativeBackend({
          name: 'eviction_test',
          maxSizeBytes: 50 * 1024,
        });
        try {
          await smallCache.get(TEST_URL_A);
          await smallCache.get(TEST_URL_B);
          await smallCache.get(TEST_URL_C);
          const s = await smallCache.stats();
          const maxSize = 50 * 1024;
          return {
            ok: s.totalSize <= maxSize,
            data: { totalSize: s.totalSize, maxSize },
          };
        } finally {
          await smallCache.destroy();
        }
      },
    },
    {
      id: 'ttl-expire',
      label: 'TTL: ttl=0 expires',
      fn: async () => {
        await backend.clear();
        await backend.get(TEST_URL_A, { ttl: 0 });
        const r2 = await backend.get(TEST_URL_A);
        return { ok: !r2.fromCache, data: { fromCache: r2.fromCache } };
      },
    },
    {
      id: 'network-first',
      label: 'strategy: network-first',
      fn: async () => {
        await backend.clear();
        await backend.get(TEST_URL_A);
        const r = await backend.get(TEST_URL_A, { strategy: 'network-first' });
        const hasEntry = await backend.has(TEST_URL_A);
        return { ok: hasEntry, data: { fromCache: r.fromCache, hasEntry } };
      },
    },
    {
      id: 'cache-only',
      label: 'strategy: cache-only',
      fn: async () => {
        await backend.clear();
        await backend.get(TEST_URL_A);
        const r = await backend.get(TEST_URL_A, { strategy: 'cache-only' });
        return { ok: r.fromCache, data: { fromCache: r.fromCache } };
      },
    },
    {
      id: 'invalidate-by-tag',
      label: 'invalidateByTag',
      fn: async () => {
        await backend.clear();
        const mc = (backend as any).inner ?? backend;
        if (mc.get && mc.invalidateByTag) {
          await mc.get(TEST_URL_A, { tags: ['group-a'] });
          await mc.get(TEST_URL_B, { tags: ['group-a'] });
          await mc.get(TEST_URL_C, { tags: ['group-b'] });
          const removed = await mc.invalidateByTag('group-a');
          const list = await mc.listAll();
          return { ok: list.length === 1, data: { removed, remaining: list.length } };
        }
        return { ok: false, error: 'invalidateByTag not available' };
      },
    },
    {
      id: 'sync',
      label: 'sync',
      fn: async () => {
        const mc = (backend as any).inner ?? backend;
        if (mc.sync) {
          await mc.clear();
          await mc.get(TEST_URL_A);
          const syncResult = await mc.sync();
          return { ok: true, data: syncResult };
        }
        return { ok: false, error: 'sync not available' };
      },
    },
    {
      id: 'swr',
      label: 'strategy: SWR',
      fn: async () => {
        await backend.clear();
        await backend.get(TEST_URL_A, { ttl: 0 });
        const r = await backend.get(TEST_URL_A, { strategy: 'stale-while-revalidate' });
        return { ok: r.fromCache, data: { fromCache: r.fromCache } };
      },
    },
    {
      id: 'swr-updates-cache',
      label: 'SWR: revalidation updates cache',
      fn: async () => {
        await backend.clear();
        const r0 = await backend.get(TEST_URL_A, { ttl: 0 });
        const initialSize = r0.sizeBytes;
        const r1 = await backend.get(TEST_URL_A, { strategy: 'stale-while-revalidate' });
        if (!r1.fromCache) return { ok: false, error: 'SWR did not return stale' };
        if (r1.sizeBytes !== initialSize) return { ok: false, error: `SWR stale size mismatch: ${r1.sizeBytes} vs ${initialSize}` };
        await new Promise(res => setTimeout(res, 2000));
        const r2 = await backend.get(TEST_URL_A);
        const sizeOk = r2.sizeBytes > 0 && r2.sizeBytes === initialSize;
        return {
          ok: r2.fromCache && sizeOk,
          data: { swrFromCache: r1.fromCache, afterRevalidation: r2.fromCache, initialSize, afterSize: r2.sizeBytes },
        };
      },
    },
    {
      id: 'pin-unpin',
      label: 'pin/unpin',
      fn: async () => {
        const mc = (backend as any).inner ?? backend;
        if (mc.pin && mc.unpin) {
          await mc.clear();
          await mc.get(TEST_URL_A);
          await mc.pin(TEST_URL_A);
          const entryPinned = await mc.getEntry(TEST_URL_A);
          await mc.unpin(TEST_URL_A);
          const entryUnpinned = await mc.getEntry(TEST_URL_A);
          return {
            ok: entryPinned?.pinned === true && entryUnpinned?.pinned === false,
            data: { pinned: entryPinned?.pinned, unpinned: entryUnpinned?.pinned },
          };
        }
        return { ok: false, error: 'pin/unpin not available' };
      },
    },
  ];

  return (
    <ScrollView style={styles.container}>
      <Text testID="result" style={styles.result}>
        {result}
      </Text>

      <View style={styles.buttons}>
        {ops.map((op) => (
          <TouchableOpacity
            key={op.id}
            testID={`btn-${op.id}`}
            style={styles.btn}
            onPress={() => run(op.label, op.fn)}
          >
            <Text style={styles.btnText}>{op.label}</Text>
          </TouchableOpacity>
        ))}
      </View>

      <View style={styles.logContainer}>
        {log.map((line, i) => (
          <Text key={i} style={styles.logLine}>
            {line}
          </Text>
        ))}
      </View>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, padding: 16, backgroundColor: '#0a0a23' },
  result: {
    color: '#0f0',
    fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace',
    fontSize: 12,
    marginBottom: 12,
    minHeight: 40,
  },
  buttons: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  btn: {
    backgroundColor: '#1a1a4e',
    paddingVertical: 8,
    paddingHorizontal: 12,
    borderRadius: 6,
    borderWidth: 1,
    borderColor: '#333',
  },
  btnText: { color: '#e0e0e0', fontSize: 13 },
  logContainer: { marginTop: 16 },
  logLine: {
    color: '#888',
    fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace',
    fontSize: 11,
    lineHeight: 16,
  },
});
