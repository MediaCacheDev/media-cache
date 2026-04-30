import { useState, useCallback, useMemo } from "react";

// ─── Types ──────────────────────────────────────────────────────────────────

type SelectionMode = "one" | "many";

interface Choice {
  id: string;
  label: string;
  icon?: string;
  description?: string;
  isDefault?: boolean;
  packages?: string[];
  importLine?: string;
  configEntry?: string;
  interfaceCode?: string;
  setupCode?: string;
  nativeCode?: string;
  /** If true, the configEntry is dynamic and built from numbers state */
  dynamicConfig?: boolean;
}

interface FeatureSection {
  id: string;
  label: string;
  icon: string;
  mode: SelectionMode;
  description?: string;
  choices: Choice[];
  showWhen?: (ctx: ConfigContext) => boolean;
}

interface NumberOption {
  id: string;
  label: string;
  icon: string;
  value: number;
  min: number;
  max: number;
  step: number;
  unit?: string;
  showWhen?: (ctx: ConfigContext) => boolean;
}

interface ToggleOption {
  id: string;
  label: string;
  icon: string;
  description?: string;
  enabled: boolean;
  showWhen?: (ctx: ConfigContext) => boolean;
  children?: NumberOption[];
  /** If set, show this message when the feature is unavailable */
  disabledMessage?: string;
  disabledWhen?: (ctx: ConfigContext) => boolean;
}

interface ConfigContext {
  platform: string;
  targetPlatforms: string[];
  singleSelections: Record<string, string>;
  multiSelections: Record<string, string[]>;
  toggles: Record<string, boolean>;
  numbers: Record<string, number>;
}

// ─── Helpers ────────────────────────────────────────────────────────────────

function isJsCore(ctx: ConfigContext): boolean {
  const p = ctx.platform;
  if (["react", "vue", "angular", "svelte", "solid", "preact", "vanilla"].includes(p)) return true;
  if (["react-native", "flutter", "ionic"].includes(p) && ctx.targetPlatforms.includes("web")) return true;
  if (p === "react-native") {
    if (ctx.targetPlatforms.includes("ios") && ctx.singleSelections.iosBackend === "js") return true;
    if (ctx.targetPlatforms.includes("android") && ctx.singleSelections.androidBackend === "js") return true;
  }
  return false;
}

function isCppCore(ctx: ConfigContext): boolean {
  const p = ctx.platform;
  if (["ios", "android", "desktop-cpp"].includes(p)) return true;
  if (p === "react-native") {
    if (ctx.targetPlatforms.includes("ios") && ctx.singleSelections.iosBackend !== "js") return true;
    if (ctx.targetPlatforms.includes("android") && ctx.singleSelections.androidBackend !== "js") return true;
    return false;
  }
  if (["flutter", "ionic"].includes(p)) {
    return ctx.targetPlatforms.some((t) => t === "ios" || t === "android");
  }
  return false;
}

function isHybrid(ctx: ConfigContext): boolean {
  return ["react-native", "flutter", "ionic"].includes(ctx.platform);
}

function isWebOnly(ctx: ConfigContext): boolean {
  const p = ctx.platform;
  if (["react", "vue", "angular", "svelte", "solid", "preact", "vanilla"].includes(p)) return true;
  if (isHybrid(ctx) && ctx.targetPlatforms.length === 1 && ctx.targetPlatforms[0] === "web") return true;
  return false;
}

// ─── Platform Data ──────────────────────────────────────────────────────────

const PLATFORMS: { id: string; label: string; icon: string; group: string; description: string }[] = [
  { id: "react", label: "React", icon: "\u269B\uFE0F", group: "Web", description: "React 18+ with hooks" },
  { id: "vue", label: "Vue", icon: "\uD83D\uDFE2", group: "Web", description: "Vue 3 Composition API" },
  { id: "angular", label: "Angular", icon: "\uD83D\uDD34", group: "Web", description: "Angular services & DI" },
  { id: "svelte", label: "Svelte", icon: "\uD83D\uDD36", group: "Web", description: "Svelte stores" },
  { id: "solid", label: "Solid", icon: "\uD83D\uDD35", group: "Web", description: "Solid.js primitives" },
  { id: "preact", label: "Preact", icon: "\uD83D\uDC9C", group: "Web", description: "Preact hooks (3KB)" },
  { id: "vanilla", label: "Vanilla JS", icon: "\uD83D\uDFE1", group: "Web", description: "No framework, plain JS/TS" },
  { id: "react-native", label: "React Native", icon: "\uD83D\uDCF1", group: "Hybrid", description: "JS core on web, C++ on native" },
  { id: "flutter", label: "Flutter", icon: "\uD83E\uDC36", group: "Hybrid", description: "Dart \u2192 JS on web, C++ via channels" },
  { id: "ionic", label: "Ionic / Capacitor", icon: "\u26A1", group: "Hybrid", description: "Web + native bridge" },
  { id: "ios", label: "iOS (Swift)", icon: "\uD83C\uDF4F", group: "Native", description: "MediaCacheKit + AVPlayer" },
  { id: "android", label: "Android (Kotlin)", icon: "\uD83E\uDD16", group: "Native", description: "mediacache-android + ExoPlayer" },
  { id: "desktop-cpp", label: "Desktop C++", icon: "\uD83D\uDDA5\uFE0F", group: "Native", description: "libmediacache C++17" },
];

const PLATFORM_GROUPS = ["Web", "Hybrid", "Native"];

const HYBRID_TARGETS = [
  { id: "web", label: "Web", icon: "\uD83C\uDF10" },
  { id: "ios", label: "iOS", icon: "\uD83C\uDF4F" },
  { id: "android", label: "Android", icon: "\uD83E\uDD16" },
];

// ─── Feature Sections (JS Core) ─────────────────────────────────────────────

