import { vi } from "vitest";

const mockNm: Record<string, any> = {
  create: vi.fn().mockResolvedValue(42),
  destroy: vi.fn(),
  get: vi.fn().mockResolvedValue({ uri: "/cached/v.mp4", fromCache: true, sizeBytes: 2048, cacheKey: "v.mp4" }),
  has: vi.fn().mockResolvedValue(true),
  invalidate: vi.fn(),
  pin: vi.fn().mockResolvedValue(undefined),
  unpin: vi.fn().mockResolvedValue(undefined),
  invalidateMany: vi.fn().mockResolvedValue(2),
  invalidateByTag: vi.fn().mockResolvedValue(5),
  revalidate: vi.fn().mockResolvedValue({ status: "not-modified", cacheKey: "test-key" }),
  clear: vi.fn(),
  stats: vi.fn().mockResolvedValue({ totalSizeBytes: 5000, maxSizeBytes: 100000, entryCount: 10, usagePercent: 5, activeDownloads: 1, queuedDownloads: 0 }),
  metrics: vi.fn().mockResolvedValue({
    totalRequests: 100, cacheHits: 80, cacheMisses: 20, hitRate: 0.8,
    totalBytesDownloaded: 50000, totalBytesServedFromCache: 200000,
    bandwidthSaved: 150000, bandwidthSavedPercent: 75,
    avgCacheLatencyMs: 2, avgNetworkLatencyMs: 120,
    totalErrors: 0, totalRetries: 0, failedDownloads: 0,
    activeDownloads: 1, queuedDownloads: 0, completedDownloads: 99,
  }),
  resetMetrics: vi.fn(),
  listAll: vi.fn().mockResolvedValue([
    { cacheKey: "k1", url: "https://cdn.test/1.mp4", totalSize: 1000, cachedBytes: 1000, complete: true, createdAt: 100, lastAccessedAt: 200, expiresAt: 0 },
  ]),
  getEntry: vi.fn().mockResolvedValue({
    cacheKey: "k1", url: "https://cdn.test/1.mp4", totalSize: 1000, cachedBytes: 1000, complete: true, createdAt: 100, lastAccessedAt: 200, expiresAt: 0,
  }),
  getEntrySync: vi.fn(() => "null"),
  // Bridge fallback for `cache.put(url, bytes, opts)` - receives bytes
  // as a base64 string. Resolves with the entry key the JS layer
  // computed for the URL/cacheKey. Tests assert on the args passed.
  put: vi.fn().mockResolvedValue("https://cdn.test/put.bin"),
  putFromPath: vi.fn().mockResolvedValue("https://cdn.test/putfromfile.bin"),
  // Synchronous blocking-sync TurboModule method on the real native
  // side - vitest defaults it to `true` so the JSI-write dispatch
  // tests below can prime the install state without needing a real
  // C++ host fn registration. Per-test code can override this.
  installJSI: vi.fn(() => true),
  readBytes: vi.fn(),
  readHeldBody: vi.fn(),
  releaseHeldBodies: vi.fn(),
  releaseHeldBody: vi.fn(),
  listChunks: vi.fn().mockResolvedValue([]),
  setVideoEvictionMode: vi.fn().mockResolvedValue(true),
  sync: vi.fn().mockResolvedValue({ orphanedEntries: 1, orphanedFiles: 2, removedFiles: 2 }),
  cancelDownload: vi.fn().mockResolvedValue(undefined),
  cancelDownloadRequest: vi.fn().mockResolvedValue(undefined),
  cancelAllDownloads: vi.fn(),
  createVideoSource: vi.fn().mockResolvedValue({ uri: "file:///cached/v.mp4" }),
  on: vi.fn().mockResolvedValue(1),
  onForCacheKey: vi.fn().mockResolvedValue(1),
  removeListener: vi.fn(),
  createStreamingSession: vi.fn().mockResolvedValue(99),
  createStreamingSessionWithOptions: vi.fn().mockResolvedValue(99),
  destroyStreamingSession: vi.fn(),
  getBufferedRanges: vi.fn().mockResolvedValue([{ start: 0, end: 4096 }]),
  getTotalSize: vi.fn().mockResolvedValue(65536),
  requestRange: vi.fn(),
  sessionPlayerIdle: vi.fn(),
  // Byte-range read + composite members - base64 bridge fallbacks. Default
  // to "present" base64 payloads; per-test code overrides as needed.
  readRange: vi.fn().mockResolvedValue(Buffer.from([0xaa, 0xbb]).toString("base64")),
  registerRangeDataSource: vi.fn().mockResolvedValue(true),
  unregisterRangeDataSource: vi.fn().mockResolvedValue(undefined),
  compositeWriteMember: vi.fn().mockResolvedValue(undefined),
  compositeReadMember: vi.fn().mockResolvedValue(Buffer.from([0xcc, 0xdd]).toString("base64")),
  compositeHasMember: vi.fn().mockResolvedValue(true),
  compositeListMembers: vi.fn().mockResolvedValue([
    { id: "seg-0", offset: 0, length: 2, present: true },
  ]),
  compositeEvictMember: vi.fn().mockResolvedValue(undefined),
  // Feed-style video prefetch + explicit-window adaptive warm.
  prefetchStream: vi.fn().mockResolvedValue(undefined),
  warmVideoSection: vi.fn().mockResolvedValue({ membersWarmed: 4, membersFailed: 0 }),
  // Per-video member store (stateful native handle).
  createVideoMemberStore: vi.fn().mockResolvedValue(7),
  destroyVideoMemberStore: vi.fn().mockResolvedValue(undefined),
  videoMemberNote: vi.fn().mockResolvedValue(undefined),
  videoMemberParentCacheKey: vi.fn().mockResolvedValue("master.m3u8"),
  videoMemberMemberId: vi.fn().mockResolvedValue("seg-1.ts"),
  videoMemberRead: vi.fn().mockResolvedValue(Buffer.from([0x01, 0x02]).toString("base64")),
  videoMemberWrite: vi.fn().mockResolvedValue(undefined),
  videoMemberFetchThrough: vi.fn().mockResolvedValue(Buffer.from([0x03, 0x04, 0x05]).toString("base64")),
  videoMemberSignUrl: vi.fn().mockResolvedValue("https://signed.test/seg-1.ts?sig=abc"),
  videoMemberInvalidateSignedUrl: vi.fn().mockResolvedValue(undefined),
  resolveSignedUrlReply: vi.fn(),
  resolveSignedUrlReplyError: vi.fn(),
  addListener: vi.fn(),
  removeListeners: vi.fn(),
};

