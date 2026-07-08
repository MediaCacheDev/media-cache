import { useState, useCallback, useMemo, useEffect, useRef } from "react";
import type { IconType } from "react-icons";
import {
  SiReact,
  SiVuedotjs,
  SiAngular,
  SiSvelte,
  SiSolid,
  SiPreact,
  SiJavascript,
  SiFlutter,
  SiIonic,
  SiApple,
  SiAndroid,
  SiCplusplus,
} from "react-icons/si";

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

interface TextOption {
  id: string;
  label: string;
  icon: string;
  placeholder: string;
  helper?: string;
  monospace?: boolean;
  showWhen?: (ctx: ConfigContext) => boolean;
}

interface ConfigContext {
  platform: string;
  targetPlatforms: string[];
  singleSelections: Record<string, string>;
  multiSelections: Record<string, string[]>;
  toggles: Record<string, boolean>;
  numbers: Record<string, number>;
  texts: Record<string, string>;
}

// ─── Helpers ────────────────────────────────────────────────────────────────

function isJsCore(ctx: ConfigContext): boolean {
  const p = ctx.platform;
  if (["react", "vue", "angular", "svelte", "solid", "preact", "vanilla"].includes(p)) return true;
  // Flutter intentionally excluded from the web-target check below: it
  // ships only to iOS + Android in this configurator (Flutter web exists
  // upstream but the cache plugin doesn't support it).
  if (["react-native", "ionic"].includes(p) && ctx.targetPlatforms.includes("web")) return true;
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
  // Flutter never collapses to web-only - its only targets are iOS + Android.
  if (p === "flutter") return false;
  if (isHybrid(ctx) && ctx.targetPlatforms.length === 1 && ctx.targetPlatforms[0] === "web") return true;
  return false;
}

/** Hybrid targets that are valid for the current platform. */
function allowedHybridTargets(platform: string): { id: string; label: string; icon: string }[] {
  // Flutter only ships to iOS + Android in this cache (no Flutter Web).
  if (platform === "flutter") return HYBRID_TARGETS.filter((t) => t.id !== "web");
  return HYBRID_TARGETS;
}

// ─── Platform Logos ─────────────────────────────────────────────────────────
//
// Brand-coloured Simple Icons SVGs from `react-icons/si`. Keyed by platform
// id. RN reuses the React mark (no official RN-specific Simple Icon).

const PLATFORM_LOGOS: Record<string, { Icon: IconType; color: string }> = {
  react: { Icon: SiReact, color: "#61DAFB" },
  vue: { Icon: SiVuedotjs, color: "#4FC08D" },
  angular: { Icon: SiAngular, color: "#DD0031" },
  svelte: { Icon: SiSvelte, color: "#FF3E00" },
  solid: { Icon: SiSolid, color: "#2C4F7C" },
  preact: { Icon: SiPreact, color: "#673AB8" },
  vanilla: { Icon: SiJavascript, color: "#F7DF1E" },
  "react-native": { Icon: SiReact, color: "#61DAFB" },
  flutter: { Icon: SiFlutter, color: "#02569B" },
  ionic: { Icon: SiIonic, color: "#3880FF" },
  ios: { Icon: SiApple, color: "#A2AAAD" },
  android: { Icon: SiAndroid, color: "#3DDC84" },
  "desktop-cpp": { Icon: SiCplusplus, color: "#00599C" },
};

function PlatformLogo({ id, size = 18 }: { id: string; size?: number }) {
  const entry = PLATFORM_LOGOS[id];
  if (!entry) return null;
  const { Icon, color } = entry;
  return <Icon size={size} color={color} aria-hidden="true" />;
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
  { id: "flutter", label: "Flutter", icon: "\uD83E\uDC36", group: "Hybrid", description: "Dart on iOS + Android via FFI/channels (no web target)" },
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
      { id: "cache-api", label: "Cache API", icon: "\uD83D\uDCBE", isDefault: true, importLine: 'import { CacheApiStorageAdapter } from "media-cache/web";', configEntry: "storage: new CacheApiStorageAdapter()", description: "Default on the web - HTTP-style cache, SW-friendly" },
      { id: "indexeddb", label: "IndexedDB", icon: "\uD83D\uDDC4\uFE0F", importLine: 'import { IndexedDBStorageAdapter } from "media-cache/web";', configEntry: 'storage: new IndexedDBStorageAdapter({ dbName: "my-cache" })', description: "Browser IndexedDB - large capacity, async" },
      { id: "memory", label: "Memory", icon: "\uD83E\uDDE0", importLine: 'import { MemoryStorageAdapter } from "media-cache";', configEntry: "storage: new MemoryStorageAdapter()", description: "In-memory only - fast, lost on refresh" },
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
        description: "Time-weighted decay - balances recency, frequency, and size",
        importLine: 'import { DecayEvictionPolicy } from "media-cache";',
        dynamicConfig: true,
        configEntry: "evictionPolicy: new DecayEvictionPolicy({})",
      },
      { id: "lru", label: "LRU", icon: "\uD83D\uDD04", description: "Least Recently Used - evicts oldest-accessed first", importLine: 'import { LRUEvictionPolicy } from "media-cache";', configEntry: "evictionPolicy: new LRUEvictionPolicy()" },
      { id: "lfu", label: "LFU", icon: "\uD83D\uDCCA", description: "Least Frequently Used - evicts least-accessed first", importLine: 'import { LFUEvictionPolicy } from "media-cache";', configEntry: "evictionPolicy: new LFUEvictionPolicy()" },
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
      { id: "fetch", label: "fetch (default)", icon: "\uD83C\uDF10", isDefault: true, description: "Built-in Fetch API - zero dependencies" },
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
    description: "Bind cache state to your app's state layer (gated by the section switch)",
    // The "none" pill is deliberately gone - not picking a binding is
    // the off state. The picker itself is hidden until the user flips
    // the `stateEnabled` toggle on (handled in the render path).
    showWhen: (ctx) => ctx.toggles.stateEnabled === true,
    choices: [
      { id: "cache-store", label: "CacheStore", icon: "\uD83D\uDCCA", isDefault: true, importLine: 'import { createCacheStore } from "media-cache";', setupCode: "const store = createCacheStore(cache);\nstore.subscribe(() => console.log(store.getSnapshot()));", description: "Built-in observable store - reactive snapshot of the cache index, drives all the framework hooks" },
      { id: "redux", label: "Redux", icon: "\uD83D\uDFE3", packages: ["redux"], importLine: 'import { createReduxBinding, mediaCacheReducer } from "media-cache";', setupCode: "// Add mediaCacheReducer to your Redux store\n// createReduxBinding(cache, store);", description: "Redux store binding - dispatches MEDIA_CACHE/* actions on every cache event" },
      { id: "zustand", label: "Zustand", icon: "\uD83D\uDC3B", packages: ["zustand"], importLine: 'import { createZustandSlice } from "media-cache";', setupCode: "const useCacheStore = createZustandSlice(cache);", description: "Zustand store slice" },
      { id: "mobx", label: "MobX", icon: "\uD83E\uDDEA", packages: ["mobx"], importLine: 'import { createMobxBinding } from "media-cache";', setupCode: "const cacheStore = createMobxBinding(cache);", description: "MobX observable binding" },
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

// ─── Hook Catalog (per framework) ───────────────────────────────────────────
//
// Drives the `Hooks` opt-in section + the generated Usage snippet. Each
// entry maps a hook id (stable across the Configurator) to per-framework
// metadata: the import line, the renderer that produces the usage code
// block, and a description shown in the picker. Frameworks that aren't
// listed here fall back to the default "no hooks" path - the Usage
// snippet keeps showing the imperative `cache.get(...)` example.

interface HookDef {
  id: string;
  label: string;
  description: string;
  importLine?: string;
  /**
   * Builds the Usage snippet body. `verbose=true` adds inline-default
   * annotations to options like `everyMs` / `deltaPercent`.
   */
  render: (verbose: boolean) => string;
}

const REACT_HOOKS: HookDef[] = [
  {
    id: "useCachedMedia",
    label: "useCachedMedia",
    description: "Resolves to a render-ready { src, version, loading, error, status, entry } - the everyday choice.",
    importLine: 'import { CacheProvider, useCachedMedia } from "media-cache/react";',
    render: () => `function CachedImage({ url }) {
  const { src, loading, error } = useCachedMedia(url);
  if (loading) return <div>Loading\u2026</div>;
  if (error) return <div>Failed: {error.message}</div>;
  return <img src={src ?? undefined} alt="" />;
}

// Wrap your tree once at the root:
// <CacheProvider value={cache}><App /></CacheProvider>`,
  },
  {
    id: "useCachedSrc",
    label: "useCachedSrc",
    description: "Just the resolved URL string - minimal re-renders, ideal when you don't need the loading state.",
    importLine: 'import { useCachedSrc } from "media-cache/react";',
    render: () => `function CachedImage({ url }) {
  const src = useCachedSrc(url);
  return src ? <img src={src} alt="" /> : null;
}`,
  },
  {
    id: "useCachedEntry",
    label: "useCachedEntry",
    description: "Returns the raw StoreEntry - access durable fields (size, etag, expiresAt, tags, \u2026) plus { src, error }.",
    importLine: 'import { useCachedEntry } from "media-cache/react";',
    render: () => `function PhotoMeta({ url }) {
  const entry = useCachedEntry(url);
  if (!entry) return null;
  return (
    <span>
      {entry.size}\u00A0bytes \u00B7 cached {new Date(entry.createdAt).toLocaleString()}
    </span>
  );
}`,
  },
  {
    id: "useCacheDownload",
    label: "useCacheDownload",
    description: "Live progress for a single key - lazy emission + throttling. Returns DownloadState | null.",
    importLine: 'import { useCacheDownload } from "media-cache/react";',
    render: (v) => `function ProgressBar({ url }) {
  const dl = useCacheDownload(url${v ? `, { everyMs: 100 /* default */, deltaPercent: 0 /* default */ }` : `, { everyMs: 100 }`});
  if (!dl || dl.status !== "downloading") return null;
  return <progress value={dl.percent ?? 0} max={1} />;
}`,
  },
  {
    id: "useCacheState",
    label: "useCacheState",
    description: "Subscribes to the entire CacheSnapshot - use sparingly (whole-tree re-renders).",
    importLine: 'import { useCacheState } from "media-cache/react";',
    render: () => `function CacheStats() {
  const s = useCacheState();
  return (
    <div>
      {s.metrics.cacheHits}\u00A0hits /
      {s.metrics.cacheMisses}\u00A0misses\u00A0\u00B7
      {s.activeCount}\u00A0downloads
    </div>
  );
}`,
  },
  {
    id: "withCachedMedia",
    label: "withCachedMedia (HOC)",
    description: "Class-component wrapper that injects { cachedMedia } as a prop.",
    importLine: 'import { withCachedMedia } from "media-cache/react";',
    render: () => `class Photo extends Component {
  render() {
    const { cachedMedia } = this.props;
    if (cachedMedia.loading) return <Spinner />;
    return <img src={cachedMedia.src ?? undefined} alt="" />;
  }
}

export default withCachedMedia((p) => p.url)(Photo);`,
  },
];

// Preact's bare hooks take `cache` explicitly (no React-style
// context lookup) plus the runtime-hooks blob (`preact/hooks`) as
// the trailing arg. The store/registry layer stays implicit — the
// default per-cache CacheStore is used unless you wrap with
// `<StoreProvider>` for advanced cases.
const PREACT_HOOKS: HookDef[] = [
  {
    id: "useCachedMedia",
    label: "useCachedMedia",
    description: "Resolves to a render-ready { src, version, loading, error, status, entry }.",
    importLine: 'import { useCachedMedia } from "media-cache/preact";\nimport * as hooks from "preact/hooks";',
    render: () => `function CachedImage({ url }) {
  const { src, loading, error } = useCachedMedia(cache, url, undefined, hooks);
  if (loading) return <div>Loading\u2026</div>;
  if (error) return <div>Failed: {error.message}</div>;
  return <img src={src ?? undefined} alt="" />;
}`,
  },
  {
    id: "useCachedSrc",
    label: "useCachedSrc",
    description: "Just the resolved URL string - minimal re-renders.",
    importLine: 'import { useCachedSrc } from "media-cache/preact";\nimport * as hooks from "preact/hooks";',
    render: () => `function CachedImage({ url }) {
  const src = useCachedSrc(cache, url, undefined, hooks);
  return src ? <img src={src} alt="" /> : null;
}`,
  },
  {
    id: "useCachedEntry",
    label: "useCachedEntry",
    description: "Raw StoreEntry - durable fields plus { src, error }.",
    importLine: 'import { useCachedEntry } from "media-cache/preact";\nimport * as hooks from "preact/hooks";',
    render: () => `function PhotoMeta({ url }) {
  const entry = useCachedEntry(cache, url, undefined, hooks);
  if (!entry) return null;
  return <span>{entry.size}\u00A0bytes</span>;
}`,
  },
  {
    id: "useCacheDownload",
    label: "useCacheDownload",
    description: "Live progress for a single key - lazy emission + throttling.",
    importLine: 'import { useCacheDownload } from "media-cache/preact";\nimport * as hooks from "preact/hooks";',
    render: (v) => `function ProgressBar({ url }) {
  const dl = useCacheDownload(cache, url${v ? `, { everyMs: 100 /* default */, deltaPercent: 0 /* default */ }` : `, { everyMs: 100 }`}, hooks);
  if (!dl || dl.status !== "downloading") return null;
  return <progress value={dl.percent ?? 0} max={1} />;
}`,
  },
  {
    id: "useCacheState",
    label: "useCacheState",
    description: "Whole-CacheSnapshot subscription - use sparingly.",
    importLine: 'import { useCacheState } from "media-cache/preact";\nimport * as hooks from "preact/hooks";',
    render: () => `function CacheStats() {
  const s = useCacheState(cache, hooks);
  return <div>{s.metrics.cacheHits}\u00A0hits</div>;
}`,
  },
  {
    id: "withCachedMedia",
    label: "withCachedMedia (HOC)",
    description: "Class-component wrapper that injects { cachedMedia } as a prop.",
    importLine: 'import { withCachedMedia } from "media-cache/preact";',
    render: () => `class Photo extends Component {
  render() {
    const { cachedMedia } = this.props;
    return <img src={cachedMedia.src ?? undefined} alt="" />;
  }
}

export default withCachedMedia((p) => p.url)(Photo);`,
  },
];

const RN_HOOKS: HookDef[] = [
  {
    id: "useCachedMedia",
    label: "useCachedMedia",
    description: "Render-ready { src, loading, error, status } - resolves the backend from <CacheProvider>.",
    importLine: 'import { useCachedMedia } from "media-cache/react-native";',
    render: () => `function CachedImage({ url }) {
  const { src, loading } = useCachedMedia(url);
  if (loading) return <ActivityIndicator />;
  return <Image source={{ uri: src }} />;
}`,
  },
  {
    id: "useCachedSrc",
    label: "useCachedSrc",
    description: "Minimal-rerender variant - returns just the resolved URL string.",
    importLine: 'import { useCachedSrc } from "media-cache/react-native";',
    render: () => `function CachedImage({ url }) {
  const src = useCachedSrc(url);
  return src ? <Image source={{ uri: src }} /> : null;
}`,
  },
  {
    id: "useCacheDownload",
    label: "useCacheDownload",
    description: "Live progress - lazy emission + throttling, identical to the web flavour.",
    importLine: 'import { useCacheDownload } from "media-cache/react-native";',
    render: (v) => `function ProgressBar({ url }) {
  const dl = useCacheDownload(url${v ? `, { everyMs: 100 /* default */ }` : `, { everyMs: 100 }`});
  if (!dl) return null;
  return <Text>{Math.round((dl.percent ?? 0) * 100)}%</Text>;
}`,
  },
  {
    id: "useCachedEntry",
    label: "useCachedEntry",
    description: "Raw StoreEntry - metadata access without firing a render on every download tick.",
    importLine: 'import { useCachedEntry } from "media-cache/react-native";',
    render: () => `function PhotoMeta({ url }) {
  const entry = useCachedEntry(url);
  return entry ? <Text>{entry.size} bytes</Text> : null;
}`,
  },
  {
    id: "useCacheState",
    label: "useCacheState",
    description: "Whole CacheSnapshot - use for stats / debug surfaces.",
    importLine: 'import { useCacheState } from "media-cache/react-native";',
    render: () => `function CacheStats() {
  const s = useCacheState();
  return <Text>{s.metrics.cacheHits}\u00A0hits</Text>;
}`,
  },
  {
    id: "withCachedMedia",
    label: "withCachedMedia (HOC)",
    description: "Class-component wrapper for legacy RN screens.",
    importLine: 'import { withCachedMedia, CacheProvider } from "media-cache/react-native";',
    render: () => `class Photo extends Component {
  render() {
    const { cachedMedia } = this.props;
    return <Image source={{ uri: cachedMedia.src }} />;
  }
}

export default withCachedMedia((p) => p.url)(Photo);

// At the root: <CacheProvider value={backend}>\u2026</CacheProvider>`,
  },
];

const VUE_HOOKS: HookDef[] = [
  {
    id: "useCachedMedia",
    label: "useCachedMedia",
    description: "Composable that returns reactive refs { src, version, loading, error, status, entry }.",
    importLine: 'import { useCachedMedia } from "media-cache/vue";\nimport * as vue from "vue";',
    render: () => `<script setup>
const { src, loading } = useCachedMedia(cache, "https://cdn.example.com/hero.jpg", undefined, vue);
</script>
<template>
  <div v-if="loading">Loading\u2026</div>
  <img v-else :src="src" alt="Hero" />
</template>`,
  },
  {
    id: "useCachedSrc",
    label: "useCachedSrc",
    description: "Just the URL ref - cheaper re-renders.",
    importLine: 'import { useCachedSrc } from "media-cache/vue";\nimport * as vue from "vue";',
    render: () => `<script setup>
const src = useCachedSrc(cache, "https://cdn.example.com/hero.jpg", undefined, vue);
</script>
<template>
  <img v-if="src" :src="src" alt="" />
</template>`,
  },
  {
    id: "useCacheDownload",
    label: "useCacheDownload",
    description: "Live progress for a single key. Returns Ref<DownloadState | null>.",
    importLine: 'import { useCacheDownload } from "media-cache/vue";\nimport * as vue from "vue";',
    render: (v) => `<script setup>
const dl = useCacheDownload(cache, key${v ? `, { everyMs: 100 /* default */ }` : `, { everyMs: 100 }`}, vue);
</script>
<template>
  <progress v-if="dl?.status === 'downloading'" :value="dl.percent ?? 0" max="1" />
</template>`,
  },
  {
    id: "useCachedEntry",
    label: "useCachedEntry",
    description: "Raw StoreEntry ref - durable fields plus { src, error }.",
    importLine: 'import { useCachedEntry } from "media-cache/vue";\nimport * as vue from "vue";',
    render: () => `<script setup>
const entry = useCachedEntry(cache, key, undefined, vue);
</script>
<template>
  <span v-if="entry">{{ entry.size }} bytes</span>
</template>`,
  },
];

const SOLID_HOOKS: HookDef[] = [
  {
    id: "createCachedMedia",
    label: "createCachedMedia",
    description: "Solid accessor returning { src, version, loading, error, status, entry }.",
    importLine: 'import { createCachedMedia } from "media-cache/solid";',
    render: () => `function CachedImage(props) {
  const media = createCachedMedia(() => props.url);
  return <Show when={media().src}>{(src) => <img src={src()} />}</Show>;
}`,
  },
  {
    id: "createCachedSrc",
    label: "createCachedSrc",
    description: "Cheaper accessor - just the URL signal.",
    importLine: 'import { createCachedSrc } from "media-cache/solid";',
    render: () => `function CachedImage(props) {
  const src = createCachedSrc(() => props.url);
  return <Show when={src()}>{(s) => <img src={s()} />}</Show>;
}`,
  },
  {
    id: "createCacheDownload",
    label: "createCacheDownload",
    description: "Live progress - reactive accessor for a single key.",
    importLine: 'import { createCacheDownload } from "media-cache/solid";',
    render: (v) => `function ProgressBar(props) {
  const dl = createCacheDownload(store, () => props.url${v ? `, () => ({ everyMs: 100 /* default */ })` : `, () => ({ everyMs: 100 })`});
  return <Show when={dl()}>{(d) => <progress value={d().percent ?? 0} max={1} />}</Show>;
}`,
  },
  {
    id: "createCachedEntry",
    label: "createCachedEntry",
    description: "Raw StoreEntry accessor - durable fields plus { src, error }.",
    importLine: 'import { createCachedEntry } from "media-cache/solid";',
    render: () => `function PhotoMeta(props) {
  const entry = createCachedEntry(store, () => props.url);
  return <Show when={entry()}>{(e) => <span>{e().size} bytes</span>}</Show>;
}`,
  },
];

const SVELTE_HOOKS: HookDef[] = [
  {
    id: "createCachedMediaStore",
    label: "createCachedMediaStore",
    description: "Svelte store with { src, version, loading, error, status, entry }.",
    importLine: 'import { createCachedMediaStore } from "media-cache/svelte";',
    render: () => `<script>
  const media = createCachedMediaStore(cache, "https://cdn.example.com/hero.jpg");
</script>
{#if $media.loading}
  <div>Loading\u2026</div>
{:else if $media.src}
  <img src={$media.src} alt="Hero" />
{/if}`,
  },
  {
    id: "cachedSrc",
    label: "cachedSrc (action)",
    description: "Svelte action that wires the cache straight onto an <img> element.",
    importLine: 'import { cachedSrc } from "media-cache/svelte";',
    render: () => `<img use:cachedSrc={{ cache, url: "https://cdn.example.com/hero.jpg" }} alt="Hero" />`,
  },
  {
    id: "createCacheDownloadStore",
    label: "createCacheDownloadStore",
    description: "Live progress store for a single key.",
    importLine: 'import { createCacheDownloadStore } from "media-cache/svelte";',
    render: (v) => `<script>
  const dl = createCacheDownloadStore(store, key${v ? `, { everyMs: 100 /* default */ }` : `, { everyMs: 100 }`});
</script>
{#if $dl?.status === "downloading"}
  <progress value={$dl.percent ?? 0} max="1" />
{/if}`,
  },
  {
    id: "createCachedEntryStore",
    label: "createCachedEntryStore",
    description: "Raw StoreEntry store - durable fields plus { src, error }.",
    importLine: 'import { createCachedEntryStore } from "media-cache/svelte";',
    render: () => `<script>
  const entry = createCachedEntryStore(store, key);
</script>
{#if $entry}<span>{$entry.size} bytes</span>{/if}`,
  },
];

const ANGULAR_HOOKS: HookDef[] = [
  {
    id: "service-watchMedia",
    label: "service.watchMedia()",
    description: "Long-lived Observable<HandleState> with { src, version, loading, error, status, entry }.",
    importLine: 'import { MediaCacheService } from "media-cache/angular";',
    render: () => `@Component({
  template: \`<img *ngIf="state$ | async as s" [src]="s.src" [attr.data-v]="s.version" />\`,
})
export class HeroComponent {
  state$ = inject(MediaCacheService).watchMedia("https://cdn.example.com/hero.jpg");
}`,
  },
  {
    id: "service-getLive",
    label: "service.getLive()",
    description: "One-shot Observable<HandleState> - completes on first non-loading emission.",
    importLine: 'import { MediaCacheService } from "media-cache/angular";',
    render: () => `@Component({
  template: \`<img *ngIf="state$ | async as s" [src]="s.src" />\`,
})
export class HeroComponent {
  state$ = inject(MediaCacheService).getLive("https://cdn.example.com/hero.jpg");
}`,
  },
  {
    id: "service-get",
    label: "service.get()",
    description: "Service method returns an Observable<CachedMedia> - one-shot resolve.",
    importLine: 'import { MediaCacheService } from "media-cache/angular";',
    render: () => `export class HeroComponent {
  constructor(private svc: MediaCacheService) {
    this.svc.get("https://cdn.example.com/hero.jpg").subscribe((media) => {
      this.imgSrc = media.src;
    });
  }
}`,
  },
  {
    id: "service-download",
    label: "service.download()",
    description: "Live progress for a single key. Returns Observable<DownloadState | null>.",
    importLine: 'import { MediaCacheService } from "media-cache/angular";',
    render: (v) => `@Component({
  template: \`<progress *ngIf="dl$ | async as d" [value]="d.percent ?? 0" max="1"></progress>\`,
})
export class ProgressBar {
  dl$ = inject(MediaCacheService).download(this.url${v ? `, { everyMs: 100 /* default */ }` : `, { everyMs: 100 }`});
  @Input() url!: string;
}`,
  },
  {
    id: "service-entry",
    label: "service.entry()",
    description: "Raw StoreEntry stream - durable fields plus { src, error }.",
    importLine: 'import { MediaCacheService } from "media-cache/angular";',
    render: () => `@Component({
  template: \`<span *ngIf="entry$ | async as e">{{ e.size }} bytes</span>\`,
})
export class PhotoMeta {
  entry$ = inject(MediaCacheService).entry(this.url);
  @Input() url!: string;
}`,
  },
];

function hooksFor(platform: string): HookDef[] {
  switch (platform) {
    case "react":         return REACT_HOOKS;
    case "preact":        return PREACT_HOOKS;
    case "react-native":  return RN_HOOKS;
    case "vue":           return VUE_HOOKS;
    case "solid":         return SOLID_HOOKS;
    case "svelte":        return SVELTE_HOOKS;
    case "angular":       return ANGULAR_HOOKS;
    default:              return [];
  }
}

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
  if (value === 0) return "Neutral - no effect on eviction score";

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
// Total: ~562 MB - exceeds a typical 500 MB budget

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
    id: "proactiveSweep",
    label: "Proactive Sweep",
    icon: "\uD83E\uDDF9",
    enabled: false,
    description: "Periodically clean storage below a target percentage",
    disabledWhen: (ctx) => isWebOnly(ctx),
    disabledMessage: "Native only - requires background workers (Android WorkManager / iOS BGTaskScheduler)",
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
    disabledMessage: "Native only - requires background scheduling on iOS/Android",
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

/**
 * Picker defaults aligned with the runtime defaults across every binding
 * (JS core, Swift, Kotlin, Capacitor, Flutter, React Native). When a
 * picker sits at its canonical default the corresponding line is omitted
 * from the "minimal" generated code.
 */
const DEFAULT_MAX_CACHE_SIZE_MB = 500;
/** 1 hour in minutes — matches `cleanupIntervalMs: 3_600_000`. */
const DEFAULT_CLEANUP_INTERVAL_MIN = 60;

const NUMBER_OPTIONS: NumberOption[] = [
  { id: "maxSize", label: "Max Cache Size (MB)", icon: "\uD83D\uDCBE", value: DEFAULT_MAX_CACHE_SIZE_MB, min: 50, max: 5000, step: 50, unit: "MB" },
  { id: "maxConcurrent", label: "Max Concurrent Downloads (0 = unlimited)", icon: "\u2B07\uFE0F", value: 0, min: 0, max: 20, step: 1 },
  { id: "defaultTTL", label: "Default TTL (days, 0 = follow server headers)", icon: "\u23F1\uFE0F", value: 0, min: 0, max: 365, step: 1, unit: "days" },
  { id: "cleanupInterval", label: "Cleanup Sweep Interval (min)", icon: "\uD83E\uDDF9", value: DEFAULT_CLEANUP_INTERVAL_MIN, min: 5, max: 1440, step: 5, unit: "min" },
];

// ─── TTL Mode ────────────────────────────────────────────────────────────────

type TtlMode = "server-driven" | "explicit" | "cache-everything";

function deriveTtlMode(ctx: ConfigContext): TtlMode {
  if (ctx.toggles.ignoreServerHeaders) return "cache-everything";
  if ((ctx.numbers.defaultTTL ?? 0) > 0) return "explicit";
  return "server-driven";
}

// ─── Retry & Reconnect (two-lane) ───────────────────────────────────────────
//
// The cache exposes one `RetryConfig` that drives two independent lanes
// (see packages/media-cache/src/retry.ts):
//
//   • Transport lane - failures with no HTTP status (offline, DNS, TCP reset).
//     ENABLED by default. `retryOnReconnect: true`, `reconnectWaitMs: -1`
//     (wait forever for the network), `maxReconnectRetries: 3`.
//
//   • HTTP lane - failures with a status code (4xx / 5xx).
//     DISABLED by default (`maxRetries: 0`). Set `maxRetries > 0` to opt in.
//
// Both lanes share the same backoff curve (`backoff` / `backoffDelay`
// / `maxBackoffDelay` / `backoffJitter`).

const RETRY_BACKOFF_CHOICES: Choice[] = [
  { id: "exponential", label: "Exponential", icon: "\uD83D\uDCC8", isDefault: true, description: "delay * 2^attempt - capped by maxBackoffDelay" },
  { id: "linear", label: "Linear", icon: "\uD83D\uDCCA", description: "delay * (attempt + 1)" },
  { id: "fixed", label: "Fixed", icon: "\uD83D\uDFF0", description: "always delay ms" },
];

const RETRY_DEFAULTS = {
  enabled: true,
  retryOnReconnect: true,
  reconnectWaitSec: -1,        // -1 = forever
  maxReconnectRetries: 3,      // -1 = unlimited
  maxRetriesHttp: 0,           // 0 = HTTP lane disabled
  backoff: "exponential" as const,
  backoffDelayMs: 1000,
  maxBackoffDelayMs: 60_000,
  backoffJitter: 0.2,
} as const;

// ─── Storage Layout & Naming (cache-level) ──────────────────────────────────

const STORAGE_LAYOUT: FeatureSection = {
  id: "layout",
  label: "Storage Layout",
  icon: "\uD83D\uDDC3\uFE0F",
  mode: "one",
  description: "How cacheKey path segments map onto the on-disk / in-storage tree",
  choices: [
    {
      id: "mirror", label: "Mirror", icon: "\uD83C\uDF33", isDefault: true,
      description: "Slashes in the URL or cacheKey become real folders. Best default - group items naturally.",
    },
    {
      id: "flat", label: "Flat", icon: "\uD83D\uDCC4",
      description: "Single directory - every entry is one file at the root. Use for small caches.",
    },
    {
      id: "hashed", label: "Hashed", icon: "#",
      description: "One opaque FNV-1a-64 directory per entry. Use when the key isn't filesystem-safe.",
    },
  ],
};

const DEFAULT_NAMING: FeatureSection = {
  id: "defaultNaming",
  label: "Default Filename Naming",
  icon: "\uD83C\uDFF7\uFE0F",
  mode: "one",
  description: "How cached files are named when the URL/cacheKey doesn't supply a filename",
  choices: [
    {
      id: "original", label: "Original", isDefault: true,
      description: "Use the URL or cacheKey basename verbatim (e.g. \u201chero.jpg\u201d).",
    },
    {
      id: "uuid", label: "UUID",
      description: "Generate a random UUIDv4 per entry. Good for deduplicated, opaque names.",
    },
    {
      id: "custom", label: "Custom",
      description: "Each call must supply its own \u201Cfilename\u201D in PutOptions.",
    },
  ],
};

const MOBILE_LOCATION: FeatureSection = {
  id: "mobileLocation",
  label: "Storage Location",
  icon: "\uD83D\uDCC2",
  mode: "one",
  description: "Where the cache root lives on the device. The runtime default everywhere is \"cache\" - safe, OS-evictable.",
  choices: [
    {
      id: "cache",
      label: "Cache",
      icon: "\uD83D\uDCBE",
      isDefault: true,
      description: "iOS NSCachesDirectory / Android cacheDir / Flutter getTemporaryDirectory(). The OS may evict files here under storage pressure - perfect for media that can be re-downloaded. (Default everywhere.)",
    },
    {
      id: "files",
      label: "Files",
      icon: "\uD83D\uDCC1",
      description: "iOS Application Support / Android filesDir / Flutter getApplicationSupportDirectory(). Persists across OS clean-up, counts toward app storage. Use for caches that are expensive to rebuild.",
    },
    {
      id: "documents",
      label: "Documents",
      icon: "\uD83D\uDCDD",
      description: "iOS NSDocumentDirectory / Android filesDir / Flutter getApplicationDocumentsDirectory(). User-visible on iOS (iCloud-backed by default), survives uninstall on Android only via backup. Use sparingly.",
    },
  ],
};

// ─── Cache-level text inputs ────────────────────────────────────────────────

const CACHE_TEXT_OPTIONS: TextOption[] = [
  {
    id: "name", label: "Cache name", icon: "\uD83C\uDFF7\uFE0F",
    placeholder: "media",
    helper: "Namespace for index keys when sharing a storage backend across multiple caches.",
  },
  {
    id: "basePath", label: "Base path / sub-directory", icon: "\uD83D\uDCC1",
    placeholder: "mediacache",
    monospace: true,
    helper: "Sub-folder under the chosen storage location (or absolute path on desktop / Node).",
  },
];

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

const PER_ITEM_NAMING: FeatureSection = {
  id: "perItemNaming",
  label: "Per-Item Filename Naming",
  icon: "\uD83C\uDFF7\uFE0F",
  mode: "one",
  choices: [
    { id: "inherit", label: "Inherit Default", isDefault: true, description: "Use the cache-level defaultNaming" },
    { id: "original", label: "Original", description: "URL/cacheKey basename" },
    { id: "uuid", label: "UUID", description: "Random UUIDv4" },
    { id: "custom", label: "Custom", description: "Caller supplies filename" },
  ],
};

const PER_ITEM_PRIORITY: FeatureSection = {
  id: "perItemPriority",
  label: "Request Priority",
  icon: "\uD83D\uDD3A",
  mode: "one",
  description: "Hint to the download scheduler when concurrency is capped",
  choices: [
    { id: "default", label: "Default", isDefault: true, description: "Don't set a priority - scheduler decides." },
    { id: "high", label: "High", description: "Above-the-fold, user-visible content." },
    { id: "normal", label: "Normal", description: "Standard download priority." },
    { id: "low", label: "Low", description: "Background, deprioritised behind High/Normal work." },
    { id: "background", label: "Background", description: "Wait until the queue is otherwise idle." },
  ],
};

const PER_ITEM_CREDENTIALS: FeatureSection = {
  id: "perItemCredentials",
  label: "Credentials Mode",
  icon: "\uD83D\uDD10",
  mode: "one",
  description: "How cookies / authorization travel with this request",
  choices: [
    { id: "default", label: "Default", isDefault: true, description: "Inherit the platform default." },
    { id: "omit", label: "Omit", description: "Never send credentials (same as fetch \"omit\")." },
    { id: "same-origin", label: "Same-Origin", description: "Send only on same-origin requests." },
    { id: "include", label: "Include", description: "Always send credentials, even cross-origin." },
  ],
};

// ─── Per-item text inputs ───────────────────────────────────────────────────

const PER_ITEM_TEXT_OPTIONS: TextOption[] = [
  {
    id: "perItemCacheKey", label: "cacheKey override", icon: "\uD83D\uDD11",
    placeholder: "assets/images/hero.jpg",
    monospace: true,
    helper: "Slashes shape the on-disk tree under \u201Cmirror\u201D layout.",
  },
  {
    id: "perItemFilename", label: "filename override", icon: "\uD83D\uDCDD",
    placeholder: "thumb.jpg",
    monospace: true,
    helper: "Replaces the leaf basename. Useful when the URL has no extension.",
  },
  {
    id: "perItemVersion", label: "version (cache-buster)", icon: "\uD83D\uDD22",
    placeholder: "v3",
    monospace: true,
    helper: "Bumping this invalidates the existing entry without changing the URL.",
  },
  {
    id: "perItemTags", label: "tags (comma-separated)", icon: "\uD83C\uDFF7\uFE0F",
    placeholder: "user-content, hero",
    helper: "Free-form tags for cache.invalidateByTag() and analytics.",
  },
  {
    id: "perItemHeaders", label: "headers (k:v per line)", icon: "\uD83D\uDCEC",
    placeholder: "Authorization: Bearer xyz\nX-User: 42",
    monospace: true,
    helper: "Sent with the network request. Excluded from the cache key by default.",
  },
];

// ─── Code Generation ────────────────────────────────────────────────────────

/** Trim a text value; return undefined if blank. */
function getText(ctx: ConfigContext, id: string): string | undefined {
  const v = ctx.texts[id]?.trim();
  return v ? v : undefined;
}

/** Parse comma-separated tags into a deduped array. */
function parseTags(raw?: string): string[] {
  if (!raw) return [];
  return Array.from(
    new Set(
      raw
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  );
}

/** Parse `Key: value` lines into ordered pairs. */
function parseHeaders(raw?: string): Array<[string, string]> {
  if (!raw) return [];
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const idx = line.indexOf(":");
      if (idx < 0) return [line, ""] as [string, string];
      return [line.slice(0, idx).trim(), line.slice(idx + 1).trim()] as [string, string];
    });
}