const JS_FEATURES: FeatureSection[] = [
  {
    id: "storage",
    label: "Storage Adapter",
    icon: "\uD83D\uDCBE",
    mode: "one",
    description: "Where cached data is persisted",
    choices: [
      { id: "indexeddb", label: "IndexedDB", icon: "\uD83D\uDDC4\uFE0F", isDefault: true, importLine: 'import { IndexedDBStorageAdapter } from "media-cache/web";', configEntry: 'storage: new IndexedDBStorageAdapter({ dbName: "my-cache" })', description: "Browser IndexedDB \u2014 large capacity, async" },
      { id: "cache-api", label: "Cache API", icon: "\uD83D\uDCBE", importLine: 'import { CacheApiStorageAdapter } from "media-cache/web";', configEntry: "storage: new CacheApiStorageAdapter()", description: "Service Worker Cache API" },
      { id: "memory", label: "Memory", icon: "\uD83E\uDDE0", importLine: 'import { MemoryStorageAdapter } from "media-cache";', configEntry: "storage: new MemoryStorageAdapter()", description: "In-memory only \u2014 fast, lost on refresh" },
      { id: "rnfs", label: "RNFS", icon: "\uD83D\uDCC1", packages: ["react-native-fs"], importLine: 'import { RNFSStorageAdapter } from "media-cache/react-native/adapters";', configEntry: 'storage: new RNFSStorageAdapter({ basePath: RNFS.CachesDirectoryPath + "/mediacache" })', description: "React Native FS" },
      { id: "expo-fs", label: "Expo FS", icon: "\uD83D\uDCC1", packages: ["expo-file-system"], importLine: 'import { ExpoFSStorageAdapter } from "media-cache/react-native/adapters";', configEntry: "storage: new ExpoFSStorageAdapter()", description: "Expo FileSystem" },
      { id: "node-fs", label: "Node FS", icon: "\uD83D\uDCC2", importLine: 'import { FileSystemStorageAdapter } from "media-cache/node";', configEntry: 'storage: new FileSystemStorageAdapter({ directory: "/tmp/cache" })', description: "Node.js filesystem" },
      {
        id: "custom-storage", label: "Custom", icon: "\uD83D\uDD27", configEntry: "storage: new MyStorageAdapter()",
        description: "Implement your own StorageAdapter interface",
        interfaceCode: `interface StorageAdapter {
  read(key: string): Promise<ArrayBuffer | null>;
  write(key: string, data: ArrayBuffer, meta?: { mime?: string }): Promise<void>;
  delete(key: string): Promise<void>;
  exists(key: string): Promise<boolean>;
  getSize(key: string): Promise<number | null>;
  listKeys(): Promise<string[]>;
  getTotalSize(): Promise<number>;
}

class MyStorageAdapter implements StorageAdapter {
  async read(key: string) { /* ... */ }
  async write(key: string, data: ArrayBuffer) { /* ... */ }
  async delete(key: string) { /* ... */ }
  async exists(key: string) { return false; }
  async getSize(key: string) { return null; }
  async listKeys() { return []; }
  async getTotalSize() { return 0; }
}`,
      },
    ],
  },
  {
    id: "eviction",
    label: "Eviction Policy",
    icon: "\uD83E\uDDF9",
    mode: "one",
    description: "How items are removed when storage is full",
    choices: [
      {
        id: "decay", label: "Decay", icon: "\uD83D\uDCC9", isDefault: true,
        description: "Time-weighted decay \u2014 balances recency, frequency, and size",
        importLine: 'import { DecayEvictionPolicy } from "media-cache";',
        dynamicConfig: true,
        configEntry: "evictionPolicy: new DecayEvictionPolicy({})",
      },
      { id: "lru", label: "LRU", icon: "\uD83D\uDD04", description: "Least Recently Used \u2014 evicts oldest-accessed first", importLine: 'import { LRUEvictionPolicy } from "media-cache";', configEntry: "evictionPolicy: new LRUEvictionPolicy()" },
      { id: "lfu", label: "LFU", icon: "\uD83D\uDCCA", description: "Least Frequently Used \u2014 evicts least-accessed first", importLine: 'import { LFUEvictionPolicy } from "media-cache";', configEntry: "evictionPolicy: new LFUEvictionPolicy()" },
      {
        id: "custom-eviction", label: "Custom", icon: "\uD83D\uDD27", description: "Implement your own eviction strategy",
        configEntry: "evictionPolicy: new MyEvictionPolicy()",
        interfaceCode: `interface EvictionPolicy {
  readonly name: string;
  shouldEvict(entry: CacheEntry, now: number): boolean;
  score(entry: CacheEntry, now: number): number;
  onAccess(entry: CacheEntry): void;
  onWrite(entry: CacheEntry): void;
}

class MyEvictionPolicy implements EvictionPolicy {
  readonly name = "my-policy";
  shouldEvict(entry, now) { /* ... */ return false; }
  score(entry, now) { /* lower = evict first */ return 0; }
  onAccess(entry) { /* update access metadata */ }
  onWrite(entry) { /* update write metadata */ }
}`,
      },
    ],
  },
  {
    id: "strategy",
    label: "Default Strategy",
    icon: "\uD83C\uDFAF",
    mode: "one",
    description: "Cache-vs-network policy applied to all requests by default",
    choices: [
      { id: "cache-first", label: "Cache First", icon: "\uD83D\uDCE6", isDefault: true, configEntry: 'defaultStrategy: "cache-first"', description: "Serve from cache, fall back to network" },
      { id: "network-first", label: "Network First", icon: "\uD83C\uDF10", configEntry: 'defaultStrategy: "network-first"', description: "Fetch from network, fall back to cache" },
      { id: "stale-while-revalidate", label: "Stale-While-Revalidate", icon: "\u267B\uFE0F", configEntry: 'defaultStrategy: "stale-while-revalidate"', description: "Serve stale from cache, revalidate in background" },
      { id: "cache-only", label: "Cache Only", icon: "\uD83D\uDD12", configEntry: 'defaultStrategy: "cache-only"', description: "Only serve from cache, error if missing" },
      { id: "network-only", label: "Network Only", icon: "\uD83D\uDCE1", configEntry: 'defaultStrategy: "network-only"', description: "Always fetch from network, don't cache" },
    ],
  },
  {
    id: "http",
    label: "HTTP Adapter",
    icon: "\uD83C\uDF10",
    mode: "one",
    description: "How network requests are made",
    choices: [
      { id: "fetch", label: "fetch (default)", icon: "\uD83C\uDF10", isDefault: true, description: "Built-in Fetch API \u2014 zero dependencies" },
      { id: "axios", label: "Axios", icon: "\uD83D\uDCE8", packages: ["axios"], configEntry: "request: axiosFetcher", description: "Axios HTTP client" },
      { id: "ky", label: "ky", icon: "\uD83E\uDD8A", packages: ["ky"], configEntry: "request: kyFetcher", description: "Tiny HTTP client by Sindre Sorhus" },
      { id: "got", label: "got", icon: "\uD83D\uDE80", packages: ["got"], configEntry: "request: gotFetcher", description: "Node.js HTTP client" },
      { id: "custom-http", label: "Custom", icon: "\uD83D\uDD27", configEntry: "request: myCustomFetcher", description: "Provide your own request function", interfaceCode: `type RequestFunction = (
  url: string,
  init?: { headers?: Record<string, string>; signal?: AbortSignal }
) => Promise<Response>;

const myCustomFetcher: RequestFunction = async (url, init) => {
  return fetch(url, init);
};` },
    ],
  },
  {
    id: "state",
    label: "State Management",
    icon: "\uD83D\uDD04",
    mode: "one",
    description: "Bind cache state to your app's state layer",
    choices: [
      { id: "none", label: "None", icon: "\u2796", isDefault: true, description: "No external state binding" },
      { id: "redux", label: "Redux", icon: "\uD83D\uDFE3", packages: ["redux"], importLine: 'import { createReduxBinding, mediaCacheReducer } from "media-cache";', setupCode: "// Add mediaCacheReducer to your Redux store\n// createReduxBinding(cache, store);", description: "Redux store binding" },
      { id: "zustand", label: "Zustand", icon: "\uD83D\uDC3B", packages: ["zustand"], importLine: 'import { createZustandSlice } from "media-cache";', setupCode: "const useCacheStore = createZustandSlice(cache);", description: "Zustand store slice" },
      { id: "mobx", label: "MobX", icon: "\uD83E\uDDEA", packages: ["mobx"], importLine: 'import { createMobxBinding } from "media-cache";', setupCode: "const cacheStore = createMobxBinding(cache);", description: "MobX observable binding" },
      { id: "cache-store", label: "CacheStore", icon: "\uD83D\uDCCA", importLine: 'import { createCacheStore } from "media-cache";', setupCode: "const store = createCacheStore(cache);\nstore.subscribe(() => console.log(store.getSnapshot()));", description: "Built-in observable store" },
    ],
  },
  {
    id: "video",
    label: "Video & Streaming",
    icon: "\uD83C\uDFAC",
    mode: "many",
    description: "Video playback and adaptive streaming integrations",
    choices: [
      { id: "mse", label: "MSE Sessions", icon: "\uD83C\uDFAC", importLine: 'import { createVideoSession } from "media-cache/video";', description: "MediaSource Extensions for progressive video" },
      { id: "streaming", label: "Streaming Cache", icon: "\uD83D\uDCE1", importLine: 'import { createStreamingSession } from "media-cache/video";', description: "Low-level streaming session API" },
      { id: "hls", label: "HLS", icon: "\uD83D\uDCFA", importLine: 'import { createHlsCacheLoader } from "media-cache/hls";', packages: ["hls.js"], description: "HLS.js cache integration" },
      { id: "dash", label: "DASH", icon: "\uD83D\uDCFA", importLine: 'import { createDashCacheHandler } from "media-cache/dash";', packages: ["dashjs"], description: "dash.js cache integration" },
      { id: "shaka", label: "Shaka Player", icon: "\u25B6\uFE0F", importLine: 'import { createShakaCachePlugin } from "media-cache/shaka";', packages: ["shaka-player"], description: "Shaka Player cache plugin" },
    ],
  },
  {
    id: "logger",
    label: "Logging",
    icon: "\uD83D\uDCCB",
    mode: "one",
    description: "Debug and diagnostic logging",
    choices: [
      { id: "off", label: "Off", icon: "\uD83D\uDEAB", isDefault: true, description: "No logging" },
      { id: "debug", label: "Debug", icon: "\uD83D\uDC1B", configEntry: "debug: true", description: "Console debug output" },
      { id: "custom-logger", label: "Custom Logger", icon: "\uD83D\uDD27", configEntry: "logger: myLogger", description: "Provide your own logger", interfaceCode: `const myLogger = {
  debug: (...args: any[]) => { /* ... */ },
  info: (...args: any[]) => { /* ... */ },
  warn: (...args: any[]) => { /* ... */ },
  error: (...args: any[]) => { /* ... */ },
};` },
    ],
  },
];

// ─── Feature Sections (C++ / Native Core) ───────────────────────────────────

const NATIVE_FEATURES: FeatureSection[] = [
  {
    id: "native-eviction",
    label: "Eviction Policy",
    icon: "\uD83E\uDDF9",
    mode: "one",
    description: "How items are removed when storage is full (C++ core)",
    choices: [
      { id: "lru", label: "LRU", description: "Least Recently Used" },
      { id: "lfu", label: "LFU", description: "Least Frequently Used" },
      { id: "decay", label: "Decay", isDefault: true, description: "Time-weighted decay with configurable half-life" },
      { id: "custom", label: "Custom (C++)", description: "Implement IEvictionPolicy in C++", interfaceCode: `class IEvictionPolicy {
public:
  virtual ~IEvictionPolicy() = default;
  virtual std::string name() const = 0;
  virtual double score(const CacheEntry& e, int64_t now) const = 0;
  virtual void onAccess(CacheEntry& e) = 0;
  virtual void onWrite(CacheEntry& e) = 0;
  virtual bool shouldEvict(const CacheEntry& e, int64_t now) const = 0;
};

// Register: mc_set_eviction_policy(cache, myPolicyPtr);` },
    ],
  },
  {
    id: "native-strategy",
    label: "Default Strategy",
    icon: "\uD83C\uDFAF",
    mode: "one",
    choices: [
      { id: "cache-first", label: "Cache First", isDefault: true },
      { id: "network-first", label: "Network First" },
      { id: "stale-while-revalidate", label: "Stale-While-Revalidate" },
      { id: "cache-only", label: "Cache Only" },
      { id: "network-only", label: "Network Only" },
    ],
  },
  {
    id: "native-http",
    label: "HTTP Backend",
    icon: "\uD83C\uDF10",
    mode: "one",
    description: "Network layer for the C++ core",
    choices: [
      { id: "auto", label: "Auto (platform default)", isDefault: true, description: "NSURLSession on Apple, OkHttp on Android" },
      { id: "nsurlsession", label: "NSURLSession", description: "Apple platforms" },
      { id: "okhttp", label: "OkHttp", description: "Android / JVM" },
      { id: "custom-http", label: "Custom", description: "Implement PlatformHttp in C++", interfaceCode: `class PlatformHttp {
public:
  virtual ~PlatformHttp() = default;
  virtual HttpResponse get(
    const std::string& url,
    const HttpHeaders& headers,
    int64_t rangeStart = -1,
    int64_t rangeEnd = -1
  ) = 0;
};` },
    ],
  },
  {
    id: "native-video",
    label: "Video Player",
    icon: "\uD83C\uDFAC",
    mode: "one",
    description: "Video player integration on native platforms",
    choices: [
      { id: "none", label: "None", isDefault: true },
      { id: "avplayer", label: "AVPlayer (iOS)", description: "AVAssetResourceLoaderDelegate" },
      { id: "exoplayer", label: "ExoPlayer (Android)", description: "CacheDataSource integration" },
      { id: "custom-video", label: "Custom Player", description: "Use StreamingSession API" },
    ],
  },
];

// ─── Decay Config Numbers ───────────────────────────────────────────────────

const DECAY_HALFLIFE_OPTION: NumberOption = {
  id: "decayHalfLife", label: "Half-Life (days)", icon: "\u23F3", value: 7, min: 1, max: 90, step: 1, unit: "days",
};

const DECAY_WEIGHT_OPTIONS: NumberOption[] = [
  { id: "decaySizeWeight", label: "Size Weight", icon: "\uD83D\uDCCF", value: 0, min: -1, max: 1, step: 0.01 },
  { id: "decayAgeWeight", label: "Age Weight", icon: "\uD83D\uDCC5", value: 0, min: -1, max: 1, step: 0.01 },
];

function describeDecayWeight(id: string, value: number): string {
  if (value === 0) return "Neutral — no effect on eviction score";

  if (id === "decaySizeWeight") {
    if (value > 0) {
      const example10 = Math.exp(value * 10).toFixed(2);
      const example50 = Math.exp(value * 50).toFixed(2);
      return `Positive → larger files are protected. A 10 MB file's score is multiplied by ${example10}×, a 50 MB file by ${example50}× (less likely to be evicted).`;
    }
    const example10 = Math.exp(value * 10).toFixed(2);
    const example50 = Math.exp(value * 50).toFixed(2);
    return `Negative → larger files are penalized. A 10 MB file's score is multiplied by ${example10}×, a 50 MB file by ${example50}× (more likely to be evicted).`;
  }

  if (value > 0) {
    const example7 = Math.exp(value * 7).toFixed(2);
    const example30 = Math.exp(value * 30).toFixed(2);
    return `Positive → older entries are protected. A 7-day-old entry's score is multiplied by ${example7}×, a 30-day-old entry by ${example30}× (less likely to be evicted).`;
  }
  const example7 = Math.exp(value * 7).toFixed(2);
  const example30 = Math.exp(value * 30).toFixed(2);
  return `Negative → older entries are penalized. A 7-day-old entry's score is multiplied by ${example7}×, a 30-day-old entry by ${example30}× (more likely to be evicted).`;
}

