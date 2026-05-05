declare module 'media-cache' {
  export function createMediaCache(config: any): any;
  export class DecayEvictionPolicy {
    constructor(opts?: any);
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
    directoryName?: string;
    urlPatterns: (string | RegExp)[];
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
  export interface MsePlayerEvent {
    type: string;
    currentTime?: number;
    duration?: number;
    isPlaying?: boolean;
    error?: Error;
    phase?: string;
    cachedBytes?: number;
    totalSize?: number;
    percent?: number;
    ranges?: Array<{ start: number; end: number }>;
    timeMs?: number;
  }

  export interface MsePlayer {
    readonly video: HTMLVideoElement;
    readonly videoSession: any;
    readonly isMse: boolean;
    readonly playing: boolean;
    readonly totalSize: number;
    getBufferedRanges(): Promise<Array<{ start: number; end: number }>>;
    play(): Promise<void>;
    pause(): void;
    seek(timeMs: number): void;
    destroy(): void;
    on(listener: (event: MsePlayerEvent) => void): () => void;
    on(type: string, listener: (event: MsePlayerEvent) => void): () => void;
  }

  export function createMsePlayer(config: {
    url: string;
    cache: any;
    mimeType?: string;
    cacheKey?: string;
    strategy?: string;
    sessionConfig?: Record<string, any>;
  }): MsePlayer;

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
