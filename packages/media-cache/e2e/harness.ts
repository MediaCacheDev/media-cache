import { OPFSStorageAdapter, CacheApiStorageAdapter } from "media-cache/web";
import {
  registerMediaCacheSW,
  isServiceWorkerControlling,
} from "media-cache/sw-register";

declare global {
  interface Window {
    createAdapter: (dirName?: string) => OPFSStorageAdapter;
    createCacheApiAdapter: (cacheName?: string) => CacheApiStorageAdapter;
    registerTestSW: () => Promise<ServiceWorkerRegistration>;
    isServiceWorkerControlling: () => boolean;
    OPFSStorageAdapter: typeof OPFSStorageAdapter;
    CacheApiStorageAdapter: typeof CacheApiStorageAdapter;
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

window.isServiceWorkerControlling = isServiceWorkerControlling;

window.OPFSStorageAdapter = OPFSStorageAdapter;
window.CacheApiStorageAdapter = CacheApiStorageAdapter;
window.HARNESS_READY = true;