// ─── Eviction Simulation ────────────────────────────────────────────────────

interface SampleEntry {
  name: string;
  icon: string;
  sizeMB: number;
  /** When the last access happened (days ago) */
  lastAccessDaysAgo: number;
  /** Total number of cache.get() hits */
  accessCount: number;
  /** When the entry was first cached (days ago) */
  createdDaysAgo: number;
}

const SAMPLE_ENTRIES: SampleEntry[] = [
  // Frequently accessed, small files
  { name: "avatar.jpg",          icon: "\uD83D\uDDBC\uFE0F", sizeMB: 0.08,  lastAccessDaysAgo: 0.01,  accessCount: 520,  createdDaysAgo: 60 },
  { name: "app-config.json",     icon: "\uD83D\uDCC4",        sizeMB: 0.02,  lastAccessDaysAgo: 0.02,  accessCount: 1480, createdDaysAgo: 90 },
  { name: "logo.svg",            icon: "\uD83C\uDFA8",        sizeMB: 0.04,  lastAccessDaysAgo: 0.1,   accessCount: 890,  createdDaysAgo: 45 },
  // Active content, medium files
  { name: "hero-banner.png",     icon: "\uD83C\uDFDE\uFE0F",  sizeMB: 3.2,   lastAccessDaysAgo: 0.5,   accessCount: 64,   createdDaysAgo: 7  },
  { name: "product-gallery.zip", icon: "\uD83D\uDDC2\uFE0F",  sizeMB: 18,    lastAccessDaysAgo: 1,     accessCount: 31,   createdDaysAgo: 5  },
  { name: "font-pack.woff2",     icon: "\uD83D\uDD24",        sizeMB: 1.8,   lastAccessDaysAgo: 0.3,   accessCount: 200,  createdDaysAgo: 30 },
  // Large media
  { name: "onboarding.mp4",      icon: "\uD83C\uDFAC",        sizeMB: 86,    lastAccessDaysAgo: 2,     accessCount: 15,   createdDaysAgo: 14 },
  { name: "tutorial-series.mp4", icon: "\uD83C\uDFAC",        sizeMB: 210,   lastAccessDaysAgo: 6,     accessCount: 3,    createdDaysAgo: 21 },
  { name: "podcast-backlog.mp3", icon: "\uD83C\uDFA7",        sizeMB: 145,   lastAccessDaysAgo: 15,    accessCount: 2,    createdDaysAgo: 30 },
  // Stale / rarely used
  { name: "promo-dec.mp4",       icon: "\uD83C\uDFAC",        sizeMB: 52,    lastAccessDaysAgo: 20,    accessCount: 5,    createdDaysAgo: 35 },
  { name: "old-catalog.pdf",     icon: "\uD83D\uDCC1",        sizeMB: 12,    lastAccessDaysAgo: 28,    accessCount: 1,    createdDaysAgo: 40 },
  { name: "archived-img.tiff",   icon: "\uD83D\uDDBC\uFE0F", sizeMB: 34,    lastAccessDaysAgo: 45,    accessCount: 1,    createdDaysAgo: 50 },
];
// Total: ~562 MB — exceeds a typical 500 MB budget

/**
 * Simulate the decay score as it would be computed by the real engine.
 * Each access adds +1.0 to the score, but the existing score decays first.
 * We spread `accessCount` accesses evenly between creation and last access,
 * then apply time-decay from lastAccess to "now".
 */
function simulateDecayScore(e: SampleEntry, lambda: number): number {
  if (e.accessCount === 0) return 0;

  const createdMs = e.createdDaysAgo * 86_400_000;
  const lastAccessMs = e.lastAccessDaysAgo * 86_400_000;
  const activeWindowMs = createdMs - lastAccessMs;

  let score = 0;
  const n = e.accessCount;

  if (n === 1 || activeWindowMs <= 0) {
    score = 1.0;
  } else {
    const interval = activeWindowMs / (n - 1);
    for (let i = 0; i < n; i++) {
      const accessAgoMs = createdMs - i * interval;
      const timeSinceAccess = accessAgoMs;
      score = score * Math.exp(-lambda * interval) + 1.0;
      void timeSinceAccess;
    }
  }

  score *= Math.exp(-lambda * lastAccessMs);
  return score;
}

interface RankedEntry {
  entry: SampleEntry;
  score: number;
  rank: number;
  cumulativeKeptMB: number;
  wouldEvict: boolean;
}

function computeEvictionOrder(
  entries: SampleEntry[],
  policy: string,
  halfLifeDays: number,
  sizeWeight: number,
  ageWeight: number,
  maxSizeMB: number,
): RankedEntry[] {
  const lambda = Math.LN2 / (halfLifeDays * 86_400_000);

  const scored = entries.map((e) => {
    let score: number;

    if (policy === "lru") {
      score = -e.lastAccessDaysAgo;
    } else if (policy === "lfu") {
      score = e.accessCount;
    } else {
      score = simulateDecayScore(e, lambda);
      if (sizeWeight !== 0) {
        score *= Math.exp(sizeWeight * e.sizeMB);
      }
      if (ageWeight !== 0) {
        score *= Math.exp(ageWeight * e.createdDaysAgo);
      }
    }

    return { entry: e, score };
  });

  scored.sort((a, b) => a.score - b.score);

  const totalMB = entries.reduce((sum, e) => sum + e.sizeMB, 0);
  let evictedMB = 0;
  const overBudget = totalMB > maxSizeMB;
  const needToEvictMB = overBudget ? totalMB - maxSizeMB : 0;

  return scored.map((s, i) => {
    const wouldEvict = overBudget && evictedMB < needToEvictMB;
    const cumulativeKeptMB = totalMB - evictedMB - s.entry.sizeMB;
    if (wouldEvict) evictedMB += s.entry.sizeMB;
    return { ...s, rank: i + 1, cumulativeKeptMB, wouldEvict };
  });
}

function formatScore(score: number): string {
  if (Math.abs(score) >= 1000) return score.toFixed(0);
  if (Math.abs(score) >= 1) return score.toFixed(2);
  if (Math.abs(score) >= 0.01) return score.toFixed(4);
  return score.toExponential(2);
}

// ─── Toggle Features ────────────────────────────────────────────────────────

const TOGGLE_FEATURES: ToggleOption[] = [
  {
    id: "retry",
    label: "Retry & Reconnect",
    icon: "\uD83D\uDD01",
    enabled: false,
    description: "Automatic retry on failure with configurable backoff",
    children: [
      { id: "retryMax", label: "Max Retries", icon: "#", value: 3, min: 1, max: 10, step: 1 },
      { id: "retryDelay", label: "Backoff Delay (ms)", icon: "\u23F1\uFE0F", value: 1000, min: 100, max: 30000, step: 100, unit: "ms" },
    ],
  },
  {
    id: "proactiveSweep",
    label: "Proactive Sweep",
    icon: "\uD83E\uDDF9",
    enabled: false,
    description: "Periodically clean storage below a target percentage",
    disabledWhen: (ctx) => isWebOnly(ctx),
    disabledMessage: "Native only \u2014 requires background workers (Android WorkManager / iOS BGTaskScheduler)",
    children: [
      { id: "sweepTarget", label: "Target %", icon: "\uD83C\uDFAF", value: 50, min: 10, max: 90, step: 5, unit: "%" },
      { id: "sweepInterval", label: "Interval (hours)", icon: "\u23F0", value: 24, min: 1, max: 168, step: 1, unit: "h" },
    ],
  },
  {
    id: "idleDecay",
    label: "Idle Cache Decay",
    icon: "\uD83D\uDCA4",
    enabled: false,
    description: "Reduce cache budget when the app is inactive",
    disabledWhen: (ctx) => isWebOnly(ctx),
    disabledMessage: "Native only \u2014 requires background scheduling on iOS/Android",
    children: [
      { id: "idleHalfLife", label: "Half-Life (days)", icon: "\uD83D\uDCC9", value: 7, min: 1, max: 90, step: 1, unit: "days" },
      { id: "idleMinBudget", label: "Min Budget (MB)", icon: "\uD83D\uDCBE", value: 50, min: 0, max: 500, step: 10, unit: "MB" },
    ],
  },
  {
    id: "videoChunking",
    label: "Video Chunking",
    icon: "\uD83E\uDE93",
    enabled: false,
    description: "Store video in chunks for granular eviction",
    children: [
      { id: "chunkSize", label: "Chunk Size (MB)", icon: "\uD83D\uDCCF", value: 2, min: 0.5, max: 20, step: 0.5, unit: "MB" },
    ],
  },
];

// ─── Number Config ──────────────────────────────────────────────────────────

const NUMBER_OPTIONS: NumberOption[] = [
  { id: "maxSize", label: "Max Cache Size (MB)", icon: "\uD83D\uDCBE", value: 500, min: 10, max: 5000, step: 50, unit: "MB" },
  { id: "maxConcurrent", label: "Max Concurrent Downloads (0 = unlimited)", icon: "\u2B07\uFE0F", value: 0, min: 0, max: 20, step: 1 },
  { id: "defaultTTL", label: "Default TTL (days)", icon: "\u23F1\uFE0F", value: 0, min: 0, max: 365, step: 1, unit: "days" },
];

// ─── TTL Mode ────────────────────────────────────────────────────────────────

type TtlMode = "server-driven" | "explicit" | "cache-everything";

function deriveTtlMode(ctx: ConfigContext): TtlMode {
  if (ctx.toggles.ignoreServerHeaders) return "cache-everything";
  if ((ctx.numbers.defaultTTL ?? 0) > 0) return "explicit";
  return "server-driven";
}

// ─── Retry Backoff Options ──────────────────────────────────────────────────

const RETRY_BACKOFF: FeatureSection = {
  id: "retryBackoff",
  label: "Backoff Strategy",
  icon: "\uD83D\uDCC8",
  mode: "one",
  showWhen: (ctx) => ctx.toggles.retry === true,
  choices: [
    { id: "exponential", label: "Exponential", isDefault: true },
    { id: "linear", label: "Linear" },
    { id: "fixed", label: "Fixed" },
  ],
};

// ─── Per-Item Options ───────────────────────────────────────────────────────

const PER_ITEM_STRATEGIES: FeatureSection = {
  id: "perItemStrategy",
  label: "Per-Item Strategy Override",
  icon: "\uD83C\uDFAF",
  mode: "one",
  choices: [
    { id: "inherit", label: "Inherit Default", isDefault: true, description: "Use the cache-level default strategy" },
    { id: "cache-first", label: "Cache First" },
    { id: "network-first", label: "Network First" },
    { id: "stale-while-revalidate", label: "Stale-While-Revalidate" },
    { id: "cache-only", label: "Cache Only" },
    { id: "network-only", label: "Network Only" },
  ],
};

// ─── Code Generation ────────────────────────────────────────────────────────

