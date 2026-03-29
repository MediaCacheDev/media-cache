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
