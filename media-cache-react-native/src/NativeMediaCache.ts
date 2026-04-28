import type { TurboModule } from 'react-native';
import { TurboModuleRegistry } from 'react-native';

/**
 * TurboModule codegen spec for MediaCacheNative.
 *
 * Codegen limitations: only plain Object can cross the boundary —
 * typed interfaces (CacheStats, etc.) are represented as Object here
 * and cast on the TS wrapper side.
 */
export interface Spec extends TurboModule {
  // Lifecycle
  create(config: Object): Promise<number>;
  destroy(instanceId: number): Promise<void>;

  /**
   * Installs `globalThis.__mc_readBytes(path: string): ArrayBuffer` — a
   * synchronous JSI host function used by `CachedMedia.data()/.text()/.json()`
   * to skip RN's networking layer on body reads. Returns `true` iff the
   * binding is now live; `false` means JS will fall back to `fetch(src)`.
   *
   * Idempotent. Synchronous (declared as a blocking sync TurboModule method)
   * so JS can immediately observe the global on return.
   */
  installJSI(): boolean;

  // Main API
  get(instanceId: number, url: string, options: Object): Promise<Object>;
  has(instanceId: number, key: string): Promise<boolean>;
  invalidate(instanceId: number, key: string): Promise<void>;
  pin(instanceId: number, key: string): Promise<void>;
  unpin(instanceId: number, key: string): Promise<void>;
  invalidateByTag(instanceId: number, tag: string): Promise<number>;
  clear(instanceId: number): Promise<void>;
  stats(instanceId: number): Promise<Object>;
  metrics(instanceId: number): Promise<Object>;
  resetMetrics(instanceId: number): Promise<void>;
  listAll(instanceId: number): Promise<Object[]>;
  getEntry(instanceId: number, key: string): Promise<Object | null>;
  listChunks(instanceId: number, key: string): Promise<Object[]>;
  setEvictionGranularity(instanceId: number, key: string, granularity: string): Promise<void>;
  sync(instanceId: number, removeOrphans: boolean): Promise<Object>;
  cancelDownload(instanceId: number, key: string): Promise<void>;
  cancelAllDownloads(instanceId: number): Promise<void>;
  createVideoSource(instanceId: number, key: string, url: string): Promise<Object>;
  on(instanceId: number, eventType: number): Promise<number>;
  removeListener(instanceId: number, id: number): void;

  // Streaming
  createStreamingSession(instanceId: number, key: string, url: string, downloadMode: number, cacheStrategy: number): Promise<number>;
  destroyStreamingSession(instanceId: number, sessionId: number): Promise<void>;
  getBufferedRanges(instanceId: number, key: string): Promise<Object[]>;
  getTotalSize(instanceId: number, key: string): Promise<number>;
  requestRange(instanceId: number, sessionId: number, start: number, end: number): void;
  sessionPlayerIdle(instanceId: number, sessionId: number): void;

  // RN event emitter support
  addListener(eventName: string): void;
  removeListeners(count: number): void;
}

export default TurboModuleRegistry.getEnforcing<Spec>('MediaCacheNative');