function buildDecayConfigEntry(ctx: ConfigContext): string {
  const halfLifeDays = ctx.numbers.decayHalfLife ?? 7;
  const halfLifeMs = halfLifeDays * 24 * 60 * 60 * 1000;
  const sizeWeight = ctx.numbers.decaySizeWeight ?? 0;
  const ageWeight = ctx.numbers.decayAgeWeight ?? 0;
  return `evictionPolicy: new DecayEvictionPolicy({
    decayHalfLifeMs: ${halfLifeMs.toLocaleString("en-US").replace(/,/g, "_")},
    sizeWeight: ${sizeWeight},
    ageWeight: ${ageWeight},
  })`;
}

interface GeneratedCode {
  install: string;
  init: string;
  usage: string;
  perItem: string;
  sw?: string;
}

function generateCode(ctx: ConfigContext): GeneratedCode {
  const p = ctx.platform;

  if (["ios", "android", "desktop-cpp"].includes(p)) {
    return generateNativeCode(ctx);
  }
  if (isHybrid(ctx)) {
    return generateHybridCode(ctx);
  }
  return generateJsCode(ctx);
}

function generateJsCode(ctx: ConfigContext): GeneratedCode {
  const pkgs = new Set(["media-cache"]);
  const imports: string[] = ['import { createMediaCache } from "media-cache";'];
  const configLines: string[] = [];
  const setupLines: string[] = [];
  const interfaces: string[] = [];

  for (const section of JS_FEATURES) {
    if (section.mode === "one") {
      const sel = ctx.singleSelections[section.id];
      const choice = section.choices.find((c) => c.id === sel);
      if (!choice) continue;
      choice.packages?.forEach((p) => pkgs.add(p));
      if (choice.importLine) imports.push(choice.importLine);
      if (choice.dynamicConfig && choice.id === "decay") {
        configLines.push(`  ${buildDecayConfigEntry(ctx)},`);
      } else if (choice.configEntry) {
        configLines.push(`  ${choice.configEntry},`);
      }
      if (choice.setupCode) setupLines.push(choice.setupCode);
      if (choice.interfaceCode) interfaces.push(choice.interfaceCode);
    } else {
      const sels = ctx.multiSelections[section.id] ?? [];
      for (const selId of sels) {
        const choice = section.choices.find((c) => c.id === selId);
        if (!choice) continue;
        choice.packages?.forEach((p) => pkgs.add(p));
        if (choice.importLine) imports.push(choice.importLine);
        if (choice.setupCode) setupLines.push(choice.setupCode);
        if (choice.interfaceCode) interfaces.push(choice.interfaceCode);
      }
    }
  }

  const fw = ctx.platform;
  const fwMap: Record<string, string> = {
    react: 'import { CacheProvider, useCachedMedia } from "media-cache/react";',
    vue: 'import { createCachePlugin, useCachedMedia } from "media-cache/vue";',
    angular: 'import { MediaCacheService } from "media-cache/angular";',
    svelte: 'import { createCachedMediaStore } from "media-cache/svelte";',
    solid: 'import { createCachedResource } from "media-cache/solid";',
    preact: 'import { useCachedMedia } from "media-cache/preact";',
  };
  if (fwMap[fw]) imports.push(fwMap[fw]);
  if (fw === "preact") pkgs.add("preact");

  const maxSize = ctx.numbers.maxSize ?? 500;
  configLines.push(`  maxSizeBytes: ${maxSize} * 1024 * 1024,`);
  const mc = ctx.numbers.maxConcurrent ?? 0;
  // 0 (the new default) means "unlimited"; only emit the line when the user picks a real cap.
  if (mc > 0) configLines.push(`  maxConcurrentDownloads: ${mc},`);
  const ttlDays = ctx.numbers.defaultTTL ?? 0;
  if (ttlDays > 0) configLines.push(`  defaultTTL: ${ttlDays} * 86_400, // ${ttlDays} day${ttlDays !== 1 ? "s" : ""} in seconds`);
  if (ctx.toggles.ignoreServerHeaders) configLines.push(`  ignoreServerHeaders: true,`);

  if (ctx.toggles.retry) {
    const backoff = ctx.singleSelections.retryBackoff ?? "exponential";
    const maxRetries = ctx.numbers.retryMax ?? 3;
    const delay = ctx.numbers.retryDelay ?? 1000;
    configLines.push(`  retry: { enabled: true, maxRetries: ${maxRetries}, backoff: "${backoff}", backoffDelay: ${delay} },`);
  }

  if (ctx.toggles.proactiveSweep && !isWebOnly(ctx)) {
    const target = ctx.numbers.sweepTarget ?? 50;
    const interval = ctx.numbers.sweepInterval ?? 24;
    configLines.push(`  proactiveSweep: { enabled: true, targetPercent: ${target}, intervalHours: ${interval} },`);
  }

  if (ctx.toggles.idleDecay && !isWebOnly(ctx)) {
    const halfLife = ctx.numbers.idleHalfLife ?? 7;
    const minBudget = (ctx.numbers.idleMinBudget ?? 50) * 1024 * 1024;
    configLines.push(`  idleCacheDecay: { enabled: true, halfLifeDays: ${halfLife}, minBudgetBytes: ${minBudget} },`);
  }

  if (ctx.toggles.videoChunking) {
    const chunkMb = ctx.numbers.chunkSize ?? 2;
    configLines.push(`  videoChunking: { enabled: true, chunkSizeBytes: ${chunkMb} * 1024 * 1024 },`);
  }

  const install = `npm install ${[...pkgs].join(" ")}`;

  const initLines = [
    ...imports,
    "",
    "const cache = createMediaCache({",
    ...configLines,
    "});",
  ];
  if (setupLines.length > 0) {
    initLines.push("", ...setupLines);
  }
  if (interfaces.length > 0) {
    initLines.push("", "// \u2500\u2500 Custom Implementations \u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500");
    for (const iface of interfaces) {
      initLines.push("", iface);
    }
  }

  let sw: string | undefined;
  if (ctx.toggles.serviceWorker) {
    initLines.push(
      "",
      '// Register the Service Worker',
      'import { registerServiceWorker } from "media-cache/sw-register";',
      'await registerServiceWorker("/sw.js", { scope: "/" });',
    );
    sw = `import { createCacheHandler } from "media-cache/sw";

const handler = createCacheHandler({ cacheName: "my-cache" });
self.addEventListener("fetch", (e) => handler.handleFetch(e));`;
  }

  const init = initLines.join("\n");

  const usage = generateJsUsageCode(ctx);
  const perItem = generatePerItemCode(ctx);

  return { install, init, usage, perItem, sw };
}

function generateJsUsageCode(ctx: ConfigContext): string {
  switch (ctx.platform) {
    case "react":
      return `function CachedImage({ url }) {
  const { uri, loading, error } = useCachedMedia(url);
  if (loading) return <div>Loading...</div>;
  if (error) return <div>Error: {error.message}</div>;
  return <img src={uri} alt="" />;
}

// Wrap your app:
// <CacheProvider cache={cache}><App /></CacheProvider>`;
    case "vue":
      return `<script setup>
const { uri, loading } = useCachedMedia("https://cdn.example.com/hero.jpg");
</script>

<template>
  <div v-if="loading">Loading...</div>
  <img v-else :src="uri" alt="Hero" />
</template>`;
    case "svelte":
      return `<script>
const media = createCachedMediaStore(cache, "https://cdn.example.com/hero.jpg");
</script>

{#if $media.loading}
  <div>Loading...</div>
{:else}
  <img src={$media.uri} alt="Hero" />
{/if}`;
    case "angular":
      return `@Component({ template: \`<img *ngIf="result$ | async as r" [src]="r.uri" />\` })
export class HeroComponent {
  result$ = inject(MediaCacheService).get("https://cdn.example.com/hero.jpg");
}`;
    case "solid":
      return `function CachedImage(props) {
  const [resource] = createCachedResource(() => props.url);
  return <Show when={resource()}>{(r) => <img src={r().src} />}</Show>;
}`;
    case "preact":
      return `function CachedImage({ url }) {
  const { uri, loading } = useCachedMedia(url);
  if (loading) return <div>Loading...</div>;
  return <img src={uri} alt="" />;
}`;
    default:
      return `const result = await cache.get("https://cdn.example.com/hero.jpg");
console.log(result.src);       // local/blob URL
console.log(result.fromCache); // true on subsequent calls`;
  }
}

function generatePerItemCode(ctx: ConfigContext): string {
  const strat = ctx.singleSelections.perItemStrategy;
  const ttlDays = ctx.numbers.perItemTtl ?? 0;
  const ttlSeconds = ttlDays * 86_400;
  const pinned = ctx.toggles.perItemPinned ?? false;
  const ignoreHeaders = ctx.toggles.perItemIgnoreHeaders ?? false;
  const p = ctx.platform;

  // iOS (Swift)
  if (p === "ios") {
    const opts: string[] = [];
    if (strat && strat !== "inherit") {
      const swiftStrategy = strat.replace(/-(\w)/g, (_, c: string) => c.toUpperCase());
      opts.push(`    strategy: .${swiftStrategy},`);
    }
    if (ttlDays > 0) opts.push(`    ttl: ${ttlSeconds}, // ${ttlDays} day${ttlDays !== 1 ? "s" : ""}`);
    if (ignoreHeaders) opts.push(`    ignoreServerHeaders: true,`);
    opts.push(`    tags: ["user-content", "images"],`);
    opts.push(`    headers: ["Authorization": "Bearer ..."]`);
    return `let options = GetOptions(
${opts.join("\n")}
)
let result = try cache.get("https://cdn.example.com/photo.jpg", options: options)
print(result.fromCache)${pinned ? "\n\ncache.pin(result.key)" : ""}`;
  }

  // Android (Kotlin)
  if (p === "android") {
    const opts: string[] = [];
    if (strat && strat !== "inherit") {
      const ktStrategy = strat.replace(/-/g, "_").toUpperCase();
      opts.push(`    strategy = CacheStrategy.${ktStrategy},`);
    }
    if (ttlDays > 0) opts.push(`    ttl = ${ttlSeconds}L, // ${ttlDays} day${ttlDays !== 1 ? "s" : ""}`);
    if (ignoreHeaders) opts.push(`    ignoreServerHeaders = true,`);
    opts.push(`    tags = listOf("user-content", "images"),`);
    opts.push(`    headers = mapOf("Authorization" to "Bearer ...")`);
    return `val options = GetOptions(
${opts.join("\n")}
)
val result = cache.get("https://cdn.example.com/photo.jpg", options)
println(result.fromCache)${pinned ? "\n\ncache.pin(result.key)" : ""}`;
  }

  // Desktop C++
  if (p === "desktop-cpp") {
    const opts: string[] = [];
    if (strat && strat !== "inherit") {
      const cppMap: Record<string, string> = {
        "cache-first": "CacheFirst", "network-first": "NetworkFirst",
        "stale-while-revalidate": "StaleWhileRevalidate",
        "cache-only": "CacheOnly", "network-only": "NetworkOnly",
      };
      opts.push(`  .strategy = mc::CacheStrategy::${cppMap[strat] ?? "CacheFirst"},`);
    }
    if (ttlDays > 0) opts.push(`  .ttl = ${ttlSeconds}, // ${ttlDays} day${ttlDays !== 1 ? "s" : ""}`);
    if (ignoreHeaders) opts.push(`  .ignoreServerHeaders = true,`);
    opts.push(`  .tags = {"user-content", "images"},`);
    opts.push(`  .headers = {{"Authorization", "Bearer ..."}}`);
    return `auto result = cache.get("https://cdn.example.com/photo.jpg", mc::GetOptions{
${opts.join("\n")}
});
printf("from cache: %d\\n", result.fromCache);${pinned ? "\n\ncache.pin(result.key);" : ""}`;
  }

  // JS / Hybrid (JS side)
  const opts: string[] = [];
  if (strat && strat !== "inherit") opts.push(`  strategy: "${strat}",`);
  if (ttlDays > 0) opts.push(`  ttl: ${ttlDays} * 86_400, // ${ttlDays} day${ttlDays !== 1 ? "s" : ""} in seconds`);
  if (ignoreHeaders) opts.push(`  ignoreServerHeaders: true,`);
  opts.push(`  tags: ["user-content", "images"],`);
  opts.push(`  headers: { Authorization: "Bearer ..." },`);

  return `const result = await cache.get("https://cdn.example.com/photo.jpg", {
${opts.join("\n")}
});

console.log(result.fromCache); // boolean
console.log(result.src);       // serveable URL${pinned ? "\n\n// Pin to protect from eviction and sweeps\nawait cache.pin(result.key);" : ""}`;
}

