import { OPFSStorageAdapter, CacheApiStorageAdapter, IndexedDBStorageAdapter } from "media-cache/web";
import {
  registerMediaCacheSW,
  isServiceWorkerControlling,
  connectSignedUrlBridge,
} from "media-cache/sw-register";
import { MediaCache } from "media-cache/core";
import { RangeStore } from "../src/range-store.js";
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
import { createAdaptiveStream, detectAdaptiveFormat } from "media-cache/video";
// Real adaptive player libraries for component-level playback tests. Statically
// imported here (dev-only) because `createAdaptiveStream`'s lazy import uses a
// bare specifier the browser can't resolve outside a bundler - specs inject
// these via `hlsLib` / `dashLib`.
import Hls from "hls.js";
// dashjs ships CJS/UMD; depending on Vite's interop the callable module
// surface (MediaPlayer et al.) lands on the namespace itself or on `.default`.
import * as dashjsNs from "dashjs";
const dashjs = ((dashjsNs as { default?: unknown }).default ??
  dashjsNs) as typeof dashjsNs;
// State-management integration surface: our adapters + the REAL libraries
// (dev-only), so `state-adapters.spec.ts` can prove the wiring end-to-end in
// a browser - real cache, real network fetch, real state stores.
import { createCacheStore } from "../src/state-store.js";
import {
  createReduxBinding,
  createZustandSlice,
  createMobxBinding,
  mediaCacheReducer,
} from "../src/state-adapters.js";
import { createVuexPlugin, createPiniaCacheStore } from "../src/vue/state-adapters.js";
import { configureStore } from "@reduxjs/toolkit";
import { create as zustandCreate } from "zustand";
import { makeAutoObservable, runInAction, autorun, reaction } from "mobx";
import { createStore as vuexCreateStore } from "vuex";
import { createPinia, setActivePinia, defineStore } from "pinia";

declare global {
  interface Window {
    createAdapter: (dirName?: string) => OPFSStorageAdapter;
    createCacheApiAdapter: (cacheName?: string) => CacheApiStorageAdapter;
    MediaCache: new (config?: Record<string, any>) => any;
    registerTestSW: () => Promise<ServiceWorkerRegistration>;
    registerSW: (scriptUrl: string) => Promise<ServiceWorkerRegistration>;
    isServiceWorkerControlling: () => boolean;
    connectSignedUrlBridge: typeof connectSignedUrlBridge;
    seedRangeManifest: (
      dirName: string,
      cacheKey: string,
      meta: {
        totalSize?: number;
        contentType?: string;
        signedUrl?: string;
        signedUrlExpiresAt?: number;
        resolverScope?: "item" | "cache";
      },
    ) => Promise<void>;
    writeOPFSVideoFile: (
      cacheKey: string,
      data: ArrayBuffer,
      meta: { totalSize: number; contentType: string },
      dirName?: string,
    ) => Promise<void>;
    readOPFSFileSize: (cacheKey: string, dirName?: string) => Promise<number>;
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
    createAdaptiveStream: typeof createAdaptiveStream;
    detectAdaptiveFormat: typeof detectAdaptiveFormat;
    HlsLib: typeof Hls;
    dashjsLib: typeof dashjs;
    stateHarness: {
      createCacheStore: typeof createCacheStore;
      createReduxBinding: typeof createReduxBinding;
      createZustandSlice: typeof createZustandSlice;
      createMobxBinding: typeof createMobxBinding;
      mediaCacheReducer: typeof mediaCacheReducer;
      createVuexPlugin: typeof createVuexPlugin;
      createPiniaCacheStore: typeof createPiniaCacheStore;
      configureStore: typeof configureStore;
      zustandCreate: typeof zustandCreate;
      makeAutoObservable: typeof makeAutoObservable;
      runInAction: typeof runInAction;
      autorun: typeof autorun;
      reaction: typeof reaction;
      vuexCreateStore: typeof vuexCreateStore;
      createPinia: typeof createPinia;
      setActivePinia: typeof setActivePinia;
      defineStore: typeof defineStore;
    };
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
window.connectSignedUrlBridge = connectSignedUrlBridge;

/**
 * Seed a streaming `RangeStore` manifest (no body bytes) directly into an OPFS
 * directory the SW reads from. Lets SW-side signed-URL resolver tiers be tested
 * in isolation: the manifest carries `totalSize` (+ optional `resolverScope` /
 * persisted signed URL) but no cached ranges, so every range the SW serves is a
 * miss that forces a network fill through its resolver chain.
 */
window.seedRangeManifest = async (dirName, cacheKey, meta) => {
  const adapter = new OPFSStorageAdapter({ directoryName: dirName });
  const store = new RangeStore(adapter);
  await store.setMeta(cacheKey, {
    totalSize: meta.totalSize,
    contentType: meta.contentType ?? "video/mp4",
    signedUrl: meta.signedUrl,
    signedUrlExpiresAt: meta.signedUrlExpiresAt,
    resolverScope: meta.resolverScope,
  });
};

/**
 * Seed a streaming video into OPFS for SW Range serving tests.
 *
 * Writes the bytes through a `RangeStore` over the same `OPFSStorageAdapter`
 * the SW uses, so it lands in the unified range manifest (`key:rangemap`) the
 * SW now reads - `totalSize`/`contentType` via `setMeta`, coverage + fragments
 * via `writeRange`. This is exactly what `cache.stream()` registers, so the
 * SW's manifest-driven serving treats the seeded key as a streamed entry.
 */
window.writeOPFSVideoFile = async (
  cacheKey: string,
  data: ArrayBuffer,
  meta: { totalSize: number; contentType: string },
  dirName = "e2e-range-test",
) => {
  const adapter = new OPFSStorageAdapter({ directoryName: dirName });
  const store = new RangeStore(adapter);
  await store.writeRange(cacheKey, 0, data);
  await store.setMeta(cacheKey, {
    totalSize: meta.totalSize,
    contentType: meta.contentType,
  });
};

/**
 * Read current file size from OPFS (useful for verifying progressive writes).
 */
window.readOPFSFileSize = async (
  cacheKey: string,
  dirName = "e2e-range-test",
): Promise<number> => {
  const adapter = new OPFSStorageAdapter({ directoryName: dirName });
  return (await adapter.getSize(cacheKey)) ?? 0;
};

// The engine, with a Cache API adapter named after the cache, so a spec that
// passes only `name` still gets storage of its own. An explicit `storage` wins.
window.MediaCache = class extends MediaCache {
  constructor(config: Record<string, any> = {}) {
    super({ storage: new CacheApiStorageAdapter({ cacheName: config.name }), ...config });
  }
};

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
window.createAdaptiveStream = createAdaptiveStream;
window.detectAdaptiveFormat = detectAdaptiveFormat;
window.HlsLib = Hls;
window.dashjsLib = dashjs;
window.stateHarness = {
  createCacheStore,
  createReduxBinding,
  createZustandSlice,
  createMobxBinding,
  mediaCacheReducer,
  createVuexPlugin,
  createPiniaCacheStore,
  configureStore,
  zustandCreate,
  makeAutoObservable,
  runInAction,
  autorun,
  reaction,
  vuexCreateStore,
  createPinia,
  setActivePinia,
  defineStore,
};
window.HARNESS_READY = true;