export const NativeModules = { MediaCacheNative: mockNm };
export const TurboModuleRegistry = {
  get: vi.fn(() => null),
  getEnforcing: vi.fn(() => mockNm),
};

// Controllable event-emitter mock: registers listeners in a module-level
// registry so tests can drive native→JS events (e.g. the signed-URL resolver
// round-trip) via `__emitNativeEvent(name, payload)`.
type EmitterListener = (payload: any) => void;
const eventListeners: Record<string, Set<EmitterListener>> = {};

export const NativeEventEmitter = vi.fn().mockImplementation(() => ({
  addListener: vi.fn((name: string, cb: EmitterListener) => {
    (eventListeners[name] ??= new Set()).add(cb);
    return {
      remove: vi.fn(() => {
        eventListeners[name]?.delete(cb);
      }),
    };
  }),
}));

/** Test helper: dispatch a native event to all registered listeners. */
export function __emitNativeEvent(name: string, payload: any): void {
  for (const cb of eventListeners[name] ?? []) cb(payload);
}

/** Test helper: number of live listeners for an event (leak assertions). */
export function __nativeListenerCount(name: string): number {
  return eventListeners[name]?.size ?? 0;
}

/** Test helper: drop all registered listeners (call between tests for isolation). */
export function __resetNativeEvents(): void {
  for (const cacheKey of Object.keys(eventListeners)) delete eventListeners[cacheKey];
}

// Minimal RN view surface so files that re-export CachedVideo (e.g.
// `index.web.ts` for the web stub tests) don't crash at module-eval
// time on `StyleSheet.create(...)` / `requireNativeComponent(...)`.
export const StyleSheet = {
  create: <T extends Record<string, unknown>>(styles: T): T => styles,
  flatten: (s: unknown): unknown => s,
  hairlineWidth: 1,
};
export const View = "View";
export const requireNativeComponent = vi.fn(() => "MockNativeComponent");
export const UIManager = {
  getViewManagerConfig: vi.fn(() => ({ Commands: {} })),
  dispatchViewManagerCommand: vi.fn(),
};
export const findNodeHandle = vi.fn(() => 1);
export const Platform = { OS: "ios" as "ios" | "android" | "web", select: <T,>(opts: { ios?: T; android?: T; web?: T; default?: T }) => opts.ios ?? opts.default };

export const __mockNm = mockNm;
