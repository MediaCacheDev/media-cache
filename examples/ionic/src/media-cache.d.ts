declare module 'media-cache' {
  export class DecayEvictionPolicy {
    readonly type: 'decay';
    constructor(config?: {
      decayHalfLifeMs?: number;
      sizeWeight?: number;
      ageWeight?: number;
    });
    onAccess(entry: any, now: number): void;
    getEvictionCandidates(entries: any[]): any[];
  }

  export class LRUEvictionPolicy {
    readonly type: 'lru';
    onAccess(entry: any, now: number): void;
    getEvictionCandidates(entries: any[]): any[];
  }

  export class LFUEvictionPolicy {
    readonly type: 'lfu';
    onAccess(entry: any, now: number): void;
    getEvictionCandidates(entries: any[]): any[];
  }

  export class MediaCache {
    constructor(config?: any);
    static create(config?: any): MediaCache;
  }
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
    constructor(opts?: { cacheName?: string });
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