function generateNativeCode(ctx: ConfigContext): GeneratedCode {
  const p = ctx.platform;
  const eviction = ctx.singleSelections["native-eviction"] ?? "decay";
  const strategy = ctx.singleSelections["native-strategy"] ?? "cache-first";
  const maxSize = ctx.numbers.maxSize ?? 500;

  const evictionMap: Record<string, string> = {
    lru: "MC_EVICTION_LRU", lfu: "MC_EVICTION_LFU", decay: "MC_EVICTION_DECAY",
  };
  const cppStrategyMap: Record<string, string> = {
    "cache-first": "MC_STRATEGY_CACHE_FIRST", "network-first": "MC_STRATEGY_NETWORK_FIRST",
    "stale-while-revalidate": "MC_STRATEGY_SWR", "cache-only": "MC_STRATEGY_CACHE_ONLY",
    "network-only": "MC_STRATEGY_NETWORK_ONLY",
  };

  if (p === "ios") {
    const swiftEviction: Record<string, string> = { lru: ".lru", lfu: ".lfu", decay: ".decay" };
    const swiftStrategy = strategy.replace(/-(\w)/g, (_, c: string) => c.toUpperCase());
    const swiftIgnore = ctx.toggles.ignoreServerHeaders ? ",\n    ignoreServerHeaders: true" : "";
    return {
      install: "// Add MediaCacheKit via Swift Package Manager\n// .package(url: \"https://github.com/.../MediaCacheKit\", from: \"1.0.0\")",
      init: `import MediaCacheKit

let config = CacheConfig(
    basePath: FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
        .appendingPathComponent("mediacache").path,
    maxSizeBytes: ${maxSize} * 1024 * 1024,
    evictionPolicy: ${eviction === "custom" ? "MyEvictionPolicy()" : `BuiltInEvictionPolicy(${swiftEviction[eviction] ?? ".decay"})`},
    defaultStrategy: .${swiftStrategy}${swiftIgnore}
)
let cache = MediaCache(config: config)`,
      usage: `let result = try cache.get("https://cdn.example.com/image.jpg")
print(result.localURL)  // file:///...

// AVPlayer integration
let playerItem = cache.playerItem(for: "https://cdn.example.com/video.mp4")
let player = AVPlayer(playerItem: playerItem)`,
      perItem: generatePerItemCode(ctx),
    };
  }

  if (p === "android") {
    const ktEviction: Record<string, string> = {
      lru: "LRUEvictionPolicy()", lfu: "LFUEvictionPolicy()",
      decay: "DecayEvictionPolicy()", custom: "MyEvictionPolicy()",
    };
    const ktIgnore = ctx.toggles.ignoreServerHeaders ? ",\n    ignoreServerHeaders = true" : "";
    return {
      install: '// Add to build.gradle.kts:\nimplementation("com.mediacache:mediacache-android:1.0.0")',
      init: `import com.mediacache.MediaCache
import com.mediacache.CacheConfig
import com.mediacache.CacheStrategy

val config = CacheConfig(
    basePath = context.cacheDir.absolutePath + "/mediacache",
    maxSizeBytes = ${maxSize}L * 1024 * 1024,
    evictionPolicy = ${ktEviction[eviction] ?? "DecayEvictionPolicy()"},
    defaultStrategy = CacheStrategy.${strategy.replace(/-/g, "_").toUpperCase()}${ktIgnore}
)
val cache = MediaCache(config)`,
      usage: `val result = cache.get("https://cdn.example.com/image.jpg")
println(result.localPath)

// ExoPlayer integration
val dataSourceFactory = cache.createCacheDataSourceFactory()
val mediaItem = MediaItem.fromUri("https://cdn.example.com/video.mp4")
player.setMediaItem(mediaItem)`,
      perItem: generatePerItemCode(ctx),
    };
  }

  const cppIgnore = ctx.toggles.ignoreServerHeaders ? "\nconfig.ignore_server_headers = true;" : "";
  // Desktop C++
  return {
    install: "# Build libmediacache from source\ncmake -B build && cmake --build build",
    init: `#include "mediacache/mediacache.h"

mc_config_t config{};
config.base_path = "/tmp/mediacache";
config.max_size_bytes = ${maxSize}LL * 1024 * 1024;
config.default_strategy = ${cppStrategyMap[strategy] ?? "MC_STRATEGY_CACHE_FIRST"};
config.eviction_policy = ${evictionMap[eviction] ?? "MC_EVICTION_DECAY"};${cppIgnore}

mc_cache_t cache = mc_create(&config);`,
    usage: `mc_get_options_t opts{};
opts.strategy = ${cppStrategyMap[strategy] ?? "MC_STRATEGY_CACHE_FIRST"};

mc_get_result_t result = mc_get(cache, "https://cdn.example.com/image.jpg", &opts);
printf("URI: %s, from cache: %d\\n", result.uri, result.from_cache);

mc_destroy(cache);`,
    perItem: generatePerItemCode(ctx),
  };
}

function generateHybridCode(ctx: ConfigContext): GeneratedCode {
  const p = ctx.platform;
  const maxSize = ctx.numbers.maxSize ?? 500;
  const eviction = ctx.singleSelections.eviction ?? ctx.singleSelections["native-eviction"] ?? "decay";
  const strategy = ctx.singleSelections.strategy ?? ctx.singleSelections["native-strategy"] ?? "cache-first";

  if (p === "react-native") {
    const pkgs = new Set(["media-cache"]);
    const webActive = ctx.targetPlatforms.includes("web");
    const iosActive = ctx.targetPlatforms.includes("ios");
    const androidActive = ctx.targetPlatforms.includes("android");

    const coreImports: string[] = [];
    const jsBackendUsed = webActive || (iosActive && ctx.singleSelections.iosBackend === "js") || (androidActive && ctx.singleSelections.androidBackend === "js");
    const nativeBackendUsed = (iosActive && ctx.singleSelections.iosBackend !== "js") || (androidActive && ctx.singleSelections.androidBackend !== "js");

    const coreSymbols = ["createReactNativeCache", "CacheProvider"];
    coreImports.push(`import { ${coreSymbols.join(", ")} } from "media-cache/react-native";`);

    // `createNativeBackend` and `createJSBackend` are both re-exported
    // from `media-cache-react-native`. On web, `createNativeBackend`
    // resolves to a stub via the package's `"browser"` field; on native
    // it resolves to the C++-backed real implementation. One import,
    // platform-aware.
    if (nativeBackendUsed || jsBackendUsed) {
      pkgs.add("media-cache-react-native");
      const rnSymbols = [
        ...(nativeBackendUsed ? ["createNativeBackend"] : []),
        ...(jsBackendUsed ? ["createJSBackend"] : []),
      ];
      coreImports.push(
        `import { ${rnSymbols.join(", ")} } from "media-cache-react-native";`,
      );
    }

    const ttlDays = ctx.numbers.defaultTTL ?? 0;

    const jsExtras: string[] = [];
    if (ttlDays > 0) jsExtras.push(`      defaultTTL: ${ttlDays} * 86_400, // ${ttlDays} day${ttlDays !== 1 ? "s" : ""} in seconds`);
    if (ctx.toggles.ignoreServerHeaders) jsExtras.push(`      ignoreServerHeaders: true,`);
    const jsExtraBlock = jsExtras.length > 0 ? "\n" + jsExtras.join("\n") : "";

    const nativeExtras: string[] = [];
    if (ttlDays > 0) nativeExtras.push(`      defaultTTL: ${ttlDays} * 86_400, // ${ttlDays} day${ttlDays !== 1 ? "s" : ""} in seconds`);
    if (ctx.toggles.ignoreServerHeaders) nativeExtras.push(`      ignoreServerHeaders: true,`);
    const nativeExtraBlock = nativeExtras.length > 0 ? "\n" + nativeExtras.join("\n") : "";

    function jsBackendBlock(platform: string): string {
      return `    ${platform}: () => createJSBackend({
      maxSizeBytes: ${maxSize} * 1024 * 1024,
      defaultStrategy: "${strategy}",
      evictionPolicy: "${eviction}",${jsExtraBlock}
    }),`;
    }

    function nativeBackendBlock(platform: string): string {
      return `    ${platform}: () => createNativeBackend({
      name: "media",
      maxSizeBytes: ${maxSize} * 1024 * 1024,
      defaultStrategy: "${strategy}",
      evictionPolicy: "${eviction}",${nativeExtraBlock}
    }),`;
    }

    const backendLines: string[] = [];
    if (webActive) backendLines.push(jsBackendBlock("web"));
    if (iosActive) backendLines.push(ctx.singleSelections.iosBackend === "js" ? jsBackendBlock("ios") : nativeBackendBlock("ios"));
    if (androidActive) backendLines.push(ctx.singleSelections.androidBackend === "js" ? jsBackendBlock("android") : nativeBackendBlock("android"));

    const initCode = [
      ...coreImports,
      "",
      "// Each per-platform factory only runs on the matching platform,",
      "// so the native backend is never imported on web (and vice versa).",
      "const cache = await createReactNativeCache({",
      "  backends: {",
      ...backendLines,
      "  },",
      "});",
    ].join("\n");

    return {
      install: `npm install ${[...pkgs].join(" ")}`,
      init: initCode,
      usage: `// Wrap your app with CacheProvider:
// <CacheProvider value={cache}><App /></CacheProvider>

const result = await cache.get("https://cdn.example.com/image.jpg");
console.log(result.fromCache);`,
      perItem: generatePerItemCode(ctx),
    };
  }

  if (p === "flutter") {
    const flutterIgnore = ctx.toggles.ignoreServerHeaders ? "\n    ignoreServerHeaders: true," : "";
    return {
      install: `# pubspec.yaml
dependencies:
  flutter_media_cache: ^1.0.0`,
      init: `import 'package:flutter_media_cache/flutter_media_cache.dart';

final cache = await MediaCache.create(
  config: CacheConfig(
    basePath: 'mediacache',
    maxSizeBytes: ${maxSize} * 1024 * 1024,
    evictionPolicy: EvictionPolicyType.${eviction},
    defaultStrategy: CacheStrategy.${strategy.replace(/-(\w)/g, (_, c: string) => c.toUpperCase())},${flutterIgnore}
  ),
);`,
      usage: `final result = await cache.get('https://cdn.example.com/image.jpg');
print(result.fromCache);
print(result.src);`,
      perItem: generatePerItemCode(ctx),
    };
  }

  if (p === "ionic") {
    const ionicIgnore = ctx.toggles.ignoreServerHeaders ? '\n  ignoreServerHeaders: true,' : "";
    return {
      install: "npm install capacitor-media-cache",
      init: `import { MediaCachePlugin } from 'capacitor-media-cache';

await MediaCachePlugin.initialize({
  maxSizeBytes: ${maxSize} * 1024 * 1024,
  defaultStrategy: "${strategy}",
  evictionPolicy: "${eviction}",${ionicIgnore}
  web: {
    storage: new IndexedDBStorageAdapter({ dbName: "ionic-cache" }),
  },
});`,
      usage: `const result = await MediaCachePlugin.get({ url: "https://cdn.example.com/image.jpg" });
console.log(result.fromCache);`,
      perItem: generatePerItemCode(ctx),
    };
  }

  return { install: "", init: "", usage: "", perItem: "" };
}