/** Render a JS/TS object literal of headers. */
function renderJsHeaders(headers: Array<[string, string]>, indent = "    "): string {
  if (headers.length === 0) return "{}";
  return (
    "{\n" +
    headers.map(([k, v]) => `${indent}"${k}": ${JSON.stringify(v)},`).join("\n") +
    "\n" +
    indent.slice(0, -2) +
    "}"
  );
}

/** Resolve the user's retry inputs against `RETRY_DEFAULTS`. */
interface RetryResolved {
  enabled: boolean;
  retryOnReconnect: boolean;
  reconnectWaitSec: number;     // -1 = forever
  maxReconnectRetries: number;  // -1 = unbounded
  maxRetriesHttp: number;
  backoff: "fixed" | "exponential" | "linear";
  backoffDelayMs: number;
  maxBackoffDelayMs: number;
  backoffJitter: number;
  /** True if every effective field equals the default. */
  allDefault: boolean;
  /** True if the user disabled the master switch. */
  fullyDisabled: boolean;
}

function resolveRetry(ctx: ConfigContext): RetryResolved {
  const enabled = ctx.toggles.retryEnabled ?? RETRY_DEFAULTS.enabled;
  const retryOnReconnect = ctx.toggles.retryOnReconnect ?? RETRY_DEFAULTS.retryOnReconnect;
  const reconnectWaitSec = ctx.numbers.reconnectWaitSec ?? RETRY_DEFAULTS.reconnectWaitSec;
  const maxReconnectRetries = ctx.numbers.maxReconnectRetries ?? RETRY_DEFAULTS.maxReconnectRetries;
  const maxRetriesHttp = ctx.numbers.maxRetriesHttp ?? RETRY_DEFAULTS.maxRetriesHttp;
  const backoff = (ctx.singleSelections.backoff ?? RETRY_DEFAULTS.backoff) as RetryResolved["backoff"];
  const backoffDelayMs = ctx.numbers.backoffDelayMs ?? RETRY_DEFAULTS.backoffDelayMs;
  const maxBackoffDelayMs = ctx.numbers.maxBackoffDelayMs ?? RETRY_DEFAULTS.maxBackoffDelayMs;
  const backoffJitter = ctx.numbers.backoffJitter ?? RETRY_DEFAULTS.backoffJitter;

  const allDefault =
    enabled === RETRY_DEFAULTS.enabled &&
    retryOnReconnect === RETRY_DEFAULTS.retryOnReconnect &&
    reconnectWaitSec === RETRY_DEFAULTS.reconnectWaitSec &&
    maxReconnectRetries === RETRY_DEFAULTS.maxReconnectRetries &&
    maxRetriesHttp === RETRY_DEFAULTS.maxRetriesHttp &&
    backoff === RETRY_DEFAULTS.backoff &&
    backoffDelayMs === RETRY_DEFAULTS.backoffDelayMs &&
    maxBackoffDelayMs === RETRY_DEFAULTS.maxBackoffDelayMs &&
    backoffJitter === RETRY_DEFAULTS.backoffJitter;

  return {
    enabled, retryOnReconnect, reconnectWaitSec, maxReconnectRetries,
    maxRetriesHttp, backoff, backoffDelayMs, maxBackoffDelayMs, backoffJitter,
    allDefault, fullyDisabled: !enabled,
  };
}

/** Convert reconnectWaitSec → reconnectWaitMs, preserving -1 as "forever". */
function reconnectMs(r: RetryResolved): number {
  return r.reconnectWaitSec < 0 ? -1 : r.reconnectWaitSec * 1000;
}

/**
 * Render a `retry: { ... }` config entry for the chosen target language,
 * or `null` when every field equals its default (we omit the line entirely
 * to keep generated code free of noise).
 */
