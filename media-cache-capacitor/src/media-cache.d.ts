declare module 'media-cache' {
  export function createMediaCache(config: any): any;
  export class DecayEvictionPolicy {
    constructor(opts?: any);
  }
  /**
   * JS-core per-video member store — the same class that backs the hls.js /
   * dash.js / Shaka adapters. The Capacitor web plugin materialises one of
   * these for `createVideoMemberStore` so web reaches true parity with the
   * native (Android / iOS) control-plane. Loose `any` typing mirrors the rest
   * of this hand-written ambient surface.
   */
  export class VideoMemberStore {
    constructor(config: {
      cache: any;
      format?: 'hls' | 'dash';
      options?: any;
    });
    readonly parentKey: string | null;
    note(url: string, isManifest: boolean): void;
    memberId(url: string, range?: { start: number; end?: number }): string;
    read(url: string, range?: { start: number; end?: number }): Promise<ArrayBuffer | null>;
    write(
      url: string,
      data: ArrayBuffer,
      kind: string,
      range?: { start: number; end?: number },
    ): Promise<void>;
    fetchThrough(
      url: string,
      kind: string,
      opts?: { range?: { start: number; end?: number } },
    ): Promise<ArrayBuffer>;
    signUrl(url: string, forceRefresh?: boolean): Promise<string>;
    invalidateSignedUrl(url: string): void;
  }
  /**
   * Resolve the cache key for `(url, options)` using the JS core's
   * canonical resolver. Mirrors the public surface from
   * `packages/media-cache/src/cache-key.ts` — explicit `cacheKey`
   * wins, then `includeQueryString` precedence (per-call > config >
   * `true`). Used by the Capacitor web adapter so its
   * `resolveCacheKey` wire method matches the iOS / Android plugins
   * byte-for-byte.
   */
  export function resolveCacheKey(
    url: string,
    options?: { cacheKey?: string; includeQueryString?: boolean; method?: string },
    debugOrConfig?: boolean | { includeQueryString?: boolean },
  ): string;
}

declare module 'media-cache/web' {
  export class IndexedDBStorageAdapter {
    constructor(opts: { dbName: string });
    read(key: string): Promise<ArrayBuffer | null>;
    write(key: string, data: ArrayBuffer): Promise<void>;
    delete(key: string): Promise<void>;
    exists(key: string): Promise<boolean>;
    getSize(key: string): Promise<number | null>;
    listKeys(prefix?: string): Promise<string[]>;
    getTotalSize(): Promise<number>;
  }
  export class CacheApiStorageAdapter {
    constructor(opts?: { cacheName?: string; onQuotaExceeded?: () => Promise<void> });
    read(key: string): Promise<ArrayBuffer | null>;
    write(key: string, data: ArrayBuffer): Promise<void>;
    delete(key: string): Promise<void>;
    exists(key: string): Promise<boolean>;
    getSize(key: string): Promise<number | null>;
    listKeys(prefix?: string): Promise<string[]>;
    getTotalSize(): Promise<number>;
  }
  export class OPFSStorageAdapter {
    constructor(opts?: { directoryName?: string });
    read(key: string): Promise<ArrayBuffer | null>;
    write(key: string, data: ArrayBuffer): Promise<void>;
    delete(key: string): Promise<void>;
    exists(key: string): Promise<boolean>;
    getSize(key: string): Promise<number | null>;
    listKeys(prefix?: string): Promise<string[]>;
    getTotalSize(): Promise<number>;
  }
  export function requestPersistentStorage(): Promise<boolean>;
  export function getStorageEstimate(): Promise<StorageEstimate | null>;
}

declare module 'media-cache/sw-register' {
  export interface SWRegisterConfig {
    scope?: string;
    waitForControl?: boolean;
    type?: 'classic' | 'module';
  }
  export function registerMediaCacheSW(
    scriptUrl: string,
    config?: SWRegisterConfig,
  ): Promise<ServiceWorkerRegistration>;
  export function isServiceWorkerControlling(): boolean;
  export function resolveImageSrc(
    url: string,
    storage: { read(key: string): Promise<ArrayBuffer | null> },
    contentType?: string,
  ): Promise<{ src: string; isBlob: boolean }>;
  export function requestPersistentStorage(): Promise<boolean>;
  export function getStorageEstimate(): Promise<StorageEstimate | null>;
}

declare module 'media-cache/sw' {
  export interface SWRangeStorageConfig {
    adapter: () => any;
    urlPatterns?: (string | RegExp)[];
    resolveKey?: (url: string) => string;
  }
  export interface SWHandlerConfig {
    cacheName: string;
    urlPatterns?: (string | RegExp)[];
    resolveKey?: (url: string) => string;
    rangeStorage?: SWRangeStorageConfig;
  }
  export function createMediaCacheSWHandler(
    config: SWHandlerConfig,
  ): (event: FetchEvent) => void;
  export function keyToUrl(key: string): string;
  export function urlToKey(syntheticUrl: string): string;
}

declare module 'media-cache/video' {
  export function createVideoSession(url: string, config: {
    cache: any;
    fetcher?: any;
    mimeType: string;
    cacheKey?: string;
    chunkSize?: number;
    feedInterval?: number;
    cacheInterval?: number;
    prefetchBytes?: number;
    prefetchSeconds?: number;
    pauseOnPause?: boolean;
    teeCapacity?: number;
    teeSeconds?: number;
    teeBuffer?: any;
    strategy?: string;
  }): {
    attachTo(video: HTMLVideoElement): Promise<void>;
    startCaching(): void;
    stopCaching(): void;
    onSeek(timeMs: number): void;
    onPlay(): void;
    onPause(): void;
    destroy(): void;
    on(type: string, listener: (event: any) => void): () => void;
    readonly objectUrl: string | null;
    readonly caching: boolean;
    readonly attached: boolean;
    readonly phase: string;
    readonly session: any;
  };
}
