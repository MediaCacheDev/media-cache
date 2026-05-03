import { vi } from "vitest";

const mockNm: Record<string, any> = {
  create: vi.fn().mockResolvedValue(42),
  destroy: vi.fn(),
  get: vi.fn().mockResolvedValue({ uri: "/cached/v.mp4", fromCache: true, sizeBytes: 2048, key: "v.mp4" }),
  has: vi.fn().mockResolvedValue(true),
  invalidate: vi.fn(),
  pin: vi.fn().mockResolvedValue(undefined),
  unpin: vi.fn().mockResolvedValue(undefined),
  invalidateByTag: vi.fn().mockResolvedValue(5),
  clear: vi.fn(),
  stats: vi.fn().mockResolvedValue({ totalSize: 5000, maxSize: 100000, entryCount: 10, usagePercent: 5, activeDownloads: 1, queuedDownloads: 0 }),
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
    { key: "k1", url: "https://cdn.test/1.mp4", totalSize: 1000, cachedBytes: 1000, complete: true, createdAt: 100, lastAccessedAt: 200, expiresAt: 0 },
  ]),
  getEntry: vi.fn().mockResolvedValue({
    key: "k1", url: "https://cdn.test/1.mp4", totalSize: 1000, cachedBytes: 1000, complete: true, createdAt: 100, lastAccessedAt: 200, expiresAt: 0,
  }),
  // Bridge fallback for `cache.put(url, bytes, opts)` — receives bytes
  // as a base64 string. Resolves with the entry key the JS layer
  // computed for the URL/cacheKey. Tests assert on the args passed.
  put: vi.fn().mockResolvedValue("https://cdn.test/put.bin"),
  putFromPath: vi.fn().mockResolvedValue("https://cdn.test/putfromfile.bin"),
  // Synchronous blocking-sync TurboModule method on the real native
  // side — vitest defaults it to `true` so the JSI-write dispatch
  // tests below can prime the install state without needing a real
  // C++ host fn registration. Per-test code can override this.
  installJSI: vi.fn(() => true),
  readBytes: vi.fn(),
  listChunks: vi.fn().mockResolvedValue([]),
  setEvictionGranularity: vi.fn().mockResolvedValue(undefined),
  sync: vi.fn().mockResolvedValue({ orphanedEntries: 1, orphanedFiles: 2, removedFiles: 2 }),
  cancelDownload: vi.fn(),
  cancelAllDownloads: vi.fn(),
  createVideoSource: vi.fn().mockResolvedValue({ uri: "file:///cached/v.mp4" }),
  on: vi.fn().mockResolvedValue(1),
  removeListener: vi.fn(),
  createStreamingSession: vi.fn().mockResolvedValue(99),
  destroyStreamingSession: vi.fn(),
  getBufferedRanges: vi.fn().mockResolvedValue([{ start: 0, end: 4096 }]),
  getTotalSize: vi.fn().mockResolvedValue(65536),
  requestRange: vi.fn(),
  sessionPlayerIdle: vi.fn(),
  addListener: vi.fn(),
  removeListeners: vi.fn(),
};

export const NativeModules = { MediaCacheNative: mockNm };
export const TurboModuleRegistry = {
  get: vi.fn(() => null),
  getEnforcing: vi.fn(() => mockNm),
};
export const NativeEventEmitter = vi.fn().mockImplementation(() => ({
  addListener: vi.fn(() => ({ remove: vi.fn() })),
}));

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