function buildRetryEntry(
  ctx: ConfigContext,
  target: "js" | "swift" | "kotlin" | "cpp" | "dart",
  indentSpaces = 2,
  genOpts: GenOpts = DEFAULT_GEN_OPTS,
): string | null {
  const r = resolveRetry(ctx);
  // In minimal mode we collapse the entire entry when nothing diverges
  // from the canonical defaults. In verbose mode we always render the
  // full block so users can see the entire retry surface area, but
  // only the JS target currently has per-line verbose support - native
  // targets fall back to "all default \u2192 omit".
  if (r.allDefault && !(genOpts.verbose && target === "js")) return null;

  const indent = " ".repeat(indentSpaces);
  const inner = " ".repeat(indentSpaces + 2);
  const v = genOpts.verbose;
  const tag = " // default";

  // For each target, only emit fields that differ from the canonical defaults.
  if (target === "js") {
    const lines: string[] = [];
    if (!r.enabled) lines.push(`${inner}enabled: false,`);
    else if (v) lines.push(`${inner}enabled: true,${tag}`);
    if (r.maxRetriesHttp !== RETRY_DEFAULTS.maxRetriesHttp) lines.push(`${inner}maxRetries: ${r.maxRetriesHttp},`);
    else if (v) lines.push(`${inner}maxRetries: ${RETRY_DEFAULTS.maxRetriesHttp},${tag} - HTTP-status retries off`);
    if (r.backoff !== RETRY_DEFAULTS.backoff) lines.push(`${inner}backoff: "${r.backoff}",`);
    else if (v) lines.push(`${inner}backoff: "${RETRY_DEFAULTS.backoff}",${tag}`);
    if (r.backoffDelayMs !== RETRY_DEFAULTS.backoffDelayMs) lines.push(`${inner}backoffDelay: ${r.backoffDelayMs},`);
    else if (v) lines.push(`${inner}backoffDelay: ${RETRY_DEFAULTS.backoffDelayMs},${tag}`);
    if (r.maxBackoffDelayMs !== RETRY_DEFAULTS.maxBackoffDelayMs) lines.push(`${inner}maxBackoffDelay: ${r.maxBackoffDelayMs},`);
    else if (v) lines.push(`${inner}maxBackoffDelay: ${RETRY_DEFAULTS.maxBackoffDelayMs},${tag}`);
    if (r.backoffJitter !== RETRY_DEFAULTS.backoffJitter) lines.push(`${inner}backoffJitter: ${r.backoffJitter},`);
    else if (v) lines.push(`${inner}backoffJitter: ${RETRY_DEFAULTS.backoffJitter},${tag}`);
    if (r.retryOnReconnect !== RETRY_DEFAULTS.retryOnReconnect) lines.push(`${inner}retryOnReconnect: ${r.retryOnReconnect},`);
    else if (v) lines.push(`${inner}retryOnReconnect: ${RETRY_DEFAULTS.retryOnReconnect},${tag}`);
    if (r.reconnectWaitSec !== RETRY_DEFAULTS.reconnectWaitSec) {
      const ms = reconnectMs(r);
      lines.push(`${inner}reconnectWaitMs: ${ms}, // ${ms < 0 ? "wait forever for the network" : `${r.reconnectWaitSec}s`}`);
    } else if (v) {
      lines.push(`${inner}reconnectWaitMs: -1,${tag} - wait forever for the network`);
    }
    if (r.maxReconnectRetries !== RETRY_DEFAULTS.maxReconnectRetries) {
      lines.push(`${inner}maxReconnectRetries: ${r.maxReconnectRetries},${r.maxReconnectRetries < 0 ? " // unbounded" : ""}`);
    } else if (v) {
      lines.push(`${inner}maxReconnectRetries: ${RETRY_DEFAULTS.maxReconnectRetries},${tag}`);
    }
    return `${indent}retry: {\n${lines.join("\n")}\n${indent}},`;
  }

  if (target === "swift") {
    const lines: string[] = [];
    if (!r.enabled) lines.push(`${inner}enabled: false`);
    if (r.maxRetriesHttp !== RETRY_DEFAULTS.maxRetriesHttp) lines.push(`${inner}maxRetries: ${r.maxRetriesHttp}`);
    if (r.backoff !== RETRY_DEFAULTS.backoff) lines.push(`${inner}backoff: .${r.backoff}`);
    if (r.backoffDelayMs !== RETRY_DEFAULTS.backoffDelayMs) lines.push(`${inner}backoffDelay: ${r.backoffDelayMs}`);
    if (r.maxBackoffDelayMs !== RETRY_DEFAULTS.maxBackoffDelayMs) lines.push(`${inner}maxBackoffDelay: ${r.maxBackoffDelayMs}`);
    if (r.backoffJitter !== RETRY_DEFAULTS.backoffJitter) lines.push(`${inner}backoffJitter: ${r.backoffJitter}`);
    if (r.retryOnReconnect !== RETRY_DEFAULTS.retryOnReconnect) lines.push(`${inner}retryOnReconnect: ${r.retryOnReconnect}`);
    if (r.reconnectWaitSec !== RETRY_DEFAULTS.reconnectWaitSec) lines.push(`${inner}reconnectWaitMs: ${reconnectMs(r)}`);
    if (r.maxReconnectRetries !== RETRY_DEFAULTS.maxReconnectRetries) lines.push(`${inner}maxReconnectRetries: ${r.maxReconnectRetries}`);
    return `${indent}retry: RetryConfig(\n${lines.join(",\n")}\n${indent})`;
  }

  if (target === "kotlin") {
    const lines: string[] = [];
    if (!r.enabled) lines.push(`${inner}enabled = false`);
    if (r.maxRetriesHttp !== RETRY_DEFAULTS.maxRetriesHttp) lines.push(`${inner}maxRetries = ${r.maxRetriesHttp}`);
    if (r.backoff !== RETRY_DEFAULTS.backoff) lines.push(`${inner}backoff = RetryBackoff.${r.backoff.toUpperCase()}`);
    if (r.backoffDelayMs !== RETRY_DEFAULTS.backoffDelayMs) lines.push(`${inner}backoffDelay = ${r.backoffDelayMs}L`);
    if (r.maxBackoffDelayMs !== RETRY_DEFAULTS.maxBackoffDelayMs) lines.push(`${inner}maxBackoffDelay = ${r.maxBackoffDelayMs}L`);
    if (r.backoffJitter !== RETRY_DEFAULTS.backoffJitter) lines.push(`${inner}backoffJitter = ${r.backoffJitter}`);
    if (r.retryOnReconnect !== RETRY_DEFAULTS.retryOnReconnect) lines.push(`${inner}retryOnReconnect = ${r.retryOnReconnect}`);
    if (r.reconnectWaitSec !== RETRY_DEFAULTS.reconnectWaitSec) lines.push(`${inner}reconnectWaitMs = ${reconnectMs(r)}L`);
    if (r.maxReconnectRetries !== RETRY_DEFAULTS.maxReconnectRetries) lines.push(`${inner}maxReconnectRetries = ${r.maxReconnectRetries}`);
    return `${indent}retry = RetryConfig(\n${lines.join(",\n")}\n${indent})`;
  }

  if (target === "cpp") {
    const lines: string[] = [];
    if (!r.enabled) lines.push(`${inner}.enabled = false,`);
    if (r.maxRetriesHttp !== RETRY_DEFAULTS.maxRetriesHttp) lines.push(`${inner}.max_retries = ${r.maxRetriesHttp},`);
    if (r.backoff !== RETRY_DEFAULTS.backoff) {
      const cppEnum = r.backoff.charAt(0).toUpperCase() + r.backoff.slice(1);
      lines.push(`${inner}.backoff = mc::Backoff::${cppEnum},`);
    }
    if (r.backoffDelayMs !== RETRY_DEFAULTS.backoffDelayMs) lines.push(`${inner}.backoff_delay_ms = ${r.backoffDelayMs},`);
    if (r.maxBackoffDelayMs !== RETRY_DEFAULTS.maxBackoffDelayMs) lines.push(`${inner}.max_backoff_delay_ms = ${r.maxBackoffDelayMs},`);
    if (r.backoffJitter !== RETRY_DEFAULTS.backoffJitter) lines.push(`${inner}.backoff_jitter = ${r.backoffJitter},`);
    if (r.retryOnReconnect !== RETRY_DEFAULTS.retryOnReconnect) lines.push(`${inner}.retry_on_reconnect = ${r.retryOnReconnect ? "true" : "false"},`);
    if (r.reconnectWaitSec !== RETRY_DEFAULTS.reconnectWaitSec) lines.push(`${inner}.reconnect_wait_ms = ${reconnectMs(r)},`);
    if (r.maxReconnectRetries !== RETRY_DEFAULTS.maxReconnectRetries) lines.push(`${inner}.max_reconnect_retries = ${r.maxReconnectRetries},`);
    return `${indent}.retry = mc::RetryConfig{\n${lines.join("\n")}\n${indent}}`;
  }

  // dart
  const lines: string[] = [];
  if (!r.enabled) lines.push(`${inner}enabled: false`);
  if (r.maxRetriesHttp !== RETRY_DEFAULTS.maxRetriesHttp) lines.push(`${inner}maxRetries: ${r.maxRetriesHttp}`);
  if (r.backoff !== RETRY_DEFAULTS.backoff) lines.push(`${inner}backoff: RetryBackoff.${r.backoff}`);
  if (r.backoffDelayMs !== RETRY_DEFAULTS.backoffDelayMs) lines.push(`${inner}backoffDelay: const Duration(milliseconds: ${r.backoffDelayMs})`);
  if (r.maxBackoffDelayMs !== RETRY_DEFAULTS.maxBackoffDelayMs) lines.push(`${inner}maxBackoffDelay: const Duration(milliseconds: ${r.maxBackoffDelayMs})`);
  if (r.backoffJitter !== RETRY_DEFAULTS.backoffJitter) lines.push(`${inner}backoffJitter: ${r.backoffJitter}`);
  if (r.retryOnReconnect !== RETRY_DEFAULTS.retryOnReconnect) lines.push(`${inner}retryOnReconnect: ${r.retryOnReconnect}`);
  if (r.reconnectWaitSec !== RETRY_DEFAULTS.reconnectWaitSec) {
    const ms = reconnectMs(r);
    lines.push(`${inner}reconnectWait: ${ms < 0 ? "null" : `const Duration(milliseconds: ${ms})`}`);
  }
  if (r.maxReconnectRetries !== RETRY_DEFAULTS.maxReconnectRetries) lines.push(`${inner}maxReconnectRetries: ${r.maxReconnectRetries}`);
  return `${indent}retry: RetryConfig(\n${lines.join(",\n")}\n${indent})`;
}

/**
 * Canonical defaults for {@link DecayEvictionPolicy}, mirrored from
 * `packages/media-cache/src/eviction-policy.ts`. When all three values
 * are at the canonical default the decay block is "silent" in minimal
 * mode — the runtime would have picked the same policy anyway.
 */
const DECAY_DEFAULT_HALFLIFE_DAYS = 7;
const DECAY_DEFAULT_SIZE_WEIGHT = 0;
const DECAY_DEFAULT_AGE_WEIGHT = 0;

function isDecayAtDefault(ctx: ConfigContext): boolean {
  return (
    (ctx.numbers.decayHalfLife ?? DECAY_DEFAULT_HALFLIFE_DAYS) === DECAY_DEFAULT_HALFLIFE_DAYS &&
    (ctx.numbers.decaySizeWeight ?? DECAY_DEFAULT_SIZE_WEIGHT) === DECAY_DEFAULT_SIZE_WEIGHT &&
    (ctx.numbers.decayAgeWeight ?? DECAY_DEFAULT_AGE_WEIGHT) === DECAY_DEFAULT_AGE_WEIGHT
  );
}

