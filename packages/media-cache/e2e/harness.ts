import { OPFSStorageAdapter, CacheApiStorageAdapter, IndexedDBStorageAdapter } from "media-cache/web";
import {
  registerMediaCacheSW,
  isServiceWorkerControlling,
} from "media-cache/sw-register";
import { createMediaCache } from "media-cache/core";
import { MemoryStorageAdapter } from "media-cache/memory";
import {
  parseHlsManifest,
  createHlsSession,
  createHlsCacheLoader,
} from "media-cache/hls";
import {
  parseDashMpd,
  createDashSession,
  attachDashCacheInterceptor,
} from "media-cache/dash";

declare global {
  interface Window {
    createAdapter: (dirName?: string) => OPFSStorageAdapter;
    createCacheApiAdapter: (cacheName?: string) => CacheApiStorageAdapter;
    createMediaCache: (config: Record<string, any>) => any;
    registerTestSW: () => Promise<ServiceWorkerRegistration>;
    registerSW: (scriptUrl: string) => Promise<ServiceWorkerRegistration>;
    isServiceWorkerControlling: () => boolean;
    writeOPFSVideoFile: (
      key: string,
      data: ArrayBuffer,
      meta: { totalSize: number; contentType: string },
      dirName?: string,
    ) => Promise<void>;
    readOPFSFileSize: (key: string, dirName?: string) => Promise<number>;
    OPFSStorageAdapter: typeof OPFSStorageAdapter;
    CacheApiStorageAdapter: typeof CacheApiStorageAdapter;
    IndexedDBStorageAdapter: typeof IndexedDBStorageAdapter;
    MemoryStorageAdapter: typeof MemoryStorageAdapter;
    parseHlsManifest: typeof parseHlsManifest;
    createHlsSession: typeof createHlsSession;
    createHlsCacheLoader: typeof createHlsCacheLoader;
    parseDashMpd: typeof parseDashMpd;
    createDashSession: typeof createDashSession;
    attachDashCacheInterceptor: typeof attachDashCacheInterceptor;
    HARNESS_READY: boolean;
  }
}

window.createAdapter = (dirName?: string) =>
  new OPFSStorageAdapter({ directoryName: dirName ?? `e2e-${Date.now()}` });

window.createCacheApiAdapter = (cacheName?: string) =>
  new CacheApiStorageAdapter({ cacheName: cacheName ?? `e2e-sw-test` });

window.registerTestSW = () =>
  registerMediaCacheSW("/test-sw.ts", {
    type: "module",
    waitForControl: true,
  });

window.registerSW = (scriptUrl: string) =>
  registerMediaCacheSW(scriptUrl, {
    type: "module",
    waitForControl: true,
  });

window.isServiceWorkerControlling = isServiceWorkerControlling;

/**
 * Write a video file + .meta sidecar to OPFS for Range serving tests.
 *
 * Delegates to `OPFSStorageAdapter` (default `mirror` layout) so the
 * SW handler — which now uses the unified layout from `cache-key.ts`
 * via `resolvePhysicalPath()` — finds and serves what we wrote here.
 * Pre-`fc7983d` this used a flat base64url filename; that scheme is
 * gone now and would silently desync from `OPFSStorageAdapter.read*`.
 */
window.writeOPFSVideoFile = async (
  key: string,
  data: ArrayBuffer,
  meta: { totalSize: number; contentType: string },
  dirName = "e2e-range-test",
) => {
  const adapter = new OPFSStorageAdapter({ directoryName: dirName });
  await adapter.write(key, data);
  await adapter.writeMeta(key, meta);
};

/**
 * Read current file size from OPFS (useful for verifying progressive writes).
 */
window.readOPFSFileSize = async (
  key: string,
  dirName = "e2e-range-test",
): Promise<number> => {
  const adapter = new OPFSStorageAdapter({ directoryName: dirName });
  return (await adapter.getSize(key)) ?? 0;
};

window.createMediaCache = (config) => createMediaCache({
  storage: new CacheApiStorageAdapter({ cacheName: config.name }),
  ...config,
});

window.OPFSStorageAdapter = OPFSStorageAdapter;
window.CacheApiStorageAdapter = CacheApiStorageAdapter;
window.IndexedDBStorageAdapter = IndexedDBStorageAdapter;
window.MemoryStorageAdapter = MemoryStorageAdapter;
window.parseHlsManifest = parseHlsManifest;
window.createHlsSession = createHlsSession;
window.createHlsCacheLoader = createHlsCacheLoader;
window.parseDashMpd = parseDashMpd;
window.createDashSession = createDashSession;
window.attachDashCacheInterceptor = attachDashCacheInterceptor;
window.HARNESS_READY = true;