// ─── Sub-Components ─────────────────────────────────────────────────────────

function PillPicker({
  section,
  selected,
  onSelect,
  multi,
}: {
  section: FeatureSection;
  selected: string | string[];
  onSelect: (id: string) => void;
  multi?: boolean;
}) {
  const isSel = (id: string) =>
    multi ? (selected as string[]).includes(id) : selected === id;

  return (
    <div className="cfg-section">
      <div className="cfg-section-header">
        <span className="cfg-section-icon">{section.icon}</span>
        <div>
          <h3 className="cfg-section-title">{section.label}</h3>
          {section.description && (
            <p className="cfg-section-desc">{section.description}</p>
          )}
        </div>
        <span className="cfg-section-mode">{multi ? "pick many" : "pick one"}</span>
      </div>
      <div className="cfg-pills">
        {section.choices.map((c) => (
          <button
            key={c.id}
            className={`cfg-pill${isSel(c.id) ? " selected" : ""}`}
            onClick={() => onSelect(c.id)}
            title={c.description}
          >
            {c.icon && <span className="cfg-pill-icon">{c.icon}</span>}
            <span>{c.label}</span>
          </button>
        ))}
      </div>
      {section.choices
        .filter((c) => isSel(c.id) && c.interfaceCode)
        .map((c) => (
          <div key={c.id} className="cfg-interface-block">
            <div className="cfg-interface-label">Implement the interface:</div>
            <pre><code>{c.interfaceCode}</code></pre>
          </div>
        ))}
    </div>
  );
}

function NumberStepper({
  opt,
  value,
  onChange,
}: {
  opt: NumberOption;
  value: number;
  onChange: (v: number) => void;
}) {
  return (
    <div className="cfg-number">
      <label className="cfg-number-label">
        <span className="cfg-number-icon">{opt.icon}</span>
        {opt.label}
      </label>
      <div className="cfg-number-control">
        <button
          className="cfg-stepper-btn"
          onClick={() => onChange(Math.max(opt.min, +(value - opt.step).toFixed(2)))}
        >
          -
        </button>
        <input
          type="number"
          className="cfg-number-input"
          value={value}
          min={opt.min}
          max={opt.max}
          step={opt.step}
          onChange={(e) => {
            const v = parseFloat(e.target.value);
            if (!isNaN(v)) onChange(Math.min(opt.max, Math.max(opt.min, v)));
          }}
        />
        <span className="cfg-number-unit">{opt.unit}</span>
        <button
          className="cfg-stepper-btn"
          onClick={() => onChange(Math.min(opt.max, +(value + opt.step).toFixed(2)))}
        >
          +
        </button>
      </div>
    </div>
  );
}

function ToggleSwitch({
  option,
  enabled,
  onToggle,
  numbers,
  onNumberChange,
  disabled,
  disabledMessage,
}: {
  option: ToggleOption;
  enabled: boolean;
  onToggle: () => void;
  numbers: Record<string, number>;
  onNumberChange: (id: string, v: number) => void;
  disabled?: boolean;
  disabledMessage?: string;
}) {
  return (
    <div className={`cfg-toggle-card${enabled && !disabled ? " enabled" : ""}${disabled ? " disabled" : ""}`}>
      <div className="cfg-toggle-header" onClick={disabled ? undefined : onToggle} style={disabled ? { cursor: "default", opacity: 0.5 } : undefined}>
        <span className="cfg-toggle-icon">{option.icon}</span>
        <div className="cfg-toggle-info">
          <span className="cfg-toggle-label">{option.label}</span>
          {disabled && disabledMessage ? (
            <span className="cfg-toggle-desc cfg-toggle-disabled-msg">{disabledMessage}</span>
          ) : option.description ? (
            <span className="cfg-toggle-desc">{option.description}</span>
          ) : null}
        </div>
        <div className={`cfg-switch${enabled && !disabled ? " on" : ""}`}>
          <div className="cfg-switch-thumb" />
        </div>
      </div>
      {enabled && !disabled && option.children && (
        <div className="cfg-toggle-children">
          {option.children.map((child) => (
            <NumberStepper
              key={child.id}
              opt={child}
              value={numbers[child.id] ?? child.value}
              onChange={(v) => onNumberChange(child.id, v)}
            />
          ))}
        </div>
      )}
    </div>
  );
}

function CodePanel({ code, label }: { code: string; label: string }) {
  const [copied, setCopied] = useState(false);
  const handleCopy = useCallback(() => {
    navigator.clipboard.writeText(code).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  }, [code]);
  if (!code) return null;
  return (
    <div className="cfg-code-block">
      <div className="cfg-code-header">
        <span className="cfg-code-label">{label}</span>
        <button className="cfg-copy-btn" onClick={handleCopy}>
          {copied ? "Copied!" : "Copy"}
        </button>
      </div>
      <pre><code>{code}</code></pre>
    </div>
  );
}

function EvictionSimulation({ policy, halfLifeDays, sizeWeight, ageWeight, maxSizeMB }: {
  policy: string;
  halfLifeDays: number;
  sizeWeight: number;
  ageWeight: number;
  maxSizeMB: number;
}) {
  const ranked = useMemo(
    () => computeEvictionOrder(SAMPLE_ENTRIES, policy, halfLifeDays, sizeWeight, ageWeight, maxSizeMB),
    [policy, halfLifeDays, sizeWeight, ageWeight, maxSizeMB],
  );

  const totalMB = SAMPLE_ENTRIES.reduce((s, e) => s + e.sizeMB, 0);
  const evictedCount = ranked.filter((r) => r.wouldEvict).length;
  const evictedMB = ranked.filter((r) => r.wouldEvict).reduce((s, r) => s + r.entry.sizeMB, 0);
  const maxScore = Math.max(...ranked.map((r) => Math.abs(r.score)), 0.001);
  const overBudget = totalMB > maxSizeMB;

  const policyLabel = policy === "lru"
    ? "last access time (oldest first)"
    : policy === "lfu"
      ? "access count (fewest first)"
      : "decay score (time-weighted frequency + weights)";

  function fmtSize(mb: number): string {
    if (mb >= 1) return `${mb % 1 === 0 ? mb : mb.toFixed(1)} MB`;
    return `${(mb * 1024).toFixed(0)} KB`;
  }

  function fmtAccess(days: number): string {
    if (days < 0.05) return "just now";
    if (days < 1) return `${(days * 24).toFixed(0)}h ago`;
    return `${days}d ago`;
  }

  return (
    <div className="cfg-sim">
      <div className="cfg-sim-header">
        <span className="cfg-section-icon">{"\uD83D\uDCCA"}</span>
        <div>
          <h3 className="cfg-section-title">Live Eviction Preview</h3>
          <p className="cfg-section-desc">
            {totalMB.toFixed(0)} MB cached, {maxSizeMB} MB budget{overBudget ? ` — ${evictedMB.toFixed(0)} MB across ${evictedCount} file${evictedCount !== 1 ? "s" : ""} would be evicted` : " — within budget, no eviction needed"}.
            Sorted by {policyLabel}.
          </p>
        </div>
      </div>
      <div className="cfg-sim-table">
        <div className="cfg-sim-row cfg-sim-row-header">
          <span className="cfg-sim-cell cfg-sim-rank">#</span>
          <span className="cfg-sim-cell cfg-sim-name">File</span>
          <span className="cfg-sim-cell cfg-sim-size">Size</span>
          <span className="cfg-sim-cell cfg-sim-access">Last Access</span>
          <span className="cfg-sim-cell cfg-sim-count">Hits</span>
          <span className="cfg-sim-cell cfg-sim-age">Age</span>
          <span className="cfg-sim-cell cfg-sim-score">Score</span>
        </div>
        {ranked.map((r, i) => {
          const barWidth = Math.max(2, (Math.abs(r.score) / maxScore) * 100);
          const nextIsKept = i < ranked.length - 1 && !ranked[i + 1].wouldEvict;
          const showCutoff = r.wouldEvict && nextIsKept;
          return (
            <div key={r.entry.name}>
              <div className={`cfg-sim-row${r.wouldEvict ? " evict" : " keep"}`}>
                <span className="cfg-sim-cell cfg-sim-rank">
                  {r.wouldEvict ? "\u2716" : r.rank}
                </span>
                <span className="cfg-sim-cell cfg-sim-name">
                  <span className="cfg-sim-icon">{r.entry.icon}</span>
                  {r.entry.name}
                </span>
                <span className="cfg-sim-cell cfg-sim-size">{fmtSize(r.entry.sizeMB)}</span>
                <span className="cfg-sim-cell cfg-sim-access">{fmtAccess(r.entry.lastAccessDaysAgo)}</span>
                <span className="cfg-sim-cell cfg-sim-count">{r.entry.accessCount}</span>
                <span className="cfg-sim-cell cfg-sim-age">{r.entry.createdDaysAgo}d</span>
                <span className="cfg-sim-cell cfg-sim-score">
                  <span className="cfg-sim-bar" style={{ width: `${barWidth}%` }} />
                  <span className="cfg-sim-score-val">{formatScore(r.score)}</span>
                </span>
              </div>
              {showCutoff && (
                <div className="cfg-sim-cutoff">
                  <span className="cfg-sim-cutoff-line" />
                  <span className="cfg-sim-cutoff-label">eviction cutoff — {maxSizeMB} MB budget</span>
                  <span className="cfg-sim-cutoff-line" />
                </div>
              )}
            </div>
          );
        })}
      </div>
      <div className="cfg-sim-legend">
        <span className="cfg-sim-legend-item"><span style={{ color: "#e74c3c" }}>{"\u2716"}</span> Evicted</span>
        <span className="cfg-sim-legend-item"><span style={{ color: "var(--accent)" }}>{"\u2714"}</span> Kept</span>
        <span className="cfg-sim-legend-item">{totalMB.toFixed(0)} MB total / {maxSizeMB} MB max</span>
      </div>
    </div>
  );
}

