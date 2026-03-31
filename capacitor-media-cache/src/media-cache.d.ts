declare module 'media-cache' {
  export function createMediaCache(config: any): any;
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
}

declare module 'media-cache/video' {
  export function createVideoSession(url: string, config: {
    storage: any;
    fetcher?: any;
    mimeType: string;
    cacheKey?: string;
    chunkSize?: number;
    feedInterval?: number;
    cacheInterval?: number;
    initialChunkSize?: number;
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
