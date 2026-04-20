import { OPFSStorageAdapter, CacheApiStorageAdapter, IndexedDBStorageAdapter } from "media-cache/web";
import {
  registerMediaCacheSW,
  isServiceWorkerControlling,
} from "media-cache/sw-register";
import { keyToFilename } from "media-cache/sw";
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
 * The SW reads from the same directory and filename.
 */
window.writeOPFSVideoFile = async (
  key: string,
  data: ArrayBuffer,
  meta: { totalSize: number; contentType: string },
  dirName = "e2e-range-test",
) => {
  const root = await navigator.storage.getDirectory();
  const dir = await root.getDirectoryHandle(dirName, { create: true });
  const filename = keyToFilename(key);

  // Write the video data
  const fileHandle = await dir.getFileHandle(filename, { create: true });
  const writable = await fileHandle.createWritable();
  await writable.write(data);
  await writable.close();

  // Write the .meta sidecar
  const metaHandle = await dir.getFileHandle(filename + ".meta", {
    create: true,
  });
  const metaWritable = await metaHandle.createWritable();
  await metaWritable.write(JSON.stringify(meta));
  await metaWritable.close();
};

/**
 * Read current file size from OPFS (useful for verifying progressive writes).
 */
window.readOPFSFileSize = async (
  key: string,
  dirName = "e2e-range-test",
): Promise<number> => {
  const root = await navigator.storage.getDirectory();
  const dir = await root.getDirectoryHandle(dirName);
  const handle = await dir.getFileHandle(keyToFilename(key));
  const file = await handle.getFile();
  return file.size;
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