// ─── Main Page ──────────────────────────────────────────────────────────────

export function ConfiguratorPage() {
  const [platform, setPlatform] = useState("react");
  const [targetPlatforms, setTargetPlatforms] = useState<string[]>(["web", "ios", "android"]);

  const [singleSelections, setSingleSelections] = useState<Record<string, string>>(() => {
    const defaults: Record<string, string> = {};
    for (const s of [...JS_FEATURES, ...NATIVE_FEATURES, RETRY_BACKOFF, PER_ITEM_STRATEGIES]) {
      const def = s.choices.find((c) => c.isDefault);
      defaults[s.id] = def?.id ?? s.choices[0]?.id ?? "";
    }
    defaults.iosBackend = "native";
    defaults.androidBackend = "native";
    return defaults;
  });

  const [multiSelections, setMultiSelections] = useState<Record<string, string[]>>({
    video: [],
  });

  const [toggles, setToggles] = useState<Record<string, boolean>>(() => {
    const t: Record<string, boolean> = {};
    for (const f of TOGGLE_FEATURES) t[f.id] = f.enabled;
    t.perItemPinned = false;
    t.perItemIgnoreHeaders = false;
    t.ignoreServerHeaders = false;
    t.serviceWorker = false;
    return t;
  });

  const [numbers, setNumbers] = useState<Record<string, number>>(() => {
    const n: Record<string, number> = {};
    for (const o of NUMBER_OPTIONS) n[o.id] = o.value;
    for (const t of TOGGLE_FEATURES) {
      for (const c of t.children ?? []) n[c.id] = c.value;
    }
    n[DECAY_HALFLIFE_OPTION.id] = DECAY_HALFLIFE_OPTION.value;
    for (const d of DECAY_WEIGHT_OPTIONS) n[d.id] = d.value;
    n.perItemTtl = 0;
    return n;
  });

  const ctx: ConfigContext = useMemo(
    () => ({ platform, targetPlatforms, singleSelections, multiSelections, toggles, numbers }),
    [platform, targetPlatforms, singleSelections, multiSelections, toggles, numbers],
  );

  const jsActive = isJsCore(ctx);
  const nativeActive = isCppCore(ctx);
  const hybridActive = isHybrid(ctx);
  const isDecaySelected = ctx.singleSelections.eviction === "decay";

  const handleSingleSelect = useCallback((sectionId: string, choiceId: string) => {
    setSingleSelections((prev) => ({ ...prev, [sectionId]: choiceId }));
  }, []);

  const handleMultiSelect = useCallback((sectionId: string, choiceId: string) => {
    setMultiSelections((prev) => {
      const current = prev[sectionId] ?? [];
      const next = current.includes(choiceId)
        ? current.filter((id) => id !== choiceId)
        : [...current, choiceId];
      return { ...prev, [sectionId]: next };
    });
  }, []);

  const handleToggle = useCallback((id: string) => {
    setToggles((prev) => ({ ...prev, [id]: !prev[id] }));
  }, []);

  const handleNumberChange = useCallback((id: string, value: number) => {
    setNumbers((prev) => ({ ...prev, [id]: value }));
  }, []);

  const handleTargetToggle = useCallback((id: string) => {
    setTargetPlatforms((prev) =>
      prev.includes(id) ? prev.filter((t) => t !== id) : [...prev, id],
    );
  }, []);

  const setTtlMode = useCallback((mode: TtlMode) => {
    if (mode === "server-driven") {
      setNumbers((prev) => ({ ...prev, defaultTTL: 0 }));
      setToggles((prev) => ({ ...prev, ignoreServerHeaders: false }));
    } else if (mode === "explicit") {
      setNumbers((prev) => ({ ...prev, defaultTTL: prev.defaultTTL > 0 ? prev.defaultTTL : 7 }));
      setToggles((prev) => ({ ...prev, ignoreServerHeaders: false }));
    } else {
      setNumbers((prev) => ({ ...prev, defaultTTL: 0 }));
      setToggles((prev) => ({ ...prev, ignoreServerHeaders: true }));
    }
  }, []);

  const ttlMode = deriveTtlMode(ctx);

  const code = useMemo(() => generateCode(ctx), [ctx]);

  return (
    <div className="cfg-page">
      <div className="cfg-header">
        <h1>Stack Configurator</h1>
        <p className="cfg-subtitle">
          Select your platform, pick your features, get production-ready code.
          Every option is clickable. Every combination works.
        </p>
      </div>

      <div className="cfg-layout">
        {/* Left: Pickers */}
        <div className="cfg-pickers">

          {/* Platform */}
          <div className="cfg-section cfg-platform-section">
            <div className="cfg-section-header">
              <span className="cfg-section-icon">{"\uD83D\uDCE6"}</span>
              <div>
                <h3 className="cfg-section-title">Platform & Framework</h3>
                <p className="cfg-section-desc">Choose where your app runs</p>
              </div>
            </div>
            {PLATFORM_GROUPS.map((group) => (
              <div key={group} className="cfg-platform-group">
                <div className="cfg-platform-group-label">{group}</div>
                <div className="cfg-pills">
                  {PLATFORMS.filter((p) => p.group === group).map((p) => (
                    <button
                      key={p.id}
                      className={`cfg-pill cfg-pill-platform${platform === p.id ? " selected" : ""}`}
                      onClick={() => setPlatform(p.id)}
                      title={p.description}
                    >
                      <span className="cfg-pill-icon">{p.icon}</span>
                      <span>{p.label}</span>
                    </button>
                  ))}
                </div>
              </div>
            ))}
          </div>

          {/* Hybrid target platforms */}
          {hybridActive && (
            <div className="cfg-section">
              <div className="cfg-section-header">
                <span className="cfg-section-icon">{"\uD83C\uDFAF"}</span>
                <div>
                  <h3 className="cfg-section-title">Target Platforms</h3>
                  <p className="cfg-section-desc">Which platforms will your {platform === "react-native" ? "React Native" : platform === "flutter" ? "Flutter" : "Ionic"} app run on?</p>
                </div>
                <span className="cfg-section-mode">pick many</span>
              </div>
              <div className="cfg-pills">
                {HYBRID_TARGETS.map((t) => (
                  <button
                    key={t.id}
                    className={`cfg-pill${targetPlatforms.includes(t.id) ? " selected" : ""}`}
                    onClick={() => handleTargetToggle(t.id)}
                  >
                    <span className="cfg-pill-icon">{t.icon}</span>
                    <span>{t.label}</span>
                  </button>
                ))}
              </div>
              {platform === "react-native" && (targetPlatforms.includes("ios") || targetPlatforms.includes("android")) && (
                <div className="cfg-backend-pickers">
                  {targetPlatforms.includes("ios") && (
                    <div className="cfg-backend-row">
                      <span className="cfg-backend-label">{"\uD83C\uDF4F"} iOS backend:</span>
                      <div className="cfg-pills cfg-pills-compact">
                        <button className={`cfg-pill cfg-pill-sm${singleSelections.iosBackend !== "js" ? " selected" : ""}`} onClick={() => handleSingleSelect("iosBackend", "native")}>
                          Native (C++)
                        </button>
                        <button className={`cfg-pill cfg-pill-sm${singleSelections.iosBackend === "js" ? " selected" : ""}`} onClick={() => handleSingleSelect("iosBackend", "js")}>
                          JS Engine
                        </button>
                      </div>
                    </div>
                  )}
                  {targetPlatforms.includes("android") && (
                    <div className="cfg-backend-row">
                      <span className="cfg-backend-label">{"\uD83E\uDD16"} Android backend:</span>
                      <div className="cfg-pills cfg-pills-compact">
                        <button className={`cfg-pill cfg-pill-sm${singleSelections.androidBackend !== "js" ? " selected" : ""}`} onClick={() => handleSingleSelect("androidBackend", "native")}>
                          Native (C++)
                        </button>
                        <button className={`cfg-pill cfg-pill-sm${singleSelections.androidBackend === "js" ? " selected" : ""}`} onClick={() => handleSingleSelect("androidBackend", "js")}>
                          JS Engine
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {/* Core engine indicator */}
          <div className="cfg-engines">
            <div className={`cfg-engine${jsActive ? " active" : ""}`}>
              <span className="cfg-engine-dot js" />
              <span>JS Core</span>
              <span className="cfg-engine-detail">media-cache (npm)</span>
            </div>
            <div className={`cfg-engine${nativeActive ? " active" : ""}`}>
              <span className="cfg-engine-dot cpp" />
              <span>C++ Core</span>
              <span className="cfg-engine-detail">libmediacache</span>
            </div>
          </div>

          <div className="cfg-divider"><span>Configuration</span></div>

          {/* Global number options */}
          <div className="cfg-section">
            <div className="cfg-section-header">
              <span className="cfg-section-icon">{"\u2699\uFE0F"}</span>
              <div>
                <h3 className="cfg-section-title">General</h3>
                <p className="cfg-section-desc">Cache size, concurrency, and TTL</p>
              </div>
            </div>
            <div className="cfg-numbers-grid">
              {NUMBER_OPTIONS.map((opt) => (
                <NumberStepper
                  key={opt.id}
                  opt={opt}
                  value={numbers[opt.id] ?? opt.value}
                  onChange={(v) => handleNumberChange(opt.id, v)}
                />
              ))}
            </div>
            {(numbers.defaultTTL ?? 0) === 0 && !toggles.ignoreServerHeaders && (
              <div className="cfg-ttl-zero-hint">0 = use server headers (Cache-Control / Expires)</div>
            )}

            <div className="cfg-toggle-inline" onClick={() => handleToggle("ignoreServerHeaders")}>
              <div className={`cfg-switch small${toggles.ignoreServerHeaders ? " on" : ""}`}>
                <div className="cfg-switch-thumb" />
              </div>
              <div>
                <span>Ignore Server Cache Headers</span>
                <p className="cfg-toggle-desc">Bypass Cache-Control / Expires headers globally. Content is cached indefinitely unless you set an explicit TTL.</p>
              </div>
            </div>

            <div className="cfg-ttl-explainer">
              <div className="cfg-section-header">
                <span className="cfg-section-icon">{"\u23F0"}</span>
                <div>
                  <h3 className="cfg-section-title">TTL Resolution</h3>
                  <p className="cfg-section-desc">How freshness is determined — click a mode to configure</p>
                </div>
              </div>
              <div className="cfg-explainer-grid">
                <div className={`cfg-explainer-card${ttlMode === "server-driven" ? " active" : ""}`} onClick={() => setTtlMode("server-driven")}>
                  <strong>Server-Driven</strong> <span className="cfg-explainer-default">default</span> — Leave TTL unset. <code>Cache-Control</code> / <code>Expires</code> headers drive freshness. If no headers are present, content is cached indefinitely.
                </div>
                <div className={`cfg-explainer-card${ttlMode === "explicit" ? " active" : ""}`} onClick={() => setTtlMode("explicit")}>
                  <strong>Explicit</strong> — Set <code>defaultTTL</code>. You control freshness. Server headers are completely ignored.
                </div>
                <div className={`cfg-explainer-card${ttlMode === "cache-everything" ? " active" : ""}`} onClick={() => setTtlMode("cache-everything")}>
                  <strong>Cache-Everything</strong> — Set <code>ignoreServerHeaders: true</code>. Content cached indefinitely. Only evicted by size/policy.
                </div>
              </div>
              <div className="cfg-ttl-cascade">
                <strong>Resolution cascade</strong> (first match wins):
                <ol>
                  <li>Per-request <code>ttl</code> (if set, headers ignored)</li>
                  <li>Config <code>defaultTTL</code> (if set, headers ignored)</li>
                  <li><code>ignoreServerHeaders: true</code> — cache indefinitely</li>
                  <li>Server headers (<code>Cache-Control</code>, then <code>Expires</code>)</li>
                  <li>No TTL, no headers — cache indefinitely</li>
                </ol>
                <p className="cfg-ttl-cascade-note">Your explicit settings always win. Server headers are a fallback, never a co-pilot.</p>
              </div>
            </div>
          </div>

          {/* JS Core features */}
          {jsActive &&
            JS_FEATURES.map((section) => {
              if (section.showWhen && !section.showWhen(ctx)) return null;
              const node = section.mode === "many" ? (
                <PillPicker
                  key={section.id}
                  section={section}
                  selected={multiSelections[section.id] ?? []}
                  onSelect={(id) => handleMultiSelect(section.id, id)}
                  multi
                />
              ) : (
                <PillPicker
                  key={section.id}
                  section={section}
                  selected={singleSelections[section.id] ?? ""}
                  onSelect={(id) => handleSingleSelect(section.id, id)}
                />
              );

              return (
                <div key={section.id}>
                  {node}
                  {section.id === "eviction" && (
                    <div className="cfg-eviction-explainer">
                      <div className="cfg-explainer-grid">
                        <div className={`cfg-explainer-card${ctx.singleSelections.eviction === "decay" ? " active" : ""}`} onClick={() => handleSingleSelect("eviction", "decay")}>
                          <strong>Decay</strong> <span className="cfg-explainer-default">default</span> — Combines recency and frequency using exponential decay. Each access boosts the entry's score, but that score naturally fades over time (controlled by the half-life). Adapts to changing usage patterns — an item that was popular last week but unused this week will gracefully lose priority. Optional size and age weights let you further tune the trade-off.
                        </div>
                        <div className={`cfg-explainer-card${ctx.singleSelections.eviction === "lru" ? " active" : ""}`} onClick={() => handleSingleSelect("eviction", "lru")}>
                          <strong>LRU</strong> — Evicts the entry that was <em>accessed longest ago</em>. Simple and predictable. Works well when recent access is a good predictor of future access. No configuration needed.
                        </div>
                        <div className={`cfg-explainer-card${ctx.singleSelections.eviction === "lfu" ? " active" : ""}`} onClick={() => handleSingleSelect("eviction", "lfu")}>
                          <strong>LFU</strong> — Evicts the entry with the <em>fewest total accesses</em>. Keeps permanently popular items. Can be slow to adapt if access patterns change, since old popular items hold their counts.
                        </div>
                      </div>
                    </div>
                  )}
                  {/* Decay config inputs shown inline after eviction picker */}
                  {section.id === "eviction" && isDecaySelected && (
                    <div className="cfg-section cfg-decay-config">
                      <div className="cfg-section-header">
                        <span className="cfg-section-icon">{"\u2699\uFE0F"}</span>
                        <div>
                          <h3 className="cfg-section-title">Decay Settings</h3>
                          <p className="cfg-section-desc">
                            The decay algorithm computes <code>score × exp(weight × value)</code> per entry.
                            Lowest score = evicted first. Weights multiply the score: positive protects, negative penalizes.
                          </p>
                        </div>
                      </div>
                      <div className="cfg-numbers-grid">
                        <NumberStepper
                          opt={DECAY_HALFLIFE_OPTION}
                          value={numbers.decayHalfLife ?? 7}
                          onChange={(v) => handleNumberChange("decayHalfLife", v)}
                        />
                        <div className="cfg-decay-hint">
                          How quickly unused entries lose their score. After {numbers.decayHalfLife ?? 7} day{(numbers.decayHalfLife ?? 7) !== 1 ? "s" : ""} without access, an entry's base score drops to 50%.
                        </div>
                      </div>
                      <div className="cfg-numbers-grid">
                        {DECAY_WEIGHT_OPTIONS.map((opt) => (
                          <div key={opt.id} className="cfg-decay-weight-row">
                            <NumberStepper
                              opt={opt}
                              value={numbers[opt.id] ?? opt.value}
                              onChange={(v) => handleNumberChange(opt.id, v)}
                            />
                            <div className="cfg-decay-hint">
                              {describeDecayWeight(opt.id, numbers[opt.id] ?? 0)}
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                  {section.id === "eviction" && (
                    <EvictionSimulation
                      policy={ctx.singleSelections.eviction ?? "decay"}
                      halfLifeDays={numbers.decayHalfLife ?? 7}
                      sizeWeight={numbers.decaySizeWeight ?? 0}
                      ageWeight={numbers.decayAgeWeight ?? 0}
                      maxSizeMB={numbers.maxSize ?? 500}
                    />
                  )}
                </div>
              );
            })}

          {/* Native features */}
          {nativeActive &&
            NATIVE_FEATURES.map((section) => (
              <PillPicker
                key={section.id}
                section={section}
                selected={singleSelections[section.id] ?? ""}
                onSelect={(id) => handleSingleSelect(section.id, id)}
              />
            ))}

          <div className="cfg-divider"><span>Advanced Features</span></div>

          {/* Toggle features */}
          {TOGGLE_FEATURES.map((opt) => {
            const isDisabled = opt.disabledWhen?.(ctx) ?? false;
            return (
              <ToggleSwitch
                key={opt.id}
                option={opt}
                enabled={toggles[opt.id] ?? false}
                onToggle={() => handleToggle(opt.id)}
                numbers={numbers}
                onNumberChange={handleNumberChange}
                disabled={isDisabled}
                disabledMessage={isDisabled ? opt.disabledMessage : undefined}
              />
            );
          })}

          {/* Retry backoff */}
          {toggles.retry && (
            <PillPicker
              section={RETRY_BACKOFF}
              selected={singleSelections.retryBackoff ?? "exponential"}
              onSelect={(id) => handleSingleSelect("retryBackoff", id)}
            />
          )}

          {jsActive && (
            <div className="cfg-section">
              <div className="cfg-section-header">
                <span className="cfg-section-icon">{"\uD83D\uDD27"}</span>
                <div>
                  <h3 className="cfg-section-title">Service Worker</h3>
                  <p className="cfg-section-desc">Optional — intercept fetch requests for true offline support and instant cache hits</p>
                </div>
              </div>
              <div className="cfg-toggle-inline" onClick={() => handleToggle("serviceWorker")}>
                <div className={`cfg-switch small${toggles.serviceWorker ? " on" : ""}`}>
                  <div className="cfg-switch-thumb" />
                </div>
                <span>Enable Service Worker</span>
              </div>
              {toggles.serviceWorker && (
                <div className="cfg-sw-details">
                  <ul className="cfg-sw-explainer-list">
                    <li><strong>Scope</strong> controls which paths the SW intercepts</li>
                    <li>The SW serves cached responses before network — instant loads</li>
                    <li><code>cache.get()</code> works the same with or without the SW</li>
                    <li>Without a SW, <code>cache.get()</code> returns blob URLs; with a SW, it returns the original URL (intercepted transparently)</li>
                  </ul>
                </div>
              )}
            </div>
          )}

          <div className="cfg-divider"><span>Per-Item Options</span></div>

          <PillPicker
            section={PER_ITEM_STRATEGIES}
            selected={singleSelections.perItemStrategy ?? "inherit"}
            onSelect={(id) => handleSingleSelect("perItemStrategy", id)}
          />

          <div className="cfg-section">
            <div className="cfg-section-header">
              <span className="cfg-section-icon">{"\uD83D\uDD27"}</span>
              <div>
                <h3 className="cfg-section-title">Per-Item Settings</h3>
              </div>
            </div>
            <div className="cfg-numbers-grid">
              <NumberStepper
                opt={{ id: "perItemTtl", label: "TTL (days)", icon: "\u23F1\uFE0F", value: 0, min: 0, max: 365, step: 1, unit: "days" }}
                value={numbers.perItemTtl ?? 0}
                onChange={(v) => handleNumberChange("perItemTtl", v)}
              />
            </div>
            <div className="cfg-toggle-inline" onClick={() => handleToggle("perItemPinned")}>
              <div className={`cfg-switch small${toggles.perItemPinned ? " on" : ""}`}>
                <div className="cfg-switch-thumb" />
              </div>
              <span>Pin entry (exclude from eviction & sweeps)</span>
            </div>
            <div className="cfg-toggle-inline" onClick={() => handleToggle("perItemIgnoreHeaders")}>
              <div className={`cfg-switch small${toggles.perItemIgnoreHeaders ? " on" : ""}`}>
                <div className="cfg-switch-thumb" />
              </div>
              <span>Ignore server cache headers</span>
            </div>
          </div>
        </div>

        {/* Right: Code Output */}
        <div className="cfg-code-panel">
          <div className="cfg-code-sticky">
            <div className="cfg-code-title">Generated Code</div>
            <CodePanel code={code.install} label="Install" />
            <CodePanel code={code.init} label="Initialize" />
            <CodePanel code={code.usage} label="Usage" />
            <CodePanel code={code.perItem} label="Per-Item" />
            {code.sw && <CodePanel code={code.sw} label="Service Worker (sw.js)" />}
          </div>
        </div>
      </div>
    </div>
  );
}