function buildDecayConfigEntry(ctx: ConfigContext): string {
  const halfLifeDays = ctx.numbers.decayHalfLife ?? DECAY_DEFAULT_HALFLIFE_DAYS;
  const halfLifeMs = halfLifeDays * 24 * 60 * 60 * 1000;
  const sizeWeight = ctx.numbers.decaySizeWeight ?? DECAY_DEFAULT_SIZE_WEIGHT;
  const ageWeight = ctx.numbers.decayAgeWeight ?? DECAY_DEFAULT_AGE_WEIGHT;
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

interface GenOpts {
  /**
   * When `true`, the generators emit *every* option - including ones at
   * their default - with a trailing `// default` annotation. This is
   * the "Full" mode in the code-panel switch and exists to surface the
   * full surface area to first-time readers. When `false` (the default)
   * we only emit options whose effective value diverges from the canonical
   * default, keeping the generated snippet minimal and copy-pasteable.
   */
  verbose: boolean;
}

const DEFAULT_GEN_OPTS: GenOpts = { verbose: false };

/**
 * Emit a single config line obeying the verbose contract.
 *
 *   - Minimal mode: line is included only when `value !== def`.
 *   - Full mode:    line is always included; default values are tagged
 *                   with a trailing ` // default` comment so they stand
 *                   out visually.
 *
 * `commentSuffix` decorates the trailing comment per language (`//`,
 * `#`, `;` etc.). Empty suffix means "do not annotate" - useful for
 * Dart / Kotlin where extra trailing-comma noise would break parsing.
 */
function emitOpt<T>(
  out: string[],
  opts: GenOpts,
  value: T,
  def: T,
  line: string,
  commentSuffix = " // default",
): void {
  const same = value === def;
  if (!opts.verbose && same) return;
  if (same && commentSuffix) {
    // Append the marker after any existing trailing comma so the
    // generated code stays valid (e.g. `foo: 1, // default`).
    out.push(line + commentSuffix);
  } else {
    out.push(line);
  }
}

function generateCode(ctx: ConfigContext, opts: GenOpts = DEFAULT_GEN_OPTS): GeneratedCode {
  const p = ctx.platform;

  if (["ios", "android", "desktop-cpp"].includes(p)) {
    return generateNativeCode(ctx, opts);
  }
  if (isHybrid(ctx)) {
    return generateHybridCode(ctx, opts);
  }
  return generateJsCode(ctx, opts);
}

function generateJsCode(ctx: ConfigContext, opts: GenOpts = DEFAULT_GEN_OPTS): GeneratedCode {
  const pkgs = new Set(["media-cache"]);
  const imports: string[] = ['import { createMediaCache } from "media-cache";'];
  const configLines: string[] = [];
  const setupLines: string[] = [];
  const interfaces: string[] = [];

  for (const section of JS_FEATURES) {
    // Honour per-section visibility gates (e.g. State Management hides
    // the picker when its opt-in switch is off).
    if (section.showWhen && !section.showWhen(ctx)) continue;
    if (section.mode === "one") {
      const sel = ctx.singleSelections[section.id];
      const choice = section.choices.find((c) => c.id === sel);
      if (!choice) continue;
      const isDefault = !!choice.isDefault;
      const isDynamicDecayAtDefault = choice.dynamicConfig && choice.id === "decay" && isDecayAtDefault(ctx);
      // In minimal mode the default choice is silent: the runtime picks
      // the same adapter under the hood (e.g. CacheApiStorageAdapter on
      // the web), so emitting an import + config entry would be noise.
      // The decay variant is special: its `isDefault` flag only matches
      // the runtime when its tunables also match (`isDynamicDecayAtDefault`).
      const skipForMinimal = !opts.verbose && (
        choice.dynamicConfig && choice.id === "decay"
          ? !!isDynamicDecayAtDefault
          : isDefault && !!choice.configEntry
      );
      if (!skipForMinimal) {
        choice.packages?.forEach((p) => pkgs.add(p));
        if (choice.importLine) imports.push(choice.importLine);
      }
      if (choice.dynamicConfig && choice.id === "decay") {
        // Decay is the runtime default. Skip emission entirely when the
        // user hasn't tweaked any of its tunables (half-life / weights);
        // verbose mode still surfaces the configured-default form.
        if (!isDynamicDecayAtDefault) {
          configLines.push(`  ${buildDecayConfigEntry(ctx)},`);
        } else if (opts.verbose) {
          configLines.push(`  ${buildDecayConfigEntry(ctx)}, // default`);
        }
      } else if (choice.configEntry && !skipForMinimal) {
        configLines.push(
          `  ${choice.configEntry},${opts.verbose && isDefault ? " // default" : ""}`,
        );
      } else if (!choice.configEntry && opts.verbose) {
        // Surface defaults that have no `configEntry` (e.g. fetch / "off"
        // logger) as commented-out hints so users can see the choice
        // exists. Skipped for opt-in gated sections (state) since they're
        // conceptually "off" rather than at a default.
        configLines.push(
          `  // ${section.id}: <${choice.id}> // default - no config entry emitted`,
        );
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
  // The framework import mirrors the chosen hook from the (opt-in) Hooks
  // section. When the user hasn't enabled hooks, fall back to a sensible
  // default import per framework so the generated Init still compiles.
  const hooksOn = ctx.toggles.hooksEnabled === true;
  const hookList = hooksFor(fw);
  const chosenHookId = ctx.singleSelections.hook;
  const chosenHook = hookList.find((h) => h.id === chosenHookId) ?? hookList[0];
  if (hooksOn && chosenHook?.importLine) {
    imports.push(chosenHook.importLine);
  } else {
    const fwMap: Record<string, string> = {
      react: 'import { CacheProvider } from "media-cache/react";',
      vue: 'import { createCachePlugin } from "media-cache/vue";',
      angular: 'import { MediaCacheService } from "media-cache/angular";',
      svelte: 'import { MediaCache } from "media-cache";',
      solid: 'import { MediaCache } from "media-cache";',
      preact: 'import { CacheProvider } from "media-cache/preact";',
    };
    if (fwMap[fw]) imports.push(fwMap[fw]);
  }
  if (fw === "preact") pkgs.add("preact");

  const name = getText(ctx, "name");
  if (name) {
    configLines.unshift(`  name: ${JSON.stringify(name)},`);
  } else if (opts.verbose) {
    // `name` is only needed when several caches share a single
    // StorageAdapter and need to namespace their keys. Default: omitted.
    configLines.unshift(`  // name: undefined, // default - only required when sharing a StorageAdapter across instances`);
  }
  const basePath = getText(ctx, "basePath");
  if (basePath) {
    configLines.push(`  basePath: ${JSON.stringify(basePath)},`);
  }

  const layout = ctx.singleSelections.layout ?? "mirror";
  emitOpt(configLines, opts, layout, "mirror", `  layout: "${layout}",`);
  const defaultNaming = ctx.singleSelections.defaultNaming ?? "original";
  emitOpt(configLines, opts, defaultNaming, "original", `  defaultNaming: "${defaultNaming}",`);

  // `maxSizeBytes` defaults to 500 MiB (aligned with every native binding).
  // Only emit when the user picks a different cap.
  const maxSize = ctx.numbers.maxSize ?? DEFAULT_MAX_CACHE_SIZE_MB;
  if (maxSize !== DEFAULT_MAX_CACHE_SIZE_MB) {
    configLines.push(`  maxSizeBytes: ${maxSize} * 1024 * 1024,`);
  } else if (opts.verbose) {
    configLines.push(`  maxSizeBytes: ${DEFAULT_MAX_CACHE_SIZE_MB} * 1024 * 1024, // default - 500 MiB`);
  }
  const mc = ctx.numbers.maxConcurrent ?? 0;
  // 0 (the new default) means "unlimited"; only emit the line when the
  // user picks a real cap (or when verbose is on).
  if (mc > 0) {
    configLines.push(`  maxConcurrentDownloads: ${mc},`);
  } else if (opts.verbose) {
    configLines.push(`  maxConcurrentDownloads: 0, // default - unlimited`);
  }
  const ttlDays = ctx.numbers.defaultTTL ?? 0;
  if (ttlDays > 0) {
    configLines.push(`  defaultTTL: ${ttlDays} * 86_400, // ${ttlDays} day${ttlDays !== 1 ? "s" : ""} in seconds`);
  } else if (opts.verbose) {
    configLines.push(`  // defaultTTL: undefined, // default - follow Cache-Control / Expires headers`);
  }
  // `cleanupIntervalMs` defaults to 60 min (3_600_000 ms) — aligned with
  // every native binding. Only emit when the user picks a different cadence.
  const cleanupMin = ctx.numbers.cleanupInterval ?? DEFAULT_CLEANUP_INTERVAL_MIN;
  if (cleanupMin !== DEFAULT_CLEANUP_INTERVAL_MIN) {
    configLines.push(`  cleanupIntervalMs: ${cleanupMin} * 60_000, // ${cleanupMin} min`);
  } else if (opts.verbose) {
    configLines.push(`  cleanupIntervalMs: 60 * 60_000, // default - 1 hour`);
  }
  emitOpt(
    configLines,
    opts,
    ctx.toggles.ignoreServerHeaders,
    false,
    `  ignoreServerHeaders: ${!!ctx.toggles.ignoreServerHeaders},`,
  );
  emitOpt(
    configLines,
    opts,
    ctx.toggles.includeQueryString ?? true,
    true,
    `  includeQueryString: ${ctx.toggles.includeQueryString ?? true},`,
  );
  emitOpt(
    configLines,
    opts,
    ctx.toggles.debug ?? false,
    false,
    `  debug: ${ctx.toggles.debug ?? false},`,
  );

  const retryEntry = buildRetryEntry(ctx, "js", 2, opts);
  if (retryEntry) configLines.push(retryEntry);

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

  // When every option is at its default, collapse to the bare call —
  // matches what users actually write at the top of a fresh project.
  const initLines = configLines.length === 0
    ? [...imports, "", "const cache = createMediaCache();"]
    : [...imports, "", "const cache = createMediaCache({", ...configLines, "});"];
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

  const usage = generateJsUsageCode(ctx, opts);
  const perItem = generatePerItemCode(ctx, opts);

  return { install, init, usage, perItem, sw };
}

function generateJsUsageCode(ctx: ConfigContext, opts: GenOpts = DEFAULT_GEN_OPTS): string {
  // Hook-driven path: the user opted into the Hooks section and picked
  // a specific reactive primitive. We render the example block defined
  // by that hook so the snippet always matches the picker.
  const hooksOn = ctx.toggles.hooksEnabled === true;
  const list = hooksFor(ctx.platform);
  const chosen = list.find((h) => h.id === ctx.singleSelections.hook);

  if (hooksOn && chosen) {
    return chosen.render(opts.verbose);
  }

  // No-hooks fallback: every framework collapses to the imperative
  // `cache.get(url)` Handle API, which works in any environment.
  return `const handle = cache.get("https://cdn.example.com/hero.jpg");
const result = await handle;          // \u2190 Handle is thenable
console.log(result.src);              // local / blob URL
console.log(result.fromCache);        // true on subsequent calls`;
}

/** Per-item options resolved from `ctx`, in a platform-agnostic shape. */
interface PerItemValues {
  strategy?: string;       // e.g. "cache-first" or undefined when "inherit"
  ttlDays?: number;        // > 0 only
  cacheKey?: string;
  filename?: string;
  version?: string;
  naming?: string;         // "original" | "uuid" | "custom"
  priority?: string;       // "high" | "normal" | "low" | "background"
  credentials?: string;    // "omit" | "same-origin" | "include"
  ignoreHeaders: boolean;
  /** undefined = inherit; false = force-strip (per-item "strip query string" toggle). */
  includeQS: boolean | undefined;
  pinned: boolean;
  tags: string[];
  headers: Array<[string, string]>;
}

function resolvePerItem(ctx: ConfigContext): PerItemValues {
  const strat = ctx.singleSelections.perItemStrategy;
  const naming = ctx.singleSelections.perItemNaming;
  const priority = ctx.singleSelections.perItemPriority;
  const credentials = ctx.singleSelections.perItemCredentials;
  const ttlDays = ctx.numbers.perItemTtl ?? 0;
  return {
    strategy: strat && strat !== "inherit" ? strat : undefined,
    ttlDays: ttlDays > 0 ? ttlDays : undefined,
    cacheKey: getText(ctx, "perItemCacheKey"),
    filename: getText(ctx, "perItemFilename"),
    version: getText(ctx, "perItemVersion"),
    naming: naming && naming !== "inherit" ? naming : undefined,
    priority: priority && priority !== "default" ? priority : undefined,
    credentials: credentials && credentials !== "default" ? credentials : undefined,
    ignoreHeaders: ctx.toggles.perItemIgnoreHeaders ?? false,
    // Per-item override mirrors the cache-level toggle (default on). We only
    // emit when the per-item value diverges from the cache-level - otherwise
    // the entry just inherits the global setting.
    includeQS:
      (ctx.toggles.perItemIncludeQueryString ?? true) === (ctx.toggles.includeQueryString ?? true)
        ? undefined
        : (ctx.toggles.perItemIncludeQueryString ?? true),
    pinned: ctx.toggles.perItemPinned ?? false,
    tags: parseTags(getText(ctx, "perItemTags")),
    headers: parseHeaders(getText(ctx, "perItemHeaders")),
  };
}

function generatePerItemCode(ctx: ConfigContext, genOpts: GenOpts = DEFAULT_GEN_OPTS): string {
  const v = resolvePerItem(ctx);
  const p = ctx.platform;
  const verbose = genOpts.verbose;

  // In verbose mode we surface every per-item field, even those left at
  // their default. Defaults are emitted as *commented-out hints* so the
  // generated snippet stays valid: a hint line shows the field name plus
  // its inheritance / behavioural default. When the user has actually set
  // a value the live line is emitted instead and the hint is skipped.
  const hint = (line: string): string => `    // ${line}`;

  // iOS (Swift)
  if (p === "ios") {
    const opts: string[] = [];
    if (v.strategy) {
      const swiftStrategy = v.strategy.replace(/-(\w)/g, (_, c: string) => c.toUpperCase());
      opts.push(`    strategy: .${swiftStrategy},`);
    }
    if (v.ttlDays) opts.push(`    ttl: ${v.ttlDays * 86_400}, // ${v.ttlDays} day${v.ttlDays !== 1 ? "s" : ""}`);
    if (v.cacheKey) opts.push(`    cacheKey: ${JSON.stringify(v.cacheKey)},`);
    if (v.filename) opts.push(`    filename: ${JSON.stringify(v.filename)},`);
    if (v.version) opts.push(`    version: ${JSON.stringify(v.version)},`);
    if (v.naming) opts.push(`    naming: .${v.naming},`);
    if (v.priority) opts.push(`    priority: .${v.priority},`);
    if (v.credentials) {
      const swiftCred = v.credentials.replace(/-(\w)/g, (_, c: string) => c.toUpperCase());
      opts.push(`    credentials: .${swiftCred},`);
    }
    if (v.ignoreHeaders) opts.push(`    ignoreServerHeaders: true,`);
    if (v.includeQS !== undefined) opts.push(`    includeQueryString: ${v.includeQS},`);
    if (v.pinned) opts.push(`    pinned: true,`);
    if (v.tags.length > 0) opts.push(`    tags: [${v.tags.map((t) => JSON.stringify(t)).join(", ")}],`);
    if (v.headers.length > 0) {
      const items = v.headers.map(([k, val]) => `${JSON.stringify(k)}: ${JSON.stringify(val)}`).join(", ");
      opts.push(`    headers: [${items}],`);
    }
    if (verbose) {
      // Append commented-out defaults for every field the user didn't set.
      if (!v.strategy) opts.push(hint(`strategy: .cacheFirst,            // default - inherits cache.defaultStrategy`));
      if (!v.ttlDays) opts.push(hint(`ttl: 0,                            // default - follow cache config / server headers`));
      if (!v.cacheKey) opts.push(hint(`cacheKey: "assets/photo.jpg",     // default - the URL is the key`));
      if (!v.filename) opts.push(hint(`filename: "photo.jpg",            // default - derived from URL basename`));
      if (!v.version) opts.push(hint(`version: "v1",                    // default - no cache-buster`));
      if (!v.naming) opts.push(hint(`naming: .original,                  // default - inherits cache.defaultNaming`));
      if (!v.priority) opts.push(hint(`priority: .normal,                  // default - scheduler decides`));
      if (!v.credentials) opts.push(hint(`credentials: .sameOrigin,           // default - platform default`));
      if (!v.ignoreHeaders) opts.push(hint(`ignoreServerHeaders: false,         // default`));
      if (v.includeQS === undefined) opts.push(hint(`includeQueryString: true,           // default`));
      if (!v.pinned) opts.push(hint(`pinned: false,                      // default - evictable`));
      if (v.tags.length === 0) opts.push(hint(`tags: ["hero", "user-content"],     // default - no tags`));
      if (v.headers.length === 0) opts.push(hint(`headers: ["Authorization": "..."],  // default - no extra headers`));
    }
    if (opts.length === 0) opts.push(`    // (defaults inherited from cache config)`);
    if (opts.length > 0) opts[opts.length - 1] = opts[opts.length - 1].replace(/,$/, "");
    return `let options = GetOptions(
${opts.join("\n")}
)

// cache.get(...) returns a Handle: awaitable + observable (.on, .onChange,
// .cancel, .setPriority, live .state). \`.value\` resolves to CachedMedia.
let handle = cache.get("https://cdn.example.com/photo.jpg", options: options)
let result = try await handle.value
print(result.fromCache)

// Per-item progress + cancel - no key comparison runs in your code:
handle.on(.downloadProgress, options: SubscribeOptions(everyMs: 100)) { event in
    print("\\(event.percent)% - \\(event.bytesReceived)/\\(event.totalBytes) bytes")
}`;
  }

  // Android (Kotlin)
  if (p === "android") {
    const opts: string[] = [];
    if (v.strategy) {
      const ktStrategy = v.strategy.replace(/-/g, "_").toUpperCase();
      opts.push(`    strategy = CacheStrategy.${ktStrategy},`);
    }
    if (v.ttlDays) opts.push(`    ttl = ${v.ttlDays * 86_400}L, // ${v.ttlDays} day${v.ttlDays !== 1 ? "s" : ""}`);
    if (v.cacheKey) opts.push(`    cacheKey = ${JSON.stringify(v.cacheKey)},`);
    if (v.filename) opts.push(`    filename = ${JSON.stringify(v.filename)},`);
    if (v.version) opts.push(`    version = ${JSON.stringify(v.version)},`);
    if (v.naming) opts.push(`    naming = NamingStrategy.${v.naming.toUpperCase()},`);
    if (v.priority) opts.push(`    priority = RequestPriority.${v.priority.toUpperCase()},`);
    if (v.credentials) opts.push(`    credentials = Credentials.${v.credentials.replace(/-/g, "_").toUpperCase()},`);
    if (v.ignoreHeaders) opts.push(`    ignoreServerHeaders = true,`);
    if (v.includeQS !== undefined) opts.push(`    includeQueryString = ${v.includeQS},`);
    if (v.pinned) opts.push(`    pinned = true,`);
    if (v.tags.length > 0) opts.push(`    tags = listOf(${v.tags.map((t) => JSON.stringify(t)).join(", ")}),`);
    if (v.headers.length > 0) {
      const items = v.headers.map(([k, val]) => `${JSON.stringify(k)} to ${JSON.stringify(val)}`).join(", ");
      opts.push(`    headers = mapOf(${items}),`);
    }
    if (verbose) {
      if (!v.strategy) opts.push(hint(`strategy = CacheStrategy.CACHE_FIRST,        // default - inherits cache.defaultStrategy`));
      if (!v.ttlDays) opts.push(hint(`ttl = 0L,                                    // default - follow cache config / server headers`));
      if (!v.cacheKey) opts.push(hint(`cacheKey = "assets/photo.jpg",               // default - the URL is the key`));
      if (!v.filename) opts.push(hint(`filename = "photo.jpg",                      // default - derived from URL basename`));
      if (!v.version) opts.push(hint(`version = "v1",                              // default - no cache-buster`));
      if (!v.naming) opts.push(hint(`naming = NamingStrategy.ORIGINAL,            // default - inherits cache.defaultNaming`));
      if (!v.priority) opts.push(hint(`priority = RequestPriority.NORMAL,           // default - scheduler decides`));
      if (!v.credentials) opts.push(hint(`credentials = Credentials.SAME_ORIGIN,       // default - platform default`));
      if (!v.ignoreHeaders) opts.push(hint(`ignoreServerHeaders = false,                 // default`));
      if (v.includeQS === undefined) opts.push(hint(`includeQueryString = true,                   // default`));
      if (!v.pinned) opts.push(hint(`pinned = false,                              // default - evictable`));
      if (v.tags.length === 0) opts.push(hint(`tags = listOf("hero"),                       // default - no tags`));
      if (v.headers.length === 0) opts.push(hint(`headers = mapOf("Authorization" to "..."),   // default - no extra headers`));
    }
    if (opts.length === 0) opts.push(`    // (defaults inherited from cache config)`);
    if (opts.length > 0) opts[opts.length - 1] = opts[opts.length - 1].replace(/,$/, "");
    return `val options = GetOptions(
${opts.join("\n")}
)

// cache.get(...) returns a Handle: awaitable + observable (.on, .onChange,
// .cancel, .setPriority, .state as StateFlow). .await() resolves to CachedMedia.
val handle = cache.get("https://cdn.example.com/photo.jpg", options)
val result = handle.await()
println(result.fromCache)

// Per-item progress + cancel - no key comparison runs in your code:
handle.on(EventType.DOWNLOAD_PROGRESS, SubscribeOptions(everyMs = 100)) { event ->
    println("\${event.percent}% - \${event.bytesReceived}/\${event.totalBytes} bytes")
}`;
  }

  // Desktop C++
  if (p === "desktop-cpp") {
    const cppStratMap: Record<string, string> = {
      "cache-first": "CacheFirst", "network-first": "NetworkFirst",
      "stale-while-revalidate": "StaleWhileRevalidate",
      "cache-only": "CacheOnly", "network-only": "NetworkOnly",
    };
    const opts: string[] = [];
    if (v.strategy) opts.push(`  .strategy = mc::CacheStrategy::${cppStratMap[v.strategy] ?? "CacheFirst"},`);
    if (v.ttlDays) opts.push(`  .ttl = ${v.ttlDays * 86_400}, // ${v.ttlDays} day${v.ttlDays !== 1 ? "s" : ""}`);
    if (v.cacheKey) opts.push(`  .cache_key = ${JSON.stringify(v.cacheKey)},`);
    if (v.filename) opts.push(`  .filename = ${JSON.stringify(v.filename)},`);
    if (v.version) opts.push(`  .version = ${JSON.stringify(v.version)},`);
    if (v.naming) opts.push(`  .naming = mc::NamingStrategy::${v.naming.charAt(0).toUpperCase() + v.naming.slice(1)},`);
    if (v.priority) opts.push(`  .priority = mc::RequestPriority::${v.priority.charAt(0).toUpperCase() + v.priority.slice(1)},`);
    if (v.credentials) {
      const cppCred = v.credentials.replace(/-(\w)/g, (_, c: string) => c.toUpperCase()).replace(/^./, (c) => c.toUpperCase());
      opts.push(`  .credentials = mc::Credentials::${cppCred},`);
    }
    if (v.ignoreHeaders) opts.push(`  .ignore_server_headers = true,`);
    if (v.includeQS !== undefined) opts.push(`  .include_query_string = ${v.includeQS},`);
    if (v.pinned) opts.push(`  .pinned = true,`);
    if (v.tags.length > 0) opts.push(`  .tags = {${v.tags.map((t) => JSON.stringify(t)).join(", ")}},`);
    if (v.headers.length > 0) {
      const items = v.headers.map(([k, val]) => `{${JSON.stringify(k)}, ${JSON.stringify(val)}}`).join(", ");
      opts.push(`  .headers = {${items}},`);
    }
    if (verbose) {
      const cppHint = (line: string): string => `  // ${line}`;
      if (!v.strategy) opts.push(cppHint(`.strategy = mc::CacheStrategy::CacheFirst,    // default - inherits cache.default_strategy`));
      if (!v.ttlDays) opts.push(cppHint(`.ttl = 0,                                    // default - follow cache config / server headers`));
      if (!v.cacheKey) opts.push(cppHint(`.cache_key = "assets/photo.jpg",             // default - the URL is the key`));
      if (!v.filename) opts.push(cppHint(`.filename = "photo.jpg",                     // default - derived from URL basename`));
      if (!v.version) opts.push(cppHint(`.version = "v1",                             // default - no cache-buster`));
      if (!v.naming) opts.push(cppHint(`.naming = mc::NamingStrategy::Original,       // default - inherits cache.default_naming`));
      if (!v.priority) opts.push(cppHint(`.priority = mc::RequestPriority::Normal,      // default - scheduler decides`));
      if (!v.credentials) opts.push(cppHint(`.credentials = mc::Credentials::SameOrigin,  // default - platform default`));
      if (!v.ignoreHeaders) opts.push(cppHint(`.ignore_server_headers = false,              // default`));
      if (v.includeQS === undefined) opts.push(cppHint(`.include_query_string = true,                // default`));
      if (!v.pinned) opts.push(cppHint(`.pinned = false,                             // default - evictable`));
      if (v.tags.length === 0) opts.push(cppHint(`.tags = {"hero"},                            // default - no tags`));
      if (v.headers.length === 0) opts.push(cppHint(`.headers = {{"Authorization", "..."}},       // default - no extra headers`));
    }
    if (opts.length === 0) opts.push(`  // (defaults inherited from cache config)`);
    return `auto result = cache.get("https://cdn.example.com/photo.jpg", mc::GetOptions{
${opts.join("\n")}
});
printf("from cache: %d\\n", result.fromCache);`;
  }

  // Flutter (Dart)
  if (p === "flutter") {
    const opts: string[] = [];
    if (v.strategy) opts.push(`  strategy: CacheStrategy.${v.strategy.replace(/-(\w)/g, (_, c: string) => c.toUpperCase())},`);
    if (v.ttlDays) opts.push(`  ttl: Duration(days: ${v.ttlDays}),`);
    if (v.cacheKey) opts.push(`  cacheKey: ${JSON.stringify(v.cacheKey)},`);
    if (v.filename) opts.push(`  filename: ${JSON.stringify(v.filename)},`);
    if (v.version) opts.push(`  version: ${JSON.stringify(v.version)},`);
    if (v.naming) opts.push(`  naming: NamingStrategy.${v.naming},`);
    if (v.priority) opts.push(`  priority: RequestPriority.${v.priority},`);
    if (v.credentials) opts.push(`  credentials: Credentials.${v.credentials.replace(/-(\w)/g, (_, c: string) => c.toUpperCase())},`);
    if (v.ignoreHeaders) opts.push(`  ignoreServerHeaders: true,`);
    if (v.includeQS !== undefined) opts.push(`  includeQueryString: ${v.includeQS},`);
    if (v.pinned) opts.push(`  pinned: true,`);
    if (v.tags.length > 0) opts.push(`  tags: const [${v.tags.map((t) => `'${t}'`).join(", ")}],`);
    if (v.headers.length > 0) {
      const items = v.headers.map(([k, val]) => `'${k}': '${val}'`).join(", ");
      opts.push(`  headers: const {${items}},`);
    }
    if (verbose) {
      const dartHint = (line: string): string => `  // ${line}`;
      if (!v.strategy) opts.push(dartHint(`strategy: CacheStrategy.cacheFirst,        // default - inherits cache.defaultStrategy`));
      if (!v.ttlDays) opts.push(dartHint(`ttl: Duration.zero,                        // default - follow cache config / server headers`));
      if (!v.cacheKey) opts.push(dartHint(`cacheKey: 'assets/photo.jpg',              // default - the URL is the key`));
      if (!v.filename) opts.push(dartHint(`filename: 'photo.jpg',                     // default - derived from URL basename`));
      if (!v.version) opts.push(dartHint(`version: 'v1',                             // default - no cache-buster`));
      if (!v.naming) opts.push(dartHint(`naming: NamingStrategy.original,           // default - inherits cache.defaultNaming`));
      if (!v.priority) opts.push(dartHint(`priority: RequestPriority.normal,          // default - scheduler decides`));
      if (!v.credentials) opts.push(dartHint(`credentials: Credentials.sameOrigin,       // default - platform default`));
      if (!v.ignoreHeaders) opts.push(dartHint(`ignoreServerHeaders: false,                // default`));
      if (v.includeQS === undefined) opts.push(dartHint(`includeQueryString: true,                  // default`));
      if (!v.pinned) opts.push(dartHint(`pinned: false,                             // default - evictable`));
      if (v.tags.length === 0) opts.push(dartHint(`tags: const ['hero'],                      // default - no tags`));
      if (v.headers.length === 0) opts.push(dartHint(`headers: const {'Authorization': '...'},   // default - no extra headers`));
    }
    if (opts.length === 0) opts.push(`  // (defaults inherited from cache config)`);
    return `// cache.get(...) keeps the simple Future shape - perfect for one-shot reads:
final result = await cache.get(
  'https://cdn.example.com/photo.jpg',
  options: GetOptions(
${opts.join("\n").replace(/^/gm, "  ")}
  ),
);
print(result?.fromCache);

// cache.getLive(...) returns a DownloadHandle with full live state +
// per-item events (on / once / onChange / cancel / setPriority / state):
final handle = cache.getLive('https://cdn.example.com/photo.jpg');
handle.on(EventType.downloadProgress, (event) {
  print('\${event.percent}% - \${event.bytesReceived}/\${event.totalBytes} bytes');
}, options: const SubscribeOptions(everyMs: 100));
final entry = await handle.asFuture;
print(entry?.src);`;
  }

  // JS / Hybrid (JS side) - used for vanilla JS, React, RN web/JS path, Ionic, etc.
  const opts: string[] = [];
  if (v.strategy) opts.push(`  strategy: "${v.strategy}",`);
  if (v.ttlDays) opts.push(`  ttl: ${v.ttlDays} * 86_400, // ${v.ttlDays} day${v.ttlDays !== 1 ? "s" : ""} in seconds`);
  if (v.cacheKey) opts.push(`  cacheKey: ${JSON.stringify(v.cacheKey)},`);
  if (v.filename) opts.push(`  filename: ${JSON.stringify(v.filename)},`);
  if (v.version) opts.push(`  version: ${JSON.stringify(v.version)},`);
  if (v.naming) opts.push(`  naming: "${v.naming}",`);
  if (v.priority) opts.push(`  priority: "${v.priority}",`);
  if (v.credentials) opts.push(`  credentials: "${v.credentials}",`);
  if (v.ignoreHeaders) opts.push(`  ignoreServerHeaders: true,`);
  if (v.includeQS !== undefined) opts.push(`  includeQueryString: ${v.includeQS},`);
  if (v.pinned) opts.push(`  pinned: true, // protect from eviction & proactive sweeps`);
  if (v.tags.length > 0) opts.push(`  tags: [${v.tags.map((t) => JSON.stringify(t)).join(", ")}],`);
  if (v.headers.length > 0) {
    const items = v.headers.map(([k, val]) => `${JSON.stringify(k)}: ${JSON.stringify(val)}`).join(", ");
    opts.push(`  headers: { ${items} },`);
  }
  if (verbose) {
    const jsHint = (line: string): string => `  // ${line}`;
    if (!v.strategy) opts.push(jsHint(`strategy: "cache-first",            // default - inherits cache.defaultStrategy`));
    if (!v.ttlDays) opts.push(jsHint(`ttl: 0,                             // default - follow cache config / server headers`));
    if (!v.cacheKey) opts.push(jsHint(`cacheKey: "assets/photo.jpg",       // default - the URL is the key`));
    if (!v.filename) opts.push(jsHint(`filename: "photo.jpg",              // default - derived from URL basename`));
    if (!v.version) opts.push(jsHint(`version: "v1",                      // default - no cache-buster`));
    if (!v.naming) opts.push(jsHint(`naming: "original",                 // default - inherits cache.defaultNaming`));
    if (!v.priority) opts.push(jsHint(`priority: "normal",                 // default - scheduler decides`));
    if (!v.credentials) opts.push(jsHint(`credentials: "same-origin",         // default - platform default`));
    if (!v.ignoreHeaders) opts.push(jsHint(`ignoreServerHeaders: false,         // default`));
    if (v.includeQS === undefined) opts.push(jsHint(`includeQueryString: true,           // default`));
    if (!v.pinned) opts.push(jsHint(`pinned: false,                      // default - evictable`));
    if (v.tags.length === 0) opts.push(jsHint(`tags: ["hero"],                     // default - no tags`));
    if (v.headers.length === 0) opts.push(jsHint(`headers: { Authorization: "..." },  // default - no extra headers`));
  }
  if (opts.length === 0) opts.push(`  // (defaults inherited from cache config)`);

  // Ionic / Capacitor: the binding follows the plugin convention
  // (every method returns a Promise) and routes calls by `cacheId`.
  // `MediaCache.get(...)` keeps the simple Promise shape - perfect for
  // one-shot reads. `MediaCache.getLive(...)` returns a Handle for
  // live progress, cancel, setPriority, and per-item events. On
  // iOS / Android this delegates to the native SDKs; on the web it
  // delegates to the `media-cache` JS core.
  if (p === "ionic") {
    // Indent two extra spaces so the `options:` block is correctly
    // nested inside the `MediaCache.get({...})` call.
    const optsIndented = opts.map((l) => "  " + l).join("\n");
    return `// One-shot: same Promise shape as every other Capacitor method.
const result = await MediaCache.get({
  cacheId,
  url: "https://cdn.example.com/photo.jpg",
  options: {
${optsIndented}
  },
});
console.log(result?.fromCache);

// Live + observable: Handle is awaitable + exposes per-item events,
// cancel, setPriority, and live state - same shape used on Swift /
// Kotlin / RN / JS. Per-key event filtering is handled inside the
// Handle, so no key comparison runs in your code:
const handle = MediaCache.getLive({
  cacheId,
  url: "https://cdn.example.com/photo.jpg",
  options: {
${optsIndented}
  },
});

const off = handle.on("downloadProgress", (event) => {
  console.log(\`\${event.percent}% - \${event.bytesReceived}/\${event.totalBytes} bytes\`);
}, { everyMs: 100 });

const entry = await handle;    // Handle is thenable
console.log(entry?.src);
off();`;
  }

  return `const handle = cache.get("https://cdn.example.com/photo.jpg", {
${opts.join("\n")}
});

const result = await handle;             // \u2190 Handle is thenable
console.log(result.fromCache);           // boolean
console.log(result.src);                 // serveable URL

// Per-item progress / cancel / setPriority - no listener-side key filtering:
handle.on("downloadProgress", (event) => {
  console.log(\`\${event.percent}% - \${event.bytesReceived}/\${event.totalBytes} bytes\`);
}, { everyMs: 100 });`;
}

function generateNativeCode(ctx: ConfigContext, opts: GenOpts = DEFAULT_GEN_OPTS): GeneratedCode {
  const p = ctx.platform;
  const eviction = ctx.singleSelections["native-eviction"] ?? "decay";
  const strategy = ctx.singleSelections["native-strategy"] ?? "cache-first";
  const maxSize = ctx.numbers.maxSize ?? DEFAULT_MAX_CACHE_SIZE_MB;
  const maxSizeAtDefault = maxSize === DEFAULT_MAX_CACHE_SIZE_MB;
  const evictionAtDefault = eviction === "decay";
  const strategyAtDefault = strategy === "cache-first";
  const mobileLocation = ctx.singleSelections.mobileLocation ?? "cache";
  const mobileLocationAtDefault = mobileLocation === "cache";

  const evictionMap: Record<string, string> = {
    lru: "MC_EVICTION_LRU", lfu: "MC_EVICTION_LFU", decay: "MC_EVICTION_DECAY",
  };
  const cppStrategyMap: Record<string, string> = {
    "cache-first": "MC_STRATEGY_CACHE_FIRST", "network-first": "MC_STRATEGY_NETWORK_FIRST",
    "stale-while-revalidate": "MC_STRATEGY_SWR", "cache-only": "MC_STRATEGY_CACHE_ONLY",
    "network-only": "MC_STRATEGY_NETWORK_ONLY",
  };

  const layout = ctx.singleSelections.layout ?? "mirror";
  const defaultNaming = ctx.singleSelections.defaultNaming ?? "original";
  const includeQS = ctx.toggles.includeQueryString;
  const debug = ctx.toggles.debug;
  const cleanupMin = ctx.numbers.cleanupInterval ?? DEFAULT_CLEANUP_INTERVAL_MIN;
  const cleanupAtDefault = cleanupMin === DEFAULT_CLEANUP_INTERVAL_MIN;
  const cacheName = getText(ctx, "name");
  const userBasePath = getText(ctx, "basePath");
  const ttlDays = ctx.numbers.defaultTTL ?? 0;
  const maxConcurrent = ctx.numbers.maxConcurrent ?? 0;

  if (p === "ios") {
    const swiftEviction: Record<string, string> = { lru: ".lru", lfu: ".lfu", decay: ".decay" };
    const swiftStrategy = strategy.replace(/-(\w)/g, (_, c: string) => c.toUpperCase());
    const swiftLines: string[] = [];
    if (cacheName) swiftLines.push(`    name: ${JSON.stringify(cacheName)},`);
    const swiftDirEnum: Record<string, string> = {
      cache: ".cachesDirectory",
      files: ".applicationSupportDirectory",
      documents: ".documentDirectory",
    };
    const swiftDir = swiftDirEnum[mobileLocation] ?? ".cachesDirectory";
    swiftLines.push(`    basePath: FileManager.default.urls(for: ${swiftDir}, in: .userDomainMask)[0]
        .appendingPathComponent(${JSON.stringify(userBasePath ?? "mediacache")}).path,${mobileLocationAtDefault && opts.verbose ? " // default location - .cachesDirectory" : ""}`);
    if (!maxSizeAtDefault) {
      swiftLines.push(`    maxSizeBytes: ${maxSize} * 1024 * 1024,`);
    } else if (opts.verbose) {
      swiftLines.push(`    maxSizeBytes: ${DEFAULT_MAX_CACHE_SIZE_MB} * 1024 * 1024, // default - 500 MiB`);
    }
    if (maxConcurrent > 0) swiftLines.push(`    maxConcurrentDownloads: ${maxConcurrent},`);
    if (ttlDays > 0) swiftLines.push(`    defaultTTL: ${ttlDays * 86_400}, // ${ttlDays} day${ttlDays !== 1 ? "s" : ""}`);
    if (layout !== "mirror") swiftLines.push(`    layout: .${layout},`);
    if (defaultNaming !== "original") swiftLines.push(`    defaultNaming: .${defaultNaming},`);
    if (!evictionAtDefault) {
      swiftLines.push(`    evictionPolicy: ${eviction === "custom" ? "MyEvictionPolicy()" : `BuiltInEvictionPolicy(${swiftEviction[eviction] ?? ".decay"})`},`);
    } else if (opts.verbose) {
      swiftLines.push(`    evictionPolicy: BuiltInEvictionPolicy(.decay), // default`);
    }
    if (!strategyAtDefault) {
      swiftLines.push(`    defaultStrategy: .${swiftStrategy},`);
    } else if (opts.verbose) {
      swiftLines.push(`    defaultStrategy: .cacheFirst, // default`);
    }
    if (ctx.toggles.ignoreServerHeaders) swiftLines.push(`    ignoreServerHeaders: true,`);
    if (!includeQS) swiftLines.push(`    includeQueryString: false,`);
    if (!cleanupAtDefault) {
      swiftLines.push(`    cleanupIntervalMs: ${cleanupMin} * 60_000,`);
    } else if (opts.verbose) {
      swiftLines.push(`    cleanupIntervalMs: 60 * 60_000, // default - 1 hour`);
    }
    if (debug) swiftLines.push(`    debug: true,`);
    const retryLine = buildRetryEntry(ctx, "swift", 4);
    if (retryLine) swiftLines.push(retryLine + ",");
    // Drop the trailing comma on the final entry for valid Swift.
    if (swiftLines.length > 0) {
      swiftLines[swiftLines.length - 1] = swiftLines[swiftLines.length - 1].replace(/,$/, "");
    }
    return {
      install: "// Add MediaCacheKit via Swift Package Manager\n// .package(url: \"https://github.com/.../MediaCacheKit\", from: \"1.0.0\")",
      init: `import MediaCacheKit

let config = CacheConfig(
${swiftLines.join("\n")}
)
let cache = MediaCache(config: config)`,
      usage: `// cache.get returns a Handle: awaitable + observable.
let handle = cache.get("https://cdn.example.com/image.jpg")
let result = try await handle.value
print(result.src)  // file:///...

// AVPlayer integration
let playerItem = cache.playerItem(for: "https://cdn.example.com/video.mp4")
let player = AVPlayer(playerItem: playerItem)`,
      perItem: generatePerItemCode(ctx, opts),
    };
  }

  if (p === "android") {
    const ktEviction: Record<string, string> = {
      lru: "LRUEvictionPolicy()", lfu: "LFUEvictionPolicy()",
      decay: "DecayEvictionPolicy()", custom: "MyEvictionPolicy()",
    };
    const ktLines: string[] = [];
    if (cacheName) ktLines.push(`    name = ${JSON.stringify(cacheName)},`);
    // Android exposes only `cacheDir` and `filesDir` natively; we map
    // "documents" to `filesDir` (no user-visible Documents on Android,
    // so this matches the React Native module's behaviour).
    const ktDir: Record<string, string> = {
      cache: "context.cacheDir",
      files: "context.filesDir",
      documents: "context.filesDir",
    };
    const ktDirExpr = ktDir[mobileLocation] ?? "context.cacheDir";
    ktLines.push(`    basePath = ${ktDirExpr}.absolutePath + "/${userBasePath ?? "mediacache"}",${mobileLocationAtDefault && opts.verbose ? " // default location - context.cacheDir" : ""}`);
    if (!maxSizeAtDefault) {
      ktLines.push(`    maxSizeBytes = ${maxSize}L * 1024 * 1024,`);
    } else if (opts.verbose) {
      ktLines.push(`    maxSizeBytes = ${DEFAULT_MAX_CACHE_SIZE_MB}L * 1024 * 1024, // default - 500 MiB`);
    }
    if (maxConcurrent > 0) ktLines.push(`    maxConcurrentDownloads = ${maxConcurrent},`);
    if (ttlDays > 0) ktLines.push(`    defaultTTL = ${ttlDays * 86_400}L, // ${ttlDays} day${ttlDays !== 1 ? "s" : ""}`);
    if (layout !== "mirror") ktLines.push(`    layout = StorageLayout.${layout.toUpperCase()},`);
    if (defaultNaming !== "original") ktLines.push(`    defaultNaming = NamingStrategy.${defaultNaming.toUpperCase()},`);
    if (!evictionAtDefault) {
      ktLines.push(`    evictionPolicy = ${ktEviction[eviction] ?? "DecayEvictionPolicy()"},`);
    } else if (opts.verbose) {
      ktLines.push(`    evictionPolicy = DecayEvictionPolicy(), // default`);
    }
    if (!strategyAtDefault) {
      ktLines.push(`    defaultStrategy = CacheStrategy.${strategy.replace(/-/g, "_").toUpperCase()},`);
    } else if (opts.verbose) {
      ktLines.push(`    defaultStrategy = CacheStrategy.CACHE_FIRST, // default`);
    }
    if (ctx.toggles.ignoreServerHeaders) ktLines.push(`    ignoreServerHeaders = true,`);
    if (!includeQS) ktLines.push(`    includeQueryString = false,`);
    if (!cleanupAtDefault) {
      ktLines.push(`    cleanupIntervalMs = ${cleanupMin}L * 60_000,`);
    } else if (opts.verbose) {
      ktLines.push(`    cleanupIntervalMs = 60L * 60_000, // default - 1 hour`);
    }
    if (debug) ktLines.push(`    debug = true,`);
    const ktRetry = buildRetryEntry(ctx, "kotlin", 4);
    if (ktRetry) ktLines.push(ktRetry + ",");
    if (ktLines.length > 0) {
      ktLines[ktLines.length - 1] = ktLines[ktLines.length - 1].replace(/,$/, "");
    }
    return {
      install: '// Add to build.gradle.kts:\nimplementation("com.mediacache:mediacache-android:1.0.0")',
      init: `import com.mediacache.MediaCache
import com.mediacache.CacheConfig
import com.mediacache.CacheStrategy
import com.mediacache.StorageLayout
import com.mediacache.NamingStrategy

val config = CacheConfig(
${ktLines.join("\n")}
)
val cache = MediaCache(config)`,
      usage: `// cache.get returns a Handle: awaitable + observable.
val handle = cache.get("https://cdn.example.com/image.jpg")
val result = handle.await()
println(result.src)

// ExoPlayer integration
val dataSourceFactory = cache.createCacheDataSourceFactory()
val mediaItem = MediaItem.fromUri("https://cdn.example.com/video.mp4")
player.setMediaItem(mediaItem)`,
      perItem: generatePerItemCode(ctx, opts),
    };
  }

  const cppExtras: string[] = [];
  if (cacheName) cppExtras.push(`config.name = ${JSON.stringify(cacheName)};`);
  if (maxConcurrent > 0) cppExtras.push(`config.max_concurrent_downloads = ${maxConcurrent};`);
  if (ttlDays > 0) cppExtras.push(`config.default_ttl = ${ttlDays * 86_400}; // ${ttlDays} day${ttlDays !== 1 ? "s" : ""}`);
  if (layout !== "mirror") cppExtras.push(`config.layout = MC_LAYOUT_${layout.toUpperCase()};`);
  if (defaultNaming !== "original") cppExtras.push(`config.default_naming = MC_NAMING_${defaultNaming.toUpperCase()};`);
  if (ctx.toggles.ignoreServerHeaders) cppExtras.push("config.ignore_server_headers = true;");
  if (!includeQS) cppExtras.push("config.include_query_string = false;");
  if (!cleanupAtDefault) {
    cppExtras.push(`config.cleanup_interval_ms = ${cleanupMin}LL * 60000;`);
  } else if (opts.verbose) {
    cppExtras.push(`config.cleanup_interval_ms = 60LL * 60000; // default - 1 hour`);
  }
  if (debug) cppExtras.push("config.debug = true;");
  const cppRetry = buildRetryEntry(ctx, "cpp", 0);
  if (cppRetry) {
    // Strip the leading ".retry = " object-syntax for free-style assignment.
    const retryBody = cppRetry.replace(/^\.retry = mc::RetryConfig\{\n/, "").replace(/\n\}$/, "").replace(/^  /gm, "    ");
    cppExtras.push(`config.retry = mc::RetryConfig{\n${retryBody}\n};`);
  }
  const cppCore: string[] = [
    `config.base_path = ${JSON.stringify(userBasePath ?? "/tmp/mediacache")};`,
  ];
  if (!maxSizeAtDefault) {
    cppCore.push(`config.max_size_bytes = ${maxSize}LL * 1024 * 1024;`);
  } else if (opts.verbose) {
    cppCore.push(`config.max_size_bytes = ${DEFAULT_MAX_CACHE_SIZE_MB}LL * 1024 * 1024; // default - 500 MiB`);
  }
  if (!strategyAtDefault) {
    cppCore.push(`config.default_strategy = ${cppStrategyMap[strategy] ?? "MC_STRATEGY_CACHE_FIRST"};`);
  } else if (opts.verbose) {
    cppCore.push(`config.default_strategy = MC_STRATEGY_CACHE_FIRST; // default`);
  }
  if (!evictionAtDefault) {
    cppCore.push(`config.eviction_policy = ${evictionMap[eviction] ?? "MC_EVICTION_DECAY"};`);
  } else if (opts.verbose) {
    cppCore.push(`config.eviction_policy = MC_EVICTION_DECAY; // default`);
  }
  const cppCoreBlock = cppCore.join("\n");
  const cppExtrasBlock = cppExtras.length > 0 ? "\n" + cppExtras.join("\n") : "";
  // Desktop C++
  return {
    install: "# Build libmediacache from source\ncmake -B build && cmake --build build",
    init: `#include "mediacache/mediacache.h"

mc_config_t config{};
${cppCoreBlock}${cppExtrasBlock}

mc_cache_t cache = mc_create(&config);`,
    usage: `mc_get_options_t opts{};
opts.strategy = ${cppStrategyMap[strategy] ?? "MC_STRATEGY_CACHE_FIRST"};

mc_get_result_t result = mc_get(cache, "https://cdn.example.com/image.jpg", &opts);
printf("URI: %s, from cache: %d\\n", result.uri, result.from_cache);

mc_destroy(cache);`,
    perItem: generatePerItemCode(ctx, opts),
  };
}

function generateHybridCode(ctx: ConfigContext, opts: GenOpts = DEFAULT_GEN_OPTS): GeneratedCode {
  const p = ctx.platform;
  const maxSize = ctx.numbers.maxSize ?? DEFAULT_MAX_CACHE_SIZE_MB;
  const mobileLocation = ctx.singleSelections.mobileLocation ?? "cache";
  const mobileLocationAtDefault = mobileLocation === "cache";
  const eviction = ctx.singleSelections.eviction ?? ctx.singleSelections["native-eviction"] ?? "decay";
  const strategy = ctx.singleSelections.strategy ?? ctx.singleSelections["native-strategy"] ?? "cache-first";
  const maxSizeAtDefault = maxSize === DEFAULT_MAX_CACHE_SIZE_MB;
  const evictionAtDefault = eviction === "decay";
  const strategyAtDefault = strategy === "cache-first";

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
    const layout = ctx.singleSelections.layout ?? "mirror";
    const defaultNaming = ctx.singleSelections.defaultNaming ?? "original";
    const includeQS = ctx.toggles.includeQueryString;
    const debug = ctx.toggles.debug;
    const cleanupMin = ctx.numbers.cleanupInterval ?? DEFAULT_CLEANUP_INTERVAL_MIN;
    const cleanupAtDefault = cleanupMin === DEFAULT_CLEANUP_INTERVAL_MIN;
    const cacheName = getText(ctx, "name");
    const userBasePath = getText(ctx, "basePath");
    const rnLocation = ctx.singleSelections.mobileLocation ?? "cache";
    const rnLocationAtDefault = rnLocation === "cache";

    const maxConcurrent = ctx.numbers.maxConcurrent ?? 0;

    const sharedExtras = (indent: string): string[] => {
      const lines: string[] = [];
      if (cacheName) lines.push(`${indent}name: ${JSON.stringify(cacheName)},`);
      if (userBasePath) lines.push(`${indent}basePath: ${JSON.stringify(userBasePath)},`);
      if (layout !== "mirror") lines.push(`${indent}layout: "${layout}",`);
      if (defaultNaming !== "original") lines.push(`${indent}defaultNaming: "${defaultNaming}",`);
      if (ttlDays > 0) lines.push(`${indent}defaultTTL: ${ttlDays} * 86_400, // ${ttlDays} day${ttlDays !== 1 ? "s" : ""} in seconds`);
      if (maxConcurrent > 0) lines.push(`${indent}maxConcurrentDownloads: ${maxConcurrent},`);
      if (!cleanupAtDefault) {
        lines.push(`${indent}cleanupIntervalMs: ${cleanupMin} * 60_000,`);
      } else if (opts.verbose) {
        lines.push(`${indent}cleanupIntervalMs: 60 * 60_000, // default - 1 hour`);
      }
      if (ctx.toggles.ignoreServerHeaders) lines.push(`${indent}ignoreServerHeaders: true,`);
      if (!includeQS) lines.push(`${indent}includeQueryString: false,`);
      if (debug) lines.push(`${indent}debug: true,`);
      const retryLine = buildRetryEntry(ctx, "js", indent.length);
      if (retryLine) lines.push(retryLine);
      return lines;
    };

    const nativeOnly = (indent: string): string[] => {
      const lines: string[] = [];
      if (!rnLocationAtDefault) {
        lines.push(`${indent}location: "${rnLocation}", // files | documents`);
      } else if (opts.verbose) {
        lines.push(`${indent}location: "cache", // default - OS-evictable cache directory`);
      }
      return lines;
    };

    const coreInner = (indent: string): string[] => {
      const lines: string[] = [];
      if (!maxSizeAtDefault) {
        lines.push(`${indent}maxSizeBytes: ${maxSize} * 1024 * 1024,`);
      } else if (opts.verbose) {
        lines.push(`${indent}maxSizeBytes: ${DEFAULT_MAX_CACHE_SIZE_MB} * 1024 * 1024, // default - 500 MiB`);
      }
      if (!strategyAtDefault) {
        lines.push(`${indent}defaultStrategy: "${strategy}",`);
      } else if (opts.verbose) {
        lines.push(`${indent}defaultStrategy: "cache-first", // default`);
      }
      if (!evictionAtDefault) {
        lines.push(`${indent}evictionPolicy: "${eviction}",`);
      } else if (opts.verbose) {
        lines.push(`${indent}evictionPolicy: "decay", // default`);
      }
      return lines;
    };

    function jsBackendBlock(platform: string): string {
      const inner = [...coreInner("      "), ...sharedExtras("      ")];
      const innerBlock = inner.length > 0 ? "\n" + inner.join("\n") : "";
      return `    ${platform}: () => createJSBackend({${innerBlock}\n    }),`;
    }

    function nativeBackendBlock(platform: string): string {
      const inner = [`      name: "media",`, ...coreInner("      "), ...nativeOnly("      "), ...sharedExtras("      ")];
      return `    ${platform}: () => createNativeBackend({\n${inner.join("\n")}\n    }),`;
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
      perItem: generatePerItemCode(ctx, opts),
    };
  }

  if (p === "flutter") {
    const cacheName = getText(ctx, "name");
    const userBasePath = getText(ctx, "basePath");
    const layout = ctx.singleSelections.layout ?? "mirror";
    const defaultNaming = ctx.singleSelections.defaultNaming ?? "original";
    const ttlDays = ctx.numbers.defaultTTL ?? 0;
    const cleanupMin = ctx.numbers.cleanupInterval ?? DEFAULT_CLEANUP_INTERVAL_MIN;
    const cleanupAtDefault = cleanupMin === DEFAULT_CLEANUP_INTERVAL_MIN;
    const maxConcurrent = ctx.numbers.maxConcurrent ?? 0;
    const flutterLines: string[] = [];
    if (cacheName) flutterLines.push(`    name: ${JSON.stringify(cacheName)},`);
    if (mobileLocationAtDefault) {
      flutterLines.push(`    basePath: ${JSON.stringify(userBasePath ?? "mediacache")},${opts.verbose ? " // default location - getTemporaryDirectory()" : ""}`);
    } else {
      // Non-default location requires path_provider on the user side; we
      // emit the resolved absolute path inline so the snippet is copy-paste
      // ready (the surrounding `await` block below imports path_provider).
      const dartDirCall: Record<string, string> = {
        files: "getApplicationSupportDirectory()",
        documents: "getApplicationDocumentsDirectory()",
      };
      flutterLines.push(`    basePath: '\${(await ${dartDirCall[mobileLocation]}).path}/${userBasePath ?? "mediacache"}',`);
    }
    if (!maxSizeAtDefault) {
      flutterLines.push(`    maxSizeBytes: ${maxSize} * 1024 * 1024,`);
    } else if (opts.verbose) {
      flutterLines.push(`    maxSizeBytes: ${DEFAULT_MAX_CACHE_SIZE_MB} * 1024 * 1024, // default - 500 MiB`);
    }
    if (maxConcurrent > 0) flutterLines.push(`    maxConcurrentDownloads: ${maxConcurrent},`);
    if (layout !== "mirror") flutterLines.push(`    layout: StorageLayout.${layout},`);
    if (defaultNaming !== "original") flutterLines.push(`    defaultNaming: NamingStrategy.${defaultNaming},`);
    if (!evictionAtDefault) {
      flutterLines.push(`    evictionPolicy: EvictionPolicyType.${eviction},`);
    } else if (opts.verbose) {
      flutterLines.push(`    evictionPolicy: EvictionPolicyType.decay, // default`);
    }
    if (!strategyAtDefault) {
      flutterLines.push(`    defaultStrategy: CacheStrategy.${strategy.replace(/-(\w)/g, (_, c: string) => c.toUpperCase())},`);
    } else if (opts.verbose) {
      flutterLines.push(`    defaultStrategy: CacheStrategy.cacheFirst, // default`);
    }
    if (ttlDays > 0) flutterLines.push(`    defaultTTL: const Duration(days: ${ttlDays}),`);
    if (!cleanupAtDefault) {
      flutterLines.push(`    cleanupInterval: const Duration(minutes: ${cleanupMin}),`);
    } else if (opts.verbose) {
      flutterLines.push(`    cleanupInterval: const Duration(hours: 1), // default`);
    }
    if (ctx.toggles.ignoreServerHeaders) flutterLines.push(`    ignoreServerHeaders: true,`);
    if (!ctx.toggles.includeQueryString) flutterLines.push(`    includeQueryString: false,`);
    if (ctx.toggles.debug) flutterLines.push(`    debug: true,`);
    const dartRetry = buildRetryEntry(ctx, "dart", 4);
    if (dartRetry) flutterLines.push(dartRetry + ",");
    const flutterImports = ["import 'package:flutter_media_cache/flutter_media_cache.dart';"];
    if (!mobileLocationAtDefault) {
      flutterImports.push("import 'package:path_provider/path_provider.dart';");
    }
    const flutterDeps = ["  flutter_media_cache: ^1.0.0"];
    if (!mobileLocationAtDefault) flutterDeps.push("  path_provider: ^2.1.0");
    return {
      install: `# pubspec.yaml
dependencies:
${flutterDeps.join("\n")}`,
      init: `${flutterImports.join("\n")}

// Flutter cache plugin targets iOS + Android only.
final cache = await MediaCache.create(
  config: CacheConfig(
${flutterLines.join("\n")}
  ),
);`,
      usage: `final result = await cache.get('https://cdn.example.com/image.jpg');
print(result.fromCache);
print(result.src);`,
      perItem: generatePerItemCode(ctx, opts),
    };
  }

  if (p === "ionic") {
    const cacheName = getText(ctx, "name");
    const userBasePath = getText(ctx, "basePath");
    const layout = ctx.singleSelections.layout ?? "mirror";
    const defaultNaming = ctx.singleSelections.defaultNaming ?? "original";
    const ttlDays = ctx.numbers.defaultTTL ?? 0;
    const cleanupMin = ctx.numbers.cleanupInterval ?? DEFAULT_CLEANUP_INTERVAL_MIN;
    const cleanupAtDefault = cleanupMin === DEFAULT_CLEANUP_INTERVAL_MIN;
    const maxConcurrent = ctx.numbers.maxConcurrent ?? 0;
    const ionicLines: string[] = [];
    if (cacheName) ionicLines.push(`  name: ${JSON.stringify(cacheName)},`);
    if (userBasePath) ionicLines.push(`  basePath: ${JSON.stringify(userBasePath)},`);
    if (!maxSizeAtDefault) {
      ionicLines.push(`  maxSizeBytes: ${maxSize} * 1024 * 1024,`);
    } else if (opts.verbose) {
      ionicLines.push(`  maxSizeBytes: ${DEFAULT_MAX_CACHE_SIZE_MB} * 1024 * 1024, // default - 500 MiB`);
    }
    if (maxConcurrent > 0) ionicLines.push(`  maxConcurrentDownloads: ${maxConcurrent},`);
    if (layout !== "mirror") ionicLines.push(`  layout: "${layout}",`);
    if (defaultNaming !== "original") ionicLines.push(`  defaultNaming: "${defaultNaming}",`);
    if (!strategyAtDefault) {
      ionicLines.push(`  defaultStrategy: "${strategy}",`);
    } else if (opts.verbose) {
      ionicLines.push(`  defaultStrategy: "cache-first", // default`);
    }
    if (!evictionAtDefault) {
      ionicLines.push(`  evictionPolicy: "${eviction}",`);
    } else if (opts.verbose) {
      ionicLines.push(`  evictionPolicy: "decay", // default`);
    }
    if (ttlDays > 0) ionicLines.push(`  defaultTTL: ${ttlDays} * 86_400, // ${ttlDays} day${ttlDays !== 1 ? "s" : ""} in seconds`);
    if (!cleanupAtDefault) {
      ionicLines.push(`  cleanupIntervalMs: ${cleanupMin} * 60_000,`);
    } else if (opts.verbose) {
      ionicLines.push(`  cleanupIntervalMs: 60 * 60_000, // default - 1 hour`);
    }
    if (ctx.toggles.ignoreServerHeaders) ionicLines.push(`  ignoreServerHeaders: true,`);
    if (!ctx.toggles.includeQueryString) ionicLines.push(`  includeQueryString: false,`);
    if (ctx.toggles.debug) ionicLines.push(`  debug: true,`);
    const ionicRetry = buildRetryEntry(ctx, "js", 2);
    if (ionicRetry) ionicLines.push(ionicRetry);
    return {
      install: "npm install capacitor-media-cache",
      // The Capacitor binding follows the plugin convention: every
      // method returns a Promise. Cache instances are created via
      // `MediaCache.create({ config })` and routed by `cacheId`. On
      // iOS / Android this delegates to the native SDKs
      // (MediaCacheKit / mediacache-android); on the web (PWA, Android
      // WebView, browser preview) it delegates to the `media-cache`
      // JS core via the bundled `MediaCacheWeb` adapter.
      init: `import { MediaCache } from 'capacitor-media-cache';

const { cacheId } = await MediaCache.create({
  config: {
${ionicLines.join("\n")}
    // Web-only platform overrides - ignored on iOS / Android, which
    // route through the native SDKs and pick storage from the
    // CacheConfig basePath instead.
    web: {
      storageType: 'indexeddb',
      cacheName: ${JSON.stringify(cacheName ?? "ionic-cache")},
    },
  },
});`,
      // Two flavours: plain `get()` (Promise - idiomatic Capacitor) for
      // one-shot reads, and `getLive()` (returns a Handle) for live
      // progress, cancel, setPriority, and per-item events.
      usage: `// One-shot: same Promise shape every other Capacitor plugin uses.
const result = await MediaCache.get({
  cacheId,
  url: 'https://cdn.example.com/image.jpg',
});
console.log(result?.fromCache);

// Live + observable: same Handle shape exposed on Swift / Kotlin / RN / JS.
const handle = MediaCache.getLive({
  cacheId,
  url: 'https://cdn.example.com/image.jpg',
});
const off = handle.on('downloadProgress', (e) => {
  console.log(\`\${e.percent}% - \${e.bytesReceived}/\${e.totalBytes} bytes\`);
}, { everyMs: 100 });
const entry = await handle;  // Handle is awaitable
off();`,
      perItem: generatePerItemCode(ctx, opts),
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

function TextInput({
  opt,
  value,
  onChange,
}: {
  opt: TextOption;
  value: string;
  onChange: (v: string) => void;
}) {
  const isMulti = opt.placeholder.includes("\n");
  return (
    <div className="cfg-text-input">
      <label className="cfg-text-label">
        <span className="cfg-text-icon">{opt.icon}</span>
        <span>{opt.label}</span>
      </label>
      {isMulti ? (
        <textarea
          className={`cfg-text-field${opt.monospace ? " mono" : ""}`}
          rows={3}
          value={value}
          placeholder={opt.placeholder}
          onChange={(e) => onChange(e.target.value)}
          spellCheck={false}
        />
      ) : (
        <input
          type="text"
          className={`cfg-text-field${opt.monospace ? " mono" : ""}`}
          value={value}
          placeholder={opt.placeholder}
          onChange={(e) => onChange(e.target.value)}
          spellCheck={false}
        />
      )}
      {opt.helper && <p className="cfg-text-helper">{opt.helper}</p>}
    </div>
  );
}

function RetrySection({
  toggles,
  numbers,
  singleSelections,
  onToggle,
  onNumberChange,
  onSelect,
}: {
  toggles: Record<string, boolean>;
  numbers: Record<string, number>;
  singleSelections: Record<string, string>;
  onToggle: (id: string) => void;
  onNumberChange: (id: string, v: number) => void;
  onSelect: (sectionId: string, choiceId: string) => void;
}) {
  const enabled = toggles.retryEnabled ?? RETRY_DEFAULTS.enabled;
  const onReconnect = toggles.retryOnReconnect ?? RETRY_DEFAULTS.retryOnReconnect;
  const maxReconnect = numbers.maxReconnectRetries ?? RETRY_DEFAULTS.maxReconnectRetries;
  const reconnectSec = numbers.reconnectWaitSec ?? RETRY_DEFAULTS.reconnectWaitSec;
  const maxHttp = numbers.maxRetriesHttp ?? RETRY_DEFAULTS.maxRetriesHttp;
  const backoff = singleSelections.backoff ?? RETRY_DEFAULTS.backoff;

  return (
    <div className="cfg-section cfg-retry">
      <div className="cfg-section-header">
        <span className="cfg-section-icon">{"\uD83D\uDD01"}</span>
        <div>
          <h3 className="cfg-section-title">Retry &amp; Reconnect</h3>
          <p className="cfg-section-desc">
            Two independent lanes share one config. <strong>Transport lane</strong> (offline / DNS / TCP reset) is
            <em> on by default</em>; <strong>HTTP lane</strong> (4xx / 5xx) is <em>off by default</em>.
          </p>
        </div>
      </div>

      <div className="cfg-toggle-inline" onClick={() => onToggle("retryEnabled")}>
        <div className={`cfg-switch small${enabled ? " on" : ""}`}>
          <div className="cfg-switch-thumb" />
        </div>
        <div>
          <span>Retry master switch</span>
          <p className="cfg-toggle-desc">When off, the engine performs a single attempt and surfaces the original error.</p>
        </div>
      </div>

      {enabled && (
        <div className="cfg-retry-lanes">
          {/* ── Transport lane ─────────────────────────── */}
          <div className="cfg-retry-lane">
            <div className="cfg-retry-lane-header">
              <span className="cfg-retry-lane-tag tag-transport">Transport lane</span>
              <span className="cfg-retry-lane-default">on by default</span>
            </div>
            <p className="cfg-retry-lane-desc">
              Failures with no HTTP status (offline, DNS, TCP reset). On reconnect, the engine waits for the runtime to
              come back online before each attempt.
            </p>

            <div className="cfg-toggle-inline" onClick={() => onToggle("retryOnReconnect")}>
              <div className={`cfg-switch small${onReconnect ? " on" : ""}`}>
                <div className="cfg-switch-thumb" />
              </div>
              <div>
                <span>Wait for <code>online</code> event between attempts</span>
                <p className="cfg-toggle-desc">When off, transport retries fire immediately (only respect the backoff curve).</p>
              </div>
            </div>

            <div className="cfg-numbers-grid">
              <NumberStepper
                opt={{ id: "maxReconnectRetries", label: "Max reconnect retries (\u22121 = unlimited)", icon: "#", value: RETRY_DEFAULTS.maxReconnectRetries, min: -1, max: 20, step: 1 }}
                value={maxReconnect}
                onChange={(v) => onNumberChange("maxReconnectRetries", v)}
              />
              <NumberStepper
                opt={{ id: "reconnectWaitSec", label: "Max wait per attempt (s, \u22121 = forever)", icon: "\u23F1\uFE0F", value: RETRY_DEFAULTS.reconnectWaitSec, min: -1, max: 600, step: 5, unit: "s" }}
                value={reconnectSec}
                onChange={(v) => onNumberChange("reconnectWaitSec", v)}
              />
            </div>
            <p className="cfg-text-helper">
              {maxReconnect < 0 ? "Unbounded retries" : `Up to ${maxReconnect} reconnect attempt${maxReconnect === 1 ? "" : "s"}`}
              {" \u00B7 "}
              {reconnectSec < 0 ? "wait forever for connectivity" : `wait at most ${reconnectSec}s per attempt`}.
            </p>
          </div>

          {/* ── HTTP lane ──────────────────────────────── */}
          <div className="cfg-retry-lane">
            <div className="cfg-retry-lane-header">
              <span className="cfg-retry-lane-tag tag-http">HTTP lane</span>
              <span className="cfg-retry-lane-default">off by default</span>
            </div>
            <p className="cfg-retry-lane-desc">
              Failures with an HTTP status. Default is <code>0</code> retries - 4xx / 5xx surface immediately. Bump to opt
              in. <code>408 / 429 / 5xx</code> are retried; other 4xx are not (use <code>perStatusCode</code> to override).
            </p>

            <div className="cfg-numbers-grid">
              <NumberStepper
                opt={{ id: "maxRetriesHttp", label: "Max HTTP retries (0 = disabled)", icon: "#", value: RETRY_DEFAULTS.maxRetriesHttp, min: 0, max: 10, step: 1 }}
                value={maxHttp}
                onChange={(v) => onNumberChange("maxRetriesHttp", v)}
              />
            </div>
            <p className="cfg-text-helper">
              {maxHttp === 0 ? "HTTP retries disabled - errors propagate on first attempt." : `Up to ${maxHttp} retry attempt${maxHttp === 1 ? "" : "s"} on retryable HTTP errors.`}
            </p>
          </div>

          {/* ── Backoff (shared) ───────────────────────── */}
          <div className="cfg-retry-lane cfg-retry-lane-shared">
            <div className="cfg-retry-lane-header">
              <span className="cfg-retry-lane-tag tag-shared">Backoff curve</span>
              <span className="cfg-retry-lane-default">shared by both lanes</span>
            </div>
            <p className="cfg-retry-lane-desc">
              Both lanes use the same backoff formula. <code>jitter</code> adds &plusmn;{Math.round((numbers.backoffJitter ?? RETRY_DEFAULTS.backoffJitter) * 100)}% randomness to avoid thundering herds.
            </p>

            <div className="cfg-pills">
              {RETRY_BACKOFF_CHOICES.map((c) => (
                <button
                  key={c.id}
                  className={`cfg-pill${backoff === c.id ? " selected" : ""}`}
                  onClick={() => onSelect("backoff", c.id)}
                  title={c.description}
                >
                  {c.icon && <span className="cfg-pill-icon">{c.icon}</span>}
                  <span>{c.label}</span>
                </button>
              ))}
            </div>

            <div className="cfg-numbers-grid">
              <NumberStepper
                opt={{ id: "backoffDelayMs", label: "Base delay (ms)", icon: "\u23F1\uFE0F", value: RETRY_DEFAULTS.backoffDelayMs, min: 100, max: 30_000, step: 100, unit: "ms" }}
                value={numbers.backoffDelayMs ?? RETRY_DEFAULTS.backoffDelayMs}
                onChange={(v) => onNumberChange("backoffDelayMs", v)}
              />
              <NumberStepper
                opt={{ id: "maxBackoffDelayMs", label: "Max delay (ms)", icon: "\uD83C\uDF21\uFE0F", value: RETRY_DEFAULTS.maxBackoffDelayMs, min: 1000, max: 600_000, step: 1000, unit: "ms" }}
                value={numbers.maxBackoffDelayMs ?? RETRY_DEFAULTS.maxBackoffDelayMs}
                onChange={(v) => onNumberChange("maxBackoffDelayMs", v)}
              />
              <NumberStepper
                opt={{ id: "backoffJitter", label: "Jitter (0\u20131)", icon: "\uD83C\uDFB2", value: RETRY_DEFAULTS.backoffJitter, min: 0, max: 1, step: 0.05 }}
                value={numbers.backoffJitter ?? RETRY_DEFAULTS.backoffJitter}
                onChange={(v) => onNumberChange("backoffJitter", v)}
              />
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function StickyHeader({
  icon,
  title,
  subtitle,
  variant,
}: {
  icon: string;
  title: string;
  subtitle?: string;
  variant: "platform" | "cache" | "item";
}) {
  const ref = useRef<HTMLDivElement | null>(null);
  // Publish this wrapper's measured height to `--cfg-sticky-<variant>-h`
  // on the scroll container so the next sticky header below stacks
  // exactly under it regardless of font, zoom, or text wrapping.
  useEffect(() => {
    const wrap = ref.current;
    if (!wrap) return;
    let parent: HTMLElement | null = wrap.parentElement;
    while (parent && !parent.classList.contains("cfg-pickers")) {
      parent = parent.parentElement;
    }
    if (!parent) return;
    const cssVar = `--cfg-sticky-${variant}-h`;
    const update = () => {
      // Ceil rather than round so the next wrapper below pins at-or-
      // just-after the previous wrapper's bottom edge — never overlapping
      // it due to sub-pixel rendering.
      parent!.style.setProperty(
        cssVar,
        `${Math.ceil(wrap.getBoundingClientRect().height)}px`,
      );
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(wrap);
    return () => {
      ro.disconnect();
      parent!.style.removeProperty(cssVar);
    };
  }, [variant]);
  const handleClick = () => {
    const wrap = ref.current;
    if (!wrap) return;
    // Find the scroll container (the configurator's left column).
    let parent: HTMLElement | null = wrap.parentElement;
    while (parent && !parent.classList.contains("cfg-pickers")) {
      parent = parent.parentElement;
    }
    if (!parent) {
      wrap.scrollIntoView({ behavior: "smooth", block: "start" });
      return;
    }
    // We need the wrapper's *natural* in-flow top within the scroll
    // container, ignoring its current sticky offset. Temporarily turn
    // off sticky positioning, measure, then restore.
    const prevPos = wrap.style.position;
    wrap.style.position = "static";
    const headerTop = wrap.getBoundingClientRect().top;
    const parentTop = parent.getBoundingClientRect().top;
    const naturalOffset = parent.scrollTop + (headerTop - parentTop);
    wrap.style.position = prevPos;
    // After this scroll the wrapper will pin at its sticky `top` value
    // (e.g. the per-item header sits below the cache header). Subtract
    // that so the content below the header isn't hidden behind the
    // pinned bar.
    const stickyTop = parseFloat(getComputedStyle(wrap).top) || 0;
    const target = Math.max(0, naturalOffset - stickyTop);
    parent.scrollTo({ top: target, behavior: "smooth" });
  };
  return (
    <div ref={ref} className={`cfg-sticky-wrap cfg-sticky-wrap-${variant}`}>
      <button
        type="button"
        onClick={handleClick}
        className={`cfg-sticky-bar cfg-sticky-${variant}`}
        aria-label={`Scroll to ${title}`}
      >
        <span className="cfg-sticky-icon">{icon}</span>
        <div className="cfg-sticky-text">
          <div className="cfg-sticky-title">{title}</div>
          {subtitle && <div className="cfg-sticky-subtitle">{subtitle}</div>}
        </div>
        <span className={`cfg-sticky-tag tag-${variant}`}>
          {variant === "platform"
            ? "Stack"
            : variant === "cache"
              ? "MediaCacheConfig"
              : "GetOptions / PutOptions"}
        </span>
      </button>
    </div>
  );
}

/**
 * Identifies which generated code block a configuration change should
 * draw the user's attention to. The Configurator emits one of these
 * keys whenever a value changes; matching {@link CodePanel} instances
 * scroll themselves into view + briefly flash so the user can connect
 * the dot they just moved to the line in the snippet that updated.
 */
type CodePanelKey = "install" | "init" | "usage" | "perItem" | "sw";

interface CodeChange {
  /** Which panel block to scroll + flash. */
  panel: CodePanelKey;
  /**
   * Optional regex (string source) used to find a specific line inside
   * the panel - when present, the matching line is also flashed and
   * scrolled into view (rather than just the panel container).
   */
  linePattern?: string;
  /** Monotonic clock so the same field firing twice still re-triggers. */
  ts: number;
}

function CodePanel({
  code,
  label,
  panelKey,
  change,
}: {
  code: string;
  label: string;
  panelKey: CodePanelKey;
  change: CodeChange | null;
}) {
  const [copied, setCopied] = useState(false);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const lineRefs = useRef<Array<HTMLDivElement | null>>([]);
  // `flashCount` increments every time we receive a `change` targeted at
  // this panel - we use it as the React key on the flash overlay so the
  // CSS animation re-triggers cleanly even on repeated rapid changes.
  const [flashCount, setFlashCount] = useState(0);
  const [activeLineIdx, setActiveLineIdx] = useState<number | null>(null);

  const handleCopy = useCallback(() => {
    navigator.clipboard.writeText(code).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  }, [code]);

  const lines = useMemo(() => code.split("\n"), [code]);

  // When the change targets this panel, find the matching line (if any),
  // scroll it into view, and bump `flashCount` so the CSS pulse fires.
  useEffect(() => {
    if (!change || change.panel !== panelKey) {
      setActiveLineIdx(null);
      return;
    }
    setFlashCount((n) => n + 1);

    let lineIdx: number | null = null;
    if (change.linePattern) {
      try {
        const re = new RegExp(change.linePattern);
        for (let i = 0; i < lines.length; i++) {
          if (re.test(lines[i])) {
            lineIdx = i;
            break;
          }
        }
      } catch {
        // Bad regex source - fall back to whole-panel flash.
      }
    }
    setActiveLineIdx(lineIdx);

    // Defer the scroll so React commits the new line refs first; then
    // prefer scrolling the matched line into view, falling back to the
    // panel container.
    const id = window.setTimeout(() => {
      const target =
        (lineIdx !== null && lineRefs.current[lineIdx]) || containerRef.current;
      target?.scrollIntoView({
        behavior: "smooth",
        block: lineIdx !== null ? "center" : "nearest",
      });
    }, 16);
    return () => window.clearTimeout(id);
  }, [change, panelKey, lines]);

  // Auto-clear the active-line highlight after the flash animation ends
  // so subsequent unrelated re-renders don't keep the line highlighted.
  useEffect(() => {
    if (activeLineIdx === null) return;
    const id = window.setTimeout(() => setActiveLineIdx(null), 1500);
    return () => window.clearTimeout(id);
  }, [activeLineIdx, flashCount]);

  if (!code) return null;
  return (
    <div
      ref={containerRef}
      className={`cfg-code-block${flashCount > 0 ? ` cfg-flash-${flashCount % 2}` : ""}`}
    >
      <div className="cfg-code-header">
        <span className="cfg-code-label">{label}</span>
        <button className="cfg-copy-btn" onClick={handleCopy}>
          {copied ? "Copied!" : "Copy"}
        </button>
      </div>
      <pre>
        <code>
          {lines.map((line, i) => (
            <div
              key={i}
              ref={(el) => {
                lineRefs.current[i] = el;
              }}
              className={`cfg-code-line${activeLineIdx === i ? " cfg-code-line-flash" : ""}`}
            >
              {line.length > 0 ? line : "\u200B"}
            </div>
          ))}
        </code>
      </pre>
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
            {totalMB.toFixed(0)} MB cached, {maxSizeMB} MB budget{overBudget ? ` - ${evictedMB.toFixed(0)} MB across ${evictedCount} file${evictedCount !== 1 ? "s" : ""} would be evicted` : " - within budget, no eviction needed"}.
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
                  <span className="cfg-sim-cutoff-label">eviction cutoff - {maxSizeMB} MB budget</span>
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
    for (const s of [
      ...JS_FEATURES,
      ...NATIVE_FEATURES,
      PER_ITEM_STRATEGIES,
      STORAGE_LAYOUT,
      DEFAULT_NAMING,
      MOBILE_LOCATION,
      PER_ITEM_NAMING,
      PER_ITEM_PRIORITY,
      PER_ITEM_CREDENTIALS,
    ]) {
      const def = s.choices.find((c) => c.isDefault);
      defaults[s.id] = def?.id ?? s.choices[0]?.id ?? "";
    }
    defaults.iosBackend = "native";
    defaults.androidBackend = "native";
    defaults.backoff = RETRY_DEFAULTS.backoff;
    // Default hook - only visible once `hooksEnabled` is on.
    defaults.hook = "useCachedMedia";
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
    t.perItemIncludeQueryString = true;
    t.ignoreServerHeaders = false;
    t.includeQueryString = true;
    t.debug = false;
    t.serviceWorker = false;
    t.retryEnabled = RETRY_DEFAULTS.enabled;
    t.retryOnReconnect = RETRY_DEFAULTS.retryOnReconnect;
    // Opt-in section gates - both off by default.
    // - hooksEnabled drives the framework Hooks picker + the Usage snippet
    // - stateEnabled drives the State Management picker
    t.hooksEnabled = false;
    t.stateEnabled = false;
    return t;
  });

  const [texts, setTexts] = useState<Record<string, string>>({});

  const [numbers, setNumbers] = useState<Record<string, number>>(() => {
    const n: Record<string, number> = {};
    for (const o of NUMBER_OPTIONS) n[o.id] = o.value;
    for (const t of TOGGLE_FEATURES) {
      for (const c of t.children ?? []) n[c.id] = c.value;
    }
    n[DECAY_HALFLIFE_OPTION.id] = DECAY_HALFLIFE_OPTION.value;
    for (const d of DECAY_WEIGHT_OPTIONS) n[d.id] = d.value;
    n.perItemTtl = 0;
    n.maxRetriesHttp = RETRY_DEFAULTS.maxRetriesHttp;
    n.maxReconnectRetries = RETRY_DEFAULTS.maxReconnectRetries;
    n.reconnectWaitSec = RETRY_DEFAULTS.reconnectWaitSec;
    n.backoffDelayMs = RETRY_DEFAULTS.backoffDelayMs;
    n.maxBackoffDelayMs = RETRY_DEFAULTS.maxBackoffDelayMs;
    n.backoffJitter = RETRY_DEFAULTS.backoffJitter;
    return n;
  });

  const ctx: ConfigContext = useMemo(
    () => ({ platform, targetPlatforms, singleSelections, multiSelections, toggles, numbers, texts }),
    [platform, targetPlatforms, singleSelections, multiSelections, toggles, numbers, texts],
  );

  const jsActive = isJsCore(ctx);
  const nativeActive = isCppCore(ctx);
  const hybridActive = isHybrid(ctx);
  const isDecaySelected = ctx.singleSelections.eviction === "decay";

  // Tracks the most recently modified configuration value so we can scroll
  // the relevant code block into view + flash the matching line. The
  // CodePanel components subscribe to this and animate when their key
  // matches; consumers only need to call `markChange(...)` from a handler.
  const [lastChange, setLastChange] = useState<CodeChange | null>(null);
  const markChange = useCallback(
    (panel: CodePanelKey, linePattern?: string) => {
      setLastChange({ panel, linePattern, ts: Date.now() });
    },
    [],
  );

  // Maps a configuration field id (the `id` on a section, toggle,
  // number, or text input) to the code-panel + line pattern that
  // change should pull the user's eye to. Patterns are intentionally
  // generic - each generator emits enough surrounding context that
  // a property-name lookahead is unambiguous.
  const panelForField = useCallback(
    (fieldId: string): { panel: CodePanelKey; linePattern?: string } => {
      // Per-item options live in the Per-Item panel.
      if (fieldId.startsWith("perItem")) {
        const map: Record<string, string> = {
          perItemStrategy: "(strategy[: =])",
          perItemNaming: "(naming[: =])",
          perItemPriority: "(priority[: =])",
          perItemCredentials: "(credentials[: =])",
          perItemCacheKey: "(cacheKey[: =]|cache_key)",
          perItemFilename: "(filename[: =])",
          perItemVersion: "(version[: =])",
          perItemTags: "(tags[: =])",
          perItemHeaders: "(headers[: =])",
          perItemTtl: "(ttl[: =])",
          perItemPinned: "(pinned[: =])",
          perItemIgnoreHeaders: "(ignoreServerHeaders|ignore_server_headers)",
          perItemIncludeQueryString: "(includeQueryString|include_query_string)",
        };
        return { panel: "perItem", linePattern: map[fieldId] };
      }
      // Hook selection drives the Usage panel.
      if (fieldId === "hook" || fieldId === "hooksEnabled") {
        return { panel: "usage" };
      }
      // Everything else lives in the Initialize block.
      const initPatterns: Record<string, string> = {
        layout: "^\\s*layout[: =]",
        defaultNaming: "(defaultNaming|default_naming)",
        eviction: "(EvictionPolicy|eviction_policy|MC_EVICTION_)",
        "native-eviction": "(EvictionPolicy|eviction_policy|MC_EVICTION_)",
        strategy: "(defaultStrategy|default_strategy|MC_STRATEGY_)",
        "native-strategy": "(defaultStrategy|default_strategy|MC_STRATEGY_)",
        storage: "(StorageAdapter|storage[: =])",
        http: "(request[: =]|axios|ky|got)",
        logger: "(debug|logger)",
        state: "(createCacheStore|createReduxBinding|createZustandSlice|createMobxBinding|mediaCacheReducer)",
        stateEnabled: "(createCacheStore|createReduxBinding|createZustandSlice|createMobxBinding|mediaCacheReducer)",
        mobileLocation: "(basePath|base_path|cacheDir|CachesDirectory|filesDir|TemporaryDirectory|DocumentsDirectory|ApplicationSupportDirectory)",
        name: "^\\s*name[: =]",
        basePath: "(basePath|base_path)",
        maxSize: "(maxSizeBytes|max_size_bytes)",
        maxConcurrent: "(maxConcurrentDownloads|max_concurrent_downloads)",
        defaultTTL: "(defaultTTL|default_ttl)",
        cleanupInterval: "(cleanupIntervalMs|cleanup_interval_ms)",
        ignoreServerHeaders: "(ignoreServerHeaders|ignore_server_headers)",
        includeQueryString: "(includeQueryString|include_query_string)",
        debug: "(debug)",
        decayHalfLife: "(decayHalfLifeMs|half_life)",
        decaySizeWeight: "(sizeWeight|size_weight)",
        decayAgeWeight: "(ageWeight|age_weight)",
        proactiveSweep: "(proactiveSweep|proactive_sweep)",
        sweepTarget: "(targetPercent|target_percent)",
        sweepInterval: "(intervalHours|interval_hours)",
        idleDecay: "(idleCacheDecay|idle_cache_decay)",
        idleHalfLife: "(halfLifeDays|half_life_days)",
        idleMinBudget: "(minBudgetBytes|min_budget_bytes)",
        videoChunking: "(videoChunking|video_chunking)",
        chunkSize: "(chunkSizeBytes|chunk_size_bytes)",
        retryEnabled: "(retry[: =])",
        retryOnReconnect: "(retryOnReconnect|retry_on_reconnect)",
        reconnectWaitSec: "(reconnectWaitMs|reconnect_wait_ms)",
        maxReconnectRetries: "(maxReconnectRetries|max_reconnect_retries)",
        maxRetriesHttp: "(maxRetries[: =]|max_retries)",
        backoff: "(backoff[: =])",
        backoffDelayMs: "(backoffDelay|backoff_delay)",
        maxBackoffDelayMs: "(maxBackoffDelay|max_backoff_delay)",
        backoffJitter: "(backoffJitter|backoff_jitter)",
        serviceWorker: "(registerServiceWorker)",
      };
      return { panel: "init", linePattern: initPatterns[fieldId] };
    },
    [],
  );

  const handleSingleSelect = useCallback((sectionId: string, choiceId: string) => {
    setSingleSelections((prev) => ({ ...prev, [sectionId]: choiceId }));
    const { panel, linePattern } = panelForField(sectionId);
    markChange(panel, linePattern);
  }, [markChange, panelForField]);

  const handleMultiSelect = useCallback((sectionId: string, choiceId: string) => {
    setMultiSelections((prev) => {
      const current = prev[sectionId] ?? [];
      const next = current.includes(choiceId)
        ? current.filter((id) => id !== choiceId)
        : [...current, choiceId];
      return { ...prev, [sectionId]: next };
    });
    const { panel, linePattern } = panelForField(sectionId);
    markChange(panel, linePattern);
  }, [markChange, panelForField]);

  const handleToggle = useCallback((id: string) => {
    setToggles((prev) => ({ ...prev, [id]: !prev[id] }));
    const { panel, linePattern } = panelForField(id);
    markChange(panel, linePattern);
  }, [markChange, panelForField]);

  const handleNumberChange = useCallback((id: string, value: number) => {
    setNumbers((prev) => ({ ...prev, [id]: value }));
    const { panel, linePattern } = panelForField(id);
    markChange(panel, linePattern);
  }, [markChange, panelForField]);

  const handleTextChange = useCallback((id: string, value: string) => {
    setTexts((prev) => ({ ...prev, [id]: value }));
    const { panel, linePattern } = panelForField(id);
    markChange(panel, linePattern);
  }, [markChange, panelForField]);

  const handleTargetToggle = useCallback((id: string) => {
    setTargetPlatforms((prev) =>
      prev.includes(id) ? prev.filter((t) => t !== id) : [...prev, id],
    );
  }, []);

  const handlePlatformSwitch = useCallback((id: string) => {
    setPlatform(id);
    // Flutter has no Web target - drop it from the active target set
    // so the user never sees an invalid combination.
    if (id === "flutter") {
      setTargetPlatforms((prev) => {
        const filtered = prev.filter((t) => t !== "web");
        return filtered.length > 0 ? filtered : ["ios", "android"];
      });
    }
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

  // Code-panel mode - "Minimal" (the default; only emit options that
  // diverge from defaults) vs "Full" (emit every option, with default
  // values annotated). Drives the `verbose` flag threaded through every
  // code generator.
  const [verboseCode, setVerboseCode] = useState(false);

  const code = useMemo(
    () => generateCode(ctx, { verbose: verboseCode }),
    [ctx, verboseCode],
  );

  return (
    <div className="cfg-page">
      <div className="cfg-layout">
        {/* Left: Pickers */}
        <div className="cfg-pickers">

          <StickyHeader
            icon={"\uD83D\uDCE6"}
            title="Platform & Framework"
            subtitle="Choose where your app runs"
            variant="platform"
          />

          {/* Platform */}
          <div className="cfg-section cfg-platform-section">
            {PLATFORM_GROUPS.map((group) => (
              <div key={group} className="cfg-platform-group">
                <div className="cfg-platform-group-label">{group}</div>
                <div className="cfg-pills">
                  {PLATFORMS.filter((p) => p.group === group).map((p) => (
                    <button
                      key={p.id}
                      className={`cfg-pill cfg-pill-platform${platform === p.id ? " selected" : ""}`}
                      onClick={() => handlePlatformSwitch(p.id)}
                      title={p.description}
                    >
                      <span className="cfg-pill-icon cfg-pill-logo">
                        <PlatformLogo id={p.id} />
                      </span>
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
                {allowedHybridTargets(platform).map((t) => (
                  <button
                    key={t.id}
                    className={`cfg-pill${targetPlatforms.includes(t.id) ? " selected" : ""}`}
                    onClick={() => handleTargetToggle(t.id)}
                  >
                    <span className="cfg-pill-icon cfg-pill-logo">
                      {t.id === "ios" || t.id === "android" ? <PlatformLogo id={t.id} /> : t.icon}
                    </span>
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

          <StickyHeader
            icon={"\u2699\uFE0F"}
            title="Cache Init Options"
            subtitle="Set once when you create the cache - applies to every entry by default"
            variant="cache"
          />

          {/* Identity & path (name, basePath, location) */}
          <div className="cfg-section">
            <div className="cfg-section-header">
              <span className="cfg-section-icon">{"\uD83C\uDFF7\uFE0F"}</span>
              <div>
                <h3 className="cfg-section-title">Identity &amp; Path</h3>
                <p className="cfg-section-desc">Cache name (used as a namespace) and where files live on disk.</p>
              </div>
            </div>
            <div className="cfg-text-grid">
              {CACHE_TEXT_OPTIONS.map((opt) => (
                <TextInput
                  key={opt.id}
                  opt={opt}
                  value={texts[opt.id] ?? ""}
                  onChange={(v) => handleTextChange(opt.id, v)}
                />
              ))}
            </div>
            {["ios", "android", "react-native", "flutter"].includes(ctx.platform) && (
              <div style={{ marginTop: 12 }}>
                <PillPicker
                  section={MOBILE_LOCATION}
                  selected={singleSelections.mobileLocation ?? "cache"}
                  onSelect={(id) => handleSingleSelect("mobileLocation", id)}
                />
              </div>
            )}
          </div>

          {/* Storage Layout & Default Naming */}
          <PillPicker
            section={STORAGE_LAYOUT}
            selected={singleSelections.layout ?? "mirror"}
            onSelect={(id) => handleSingleSelect("layout", id)}
          />
          <PillPicker
            section={DEFAULT_NAMING}
            selected={singleSelections.defaultNaming ?? "original"}
            onSelect={(id) => handleSingleSelect("defaultNaming", id)}
          />

          {/* Global number options */}
          <div className="cfg-section">
            <div className="cfg-section-header">
              <span className="cfg-section-icon">{"\u2699\uFE0F"}</span>
              <div>
                <h3 className="cfg-section-title">General</h3>
                <p className="cfg-section-desc">Cache size, concurrency, TTL, and cleanup interval</p>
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

            <div className="cfg-toggle-inline" onClick={() => handleToggle("includeQueryString")}>
              <div className={`cfg-switch small${toggles.includeQueryString ? " on" : ""}`}>
                <div className="cfg-switch-thumb" />
              </div>
              <div>
                <span>Include query string in cache key <span className="cfg-explainer-default">default on</span></span>
                <p className="cfg-toggle-desc">When off, <code>?v=2</code> and <code>?t=cached</code> hit the same cache entry - the query is stripped before hashing.</p>
              </div>
            </div>

            <div className="cfg-toggle-inline" onClick={() => handleToggle("debug")}>
              <div className={`cfg-switch small${toggles.debug ? " on" : ""}`}>
                <div className="cfg-switch-thumb" />
              </div>
              <div>
                <span>Debug logging</span>
                <p className="cfg-toggle-desc">Verbose log output from the cache engine. Native platforms route this through <code>os_log</code> / <code>android.util.Log</code>.</p>
              </div>
            </div>

            <div className="cfg-ttl-explainer">
              <div className="cfg-section-header">
                <span className="cfg-section-icon">{"\u23F0"}</span>
                <div>
                  <h3 className="cfg-section-title">TTL Resolution</h3>
                  <p className="cfg-section-desc">How freshness is determined - click a mode to configure</p>
                </div>
              </div>
              <div className="cfg-explainer-grid">
                <div className={`cfg-explainer-card${ttlMode === "server-driven" ? " active" : ""}`} onClick={() => setTtlMode("server-driven")}>
                  <strong>Server-Driven</strong> <span className="cfg-explainer-default">default</span> - Leave TTL unset. <code>Cache-Control</code> / <code>Expires</code> headers drive freshness. If no headers are present, content is cached indefinitely.
                </div>
                <div className={`cfg-explainer-card${ttlMode === "explicit" ? " active" : ""}`} onClick={() => setTtlMode("explicit")}>
                  <strong>Explicit</strong> - Set <code>defaultTTL</code>. You control freshness. Server headers are completely ignored.
                </div>
                <div className={`cfg-explainer-card${ttlMode === "cache-everything" ? " active" : ""}`} onClick={() => setTtlMode("cache-everything")}>
                  <strong>Cache-Everything</strong> - Set <code>ignoreServerHeaders: true</code>. Content cached indefinitely. Only evicted by size/policy.
                </div>
              </div>
              <div className="cfg-ttl-cascade">
                <strong>Resolution cascade</strong> (first match wins):
                <ol>
                  <li>Per-request <code>ttl</code> (if set, headers ignored)</li>
                  <li>Config <code>defaultTTL</code> (if set, headers ignored)</li>
                  <li><code>ignoreServerHeaders: true</code> - cache indefinitely</li>
                  <li>Server headers (<code>Cache-Control</code>, then <code>Expires</code>)</li>
                  <li>No TTL, no headers - cache indefinitely</li>
                </ol>
                <p className="cfg-ttl-cascade-note">Your explicit settings always win. Server headers are a fallback, never a co-pilot.</p>
              </div>
            </div>
          </div>

          {/* JS Core features */}
          {jsActive &&
            JS_FEATURES.map((section) => {
              // The State Management section is special: gated behind an
              // opt-in switch (toggles.stateEnabled). The switch always
              // renders; the picker only when on. We render the switch
              // header here and short-circuit if `showWhen` would have
              // hidden the picker, so the user still sees + can flip the
              // toggle even when no binding has been chosen.
              if (section.id === "state") {
                const on = toggles.stateEnabled === true;
                return (
                  <div key={section.id} className="cfg-section cfg-optin-section">
                    <div className="cfg-section-header">
                      <span className="cfg-section-icon">{section.icon}</span>
                      <div>
                        <h3 className="cfg-section-title">{section.label}</h3>
                        <p className="cfg-section-desc">{section.description}</p>
                      </div>
                    </div>
                    <div
                      className="cfg-toggle-inline"
                      onClick={() => handleToggle("stateEnabled")}
                    >
                      <div className={`cfg-switch small${on ? " on" : ""}`}>
                        <div className="cfg-switch-thumb" />
                      </div>
                      <div>
                        <span>Bind cache to a state manager</span>
                        <p className="cfg-toggle-desc">
                          Off by default - the cache works without one. Pick a
                          binding here only if your app already lives in Redux,
                          Zustand, MobX, or you want the built-in observable
                          <code> CacheStore</code>.
                        </p>
                      </div>
                    </div>
                    {on && (
                      <PillPicker
                        section={{ ...section, label: "Pick a binding" }}
                        selected={singleSelections[section.id] ?? "cache-store"}
                        onSelect={(id) => handleSingleSelect(section.id, id)}
                      />
                    )}
                  </div>
                );
              }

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
                          <strong>Decay</strong> <span className="cfg-explainer-default">default</span> - Combines recency and frequency using exponential decay. Each access boosts the entry's score, but that score naturally fades over time (controlled by the half-life). Adapts to changing usage patterns - an item that was popular last week but unused this week will gracefully lose priority. Optional size and age weights let you further tune the trade-off.
                        </div>
                        <div className={`cfg-explainer-card${ctx.singleSelections.eviction === "lru" ? " active" : ""}`} onClick={() => handleSingleSelect("eviction", "lru")}>
                          <strong>LRU</strong> - Evicts the entry that was <em>accessed longest ago</em>. Simple and predictable. Works well when recent access is a good predictor of future access. No configuration needed.
                        </div>
                        <div className={`cfg-explainer-card${ctx.singleSelections.eviction === "lfu" ? " active" : ""}`} onClick={() => handleSingleSelect("eviction", "lfu")}>
                          <strong>LFU</strong> - Evicts the entry with the <em>fewest total accesses</em>. Keeps permanently popular items. Can be slow to adapt if access patterns change, since old popular items hold their counts.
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

          {/* Hooks (opt-in) - framework-specific reactive primitives. The
              switch always renders so users can see + flip it; the picker
              + hook description appears only when on. */}
          {jsActive && hooksFor(ctx.platform).length > 0 && (() => {
            const list = hooksFor(ctx.platform);
            const on = toggles.hooksEnabled === true;
            const selectedId = singleSelections.hook ?? list[0]?.id ?? "";
            const selected = list.find((h) => h.id === selectedId) ?? list[0];
            return (
              <div className="cfg-section cfg-optin-section">
                <div className="cfg-section-header">
                  <span className="cfg-section-icon">{"\uD83E\uDE9D"}</span>
                  <div>
                    <h3 className="cfg-section-title">Hooks</h3>
                    <p className="cfg-section-desc">
                      Reactive primitives for {ctx.platform} - these power the Usage
                      snippet on the right. Lazy emission + per-key fan-out under the hood
                      keep them efficient even with hundreds of consumers.
                    </p>
                  </div>
                </div>
                <div
                  className="cfg-toggle-inline"
                  onClick={() => handleToggle("hooksEnabled")}
                >
                  <div className={`cfg-switch small${on ? " on" : ""}`}>
                    <div className="cfg-switch-thumb" />
                  </div>
                  <div>
                    <span>Use a framework hook</span>
                    <p className="cfg-toggle-desc">
                      Off by default - the imperative <code>cache.get(url)</code> Handle
                      API works in any environment. Flip on to render the chosen hook in the
                      Usage snippet and pull in its import.
                    </p>
                  </div>
                </div>
                {on && (
                  <>
                    <div className="cfg-pills">
                      {list.map((h) => (
                        <button
                          key={h.id}
                          className={`cfg-pill${singleSelections.hook === h.id ? " selected" : ""}`}
                          onClick={() => handleSingleSelect("hook", h.id)}
                          title={h.description}
                        >
                          <span className="cfg-pill-icon">{"\u269B\uFE0F"}</span>
                          <span>{h.label}</span>
                        </button>
                      ))}
                    </div>
                    {selected?.description && (
                      <p className="cfg-section-desc" style={{ marginTop: 8 }}>
                        {selected.description}
                      </p>
                    )}
                  </>
                )}
              </div>
            );
          })()}

          {/* Native features */}
          {nativeActive &&
            NATIVE_FEATURES.map((section) => {
              const isNativeEviction = section.id === "native-eviction";
              const nativePolicy = singleSelections["native-eviction"] ?? "decay";
              const isNativeDecay = isNativeEviction && nativePolicy === "decay";
              return (
                <div key={section.id}>
                  <PillPicker
                    section={section}
                    selected={singleSelections[section.id] ?? ""}
                    onSelect={(id) => handleSingleSelect(section.id, id)}
                  />
                  {isNativeEviction && (
                    <div className="cfg-eviction-explainer">
                      <div className="cfg-explainer-grid">
                        <div className={`cfg-explainer-card${nativePolicy === "decay" ? " active" : ""}`} onClick={() => handleSingleSelect("native-eviction", "decay")}>
                          <strong>Decay</strong> <span className="cfg-explainer-default">default</span> - C++ core mirrors the JS algorithm: time-weighted decay with a configurable half-life. Each access boosts the score; size/age weights tune the trade-off.
                        </div>
                        <div className={`cfg-explainer-card${nativePolicy === "lru" ? " active" : ""}`} onClick={() => handleSingleSelect("native-eviction", "lru")}>
                          <strong>LRU</strong> - Evicts the entry that was <em>accessed longest ago</em>. Fast, predictable, no tuning needed.
                        </div>
                        <div className={`cfg-explainer-card${nativePolicy === "lfu" ? " active" : ""}`} onClick={() => handleSingleSelect("native-eviction", "lfu")}>
                          <strong>LFU</strong> - Evicts the entry with the <em>fewest total accesses</em>. Keeps permanently-popular items.
                        </div>
                        <div className={`cfg-explainer-card${nativePolicy === "custom" ? " active" : ""}`} onClick={() => handleSingleSelect("native-eviction", "custom")}>
                          <strong>Custom</strong> - Implement <code>IEvictionPolicy</code> in C++ and register via <code>mc_set_eviction_policy</code>.
                        </div>
                      </div>
                    </div>
                  )}
                  {isNativeDecay && (
                    <div className="cfg-section cfg-decay-config">
                      <div className="cfg-section-header">
                        <span className="cfg-section-icon">{"\u2699\uFE0F"}</span>
                        <div>
                          <h3 className="cfg-section-title">Decay Settings (C++ core)</h3>
                          <p className="cfg-section-desc">
                            Same algorithm as the JS core - <code>score × exp(weight × value)</code>.
                            Lowest score evicts first; weights multiply the score (positive protects, negative penalises).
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
                          After {numbers.decayHalfLife ?? 7} day{(numbers.decayHalfLife ?? 7) !== 1 ? "s" : ""} without access, an entry's base score drops to 50%.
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
                  {isNativeEviction && (
                    <EvictionSimulation
                      policy={nativePolicy === "custom" ? "decay" : nativePolicy}
                      halfLifeDays={numbers.decayHalfLife ?? 7}
                      sizeWeight={numbers.decaySizeWeight ?? 0}
                      ageWeight={numbers.decayAgeWeight ?? 0}
                      maxSizeMB={numbers.maxSize ?? 500}
                    />
                  )}
                </div>
              );
            })}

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

          {/* Retry & Reconnect - two-lane configuration */}
          <RetrySection
            toggles={toggles}
            numbers={numbers}
            singleSelections={singleSelections}
            onToggle={handleToggle}
            onNumberChange={handleNumberChange}
            onSelect={handleSingleSelect}
          />

          {jsActive && (
            <div className="cfg-section">
              <div className="cfg-section-header">
                <span className="cfg-section-icon">{"\uD83D\uDD27"}</span>
                <div>
                  <h3 className="cfg-section-title">Service Worker</h3>
                  <p className="cfg-section-desc">Optional - intercept fetch requests for true offline support and instant cache hits</p>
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
                    <li>The SW serves cached responses before network - instant loads</li>
                    <li><code>cache.get()</code> works the same with or without the SW</li>
                    <li>Without a SW, <code>cache.get()</code> returns blob URLs; with a SW, it returns the original URL (intercepted transparently)</li>
                  </ul>
                </div>
              )}
            </div>
          )}

          <StickyHeader
            icon={"\uD83C\uDFAF"}
            title="Per-Item Options"
            subtitle="Override defaults for a single cache.get() / cache.put() call"
            variant="item"
          />

          <PillPicker
            section={PER_ITEM_STRATEGIES}
            selected={singleSelections.perItemStrategy ?? "inherit"}
            onSelect={(id) => handleSingleSelect("perItemStrategy", id)}
          />

          <PillPicker
            section={PER_ITEM_NAMING}
            selected={singleSelections.perItemNaming ?? "inherit"}
            onSelect={(id) => handleSingleSelect("perItemNaming", id)}
          />

          <PillPicker
            section={PER_ITEM_PRIORITY}
            selected={singleSelections.perItemPriority ?? "default"}
            onSelect={(id) => handleSingleSelect("perItemPriority", id)}
          />

          <PillPicker
            section={PER_ITEM_CREDENTIALS}
            selected={singleSelections.perItemCredentials ?? "default"}
            onSelect={(id) => handleSingleSelect("perItemCredentials", id)}
          />

          {/* Per-item identity & overrides */}
          <div className="cfg-section">
            <div className="cfg-section-header">
              <span className="cfg-section-icon">{"\uD83D\uDD11"}</span>
              <div>
                <h3 className="cfg-section-title">Identity Overrides &amp; Headers</h3>
                <p className="cfg-section-desc">Custom cacheKey, filename, version cache-buster, tags and request headers - leave blank to skip.</p>
              </div>
            </div>
            <div className="cfg-text-grid">
              {PER_ITEM_TEXT_OPTIONS.map((opt) => (
                <TextInput
                  key={opt.id}
                  opt={opt}
                  value={texts[opt.id] ?? ""}
                  onChange={(v) => handleTextChange(opt.id, v)}
                />
              ))}
            </div>
          </div>

          {/* Per-item numeric / toggle settings */}
          <div className="cfg-section">
            <div className="cfg-numbers-grid">
              <NumberStepper
                opt={{ id: "perItemTtl", label: "TTL (days, 0 = inherit)", icon: "\u23F1\uFE0F", value: 0, min: 0, max: 365, step: 1, unit: "days" }}
                value={numbers.perItemTtl ?? 0}
                onChange={(v) => handleNumberChange("perItemTtl", v)}
              />
            </div>
            <div className="cfg-toggle-inline" onClick={() => handleToggle("perItemPinned")}>
              <div className={`cfg-switch small${toggles.perItemPinned ? " on" : ""}`}>
                <div className="cfg-switch-thumb" />
              </div>
              <div>
                <span>Pin entry (exclude from eviction &amp; sweeps)</span>
                <p className="cfg-toggle-desc">Pinned entries are kept regardless of size pressure.</p>
              </div>
            </div>
            <div className="cfg-toggle-inline" onClick={() => handleToggle("perItemIgnoreHeaders")}>
              <div className={`cfg-switch small${toggles.perItemIgnoreHeaders ? " on" : ""}`}>
                <div className="cfg-switch-thumb" />
              </div>
              <div>
                <span>Ignore server cache headers (this entry only)</span>
                <p className="cfg-toggle-desc">Overrides the cache-level <code>ignoreServerHeaders</code> for this single call.</p>
              </div>
            </div>
            <div className="cfg-toggle-inline" onClick={() => handleToggle("perItemIncludeQueryString")}>
              <div className={`cfg-switch small${toggles.perItemIncludeQueryString ? " on" : ""}`}>
                <div className="cfg-switch-thumb" />
              </div>
              <div>
                <span>Include query string in cache key <span className="cfg-explainer-default">default on</span></span>
                <p className="cfg-toggle-desc">When off, <code>?v=2</code> and <code>?t=cached</code> hit the same cache entry - the query is stripped before hashing. Per-item override of the cache-level setting.</p>
              </div>
            </div>
          </div>
        </div>

        {/* Right: Code Output */}
        <div className="cfg-code-panel">
          <div className="cfg-code-sticky">
            <div className="cfg-code-title-row">
              <div className="cfg-code-title">Generated Code</div>
              <div
                className="cfg-code-mode"
                role="tablist"
                aria-label="Code verbosity"
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={!verboseCode}
                  className={`cfg-code-mode-btn${!verboseCode ? " active" : ""}`}
                  onClick={() => setVerboseCode(false)}
                  title="Only emit options that differ from defaults"
                >
                  Minimal
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={verboseCode}
                  className={`cfg-code-mode-btn${verboseCode ? " active" : ""}`}
                  onClick={() => setVerboseCode(true)}
                  title="Emit every option, with default values annotated"
                >
                  Full
                </button>
              </div>
            </div>
            <CodePanel code={code.install} label="Install" panelKey="install" change={lastChange} />
            <CodePanel code={code.init} label="Initialize" panelKey="init" change={lastChange} />
            <CodePanel code={code.usage} label="Usage" panelKey="usage" change={lastChange} />
            <CodePanel code={code.perItem} label="Per-Item" panelKey="perItem" change={lastChange} />
            {code.sw && <CodePanel code={code.sw} label="Service Worker (sw.js)" panelKey="sw" change={lastChange} />}
          </div>
        </div>
      </div>
    </div>
  );
}
