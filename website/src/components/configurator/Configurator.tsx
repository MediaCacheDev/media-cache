import { usePrismTheme } from "@docusaurus/theme-common";
import useBaseUrl from "@docusaurus/useBaseUrl";
import { Highlight } from "prism-react-renderer";
import { createContext, useState, useCallback, useContext, useMemo, useEffect, useRef } from "react";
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
  SiAxios,
  SiExpo,
  SiMobx,
  SiNodedotjs,
  SiPinia,
  SiRedux,
  SiSqlite,
} from "react-icons/si";
import {
  LuAlarmClock,
  LuArchive,
  LuArrowLeftRight,
  LuArrowUpRight,
  LuArrowUpToLine,
  LuBan,
  LuBlocks,
  LuBookOpen,
  LuBoxes,
  LuBug,
  LuCalendar,
  LuChartColumn,
  LuChartLine,
  LuChartSpline,
  LuCheck,
  LuChevronsUp,
  LuCirclePlay,
  LuClapperboard,
  LuCloud,
  LuCloudDownload,
  LuCombine,
  LuCookie,
  LuCopy,
  LuDatabase,
  LuDices,
  LuDownload,
  LuEqual,
  LuEraser,
  LuFastForward,
  LuFeather,
  LuFileArchive,
  LuFileBox,
  LuFileJson,
  LuFilePen,
  LuFileText,
  LuFiles,
  LuFilm,
  LuFolder,
  LuFolderCog,
  LuFolderLock,
  LuFolderOpen,
  LuFolderTree,
  LuGauge,
  LuGlobe,
  LuHardDrive,
  LuHash,
  LuHeadphones,
  LuHistory,
  LuHourglass,
  LuHouse,
  LuImage,
  LuInfo,
  LuKey,
  LuKeyRound,
  LuLayers,
  LuLayoutDashboard,
  LuLink,
  LuList,
  LuListTree,
  LuListVideo,
  LuMemoryStick,
  LuMicroscope,
  LuMonitor,
  LuMonitorPlay,
  LuMoon,
  LuNewspaper,
  LuOctagonX,
  LuPackage,
  LuPawPrint,
  LuPenLine,
  LuPenTool,
  LuPuzzle,
  LuRefreshCw,
  LuRepeat,
  LuRoute,
  LuRuler,
  LuScissors,
  LuScrollText,
  LuSend,
  LuSettings,
  LuShieldCheck,
  LuShoppingBag,
  LuSlidersHorizontal,
  LuSmartphone,
  LuSparkles,
  LuTag,
  LuTags,
  LuTarget,
  LuTimer,
  LuTrendingDown,
  LuTriangleAlert,
  LuType,
  LuVolumeX,
  LuWeight,
  LuWifiOff,
  LuWrench,
  LuX,
  LuZap,
} from "react-icons/lu";

import { CURRENT_VERSIONS } from "../../versions.generated";
import Colophon from "../Colophon";
import { docsPath } from "./docsLinks";
import { ConfiguratorHero } from "./Hero";
import { useSplitPane } from "./useSplitPane";

// ─── Types ──────────────────────────────────────────────────────────────────

type SelectionMode = "one" | "many";

interface Choice {
  id: string;
  label: string;
  icon?: IconType;
  description?: string;
  isDefault?: boolean;
  packages?: string[];
  importLine?: string;
  /**
   * The line this choice contributes to the config object. A function when the
   * line has to read another control - the Node adapter's `directory` is the
   * Base path field, and hardcoding it there would drop what the user typed.
   */
  configEntry?: string | ((ctx: ConfigContext) => string);
  interfaceCode?: string;
  /** Code the config entry refers to, so it is declared before the cache is created. */
  definitionCode?: string;
  setupCode?: string;
  nativeCode?: string;
  /** If true, the configEntry is dynamic and built from numbers state */
  dynamicConfig?: boolean;
  /** Hide this pill entirely when the predicate fails (stack-dependent choices). */
  showWhen?: (ctx: ConfigContext) => boolean;
  /** Render the pill greyed-out (non-clickable) when the predicate matches. */
  disabledWhen?: (ctx: ConfigContext) => boolean;
  /** Tooltip explaining why the pill is disabled. */
  disabledMessage?: string;
}

interface FeatureSection {
  id: string;
  label: string;
  icon: IconType;
  mode: SelectionMode;
  description?: string;
  choices: Choice[];
  showWhen?: (ctx: ConfigContext) => boolean;
}

interface NumberOption {
  id: string;
  label: string;
  icon: IconType;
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
  icon: IconType;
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
  icon: IconType;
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
  if (p === "react-native" || p === "ionic") {
    if (ctx.targetPlatforms.includes("ios") && ctx.singleSelections.iosBackend === "js") return true;
    if (ctx.targetPlatforms.includes("android") && ctx.singleSelections.androidBackend === "js") return true;
  }
  return false;
}

function isCppCore(ctx: ConfigContext): boolean {
  const p = ctx.platform;
  if (["ios", "android", "desktop-cpp"].includes(p)) return true;
  if (p === "react-native" || p === "ionic") {
    if (ctx.targetPlatforms.includes("ios") && ctx.singleSelections.iosBackend !== "js") return true;
    if (ctx.targetPlatforms.includes("android") && ctx.singleSelections.androidBackend !== "js") return true;
    return false;
  }
  if (p === "flutter") {
    return ctx.targetPlatforms.some((t) => t === "ios" || t === "android");
  }
  return false;
}

/**
 * The app runs the C++ core on iOS, so its Podfile needs our CocoaPods spec
 * repo: MediaCacheKit isn't on CocoaPods Trunk, which stopped taking new pods.
 */
function iosOnCppCore(ctx: ConfigContext): boolean {
  if (!ctx.targetPlatforms.includes("ios")) return false;
  if (ctx.platform === "react-native" || ctx.platform === "ionic") return ctx.singleSelections.iosBackend !== "js";
  return ctx.platform === "flutter";
}

const PODFILE_SOURCES = `source 'https://cdn.cocoapods.org/'
source 'https://github.com/MediaCacheDev/podspecs.git'`;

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

/**
 * Whether the stack has anywhere to put a cache root. The JS core has no
 * `basePath` option - it never touches a filesystem itself, so the directory
 * is the storage adapter's business - which leaves the field meaningless on a
 * web-only build. The exception is Node, where it becomes the required
 * `directory` of `FilesystemStorageAdapter`.
 *
 * Shared by the input's `showWhen` and by codegen, so a value left behind by a
 * previous platform can never leak into a snippet that has no field for it.
 */
function basePathApplies(ctx: ConfigContext): boolean {
  return !isWebOnly(ctx) || ctx.singleSelections.storage === "node-fs";
}

const WEB_FRAMEWORKS = ["react", "vue", "angular", "svelte", "solid", "preact", "vanilla"];

/** Stack has a browser-hosted JS core (web framework, or a hybrid build targeting web). */
function usesWebJsCore(ctx: ConfigContext): boolean {
  return (
    WEB_FRAMEWORKS.includes(ctx.platform) ||
    (["react-native", "ionic"].includes(ctx.platform) && ctx.targetPlatforms.includes("web"))
  );
}

/**
 * Ionic running the JS core inside the iOS / Android WebView. It is a browser
 * engine, so the web storage and index adapters apply - but there is no
 * Service Worker for the app's scheme, and its requests are browser requests.
 */
function ionicJsOnDevice(ctx: ConfigContext): boolean {
  if (ctx.platform !== "ionic") return false;
  return (
    (ctx.targetPlatforms.includes("ios") && ctx.singleSelections.iosBackend === "js") ||
    (ctx.targetPlatforms.includes("android") && ctx.singleSelections.androidBackend === "js")
  );
}

/** A JS core running in a browser engine: a web build, or Ionic's WebView on a device. */
function usesBrowserJsCore(ctx: ConfigContext): boolean {
  return usesWebJsCore(ctx) || ionicJsOnDevice(ctx);
}

/**
 * React Native running the JS engine on a mobile target (C++ core excluded
 * for iOS and/or Android). The native-FS adapters (RNFS / Expo FS /
 * Blob Util) implement the optional `StorageAdapter.downloadToStorage()`
 * fast path: the engine hands the URL to the adapter, which downloads
 * straight to disk in native code (RNFS.downloadFile / Expo downloadAsync /
 * blob-util .config({path}).fetch) - the bytes never enter the JS heap or
 * cross the bridge. Skipping these adapters, or configuring a custom
 * fetcher (`request:` - axios etc.), forces the standard fetch path where
 * every downloaded byte crosses the bridge into JS and back out to storage.
 */
function rnJsOnMobile(ctx: ConfigContext): boolean {
  if (ctx.platform !== "react-native") return false;
  return (
    (ctx.targetPlatforms.includes("ios") && ctx.singleSelections.iosBackend === "js") ||
    (ctx.targetPlatforms.includes("android") && ctx.singleSelections.androidBackend === "js")
  );
}

// ─── Per-platform storage pickers (hybrid stacks) ───────────────────────────
//
// On a hybrid stack each selected target runs its own backend, so the
// storage adapter is chosen per target: web adapters for the web build,
// native-FS adapters for RN's JS engine on iOS/Android, web adapters again
// for Ionic's JS core in the device WebView. Selection keys: `storageWeb`,
// `storageIos`, `storageAndroid` (RN), `ionicStorageIos`,
// `ionicStorageAndroid` (Ionic - kept apart because the two stacks offer
// different adapters on a device). Plain web frameworks keep `storage`.

const WEB_STORAGE_IDS = ["cache-api", "indexeddb", "opfs", "memory", "custom-storage"];
const RN_MOBILE_STORAGE_IDS = ["rnfs", "expo-fs", "blob-util", "custom-storage"];

/** Ionic's storage choice for the JS core on a device target. */
function ionicDeviceStorage(ctx: ConfigContext, target: string): string {
  const sel = target === "ios" ? ctx.singleSelections.ionicStorageIos : ctx.singleSelections.ionicStorageAndroid;
  return sel && WEB_STORAGE_IDS.includes(sel) ? sel : "cache-api";
}

/**
 * Derive a target-scoped picker section from the base storage section.
 * `withoutServiceWorker` is for targets no Service Worker can front, where
 * the SW toggle must not disable an adapter.
 */
function storageSubsection(
  label: string,
  description: string,
  ids: string[],
  withoutServiceWorker = false,
): FeatureSection {
  const base = JS_FEATURES.find((s) => s.id === "storage")!;
  return {
    ...base,
    label,
    description,
    // Fixed id list per target - the per-choice showWhen gates (which are
    // platform-global) are replaced by this explicit filter.
    choices: base.choices
      .filter((c) => ids.includes(c.id))
      .map((c) => ({
        ...c,
        showWhen: undefined,
        ...(withoutServiceWorker ? { disabledWhen: undefined, disabledMessage: undefined } : {}),
      })),
  };
}

/** Hybrid targets that are valid for the current platform. */
function allowedHybridTargets(platform: string): { id: string; label: string; icon: IconType }[] {
  // Flutter only ships to iOS + Android in this cache (no Flutter Web).
  if (platform === "flutter") return HYBRID_TARGETS.filter((t) => t.id !== "web");
  return HYBRID_TARGETS;
}

// ─── Platform Logos ─────────────────────────────────────────────────────────
//
// Simple Icons marks from `react-icons/si`. Keyed by platform id. RN reuses
// the React mark (no official RN-specific Simple Icon).
//
// Each entry used to carry the brand's own colour - React's cyan, Angular's
// red, thirteen in all - which made this row the loudest thing on a page whose
// palette is one accent. They are drawn in `currentColor` now, so the mark
// takes the state of the control it sits in: dim ink in a pill you have not
// chosen, and the pill's own foreground once you have. Which is more than the
// brand colours conveyed, since every mark sits beside its name in words.

const PLATFORM_LOGOS: Record<string, IconType> = {
  react: SiReact,
  vue: SiVuedotjs,
  angular: SiAngular,
  svelte: SiSvelte,
  solid: SiSolid,
  preact: SiPreact,
  vanilla: SiJavascript,
  "react-native": SiReact,
  flutter: SiFlutter,
  ionic: SiIonic,
  ios: SiApple,
  android: SiAndroid,
  "desktop-cpp": SiCplusplus,
};

function PlatformLogo({ id, size = 18 }: { id: string; size?: number }) {
  const Icon = PLATFORM_LOGOS[id];
  if (!Icon) return null;
  // No `color` prop: react-icons fills with `currentColor` when none is given,
  // which is what lets the mark follow the pill instead of the brand.
  return <Icon size={size} className="cfg-platform-logo" aria-hidden="true" />;
}

/**
 * Every other icon in the configurator, on the same terms as the platform
 * marks: Lucide line icons for concepts, Simple Icons marks for named
 * libraries, all in `currentColor`. Sized `1em` so the span it sits in keeps
 * setting the size, as it did for the emoji these replaced. `inline` sets it
 * on the text baseline, for icons inside running prose.
 */
function Glyph({ icon: Icon, inline = false }: { icon: IconType; inline?: boolean }) {
  return <Icon className={inline ? "cfg-glyph cfg-glyph-inline" : "cfg-glyph"} aria-hidden="true" />;
}

// ─── Platform Data ──────────────────────────────────────────────────────────

const PLATFORMS: { id: string; label: string; group: string; description: string }[] = [
  { id: "react", label: "React", group: "Web", description: "React 18+ with hooks" },
  { id: "vue", label: "Vue", group: "Web", description: "Vue 3 Composition API" },
  { id: "angular", label: "Angular", group: "Web", description: "Angular services & DI" },
  { id: "svelte", label: "Svelte", group: "Web", description: "Svelte stores" },
  { id: "solid", label: "Solid", group: "Web", description: "Solid.js primitives" },
  { id: "preact", label: "Preact", group: "Web", description: "Preact hooks (3KB)" },
  { id: "vanilla", label: "Vanilla JS", group: "Web", description: "No framework, plain JS/TS" },
  { id: "react-native", label: "React Native", group: "Hybrid", description: "JS core on web, C++ on native" },
  { id: "ionic", label: "Ionic / Capacitor", group: "Hybrid", description: "Web + native bridge" },
  { id: "ios", label: "iOS (Swift)", group: "Native", description: "MediaCacheKit + AVPlayer" },
  { id: "android", label: "Android (Kotlin)", group: "Native", description: "media-cache-android + ExoPlayer" },
  // Grouped with the native targets, not the hybrid ones: unlike RN and
  // Ionic there is no web build to fall back to, so every Flutter target
  // runs the C++ core. `isHybrid()` still counts it - that predicate is
  // about per-target backend pickers, not about this display grouping.
  { id: "flutter", label: "Flutter", group: "Native", description: "Dart on iOS + Android via FFI/channels (no web target)" },
  { id: "desktop-cpp", label: "Desktop C++", group: "Native", description: "libmediacache C++17" },
];

const PLATFORM_GROUPS = ["Web", "Hybrid", "Native"];

const HYBRID_TARGETS = [
  { id: "web", label: "Web", icon: LuGlobe },
  { id: "ios", label: "iOS", icon: SiApple },
  { id: "android", label: "Android", icon: SiAndroid },
];

// ─── Custom strategy ────────────────────────────────────────────────────────

/** The "Custom" choice on the cache-level and per-item strategy pickers. */
const CUSTOM_STRATEGY_ID = "custom-strategy";
/** The type the generated code registers and selects a custom strategy by. */
const CUSTOM_STRATEGY_TYPE = "my-strategy";
const CUSTOM_STRATEGY_NATIVE_NOTE = "// registered with registerCacheStrategyFactory() in your app's C++";
const CUSTOM_EVICTION_NOTE = "// registered with registerEvictionPolicyFactory() in your app's C++";
const BUILT_IN_STRATEGIES = ["cache-first", "network-first", "stale-while-revalidate", "cache-only", "network-only"];

const JS_CUSTOM_STRATEGY_IMPORT = 'import { Strategy, type StrategyHandler } from "media-cache";';
const JS_CUSTOM_STRATEGY_CODE = `/** A cached copy first - even a stale one, refreshed behind it - else the network. */
class MyStrategy extends Strategy {
  readonly type = "${CUSTOM_STRATEGY_TYPE}";

  async handle(h: StrategyHandler) {
    const hit = await h.cacheMatch({ acceptStale: true });
    if (hit) {
      if (h.freshness !== "fresh") h.revalidate();
      return hit;
    }
    return h.fetchAndCachePut();
  }
}`;

const CPP_CUSTOM_STRATEGY_CODE = `// my_strategy.cpp - compiled into your app's native target
#include <mediacache/cache_strategy.h>

/** A cached copy first - even a stale one, refreshed behind it - else the network. */
class MyStrategy final : public mediacache::ICacheStrategy {
public:
  std::string type() const override { return "${CUSTOM_STRATEGY_TYPE}"; }

  mediacache::GetResult handle(mediacache::StrategyHandler& h) override {
    mediacache::CacheMatchOptions match;
    match.acceptStale = true;
    if (auto hit = h.cacheMatch(match)) {
      if (h.freshness() != mediacache::Freshness::Fresh) h.revalidate();
      return *hit;
    }
    return h.fetchAndCachePut();
  }
};

// Self-registers at library load; select it by type: "${CUSTOM_STRATEGY_TYPE}".
__attribute__((constructor)) static void registerMyStrategy() {
  mediacache::registerCacheStrategyFactory("${CUSTOM_STRATEGY_TYPE}",
    [](const mediacache::ScalarConfig& /* cfg */) -> std::shared_ptr<mediacache::ICacheStrategy> {
      return std::make_shared<MyStrategy>();
    });
}`;

/** A strategy picker's choice id as the type it selects. */
function strategyType(id: string): string {
  return id === CUSTOM_STRATEGY_ID ? CUSTOM_STRATEGY_TYPE : id;
}

function isBuiltInStrategy(type: string): boolean {
  return BUILT_IN_STRATEGIES.includes(type);
}

/** Where a native binding's custom type comes from, as a trailing comment; empty for a built-in. */
function customStrategyNote(type: string): string {
  return isBuiltInStrategy(type) ? "" : ` ${CUSTOM_STRATEGY_NATIVE_NOTE}`;
}

/** Where a JS-side request's custom type comes from, on whichever engines the stack runs. */
function jsCustomStrategyNote(ctx: ConfigContext): string {
  const js = isJsCore(ctx);
  const cpp = isCppCore(ctx);
  if (js && cpp) return " // MyStrategy on the JS core, registerCacheStrategyFactory() in your app's C++ on native";
  if (js) return " // registered by MyStrategy in the cache config";
  return ` ${CUSTOM_STRATEGY_NATIVE_NOTE}`;
}

/**
 * A per-request custom type on the JS core must be registered with the cache,
 * or the get rejects with UNKNOWN_STRATEGY. A cache-level `new MyStrategy()`
 * registers it already; otherwise the JS factory lists it in `strategies`.
 */
function jsStrategiesEntry(ctx: ConfigContext, cacheLevelType: string, indent: string): string[] {
  if (ctx.singleSelections.perItemStrategy !== CUSTOM_STRATEGY_ID) return [];
  if (cacheLevelType === CUSTOM_STRATEGY_TYPE) return [];
  return [`${indent}strategies: [new MyStrategy()], // registers "${CUSTOM_STRATEGY_TYPE}" for per-request use`];
}

/** `cache-first` → `cacheFirst`: the Swift and Dart member names of the built-ins. */
function camelStrategy(type: string): string {
  return type.replace(/-(\w)/g, (_, c: string) => c.toUpperCase());
}

/** `fallbackAfterMs` only means something on network-first; 0 is off. */
function networkFirstFallback(type: string, fallbackAfterMs: number): number {
  return type === "network-first" && fallbackAfterMs > 0 ? fallbackAfterMs : 0;
}

/** Swift's `CacheStrategy` for a type: `.cacheFirst`, `.networkFirst(fallbackAfterMs: 3_000)`, `.custom("my-strategy")`. */
function swiftStrategy(type: string, fallbackAfterMs = 0): string {
  const fallback = networkFirstFallback(type, fallbackAfterMs);
  if (fallback) return `.networkFirst(fallbackAfterMs: ${msLiteral(fallback, "swift")})`;
  return isBuiltInStrategy(type) ? `.${camelStrategy(type)}` : `.custom(${JSON.stringify(type)})`;
}

/** Dart's `CacheStrategy` for a type: `CacheStrategy.cacheFirst`, `NetworkFirst(fallbackAfterMs: 3000)`, `CacheStrategy('my-strategy')`. */
function dartStrategy(type: string, fallbackAfterMs = 0): string {
  const fallback = networkFirstFallback(type, fallbackAfterMs);
  if (fallback) return `const NetworkFirst(fallbackAfterMs: ${fallback})`;
  return isBuiltInStrategy(type) ? `CacheStrategy.${camelStrategy(type)}` : `CacheStrategy('${type}')`;
}

/** The JS-family `strategy` value: a type string, or a network-first descriptor carrying `fallbackAfterMs`. */
function jsStrategyValue(type: string, fallbackAfterMs = 0): string {
  const fallback = networkFirstFallback(type, fallbackAfterMs);
  if (fallback) return `{ type: "network-first", fallbackAfterMs: ${msLiteral(fallback, "js")} }`;
  return JSON.stringify(type);
}

/** The C ABI's options for a strategy, as the `strategy_config_json` line; null when it has none. */
function cppStrategyConfig(receiver: "config" | "opts", type: string, fallbackAfterMs: number): string | null {
  const fallback = networkFirstFallback(type, fallbackAfterMs);
  if (!fallback) return null;
  return `${receiver}.strategy_config_json = R"({ "fallbackAfterMs": ${fallback} })"; // answer from the cache after ${fallback / 1000} s`;
}

// ─── Feature Sections (JS Core) ─────────────────────────────────────────────

const JS_FEATURES: FeatureSection[] = [
  {
    id: "storage",
    label: "Storage Adapter",
    icon: LuHardDrive,
    mode: "one",
    description: "Where cached data is persisted - the available adapters depend on your stack",
    choices: [
      { id: "cache-api", label: "Cache API", icon: LuArchive, isDefault: true, showWhen: usesWebJsCore, importLine: 'import { CacheApiStorageAdapter } from "media-cache/web";', configEntry: "storage: new CacheApiStorageAdapter()", description: "Default on the web - HTTP-style cache, SW-friendly" },
      { id: "indexeddb", label: "IndexedDB", icon: LuDatabase, showWhen: usesWebJsCore, importLine: 'import { IndexedDBStorageAdapter } from "media-cache/web";', configEntry: 'storage: new IndexedDBStorageAdapter({ dbName: "my-cache" })', description: "Browser IndexedDB - large capacity, async" },
      { id: "opfs", label: "OPFS", icon: LuFolderLock, showWhen: usesWebJsCore, importLine: 'import { OPFSStorageAdapter } from "media-cache/web";', configEntry: "storage: new OPFSStorageAdapter()", description: "Origin Private File System - real files, random-access writes (keeps video 'sparse' mode)" },
      {
        id: "memory", label: "Memory", icon: LuMemoryStick,
        showWhen: usesWebJsCore,
        disabledWhen: (ctx) => ctx.toggles.serviceWorker === true,
        disabledMessage: "Not available with a Service Worker - the SW runs in its own realm and can't read page memory; pick a persistent adapter",
        importLine: 'import { MemoryStorageAdapter } from "media-cache";', configEntry: "storage: new MemoryStorageAdapter()", description: "In-memory only - fastest reads, lost on refresh (non-SW only)",
      },
      { id: "rnfs", label: "RNFS", icon: LuFolder, showWhen: (ctx) => ctx.platform === "react-native", packages: ["react-native-fs"], importLine: 'import { RNFSStorageAdapter } from "media-cache/react-native";\nimport RNFS from "react-native-fs";', configEntry: "storage: new RNFSStorageAdapter({ fs: RNFS })", description: "react-native-fs - native download-to-storage (downloadFile streams to disk, zero bridge crossing), src is a file:// path" },
      { id: "expo-fs", label: "Expo FS", icon: SiExpo, showWhen: (ctx) => ctx.platform === "react-native", packages: ["expo-file-system"], importLine: 'import { ExpoStorageAdapter } from "media-cache/react-native";\nimport * as FileSystem from "expo-file-system";', configEntry: "storage: new ExpoStorageAdapter({ fs: FileSystem })", description: "expo-file-system - for Expo apps; native download-to-storage via downloadAsync (zero bridge crossing), file:// src" },
      { id: "blob-util", label: "Blob Util", icon: LuFileBox, showWhen: (ctx) => ctx.platform === "react-native", packages: ["react-native-blob-util"], importLine: 'import { BlobUtilStorageAdapter } from "media-cache/react-native";\nimport ReactNativeBlobUtil from "react-native-blob-util";', configEntry: "storage: new BlobUtilStorageAdapter({ blobUtil: ReactNativeBlobUtil })", description: "react-native-blob-util - native download-to-storage with byte progress + abort (zero bridge crossing), file:// src" },
      {
        id: "node-fs", label: "Node FS", icon: SiNodedotjs,
        showWhen: (ctx) => ctx.platform === "vanilla",
        importLine: 'import { FilesystemStorageAdapter } from "media-cache/node";',
        // `directory` is required and has no default - the adapter refuses to
        // pick one because every candidate is wrong for somebody. So this is
        // where the Base path field lands on Node: the JS core itself has no
        // path option at all.
        configEntry: (ctx) =>
          `storage: new FilesystemStorageAdapter({ directory: ${JSON.stringify(
            getText(ctx, "basePath") ?? "/var/cache/mediacache",
          )} })`,
        description: "Node.js filesystem - for SSR / CLI / server-side caching",
      },
      {
        id: "custom-storage", label: "Custom", icon: LuWrench, configEntry: "storage: new MyStorageAdapter()",
        description: "Implement your own StorageAdapter interface",
        interfaceCode: `interface StorageAdapter {
  read(cacheKey: string): Promise<ArrayBuffer | null>;
  write(cacheKey: string, data: ArrayBuffer, meta?: { mime?: string }): Promise<void>;
  delete(cacheKey: string): Promise<void>;
  exists(cacheKey: string): Promise<boolean>;
  getSize(cacheKey: string): Promise<number | null>;
  listCacheKeys(): Promise<string[]>;
  getTotalSize(): Promise<number>;
}

class MyStorageAdapter implements StorageAdapter {
  async read(cacheKey: string) { /* ... */ return null; }
  async write(cacheKey: string, data: ArrayBuffer) { /* ... */ }
  async delete(cacheKey: string) { /* ... */ }
  async exists(cacheKey: string) { return false; }
  async getSize(cacheKey: string) { return null; }
  async listCacheKeys() { return []; }
  async getTotalSize() { return 0; }
}`,
      },
    ],
  },
  {
    id: "index",
    label: "Index Storage",
    icon: LuListTree,
    mode: "one",
    description:
      "Where entry metadata lives (JS core). Default: a companion index on the same backend as your storage adapter, in a separate bucket/db/dir",
    // Ionic's native index is picked in the C++ core section; this one is
    // its JS core's, so it only applies where a target runs the JS core.
    showWhen: (ctx) => ctx.platform !== "ionic" || isJsCore(ctx),
    choices: [
      {
        id: "same-as-storage",
        label: "Same as storage",
        icon: LuCopy,
        isDefault: true,
        description:
          "Default - the data adapter's companion granular index on the same backend family (separate bucket/db/dir); backends without one fall back to a blob record on the data store",
      },
      { id: "cache-api-index", label: "Cache API", icon: LuArchive, showWhen: usesBrowserJsCore, importLine: 'import { CacheApiIndexAdapter } from "media-cache/web";', configEntry: 'indexStorage: new CacheApiIndexAdapter({ cacheName: "my-cache-index" })', description: "Granular index on the Cache API - one record per entry in its own bucket" },
      { id: "indexeddb-index", label: "IndexedDB", icon: LuDatabase, showWhen: usesBrowserJsCore, importLine: 'import { IndexedDBIndexAdapter } from "media-cache/web";', configEntry: 'indexStorage: new IndexedDBIndexAdapter({ dbName: "my-cache-index" })', description: "Granular index in its own IndexedDB database - indexed per-entry rows" },
      { id: "opfs-index", label: "OPFS", icon: LuFolderLock, showWhen: usesBrowserJsCore, importLine: 'import { OPFSIndexAdapter } from "media-cache/web";', configEntry: "indexStorage: new OPFSIndexAdapter({ directoryName: \"my-cache-index\" })", description: "Granular index in its own OPFS directory - real files, append-friendly" },
      { id: "memory-index", label: "Memory", icon: LuMemoryStick, importLine: 'import { MemoryIndexAdapter } from "media-cache";', configEntry: "indexStorage: new MemoryIndexAdapter()", description: "Ephemeral in-RAM index - for tests / fully in-memory caches (metadata is lost on reload)" },
      {
        id: "custom-index",
        label: "Custom",
        icon: LuWrench,
        configEntry: "indexStorage: new MyIndexAdapter()",
        description: "Implement the tiered IndexAdapter interface (SQLite via WASM, MMKV, AsyncStorage, ...) - the core never assumes more than the tiers you declare",
        interfaceCode: `import type { IndexAdapter, IndexCapabilities, CacheEntry } from "media-cache";

class MyIndexAdapter implements IndexAdapter {
  // Declare which tiers you implement - the core never assumes more.
  readonly capabilities: IndexCapabilities = {
    granularEntries: true,  // tier 1: one record per cache key
    granularChunks: false,  // tier 2: one row per video segment
    query: false,           // tier 3: eviction ranking pushed to the backend
    append: false,
    atomic: false,
  };

  // Tier 0 (mandatory) - opaque string blobs; any KV store satisfies it.
  async getBlob(cacheKey: string) { return null; }
  async setBlob(cacheKey: string, value: string) {}
  async deleteBlob(cacheKey: string) {}

  // Tier 1 (iff granularEntries) - per-entry records.
  async getEntry(cacheKey: string) { return null; }
  async putEntry(entry: CacheEntry) {}
  async deleteEntry(cacheKey: string) {}
  async *iterate(): AsyncIterable<CacheEntry> {}
}`,
      },
    ],
  },
  {
    id: "eviction",
    label: "Eviction Policy",
    icon: LuEraser,
    mode: "one",
    description: "How items are removed when storage is full",
    choices: [
      {
        id: "decay", label: "Decay", icon: LuTrendingDown, isDefault: true,
        description: "Time-weighted decay - balances recency, frequency, and size",
        importLine: 'import { DecayEvictionPolicy } from "media-cache";',
        dynamicConfig: true,
        configEntry: "evictionPolicy: new DecayEvictionPolicy({})",
      },
      { id: "lru", label: "LRU", icon: LuHistory, description: "Least Recently Used - evicts oldest-accessed first", importLine: 'import { LRUEvictionPolicy } from "media-cache";', configEntry: "evictionPolicy: new LRUEvictionPolicy()" },
      { id: "lfu", label: "LFU", icon: LuChartColumn, description: "Least Frequently Used - evicts least-accessed first", importLine: 'import { LFUEvictionPolicy } from "media-cache";', configEntry: "evictionPolicy: new LFUEvictionPolicy()" },
      {
        id: "custom-eviction", label: "Custom", icon: LuWrench, description: "Implement your own eviction strategy",
        configEntry: "evictionPolicy: new MyEvictionPolicy()",
        importLine: 'import type { CacheEntry, EvictionPolicy } from "media-cache";',
        interfaceCode: `class MyEvictionPolicy implements EvictionPolicy {
  readonly type = "my-policy";
  onAccess(entry: CacheEntry, now: number) { entry.lastAccessedAt = now; }
  // First to evict first.
  getEvictionCandidates(entries: CacheEntry[]) {
    return entries.slice().sort((a, b) => a.createdAt - b.createdAt);
  }
}`,
      },
    ],
  },
  {
    id: "strategy",
    label: "Default Strategy",
    icon: LuRoute,
    mode: "one",
    description: "Cache-vs-network policy applied to all requests by default",
    choices: [
      { id: "cache-first", label: "Cache First", icon: LuArchive, isDefault: true, configEntry: 'strategy: "cache-first"', description: "Serve from cache, fall back to network" },
      { id: "network-first", label: "Network First", icon: LuCloud, configEntry: (ctx) => `strategy: ${jsStrategyValue("network-first", fallbackAfterMsOf(ctx))}`, description: "Fetch from network, fall back to cache" },
      { id: "stale-while-revalidate", label: "Stale-While-Revalidate", icon: LuRefreshCw, configEntry: 'strategy: "stale-while-revalidate"', description: "Serve stale from cache, revalidate in background" },
      { id: "cache-only", label: "Cache Only", icon: LuWifiOff, configEntry: 'strategy: "cache-only"', description: "Only serve from cache, error if missing" },
      { id: "network-only", label: "Network Only", icon: LuCloudDownload, configEntry: 'strategy: "network-only"', description: "Always fetch from network, don't cache" },
      {
        id: CUSTOM_STRATEGY_ID, label: "Custom", icon: LuWrench,
        description: "Extend Strategy and answer requests with the handler's building blocks",
        importLine: JS_CUSTOM_STRATEGY_IMPORT,
        configEntry: "strategy: new MyStrategy()",
        interfaceCode: JS_CUSTOM_STRATEGY_CODE,
      },
    ],
  },
  {
    id: "http",
    label: "HTTP Adapter",
    icon: LuArrowLeftRight,
    mode: "one",
    description: "How network requests are made",
    choices: [
      { id: "fetch", label: "fetch (default)", icon: LuGlobe, isDefault: true, description: "Built-in Fetch API - zero dependencies" },
      {
        id: "axios", label: "Axios", icon: SiAxios, packages: ["axios"], configEntry: "request: axiosFetcher", description: "Axios HTTP client",
        importLine: 'import axios from "axios";\nimport type { Fetcher } from "media-cache";',
        definitionCode: `// axios behind the Fetcher contract: the cache wants a Response back, and
// takes byte progress from axios's download events.
const axiosFetcher: Fetcher = async (url, init) => {
  const res = await axios.request<ArrayBuffer>({
    url,
    method: init?.method ?? "GET",
    headers: init?.headers as Record<string, string> | undefined,
    data: init?.body,
    signal: init?.signal ?? undefined,
    responseType: "arraybuffer",
    validateStatus: () => true, // the cache reads the status itself
    onDownloadProgress: (e) => init?.onProgress?.({ bytesReceived: e.loaded, totalBytes: e.total ?? null }),
  });
  const bodyless = [204, 205, 304].includes(res.status);
  return new Response(bodyless ? null : res.data, { status: res.status, headers: res.headers as Record<string, string> });
};`,
      },
      {
        id: "ky", label: "ky", icon: LuFeather, packages: ["ky"], configEntry: "request: kyFetcher", description: "Tiny HTTP client by Sindre Sorhus",
        importLine: 'import ky from "ky";\nimport type { Fetcher } from "media-cache";',
        definitionCode: `// ky already returns a Response. Its own retries and HTTP errors are off:
// the cache retries by its own policy and reads the status itself.
const kyFetcher: Fetcher = (url, { onProgress, ...init } = {}) =>
  ky(url, {
    ...init,
    retry: 0,
    throwHttpErrors: false,
    onDownloadProgress: (p) => onProgress?.({ bytesReceived: p.transferredBytes, totalBytes: p.totalBytes || null }),
  });`,
      },
      // No `got`: it is built on node:http, so it has no browser or React
      // Native build, and every stack this picker offers is one or the other.
      // "Custom" covers a server-side fetcher for anyone on Node.
      { id: "custom-http", label: "Custom", icon: LuWrench, configEntry: "request: myCustomFetcher", description: "Provide your own request function", interfaceCode: `type RequestFunction = (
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
    icon: LuLayers,
    mode: "one",
    description: "Bind cache state to your app's state layer (gated by the section switch)",
    // The "none" pill is deliberately gone - not picking a binding is
    // the off state. The picker itself is hidden until the user flips
    // the `stateEnabled` toggle on (handled in the render path).
    //
    // Every adapter here operates on the generic `CacheStore` interface
    // (subscribe / getSnapshot), so Redux / Zustand / MobX work with ANY
    // view layer - React, Vue, Svelte, Solid, vanilla, and React Native
    // (where `createBackendCacheStore` provides the same CacheStore over
    // the native C++ backend). Vuex / Pinia are the Vue-native options.
    showWhen: (ctx) => ctx.toggles.stateEnabled === true,
    choices: [
      {
        id: "cache-store",
        label: "CacheStore",
        icon: LuBoxes,
        isDefault: true,
        importLine: 'import { createCacheStore } from "media-cache";',
        setupCode: [
          "// Framework-agnostic observable store - one immutable snapshot of the",
          "// cache (entries / downloads / metrics / queue), updated per cache event.",
          "// Compatible with useSyncExternalStore and any state library.",
          "const cacheStore = createCacheStore(cache);",
          "const unsubscribe = cacheStore.subscribe(() => {",
          "  const snap = cacheStore.getSnapshot();",
          "  console.log(snap.metrics.hitRate, snap.activeCount);",
          "});",
        ].join("\n"),
        description: "Built-in observable store - reactive snapshot of the cache index, drives all the framework hooks. Works in any framework.",
      },
      {
        id: "redux",
        label: "Redux",
        icon: SiRedux,
        packages: ["@reduxjs/toolkit"],
        importLine: 'import { createCacheStore, createReduxBinding, mediaCacheReducer } from "media-cache";\nimport { configureStore } from "@reduxjs/toolkit";',
        setupCode: [
          "// Mount the reducer, then stream granular MEDIA_CACHE/* actions into it.",
          "// Progress events only touch state.mediaCache.downloads - the rest of the",
          "// slice stays referentially stable for memoized selectors.",
          "const reduxStore = configureStore({",
          "  reducer: { mediaCache: mediaCacheReducer /* , ...your reducers */ },",
          "});",
          "const cacheStore = createCacheStore(cache);",
          "const unbind = createReduxBinding(cacheStore).syncToRedux(reduxStore.dispatch);",
          "// select: state.mediaCache.downloads / .entries / .metrics / .queue",
        ].join("\n"),
        description: "Redux binding - dispatches granular MEDIA_CACHE/* actions per cache event into the bundled mediaCacheReducer. View-layer agnostic.",
      },
      {
        id: "zustand",
        label: "Zustand",
        icon: LuPawPrint,
        packages: ["zustand"],
        importLine: 'import { createCacheStore, createZustandSlice } from "media-cache";\nimport { create } from "zustand";',
        setupCode: [
          "// Spread the slice into your store - each event shallow-merges only the",
          "// fields that changed (cacheDownloads, cacheMetrics, ...), keeping",
          "// unrelated selectors referentially stable.",
          "const cacheStore = createCacheStore(cache);",
          "const useAppStore = create((set) => ({",
          "  ...createZustandSlice(cacheStore)(set),",
          "  // ...your other slices",
          "}));",
          "// const downloads = useAppStore((s) => s.cacheDownloads);",
        ].join("\n"),
        description: "Zustand slice - cacheMetrics / cacheDownloads / cacheEntries fields, shallow-merged per event. Zustand itself is framework-agnostic.",
      },
      {
        id: "mobx",
        label: "MobX",
        icon: SiMobx,
        packages: ["mobx"],
        importLine: 'import { createCacheStore, createMobxBinding } from "media-cache";\nimport { makeAutoObservable, runInAction } from "mobx";',
        setupCode: [
          "// Sync into an observable - only the properties that actually changed",
          "// are written, so autorun(() => cacheState.cacheMetrics.hitRate) does",
          "// NOT fire on every download-progress tick.",
          "const cacheStore = createCacheStore(cache);",
          "class CacheState {",
          "  cacheState = cacheStore.getSnapshot();",
          "  cacheMetrics = cacheStore.getSnapshot().metrics;",
          "  cacheDownloads = cacheStore.getSnapshot().downloads;",
          "  constructor() { makeAutoObservable(this); }",
          "}",
          "const cacheState = new CacheState();",
          "const unbind = createMobxBinding(cacheStore).syncToObservable(cacheState, runInAction);",
        ].join("\n"),
        description: "MobX binding - syncs the snapshot into your observable class, updating only changed properties. View-layer agnostic.",
      },
      {
        id: "vuex",
        label: "Vuex",
        icon: SiVuedotjs,
        packages: ["vuex"],
        showWhen: (ctx) => ctx.platform === "vue",
        importLine: 'import { createVuexPlugin } from "media-cache/vue";\nimport { createStore } from "vuex";',
        setupCode: [
          '// Registers a namespaced "mediaCache" module and keeps it in sync via',
          "// granular mutations (DOWNLOAD_PROGRESS only patches downloads[cacheKey]).",
          "const store = createStore({",
          "  plugins: [createVuexPlugin(cache)],",
          "});",
          "// store.state.mediaCache.metrics / .downloads / .entries",
        ].join("\n"),
        description: "Vuex 4 plugin - self-registering namespaced mediaCache module with granular MEDIA_CACHE/* mutations",
      },
      {
        id: "pinia",
        label: "Pinia",
        icon: SiPinia,
        packages: ["pinia"],
        showWhen: (ctx) => ctx.platform === "vue",
        importLine: 'import { createPiniaCacheStore } from "media-cache/vue";\nimport { defineStore } from "pinia";',
        setupCode: [
          "// Store definition with state (metrics / downloads / entries) and",
          "// getters (hitRate / totalFiles / activeDownloads) prewired.",
          "const cacheStoreDef = createPiniaCacheStore(cache);",
          "export const useCacheStore = defineStore(cacheStoreDef.id, cacheStoreDef);",
          "// in components: const cacheState = useCacheStore();",
        ].join("\n"),
        description: "Pinia store definition - mediaCache state plus hitRate / totalFiles / activeDownloads getters",
      },
    ],
  },
  {
    id: "video",
    label: "Video & Streaming Add-ons",
    icon: LuClapperboard,
    mode: "many",
    description: "Progressive stream-while-cache is built in (cache.stream() - see the Usage snippet). Pick add-ons only for adaptive (HLS/DASH) sources; cache.stream() is format-aware and drives the peer lib for you.",
    choices: [
      { id: "hls", label: "HLS (hls.js)", icon: LuListVideo, importLine: 'import Hls from "hls.js";', packages: ["hls.js"], setupCode: '// HLS through the cache: cache.stream() sniffs .m3u8 and drives hls.js.\n// Manifest + segments land in ONE composite cache entry.\nconst hls = cache.stream("https://cdn.example.com/movie/master.m3u8", {\n  hlsLib: Hls,          // peer lib - the cache wires it to the <video>\n  bitrate: "2500k",     // caps ABR + warms the \u22642.5 Mbps rendition\n});', description: "hls.js peer integration - .m3u8 handled by cache.stream({ hlsLib })" },
      { id: "dash", label: "DASH (dash.js)", icon: LuMonitorPlay, importLine: 'import dashjs from "dashjs";', packages: ["dashjs"], setupCode: '// DASH through the cache: cache.stream() sniffs .mpd and drives dash.js.\nconst dash = cache.stream("https://cdn.example.com/movie/manifest.mpd", {\n  dashLib: dashjs,      // peer lib - the cache wires it to the <video>\n});', description: "dash.js peer integration - .mpd handled by cache.stream({ dashLib })" },
      { id: "shaka", label: "Shaka Player", icon: LuCirclePlay, importLine: 'import { attachShakaCacheFilter } from "media-cache/shaka";', packages: ["shaka-player"], setupCode: '// Bring your own Shaka instance - the filter routes every manifest,\n// segment and key request through the cache.\nconst detach = attachShakaCacheFilter(player, cache);\nawait player.load(manifestUrl);', description: "Shaka Player network-filter integration (bring your own player)" },
    ],
  },
  // NOTE(logger): logging is configured further down, by the Log Level picker
  // rather than by a pill here - `logger` is a sink you write, not one of a
  // fixed set, so there is nothing to pick between.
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
   * "hoc" splits the entry into the class-component row of the picker. Only
   * React, Preact and React Native have one - HOCs wrap class components,
   * which is a React-family idea; Vue / Svelte / Solid / Angular have their
   * own non-hook escape hatches instead. Defaults to a plain hook.
   */
  kind?: "hoc";
  /**
   * Builds the Usage snippet body. `verbose=true` adds inline-default
   * annotations to options like `everyMs` / `deltaPercent`.
   */
  render: (verbose: boolean) => string;
}

/**
 * Every reactive primitive has a matching `with*` HOC, so this builds all
 * seven from one table per framework rather than repeating the boilerplate.
 *
 * Two shapes, and the difference matters at the call site:
 *
 *   Context HOCs (`withMediaCache` / `withCacheBackend`, `withCacheStore`,
 *   `withCacheState`) take the component directly - `withCacheState(Comp)`.
 *
 *   Per-item HOCs (`withCachedMedia`, `withCachedSrc`, `withCachedEntry`,
 *   `withCacheDownload`) are CURRIED: the outer call captures the URL / key
 *   (a static value or a `(props) => value` selector) and any options, and
 *   the inner call wraps the component - `withCachedMedia(url)(Comp)`.
 *
 * The examples bind the result to a `const` rather than `export default`, so
 * that selecting several HOCs at once still yields a snippet that would
 * compile. Each also imports `Component` from the view library: the HOC
 * entrypoint re-exports it, but `media-cache/<fw>` does not.
 */
function hocDefs(fw: {
  /** Import specifier for the media-cache entrypoint, e.g. "media-cache/react". */
  module: string;
  /** Where `Component` comes from - "react" for both React and React Native. */
  view: string;
  /**
   * Module supplying the non-intrinsic JSX tags the examples render, with the
   * tag names to look for. React and Preact need nothing here (`<img>` and
   * `<span>` are intrinsic); React Native's `<Image>` / `<Text>` are real
   * imports, and leaving them out is what made the old example unrunnable.
   */
  viewTags?: { module: string; names: string[] };
  /** RN renames this one: the injected `cache` is the RN `MediaCache` - either engine. */
  cacheHoc: "withMediaCache" | "withCacheBackend";
  /** Renders an <img>/<Image> for a resolved src expression. */
  img: (src: string) => string;
  /** Renders a line of text for a JSX expression. */
  text: (body: string) => string;
}): HookDef[] {
  const defs: Omit<HookDef, "importLine">[] = [
    {
      id: fw.cacheHoc,
      label: fw.cacheHoc,
      kind: "hoc",
      description: `Injects the cache itself as a \`cache\` prop, resolved from the nearest <CacheProvider>. The class equivalent of reading the cache from context. Takes the component directly - not curried - plus an optional { cache } to pick one entry out of a multi-cache registry.`,
      render: () => `class Preloader extends Component {
  componentDidMount() {
    this.props.cache.get(this.props.url); // imperative, no re-render
  }
  render() {
    return null;
  }
}

const ConnectedPreloader = ${fw.cacheHoc}(Preloader);

// The wrapper passes every prop straight through, so \`url\` lands on the
// class as usual - only \`cache\` is added:
<ConnectedPreloader url="https://cdn.example.com/photo.jpg" />`,
    },
    {
      id: "withCacheStore",
      label: "withCacheStore",
      kind: "hoc",
      description: "Injects `store: CacheStore` from the nearest <StoreProvider>. Takes the component directly - not curried - plus an optional { cache } to pick one entry out of a multi-cache registry.",
      render: () => `class StoreDebug extends Component {
  render() {
    const { store } = this.props;
    return ${fw.text("{store.getSnapshot().activeCount} active")};
  }
}

// The store comes from context, so the wrapper needs no props:
const ConnectedStoreDebug = withCacheStore(StoreDebug);

<ConnectedStoreDebug />`,
    },
    {
      id: "withCacheState",
      label: "withCacheState",
      kind: "hoc",
      description: "Injects `cacheState: CacheSnapshot` and re-renders on every change - the whole-snapshot subscription, so use sparingly. Takes the component directly - not curried - plus an optional { cache } to pick one entry out of a multi-cache registry.",
      render: () => `class StatsPanel extends Component {
  render() {
    const { cacheState } = this.props;
    return ${fw.text("{cacheState.metrics.cacheHits} hits")};
  }
}

const ConnectedStatsPanel = withCacheState(StatsPanel);

<ConnectedStatsPanel />`,
    },
    {
      id: "withCachedMedia",
      label: "withCachedMedia",
      kind: "hoc",
      description: "Injects `cachedMedia: UseCachedMediaResult` - the same { src, loading, error, ... } the hook returns. Curried: capture the URL first, then wrap the class. A second argument takes the same per-item options as the hook (strategy, ttl, tags, priority, \u2026).",
      render: () => `class Photo extends Component {
  render() {
    const { cachedMedia } = this.props;
    if (cachedMedia.loading) return ${fw.text("Loading\u2026")};
    return ${fw.img("cachedMedia.src")};
  }
}

// Curried: the outer call captures the URL, the inner one wraps the class.
// The selector runs against the WRAPPER's props, so this one requires a prop
// named \`url\` - rename it in the selector and the prop name follows.
const CachedPhoto = withCachedMedia((p) => p.url)(Photo);

<CachedPhoto url="https://cdn.example.com/photo.jpg" />

// A static URL needs no selector, and then the wrapper takes no props.
// The second argument carries the same per-item options as the hook's -
// exactly what you'd hand to cache.get(url, options):
const HeroPhoto = withCachedMedia("https://cdn.example.com/hero.jpg", {
  strategy: "stale-while-revalidate",
  ttl: 3600,
  tags: ["hero"],
})(Photo);`,
    },
    {
      id: "withCachedSrc",
      label: "withCachedSrc",
      kind: "hoc",
      description: "Injects just the resolved URL as `cachedSrc: string | null` - fewer re-renders than withCachedMedia. Curried, and takes the same per-item options in its second argument.",
      render: () => `class Thumb extends Component {
  render() {
    const { cachedSrc } = this.props;
    return cachedSrc ? ${fw.img("cachedSrc")} : null;
  }
}

// Options take a selector too, and both are re-read on every render, so
// they can follow the class's own props:
const CachedThumb = withCachedSrc(
  (p) => p.url,
  (p) => ({ strategy: p.offline ? "cache-only" : "cache-first" }),
)(Thumb);

<CachedThumb url="https://cdn.example.com/photo.jpg" offline={false} />`,
    },
    {
      id: "withCachedEntry",
      label: "withCachedEntry",
      kind: "hoc",
      description: "Injects `cachedEntry: StoreEntry | null` - the raw index row (size, etag, expiresAt, tags, \u2026). Curried, and takes a URL or a cache key.",
      render: () => `class EntryMeta extends Component {
  render() {
    const { cachedEntry } = this.props;
    if (!cachedEntry) return null;
    return ${fw.text("{cachedEntry.size} bytes")};
  }
}

// A URL or a cache key - whatever the selector returns is looked up as-is:
const ConnectedEntryMeta = withCachedEntry((p) => p.url)(EntryMeta);

<ConnectedEntryMeta url="https://cdn.example.com/photo.jpg" />`,
    },
    {
      id: "withCacheDownload",
      label: "withCacheDownload",
      kind: "hoc",
      description: "Injects `cacheDownload: DownloadState | null` - live progress for one key, with the same lazy emission and throttling as the hook. Curried; the second argument takes the throttle options, not request options - this one only observes a download someone else started.",
      render: (v) => `class DownloadBar extends Component {
  render() {
    const { cacheDownload } = this.props;
    if (cacheDownload?.status !== "downloading") return null;
    return ${fw.text("{Math.round((cacheDownload.percent ?? 0) * 100)}%")};
  }
}

// Options ride along on the outer call, same as the hook's second argument.
const ConnectedDownloadBar = withCacheDownload(
  (p) => p.url,
  { everyMs: 100${v ? " /* default */" : ""} },
)(DownloadBar);

<ConnectedDownloadBar url="https://cdn.example.com/photo.jpg" />`,
    },
  ];

  // Import lines are derived from each example's own output rather than
  // written out per entry, so a tag can't be rendered without being imported.
  return defs.map((d) => {
    const code = d.render(false);
    const lines = [`import { Component } from "${fw.view}";`];
    if (fw.viewTags) {
      const used = fw.viewTags.names.filter((n) => new RegExp(`<${n}\\b`).test(code));
      if (used.length > 0) lines.push(`import { ${used.join(", ")} } from "${fw.viewTags.module}";`);
    }
    lines.push(`import { ${d.id} } from "${fw.module}";`);
    return { ...d, importLine: lines.join("\n") };
  });
}

const REACT_HOOKS: HookDef[] = [
  {
    id: "useCachedMedia",
    label: "useCachedMedia",
    description: "Resolves to a render-ready { src, version, loading, error, status, entry, cancel(), refresh() } - the everyday choice.",
    importLine: 'import { CacheProvider, useCachedMedia } from "media-cache/react";',
    render: () => `function CachedImage({ url }) {
  const { src, loading, error } = useCachedMedia(url);
  if (loading) return <div>Loading\u2026</div>;
  if (error) return <div>Failed: {error.message}</div>;
  return <img src={src ?? undefined} alt="" />;
}`,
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
  ...hocDefs({
    module: "media-cache/react",
    view: "react",
    cacheHoc: "withMediaCache",
    img: (src) => `<img src={${src} ?? undefined} alt="" />`,
    text: (body) => `<span>${body}</span>`,
  }),
];

// Preact's bare hooks take `cache` explicitly (no React-style
// context lookup) plus the runtime-hooks blob (`preact/hooks`) as
// the trailing arg. The store/registry layer stays implicit - the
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
  // Unlike the Preact hooks above, the HOCs take neither `cache` nor the
  // `preact/hooks` blob: the HOC entrypoint imports preact/hooks itself and
  // resolves the cache from <MediaCacheProvider>, so the call sites match
  // React's exactly.
  ...hocDefs({
    module: "media-cache/preact",
    view: "preact",
    cacheHoc: "withMediaCache",
    img: (src) => `<img src={${src} ?? undefined} alt="" />`,
    text: (body) => `<span>${body}</span>`,
  }),
];

// Unlike the web frameworks, the RN examples render real components rather
// than intrinsic elements, so `Image` / `Text` / `ActivityIndicator` have to
// be imported alongside the hook for the snippet to run as shown.
const RN_HOOKS: HookDef[] = [
  {
    id: "useCachedMedia",
    label: "useCachedMedia",
    description: "Render-ready { src, loading, error, status } - resolves the backend from <CacheProvider>.",
    importLine: 'import { ActivityIndicator, Image } from "react-native";\nimport { useCachedMedia } from "media-cache/react-native";',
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
    importLine: 'import { Image } from "react-native";\nimport { useCachedSrc } from "media-cache/react-native";',
    render: () => `function CachedImage({ url }) {
  const src = useCachedSrc(url);
  return src ? <Image source={{ uri: src }} /> : null;
}`,
  },
  {
    id: "useCacheDownload",
    label: "useCacheDownload",
    description: "Live progress - lazy emission + throttling, identical to the web flavour.",
    importLine: 'import { Text } from "react-native";\nimport { useCacheDownload } from "media-cache/react-native";',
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
    importLine: 'import { Text } from "react-native";\nimport { useCachedEntry } from "media-cache/react-native";',
    render: () => `function PhotoMeta({ url }) {
  const entry = useCachedEntry(url);
  return entry ? <Text>{entry.size} bytes</Text> : null;
}`,
  },
  {
    id: "useCacheState",
    label: "useCacheState",
    description: "Whole CacheSnapshot - use for stats / debug surfaces.",
    importLine: 'import { Text } from "react-native";\nimport { useCacheState } from "media-cache/react-native";',
    render: () => `function CacheStats() {
  const s = useCacheState();
  return <Text>{s.metrics.cacheHits}\u00A0hits</Text>;
}`,
  },
  // RN swaps withMediaCache for withCacheBackend - the injected `cache` prop
  // is the RN `MediaCache` (NativeMediaCache or JsMediaCache), not the JS
  // engine's own class.
  ...hocDefs({
    module: "media-cache/react-native",
    view: "react",
    viewTags: { module: "react-native", names: ["Image", "Text"] },
    cacheHoc: "withCacheBackend",
    img: (src) => `<Image source={{ uri: ${src} ?? undefined }} />`,
    text: (body) => `<Text>${body}</Text>`,
  }),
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
const dl = useCacheDownload(cache, cacheKey${v ? `, { everyMs: 100 /* default */ }` : `, { everyMs: 100 }`}, vue);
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
const entry = useCachedEntry(cache, cacheKey, undefined, vue);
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
  const dl = createCacheDownloadStore(store, cacheKey${v ? `, { everyMs: 100 /* default */ }` : `, { everyMs: 100 }`});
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
  const entry = createCachedEntryStore(store, cacheKey);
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

/**
 * Header for a hook's block in the Usage snippet. The picker groups HOCs
 * under their own "Class components (HOC)" heading, so the pills carry bare
 * names; the snippet has no such heading, hence the suffix here.
 */
function blockLabel(h: HookDef): string {
  return h.kind === "hoc" ? `${h.label} (HOC)` : h.label;
}

export function hooksFor(platform: string): HookDef[] {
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

/**
 * The hooks picker is multi-select with a minimum of one: raw selections are
 * filtered against the current platform's hook list (ids differ per
 * framework), and an empty result falls back to the first (recommended) hook.
 * Order follows the hook list, not click order, so snippets render stably.
 */
function selectedHookIds(ctx: ConfigContext): string[] {
  const list = hooksFor(ctx.platform);
  if (list.length === 0) return [];
  const raw = ctx.multiSelections.hooks ?? [];
  const valid = list.filter((h) => raw.includes(h.id)).map((h) => h.id);
  return valid.length > 0 ? valid : [list[0].id];
}

function selectedHooks(ctx: ConfigContext): HookDef[] {
  const ids = selectedHookIds(ctx);
  return hooksFor(ctx.platform).filter((h) => ids.includes(h.id));
}

/**
 * Merges `import { A } from "m";` + `import { B } from "m";` into a single
 * `import { A, B } from "m";` line (deduped, first-appearance order). Lines
 * that aren't plain named imports (e.g. `import * as hooks from ...`) pass
 * through untouched. Input lines may contain several imports separated by
 * newlines (some HookDef importLines do).
 */
function mergeImportLines(lines: string[]): string[] {
  const NAMED = /^import \{ ([^}]+) \} from ("[^"]+"|'[^']+');$/;
  const named = new Map<string, { order: number; names: string[] }>();
  const passthrough: Array<{ order: number; line: string }> = [];
  let order = 0;
  for (const raw of lines) {
    for (const line of raw.split("\n")) {
      const m = line.match(NAMED);
      if (!m) {
        if (!passthrough.some((p) => p.line === line)) passthrough.push({ order: order++, line });
        continue;
      }
      const [, namesStr, mod] = m;
      const entry = named.get(mod) ?? { order: order++, names: [] };
      for (const n of namesStr.split(",").map((s) => s.trim()).filter(Boolean)) {
        if (!entry.names.includes(n)) entry.names.push(n);
      }
      named.set(mod, entry);
    }
  }
  return [
    ...[...named.entries()].map(([mod, e]) => ({ order: e.order, line: `import { ${e.names.join(", ")} } from ${mod};` })),
    ...passthrough,
  ]
    .sort((a, b) => a.order - b.order)
    .map((e) => e.line);
}

// ─── Feature Sections (C++ / Native Core) ───────────────────────────────────

const NATIVE_FEATURES: FeatureSection[] = [
  {
    id: "native-storage",
    label: "Storage (C++ core)",
    icon: LuHardDrive,
    mode: "one",
    description:
      "Where the native core persists cached bytes. Default is the built-in filesystem store; both the data store and the index store are swappable by name - register your own adapter (SQLite, Redis, encrypted FS, ...) from your app's C++",
    choices: [
      {
        id: "fs",
        label: "File System",
        icon: LuFolder,
        isDefault: true,
        description:
          "Default - real files with mmap/zero-copy reads and install-in-place fast paths; location is tuned via basePath / location",
      },
      {
        id: "custom-native-storage",
        label: "Custom (C++)",
        icon: LuWrench,
        description:
          "Implement IStorageAdapter in your app's C++ (SQLite, Redis, encrypted FS, ...), self-register a factory, then select it by name via storageAdapterType",
        interfaceCode: `// my_store.cpp - compiled into your app's native target
#include <mediacache/storage_adapter.h>

class MyStore final : public mediacache::IStorageAdapter {
public:
  void    writeAt(std::string_view cacheKey, int64_t off, const uint8_t* d, size_t n) override { /* SQLite / Redis / encrypted FS ... */ }
  int64_t readAt (std::string_view cacheKey, int64_t off, int64_t len, uint8_t* dst) override { return -1; }
  int64_t size   (std::string_view cacheKey) override { return -1; }
  void    remove (std::string_view cacheKey) override {}
  int64_t totalBytes() override { return 0; }
};

// Self-registers at library load; select it with storageAdapterType: "my-store".
// (An IIndexAdapter + registerIndexAdapterFactory() pair works the same way
// for the metadata index - see the bundled SQLite example for both halves.)
__attribute__((constructor)) static void registerMyStore() {
  mediacache::registerStorageAdapterFactory("my-store",
    [](const mediacache::ScalarConfig& cfg) {
      return std::make_shared<MyStore>();
    });
}`,
      },
    ],
  },
  {
    id: "native-index",
    label: "Index (C++ core)",
    icon: LuListTree,
    mode: "one",
    description:
      "Where the native core keeps entry metadata. Default: a flat-file index next to the data. Swappable by name, exactly like the data store - the bundled SQLite example or your own IIndexAdapter",
    choices: [
      {
        id: "same",
        label: "Same as storage",
        icon: LuCopy,
        isDefault: true,
        description: "Default - flat-file index on the filesystem store, rewritten as a whole on flush; fine for small/medium caches",
      },
      {
        id: "sqlite-index",
        label: "SQLite (example)",
        icon: SiSqlite,
        description:
          "One indexed row per entry (O(log n) lookups) + per-chunk rows for segmented video - scales far better for large caches. Compile the bundled sqlite_adapters_example.cpp into your app and select it by name",
      },
      {
        id: "custom-native-index",
        label: "Custom (C++)",
        icon: LuWrench,
        description:
          "Implement IIndexAdapter in your app's C++ (any row/KV store), self-register a factory, then select it by name via indexAdapterType",
        interfaceCode: `// my_index.cpp - compiled into your app's native target
#include <mediacache/index_adapter.h>

class MyIndex final : public mediacache::IIndexAdapter {
public:
  // The core owns serialization - your adapter just moves opaque records.
  std::optional<std::string> getEntry(std::string_view cacheKey) override { return std::nullopt; }
  void putEntry(std::string_view cacheKey, std::string_view recordJson) override {}
  void removeEntry(std::string_view cacheKey) override {}
  void iterate(const std::function<void(std::string_view cacheKey,
                                        std::string_view recordJson)>& fn) override {}
  std::optional<std::string> getMeta() override { return std::nullopt; }
  void putMeta(std::string_view json) override {}
  // Optional tier 2: putChunk / removeChunk / removeChunks / iterateChunks +
  // caps().granularChunks - one row per video segment, O(changed) flushes
  // (see the bundled SQLite example for a full implementation).
};

// Self-registers at library load; select it with indexAdapterType: "my-index".
__attribute__((constructor)) static void registerMyIndex() {
  mediacache::registerIndexAdapterFactory("my-index",
    [](const mediacache::ScalarConfig& cfg) {
      return std::make_shared<MyIndex>();
    });
}`,
      },
    ],
  },
  {
    id: "native-eviction",
    label: "Eviction Policy",
    icon: LuEraser,
    mode: "one",
    description: "How items are removed when storage is full (C++ core)",
    choices: [
      { id: "lru", label: "LRU", description: "Least Recently Used" },
      { id: "lfu", label: "LFU", description: "Least Frequently Used" },
      { id: "decay", label: "Decay", isDefault: true, description: "Time-weighted decay with configurable half-life" },
      { id: "custom", label: "Custom (C++)", description: "Implement IEvictionPolicy in C++, register a factory, select it by type", interfaceCode: `// my_policy.cpp - compiled into your app's native target
#include <mediacache/eviction_policy.h>

class MyPolicy final : public mediacache::IEvictionPolicy {
public:
  std::string type() const override { return "my-policy"; }
  void onAccess(mediacache::CacheEntry& entry, int64_t nowMs) override {
    entry.lastAccessedAt = nowMs;
  }
  // Up to \`count\` keys, first to evict first.
  std::vector<std::string> getEvictionCandidates(
      const std::unordered_map<std::string, mediacache::CacheEntry>& entries,
      int count) override { return {}; }
};

// Self-registers at library load; select it by type: "my-policy".
__attribute__((constructor)) static void registerMyPolicy() {
  mediacache::registerEvictionPolicyFactory("my-policy",
    [](const mediacache::ScalarConfig& /* cfg */) -> std::shared_ptr<mediacache::IEvictionPolicy> {
      return std::make_shared<MyPolicy>();
    });
}` },
    ],
  },
  {
    id: "native-strategy",
    label: "Default Strategy",
    icon: LuRoute,
    mode: "one",
    choices: [
      { id: "cache-first", label: "Cache First", isDefault: true },
      { id: "network-first", label: "Network First" },
      { id: "stale-while-revalidate", label: "Stale-While-Revalidate" },
      { id: "cache-only", label: "Cache Only" },
      { id: "network-only", label: "Network Only" },
      {
        id: CUSTOM_STRATEGY_ID, label: "Custom (C++)",
        description: "Implement ICacheStrategy in C++, register a factory, select it by type",
        interfaceCode: CPP_CUSTOM_STRATEGY_CODE,
      },
    ],
  },
  // No "Video Player" picker here. The player is not a cache-init choice -
  // the platform decides it (AVPlayer on iOS, ExoPlayer on Android) and the
  // integration is the same either way: the player reads ranges through the
  // cache. The old picker set a selection key nothing ever read.
];

// ─── Decay Config Numbers ───────────────────────────────────────────────────

const DECAY_HALFLIFE_OPTION: NumberOption = {
  id: "decayHalfLife", label: "Half-Life (days)", icon: LuHourglass, value: 7, min: 1, max: 90, step: 1, unit: "days",
};

const DECAY_WEIGHT_OPTIONS: NumberOption[] = [
  { id: "decaySizeWeight", label: "Size Weight", icon: LuWeight, value: 0, min: -1, max: 1, step: 0.01 },
  { id: "decayAgeWeight", label: "Age Weight", icon: LuCalendar, value: 0, min: -1, max: 1, step: 0.01 },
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
  icon: IconType;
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
  { name: "avatar.jpg",          icon: LuImage, sizeMB: 0.08,  lastAccessDaysAgo: 0.01,  accessCount: 520,  createdDaysAgo: 60 },
  { name: "app-config.json",     icon: LuFileJson,        sizeMB: 0.02,  lastAccessDaysAgo: 0.02,  accessCount: 1480, createdDaysAgo: 90 },
  { name: "logo.svg",            icon: LuPenTool,        sizeMB: 0.04,  lastAccessDaysAgo: 0.1,   accessCount: 890,  createdDaysAgo: 45 },
  // Active content, medium files
  { name: "hero-banner.png",     icon: LuImage,  sizeMB: 3.2,   lastAccessDaysAgo: 0.5,   accessCount: 64,   createdDaysAgo: 7  },
  { name: "product-gallery.zip", icon: LuFileArchive,  sizeMB: 18,    lastAccessDaysAgo: 1,     accessCount: 31,   createdDaysAgo: 5  },
  { name: "font-pack.woff2",     icon: LuType,        sizeMB: 1.8,   lastAccessDaysAgo: 0.3,   accessCount: 200,  createdDaysAgo: 30 },
  // Large media
  { name: "onboarding.mp4",      icon: LuFilm,        sizeMB: 86,    lastAccessDaysAgo: 2,     accessCount: 15,   createdDaysAgo: 14 },
  { name: "tutorial-series.mp4", icon: LuFilm,        sizeMB: 210,   lastAccessDaysAgo: 6,     accessCount: 3,    createdDaysAgo: 21 },
  { name: "podcast-backlog.mp3", icon: LuHeadphones,        sizeMB: 145,   lastAccessDaysAgo: 15,    accessCount: 2,    createdDaysAgo: 30 },
  // Stale / rarely used
  { name: "promo-dec.mp4",       icon: LuFilm,        sizeMB: 52,    lastAccessDaysAgo: 20,    accessCount: 5,    createdDaysAgo: 35 },
  { name: "old-catalog.pdf",     icon: LuFileText,        sizeMB: 12,    lastAccessDaysAgo: 28,    accessCount: 1,    createdDaysAgo: 40 },
  { name: "archived-img.tiff",   icon: LuImage, sizeMB: 34,    lastAccessDaysAgo: 45,    accessCount: 1,    createdDaysAgo: 50 },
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
    icon: LuEraser,
    enabled: false,
    description: "Periodically clean storage below a target percentage",
    disabledWhen: (ctx) => isWebOnly(ctx),
    disabledMessage: "Native only - requires background workers (Android WorkManager / iOS BGTaskScheduler)",
    children: [
      { id: "sweepTarget", label: "Target %", icon: LuTarget, value: 50, min: 10, max: 90, step: 5, unit: "%" },
      { id: "sweepInterval", label: "Interval (hours)", icon: LuAlarmClock, value: 24, min: 1, max: 168, step: 1, unit: "h" },
    ],
  },
  {
    id: "idleDecay",
    label: "Idle Cache Decay",
    icon: LuMoon,
    enabled: false,
    description: "Reduce cache budget when the app is inactive",
    disabledWhen: (ctx) => isWebOnly(ctx),
    disabledMessage: "Native only - requires background scheduling on iOS/Android",
    children: [
      { id: "idleHalfLife", label: "Half-Life (days)", icon: LuTrendingDown, value: 7, min: 1, max: 90, step: 1, unit: "days" },
      { id: "idleMinBudget", label: "Min Budget (MB)", icon: LuHardDrive, value: 50, min: 0, max: 500, step: 10, unit: "MB" },
    ],
  },
  {
    id: "storagePressure",
    label: "Storage Pressure Eviction",
    icon: LuHardDrive,
    enabled: false,
    description: "Evict when the device itself runs low on space, not only when the cache is over its budget",
    disabledWhen: (ctx) => isWebOnly(ctx),
    disabledMessage: "Native only - the C++ core reads the device's free space",
    children: [
      { id: "pressureThresholdGb", label: "React Below (GB free)", icon: LuGauge, value: 1, min: 0.5, max: 16, step: 0.5, unit: "GB" },
      { id: "pressureTargetFreeGb", label: "Free Up To (GB)", icon: LuTarget, value: 2, min: 0.5, max: 32, step: 0.5, unit: "GB" },
      { id: "pressureMinBudgetMb", label: "Never Below (MB)", icon: LuHardDrive, value: 10, min: 0, max: 1000, step: 10, unit: "MB" },
    ],
  },
  {
    id: "cachePlugins",
    label: "Cache Plugins",
    icon: LuPuzzle,
    enabled: false,
    description:
      "Hook into key resolution, reads, writes and eviction - encrypt at rest, rewrite keys, veto evictions. " +
      "The JS core takes plugin objects; the C++ core takes factories your app registers in C++.",
  },
  {
    id: "videoShape",
    label: "Video Shape (storage & eviction)",
    icon: LuBlocks,
    enabled: false,
    description:
      "How a streamed video is laid out and what unit eviction reclaims from it. " +
      "Left alone, a video is one file and one eviction candidate, and none of the " +
      "per-chunk bookkeeping is done. Turn this on to reclaim space chunk-by-chunk " +
      "so a half-watched video shrinks instead of vanishing.",
    children: [
      { id: "chunkSize", label: "Chunk Size (MB)", icon: LuRuler, value: 4, min: 0.5, max: 20, step: 0.5, unit: "MB" },
    ],
  },
  {
    id: "memoryReadCache",
    label: "In-Memory Read Cache",
    icon: LuMemoryStick,
    enabled: false,
    description: "RAM LRU over the storage adapter - repeat whole-blob reads (images, short clips) skip the storage round-trip. Most useful without a Service Worker.",
    disabledWhen: (ctx) => !isJsCore(ctx),
    disabledMessage: "JS core (media-cache npm) only - the C++ core reads straight from the filesystem",
    children: [
      { id: "memoryReadCacheMB", label: "Memory Budget (MB)", icon: LuGauge, value: 50, min: 5, max: 500, step: 5, unit: "MB" },
    ],
  },
];

// ─── Video Shape sub-options ────────────────────────────────────────────────
//
// Shown under the Video Shape toggle when it is on. The same two knobs exist
// at cache level and per item on every surface, and both are unset by default
// so that the per-chunk bookkeeping costs nothing until someone asks for it.

const VIDEO_STORAGE_MODE: FeatureSection = {
  id: "videoStorageMode",
  label: "Storage Mode",
  icon: LuLayers,
  mode: "one",
  description: "How a streamed video's bytes are laid out on disk",
  choices: [
    {
      id: "auto",
      label: "Leave unset",
      isDefault: true,
      description: "One whole file, unless you ask for chunk eviction below - which promotes storage to chunks so there is something to reclaim. Usually what you want",
    },
    {
      id: "chunk",
      label: "Chunk",
      description: "Fixed-size pieces, so eviction can reclaim part of a video",
    },
    {
      id: "whole",
      label: "Whole",
      description: "One growable file, stated explicitly - this refuses chunk eviction rather than promoting storage to allow it",
    },
  ],
};

const VIDEO_EVICTION_MODE: FeatureSection = {
  id: "videoEvictionMode",
  label: "Eviction Mode",
  icon: LuPuzzle,
  mode: "one",
  description: "What unit the eviction policy reclaims from a video",
  choices: [
    {
      id: "auto",
      label: "Leave unset",
      isDefault: true,
      description: "The whole video is one eviction candidate, and no chunk bookkeeping is done",
    },
    {
      id: "chunk",
      label: "Chunk",
      description: "Reclaim chunk-by-chunk under pressure - a half-watched video shrinks instead of vanishing",
    },
    {
      id: "whole",
      label: "Whole",
      description: "Evict the entire video as one unit",
    },
  ],
};

/** Resolved Video Shape knobs, shared by every generator. */
function resolveVideoShape(ctx: ConfigContext) {
  const storage = (ctx.singleSelections.videoStorageMode ?? "auto") as "auto" | "whole" | "chunk";
  const eviction = (ctx.singleSelections.videoEvictionMode ?? "auto") as "auto" | "whole" | "chunk";
  return {
    on: ctx.toggles.videoShape === true,
    chunkMb: ctx.numbers.chunkSize ?? 4,
    storage,
    eviction,
    // Chunk eviction against an explicit whole storage is the one combination
    // the core refuses outright: a single file has nothing to reclaim
    // piecewise, so the eviction mode is downgraded and a warning is logged.
    contradictory: storage === "whole" && eviction === "chunk",
  };
}

/**
 * The trailing note every language's video-shape block carries, explaining what
 * the chosen combination actually resolves to. Worth spelling out because two
 * of the combinations do not resolve to what they literally say: an unset
 * storage is promoted to chunks by a chunk eviction request, and an explicit
 * whole storage refuses one.
 */
function videoShapeNote(vc: ReturnType<typeof resolveVideoShape>): string {
  if (vc.contradictory) {
    return `whole file, so chunk eviction is refused and downgraded to whole (warns)`;
  }
  if (vc.eviction === "chunk") {
    return vc.storage === "auto"
      ? `${vc.chunkMb} MB chunks (storage promoted to chunk), reclaimed chunk-by-chunk`
      : `${vc.chunkMb} MB chunks, reclaimed chunk-by-chunk`;
  }
  if (vc.storage === "chunk") {
    return `${vc.chunkMb} MB chunks on disk, evicted as one whole video`;
  }
  return `one whole file, evicted as one unit`;
}

// ─── Number Config ──────────────────────────────────────────────────────────

/**
 * Picker defaults aligned with the runtime defaults across every binding
 * (JS core, Swift, Kotlin, Capacitor, Flutter, React Native). When a
 * picker sits at its canonical default the corresponding line is omitted
 * from the "minimal" generated code.
 */
const DEFAULT_MAX_CACHE_SIZE_MB = 500;
/** 1 hour in minutes - matches `cleanupIntervalMs: 3_600_000`. */
const DEFAULT_CLEANUP_INTERVAL_MIN = 60;
/** `maxInMemoryBodyBytes` default on every binding: 100 MB. */
const DEFAULT_MAX_IN_MEMORY_BODY_MB = 100;

const NUMBER_OPTIONS: NumberOption[] = [
  { id: "maxSize", label: "Max Cache Size (MB)", icon: LuHardDrive, value: DEFAULT_MAX_CACHE_SIZE_MB, min: 50, max: 5000, step: 50, unit: "MB" },
  { id: "maxConcurrent", label: "Max Concurrent Downloads (0 = unlimited)", icon: LuDownload, value: 0, min: 0, max: 20, step: 1 },
  { id: "defaultTTL", label: "Default TTL (days)", icon: LuTimer, value: 0, min: 0, max: 365, step: 1, unit: "days" },
  { id: "cleanupInterval", label: "Cleanup Sweep Interval (min)", icon: LuEraser, value: DEFAULT_CLEANUP_INTERVAL_MIN, min: 5, max: 1440, step: 5, unit: "min" },
  { id: "maxInMemoryBodyMb", label: "Max In-Memory Body (MB)", icon: LuHardDrive, value: DEFAULT_MAX_IN_MEMORY_BODY_MB, min: 10, max: 2000, step: 10, unit: "MB" },
];

const PER_ITEM_MAX_IN_MEMORY_BODY_OPTION: NumberOption = {
  id: "perItemMaxInMemoryBodyMb", label: "maxInMemoryBodyBytes (0 = inherit)", icon: LuHardDrive, value: 0, min: 0, max: 2000, step: 10, unit: "MB",
};

type MaxInMemoryBodyTarget = "js" | "swift" | "kotlin" | "cpp" | "dart";

/**
 * The `maxInMemoryBodyBytes` row, or `[]` when nothing is emitted. Cache
 * level: a value off the 100 MB default (verbose: the default too). Per item:
 * a non-zero override, since 0 inherits; verbose spells out the inherit.
 * Every row but C's carries its trailing comma.
 */
function buildMaxInMemoryBodyEntry(
  ctx: ConfigContext,
  target: MaxInMemoryBodyTarget,
  level: "cache" | "item",
  indentSpaces: number,
  verbose: boolean,
): string[] {
  const indent = " ".repeat(indentSpaces);
  const mb = level === "cache"
    ? ctx.numbers.maxInMemoryBodyMb ?? DEFAULT_MAX_IN_MEMORY_BODY_MB
    : ctx.numbers.perItemMaxInMemoryBodyMb ?? 0;
  const isDefault = level === "cache" && mb === DEFAULT_MAX_IN_MEMORY_BODY_MB;

  if (level === "item" && mb <= 0) {
    if (!verbose) return [];
    const inherit = "default - inherits the cache-level maxInMemoryBodyBytes";
    switch (target) {
      case "js": return [`${indent}maxInMemoryBodyBytes: undefined, // ${inherit}`];
      case "swift": return [`${indent}maxInMemoryBodyBytes: nil, // ${inherit}`];
      case "kotlin": return [`${indent}maxInMemoryBodyBytes = null, // ${inherit}`];
      case "dart": return [`${indent}maxInMemoryBodyBytes: null, // ${inherit}`];
      case "cpp": return [`${indent}// opts.max_in_memory_body_bytes = 0: ${inherit}`];
    }
  }
  if (isDefault && !verbose) return [];

  const note = isDefault
    ? " // default - 100 MB"
    : level === "cache"
      ? " // largest body held in memory, e.g. a network-only result or its video window"
      : " // this request's cap on a body held in memory";
  const bytes = target === "kotlin" ? `${mb}L * 1024 * 1024`
    : target === "cpp" ? `(int64_t)${mb} * 1024 * 1024`
    : `${mb} * 1024 * 1024`;
  if (target === "cpp") {
    const receiver = level === "cache" ? "config" : "opts";
    return [`${indent}${receiver}.max_in_memory_body_bytes = ${bytes};${note}`];
  }
  const assign = target === "kotlin" ? " = " : ": ";
  return [`${indent}maxInMemoryBodyBytes${assign}${bytes},${note}`];
}

// ─── Transport timeouts ─────────────────────────────────────────────────────

const DEFAULT_CONNECT_TIMEOUT_SEC = 15;
const DEFAULT_STALL_TIMEOUT_SEC = 30;

const TIMEOUT_NUMBER_OPTIONS: NumberOption[] = [
  { id: "connectTimeoutSec", label: "connectMs - TCP + TLS handshake", icon: LuTimer, value: DEFAULT_CONNECT_TIMEOUT_SEC, min: 1, max: 300, step: 1, unit: "s" },
  { id: "stallTimeoutSec", label: "stallMs - longest gap between bytes", icon: LuHourglass, value: DEFAULT_STALL_TIMEOUT_SEC, min: 1, max: 600, step: 1, unit: "s" },
];

const PER_ITEM_TIMEOUT_NUMBER_OPTIONS: NumberOption[] = [
  { id: "perItemConnectTimeoutSec", label: "connectMs (0 = inherit)", icon: LuTimer, value: 0, min: 0, max: 300, step: 1, unit: "s" },
  { id: "perItemStallTimeoutSec", label: "stallMs (0 = inherit)", icon: LuHourglass, value: 0, min: 0, max: 600, step: 1, unit: "s" },
];

const FALLBACK_AFTER_OPTION: NumberOption = {
  id: "fallbackAfterSec", label: "fallbackAfterMs - answer from the cache after (0 = off)", icon: LuTimer, value: 0, min: 0, max: 120, step: 1, unit: "s",
};

const PER_ITEM_FALLBACK_AFTER_OPTION: NumberOption = {
  id: "perItemFallbackAfterSec", label: "fallbackAfterMs - answer from the cache after (0 = off)", icon: LuTimer, value: 0, min: 0, max: 120, step: 1, unit: "s",
};

/** Every timing input, for the default-state builder and the docs-key list. */
const TIMEOUT_OPTIONS: NumberOption[] = [
  ...TIMEOUT_NUMBER_OPTIONS, ...PER_ITEM_TIMEOUT_NUMBER_OPTIONS, FALLBACK_AFTER_OPTION, PER_ITEM_FALLBACK_AFTER_OPTION,
];

type TimeoutsTarget = "js" | "swift" | "kotlin" | "cpp" | "dart";

/** `20000` → `20_000`; Dart and C keep the plain digits. */
function msLiteral(ms: number, target: TimeoutsTarget): string {
  if (target === "dart" || target === "cpp") return String(ms);
  return String(ms).replace(/\B(?=(\d{3})+(?!\d))/g, "_");
}

/** Cache-level `fallbackAfterMs` for network-first, in ms; 0 = off. */
function fallbackAfterMsOf(ctx: ConfigContext): number {
  return Math.round((ctx.numbers.fallbackAfterSec ?? 0) * 1000);
}

function perItemFallbackAfterMsOf(ctx: ConfigContext): number {
  return Math.round((ctx.numbers.perItemFallbackAfterSec ?? 0) * 1000);
}

/** One `timeouts` field for the generated code: `connectMs` / `stallMs` in ms. */
interface TimeoutField {
  key: "connectMs" | "stallMs";
  ms: number;
  isDefault: boolean;
}

/**
 * The `timeouts` entry, or `[]` when nothing is emitted. Cache level: fields
 * that differ from the 15 s / 30 s defaults (verbose: both). Per item: the
 * non-zero overrides, since 0 means inherit; verbose spells out the inherit.
 * Every row but C's carries its trailing comma.
 */
function buildTimeoutsEntry(
  ctx: ConfigContext,
  target: TimeoutsTarget,
  level: "cache" | "item",
  indentSpaces: number,
  verbose: boolean,
): string[] {
  const indent = " ".repeat(indentSpaces);
  const fields: TimeoutField[] = [];
  if (level === "cache") {
    const connect = ctx.numbers.connectTimeoutSec ?? DEFAULT_CONNECT_TIMEOUT_SEC;
    const stall = ctx.numbers.stallTimeoutSec ?? DEFAULT_STALL_TIMEOUT_SEC;
    const add = (key: TimeoutField["key"], sec: number, def: number) => {
      if (sec !== def || verbose) fields.push({ key, ms: Math.round(sec * 1000), isDefault: sec === def });
    };
    add("connectMs", connect, DEFAULT_CONNECT_TIMEOUT_SEC);
    add("stallMs", stall, DEFAULT_STALL_TIMEOUT_SEC);
  } else {
    const connect = ctx.numbers.perItemConnectTimeoutSec ?? 0;
    const stall = ctx.numbers.perItemStallTimeoutSec ?? 0;
    if (connect > 0) fields.push({ key: "connectMs", ms: Math.round(connect * 1000), isDefault: false });
    if (stall > 0) fields.push({ key: "stallMs", ms: Math.round(stall * 1000), isDefault: false });
  }

  if (fields.length === 0) {
    if (level === "cache" || !verbose) return [];
    const inherit = "default - each field inherits the cache-level timeouts";
    switch (target) {
      case "js": return [`${indent}timeouts: undefined, // ${inherit}`];
      case "swift": return [`${indent}timeouts: nil, // ${inherit}`];
      case "kotlin": return [`${indent}timeouts = null, // ${inherit}`];
      case "dart": return [`${indent}timeouts: null, // ${inherit}`];
      case "cpp": return [`${indent}// opts.connect_timeout_ms / stall_timeout_ms = 0: ${inherit}`];
    }
  }

  const atDefault = fields.filter((f) => f.isDefault).map((f) => f.key);
  const note = atDefault.length === fields.length
    ? " // default - no total-duration limit"
    : atDefault.length > 0 ? ` // ${atDefault.join(", ")}: default`
    : level === "item" ? " // the fields not set inherit the cache-level values" : "";
  if (target === "cpp") {
    const receiver = level === "cache" ? "config" : "opts";
    const cField = { connectMs: "connect_timeout_ms", stallMs: "stall_timeout_ms" } as const;
    return fields.map((f) => `${indent}${receiver}.${cField[f.key]} = ${f.ms};${f.isDefault ? " // default" : ""}`);
  }
  const assign = target === "kotlin" ? " = " : ": ";
  const args = fields.map((f) => `${f.key}${assign}${msLiteral(f.ms, target)}`).join(", ");
  switch (target) {
    case "js": return [`${indent}timeouts: { ${args} },${note}`];
    case "swift": return [`${indent}timeouts: TransportTimeouts(${args}),${note}`];
    case "kotlin": return [`${indent}timeouts = TransportTimeouts(${args}),${note}`];
    case "dart": return [`${indent}timeouts: const TransportTimeouts(${args}),${note}`];
  }
}

// ─── Video streaming session defaults ───────────────────────────────────────
//
// Every binding exposes the same two session knobs on its streaming verb
// (StreamOptions in JS, StreamingSessionOptions on Swift / Kotlin / RN /
// Flutter / Capacitor). The pickers below feed the Usage snippets - they
// are per-session values shown in the example code, not cache-level config.
const DEFAULT_VIDEO_PREFETCH_SECONDS = 3;
const DEFAULT_VIDEO_FETCH_AHEAD_SECONDS = 10;

const VIDEO_NUMBER_OPTIONS: NumberOption[] = [
  { id: "videoPrefetchSeconds", label: "Prefetch / head warm (seconds)", icon: LuZap, value: DEFAULT_VIDEO_PREFETCH_SECONDS, min: 0, max: 60, step: 1, unit: "s" },
  { id: "videoFetchAheadSeconds", label: "Fetch-ahead window (seconds)", icon: LuFastForward, value: DEFAULT_VIDEO_FETCH_AHEAD_SECONDS, min: 1, max: 120, step: 1, unit: "s" },
];

/** Resolved streaming numbers + whether each diverges from the runtime default. */
function resolveVideoNumbers(ctx: ConfigContext) {
  const prefetch = ctx.numbers.videoPrefetchSeconds ?? DEFAULT_VIDEO_PREFETCH_SECONDS;
  const fetchAhead = ctx.numbers.videoFetchAheadSeconds ?? DEFAULT_VIDEO_FETCH_AHEAD_SECONDS;
  return {
    prefetch,
    fetchAhead,
    fetchAheadAtDefault: fetchAhead === DEFAULT_VIDEO_FETCH_AHEAD_SECONDS,
    anyChanged:
      prefetch !== DEFAULT_VIDEO_PREFETCH_SECONDS ||
      fetchAhead !== DEFAULT_VIDEO_FETCH_AHEAD_SECONDS,
  };
}

// ─── TTL Mode ────────────────────────────────────────────────────────────────

type TtlMode = "server-driven" | "explicit" | "cache-everything";

function deriveTtlMode(ctx: ConfigContext): TtlMode {
  if (ctx.toggles.ignoreServerHeaders) return "cache-everything";
  if (resolveCacheTtl(ctx).kind !== "unset") return "explicit";
  return "server-driven";
}

// ─── TTL values ──────────────────────────────────────────────────────────────
//
// A TTL has three states, and a day picker can only reach two of them, so each
// one pairs with a "not specified" switch:
//
//   unset      - absent (`undefined` / `null` / `nil` / `MC_TTL_UNSET`). Falls
//                through to the next tier: the cache default, then
//                Cache-Control / Expires, then no expiry at all.
//   immediate  - a literal 0. The entry is written but starts out stale, so
//                every read revalidates. NOT the same as unset, and not a way
//                to avoid caching (that is the network-only strategy).
//   days       - an explicit lifetime; server headers are ignored.

type TtlChoice =
  | { kind: "unset" }
  | { kind: "immediate" }
  | { kind: "days"; days: number; seconds: number };

function resolveTtlChoice(unset: boolean, days: number): TtlChoice {
  if (unset) return { kind: "unset" };
  if (days <= 0) return { kind: "immediate" };
  return { kind: "days", days, seconds: days * 86_400 };
}

/** Cache-level `ttl`. */
function resolveCacheTtl(ctx: ConfigContext): TtlChoice {
  return resolveTtlChoice(ctx.toggles.defaultTtlUnset !== false, ctx.numbers.defaultTTL ?? 0);
}

/** Per-request `ttl`. */
function resolveItemTtl(ctx: ConfigContext): TtlChoice {
  return resolveTtlChoice(ctx.toggles.perItemTtlUnset !== false, ctx.numbers.perItemTtl ?? 0);
}

/** `N day(s)` / `N days in seconds` suffix for a generated comment. */
function ttlDayComment(days: number): string {
  return `${days} day${days !== 1 ? "s" : ""}`;
}

/** Kotlin's `CacheStrategy` for a type: `CacheStrategy.CacheFirst`, `CacheStrategy.NetworkFirst()`, `CacheStrategy.Custom("my-strategy")`. */
function kotlinStrategy(type: string, fallbackAfterMs = 0): string {
  const fallback = networkFirstFallback(type, fallbackAfterMs);
  if (fallback) return `CacheStrategy.NetworkFirst(fallbackAfterMs = ${msLiteral(fallback, "kotlin")}L)`;
  if (!isBuiltInStrategy(type)) return `CacheStrategy.Custom(${JSON.stringify(type)})`;
  const name = type.replace(/(^|-)(\w)/g, (_, _sep: string, c: string) => c.toUpperCase());
  // NetworkFirst is a class (it carries fallbackAfterMs); the others are objects.
  return name === "NetworkFirst" ? "CacheStrategy.NetworkFirst()" : `CacheStrategy.${name}`;
}

// ─── Retry (two independent lanes) ──────────────────────────────────────────
//
// The cache exposes one `RetryConfig` with two fully independent lane
// objects (js/core/src/retry.ts), each with its own `enabled`
// switch and its own backoff curve:
//
//   • `transport` (TransportRetryConfig) - the request NEVER completed
//     (offline, DNS, TCP reset, timeout). ENABLED by default.
//     Fields: enabled, maxRetries (-1 = unbounded), waitForReconnect,
//     reconnectWaitMs (-1 = wait forever), backoff, backoffDelayMs,
//     maxBackoffDelayMs, backoffJitter.
//
//   • `http` (HttpRetryConfig) - the request COMPLETED with a retryable
//     error status (408 / 429 / 5xx by default; per-code overrides via
//     `perStatusCode`). DISABLED by default.
//     Fields: enabled, maxRetries, backoff, backoffDelayMs,
//     maxBackoffDelayMs, backoffJitter, perStatusCode.
//
// Defaults below mirror DEFAULT_HTTP_RETRY / DEFAULT_TRANSPORT_RETRY in the
// core (and the C++ RetryPolicy defaults).

// ─── Logging ────────────────────────────────────────────────────────────────
//
// Minimum severity the cache emits. The level lives on the *cache*, not on the
// sink, so the engine can decide whether to build a record's context before it
// builds it - which is what keeps `trace` affordable in the per-chunk paths.
// Emitted per platform in the generated Initialize snippet; `warn` is the
// canonical default everywhere, so Minimal mode leaves it out.

const LOG_LEVEL_CHOICES: Choice[] = [
  { id: "trace", label: "Trace", icon: LuMicroscope, description: "Per-chunk and per-read events - download.progress, video.window_extended. Highest volume." },
  { id: "debug", label: "Debug", icon: LuBug, description: "The normal life of a request - cache.hit, download.start, eviction.run." },
  { id: "info", label: "Info", icon: LuInfo, description: "Milestones worth one line each - lifecycle.created, index.loaded." },
  { id: "warn", label: "Warn", icon: LuTriangleAlert, isDefault: true, description: "Default - something went wrong and was recovered: download.retry, cache.stale_served." },
  { id: "error", label: "Error", icon: LuOctagonX, description: "Something went wrong and was not recovered - download.failed, storage.write_failed." },
  { id: "silent", label: "Silent", icon: LuVolumeX, description: "Emit nothing at all." },
];

const DEFAULT_LOG_LEVEL = "warn";

const logLevelOf = (ctx: ConfigContext): string =>
  ctx.singleSelections.logLevel ?? DEFAULT_LOG_LEVEL;

/** Off by default: with no sink the records go to the platform log. */
const customLoggerOn = (ctx: ConfigContext): boolean => ctx.toggles.customLogger === true;
const forwardTraceOn = (ctx: ConfigContext): boolean => ctx.toggles.forwardTrace === true;
/** On by default - signed URLs carry their authorisation in the query string. */
const redactUrlsOn = (ctx: ConfigContext): boolean => ctx.toggles.redactUrls !== false;
const cookiesOn = (ctx: ConfigContext): boolean => ctx.toggles.cookies !== false;
const cachePluginsOn = (ctx: ConfigContext): boolean => ctx.toggles.cachePlugins === true;
const storagePressureOn = (ctx: ConfigContext): boolean => ctx.toggles.storagePressure === true;

type ByteLang = "js" | "swift" | "kotlin" | "dart" | "c";
/** A byte count as source: `n * 1024 …` when whole, else a literal, so no
 *  typed language is asked to turn a float into an integer. */
function bytesExpr(value: number, unit: "gib" | "mib", lang: ByteLang): string {
  const suffix = lang === "kotlin" ? "L" : lang === "c" ? "LL" : "";
  const factor = unit === "gib" ? " * 1024 * 1024 * 1024" : " * 1024 * 1024";
  if (Number.isInteger(value)) return `${value}${suffix}${factor}`;
  return `${Math.round(value * (unit === "gib" ? 1024 ** 3 : 1024 ** 2))}${suffix}`;
}

function storagePressureValues(ctx: ConfigContext) {
  return {
    threshold: ctx.numbers.pressureThresholdGb ?? 1,
    targetFree: ctx.numbers.pressureTargetFreeGb ?? 2,
    minBudget: ctx.numbers.pressureMinBudgetMb ?? 10,
  };
}

/** `thresholdBytes: …, targetFreeBytes: …, minBudgetBytes: …` with `sep` between name and value. */
function storagePressureArgs(ctx: ConfigContext, lang: ByteLang, sep: string): string {
  const v = storagePressureValues(ctx);
  return [
    `thresholdBytes${sep}${bytesExpr(v.threshold, "gib", lang)}`,
    `targetFreeBytes${sep}${bytesExpr(v.targetFree, "gib", lang)}`,
    `minBudgetBytes${sep}${bytesExpr(v.minBudget, "mib", lang)}`,
  ].join(", ");
}

/** The JS core takes plugin objects; this is the one the snippets define. */
const JS_PLUGIN_EXAMPLE = [
  "// Cache plugin - hooks around key resolution, reads, writes and eviction.",
  "// This one vetoes evicting avatars: tiny, on every screen, cheap to keep.",
  "const keepAvatars: MediaCachePlugin = {",
  '  type: "keep-avatars",',
  '  cacheWillEvict: (_ctx, cacheKey) => !cacheKey.includes("/avatars/"),',
  "};",
];
const JS_PLUGIN_IMPORT = 'import type { MediaCachePlugin } from "media-cache";';
/** The C++ core takes factories the app registered in its own C++. */
const NATIVE_PLUGIN_NOTE =
  "registered in your app's C++ with registerCachePluginFactory() - it runs on the file, so no bytes cross the bridge";
/**
 * Flutter only, and on by default: every other SDK's HTTP client is already the
 * cache's, while `dart:io` keeps its cookies in the VM until something joins
 * the two.
 */
const shareDartCookiesOn = (ctx: ConfigContext): boolean =>
  cookiesOn(ctx) && ctx.toggles.shareDartCookies !== false;

// ─── Credentials mode (web) ─────────────────────────────────────────────────
//
// The web counterpart of the native `cookies` switch, and the reason that
// switch does not appear on web: a browser's cookie jar belongs to the
// document, not to us, so there is nothing to opt into or out of. What fetch
// does offer is a credentials mode, which the JS core accepts cache-wide as
// well as per request - so "send the session with everything" is one line at
// init rather than an option repeated on every get().
//
// "Default" emits nothing: leaving `credentials` unset is not the same as
// setting it, since fetch's own default varies with how the request is made.

const CACHE_CREDENTIALS_CHOICES: Choice[] = [
  { id: "default", label: "Default", icon: LuSettings, isDefault: true, description: "Leave `credentials` unset - fetch decides, which for a plain fetch() means same-origin." },
  { id: "same-origin", label: "Same-Origin", icon: LuHouse, description: "Say it explicitly: cookies travel to your own origin and nowhere else." },
  { id: "include", label: "Include", icon: LuCookie, description: "Carry cookies cross-origin too. The origin must answer with Access-Control-Allow-Credentials and a specific Allow-Origin - a wildcard is rejected." },
  { id: "omit", label: "Omit", icon: LuBan, description: "Never send cookies, not even same-origin - for a cache that must not carry the user's session." },
];

const DEFAULT_CACHE_CREDENTIALS = "default";

/** Trailing comment for the emitted line - short enough for a narrow pane. */
const CACHE_CREDENTIALS_NOTES: Record<string, string> = {
  "same-origin": "cookies only to your own origin (fetch's default, said out loud)",
  include: "cookies on every request, cross-origin included",
  omit: "no cookies, not even same-origin",
};

const cacheCredentialsOf = (ctx: ConfigContext): string =>
  ctx.singleSelections.cacheCredentials ?? DEFAULT_CACHE_CREDENTIALS;

/**
 * A sink definition to paste above the config, per language. One method
 * everywhere; the level was already applied, so an implementation never
 * re-checks it.
 */
const LOGGER_EXAMPLE: Record<string, string[]> = {
  js: [
    "// Your sink. One method - here forwarding to pino, whose level names",
    '// line up with ours. Leave pino at "trace": the cache already filtered',
    "// against logLevel, and a second threshold would only drop records twice.",
    'const pinoLogger = pino({ level: "trace" });',
    "",
    "const myLogger = {",
    "  log: (level, event, context) => pinoLogger[level]({ event, ...context }),",
    "};",
  ],
  rn: [
    "// Your sink. One method - forward to Reactotron, Sentry, a remote",
    "// collector, anything. The cache already filtered against logLevel,",
    "// so the level never needs re-checking here.",
    "const myLogger = {",
    "  log: (level, event, context) => {",
    '    console[level === "trace" ? "debug" : level](event, context);',
    "  },",
    "};",
  ],
  swift: [
    "// Your sink. Called from download workers, eviction, index flush - any",
    "// thread. Wrap it with `.serialized(on:)` if it is not thread-safe.",
    "struct MyLogger: MediaCacheLogger {",
    "    func log(level: LogLevel, event: String, context: [String: Any]) {",
    "        // forward to swift-log, OSLog, Sentry\u2026",
    "    }",
    "}",
  ],
  kotlin: [
    "// Your sink - a fun interface, so a Timber adapter is one lambda.",
    "// Called from download, eviction and index threads; wrap it with",
    "// `serialized(executor)` if your sink is not thread-safe.",
    "val myLogger = MediaCacheLogger { level, event, context ->",
    "    Timber.log(level.toAndroidPriority(), \"%s %s\", event, context)",
    "}",
  ],
  dart: [
    "// Your sink - a plain function. Records arrive already levelled.",
    "void myLogger(LogLevel level, String event, Map<String, Object?> context) {",
    "  // forward to logging, Sentry, Crashlytics\u2026",
    "}",
  ],
  c: [
    "/* Your sink. Any thread, never re-entrant; the field pointers are valid",
    "   for the duration of the call only - copy anything you keep. */",
    "static void my_log_sink(int level, const char* event,",
    "                        const mc_log_field_t* fields, int n, void* user) {",
    "    /* forward to your logging library */",
    "}",
  ],
};

/**
 * Top-level `dev.mediacache` declarations a Kotlin snippet can reference.
 * Keep in step with android/media-cache/src/main/java/dev/mediacache.
 */
const KOTLIN_SDK_NAMES = [
  "ByteRange", "CacheConfig", "CacheLocation", "CacheStrategy", "DecayEvictionConfig",
  "DecayEvictionPolicy", "DownloadPriority", "EvictionPolicy", "GetOptions", "HttpRetryConfig",
  "IdleCacheDecayConfig", "IndexCoherenceConfig", "IndexPersistenceConfig", "LFUEvictionPolicy",
  "LRUEvictionPolicy", "LogLevel", "MediaCache", "MediaCacheLogger", "NegativeCacheConfig",
  "ProactiveSweepConfig", "PutOptions", "RetryBackoff", "RetryConfig", "SecondsRange",
  "NativeCustomCachePlugin", "SignedUrlResult", "StatusCodeRetryConfig", "StatusNegativeCacheConfig", "StoragePressureConfig",
  "StreamingSessionOptions", "SubscribeOptions", "SyncConfig", "TransportRetryConfig",
  "VideoDownloadMode", "VideoPrefetchConfig", "VideoShape", "toAndroidPriority",
];

/** Imports for exactly the SDK names `code` uses outside comments, plus Timber for the logger example. */
function kotlinImports(code: string): string[] {
  const live = code.replace(/\/\/.*$/gm, "");
  const used = KOTLIN_SDK_NAMES.filter((n) => new RegExp(`\\b${n}\\b`).test(live));
  const imports = used.sort().map((n) => `import dev.mediacache.${n}`);
  if (/\bTimber\./.test(live)) imports.push("import timber.log.Timber");
  return imports;
}

/** `CacheConfig.init` labels in declaration order (apple/MediaCacheKit/.../MediaCache.swift). */
const SWIFT_CACHE_CONFIG_ORDER = [
  "basePath", "location", "name", "maxSizeBytes", "strategy", "ttl",
  "maxConcurrentDownloads", "cleanupIntervalMs", "downloadProgressIntervalMs",
  "downloadProgressMinBytes", "cacheProgressIntervalMs", "cacheProgressMinBytes", "logLevel",
  "logger", "forwardTrace", "redactUrls", "retry", "timeouts", "negativeCache", "evictionPolicy",
  "proactiveSweep", "idleCacheDecay", "videoStorageMode", "videoEvictionMode", "chunkSizeBytes",
  "videoPrefetch", "includeQueryString", "layout", "naming", "ignoreServerHeaders",
  "cookies", "staleIfError", "maxInMemoryBodyBytes", "resolveSignedUrl", "plugins", "storageAdapterType",
  "storageAdapterConfig", "indexAdapterType", "indexAdapterConfig", "indexPersistence",
  "indexCoherence", "storagePressure", "sync",
] as const;

/** `GetOptions.init` labels in declaration order. */
const SWIFT_GET_OPTIONS_ORDER = [
  "strategy", "ttl", "cacheKey", "ignoreServerHeaders", "tags", "headers", "resolveSignedUrl",
  "pinned", "includeQueryString", "version", "retry", "timeouts", "negativeCache", "maxInMemoryBodyBytes", "priority", "range",
  "rangeSeconds", "requestId",
] as const;

/**
 * Swift only accepts labelled arguments in declaration order, so the
 * generators emit rows freely and this sorts them into `order` - commented-out
 * `// label:` hints included. A row's deeper-indented lines travel with it, and
 * a comment that names no label travels with the row after it. The last real
 * argument loses its trailing comma.
 */
function orderSwiftArgs(rows: string[], order: readonly string[], indent = "    "): string[] {
  const rank = new Map(order.map((k, i) => [k, i]));
  const labelOf = (line: string): string | undefined => {
    if (!line.startsWith(indent) || line[indent.length] === " ") return undefined;
    const m = /^(?:\/\/ ?)?([a-z]\w*)(?=\s*:|\.| \/ )/.exec(line.slice(indent.length));
    return m && rank.has(m[1]) ? m[1] : undefined;
  };
  const groups: { rank: number; lines: string[] }[] = [];
  let pending: string[] = [];
  for (const line of rows.flatMap((r) => r.split("\n"))) {
    const label = labelOf(line);
    if (label !== undefined) {
      groups.push({ rank: rank.get(label)!, lines: [...pending, line] });
      pending = [];
    } else if (line.startsWith(`${indent}//`) || groups.length === 0) {
      pending.push(line);
    } else {
      groups[groups.length - 1].lines.push(line);
    }
  }
  const out = [...groups.sort((a, b) => a.rank - b.rank).flatMap((g) => g.lines), ...pending];
  for (let i = out.length - 1; i >= 0; i--) {
    if (/^\s*\/\//.test(out[i])) continue;
    out[i] = out[i].replace(/,(\s*\/\/[^\n]*)?$/, (_m, comment: string | undefined) => comment ?? "");
    break;
  }
  return out;
}

const RETRY_BACKOFF_CHOICES: Choice[] = [
  { id: "exponential", label: "Exponential", icon: LuChartSpline, isDefault: true, description: "delay * 2^attempt - capped by maxBackoffDelay" },
  { id: "linear", label: "Linear", icon: LuChartLine, description: "delay * (attempt + 1)" },
  { id: "fixed", label: "Fixed", icon: LuEqual, description: "always delay ms" },
];

type RetryBackoffKind = "fixed" | "exponential" | "linear";

const HTTP_RETRY_DEFAULTS = {
  enabled: false,
  maxRetries: 3,
  backoff: "exponential" as RetryBackoffKind,
  backoffDelayMs: 1000,
  maxBackoffDelayMs: 60_000,
  backoffJitter: 0.2,
} as const;

const TRANSPORT_RETRY_DEFAULTS = {
  enabled: true,
  maxRetries: 3,               // -1 = unbounded
  waitForReconnect: true,
  reconnectWaitSec: -1,        // -1 = forever (emitted as reconnectWaitMs)
  backoff: "exponential" as RetryBackoffKind,
  backoffDelayMs: 1000,
  maxBackoffDelayMs: 60_000,
  backoffJitter: 0.2,
} as const;

/** Example `perStatusCode` map emitted when the user flips the example on. */
const PER_STATUS_EXAMPLE: Array<{ code: number; fields: Array<[string, string | number | boolean]>; comment: string }> = [
  { code: 429, fields: [["maxRetries", 5], ["backoffMs", 5000]], comment: "rate-limited - be patient" },
  { code: 404, fields: [["retry", false]], comment: "missing is missing - give up immediately" },
];

/**
 * Negative cache canonical defaults (core `DEFAULT_NEGATIVE_CACHE`).
 *
 * `after` / `ttlSeconds` / `maxTtlSeconds` are deliberately absent: the core
 * resolves them **per status**, because a 404 and a 503 mean different things
 * (a statement about the asset vs a statement about the moment). Setting one
 * here overrides every status at once, so the UI uses 0 to mean "leave the
 * recommended per-status policy alone" and emits nothing for it.
 */
const NEGATIVE_CACHE_DEFAULTS = {
  enabled: false,
  consult: true,
  remember: true,
  after: 0,               // 0 = per status
  ttlSeconds: 0,          // 0 = per status
  maxTtlSeconds: 0,       // 0 = per status
  backoff: "exponential" as RetryBackoffKind,
  honorServerHeaders: true,
  transport: false,
  maxEntries: 2048,
  retainAfterExpirySeconds: 3600,
} as const;

/**
 * Example `perStatusCode` map for the negative cache. Different key space use
 * than the retry map above: that one asks "is this worth re-attempting now",
 * this one asks "how long is it remembered".
 */
const NEGATIVE_PER_STATUS_EXAMPLE: Array<{ code: number; fields: Array<[string, string | number | boolean]>; comment: string }> = [
  { code: 403, fields: [["remember", true], ["ttlSeconds", 60]], comment: "only if your 403s are about the asset, not the caller" },
  { code: 503, fields: [["after", 5], ["ttlSeconds", 10]], comment: "a flaky origin you trust to recover" },
];

// ─── Storage Layout & Naming (cache-level) ──────────────────────────────────

const STORAGE_LAYOUT: FeatureSection = {
  id: "layout",
  label: "Storage Layout",
  icon: LuFolderCog,
  mode: "one",
  description: "How cacheKey path segments map onto the on-disk / in-storage tree",
  choices: [
    {
      id: "mirror", label: "Mirror", icon: LuFolderTree, isDefault: true,
      description: "Slashes in the URL or cacheKey become real folders. Best default - group items naturally.",
    },
    {
      id: "flat", label: "Flat", icon: LuFiles,
      description: "Single directory - every entry is one file at the root. Use for small caches.",
    },
    {
      id: "hashed", label: "Hashed", icon: LuHash,
      description: "One opaque FNV-1a-64 directory per entry. Use when the key isn't filesystem-safe.",
    },
  ],
};

const DEFAULT_NAMING: FeatureSection = {
  id: "defaultNaming",
  label: "Default Filename Naming",
  icon: LuTag,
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
  ],
};

const MOBILE_LOCATION: FeatureSection = {
  id: "mobileLocation",
  label: "Storage Location",
  icon: LuFolderOpen,
  mode: "one",
  description: "Where the cache root lives on the device. The runtime default everywhere is \"cache\" - safe, OS-evictable.",
  choices: [
    {
      id: "cache",
      label: "Cache",
      icon: LuArchive,
      isDefault: true,
      description: "iOS Library/Caches / Android cacheDir. The OS may reclaim files here under storage pressure - which is right for media that can be re-downloaded. (Default everywhere.)",
    },
    {
      id: "files",
      label: "Files",
      icon: LuFolder,
      description: "iOS Library/Application Support / Android noBackupFilesDir. Survives OS clean-up and counts toward app storage; excluded from iCloud and Android backup, so it never spends the user's quota on bytes you can re-download. Use when re-fetching is expensive.",
    },
    {
      id: "documents",
      label: "Documents",
      icon: LuFileText,
      description: "iOS Documents / Android app-specific external Documents. Like Files, plus user visibility in the iOS Files app when your app sets UIFileSharingEnabled - which is the reason to pick it. Also excluded from backup. On Android this may be a removable volume.",
    },
  ],
};

// ─── URL source (direct vs signed-URL resolver) ─────────────────────────────
//
// Supported on every binding, at both levels:
//   - cache level: `MediaCacheConfig.resolveSignedUrl` handles every get()/
//     stream() call - requests pass a stable cache key instead of a URL.
//   - per-request: `GetOptions.resolveSignedUrl` wins over the config-level
//     resolver for that one call.
// The resolver returns `{ url, expiresAt? }`; the cache re-resolves on
// expiry or 403 - never once per byte range.

const URL_SOURCE: FeatureSection = {
  id: "urlSource",
  label: "URL Source & Signed URLs",
  icon: LuLink,
  mode: "one",
  description:
    "How the cache obtains the download URL. Direct: you pass a fetchable URL and it doubles as the cache key. Resolver: you pass a stable cache key and a resolveSignedUrl(key) callback that asks your backend for a short-lived signed URL (S3 / CloudFront / GCS).",
  choices: [
    {
      id: "direct", label: "Direct URL", icon: LuLink, isDefault: true,
      description: "cache.get(url) - the URL is fetchable as-is. The default everywhere.",
    },
    {
      id: "resolver", label: "Signed-URL Resolver", icon: LuKeyRound,
      description:
        "cache.get(cacheKey) - the config-level resolveSignedUrl(cacheKey) calls your backend for a fresh signed URL. The key stays stable while URLs rotate; resolved once, re-resolved only on expiry or 403.",
    },
  ],
};

const PER_ITEM_URL_SOURCE: FeatureSection = {
  id: "perItemUrlSource",
  label: "Per-Item URL Source",
  icon: LuLink,
  mode: "one",
  description: "Override how this one request obtains its download URL",
  choices: [
    { id: "inherit", label: "Inherit Default", isDefault: true, description: "Use the cache-level URL source" },
    {
      id: "url", label: "Direct URL",
      description: "Pass a fetchable URL as the first argument - the URL is fetched as-is and doubles as the cache key",
      // A config-level resolver intercepts EVERY get(), so a raw URL here is
      // never fetched directly - it just becomes the resolver's key input.
      // Offering "Direct URL" in that mode would generate a misleading snippet.
      disabledWhen: (ctx) => cacheResolverOn(ctx),
      disabledMessage:
        "Unavailable while a cache-level Signed-URL Resolver is set - it intercepts every get(), so a raw URL would just become the resolver's key input (not a direct fetch). To fetch a specific URL for one item, pick 'Signed-URL Resolver' and return that URL, or remove the cache-level resolver.",
    },
    {
      id: "resolver", label: "Signed-URL Resolver",
      description: "Stable cacheKey + per-request resolveSignedUrl in the options - wins over the config-level resolver for this call",
    },
  ],
};

/** Cache-level URL source: true when the config-level resolver is on. */
function cacheResolverOn(ctx: ConfigContext): boolean {
  return (ctx.singleSelections.urlSource ?? "direct") === "resolver";
}

/**
 * Effective URL source for the per-item example: the per-item pick, or the
 * cache-level source when set to "inherit".
 */
function perItemUrlSource(ctx: ConfigContext): "url" | "resolver" {
  const pick = ctx.singleSelections.perItemUrlSource ?? "inherit";
  // A config-level resolver intercepts *every* get(), so a per-item "direct
  // URL" can never be a real direct fetch - the URL would only become the
  // resolver's key input. Collapse any non-resolver pick to the resolver
  // source so the generated snippet reflects what actually runs. (The
  // "Direct URL" pill is also disabled in this mode - see PER_ITEM_URL_SOURCE.)
  if (cacheResolverOn(ctx)) return "resolver";
  if (pick === "inherit") return "url";
  return pick as "url" | "resolver";
}

/** Example stable cache key used across the signed-URL snippets. */
const SIGNED_KEY_EXAMPLE = "user-avatars/alice";

// ─── Cache-level text inputs ────────────────────────────────────────────────

// `name` and `basePath` are the two halves of "where does this cache live",
// and they are not interchangeable: `name` is a single directory segment
// resolved under `location`, `basePath` is an absolute path that replaces the
// pair. Every native surface takes all three (`location` + `name`, with
// `basePath` as the escape hatch); the JS core takes neither path field -
// there, the directory belongs to the filesystem StorageAdapter and `name`
// only namespaces index keys.
const CACHE_TEXT_OPTIONS: TextOption[] = [
  {
    id: "name", label: "Cache name", icon: LuTag,
    placeholder: "mediacache",
    helper: "Directory name under the storage location on native. On the JS core it namespaces index keys instead; in C++ it names the instance in logs.",
  },
  {
    id: "basePath", label: "Base path (absolute)", icon: LuFolder,
    placeholder: "/var/cache/mediacache",
    monospace: true,
    helper: "Absolute path, overriding location + name. Required on desktop C++; on Node it is the storage adapter's directory.",
    // Hidden on web-only stacks, where there is no such option to emit.
    showWhen: basePathApplies,
  },
];

// ─── Per-Item Options ───────────────────────────────────────────────────────

const PER_ITEM_STRATEGIES: FeatureSection = {
  id: "perItemStrategy",
  label: "Per-Item Strategy Override",
  icon: LuRoute,
  mode: "one",
  choices: [
    { id: "inherit", label: "Inherit Default", isDefault: true, description: "Use the cache-level default strategy" },
    { id: "cache-first", label: "Cache First" },
    { id: "network-first", label: "Network First" },
    { id: "stale-while-revalidate", label: "Stale-While-Revalidate" },
    { id: "cache-only", label: "Cache Only" },
    { id: "network-only", label: "Network Only" },
    { id: CUSTOM_STRATEGY_ID, label: "Custom", description: `Your own strategy, selected by its type ("${CUSTOM_STRATEGY_TYPE}")` },
  ],
};

const PER_ITEM_NAMING: FeatureSection = {
  id: "perItemNaming",
  label: "Per-Item Filename Naming",
  icon: LuTag,
  mode: "one",
  choices: [
    { id: "inherit", label: "Inherit Default", isDefault: true, description: "Use the cache-level naming" },
    { id: "original", label: "Original", description: "URL/cacheKey basename" },
    { id: "uuid", label: "UUID", description: "Random UUIDv4" },
  ],
};

const PER_ITEM_PRIORITY: FeatureSection = {
  id: "perItemPriority",
  label: "Request Priority",
  icon: LuChevronsUp,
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
  icon: LuShieldCheck,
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
    id: "perItemCacheKey", label: "cacheKey override", icon: LuKey,
    placeholder: "assets/images/hero.jpg",
    monospace: true,
    helper: "Slashes shape the on-disk tree under \u201Cmirror\u201D layout.",
  },
  {
    id: "perItemFilename", label: "filename override", icon: LuFilePen,
    placeholder: "thumb.jpg",
    monospace: true,
    helper: "Replaces the leaf basename. Useful when the URL has no extension.",
  },
  {
    id: "perItemTags", label: "tags (comma-separated)", icon: LuTags,
    placeholder: "user-content, hero",
    helper: "Free-form tags for cache.invalidateByTag() and analytics.",
  },
  {
    id: "perItemHeaders", label: "headers (k:v per line)", icon: LuList,
    placeholder: "Authorization: Bearer xyz\nX-User: 42",
    monospace: true,
    helper: "Sent with the network request. Excluded from the cache key by default.",
  },
];

/** Request-body input, shown when the per-item method is POST / PUT / PATCH. */
const PER_ITEM_BODY_OPTION: TextOption = {
  id: "perItemBody", label: "request body", icon: LuPackage,
  placeholder: '{"query": "{ hero { name } }"}',
  monospace: true,
  helper: "Sent as the request body. The response body is what gets cached.",
};

/**
 * Which per-item (GetOptions) fields exist on the selected stack's public
 * binding. Everything not listed here (strategy, ttl, priority, tags,
 * cacheKey, headers, pinned, includeQueryString, ignoreServerHeaders,
 * resolveSignedUrl, retry, range) is supported on every binding.
 *
 * - Web JS core (`CacheRequestOptions`): the full surface.
 * - C ABI (`mc_get_options_t`): identity bucket (credentials / naming /
 *   filename) exists; method/body do not.
 * - Swift / Kotlin / RN / Flutter / Capacitor `GetOptions`: neither bucket.
 *
 * There was a third bucket for `version`, the change-detection re-render
 * stamp. It is still on `get()` on every binding - this configurator just no
 * longer offers it, since it is the one per-item option whose effect is on the
 * UI rather than on what gets cached, and explaining that took a paragraph in
 * a picker built for one-line helpers. It has its own section in the docs.
 */
function perItemCaps(platform: string): { identity: boolean; methodBody: boolean } {
  const webJs = ["react", "vue", "angular", "svelte", "solid", "preact", "vanilla"].includes(platform);
  if (webJs) return { identity: true, methodBody: true };
  if (platform === "desktop-cpp") return { identity: true, methodBody: false };
  return { identity: false, methodBody: false };
}

const PER_ITEM_METHOD: FeatureSection = {
  id: "perItemMethod",
  label: "HTTP Method & Body",
  icon: LuSend,
  mode: "one",
  description: "Fetch-time request shape (JS core only) - the response body is what gets cached. POST / PUT / PATCH show a request-body input.",
  choices: [
    { id: "default", label: "GET", isDefault: true, description: "Default - plain GET request." },
    { id: "post", label: "POST", description: "POST with an optional body - e.g. GraphQL or a signed fetch endpoint." },
    { id: "put", label: "PUT", description: "PUT with an optional body." },
    { id: "patch", label: "PATCH", description: "PATCH with an optional body." },
    { id: "head", label: "HEAD", description: "Headers only - useful for existence / revalidation probes." },
  ],
};

const PER_ITEM_RANGE: FeatureSection = {
  id: "perItemRange",
  label: "Range (partial fetch)",
  icon: LuScissors,
  mode: "one",
  description:
    "Fetch-time window: serve the slice from cached bytes and gap-fill only what's missing over a ranged HTTP request (persisted under the same key). Bytes work for any 206-capable asset; seconds resolve against a progressive MP4's moov (soft-miss elsewhere).",
  choices: [
    { id: "none", label: "Whole Resource", isDefault: true, description: "Default - no range, fetch/serve the full asset." },
    { id: "bytes", label: "Byte Range", description: "Half-open [from, to) byte window." },
    { id: "seconds", label: "Seconds Range", description: "Half-open [from, to) seconds window (progressive MP4)." },
  ],
};

const PER_ITEM_RETRY_MODE_CHOICES: Choice[] = [
  { id: "inherit", label: "Inherit", isDefault: true, description: "No per-item override - the cache-level lane applies as-is." },
  { id: "override", label: "Override", description: "Emit per-item fields for this lane - they merge field-by-field onto the cache-level lane." },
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

/** Resolved HTTP lane (all fields concrete). */
interface HttpLaneResolved {
  enabled: boolean;
  maxRetries: number;
  backoff: RetryBackoffKind;
  backoffDelayMs: number;
  maxBackoffDelayMs: number;
  backoffJitter: number;
  /** Emit the illustrative `perStatusCode` map. */
  perStatusExample: boolean;
}

/** Resolved transport lane (all fields concrete). */
interface TransportLaneResolved {
  enabled: boolean;
  maxRetries: number;          // -1 = unbounded
  waitForReconnect: boolean;
  reconnectWaitSec: number;    // -1 = forever
  backoff: RetryBackoffKind;
  backoffDelayMs: number;
  maxBackoffDelayMs: number;
  backoffJitter: number;
}

/** Resolve the user's retry inputs against the per-lane canonical defaults. */
interface RetryResolved {
  http: HttpLaneResolved;
  transport: TransportLaneResolved;
  /** True if every effective field on both lanes equals its default. */
  allDefault: boolean;
}

function resolveRetry(ctx: ConfigContext): RetryResolved {
  const { toggles: t, numbers: n, singleSelections: s } = ctx;
  const http: HttpLaneResolved = {
    enabled: t.httpRetryEnabled ?? HTTP_RETRY_DEFAULTS.enabled,
    maxRetries: n.httpMaxRetries ?? HTTP_RETRY_DEFAULTS.maxRetries,
    backoff: (s.httpBackoff ?? HTTP_RETRY_DEFAULTS.backoff) as RetryBackoffKind,
    backoffDelayMs: n.httpBackoffDelayMs ?? HTTP_RETRY_DEFAULTS.backoffDelayMs,
    maxBackoffDelayMs: n.httpMaxBackoffDelayMs ?? HTTP_RETRY_DEFAULTS.maxBackoffDelayMs,
    backoffJitter: n.httpBackoffJitter ?? HTTP_RETRY_DEFAULTS.backoffJitter,
    perStatusExample: t.httpPerStatusExample ?? false,
  };
  const transport: TransportLaneResolved = {
    enabled: t.transportRetryEnabled ?? TRANSPORT_RETRY_DEFAULTS.enabled,
    maxRetries: n.transportMaxRetries ?? TRANSPORT_RETRY_DEFAULTS.maxRetries,
    waitForReconnect: t.transportWaitForReconnect ?? TRANSPORT_RETRY_DEFAULTS.waitForReconnect,
    reconnectWaitSec: n.transportReconnectWaitSec ?? TRANSPORT_RETRY_DEFAULTS.reconnectWaitSec,
    backoff: (s.transportBackoff ?? TRANSPORT_RETRY_DEFAULTS.backoff) as RetryBackoffKind,
    backoffDelayMs: n.transportBackoffDelayMs ?? TRANSPORT_RETRY_DEFAULTS.backoffDelayMs,
    maxBackoffDelayMs: n.transportMaxBackoffDelayMs ?? TRANSPORT_RETRY_DEFAULTS.maxBackoffDelayMs,
    backoffJitter: n.transportBackoffJitter ?? TRANSPORT_RETRY_DEFAULTS.backoffJitter,
  };

  const httpDefault =
    http.enabled === HTTP_RETRY_DEFAULTS.enabled &&
    http.maxRetries === HTTP_RETRY_DEFAULTS.maxRetries &&
    http.backoff === HTTP_RETRY_DEFAULTS.backoff &&
    http.backoffDelayMs === HTTP_RETRY_DEFAULTS.backoffDelayMs &&
    http.maxBackoffDelayMs === HTTP_RETRY_DEFAULTS.maxBackoffDelayMs &&
    http.backoffJitter === HTTP_RETRY_DEFAULTS.backoffJitter &&
    !http.perStatusExample;
  const transportDefault =
    transport.enabled === TRANSPORT_RETRY_DEFAULTS.enabled &&
    transport.maxRetries === TRANSPORT_RETRY_DEFAULTS.maxRetries &&
    transport.waitForReconnect === TRANSPORT_RETRY_DEFAULTS.waitForReconnect &&
    transport.reconnectWaitSec === TRANSPORT_RETRY_DEFAULTS.reconnectWaitSec &&
    transport.backoff === TRANSPORT_RETRY_DEFAULTS.backoff &&
    transport.backoffDelayMs === TRANSPORT_RETRY_DEFAULTS.backoffDelayMs &&
    transport.maxBackoffDelayMs === TRANSPORT_RETRY_DEFAULTS.maxBackoffDelayMs &&
    transport.backoffJitter === TRANSPORT_RETRY_DEFAULTS.backoffJitter;

  return { http, transport, allDefault: httpDefault && transportDefault };
}

/** Convert reconnectWaitSec → reconnectWaitMs, preserving -1 as "forever". */
function reconnectMs(sec: number): number {
  return sec < 0 ? -1 : sec * 1000;
}

/**
 * Abstract per-lane field list for the two-lane retry shape. Each entry is
 * `[fieldName, rendered value, optional trailing comment]` - the target
 * formatters below turn these into language-specific syntax.
 */
interface RetryLaneField {
  key: string;
  value: string | number | boolean;
  comment?: string;
  /**
   * Verbose-only row passed as the target's empty value (undefined / nil /
   * null). Used by the per-item override, where the default value itself
   * would pin the field instead of inheriting the cache-level one. Left out
   * of the C ABI's JSON doc, where an absent field already inherits.
   */
  inherit?: boolean;
}

/**
 * Resolve the configurator knobs into per-lane field lists, emitting only
 * fields that diverge from that lane's canonical defaults (or, in verbose
 * mode, every field with a `// default` comment on the untouched ones).
 *
 * The two lanes are fully independent: each has its own `enabled` switch
 * and its own backoff curve. `perStatusCode` is emitted as a marker field
 * (`key: "perStatusCode"`) that `buildRetryEntry` expands per language.
 */
function buildRetryLanes(r: RetryResolved, verbose: boolean): {
  http: RetryLaneField[];
  transport: RetryLaneField[];
} {
  const http: RetryLaneField[] = [];
  const transport: RetryLaneField[] = [];

  const push = (
    lane: RetryLaneField[],
    key: string,
    value: string | number | boolean,
    def: string | number | boolean,
    comment?: string,
    defaultComment?: string,
  ) => {
    if (value !== def) lane.push({ key, value, comment });
    else if (verbose) lane.push({ key, value: def, comment: defaultComment ?? "default" });
  };

  // ── HTTP lane (default: disabled) ──
  push(http, "enabled", r.http.enabled, HTTP_RETRY_DEFAULTS.enabled,
    r.http.enabled ? "opt in to retrying 408/429/5xx" : undefined,
    "default - HTTP error statuses are not retried");
  if (r.http.enabled || verbose) {
    push(http, "maxRetries", r.http.maxRetries, HTTP_RETRY_DEFAULTS.maxRetries);
    push(http, "backoff", r.http.backoff, HTTP_RETRY_DEFAULTS.backoff);
    push(http, "backoffDelayMs", r.http.backoffDelayMs, HTTP_RETRY_DEFAULTS.backoffDelayMs);
    push(http, "maxBackoffDelayMs", r.http.maxBackoffDelayMs, HTTP_RETRY_DEFAULTS.maxBackoffDelayMs);
    push(http, "backoffJitter", r.http.backoffJitter, HTTP_RETRY_DEFAULTS.backoffJitter);
    if (r.http.perStatusExample) http.push({ key: "perStatusCode", value: "example" });
  }

  // ── Transport lane (default: enabled) ──
  push(transport, "enabled", r.transport.enabled, TRANSPORT_RETRY_DEFAULTS.enabled,
    r.transport.enabled ? undefined : "give up immediately on connectivity failures",
    "default - connectivity failures are retried");
  if (r.transport.enabled || verbose) {
    push(transport, "maxRetries", r.transport.maxRetries, TRANSPORT_RETRY_DEFAULTS.maxRetries,
      r.transport.maxRetries < 0 ? "unbounded" : undefined);
    push(transport, "waitForReconnect", r.transport.waitForReconnect, TRANSPORT_RETRY_DEFAULTS.waitForReconnect,
      undefined, "default - park on the `online` event while offline");
    if (r.transport.reconnectWaitSec !== TRANSPORT_RETRY_DEFAULTS.reconnectWaitSec) {
      const ms = reconnectMs(r.transport.reconnectWaitSec);
      transport.push({ key: "reconnectWaitMs", value: ms, comment: ms < 0 ? "wait forever for the network" : `${r.transport.reconnectWaitSec}s` });
    } else if (verbose) {
      transport.push({ key: "reconnectWaitMs", value: -1, comment: "default - wait forever for the network" });
    }
    push(transport, "backoff", r.transport.backoff, TRANSPORT_RETRY_DEFAULTS.backoff);
    push(transport, "backoffDelayMs", r.transport.backoffDelayMs, TRANSPORT_RETRY_DEFAULTS.backoffDelayMs);
    push(transport, "maxBackoffDelayMs", r.transport.maxBackoffDelayMs, TRANSPORT_RETRY_DEFAULTS.maxBackoffDelayMs);
    push(transport, "backoffJitter", r.transport.backoffJitter, TRANSPORT_RETRY_DEFAULTS.backoffJitter);
  }

  return { http, transport };
}

/**
 * Render the illustrative `perStatusCode` map for a target language.
 * Returns the full lines (already indented to `inner2`).
 */
function renderPerStatusExample(
  target: "js" | "swift" | "kotlin" | "dart",
  inner2: string,
): string[] {
  const inner3 = inner2 + "  ";
  switch (target) {
    case "js": {
      const rows = PER_STATUS_EXAMPLE.map(({ code, fields, comment }) =>
        `${inner3}${code}: { ${fields.map(([k, v]) => `${k}: ${v}`).join(", ")} }, // ${comment}`);
      return [`${inner2}perStatusCode: {`, ...rows, `${inner2}},`];
    }
    case "swift": {
      // No trailing comma on the last element - Swift collection literals.
      const rows = PER_STATUS_EXAMPLE.map(({ code, fields }, i) =>
        `${inner3}${code}: StatusCodeRetryConfig(${fields.map(([k, v]) => `${k}: ${v}`).join(", ")})${i < PER_STATUS_EXAMPLE.length - 1 ? "," : ""}`);
      return [`${inner2}perStatusCode: [`, ...rows, `${inner2}]`];
    }
    case "kotlin": {
      const rows = PER_STATUS_EXAMPLE.map(({ code, fields }) =>
        `${inner3}${code} to StatusCodeRetryConfig(${fields.map(([k, v]) => `${k} = ${v}${k === "backoffMs" ? "L" : ""}`).join(", ")}),`);
      return [`${inner2}perStatusCode = mapOf(`, ...rows, `${inner2})`];
    }
    case "dart": {
      const rows = PER_STATUS_EXAMPLE.map(({ code, fields }) =>
        `${inner3}${code}: StatusCodeRetryConfig(${fields.map(([k, v]) => `${k}: ${v}`).join(", ")}),`);
      return [`${inner2}perStatusCode: {`, ...rows, `${inner2}},`];
    }
  }
}

/**
 * Render a `retry: { http: {…}, transport: {…} }` config entry for the
 * chosen target language, or `null` when every field equals its default
 * (we omit the line entirely to keep generated code free of noise).
 */
// ─── Index Persistence & Coherence (both cores) ─────────────────────────────
//
// `indexPersistence` (write cadence: auto ⇒ coalesced | coalesced | through)
// and `indexCoherence` (cross-realm sharing: shared / readThrough / staleMs)
// exist with identical shapes on the JS core (MediaCacheConfig), the C++ core
// (IndexPersistConfig / IndexCoherenceConfig via the C ABI's
// `index_tuning_json`), and every SDK (Swift, Kotlin, Capacitor, Flutter, RN).
// `flushOnHidden` is web-only (pagehide / visibility-hidden flush).

const INDEX_TUNING_DEFAULTS = {
  mode: "auto" as string,
  debounceMs: 100,
  maxDelayMs: 1000,
  maxBatch: 256,
  flushOnHidden: true,
  shared: false,
  readThrough: false,
  staleMs: 0,
};

interface ResolvedIndexTuning {
  mode: string;
  debounceMs: number;
  maxDelayMs: number;
  maxBatch: number;
  flushOnHidden: boolean;
  shared: boolean;
  readThrough: boolean;
  staleMs: number;
}

function resolveIndexTuning(ctx: ConfigContext): ResolvedIndexTuning {
  const d = INDEX_TUNING_DEFAULTS;
  return {
    mode: ctx.singleSelections.indexPersistenceMode ?? d.mode,
    debounceMs: ctx.numbers.indexDebounceMs ?? d.debounceMs,
    maxDelayMs: ctx.numbers.indexMaxDelayMs ?? d.maxDelayMs,
    maxBatch: ctx.numbers.indexMaxBatch ?? d.maxBatch,
    flushOnHidden: ctx.toggles.indexFlushOnHidden ?? d.flushOnHidden,
    shared: ctx.toggles.indexShared ?? d.shared,
    readThrough: ctx.toggles.indexReadThrough ?? d.readThrough,
    staleMs: ctx.numbers.indexStaleMs ?? d.staleMs,
  };
}

// ─── Index sync (both cores) ────────────────────────────────────────────────
//
// Reconciling the index against the files on disk. Unlike the two groups above
// this one is ON by default - a repair-only pass shortly after init, on its own
// thread - so the interesting choices here are turning it off, adding a timer,
// or opting into deletion. Same `sync` group on the JS core, the C++ core and
// all five SDKs; on the C ABI it is four `mc_config_t` fields rather than JSON.

const SYNC_DEFAULTS = {
  onStartup: true,
  periodic: false,
  /** 1 hour, matching `intervalMs: 3_600_000` on every core. */
  intervalMin: 60,
  removeOrphanedFiles: false,
};

interface ResolvedSync {
  onStartup: boolean;
  periodic: boolean;
  intervalMin: number;
  removeOrphanedFiles: boolean;
}

function resolveSync(ctx: ConfigContext): ResolvedSync {
  const d = SYNC_DEFAULTS;
  return {
    onStartup: ctx.toggles.syncOnStartup ?? d.onStartup,
    periodic: ctx.toggles.syncPeriodic ?? d.periodic,
    intervalMin: ctx.numbers.syncIntervalMin ?? d.intervalMin,
    removeOrphanedFiles: ctx.toggles.syncRemoveOrphanedFiles ?? d.removeOrphanedFiles,
  };
}

/** One `indexPersistence` / `indexCoherence` / `sync` field, diffed against its default. */
interface IndexTuningField {
  key: string;
  value: string | number | boolean;
  isDefault: boolean;
  comment?: string;
}

/**
 * Config entries for `indexPersistence` / `indexCoherence`, formatted per
 * target language. Emission is diff-based, mirroring the retry section:
 * minimal mode emits only the fields that diverge from the canonical core
 * defaults (whole block omitted when nothing diverges); verbose renders
 * every field on every target (JS additionally gets per-line `// default`
 * comments). Entries end with a trailing comma (the Swift generator strips
 * the final one).
 */
function buildIndexTuningEntry(
  ctx: ConfigContext,
  target: "js" | "swift" | "kotlin" | "cpp" | "dart",
  indentSpaces = 2,
  genOpts: GenOpts = DEFAULT_GEN_OPTS,
): string[] {
  const t = resolveIndexTuning(ctx);
  const d = INDEX_TUNING_DEFAULTS;
  const indent = " ".repeat(indentSpaces);
  const verbose = genOpts.verbose;

  // `through` writes every mutation immediately - the coalescing knobs
  // don't apply, so they're omitted from the emitted config.
  const coalesced = t.mode !== "through";

  const persist: IndexTuningField[] = [
    { key: "mode", value: t.mode, isDefault: t.mode === d.mode, comment: t.mode === d.mode ? "default - resolves to coalesced write-back" : undefined },
    ...(coalesced
      ? [
          { key: "debounceMs", value: t.debounceMs, isDefault: t.debounceMs === d.debounceMs },
          { key: "maxDelayMs", value: t.maxDelayMs, isDefault: t.maxDelayMs === d.maxDelayMs },
          { key: "maxBatch", value: t.maxBatch, isDefault: t.maxBatch === d.maxBatch },
        ]
      : []),
    // flushOnHidden only exists on the web JS core.
    ...(target === "js"
      ? [{ key: "flushOnHidden", value: t.flushOnHidden, isDefault: t.flushOnHidden === d.flushOnHidden, comment: t.flushOnHidden === d.flushOnHidden ? "default - flush on pagehide / tab hidden (web only)" : undefined }]
      : []),
  ];
  const coherence: IndexTuningField[] = [
    { key: "shared", value: t.shared, isDefault: t.shared === d.shared, comment: t.shared === d.shared ? "default - this realm owns eviction" : "secondary realm - implies readThrough, disables local sweeps" },
    { key: "readThrough", value: t.readThrough, isDefault: t.readThrough === d.readThrough, comment: t.readThrough === d.readThrough ? "default" : "consult the backing index on public reads" },
    { key: "staleMs", value: t.staleMs, isDefault: t.staleMs === d.staleMs, comment: t.staleMs === d.staleMs ? "default - re-check on every read" : undefined },
  ];

  const s = resolveSync(ctx);
  const sd = SYNC_DEFAULTS;
  const sync: IndexTuningField[] = [
    {
      key: "onStartup",
      value: s.onStartup,
      isDefault: s.onStartup === sd.onStartup,
      comment: s.onStartup
        ? "default - one pass shortly after init, off the calling thread"
        : "no automatic pass; sync() by hand still works",
    },
    {
      key: "periodic",
      value: s.periodic,
      isDefault: s.periodic === sd.periodic,
      comment: s.periodic ? undefined : "default - no timer",
    },
    // Only meaningful with the timer on, so it follows `periodic` the same way
    // the coalescing knobs follow the write mode.
    ...(s.periodic
      ? [{ key: "intervalMs", value: s.intervalMin * 60_000, isDefault: s.intervalMin === sd.intervalMin, comment: `every ${s.intervalMin} min` }]
      : []),
    {
      key: "removeOrphanedFiles",
      value: s.removeOrphanedFiles,
      isDefault: s.removeOrphanedFiles === sd.removeOrphanedFiles,
      comment: s.removeOrphanedFiles
        ? "automatic passes may delete as well as repair"
        : "default - automatic passes only repair, they never delete",
    },
  ];

  // Minimal mode keeps only the fields the user actually changed.
  const persistOut = verbose ? persist : persist.filter((f) => !f.isDefault);
  const coherenceOut = verbose ? coherence : coherence.filter((f) => !f.isDefault);
  const syncOut = verbose ? sync : sync.filter((f) => !f.isDefault);

  const lines: string[] = [];

  if (target === "js") {
    const inner = " ".repeat(indentSpaces + 2);
    const renderBlock = (name: string, fields: IndexTuningField[], trailer?: string) => {
      if (fields.length === 0) return;
      if (verbose) {
        lines.push(`${indent}${name}: {`);
        for (const f of fields) {
          lines.push(`${inner}${f.key}: ${JSON.stringify(f.value)},${f.comment ? ` // ${f.comment}` : f.isDefault ? " // default" : ""}`);
        }
        lines.push(`${indent}},${trailer ? ` // ${trailer}` : ""}`);
      } else {
        const body = fields.map((f) => `${f.key}: ${JSON.stringify(f.value)}`).join(", ");
        lines.push(`${indent}${name}: { ${body} },${trailer ? ` // ${trailer}` : ""}`);
      }
    };
    renderBlock("indexPersistence", persistOut);
    renderBlock("indexCoherence", coherenceOut, coherenceOut.some((f) => !f.isDefault) ? "requires a granular index backend" : undefined);
    renderBlock("sync", syncOut);
    return lines;
  }

  if (target === "dart") {
    if (persistOut.length) {
      const body = persistOut.map((f) => `${f.key}: ${typeof f.value === "string" ? `'${f.value}'` : f.value}`).join(", ");
      lines.push(`${indent}indexPersistence: IndexPersistenceConfig(${body}),`);
    }
    if (coherenceOut.length) {
      const body = coherenceOut.map((f) => `${f.key}: ${f.value}`).join(", ");
      lines.push(`${indent}indexCoherence: IndexCoherenceConfig(${body}), // requires a granular index backend`);
    }
    if (syncOut.length) {
      const body = syncOut.map((f) => `${f.key}: ${f.value}`).join(", ");
      lines.push(`${indent}sync: const SyncConfig(${body}),`);
    }
    return lines;
  }

  if (target === "swift") {
    if (persistOut.length) {
      const body = persistOut.map((f) => `${f.key}: ${typeof f.value === "string" ? `"${f.value}"` : f.value}`).join(", ");
      lines.push(`${indent}indexPersistence: IndexPersistenceConfig(${body}),`);
    }
    if (coherenceOut.length) {
      const body = coherenceOut.map((f) => `${f.key}: ${f.value}`).join(", ");
      lines.push(`${indent}indexCoherence: IndexCoherenceConfig(${body}),`);
    }
    if (syncOut.length) {
      const body = syncOut.map((f) => `${f.key}: ${f.value}`).join(", ");
      lines.push(`${indent}sync: SyncConfig(${body}),`);
    }
    return lines;
  }

  if (target === "kotlin") {
    const ktVal = (f: IndexTuningField) => {
      if (typeof f.value === "string") return `"${f.value}"`;
      const suffix = (f.key === "debounceMs" || f.key === "maxDelayMs" || f.key === "staleMs" || f.key === "intervalMs") ? "L" : "";
      return `${f.value}${suffix}`;
    };
    if (persistOut.length) {
      lines.push(`${indent}indexPersistence = IndexPersistenceConfig(${persistOut.map((f) => `${f.key} = ${ktVal(f)}`).join(", ")}),`);
    }
    if (coherenceOut.length) {
      lines.push(`${indent}indexCoherence = IndexCoherenceConfig(${coherenceOut.map((f) => `${f.key} = ${ktVal(f)}`).join(", ")}),`);
    }
    if (syncOut.length) {
      lines.push(`${indent}sync = SyncConfig(${syncOut.map((f) => `${f.key} = ${ktVal(f)}`).join(", ")}),`);
    }
    return lines;
  }

  // cpp - one JSON doc on the C ABI, same convention as retry_config_json.
  // flushOnHidden is web-only, so it never appears here.
  const jsonBody = (fields: IndexTuningField[]) =>
    `{${fields.map((f) => `"${f.key}":${JSON.stringify(f.value)}`).join(",")}}`;
  const parts: string[] = [];
  if (persistOut.length) parts.push(`"indexPersistence":${jsonBody(persistOut)}`);
  if (coherenceOut.length) parts.push(`"indexCoherence":${jsonBody(coherenceOut)}`);
  if (parts.length) lines.push(`${indent}config.index_tuning_json = R"({${parts.join(",")}})";`);

  // Sync is plain struct fields rather than part of that JSON - a C host sets
  // them the same way it sets everything else on `mc_config_t`.
  if (syncOut.length) {
    for (const f of syncOut) {
      if (f.key === "onStartup") {
        // Inverted on the C ABI so that a zero-initialised struct still
        // reconciles: the field asks whether to SKIP the startup pass.
        lines.push(`${indent}config.sync_skip_on_startup = ${s.onStartup ? 0 : 1}; // ${s.onStartup ? "default - 0 reconciles" : "no automatic pass"}`);
      } else if (f.key === "periodic") {
        lines.push(`${indent}config.sync_periodic = ${s.periodic ? 1 : 0};${s.periodic ? "" : " // default"}`);
      } else if (f.key === "intervalMs") {
        lines.push(`${indent}config.sync_interval_ms = ${f.value}; // ${f.comment}`);
      } else {
        lines.push(`${indent}config.sync_remove_orphaned_files = ${s.removeOrphanedFiles ? 1 : 0}; // ${f.comment}`);
      }
    }
  }
  return lines;
}

function buildRetryEntry(
  ctx: ConfigContext,
  target: "js" | "swift" | "kotlin" | "cpp" | "dart",
  indentSpaces = 2,
  genOpts: GenOpts = DEFAULT_GEN_OPTS,
): string | null {
  const r = resolveRetry(ctx);
  // In minimal mode we collapse the entire entry when nothing diverges
  // from the canonical defaults. In verbose mode we always render the
  // full block - every lane field, `// default`-annotated where the value
  // is untouched - so users can see the entire retry surface area on
  // every target (the C-ABI JSON doc stays comment-free to remain valid
  // JSON, but still lists every field).
  if (r.allDefault && !genOpts.verbose) return null;

  const { http, transport } = buildRetryLanes(r, genOpts.verbose);
  return renderRetryEntryFromLanes(http, transport, target, indentSpaces, "config");
}

// ─── Negative cache ─────────────────────────────────────────────────────────

type NegativeTarget = "js" | "swift" | "kotlin" | "cpp" | "dart";

interface NegativeCacheResolved {
  enabled: boolean;
  consult: boolean;
  remember: boolean;
  after: number;
  ttlSeconds: number;
  maxTtlSeconds: number;
  backoff: RetryBackoffKind;
  honorServerHeaders: boolean;
  transport: boolean;
  maxEntries: number;
  retainAfterExpirySeconds: number;
  perStatusExample: boolean;
}

function resolveNegativeCache(ctx: ConfigContext): NegativeCacheResolved {
  const { toggles: t, numbers: n, singleSelections: s } = ctx;
  const d = NEGATIVE_CACHE_DEFAULTS;
  return {
    enabled: t.negativeCacheEnabled ?? d.enabled,
    consult: t.negativeCacheConsult ?? d.consult,
    remember: t.negativeCacheRemember ?? d.remember,
    after: n.negativeCacheAfter ?? d.after,
    ttlSeconds: n.negativeCacheTtlSec ?? d.ttlSeconds,
    maxTtlSeconds: n.negativeCacheMaxTtlSec ?? d.maxTtlSeconds,
    backoff: (s.negativeCacheBackoff ?? d.backoff) as RetryBackoffKind,
    honorServerHeaders: t.negativeCacheHonorServerHeaders ?? d.honorServerHeaders,
    transport: t.negativeCacheTransport ?? d.transport,
    maxEntries: n.negativeCacheMaxEntries ?? d.maxEntries,
    retainAfterExpirySeconds: n.negativeCacheRetainSec ?? d.retainAfterExpirySeconds,
    perStatusExample: t.negativeCachePerStatusExample ?? false,
  };
}

interface NegativeField {
  key: string;
  value: string | number | boolean;
  comment?: string;
}

/**
 * Flatten the resolved policy into an ordered field list, emitting only what
 * diverges from the canonical defaults (or, verbose, everything with a
 * `// default` note on the untouched ones).
 *
 * `enabled` is always emitted, even when it equals its default: the whole
 * feature hinges on that one field, and a `negativeCache: {}` block with the
 * switch missing reads as if it were on.
 */
function buildNegativeCacheFields(r: NegativeCacheResolved, verbose: boolean): NegativeField[] {
  const d = NEGATIVE_CACHE_DEFAULTS;
  const out: NegativeField[] = [];
  const push = (key: string, value: string | number | boolean, def: unknown, comment?: string) => {
    const same = value === def;
    if (!verbose && same) return;
    out.push({ key, value, comment: same ? "default" : comment });
  };

  out.push({
    key: "enabled",
    value: r.enabled,
    comment: r.enabled ? undefined : "nothing happens until this is true",
  });
  push("consult", r.consult, d.consult, r.consult ? undefined : "rollout mode - record and log, suppress nothing");
  push("remember", r.remember, d.remember);
  // The three per-status overrides. 0 is the UI's "leave the recommended
  // per-status policy alone", so it is never emitted as a real value -
  // emitting `after: 0` would mean "suppress before any failure".
  if (r.after > 0) out.push({ key: "after", value: r.after, comment: "overrides EVERY status" });
  if (r.ttlSeconds > 0) out.push({ key: "ttlSeconds", value: r.ttlSeconds, comment: "overrides EVERY status" });
  if (r.maxTtlSeconds > 0) out.push({ key: "maxTtlSeconds", value: r.maxTtlSeconds, comment: "window ceiling as it doubles" });
  push("backoff", r.backoff, d.backoff);
  push("honorServerHeaders", r.honorServerHeaders, d.honorServerHeaders,
    r.honorServerHeaders ? undefined : "ignore Retry-After / Cache-Control on the error");
  push("transport", r.transport, d.transport,
    r.transport ? "remember offline/DNS too - a tunnel can poison the cache" : undefined);
  push("maxEntries", r.maxEntries, d.maxEntries);
  push("retainAfterExpirySeconds", r.retainAfterExpirySeconds, d.retainAfterExpirySeconds,
    r.retainAfterExpirySeconds === 0 ? "0 also resets the escalation" : undefined);
  return out;
}

/** Language-specific rendering of one example `perStatusCode` map. */
function renderNegativePerStatus(target: NegativeTarget, indent: string): string[] {
  const ex = NEGATIVE_PER_STATUS_EXAMPLE;
  const inner = indent + "  ";
  switch (target) {
    case "js":
      return [
        `${indent}// perStatusCode: {`,
        ...ex.map((e) => `${inner}//   ${e.code}: { ${e.fields.map(([k, v]) => `${k}: ${v}`).join(", ")} },  // ${e.comment}`),
        `${indent}// },`,
      ];
    case "swift":
      return [
        `${indent}// perStatusCode: [`,
        ...ex.map((e) => `${inner}//   ${e.code}: StatusNegativeCacheConfig(${e.fields.map(([k, v]) => `${k}: ${v}`).join(", ")}),  // ${e.comment}`),
        `${indent}// ]`,
      ];
    case "kotlin":
      return [
        `${indent}// perStatusCode = mapOf(`,
        ...ex.map((e) => `${inner}//   ${e.code} to StatusNegativeCacheConfig(${e.fields.map(([k, v]) => `${k} = ${v}`).join(", ")}),  // ${e.comment}`),
        `${indent}// ),`,
      ];
    case "dart":
      return [
        `${indent}// perStatusCode: const {`,
        ...ex.map((e) => `${inner}//   ${e.code}: StatusNegativeCacheConfig(${e.fields.map(([k, v]) => `${k}: ${v}`).join(", ")}),  // ${e.comment}`),
        `${indent}// },`,
      ];
    case "cpp":
      // The C ABI takes the policy as a raw JSON string, so comments are not
      // an option - the map is emitted for real and has to stay valid JSON.
      return [
        `${indent}"perStatusCode": {`,
        ...ex.map((e, i) =>
          `${inner}"${e.code}": { ${e.fields.map(([k, v]) => `"${k}": ${v}`).join(", ")} }${i < ex.length - 1 ? "," : ""}`),
        `${indent}}`,
      ];
  }
}

/**
 * Render the `negativeCache` config entry for one target, or `null` when the
 * feature is off and nothing would be shown.
 *
 * Emitted even in minimal mode once `enabled` is on, unlike `retry`: an
 * all-defaults retry block is genuinely redundant (the defaults are already
 * active), whereas an all-defaults negative cache block is the *entire*
 * feature - leaving it out would leave the feature off.
 */
function buildNegativeCacheEntry(
  ctx: ConfigContext,
  target: NegativeTarget,
  indentSpaces = 2,
  genOpts: GenOpts = DEFAULT_GEN_OPTS,
): string | null {
  const r = resolveNegativeCache(ctx);
  if (!r.enabled && !genOpts.verbose) return null;

  const fields = buildNegativeCacheFields(r, genOpts.verbose);
  const indent = " ".repeat(indentSpaces);
  const inner = indent + "  ";

  const bool = (v: boolean) => (target === "cpp" || target === "js" || target === "dart" ? String(v) : String(v));
  const val = (f: NegativeField): string => {
    if (typeof f.value === "boolean") return bool(f.value);
    if (typeof f.value === "number") return String(f.value);
    // Only `backoff` is a string, and every target spells the enum differently.
    switch (target) {
      case "js": return `'${f.value}'`;
      case "cpp": return `"${f.value}"`;
      case "swift": return `.${f.value}`;
      case "dart": return `RetryBackoff.${f.value}`;
      case "kotlin": return `RetryBackoff.${String(f.value).toUpperCase()}`;
    }
  };

  if (target === "cpp") {
    const rows = fields.map((f) => `${inner}"${f.key}": ${val(f)},`);
    if (r.perStatusExample) rows.push(...renderNegativePerStatus("cpp", inner));
    else if (rows.length) rows[rows.length - 1] = rows[rows.length - 1].replace(/,$/, "");
    return `${indent}cfg.negative_cache_json = R"({\n${rows.join("\n")}\n${indent}})";`;
  }

  const assign = target === "kotlin" ? " = " : ": ";
  // Swift rejects a trailing comma in an argument list, and the per-status
  // example after the last row is commented out, so it never earns one.
  const rows = fields.map((f, i) => {
    const tail = target === "swift" && i === fields.length - 1 ? "" : ",";
    return `${inner}${f.key}${assign}${val(f)}${tail}${f.comment ? `  // ${f.comment}` : ""}`;
  });
  if (r.perStatusExample) rows.push(...renderNegativePerStatus(target, inner));

  switch (target) {
    case "js":
      return `${indent}negativeCache: {\n${rows.join("\n")}\n${indent}},`;
    case "swift":
      return `${indent}negativeCache: NegativeCacheConfig(\n${rows.join("\n")}\n${indent})`;
    case "kotlin":
      return `${indent}negativeCache = NegativeCacheConfig(\n${rows.join("\n")}\n${indent}),`;
    case "dart":
      return `${indent}negativeCache: NegativeCacheConfig(\n${rows.join("\n")}\n${indent}),`;
  }
}

/**
 * Per-item negative cache override. The only knob worth exposing per request
 * is the escape hatch: `{ consult: false }` forces one request through an
 * active suppression window, which is what a "try again" button sends.
 * Everything else is a cache-level policy decision.
 */
function buildPerItemNegativeCacheEntry(
  ctx: ConfigContext,
  target: NegativeTarget,
  indentSpaces = 2,
): string | null {
  if (!ctx.toggles.perItemNegativeCacheBypass) return null;
  const indent = " ".repeat(indentSpaces);
  switch (target) {
    case "js":
      return `${indent}negativeCache: { consult: false }, // force through an active suppression window`;
    case "swift":
      return `${indent}negativeCache: NegativeCacheConfig(consult: false)`;
    case "kotlin":
      return `${indent}negativeCache = NegativeCacheConfig(consult = false),`;
    case "dart":
      return `${indent}negativeCache: NegativeCacheConfig(consult: false),`;
    case "cpp":
      return `${indent}opts.negative_cache_json = R"({ "consult": false })";`;
  }
}

/**
 * Render a two-lane `retry` config entry from prepared lane field lists.
 * Shared by the cache-level entry (`buildRetryEntry`) and the per-item
 * override (`buildPerItemRetryEntry`) - the shape is identical at both
 * levels on every binding. `cppReceiver` names the C-ABI struct variable
 * the `retry_config_json` doc is assigned to (`config` at the cache level,
 * `opts` per request).
 */
function renderRetryEntryFromLanes(
  http: RetryLaneField[],
  transport: RetryLaneField[],
  target: "js" | "swift" | "kotlin" | "cpp" | "dart",
  indentSpaces = 2,
  cppReceiver = "config",
  spellInheritedLanes = false,
): string | null {
  const indent = " ".repeat(indentSpaces);
  const inner = " ".repeat(indentSpaces + 2);
  const inner2 = " ".repeat(indentSpaces + 4);
  if (http.length === 0 && transport.length === 0) return null;
  const empty = { js: "undefined", swift: "nil", kotlin: "null", cpp: "null", dart: "null" }[target];
  const inheritedLane = (name: string, assign: string, comma: string) =>
    `${inner}${name}${assign}${empty}${comma} // inherits the cache-level lane`;

  // Per-target value renderers (backoff enum spelling differs).
  const renderValue = (f: RetryLaneField): string => {
    if (f.inherit) return empty;
    if (f.key !== "backoff") return String(f.value);
    const b = String(f.value);
    switch (target) {
      case "js": return `"${b}"`;
      case "swift": return `.${b}`;
      case "kotlin": return `RetryBackoff.${b.toUpperCase()}`;
      case "cpp": return `"${b}"`;
      case "dart": return `RetryBackoff.${b}`;
    }
  };

  const scalars = (fields: RetryLaneField[]) => fields.filter((f) => f.key !== "perStatusCode");
  const hasPerStatus = (fields: RetryLaneField[]) => fields.some((f) => f.key === "perStatusCode");

  if (target === "cpp") {
    // The C ABI takes retry config as a JSON string (mc_config_t.retry_config_json).
    // Commented-out rows are dropped - the raw string must stay valid JSON.
    const jsonLane = (fields: RetryLaneField[]): string[] => {
      const rows = scalars(fields).filter((f) => !f.inherit).map(
        (f) => `${inner2}"${f.key}": ${typeof f.value === "string" ? `"${f.value}"` : f.value},`,
      );
      if (hasPerStatus(fields)) {
        const inner3 = inner2 + "  ";
        const psRows = PER_STATUS_EXAMPLE.map(({ code, fields: fs }, i) =>
          `${inner3}"${code}": { ${fs.map(([k, v]) => `"${k}": ${v}`).join(", ")} }${i < PER_STATUS_EXAMPLE.length - 1 ? "," : ""}`);
        rows.push(`${inner2}"perStatusCode": {`, ...psRows, `${inner2}},`);
      }
      if (rows.length) rows[rows.length - 1] = rows[rows.length - 1].replace(/,$/, "");
      return rows;
    };
    const blocks: string[] = [];
    if (transport.length) blocks.push(`${inner}"transport": {\n${jsonLane(transport).join("\n")}\n${inner}}`);
    if (http.length) blocks.push(`${inner}"http": {\n${jsonLane(http).join("\n")}\n${inner}}`);
    return `${indent}${cppReceiver}.retry_config_json = R"({\n${blocks.join(",\n")}\n${indent}})";`;
  }

  if (target === "js") {
    const fmt = (f: RetryLaneField) =>
      `${inner2}${f.key}: ${renderValue(f)},${f.comment ? ` // ${f.comment}` : ""}`;
    const laneBody = (fields: RetryLaneField[]): string[] => {
      const rows = scalars(fields).map(fmt);
      if (hasPerStatus(fields)) rows.push(...renderPerStatusExample("js", inner2));
      return rows;
    };
    const blocks: string[] = [];
    if (transport.length) blocks.push(`${inner}transport: {\n${laneBody(transport).join("\n")}\n${inner}},`);
    else if (spellInheritedLanes) blocks.push(inheritedLane("transport", ": ", ","));
    if (http.length) blocks.push(`${inner}http: {\n${laneBody(http).join("\n")}\n${inner}},`);
    else if (spellInheritedLanes) blocks.push(inheritedLane("http", ": ", ","));
    return `${indent}retry: {\n${blocks.join("\n")}\n${indent}},`;
  }

  // Constructor-style targets: swift / kotlin / dart. Commas are placed
  // before any trailing `// comment` so annotated verbose lines stay valid.
  const ctorLane = (fields: RetryLaneField[], fmt: (f: RetryLaneField) => string): string => {
    const sc = scalars(fields);
    const withPs = hasPerStatus(fields);
    const rows = sc.map((f, i) => {
      const comma = i < sc.length - 1 || withPs ? "," : "";
      return `${fmt(f)}${comma}${f.comment ? ` // ${f.comment}` : ""}`;
    });
    if (withPs) {
      const psLines = renderPerStatusExample(target, inner2);
      rows.push(psLines.join("\n"));
    }
    return rows.join("\n");
  };

  if (target === "swift") {
    const fmt = (f: RetryLaneField) => `${inner2}${f.key}: ${renderValue(f)}`;
    return ctorEntry("retry: RetryConfig(", "transport: TransportRetryConfig(", "http: HttpRetryConfig(", fmt, ": ");
  }

  if (target === "kotlin") {
    const fmt = (f: RetryLaneField) => {
      const suffix = !f.inherit && (f.key === "backoffDelayMs" || f.key === "maxBackoffDelayMs" || f.key === "reconnectWaitMs") ? "L" : "";
      return `${inner2}${f.key} = ${renderValue(f)}${suffix}`;
    };
    return ctorEntry("retry = RetryConfig(", "transport = TransportRetryConfig(", "http = HttpRetryConfig(", fmt, " = ");
  }

  // dart
  const fmt = (f: RetryLaneField) => `${inner2}${f.key}: ${renderValue(f)}`;
  return ctorEntry("retry: RetryConfig(", "transport: TransportRetryConfig(", "http: HttpRetryConfig(", fmt, ": ");

  function ctorEntry(open: string, transportOpen: string, httpOpen: string, fmt: (f: RetryLaneField) => string, assign: string): string {
    // Each block carries its own comma: an inherited lane's comment has to
    // come after it, and Swift rejects one after the last argument.
    const blocks: string[] = [];
    if (transport.length) blocks.push(`${inner}${transportOpen}\n${ctorLane(transport, fmt)}\n${inner})`);
    else if (spellInheritedLanes) blocks.push(inheritedLane("transport", assign, ""));
    if (http.length) blocks.push(`${inner}${httpOpen}\n${ctorLane(http, fmt)}\n${inner})`);
    else if (spellInheritedLanes) blocks.push(inheritedLane("http", assign, ""));
    const withCommas = blocks.map((b, i) =>
      i === blocks.length - 1 ? b : b.replace(/( \/\/ inherits the cache-level lane)?$/, (_m, c?: string) => `,${c ?? ""}`));
    return `${indent}${open}\n${withCommas.join("\n")}\n${indent})`;
  }
}

// ─── Per-item retry override ─────────────────────────────────────────────────
//
// Every binding's GetOptions carries a `retry` of the same two-lane shape as
// the cache level. Fields merge per-lane, per-field onto the cache-level
// values, so the configurator models each lane as inherit (default - emit
// nothing) or override (emit `enabled` plus whatever fields the user moved
// off the canonical defaults).

interface PerItemRetryResolved {
  httpOverride: boolean;
  transportOverride: boolean;
  http: HttpLaneResolved;
  transport: TransportLaneResolved;
}

function resolvePerItemRetry(ctx: ConfigContext): PerItemRetryResolved {
  const { toggles: t, numbers: n, singleSelections: s } = ctx;
  return {
    httpOverride: (s.perItemHttpRetryMode ?? "inherit") === "override",
    transportOverride: (s.perItemTransportRetryMode ?? "inherit") === "override",
    http: {
      enabled: t.perItemHttpRetryEnabled ?? HTTP_RETRY_DEFAULTS.enabled,
      maxRetries: n.perItemHttpMaxRetries ?? HTTP_RETRY_DEFAULTS.maxRetries,
      backoff: (s.perItemHttpBackoff ?? HTTP_RETRY_DEFAULTS.backoff) as RetryBackoffKind,
      backoffDelayMs: n.perItemHttpBackoffDelayMs ?? HTTP_RETRY_DEFAULTS.backoffDelayMs,
      maxBackoffDelayMs: n.perItemHttpMaxBackoffDelayMs ?? HTTP_RETRY_DEFAULTS.maxBackoffDelayMs,
      backoffJitter: n.perItemHttpBackoffJitter ?? HTTP_RETRY_DEFAULTS.backoffJitter,
      perStatusExample: t.perItemHttpPerStatusExample ?? false,
    },
    transport: {
      enabled: t.perItemTransportRetryEnabled ?? TRANSPORT_RETRY_DEFAULTS.enabled,
      maxRetries: n.perItemTransportMaxRetries ?? TRANSPORT_RETRY_DEFAULTS.maxRetries,
      waitForReconnect: t.perItemTransportWaitForReconnect ?? TRANSPORT_RETRY_DEFAULTS.waitForReconnect,
      reconnectWaitSec: n.perItemTransportReconnectWaitSec ?? TRANSPORT_RETRY_DEFAULTS.reconnectWaitSec,
      backoff: (s.perItemTransportBackoff ?? TRANSPORT_RETRY_DEFAULTS.backoff) as RetryBackoffKind,
      backoffDelayMs: n.perItemTransportBackoffDelayMs ?? TRANSPORT_RETRY_DEFAULTS.backoffDelayMs,
      maxBackoffDelayMs: n.perItemTransportMaxBackoffDelayMs ?? TRANSPORT_RETRY_DEFAULTS.maxBackoffDelayMs,
      backoffJitter: n.perItemTransportBackoffJitter ?? TRANSPORT_RETRY_DEFAULTS.backoffJitter,
    },
  };
}

/**
 * Per-item lane fields: an overridden lane always emits `enabled` (it is
 * the lane's identity switch - e.g. "disable HTTP retries for just this
 * request" needs an explicit `enabled: false` even though that matches the
 * canonical default), plus every other field the user moved off the
 * canonical defaults. Inherited lanes emit nothing.
 *
 * In verbose mode, untouched fields of an overridden lane are passed empty:
 * their default value would pin the field on this request instead of
 * inheriting the cache-level one per-field.
 */
function buildPerItemRetryLanes(r: PerItemRetryResolved, verbose = false): {
  http: RetryLaneField[];
  transport: RetryLaneField[];
} {
  const http: RetryLaneField[] = [];
  const transport: RetryLaneField[] = [];

  const pushDiff = (
    lane: RetryLaneField[],
    key: string,
    value: string | number | boolean,
    def: string | number | boolean,
    comment?: string,
  ) => {
    if (value !== def) lane.push({ key, value, comment });
    else if (verbose) lane.push({ key, value: def, inherit: true, comment: "default - inherits the cache-level value" });
  };

  if (r.httpOverride) {
    http.push({
      key: "enabled",
      value: r.http.enabled,
      comment: r.http.enabled ? "this request retries 408/429/5xx" : "no HTTP retries for this request",
    });
    if (r.http.enabled) {
      pushDiff(http, "maxRetries", r.http.maxRetries, HTTP_RETRY_DEFAULTS.maxRetries);
      pushDiff(http, "backoff", r.http.backoff, HTTP_RETRY_DEFAULTS.backoff);
      pushDiff(http, "backoffDelayMs", r.http.backoffDelayMs, HTTP_RETRY_DEFAULTS.backoffDelayMs);
      pushDiff(http, "maxBackoffDelayMs", r.http.maxBackoffDelayMs, HTTP_RETRY_DEFAULTS.maxBackoffDelayMs);
      pushDiff(http, "backoffJitter", r.http.backoffJitter, HTTP_RETRY_DEFAULTS.backoffJitter);
      if (r.http.perStatusExample) http.push({ key: "perStatusCode", value: "example" });
    }
  }

  if (r.transportOverride) {
    transport.push({
      key: "enabled",
      value: r.transport.enabled,
      comment: r.transport.enabled ? undefined : "give up immediately on connectivity failures",
    });
    if (r.transport.enabled) {
      pushDiff(transport, "maxRetries", r.transport.maxRetries, TRANSPORT_RETRY_DEFAULTS.maxRetries,
        r.transport.maxRetries < 0 ? "unbounded" : undefined);
      pushDiff(transport, "waitForReconnect", r.transport.waitForReconnect, TRANSPORT_RETRY_DEFAULTS.waitForReconnect);
      if (r.transport.reconnectWaitSec !== TRANSPORT_RETRY_DEFAULTS.reconnectWaitSec) {
        const ms = reconnectMs(r.transport.reconnectWaitSec);
        transport.push({ key: "reconnectWaitMs", value: ms, comment: ms < 0 ? "wait forever for the network" : `${r.transport.reconnectWaitSec}s` });
      } else if (verbose) {
        transport.push({ key: "reconnectWaitMs", value: -1, inherit: true, comment: "default - inherits the cache-level value" });
      }
      pushDiff(transport, "backoff", r.transport.backoff, TRANSPORT_RETRY_DEFAULTS.backoff);
      pushDiff(transport, "backoffDelayMs", r.transport.backoffDelayMs, TRANSPORT_RETRY_DEFAULTS.backoffDelayMs);
      pushDiff(transport, "maxBackoffDelayMs", r.transport.maxBackoffDelayMs, TRANSPORT_RETRY_DEFAULTS.maxBackoffDelayMs);
      pushDiff(transport, "backoffJitter", r.transport.backoffJitter, TRANSPORT_RETRY_DEFAULTS.backoffJitter);
    }
  }

  return { http, transport };
}

/**
 * The per-item `retry` entry for the chosen target language, or `null`
 * when both lanes inherit. Same rendering as the cache-level entry; on
 * the C ABI the JSON doc is assigned to `opts.retry_config_json`.
 */
function buildPerItemRetryEntry(
  ctx: ConfigContext,
  target: "js" | "swift" | "kotlin" | "cpp" | "dart",
  indentSpaces = 2,
  verbose = false,
): string | null {
  const r = resolvePerItemRetry(ctx);
  if (!r.httpOverride && !r.transportOverride) return null;
  const { http, transport } = buildPerItemRetryLanes(r, verbose);
  return renderRetryEntryFromLanes(http, transport, target, indentSpaces, "opts", verbose);
}

/**
 * Canonical defaults for {@link DecayEvictionPolicy}, mirrored from
 * `js/core/src/eviction-policy.ts`. When all three values
 * are at the canonical default the decay block is "silent" in minimal
 * mode - the runtime would have picked the same policy anyway.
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

/**
 * A half-life in days as milliseconds, written the same way on every
 * platform: `14 * 24 * 60 * 60 * 1000`. Digit separators would not do -
 * Dart below 3.6 has none, and C++ spells them `'`.
 */
function halfLifeMsExpr(days: number, lang: ByteLang): string {
  const suffix = lang === "kotlin" ? "L" : lang === "c" ? "LL" : "";
  return Number.isInteger(days)
    ? `${days}${suffix} * 24 * 60 * 60 * 1000`
    : `${Math.round(days * 86_400_000)}${suffix}`;
}

/**
 * A tuned decay policy for the C++ core - half-life plus the two weights -
 * or null when decay is not the policy or sits at its defaults.
 */
function nativeDecayTuning(ctx: ConfigContext, eviction: string, lang: ByteLang) {
  if (eviction !== "decay" || isDecayAtDefault(ctx)) return null;
  const days = ctx.numbers.decayHalfLife ?? DECAY_DEFAULT_HALFLIFE_DAYS;
  const double = (n: number) => (lang === "kotlin" && Number.isInteger(n) ? `${n}.0` : String(n));
  return {
    days,
    halfLifeMs: halfLifeMsExpr(days, lang),
    sizeWeight: double(ctx.numbers.decaySizeWeight ?? DECAY_DEFAULT_SIZE_WEIGHT),
    ageWeight: double(ctx.numbers.decayAgeWeight ?? DECAY_DEFAULT_AGE_WEIGHT),
  };
}

/**
 * The value a JS-core default with no config entry of its own stands for,
 * for the full output: the storage adapter's companion index, and fetch.
 */
function jsDefaultEntry(
  sectionId: string,
  ctx: ConfigContext,
): { entry: string; note: string; importLine?: string } | null {
  if (sectionId === "http") return { entry: "request: fetch", note: "the global fetch" };
  if (sectionId !== "index") return null;
  return jsCompanionIndex(ctx.singleSelections.storage ?? "cache-api");
}

/**
 * The index a JS-core storage adapter pairs itself with when `indexStorage`
 * is left out. Spelled out only for the web stores: the memory store's
 * companion is the adapter's own memoised one, which a fresh instance is not.
 */
function jsCompanionIndex(storageId: string): { entry: string; note: string; importLine?: string } {
  const companions: Record<string, { entry: string; importLine: string }> = {
    "cache-api": { entry: "indexStorage: new CacheApiIndexAdapter()", importLine: 'import { CacheApiIndexAdapter } from "media-cache/web";' },
    indexeddb: { entry: 'indexStorage: new IndexedDBIndexAdapter({ dbName: "my-cache-index" })', importLine: 'import { IndexedDBIndexAdapter } from "media-cache/web";' },
    opfs: { entry: "indexStorage: new OPFSIndexAdapter()", importLine: 'import { OPFSIndexAdapter } from "media-cache/web";' },
  };
  const companion = companions[storageId];
  return companion
    ? { ...companion, note: "the storage adapter's companion index, in its own store" }
    : { entry: "indexStorage: undefined", note: "the storage adapter's companion index, where it has one" };
}

/**
 * The Service Worker file. A page that keeps its bytes outside the Cache API
 * hands the worker the same adapter - otherwise the worker finds nothing to
 * serve and every request falls through to the network.
 */
function swHandlerFile(storageId: string | undefined, cacheApiNote: string, verbose: boolean): string {
  const choice = JS_FEATURES.find((s) => s.id === "storage")?.choices.find((c) => c.id === storageId);
  const entry = storageId !== "cache-api" && typeof choice?.configEntry === "string" ? choice.configEntry : null;
  const adapterImport = entry && storageId !== "custom-storage" ? choice?.importLine : undefined;
  const storageLine = !entry
    ? []
    : storageId === "custom-storage"
      ? [`  ${entry}, // the page's adapter - import it into the worker too`]
      : [`  ${entry}, // the page's adapter, so the worker reads the same bytes`];
  const bucketLine = verbose && !entry ? [`  cacheName: "mediacache", // default - ${cacheApiNote}`] : [];
  const configLines = [...bucketLine, ...storageLine];
  return [
    'import { createMediaCacheSWHandler } from "media-cache/sw";',
    ...(adapterImport ? [adapterImport] : []),
    "",
    ...(configLines.length
      ? ["const handler = createMediaCacheSWHandler({", ...configLines, "});"]
      : ["const handler = createMediaCacheSWHandler();"]),
    "",
    'self.addEventListener("fetch", handler);',
    'self.addEventListener("install", () => self.skipWaiting());',
    'self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));',
  ].join("\n");
}

/**
 * The eviction entry for a hybrid stack's JS-core factory, as a policy
 * object: the type string the native factories take cannot carry decay
 * tuning. `policy` is the class to import from `media-cache`, if any.
 */
function jsCoreEvictionEntry(
  ctx: ConfigContext,
  eviction: string,
  indent: string,
  verbose: boolean,
): { lines: string[]; policy: string | null } {
  if (eviction === "custom" || eviction === "custom-eviction") {
    return { lines: [`${indent}evictionPolicy: new MyEvictionPolicy(), // your EvictionPolicy implementation`], policy: null };
  }
  if (eviction === "lru" || eviction === "lfu") {
    const policy = eviction === "lru" ? "LRUEvictionPolicy" : "LFUEvictionPolicy";
    return { lines: [`${indent}evictionPolicy: new ${policy}(),`], policy };
  }
  if (!isDecayAtDefault(ctx)) {
    // buildDecayConfigEntry is laid out for a two-space config; shift it to this one.
    const entry = buildDecayConfigEntry(ctx).split("\n").map((l, i) => (i === 0 ? indent + l : indent + l.slice(2)));
    entry[entry.length - 1] += ",";
    return { lines: entry, policy: "DecayEvictionPolicy" };
  }
  return verbose
    ? { lines: [`${indent}evictionPolicy: new DecayEvictionPolicy(), // default`], policy: "DecayEvictionPolicy" }
    : { lines: [], policy: null };
}

function buildDecayConfigEntry(ctx: ConfigContext): string {
  const halfLifeDays = ctx.numbers.decayHalfLife ?? DECAY_DEFAULT_HALFLIFE_DAYS;
  const sizeWeight = ctx.numbers.decaySizeWeight ?? DECAY_DEFAULT_SIZE_WEIGHT;
  const ageWeight = ctx.numbers.decayAgeWeight ?? DECAY_DEFAULT_AGE_WEIGHT;
  return `evictionPolicy: new DecayEvictionPolicy({
    decayHalfLifeMs: ${halfLifeMsExpr(halfLifeDays, "js")}, // ${halfLifeDays} day${halfLifeDays === 1 ? "" : "s"}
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

/**
 * Selected C++-core index adapter, or null for the default flat-file index.
 * `"sqlite"` refers to the bundled example adapter; a custom one is whatever
 * name the app registered via `registerIndexAdapterFactory()`.
 */
function resolveNativeIndexType(ctx: ConfigContext): { type: string; comment: string } | null {
  const sel = ctx.singleSelections["native-index"] ?? "same";
  if (sel === "sqlite-index") {
    return { type: "sqlite", comment: "bundled example - compile sqlite_adapters_example.cpp into your app" };
  }
  if (sel === "custom-native-index") {
    return { type: "my-index", comment: "registered via registerIndexAdapterFactory() in your app's C++" };
  }
  return null;
}

export function generateCode(ctx: ConfigContext, opts: GenOpts = DEFAULT_GEN_OPTS): GeneratedCode {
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
  const imports: string[] = ['import { MediaCache } from "media-cache";'];
  const configLines: string[] = [];
  const setupLines: string[] = [];
  const interfaces: string[] = [];
  const definitions: string[] = [];

  for (const section of JS_FEATURES) {
    // Honour per-section visibility gates (e.g. State Management hides
    // the picker when its opt-in switch is off).
    if (section.showWhen && !section.showWhen(ctx)) continue;
    if (section.mode === "one") {
      const sel = ctx.singleSelections[section.id];
      const choice = section.choices.find((c) => c.id === sel);
      if (!choice) continue;
      // A choice hidden or disabled for this stack (e.g. an RN adapter on a
      // web build, or Memory with the SW on) must never reach the generated
      // code - fall back to the runtime default by emitting nothing.
      if (choice.showWhen && !choice.showWhen(ctx)) continue;
      if (choice.disabledWhen && choice.disabledWhen(ctx)) continue;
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
        const entry =
          typeof choice.configEntry === "function"
            ? choice.configEntry(ctx)
            : choice.configEntry;
        configLines.push(
          `  ${entry},${opts.verbose && isDefault ? " // default" : ""}`,
        );
      } else if (!choice.configEntry && opts.verbose) {
        // A default with no config entry of its own still gets spelled out
        // in the full output, as the value the runtime would pick.
        const spelled = jsDefaultEntry(section.id, ctx);
        if (spelled) {
          if (spelled.importLine) imports.push(spelled.importLine);
          configLines.push(`  ${spelled.entry}, // default - ${spelled.note}`);
        }
      }
      if (choice.setupCode) setupLines.push(choice.setupCode);
      if (choice.interfaceCode) interfaces.push(choice.interfaceCode);
      if (choice.definitionCode) definitions.push(choice.definitionCode);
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
  const perItemStrategies = jsStrategiesEntry(ctx, strategyType(ctx.singleSelections.strategy ?? "cache-first"), "  ");
  if (perItemStrategies.length > 0) {
    imports.push(JS_CUSTOM_STRATEGY_IMPORT);
    configLines.push(...perItemStrategies);
    interfaces.push(JS_CUSTOM_STRATEGY_CODE);
  }

  const fw = ctx.platform;
  // Provider import - frameworks with a provider always wrap the app in it,
  // so the import is unconditional (hooks and components resolve the cache
  // from context). Hook imports for the selected hooks are merged in below.
  const providerImports: Record<string, string> = {
    react: 'import { CacheProvider } from "media-cache/react";',
    preact: 'import { MediaCacheProvider } from "media-cache/preact";',
    vue: 'import { createCachePlugin } from "media-cache/vue";',
    solid: 'import { CacheProvider } from "media-cache/solid";',
    angular: 'import { MediaCacheService, MEDIA_CACHE_TOKEN } from "media-cache/angular";',
  };
  if (providerImports[fw]) imports.push(providerImports[fw]);
  const hooksOn = ctx.toggles.hooksEnabled === true;
  if (hooksOn) {
    for (const h of selectedHooks(ctx)) {
      if (h.importLine) imports.push(h.importLine);
    }
  }
  if (customLoggerOn(ctx)) {
    imports.push('import pino from "pino";');
    pkgs.add("pino");
  }
  const mergedImports = mergeImportLines(imports);
  imports.length = 0;
  imports.push(...mergedImports);
  if (fw === "preact") pkgs.add("preact");

  const name = getText(ctx, "name");
  if (name) {
    configLines.unshift(`  name: ${JSON.stringify(name)},`);
  } else if (opts.verbose) {
    // `name` is only needed when several caches share a single
    // StorageAdapter and need to namespace their keys. Default: omitted.
    configLines.unshift(`  name: "mediacache", // default - only needs changing when several caches share a StorageAdapter`);
  }
  // No `basePath` line at all: unlike every native surface, `MediaCacheConfig`
  // has no path field, because the JS core never touches a filesystem itself -
  // the directory is the storage adapter's business, so on Node the Base path
  // field flows into `FilesystemStorageAdapter({ directory })` instead. The
  // input is hidden (see `basePathApplies`) wherever that has nowhere to go.

  const layout = ctx.singleSelections.layout ?? "mirror";
  emitOpt(configLines, opts, layout, "mirror", `  layout: "${layout}",`);
  const cacheNaming = ctx.singleSelections.defaultNaming ?? "original";
  emitOpt(configLines, opts, cacheNaming, "original", `  naming: "${cacheNaming}",`);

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
  const cacheTtl = resolveCacheTtl(ctx);
  if (cacheTtl.kind === "days") {
    configLines.push(`  ttl: ${cacheTtl.days} * 86_400, // ${ttlDayComment(cacheTtl.days)} in seconds`);
  } else if (cacheTtl.kind === "immediate") {
    configLines.push(`  ttl: 0, // expire immediately - every read revalidates`);
  } else if (opts.verbose) {
    configLines.push(`  ttl: null, // not specified - Cache-Control / Expires decide`);
  }
  // `cleanupIntervalMs` defaults to 60 min (3_600_000 ms) - aligned with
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
  if (!(ctx.toggles.staleIfError ?? true)) {
    configLines.push(`  staleIfError: false, // never serve expired bytes - even as an offline fallback`);
  } else if (opts.verbose) {
    configLines.push(`  staleIfError: true, // default - serve expired bytes as a last resort after a failed fetch (or a number of seconds past expiry)`);
  }
  configLines.push(...buildMaxInMemoryBodyEntry(ctx, "js", "cache", 2, opts.verbose));
  emitOpt(
    configLines,
    opts,
    logLevelOf(ctx),
    DEFAULT_LOG_LEVEL,
    `  logLevel: "${logLevelOf(ctx)}",`,
  );
  if (customLoggerOn(ctx)) {
    configLines.push(`  logger: myLogger,`);
  } else if (opts.verbose) {
    imports.push('import { consoleLogger } from "media-cache";');
    configLines.push(`  logger: consoleLogger, // default`);
  }
  // No forwardTrace on the web: there is no bridge for trace records to cross.
  if (!redactUrlsOn(ctx)) {
    configLines.push(`  redactUrls: false, // logs full URLs - signed URLs included`);
  } else if (opts.verbose) {
    configLines.push(`  redactUrls: true, // default - strip query strings and credentials from logged URLs`);
  }

  const cacheCredentials = cacheCredentialsOf(ctx);
  if (cacheCredentials !== DEFAULT_CACHE_CREDENTIALS) {
    if (cacheCredentials === "include" && opts.verbose) {
      configLines.push(
        `  // Cross-origin cookies need the origin's cooperation: Access-Control-Allow-Credentials`,
        `  // plus a specific Allow-Origin - a wildcard is rejected for credentialed requests.`,
      );
    }
    configLines.push(
      `  credentials: "${cacheCredentials}", // ${CACHE_CREDENTIALS_NOTES[cacheCredentials]}`,
    );
  } else if (opts.verbose) {
    configLines.push(
      `  credentials: undefined, // default - fetch decides; "include" sends cookies cross-origin`,
    );
  }

  if (cacheResolverOn(ctx)) {
    configLines.push(
      `  // Signed URLs: get()/stream() take a STABLE CACHE KEY - the resolver`,
      `  // asks your backend for a short-lived download URL. Resolved once per`,
      `  // key, re-resolved only on expiry or 403 - never once per byte range.`,
      `  resolveSignedUrl: async (cacheKey) => {`,
      `    const res = await fetch("/api/signed-url?key=" + encodeURIComponent(cacheKey));`,
      `    return await res.json(); // { url, expiresAt? }`,
      `  },`,
    );
  } else if (opts.verbose) {
    configLines.push(`  resolveSignedUrl: undefined, // default off - (cacheKey) => ({ url, expiresAt }) for content behind signed URLs`);
  }

  const retryEntry = buildRetryEntry(ctx, "js", 2, opts);
  if (retryEntry) configLines.push(retryEntry);
  configLines.push(...buildTimeoutsEntry(ctx, "js", "cache", 2, opts.verbose));

  const negEntry = buildNegativeCacheEntry(ctx, "js", 2, opts);
  if (negEntry) configLines.push(negEntry);

  configLines.push(...buildIndexTuningEntry(ctx, "js", 2, opts));

  // proactiveSweep / idleCacheDecay are C++-core-only (background
  // scheduling). This generator only serves web-only stacks, where those
  // toggles are disabled - nothing to emit for them.

  // The same three knobs the native cores take. Only the ones the user
  // actually chose are emitted: leaving a mode out is what lets the core
  // promote storage to chunks when chunk eviction is asked for.
  {
    const vc = resolveVideoShape(ctx);
    if (vc.on) {
      if (vc.storage !== "auto") configLines.push(`  videoStorageMode: "${vc.storage}",`);
      if (vc.eviction !== "auto") configLines.push(`  videoEvictionMode: "${vc.eviction}",`);
      configLines.push(
        `  chunkSizeBytes: ${Math.round(vc.chunkMb * 1024 * 1024)}, // ${videoShapeNote(vc)}`,
      );
    } else if (opts.verbose) {
      configLines.push(
        `  videoStorageMode: undefined, // default - one whole file per video`,
        `  videoEvictionMode: undefined, // default - evicted as one unit`,
        `  chunkSizeBytes: 4 * 1024 * 1024, // default - only read once a mode is "chunk"`,
      );
    }
  }

  if (ctx.toggles.memoryReadCache) {
    const memMb = ctx.numbers.memoryReadCacheMB ?? 50;
    configLines.push(
      memMb === 50
        ? `  memoryReadCache: true, // RAM LRU over the storage adapter (default budget 50 MB)`
        : `  memoryReadCache: { maxBytes: ${memMb} * 1024 * 1024 },`,
    );
  } else if (opts.verbose) {
    configLines.push(`  memoryReadCache: false, // default - true | { maxBytes } opts into a RAM LRU over storage`);
  }
  if (cachePluginsOn(ctx)) {
    imports.push(JS_PLUGIN_IMPORT);
    configLines.push(`  plugins: [keepAvatars],`);
  } else if (opts.verbose) {
    configLines.push(`  plugins: [], // default - MediaCachePlugin objects: encrypt / sign / rewrite keys / veto evictions`);
  }

  const install = `npm install ${[...pkgs].join(" ")}`;

  // When every option is at its default, collapse to the bare call -
  // matches what users actually write at the top of a fresh project.
  // Everything the config refers to is declared before the create call - a
  // top-level class or const is unusable until its declaration has run.
  const loggerDef = [
    ...(customLoggerOn(ctx) ? ["", ...LOGGER_EXAMPLE.js] : []),
    ...(cachePluginsOn(ctx) ? ["", ...JS_PLUGIN_EXAMPLE] : []),
    ...definitions.flatMap((d) => ["", d]),
    ...(interfaces.length > 0
      ? ["", "// \u2500\u2500 Custom Implementations \u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500", ...interfaces.flatMap((i) => ["", i])]
      : []),
  ];
  const allImports = mergeImportLines(imports);
  const initLines = configLines.length === 0
    ? [...allImports, ...loggerDef, "", "const cache = MediaCache.create();"]
    : [...allImports, ...loggerDef, "", "const cache = MediaCache.create({", ...configLines, "});"];
  if (setupLines.length > 0) {
    initLines.push("", ...setupLines);
  }

  let sw: string | undefined;
  if (ctx.toggles.serviceWorker) {
    initLines.push(
      "",
      "// Register the Service Worker - cached bytes are then served straight to",
      "// the browser's decoders at the ORIGINAL URL (no blob URLs, no memory pinning).",
      'import { registerMediaCacheSW } from "media-cache/sw-register";',
      'await registerMediaCacheSW("/media-cache-sw.js", { waitForControl: true });',
    );
    sw = swHandlerFile(ctx.singleSelections.storage, "must match the CacheApiStorageAdapter bucket", opts.verbose);
  }

  // Provider wiring - frameworks with a provider always wrap the app in it
  // so hooks / components / services resolve the cache from context.
  const providerBlocks: Record<string, string[]> = {
    react: [
      "// Wrap your app once at the root - hooks and components resolve the",
      "// cache from the nearest <CacheProvider>.",
      'createRoot(document.getElementById("root")).render(',
      "  <CacheProvider value={cache}>",
      "    <App />",
      "  </CacheProvider>,",
      ");",
    ],
    preact: [
      "// Wrap your app once at the root - components and HOCs resolve the cache",
      "// from the nearest <MediaCacheProvider>. (The bare hooks also accept the",
      "// cache instance directly as their first argument.)",
      "render(",
      "  <MediaCacheProvider value={cache}>",
      "    <App />",
      "  </MediaCacheProvider>,",
      '  document.getElementById("app"),',
      ");",
    ],
    vue: [
      "// Install the cache plugin once at the root - composables resolve it",
      "// via useMediaCache() / the injected context.",
      "const app = createApp(App);",
      "app.use(createCachePlugin(cache));",
      'app.mount("#app");',
    ],
    solid: [
      "// Wrap your app once at the root - primitives resolve the cache from",
      "// the nearest <CacheProvider>.",
      "render(",
      "  () => (",
      "    <CacheProvider value={cache}>",
      "      <App />",
      "    </CacheProvider>",
      "  ),",
      '  document.getElementById("root"),',
      ");",
    ],
    svelte: [
      "// Svelte has no provider component - the store factories take the cache",
      "// instance directly. Export it from this module and import it anywhere:",
      "export { cache };",
    ],
    angular: [
      "// Provide the SAME instance app-wide - components inject MediaCacheService",
      "// (Observables) or the raw cache via MEDIA_CACHE_TOKEN:",
      "bootstrapApplication(AppComponent, {",
      "  providers: [",
      "    { provide: MEDIA_CACHE_TOKEN, useValue: cache },",
      "    { provide: MediaCacheService, useFactory: () => new MediaCacheService(cache) },",
      "  ],",
      "});",
      "// (Or create + provide in one step: providers: [provideMediaCache({ ...config })])",
    ],
  };
  if (providerBlocks[fw]) {
    initLines.push("", ...providerBlocks[fw]);
  }

  const init = initLines.join("\n");

  const usage = generateJsUsageCode(ctx, opts);
  const perItem = generatePerItemCode(ctx, opts);

  return { install, init, usage, perItem, sw };
}

/**
 * Imperative image/file usage via the Handle API. Reflects the Service
 * Worker toggle: without a SW, `result.src` is a blob URL the caller must
 * `release()`; with a SW it's the original URL and there is nothing to free.
 */
function jsImageUsage(ctx: ConfigContext, verbose: boolean): string {
  const sw = ctx.toggles.serviceWorker === true;
  const resolver = cacheResolverOn(ctx);
  const lines = [
    `// Image / file \u2014 get() returns a Handle (thenable + live state).`,
    resolver
      ? `const handle = cache.get("${SIGNED_KEY_EXAMPLE}"); // stable cache key - resolveSignedUrl mints the URL`
      : `const handle = cache.get("https://cdn.example.com/hero.jpg");`,
    `const result = await handle;      // \u2190 Handle is thenable`,
    `imgEl.src = result.src;           // ${sw ? "original URL - the SW serves it from cache" : "blob URL (no Service Worker)"}`,
    `console.log(result.fromCache);    // true on subsequent calls`,
  ];
  if (verbose) {
    lines.push(
      ``,
      `// Live state on the handle (drives all the framework hooks):`,
      `// handle.status ("idle" | "loading" | "ready" | "error"), handle.loading,`,
      `// handle.error, handle.entry (size/mime/ttl metadata), handle.src`,
      `handle.on("downloadProgress", (e) => {`,
      `  console.log(\`\${e.percent}% - \${e.bytesReceived}/\${e.totalBytes} bytes\`);`,
      `}, { everyMs: 100 });`,
    );
  }
  if (sw) {
    lines.push(
      ``,
      `// A Service Worker controls the page: src is the original URL`,
      `// (intercepted + served from cache) - no blob URLs, nothing to release.`,
    );
  } else {
    lines.push(
      ``,
      `// No Service Worker: the blob URL pins the cached bytes in memory.`,
      `// Release it once the element no longer needs the src:`,
      `handle.release();`,
    );
  }
  return lines.join("\n");
}

/** StreamOptions block shared by the video usage snippets. */
function jsStreamOptions(ctx: ConfigContext, verbose: boolean, indent = "  "): string {
  const v = resolveVideoNumbers(ctx);
  const vc = resolveVideoShape(ctx);
  // The per-stream form of the cache-level knob. Only worth a line when it
  // says something the cache-level setting does not already say.
  const granularityLine =
    vc.on && vc.eviction !== "auto"
      ? `${indent}videoEvictionMode: "${vc.eviction}",${vc.eviction === "chunk" ? "  // reclaim this video chunk-by-chunk" : "   // evict this video as one unit"}`
      : verbose
        ? `${indent}videoEvictionMode: undefined,  // default - the cache-level setting ("chunk" reclaims chunk-by-chunk)`
        : undefined;
  if (!verbose) {
    const lines = [
      `${indent}mimeType: 'video/mp4; codecs="avc1.42E01E,mp4a.40.2"', // required for MSE`,
      `${indent}prefetchSeconds: ${v.prefetch},             // warm the head`,
    ];
    if (!v.fetchAheadAtDefault) {
      lines.push(`${indent}fetchAheadSeconds: ${v.fetchAhead},          // sliding window ahead of the playhead`);
    }
    if (granularityLine) lines.push(granularityLine);
    return lines.join("\n");
  }
  return [
    `${indent}mimeType: 'video/mp4; codecs="avc1.42E01E,mp4a.40.2"', // required for MSE (ignored under SW)`,
    `${indent}prefetchSeconds: ${v.prefetch},             // one-shot head warm, in seconds`,
    `${indent}prefetchBytes: undefined,       // default - a byte-based head warm wins over prefetchSeconds`,
    `${indent}fetchAheadSeconds: ${v.fetchAhead},          // ${v.fetchAheadAtDefault ? "default - " : ""}sliding window ahead of the playhead`,
    `${indent}downloadMode: "progressive",    // default - "full" downloads everything up front`,
    ...(granularityLine ? [granularityLine] : []),
    `${indent}bitrate: undefined,             // default - HLS/DASH only: "2500k" caps ABR + picks the warmed rendition`,
    `${indent}format: undefined,              // default - HLS/DASH only: sniffed from .m3u8/.mpd`,
  ].join("\n");
}

/**
 * Framework-specific video streaming usage, appended to every JS usage
 * snippet: streaming (wraps cache.stream()) first, then the
 * download-then-play alternative.
 */
function jsVideoUsage(ctx: ConfigContext, verbose: boolean): string {
  const fw = ctx.platform;
  const streamOpts = jsStreamOptions(ctx, verbose);

  const vanilla = [
    `// Video, stream-while-cache \u2014 playback starts immediately while the cache`,
    `// fills behind the playhead. Auto-selects MSE feed or SW serve-and-fill.`,
    `const stream = cache.stream("https://cdn.example.com/movie.mp4", {`,
    streamOpts,
    `});`,
    `await stream.ready;            // probed + registered \u2192 serveable`,
    `videoEl.src = stream.src;      // or: await stream.attach(videoEl) for the MSE feed`,
    ...(verbose
      ? [
          `// stream.play() \u00b7 await stream.prefetched \u00b7 stream.cancel() \u00b7 stream.destroy()`,
          ``,
          `// Video, download-then-play \u2014 whole file via cache.get(), best for short clips:`,
          `const clip = await cache.get("https://cdn.example.com/clip.mp4");`,
          `clipEl.src = clip.src;`,
        ]
      : []),
  ].join("\n");

  const componentImport: Record<string, string> = {
    react: "media-cache/react",
    preact: "media-cache/preact",
    solid: "media-cache/solid",
    vue: "media-cache/vue",
  };

  if (fw === "react" || fw === "preact" || fw === "solid") {
    return [
      `// Video, stream-while-cache \u2014 <StreamingVideo> wraps cache.stream():`,
      `// import { StreamingVideo, CachedVideo } from "${componentImport[fw]}";`,
      `<StreamingVideo`,
      `  source={{ uri: "https://cdn.example.com/movie.mp4" }}`,
      `  options={{`,
      jsStreamOptions(ctx, verbose, "    "),
      `  }}`,
      `  controls`,
      `/>`,
      ``,
      `// Video, download-then-play \u2014 whole file via cache.get(), best for short clips:`,
      `<CachedVideo source={{ uri: "https://cdn.example.com/clip.mp4" }} controls />`,
    ].join("\n");
  }

  if (fw === "vue") {
    return [
      `<!-- Video, stream-while-cache \u2014 <StreamingVideo> wraps cache.stream():`,
      `     import { StreamingVideo, CachedVideo } from "${componentImport.vue}" -->`,
      `<StreamingVideo`,
      `  :source="{ uri: 'https://cdn.example.com/movie.mp4' }"`,
      `  :options="streamOptions"`,
      `  controls`,
      `/>`,
      ``,
      `<!-- Video, download-then-play (whole file via cache.get, best for short clips) -->`,
      `<CachedVideo :source="{ uri: 'https://cdn.example.com/clip.mp4' }" controls />`,
      ``,
      `<script setup>`,
      `const streamOptions = {`,
      jsStreamOptions(ctx, verbose),
      `};`,
      `</script>`,
    ].join("\n");
  }

  if (fw === "svelte") {
    return [
      `// Video, stream-while-cache \u2014 the store wraps cache.stream():`,
      `// import { createVideoStreamStore } from "media-cache/svelte";`,
      `const stream = createVideoStreamStore(cache, "https://cdn.example.com/movie.mp4", {`,
      streamOpts,
      `});`,
      `onMount(() => stream.attachTo(playerEl)); // <video bind:this={playerEl} controls />`,
      ``,
      `// Video, download-then-play \u2014 whole file via cache.get(), best for short clips:`,
      `// const clip = createCachedVideoStore(cache, "https://cdn.example.com/clip.mp4");`,
    ].join("\n");
  }

  if (fw === "angular") {
    return [
      `// Video, stream-while-cache \u2014 videoStream() wraps cache.stream():`,
      `@Component({ selector: "app-player", template: \`<video #player controls></video>\` })`,
      `export class PlayerComponent {`,
      `  @ViewChild("player") player!: ElementRef<HTMLVideoElement>;`,
      `  private stream?: VideoStreamHandle;`,
      ``,
      `  constructor(private cacheService: MediaCacheService) {}`,
      ``,
      `  ngAfterViewInit() {`,
      `    this.stream = this.cacheService.videoStream("https://cdn.example.com/movie.mp4", {`,
      jsStreamOptions(ctx, verbose, "      "),
      `    });`,
      `    this.stream.attachTo(this.player.nativeElement);`,
      `  }`,
      ``,
      `  ngOnDestroy() { this.stream?.destroy(); }`,
      `}`,
    ].join("\n");
  }

  // Vanilla / anything else: the imperative stream() API.
  return vanilla;
}

function generateJsUsageCode(ctx: ConfigContext, opts: GenOpts = DEFAULT_GEN_OPTS): string {
  // Hook-driven path: hooks are on by default for frameworks that ship
  // reactive primitives - every selected hook renders its example block so
  // the snippet always matches the picker. With hooks off, the imperative
  // cache.get() Handle API is shown instead.
  const hooksOn = ctx.toggles.hooksEnabled === true;
  const chosen = hooksOn ? selectedHooks(ctx) : [];

  const media = chosen.length > 0
    ? chosen.map((h) => `// \u2500\u2500 ${blockLabel(h)} \u2500\u2500\n${h.render(opts.verbose)}`).join("\n\n")
    : jsImageUsage(ctx, opts.verbose);

  // Every stack gets the video streaming block - streaming first is the
  // recommended path; download-then-play is the alternative shown inside.
  return `${media}\n\n${jsVideoUsage(ctx, opts.verbose)}`;
}

/** Per-item options resolved from `ctx`, in a platform-agnostic shape. */
interface PerItemValues {
  strategy?: string;       // a type, e.g. "cache-first", or undefined when "inherit"
  /** Network-first's `fallbackAfterMs` for this request, in ms; 0 = off. */
  fallbackAfterMs: number;
  /** Per-request TTL: unset (inherit), a literal 0, or a day count. */
  ttl: TtlChoice;
  cacheKey?: string;
  filename?: string;
  version?: string;
  naming?: string;         // "original" | "uuid"
  priority?: string;       // "high" | "normal" | "low" | "background"
  credentials?: string;    // "omit" | "same-origin" | "include"
  ignoreHeaders: boolean;
  /** undefined = inherit; false = force-strip (per-item "strip query string" toggle). */
  includeQS: boolean | undefined;
  pinned: boolean;
  tags: string[];
  headers: Array<[string, string]>;
  /** HTTP method override (JS core only). undefined = GET. */
  method?: string;
  /** Request body for POST/PUT/PATCH (JS core only). */
  body?: string;
  /** Partial-fetch window. kind "none" = whole resource. */
  range: { kind: "none" | "bytes" | "seconds"; from: number; to: number };
}

function resolvePerItem(ctx: ConfigContext): PerItemValues {
  const strat = ctx.singleSelections.perItemStrategy;
  const naming = ctx.singleSelections.perItemNaming;
  const priority = ctx.singleSelections.perItemPriority;
  const credentials = ctx.singleSelections.perItemCredentials;
  return {
    strategy: strat && strat !== "inherit" ? strategyType(strat) : undefined,
    fallbackAfterMs: perItemFallbackAfterMsOf(ctx),
    ttl: resolveItemTtl(ctx),
    cacheKey: getText(ctx, "perItemCacheKey"),
    filename: getText(ctx, "perItemFilename"),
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
    method: (() => {
      const m = ctx.singleSelections.perItemMethod;
      return m && m !== "default" ? m.toUpperCase() : undefined;
    })(),
    body: getText(ctx, "perItemBody"),
    range: (() => {
      const kind = (ctx.singleSelections.perItemRange ?? "none") as "none" | "bytes" | "seconds";
      if (kind === "bytes") {
        return { kind, from: ctx.numbers.perItemRangeFromByte ?? 0, to: ctx.numbers.perItemRangeToByte ?? 1_048_576 };
      }
      if (kind === "seconds") {
        return { kind, from: ctx.numbers.perItemRangeFromSec ?? 0, to: ctx.numbers.perItemRangeToSec ?? 30 };
      }
      return { kind: "none" as const, from: 0, to: 0 };
    })(),
  };
}

/** Format a seconds value as an explicit double literal (Swift/Kotlin). */
function fmtSec(v: number): string {
  return Number.isInteger(v) ? `${v}.0` : String(v);
}

function generatePerItemCode(ctx: ConfigContext, genOpts: GenOpts = DEFAULT_GEN_OPTS): string {
  const v = resolvePerItem(ctx);
  const p = ctx.platform;
  const verbose = genOpts.verbose;
  const caps = perItemCaps(p);

  // URL source for this example request: "url" = a fetchable URL as the
  // first argument; "resolver" = a stable cache key whose real URL is
  // minted by resolveSignedUrl. `perReqResolver` = the user picked a
  // per-request resolver override (emitted into the options); otherwise a
  // "resolver" source inherits the config-level resolver.
  const urlSrc = perItemUrlSource(ctx);
  const perReqResolver = (ctx.singleSelections.perItemUrlSource ?? "inherit") === "resolver";
  const keyArg = v.cacheKey || SIGNED_KEY_EXAMPLE;

  // Opt-in per-item file prefetch: when enabled we append a fire-and-forget
  // `cache.prefetch(url, opts)` example that warms this entry ahead of first
  // use (low priority, idempotent). It reuses the same options object the
  // `get()` example built, so the warm and the eventual read stay in lock-step.
  const wantPrefetch = ctx.toggles.perItemPrefetch ?? false;
  // The download URL / stable key used as the first argument, matching each
  // branch's `get()` example (a resolver source passes the cache key instead).

  // In verbose mode every per-item field is passed, even those left at their
  // default: the value an omitted field takes, or an empty one (nil / null /
  // undefined) where omitting it means "inherit". A field the user has set
  // gets its live line instead.
  const spelled = (line: string): string => `    ${line}`;

  // iOS (Swift)
  if (p === "ios") {
    const opts: string[] = [];
    if (v.strategy) opts.push(`    strategy: ${swiftStrategy(v.strategy, v.fallbackAfterMs)},${customStrategyNote(v.strategy)}`);
    if (v.ttl.kind === "days") opts.push(`    ttl: ${v.ttl.seconds}, // ${ttlDayComment(v.ttl.days)}`);
    if (v.ttl.kind === "immediate") opts.push(`    ttl: 0, // expire immediately - this read revalidates`);
    if (v.cacheKey && urlSrc !== "resolver") opts.push(`    cacheKey: ${JSON.stringify(v.cacheKey)},`);
    if (perReqResolver) {
      opts.push(
        `    // Per-request signed-URL resolver - wins over the config-level one:`,
        `    resolveSignedUrl: { cacheKey in`,
        `        try await api.signedUrl(for: cacheKey) // -> SignedUrlResult(url:expiresAt:)`,
        `    },`,
      );
    }
    if (v.priority) opts.push(`    priority: .${v.priority},`);
    if (v.ignoreHeaders) opts.push(`    ignoreServerHeaders: true,`);
    if (v.includeQS !== undefined) opts.push(`    includeQueryString: ${v.includeQS},`);
    if (v.pinned) opts.push(`    pinned: true,`);
    if (v.tags.length > 0) opts.push(`    tags: [${v.tags.map((t) => JSON.stringify(t)).join(", ")}],`);
    if (v.headers.length > 0) {
      const items = v.headers.map(([k, val]) => `${JSON.stringify(k)}: ${JSON.stringify(val)}`).join(", ");
      opts.push(`    headers: [${items}],`);
    }
    if (v.range.kind === "bytes") opts.push(`    range: ${v.range.from}..<${v.range.to}, // half-open byte window - gap-fills only what's missing`);
    if (v.range.kind === "seconds") opts.push(`    rangeSeconds: ${fmtSec(v.range.from)}..<${fmtSec(v.range.to)}, // progressive MP4 - resolved via the moov`);
    const swiftRetry = buildPerItemRetryEntry(ctx, "swift", 4, verbose);
    if (swiftRetry) {
      opts.push(`    // Per-request retry - merges per-lane, per-field onto the cache-level policy:`);
      opts.push(swiftRetry + ",");
    }
    const swiftNeg = buildPerItemNegativeCacheEntry(ctx, "swift", 4);
    if (swiftNeg) opts.push(swiftNeg + ",");
    opts.push(...buildTimeoutsEntry(ctx, "swift", "item", 4, verbose));
    opts.push(...buildMaxInMemoryBodyEntry(ctx, "swift", "item", 4, verbose));
    if (verbose) {
      if (!v.strategy) opts.push(spelled(`strategy: .cacheFirst,       // default`));
      if (v.ttl.kind === "unset") opts.push(spelled(`ttl: nil,                    // default - inherits the cache ttl, then headers (0 = expire immediately)`));
      if (!v.cacheKey && urlSrc !== "resolver") opts.push(spelled(`cacheKey: nil,               // default - the URL is the key`));
      if (!perReqResolver) opts.push(spelled(`resolveSignedUrl: nil,       // default - inherits the config-level resolver (if any)`));
      if (!v.priority) opts.push(spelled(`priority: .normal,           // default`));
      if (!v.ignoreHeaders) opts.push(spelled(`ignoreServerHeaders: false,  // default`));
      if (v.includeQS === undefined) opts.push(spelled(`includeQueryString: nil,     // default - inherits the cache-level setting`));
      if (!v.pinned) opts.push(spelled(`pinned: false,               // default - evictable`));
      if (v.tags.length === 0) opts.push(spelled(`tags: [],                    // default - no tags`));
      if (v.headers.length === 0) opts.push(spelled(`headers: [:],                // default - no extra headers`));
      if (v.range.kind === "none") opts.push(spelled(`range: nil,                  // default - whole resource (0..<1_048_576 for a byte window, rangeSeconds: for MP4)`));
      if (!swiftRetry) opts.push(spelled(`retry: nil,                  // default - inherits both cache-level lanes`));
    }
    if (opts.length === 0) opts.push(`    // (defaults inherited from cache config)`);
    return `let options = GetOptions(
${orderSwiftArgs(opts, SWIFT_GET_OPTIONS_ORDER).join("\n")}
)

// cache.get(...) returns a Handle: awaitable + observable (.on, .onChange,
// .cancel, .setPriority, live .state). \`.value\` resolves to CachedMedia.
let handle = cache.get(${urlSrc === "resolver" ? `${JSON.stringify(keyArg)}, options: options) // stable cache key - the resolver mints the URL` : `"https://cdn.example.com/photo.jpg", options: options)`}
let result = try await handle.value
print(result.fromCache)

// Per-item progress + cancel - no key comparison runs in your code:
handle.on(.downloadProgress, options: SubscribeOptions(everyMs: 100)) { event in
    print("\\(event.percent)% - \\(event.bytesReceived)/\\(event.totalBytes) bytes")
}${wantPrefetch ? `

// ── Warm ahead of first use (opt-in) ─────────────────────────────
// Fire-and-forget, low priority by default, idempotent (a no-op if the
// entry is already fresh). Reuses the same GetOptions as the get() above.
cache.prefetch(${urlSrc === "resolver" ? JSON.stringify(keyArg) : `"https://cdn.example.com/photo.jpg"`}, options: options)` : ""}`;
  }

  // Android (Kotlin)
  if (p === "android") {
    const opts: string[] = [];
    if (v.strategy) opts.push(`    strategy = ${kotlinStrategy(v.strategy, v.fallbackAfterMs)},${customStrategyNote(v.strategy)}`);
    if (v.ttl.kind === "days") opts.push(`    ttl = ${v.ttl.seconds}L, // ${ttlDayComment(v.ttl.days)}`);
    if (v.ttl.kind === "immediate") opts.push(`    ttl = 0L, // expire immediately - this read revalidates`);
    if (v.cacheKey && urlSrc !== "resolver") opts.push(`    cacheKey = ${JSON.stringify(v.cacheKey)},`);
    if (perReqResolver) {
      opts.push(
        `    // Per-request signed-URL resolver - wins over the config-level one:`,
        `    resolveSignedUrl = { cacheKey ->`,
        `        api.getSignedUrl(cacheKey) // -> SignedUrlResult(url, expiresAt)`,
        `    },`,
      );
    }
    if (v.priority) opts.push(`    priority = DownloadPriority.${v.priority.toUpperCase()},`);
    if (v.ignoreHeaders) opts.push(`    ignoreServerHeaders = true,`);
    if (v.includeQS !== undefined) opts.push(`    includeQueryString = ${v.includeQS},`);
    if (v.pinned) opts.push(`    pinned = true,`);
    if (v.tags.length > 0) opts.push(`    tags = listOf(${v.tags.map((t) => JSON.stringify(t)).join(", ")}),`);
    if (v.headers.length > 0) {
      const items = v.headers.map(([k, val]) => `${JSON.stringify(k)} to ${JSON.stringify(val)}`).join(", ");
      opts.push(`    headers = mapOf(${items}),`);
    }
    if (v.range.kind === "bytes") opts.push(`    range = ByteRange(${v.range.from}L, ${v.range.to}L), // half-open byte window - gap-fills only what's missing`);
    if (v.range.kind === "seconds") opts.push(`    rangeSeconds = SecondsRange(${fmtSec(v.range.from)}, ${fmtSec(v.range.to)}), // progressive MP4 - resolved via the moov`);
    const ktRetry = buildPerItemRetryEntry(ctx, "kotlin", 4, verbose);
    if (ktRetry) {
      opts.push(`    // Per-request retry - merges per-lane, per-field onto the cache-level policy:`);
      opts.push(ktRetry + ",");
    }
    const ktNeg = buildPerItemNegativeCacheEntry(ctx, "kotlin", 4);
    if (ktNeg) opts.push(ktNeg);
    const ktTimeouts = buildTimeoutsEntry(ctx, "kotlin", "item", 4, false);
    opts.push(...ktTimeouts);
    const ktMemCap = buildMaxInMemoryBodyEntry(ctx, "kotlin", "item", 4, false);
    opts.push(...ktMemCap);
    if (verbose) {
      if (!v.strategy) opts.push(spelled(`strategy = CacheStrategy.CacheFirst,  // default`));
      if (v.ttl.kind === "unset") opts.push(spelled(`ttl = null,                            // default - inherits the cache ttl, then headers (0L = expire immediately)`));
      if (!v.cacheKey && urlSrc !== "resolver") opts.push(spelled(`cacheKey = null,                       // default - the URL is the key`));
      if (!perReqResolver) opts.push(spelled(`resolveSignedUrl = null,               // default - inherits the config-level resolver (if any)`));
      if (!v.priority) opts.push(spelled(`priority = DownloadPriority.NORMAL,    // default`));
      if (!v.ignoreHeaders) opts.push(spelled(`ignoreServerHeaders = false,           // default`));
      if (v.includeQS === undefined) opts.push(spelled(`includeQueryString = null,             // default - inherits the cache-level setting`));
      if (!v.pinned) opts.push(spelled(`pinned = false,                        // default - evictable`));
      if (v.tags.length === 0) opts.push(spelled(`tags = emptyList(),                    // default - no tags`));
      if (v.headers.length === 0) opts.push(spelled(`headers = emptyMap(),                  // default - no extra headers`));
      if (v.range.kind === "none") opts.push(spelled(`range = null,                          // default - whole resource (ByteRange(from, to) for a byte window, rangeSeconds = for MP4)`));
      if (!ktRetry) opts.push(spelled(`retry = null,                          // default - inherits both cache-level lanes`));
      if (ktTimeouts.length === 0) opts.push(...buildTimeoutsEntry(ctx, "kotlin", "item", 4, true));
      if (ktMemCap.length === 0) opts.push(...buildMaxInMemoryBodyEntry(ctx, "kotlin", "item", 4, true));
    }
    if (opts.length === 0) opts.push(`    // (defaults inherited from cache config)`);
    if (opts.length > 0) opts[opts.length - 1] = opts[opts.length - 1].replace(/,$/, "");
    return `val options = GetOptions(
${opts.join("\n")}
)

// cache.get(...) returns a Handle: awaitable + observable (.on, .onChange,
// .cancel, .setPriority, .state as StateFlow). .await() resolves to CachedMedia.
val handle = cache.get(${urlSrc === "resolver" ? `${JSON.stringify(keyArg)}, options) // stable cache key - the resolver mints the URL` : `"https://cdn.example.com/photo.jpg", options)`}
val result = handle.await()
println(result.fromCache)

// Per-item progress + cancel - no key comparison runs in your code:
handle.on(EventType.DOWNLOAD_PROGRESS, SubscribeOptions(everyMs = 100)) { event ->
    println("\${event.percent}% - \${event.bytesReceived}/\${event.totalBytes} bytes")
}${wantPrefetch ? `

// ── Warm ahead of first use (opt-in) ─────────────────────────────
// Fire-and-forget, low priority by default, idempotent (a no-op if the
// entry is already fresh). Reuses the same GetOptions as the get() above.
cache.prefetch(${urlSrc === "resolver" ? JSON.stringify(keyArg) : `"https://cdn.example.com/photo.jpg"`}, options)` : ""}`;
  }

  // Desktop C++ - the C ABI (mc_get_options_t + mc_get). Zero-init is a
  // footgun for some fields (0 = High priority, 0 = expire-immediately TTL,
  // 0 = byte 0 of a range), so we lead with mc_get_options_init and always
  // emit the sentinel lines it does not cover.
  if (p === "desktop-cpp") {
    const cppPriority: Record<string, number> = { high: 0, normal: 1, low: 2, background: 3 };
    const pre: string[] = [];
    if (v.tags.length > 0) {
      pre.push(`const char* tags[] = {${v.tags.map((t) => JSON.stringify(t)).join(", ")}};`);
    }
    if (v.headers.length > 0) {
      pre.push(
        `const char* header_keys[]   = {${v.headers.map(([k]) => JSON.stringify(k)).join(", ")}};`,
        `const char* header_values[] = {${v.headers.map(([, val]) => JSON.stringify(val)).join(", ")}};`,
      );
    }
    const lines: string[] = [
      `mc_get_options_t opts;`,
      `mc_get_options_init(&opts); // zeroes it, then ttl = MC_TTL_UNSET (0 would mean "expire immediately")`,
    ];
    if (v.ttl.kind === "days") {
      lines.push(`opts.ttl = ${v.ttl.seconds}; // ${ttlDayComment(v.ttl.days)}`);
    } else if (v.ttl.kind === "immediate") {
      lines.push(`opts.ttl = 0; // expire immediately - this read revalidates`);
    }
    lines.push(
      `// The other fields where 0 is a real value, not "unset":`,
      `opts.priority = ${v.priority ? `${cppPriority[v.priority]};                        // ${v.priority}` : `1;                        // Normal (zero-init would mean High!)`}`,
      `opts.include_query_string = ${v.includeQS !== undefined ? `${v.includeQS ? 1 : 0};` : `-1;           // inherit the cache default`}`,
    );
    if (v.range.kind !== "bytes") lines.push(`opts.from_bytes = opts.to_bytes = -1;`);
    if (v.range.kind !== "seconds") lines.push(`opts.from_seconds = opts.to_seconds = -1;`);
    if (v.strategy) {
      const note = isBuiltInStrategy(v.strategy) ? " // explicit - overrides the entry-stored strategy" : customStrategyNote(v.strategy);
      lines.push(`opts.strategy = ${JSON.stringify(v.strategy)};${note}`);
      const strategyConfig = cppStrategyConfig("opts", v.strategy, v.fallbackAfterMs);
      if (strategyConfig) lines.push(strategyConfig);
    } else if (verbose) {
      lines.push(`opts.strategy = NULL; // default - inherits the entry's / cache's strategy`);
    }
    if (v.cacheKey && urlSrc !== "resolver") lines.push(`opts.cache_key = ${JSON.stringify(v.cacheKey)};`);
    else if (verbose && urlSrc !== "resolver") lines.push(`opts.cache_key = NULL; // default - the URL is the key`);
    if (perReqResolver) {
      lines.push(
        `// Per-request signed-URL resolver - wins over the config-level one:`,
        `opts.sign_url = my_url_signer; // void (*)(void* ctx, mc_str_t cache_key, mc_call_t* call)`,
        `opts.sign_url_ctx = my_api_ctx;`,
      );
    } else if (verbose) {
      lines.push(`opts.sign_url = NULL; // default - inherits the config-level signer (if any)`);
    }
    if (v.credentials) lines.push(`opts.credentials = ${JSON.stringify(v.credentials)}; // "include" | "omit" | "same-origin"`);
    else if (verbose) lines.push(`opts.credentials = NULL; // default - unset`);
    if (v.naming) lines.push(`opts.naming = ${JSON.stringify(v.naming)}; // "original" | "uuid"`);
    else if (verbose) lines.push(`opts.naming = NULL; // default - inherits config naming`);
    if (v.filename) lines.push(`opts.filename = ${JSON.stringify(v.filename)};`);
    else if (verbose) lines.push(`opts.filename = NULL; // default - derived from the URL basename`);
    if (v.ignoreHeaders) lines.push(`opts.ignore_server_headers = 1;`);
    else if (verbose) lines.push(`opts.ignore_server_headers = 0; // default`);
    if (v.pinned) lines.push(`opts.pinned = 1; // survives eviction & sweeps`);
    else if (verbose) lines.push(`opts.pinned = 0; // default - evictable`);
    if (v.tags.length > 0) {
      lines.push(`opts.tags = tags;`, `opts.tag_count = ${v.tags.length};`);
    } else if (verbose) {
      lines.push(`opts.tags = NULL; // default - no tags`, `opts.tag_count = 0;`);
    }
    if (v.headers.length > 0) {
      lines.push(`opts.header_keys = header_keys;`, `opts.header_values = header_values;`, `opts.header_count = ${v.headers.length};`);
    } else if (verbose) {
      lines.push(`opts.header_keys = NULL; // default - no extra headers`, `opts.header_values = NULL;`, `opts.header_count = 0;`);
    }
    if (v.range.kind === "bytes") {
      lines.push(
        `// Half-open byte window - the slice is served from cached bytes and only`,
        `// the missing sub-ranges are gap-filled (read back via mc_read_blocking):`,
        `opts.from_bytes = ${v.range.from};`,
        `opts.to_bytes = ${v.range.to};`,
      );
    } else if (v.range.kind === "seconds") {
      lines.push(
        `// Seconds window for a progressive MP4 - resolved to bytes via the moov:`,
        `opts.from_seconds = ${v.range.from};`,
        `opts.to_seconds = ${v.range.to};`,
      );
    }
    // C ABI: no verbose flag - the retry JSON doc must stay valid JSON, so
    // untouched fields are described via hints below instead.
    const cppNeg = buildPerItemNegativeCacheEntry(ctx, "cpp", 0);
    if (cppNeg) {
      lines.push(`// Per-request negative-cache override - forces one request through`, `// an active suppression window:`, cppNeg);
    }
    const cppRetry = buildPerItemRetryEntry(ctx, "cpp", 0);
    if (cppRetry) {
      lines.push(`// Per-request retry override - same JSON schema as the cache-level policy:`, cppRetry);
      if (verbose) lines.push(`// Fields left out of the JSON doc inherit the cache-level value per-field.`);
    } else if (verbose) {
      lines.push(`opts.retry_config_json = NULL; // default - inherits the cache-level policy`);
    }
    lines.push(...buildTimeoutsEntry(ctx, "cpp", "item", 0, verbose));
    lines.push(...buildMaxInMemoryBodyEntry(ctx, "cpp", "item", 0, verbose));
    return `${pre.length > 0 ? pre.join("\n") + "\n\n" : ""}${lines.join("\n")}

mc_get_result_t result = mc_get(cache, ${urlSrc === "resolver" ? `${JSON.stringify(keyArg)} /* stable cache key - the resolver mints the URL */` : `"https://cdn.example.com/photo.jpg"`}, &opts);
printf("URI: %s, from cache: %d\\n", result.uri, result.from_cache);${wantPrefetch ? `

/* ── Warm ahead of first use (opt-in) ────────────────────────────
   Fire-and-forget, low priority by default, idempotent (a no-op if the
   entry is already fresh). Reuses the same mc_get_options_t as above. */
mc_prefetch_item_t warm = { ${urlSrc === "resolver" ? JSON.stringify(keyArg) : `"https://cdn.example.com/photo.jpg"`}, &opts };
mc_prefetch(cache, &warm, 1, /* shared_options */ NULL);` : ""}`;
  }

  // Flutter (Dart)
  if (p === "flutter") {
    const opts: string[] = [];
    if (v.strategy) opts.push(`  strategy: ${dartStrategy(v.strategy, v.fallbackAfterMs)},${customStrategyNote(v.strategy)}`);
    if (v.ttl.kind === "days") opts.push(`  ttl: ${v.ttl.seconds}, // seconds - ${ttlDayComment(v.ttl.days)}`);
    if (v.ttl.kind === "immediate") opts.push(`  ttl: 0, // expire immediately - this read revalidates`);
    if (v.cacheKey && urlSrc !== "resolver") opts.push(`  cacheKey: ${JSON.stringify(v.cacheKey)},`);
    if (perReqResolver) {
      opts.push(
        `  // Per-request signed-URL resolver - wins over the config-level one:`,
        `  resolveSignedUrl: (cacheKey) async {`,
        `    final res = await myApi.getSignedUrl(cacheKey);`,
        `    return SignedUrlResult(url: res.url, expiresAt: res.expiresAt);`,
        `  },`,
      );
    }
    if (v.priority) opts.push(`  priority: DownloadPriority.${v.priority},`);
    if (v.ignoreHeaders) opts.push(`  ignoreServerHeaders: true,`);
    if (v.includeQS !== undefined) opts.push(`  includeQueryString: ${v.includeQS},`);
    if (v.pinned) opts.push(`  pinned: true,`);
    if (v.tags.length > 0) opts.push(`  tags: const [${v.tags.map((t) => `'${t}'`).join(", ")}],`);
    if (v.headers.length > 0) {
      const items = v.headers.map(([k, val]) => `'${k}': '${val}'`).join(", ");
      opts.push(`  headers: const {${items}},`);
    }
    if (v.range.kind === "bytes") opts.push(`  range: const ByteRange(fromBytes: ${v.range.from}, toBytes: ${v.range.to}), // half-open byte window`);
    if (v.range.kind === "seconds") opts.push(`  rangeSeconds: const SecondsRange(fromSeconds: ${v.range.from}, toSeconds: ${v.range.to}), // progressive MP4`);
    const dartRetry = buildPerItemRetryEntry(ctx, "dart", 2, verbose);
    if (dartRetry) {
      opts.push(`  // Per-request retry - merges per-lane, per-field onto the cache-level policy:`);
      opts.push(dartRetry + ",");
    }
    const dartNeg = buildPerItemNegativeCacheEntry(ctx, "dart", 2);
    if (dartNeg) opts.push(dartNeg);
    const dartTimeouts = buildTimeoutsEntry(ctx, "dart", "item", 2, false);
    opts.push(...dartTimeouts);
    const dartMemCap = buildMaxInMemoryBodyEntry(ctx, "dart", "item", 2, false);
    opts.push(...dartMemCap);
    if (verbose) {
      const dartDefault = (line: string): string => `  ${line}`;
      if (!v.strategy) opts.push(dartDefault(`strategy: CacheStrategy.cacheFirst,  // default`));
      if (v.ttl.kind === "unset") opts.push(dartDefault(`ttl: null,                           // default - inherits the cache ttl, then headers (0 = expire immediately)`));
      if (!v.cacheKey && urlSrc !== "resolver") opts.push(dartDefault(`cacheKey: null,                      // default - the URL is the key`));
      if (!perReqResolver) opts.push(dartDefault(`resolveSignedUrl: null,              // default - inherits the config-level resolver (if any)`));
      if (!v.priority) opts.push(dartDefault(`priority: DownloadPriority.normal,   // default`));
      if (!v.ignoreHeaders) opts.push(dartDefault(`ignoreServerHeaders: false,          // default`));
      if (v.includeQS === undefined) opts.push(dartDefault(`includeQueryString: null,            // default - inherits the cache-level setting`));
      if (!v.pinned) opts.push(dartDefault(`pinned: false,                       // default - evictable`));
      if (v.tags.length === 0) opts.push(dartDefault(`tags: const [],                      // default - no tags`));
      if (v.headers.length === 0) opts.push(dartDefault(`headers: const {},                   // default - no extra headers`));
      if (v.range.kind === "none") opts.push(dartDefault(`range: null,                         // default - whole resource (ByteRange(...) for a byte window, rangeSeconds: for MP4)`));
      if (!dartRetry) opts.push(dartDefault(`retry: null,                         // default - inherits both cache-level lanes`));
      if (dartTimeouts.length === 0) opts.push(...buildTimeoutsEntry(ctx, "dart", "item", 2, true));
      if (dartMemCap.length === 0) opts.push(...buildMaxInMemoryBodyEntry(ctx, "dart", "item", 2, true));
    }
    if (opts.length === 0) opts.push(`  // (defaults inherited from cache config)`);
    const dartFirstArg = urlSrc === "resolver"
      ? `'${keyArg}', // stable cache key - the resolver mints the URL`
      : `'https://cdn.example.com/photo.jpg',`;
    return `// cache.get(...) keeps the simple Future shape - perfect for one-shot reads:
final result = await cache.get(
  ${dartFirstArg}
  options: GetOptions(
${opts.join("\n").replace(/^/gm, "  ")}
  ),
);
print(result?.fromCache);

// cache.getLive(...) returns a Handle with full live state +
// per-item events (on / once / onChange / cancel / setPriority / state):
final handle = cache.getLive(${urlSrc === "resolver" ? `'${keyArg}'` : `'https://cdn.example.com/photo.jpg'`});
handle.on(EventType.downloadProgress, (event) {
  print('\${event.percent}% - \${event.bytesReceived}/\${event.totalBytes} bytes');
}, options: const SubscribeOptions(everyMs: 100));
final entry = await handle.asFuture;
print(entry?.src);${wantPrefetch ? `

// ── Warm ahead of first use (opt-in) ─────────────────────────────
// Fire-and-forget, low priority by default, idempotent (a no-op if the
// entry is already fresh). Reuses the same GetOptions as the get() above.
await cache.prefetchUrl(
  ${dartFirstArg}
  options: GetOptions(
${opts.join("\n").replace(/^/gm, "  ")}
  ),
);` : ""}`;
  }

  // JS / Hybrid (JS side) - used for vanilla JS, React, RN web/JS path, Ionic, etc.
  const opts: string[] = [];
  if (v.strategy) opts.push(`  strategy: ${jsStrategyValue(v.strategy, v.fallbackAfterMs)},${isBuiltInStrategy(v.strategy) ? "" : jsCustomStrategyNote(ctx)}`);
  if (v.ttl.kind === "days") opts.push(`  ttl: ${v.ttl.days} * 86_400, // ${ttlDayComment(v.ttl.days)} in seconds`);
  if (v.ttl.kind === "immediate") opts.push(`  ttl: 0, // expire immediately - this read revalidates`);
  if (v.cacheKey && urlSrc !== "resolver") opts.push(`  cacheKey: ${JSON.stringify(v.cacheKey)},`);
  if (perReqResolver && p === "ionic") {
    opts.push(
      `  // Per-request signed-URL resolver - wins over the config-level one:`,
      `  resolveSignedUrl: async (cacheKey) => {`,
      `    const res = await fetch('/api/signed-url?key=' + encodeURIComponent(cacheKey));`,
      `    return await res.json(); // { url, expiresAt? }`,
      `  },`,
    );
  }
  if (caps.identity && v.filename) opts.push(`  filename: ${JSON.stringify(v.filename)},`);
  if (caps.identity && v.naming) opts.push(`  naming: "${v.naming}",`);
  if (v.priority) opts.push(`  priority: "${v.priority}",`);
  if (caps.identity && v.credentials) opts.push(`  credentials: "${v.credentials}",`);
  if (caps.methodBody && v.method) {
    opts.push(`  method: "${v.method}", // the response body is what gets cached`);
    if (v.body && v.method !== "HEAD") opts.push(`  body: ${JSON.stringify(v.body)},`);
  }
  if (v.ignoreHeaders) opts.push(`  ignoreServerHeaders: true,`);
  if (v.includeQS !== undefined) opts.push(`  includeQueryString: ${v.includeQS},`);
  if (v.pinned) opts.push(`  pinned: true, // protect from eviction & proactive sweeps`);
  if (v.tags.length > 0) opts.push(`  tags: [${v.tags.map((t) => JSON.stringify(t)).join(", ")}],`);
  if (v.headers.length > 0) {
    const items = v.headers.map(([k, val]) => `${JSON.stringify(k)}: ${JSON.stringify(val)}`).join(", ");
    opts.push(`  headers: { ${items} },`);
  }
  const jsByteRange = (from: number, to: number) => `{ fromBytes: ${from}, toBytes: ${to} }`;
  if (v.range.kind === "bytes") {
    opts.push(`  range: ${jsByteRange(v.range.from, v.range.to)}, // half-open byte window - gap-fills only what's missing`);
  }
  if (v.range.kind === "seconds") {
    opts.push(`  range: { fromSeconds: ${v.range.from}, toSeconds: ${v.range.to} }, // progressive MP4 - resolved via the moov`);
  }
  const jsRetry = buildPerItemRetryEntry(ctx, "js", 2, verbose);
  if (jsRetry) {
    opts.push(`  // Per-request retry - merges per-lane, per-field onto the cache-level policy:`);
    // Split into individual lines so downstream re-indentation (the Ionic
    // options nesting) applies to every line, not just the first.
    opts.push(...jsRetry.split("\n"));
  }
  const jsNeg = buildPerItemNegativeCacheEntry(ctx, "js", 2);
  if (jsNeg) opts.push(jsNeg);
  const jsTimeouts = buildTimeoutsEntry(ctx, "js", "item", 2, false);
  opts.push(...jsTimeouts);
  const jsMemCap = buildMaxInMemoryBodyEntry(ctx, "js", "item", 2, false);
  opts.push(...jsMemCap);
  if (verbose) {
    const jsDefault = (line: string): string => `  ${line}`;
    if (!v.strategy) opts.push(jsDefault(`strategy: undefined,          // default - inherits cache.strategy`));
    if (v.ttl.kind === "unset") opts.push(jsDefault(`ttl: undefined,               // default - inherits the cache ttl, then headers (0 = expire immediately)`));
    if (!v.cacheKey && urlSrc !== "resolver") opts.push(jsDefault(`cacheKey: undefined,          // default - the URL is the key`));
    if (!perReqResolver) opts.push(jsDefault(`resolveSignedUrl: undefined,  // default - inherits the config-level resolver (if any)`));
    if (caps.identity && !v.filename) opts.push(jsDefault(`filename: undefined,          // default - derived from the URL basename`));
    if (caps.identity && !v.naming) opts.push(jsDefault(`naming: undefined,            // default - inherits cache.naming`));
    if (!v.priority) opts.push(jsDefault(`priority: undefined,          // default - the entry's stored priority, else "normal"`));
    if (caps.identity && !v.credentials) opts.push(jsDefault(`credentials: undefined,       // default - inherits the config-level credentials, else fetch's own`));
    if (caps.methodBody && !v.method) opts.push(jsDefault(`method: undefined,            // default - inherits the config-level method, else "GET"`));
    if (!v.ignoreHeaders) opts.push(jsDefault(`ignoreServerHeaders: undefined, // default - inherits the config-level setting, else false`));
    if (v.includeQS === undefined) opts.push(jsDefault(`includeQueryString: undefined, // default - inherits the config-level setting, else true`));
    if (!v.pinned) opts.push(jsDefault(`pinned: undefined,            // default - leaves the pin as it is (new entries are evictable)`));
    if (v.tags.length === 0) opts.push(jsDefault(`tags: [],                     // default - no tags`));
    if (v.headers.length === 0) opts.push(jsDefault(`headers: {},                  // default - no extra headers`));
    if (v.range.kind === "none") opts.push(jsDefault(`range: undefined,             // default - whole resource ({ fromBytes, toBytes } or { fromSeconds, toSeconds } for a window)`));
    if (!jsRetry) opts.push(jsDefault(`retry: undefined,             // default - inherits both cache-level lanes`));
    if (jsTimeouts.length === 0) opts.push(...buildTimeoutsEntry(ctx, "js", "item", 2, true));
    if (jsMemCap.length === 0) opts.push(...buildMaxInMemoryBodyEntry(ctx, "js", "item", 2, true));
    if (caps.methodBody) opts.push(jsDefault(`signal: undefined,            // default - cancel via an AbortController's signal (or handle.cancel())`));
  }
  if (opts.length === 0) opts.push(`  // (defaults inherited from cache config)`);

  // Ionic / Capacitor: `cache.get(...)` returns a Handle on both engines -
  // awaitable for the entry, and carrying per-item events, cancel and
  // setPriority.
  if (p === "ionic") {
    const optsIndented = opts.join("\n");
    const ionicUrlArg = urlSrc === "resolver"
      ? `${JSON.stringify(keyArg)}`       // stable cache key - the resolver mints the URL
      : `"https://cdn.example.com/photo.jpg"`;
    return `// The Handle is awaitable and carries per-item events, cancel,
// setPriority and live state - the same shape as Swift / Kotlin / RN / JS.
// Events are already filtered to this item, so no key comparison runs in
// your code:
const handle = cache.get(${ionicUrlArg}, {
${optsIndented}
});

const off = handle.on("downloadProgress", (event) => {
  console.log(\`\${event.percent}% - \${event.bytesReceived}/\${event.totalBytes} bytes\`);
}, { everyMs: 100 });

const entry = await handle;
console.log(entry?.src, entry?.fromCache);
off();${wantPrefetch ? `

// ── Warm ahead of first use (opt-in) ─────────────────────────────
// Fire-and-forget, low priority by default, idempotent (a no-op if the
// entry is already fresh). Same options object as the get() above.
await cache.prefetch(${urlSrc === "resolver" ? JSON.stringify(keyArg) : `"https://cdn.example.com/photo.jpg"`}, {
${optsIndented}
});` : ""}`;
  }

  let getCall: string;
  if (perReqResolver) {
    // Options-only overload: no URL anywhere - `cacheKey` names the entry
    // and the per-request resolver mints the real download URL. The
    // "defaults inherited" placeholder is dropped - this object already
    // carries real entries.
    const rest = opts.filter((l) => !l.includes("(defaults inherited from cache config)"));
    getCall = `const handle = cache.get({
  cacheKey: ${JSON.stringify(keyArg)}, // stable key - no URL needed
  // Per-request signed-URL resolver - wins over the config-level one:
  resolveSignedUrl: async (cacheKey) => {
    const res = await fetch('/api/signed-url?key=' + encodeURIComponent(cacheKey));
    return await res.json(); // { url, expiresAt? }
  },${rest.length > 0 ? "\n" + rest.join("\n") : ""}
});`;
  } else if (urlSrc === "resolver") {
    getCall = `const handle = cache.get(${JSON.stringify(keyArg)}, { // stable cache key - the config-level resolver mints the URL
${opts.join("\n")}
});`;
  } else {
    getCall = `const handle = cache.get("https://cdn.example.com/photo.jpg", {
${opts.join("\n")}
});`;
  }

  // Opt-in file-prefetch example (web JS core + React Native share this path).
  // `cache.prefetch(url, options)` warms one URL; the same options object the
  // get() example built is reused so the warm and the read stay in lock-step.
  let prefetchBlock = "";
  if (wantPrefetch) {
    const prefetchFirst = perReqResolver || urlSrc === "resolver"
      ? JSON.stringify(keyArg)
      : `"https://cdn.example.com/photo.jpg"`;
    const prefetchOptLines = perReqResolver
      ? [
          `  // Per-request signed-URL resolver - wins over the config-level one:`,
          `  resolveSignedUrl: async (cacheKey) => {`,
          `    const res = await fetch('/api/signed-url?key=' + encodeURIComponent(cacheKey));`,
          `    return await res.json(); // { url, expiresAt? }`,
          `  },`,
          ...opts.filter((l) => !l.includes("(defaults inherited from cache config)")),
        ]
      : opts;
    prefetchBlock = `

// ── Warm ahead of first use (opt-in) ─────────────────────────────
// Fire-and-forget, low priority by default, idempotent (a no-op if the
// entry is already fresh). Same options as the get() above; prefetch also
// accepts an array of URLs or { url, options } items for batch warming.
await cache.prefetch(${prefetchFirst}, {
${prefetchOptLines.join("\n")}
});`;
  }

  return `${getCall}

const result = await handle;             // \u2190 Handle is thenable
console.log(result.fromCache);           // boolean
console.log(result.src);                 // serveable URL

// Per-item progress / cancel / setPriority - no listener-side key filtering:
handle.on("downloadProgress", (event) => {
  console.log(\`\${event.percent}% - \${event.bytesReceived}/\${event.totalBytes} bytes\`);
}, { everyMs: 100 });${prefetchBlock}`;
}

function generateNativeCode(ctx: ConfigContext, opts: GenOpts = DEFAULT_GEN_OPTS): GeneratedCode {
  const p = ctx.platform;
  const eviction = ctx.singleSelections["native-eviction"] ?? "decay";
  const strategy = strategyType(ctx.singleSelections["native-strategy"] ?? "cache-first");
  const maxSize = ctx.numbers.maxSize ?? DEFAULT_MAX_CACHE_SIZE_MB;
  const maxSizeAtDefault = maxSize === DEFAULT_MAX_CACHE_SIZE_MB;
  const evictionAtDefault = eviction === "decay";
  const strategyAtDefault = strategy === "cache-first";
  const mobileLocation = ctx.singleSelections.mobileLocation ?? "cache";
  const mobileLocationAtDefault = mobileLocation === "cache";
  // Data store for the C++ core: default filesystem, or a custom adapter
  // registered from the app's own C++ (registerStorageAdapterFactory).
  const customNativeStorage = (ctx.singleSelections["native-storage"] ?? "fs") === "custom-native-storage";
  // Index store for the C++ core: default flat-file, "sqlite" (bundled
  // example), or a custom adapter (registerIndexAdapterFactory).
  const nativeIndexType = resolveNativeIndexType(ctx);

  const evictionMap: Record<string, string> = {
    lru: "MC_EVICTION_LRU", lfu: "MC_EVICTION_LFU", decay: "MC_EVICTION_DECAY",
  };

  const layout = ctx.singleSelections.layout ?? "mirror";
  const cacheNaming = ctx.singleSelections.defaultNaming ?? "original";
  const includeQS = ctx.toggles.includeQueryString;
  const logLevel = logLevelOf(ctx);
  const logLevelIsDefault = logLevel === DEFAULT_LOG_LEVEL;
  const cleanupMin = ctx.numbers.cleanupInterval ?? DEFAULT_CLEANUP_INTERVAL_MIN;
  const cleanupAtDefault = cleanupMin === DEFAULT_CLEANUP_INTERVAL_MIN;
  const cacheName = getText(ctx, "name");
  const userBasePath = getText(ctx, "basePath");
  const cacheTtl = resolveCacheTtl(ctx);
  const maxConcurrent = ctx.numbers.maxConcurrent ?? 0;

  if (p === "ios") {
    const swiftEviction: Record<string, string> = {
      lru: "LRUEvictionPolicy()", lfu: "LFUEvictionPolicy()",
      decay: "DecayEvictionPolicy()", custom: 'NativeCustomEvictionPolicy(type: "my-policy")',
    };
    const swiftLines: string[] = [];
    // `location` + `name`, not a hand-assembled path: MediaCacheKit resolves
    // the directory and marks the persistent locations excluded from backup,
    // which a caller building a URL themselves would have to remember to do.
    //
    // An absolute `basePath` replaces that pair rather than joining it, so the
    // two branches are exclusive - emitting `name` beside a `basePath` would
    // show an argument the initialiser then ignores.
    if (userBasePath) {
      swiftLines.push(`    basePath: ${JSON.stringify(userBasePath)}, // absolute - overrides location + name`);
    } else {
      if (!mobileLocationAtDefault) {
        swiftLines.push(`    location: .${mobileLocation},`);
      } else if (opts.verbose) {
        swiftLines.push(`    location: .cache, // default - Library/Caches, reclaimable by the OS`);
      }
      if (cacheName) {
        swiftLines.push(`    name: ${JSON.stringify(cacheName)},`);
      } else if (opts.verbose) {
        swiftLines.push(`    name: "mediacache", // default - directory name under the location`);
      }
    }
    if (customNativeStorage) {
      swiftLines.push(`    storageAdapterType: "my-store", // registered via registerStorageAdapterFactory() in your app's C++`);
    } else if (opts.verbose) {
      swiftLines.push(`    storageAdapterType: nil, // default - built-in filesystem store`);
    }
    if (nativeIndexType) {
      swiftLines.push(`    indexAdapterType: "${nativeIndexType.type}", // ${nativeIndexType.comment}`);
    } else if (opts.verbose) {
      swiftLines.push(`    indexAdapterType: nil, // default - flat-file index next to the data`);
    }
    if (!maxSizeAtDefault) {
      swiftLines.push(`    maxSizeBytes: ${maxSize} * 1024 * 1024,`);
    } else if (opts.verbose) {
      swiftLines.push(`    maxSizeBytes: ${DEFAULT_MAX_CACHE_SIZE_MB} * 1024 * 1024, // default - 500 MiB`);
    }
    if (maxConcurrent > 0) {
      swiftLines.push(`    maxConcurrentDownloads: ${maxConcurrent},`);
    } else if (opts.verbose) {
      swiftLines.push(`    maxConcurrentDownloads: 0, // default - unlimited`);
    }
    if (cacheTtl.kind === "days") {
      swiftLines.push(`    ttl: ${cacheTtl.seconds}, // ${ttlDayComment(cacheTtl.days)}`);
    } else if (cacheTtl.kind === "immediate") {
      swiftLines.push(`    ttl: 0, // expire immediately - every read revalidates`);
    } else if (opts.verbose) {
      swiftLines.push(`    ttl: nil, // not specified - Cache-Control / Expires decide`);
    }
    if (layout !== "mirror") {
      swiftLines.push(`    layout: ${JSON.stringify(layout)},`);
    } else if (opts.verbose) {
      swiftLines.push(`    layout: "mirror", // default - on-disk tree mirrors URL paths`);
    }
    if (cacheNaming !== "original") {
      swiftLines.push(`    naming: ${JSON.stringify(cacheNaming)},`);
    } else if (opts.verbose) {
      swiftLines.push(`    naming: "original", // default - keep server file names`);
    }
    const swiftDecay = nativeDecayTuning(ctx, eviction, "swift");
    if (swiftDecay) {
      swiftLines.push(`    evictionPolicy: DecayEvictionPolicy(DecayEvictionConfig(decayHalfLifeMs: ${swiftDecay.halfLifeMs}, sizeWeight: ${swiftDecay.sizeWeight}, ageWeight: ${swiftDecay.ageWeight})), // half-life ${swiftDecay.days} days`);
    } else if (!evictionAtDefault) {
      swiftLines.push(`    evictionPolicy: ${swiftEviction[eviction] ?? "DecayEvictionPolicy()"},${eviction === "custom" ? ` ${CUSTOM_EVICTION_NOTE}` : ""}`);
    } else if (opts.verbose) {
      swiftLines.push(`    evictionPolicy: DecayEvictionPolicy(), // default`);
    }
    if (!strategyAtDefault) {
      swiftLines.push(`    strategy: ${swiftStrategy(strategy, fallbackAfterMsOf(ctx))},${customStrategyNote(strategy)}`);
    } else if (opts.verbose) {
      swiftLines.push(`    strategy: .cacheFirst, // default`);
    }
    if (ctx.toggles.ignoreServerHeaders) {
      swiftLines.push(`    ignoreServerHeaders: true,`);
    } else if (opts.verbose) {
      swiftLines.push(`    ignoreServerHeaders: false, // default`);
    }
    if (!includeQS) {
      swiftLines.push(`    includeQueryString: false,`);
    } else if (opts.verbose) {
      swiftLines.push(`    includeQueryString: true, // default`);
    }
    if (!cookiesOn(ctx)) {
      swiftLines.push(`    cookies: false, // the cache presents no cookies of the app's - an explicit Cookie header still works`);
    } else if (opts.verbose) {
      swiftLines.push(`    cookies: true, // default - HTTPCookieStorage, shared with the rest of the app`);
    }
    if (!(ctx.toggles.staleIfError ?? true)) {
      swiftLines.push(`    staleIfError: 0, // never serve expired bytes - even as an offline fallback`);
    } else if (opts.verbose) {
      swiftLines.push(`    staleIfError: nil, // default - serve expired bytes as a last resort after a failed fetch (>0 = window in seconds)`);
    }
    swiftLines.push(...buildMaxInMemoryBodyEntry(ctx, "swift", "cache", 4, opts.verbose));
    if (!cleanupAtDefault) {
      swiftLines.push(`    cleanupIntervalMs: ${cleanupMin} * 60_000,`);
    } else if (opts.verbose) {
      swiftLines.push(`    cleanupIntervalMs: 60 * 60_000, // default - 1 hour`);
    }
    if (!logLevelIsDefault) {
      swiftLines.push(`    logLevel: .${logLevel},`);
    } else if (opts.verbose) {
      swiftLines.push(`    logLevel: .warn, // default - records go to os_log unless you pass a logger`);
    }
    if (customLoggerOn(ctx)) {
      swiftLines.push(`    logger: MyLogger(),`);
    } else if (opts.verbose) {
      swiftLines.push(`    logger: nil, // default - os_log under "dev.mediacache"`);
    }
    if (forwardTraceOn(ctx)) {
      swiftLines.push(`    forwardTrace: true, // trace records from the C++ core reach the logger too`);
    } else if (opts.verbose) {
      swiftLines.push(`    forwardTrace: false, // default - trace stays on the native side`);
    }
    if (!redactUrlsOn(ctx)) {
      swiftLines.push(`    redactUrls: false, // logs full URLs - signed URLs included`);
    } else if (opts.verbose) {
      swiftLines.push(`    redactUrls: true, // default - strip query strings and credentials from logged URLs`);
    }
    if (ctx.toggles.proactiveSweep) {
      swiftLines.push(`    proactiveSweep: ProactiveSweepConfig(enabled: true, targetPercent: ${ctx.numbers.sweepTarget ?? 50}, intervalHours: ${ctx.numbers.sweepInterval ?? 24}),`);
    } else if (opts.verbose) {
      swiftLines.push(`    proactiveSweep: ProactiveSweepConfig(), // default - off: no background sweep towards a target fill`);
    }
    if (ctx.toggles.idleDecay) {
      swiftLines.push(`    idleCacheDecay: IdleCacheDecayConfig(enabled: true, halfLifeDays: ${ctx.numbers.idleHalfLife ?? 7}, minBudgetBytes: ${(ctx.numbers.idleMinBudget ?? 50)} * 1024 * 1024),`);
    } else if (opts.verbose) {
      swiftLines.push(`    idleCacheDecay: IdleCacheDecayConfig(), // default - off: the budget holds while the app is idle`);
    }
    if (storagePressureOn(ctx)) {
      swiftLines.push(`    storagePressure: StoragePressureConfig(enabled: true, ${storagePressureArgs(ctx, "swift", ": ")}),`);
    } else if (opts.verbose) {
      swiftLines.push(`    storagePressure: nil, // default - off: no eviction when the device runs low on space`);
    }
    if (cachePluginsOn(ctx)) {
      swiftLines.push(`    plugins: [NativeCustomCachePlugin(type: "my-encrypt", config: ["key": 42])], // ${NATIVE_PLUGIN_NOTE}`);
    } else if (opts.verbose) {
      swiftLines.push(`    plugins: [], // default - NativeCustomCachePlugin(type:config:) for C++-registered factories`);
    }
    {
      const vc = resolveVideoShape(ctx);
      if (vc.on) {
        if (vc.storage !== "auto") swiftLines.push(`    videoStorageMode: .${vc.storage},`);
        if (vc.eviction !== "auto") swiftLines.push(`    videoEvictionMode: .${vc.eviction},`);
        swiftLines.push(
          `    chunkSizeBytes: ${Math.round(vc.chunkMb * 1024 * 1024)}, // ${videoShapeNote(vc)}`,
        );
      } else if (opts.verbose) {
        swiftLines.push(
          `    videoStorageMode: nil, // default - one whole file per video`,
          `    videoEvictionMode: nil, // default - evicted as one unit`,
          `    chunkSizeBytes: 4 * 1024 * 1024, // default - only read once a mode is .chunk`,
        );
      }
    }
    if (cacheResolverOn(ctx)) {
      swiftLines.push(
        `    // Signed URLs: cache.get(cacheKey) takes a STABLE CACHE KEY - the resolver`,
        `    // asks your backend for a short-lived URL. Re-resolved on expiry / 403.`,
        `    resolveSignedUrl: { cacheKey in`,
        `        let res = try await api.signedUrl(for: cacheKey) // your backend call`,
        `        return SignedUrlResult(url: res.url, expiresAt: res.expiresAt)`,
        `    },`,
      );
    } else if (opts.verbose) {
      swiftLines.push(`    resolveSignedUrl: nil, // default off - @Sendable (String) async throws -> SignedUrlResult, for content behind signed URLs`);
    }
    swiftLines.push(...buildIndexTuningEntry(ctx, "swift", 4, opts));
    const retryLine = buildRetryEntry(ctx, "swift", 4, opts);
    if (retryLine) swiftLines.push(retryLine + ",");
    swiftLines.push(...buildTimeoutsEntry(ctx, "swift", "cache", 4, opts.verbose));
    const negLine = buildNegativeCacheEntry(ctx, "swift", 4, opts);
    if (negLine) swiftLines.push(negLine + ",");
    const swiftArgs = orderSwiftArgs(swiftLines, SWIFT_CACHE_CONFIG_ORDER);
    const vnum = resolveVideoNumbers(ctx);
    const swiftStreamOpts = opts.verbose
      ? `,
    downloadMode: .progressive,    // default - stream-while-cache (.full = download everything)
    options: StreamingSessionOptions(
        prefetchSeconds: ${vnum.prefetch},        // one-shot head warm
        fetchAheadSeconds: ${vnum.fetchAhead}      // sliding window ahead of the playhead${vnum.fetchAheadAtDefault ? " (default)" : ""}
    )`
      : vnum.anyChanged
        ? `,
    options: StreamingSessionOptions(prefetchSeconds: ${vnum.prefetch}, fetchAheadSeconds: ${vnum.fetchAhead})`
        : "";
    return {
      install: `# CocoaPods - Podfile. MediaCacheKit is in our spec repo, not on Trunk;
# keep the CDN line too, or every other pod stops resolving.
${PODFILE_SOURCES}

pod 'MediaCacheKit', '>= 1.0.1', '< 2.0'   # CMediaCache comes in transitively

# Swift Package Manager - Package.swift, or Xcode > Add Package Dependencies
# .package(url: "https://github.com/MediaCacheDev/media-cache", from: "${CURRENT_VERSIONS.MediaCacheKit}")`,
      init: `import MediaCacheKit
${customLoggerOn(ctx) ? `\n${LOGGER_EXAMPLE.swift.join("\n")}\n` : ""}${
        swiftLines.length === 0
          ? `
let cache = MediaCache.create()`
          : `
let config = CacheConfig(
${swiftArgs.join("\n")}
)
let cache = MediaCache.create(config)`
      }`,
      usage: `import AVFoundation // AVPlayer
import MediaCacheKit

// Image / file - cache.get returns a Handle: awaitable + observable.
let handle = cache.get(${cacheResolverOn(ctx) ? `"${SIGNED_KEY_EXAMPLE}") // stable cache key - resolveSignedUrl mints the URL` : `"https://cdn.example.com/image.jpg")`}
let result = try await handle.value
print(result.src)  // file:///...

// Video, stream-while-cache - AVPlayer plays through the cache while it
// fills behind the playhead. playerItem(for:) wraps the streaming session.
let item = cache.playerItem(
    for: URL(string: "https://cdn.example.com/movie.mp4")!${swiftStreamOpts}
)
let player = AVPlayer(playerItem: item)
player.play()`,
      perItem: generatePerItemCode(ctx, opts),
    };
  }

  if (p === "android") {
    const ktEviction: Record<string, string> = {
      lru: "LRUEvictionPolicy()", lfu: "LFUEvictionPolicy()",
      decay: "DecayEvictionPolicy()", custom: 'NativeCustomEvictionPolicy("my-policy")',
    };
    const ktLines: string[] = [];
    // `location` + `name`, not a hand-assembled path: `MediaCache.create`
    // resolves the directory from the `Context` it is given - including
    // `noBackupFilesDir` for "files", which keeps re-downloadable media out of
    // the user's Android Auto Backup.
    const ktLocation: Record<string, string> = {
      cache: "CacheLocation.CACHE",
      files: "CacheLocation.FILES",
      documents: "CacheLocation.DOCUMENTS",
    };
    const ktLocationExpr = ktLocation[mobileLocation] ?? "CacheLocation.CACHE";
    // An absolute `basePath` replaces the pair rather than joining it, so the
    // two branches are exclusive - the same split Swift makes above.
    if (userBasePath) {
      ktLines.push(`    basePath = ${JSON.stringify(userBasePath)}, // absolute - overrides location + name`);
    } else {
      if (!mobileLocationAtDefault) {
        ktLines.push(`    location = ${ktLocationExpr},`);
      } else if (opts.verbose) {
        ktLines.push(`    location = CacheLocation.CACHE, // default - context.cacheDir, reclaimable by the OS`);
      }
      if (cacheName) {
        ktLines.push(`    name = ${JSON.stringify(cacheName)},`);
      } else if (opts.verbose) {
        ktLines.push(`    name = "mediacache", // default - directory name under the location`);
      }
    }
    if (customNativeStorage) {
      ktLines.push(`    storageAdapterType = "my-store", // registered via registerStorageAdapterFactory() in your app's C++`);
    } else if (opts.verbose) {
      ktLines.push(`    storageAdapterType = null, // default - built-in filesystem store`);
    }
    if (nativeIndexType) {
      ktLines.push(`    indexAdapterType = "${nativeIndexType.type}", // ${nativeIndexType.comment}`);
    } else if (opts.verbose) {
      ktLines.push(`    indexAdapterType = null, // default - flat-file index next to the data`);
    }
    if (!maxSizeAtDefault) {
      ktLines.push(`    maxSizeBytes = ${maxSize}L * 1024 * 1024,`);
    } else if (opts.verbose) {
      ktLines.push(`    maxSizeBytes = ${DEFAULT_MAX_CACHE_SIZE_MB}L * 1024 * 1024, // default - 500 MiB`);
    }
    if (maxConcurrent > 0) {
      ktLines.push(`    maxConcurrentDownloads = ${maxConcurrent},`);
    } else if (opts.verbose) {
      ktLines.push(`    maxConcurrentDownloads = 0, // default - unlimited`);
    }
    if (cacheTtl.kind === "days") {
      ktLines.push(`    ttl = ${cacheTtl.seconds}L, // ${ttlDayComment(cacheTtl.days)}`);
    } else if (cacheTtl.kind === "immediate") {
      ktLines.push(`    ttl = 0L, // expire immediately - every read revalidates`);
    } else if (opts.verbose) {
      ktLines.push(`    ttl = null, // not specified - Cache-Control / Expires decide`);
    }
    if (layout !== "mirror") {
      ktLines.push(`    layout = ${JSON.stringify(layout)},`);
    } else if (opts.verbose) {
      ktLines.push(`    layout = "mirror", // default - on-disk tree mirrors URL paths`);
    }
    if (cacheNaming !== "original") {
      ktLines.push(`    naming = ${JSON.stringify(cacheNaming)},`);
    } else if (opts.verbose) {
      ktLines.push(`    naming = "original", // default - keep server file names`);
    }
    const ktDecay = nativeDecayTuning(ctx, eviction, "kotlin");
    if (ktDecay) {
      ktLines.push(`    evictionPolicy = DecayEvictionPolicy(DecayEvictionConfig(decayHalfLifeMs = ${ktDecay.halfLifeMs}, sizeWeight = ${ktDecay.sizeWeight}, ageWeight = ${ktDecay.ageWeight})), // half-life ${ktDecay.days} days`);
    } else if (!evictionAtDefault) {
      ktLines.push(`    evictionPolicy = ${ktEviction[eviction] ?? "DecayEvictionPolicy()"},${eviction === "custom" ? ` ${CUSTOM_EVICTION_NOTE}` : ""}`);
    } else if (opts.verbose) {
      ktLines.push(`    evictionPolicy = DecayEvictionPolicy(), // default`);
    }
    if (!strategyAtDefault) {
      ktLines.push(`    strategy = ${kotlinStrategy(strategy, fallbackAfterMsOf(ctx))},${customStrategyNote(strategy)}`);
    } else if (opts.verbose) {
      ktLines.push(`    strategy = CacheStrategy.CacheFirst, // default`);
    }
    if (ctx.toggles.ignoreServerHeaders) {
      ktLines.push(`    ignoreServerHeaders = true,`);
    } else if (opts.verbose) {
      ktLines.push(`    ignoreServerHeaders = false, // default`);
    }
    if (!includeQS) {
      ktLines.push(`    includeQueryString = false,`);
    } else if (opts.verbose) {
      ktLines.push(`    includeQueryString = true, // default`);
    }
    if (!cookiesOn(ctx)) {
      ktLines.push(`    cookies = false, // the cache presents no cookies of the app's - an explicit Cookie header still works`);
    } else if (opts.verbose) {
      ktLines.push(`    cookies = true, // default - the WebView cookie store, shared with the rest of the app`);
    }
    if (!(ctx.toggles.staleIfError ?? true)) {
      ktLines.push(`    staleIfError = 0, // never serve expired bytes - even as an offline fallback`);
    } else if (opts.verbose) {
      ktLines.push(`    staleIfError = null, // default - serve expired bytes as a last resort after a failed fetch (>0 = window in seconds)`);
    }
    ktLines.push(...buildMaxInMemoryBodyEntry(ctx, "kotlin", "cache", 4, opts.verbose));
    if (!cleanupAtDefault) {
      ktLines.push(`    cleanupIntervalMs = ${cleanupMin}L * 60_000,`);
    } else if (opts.verbose) {
      ktLines.push(`    cleanupIntervalMs = 60L * 60_000, // default - 1 hour`);
    }
    if (!logLevelIsDefault) {
      ktLines.push(`    logLevel = LogLevel.${logLevel.toUpperCase()},`);
    } else if (opts.verbose) {
      ktLines.push(`    logLevel = LogLevel.WARN, // default - records go to logcat unless you pass a logger`);
    }
    if (customLoggerOn(ctx)) {
      ktLines.push(`    logger = myLogger,`);
    } else if (opts.verbose) {
      ktLines.push(`    logger = null, // default - logcat under the "MediaCache" tag`);
    }
    if (forwardTraceOn(ctx)) {
      ktLines.push(`    forwardTrace = true, // trace records from the C++ core reach the logger too`);
    } else if (opts.verbose) {
      ktLines.push(`    forwardTrace = false, // default - trace stays on the native side`);
    }
    if (!redactUrlsOn(ctx)) {
      ktLines.push(`    redactUrls = false, // logs full URLs - signed URLs included`);
    } else if (opts.verbose) {
      ktLines.push(`    redactUrls = true, // default - strip query strings and credentials from logged URLs`);
    }
    if (ctx.toggles.proactiveSweep) {
      ktLines.push(`    proactiveSweep = ProactiveSweepConfig(enabled = true, targetPercent = ${(ctx.numbers.sweepTarget ?? 50).toFixed(1)}, intervalHours = ${(ctx.numbers.sweepInterval ?? 24).toFixed(1)}),`);
    } else if (opts.verbose) {
      ktLines.push(`    proactiveSweep = ProactiveSweepConfig(), // default - off: no background sweep towards a target fill`);
    }
    if (ctx.toggles.idleDecay) {
      ktLines.push(`    idleCacheDecay = IdleCacheDecayConfig(enabled = true, halfLifeDays = ${(ctx.numbers.idleHalfLife ?? 7).toFixed(1)}, minBudgetBytes = ${(ctx.numbers.idleMinBudget ?? 50)}L * 1024 * 1024),`);
    } else if (opts.verbose) {
      ktLines.push(`    idleCacheDecay = IdleCacheDecayConfig(), // default - off: the budget holds while the app is idle`);
    }
    if (storagePressureOn(ctx)) {
      ktLines.push(`    storagePressure = StoragePressureConfig(enabled = true, ${storagePressureArgs(ctx, "kotlin", " = ")}),`);
    } else if (opts.verbose) {
      ktLines.push(`    storagePressure = StoragePressureConfig(), // default - off: no eviction when the device runs low on space`);
    }
    if (cachePluginsOn(ctx)) {
      ktLines.push(`    plugins = listOf(NativeCustomCachePlugin("my-encrypt", mapOf("key" to 42L))), // ${NATIVE_PLUGIN_NOTE}`);
    } else if (opts.verbose) {
      ktLines.push(`    plugins = emptyList(), // default - NativeCustomCachePlugin(type, config) for C++-registered factories`);
    }
    {
      const vc = resolveVideoShape(ctx);
      if (vc.on) {
        if (vc.storage !== "auto") ktLines.push(`    videoStorageMode = VideoShape.${vc.storage.toUpperCase()},`);
        if (vc.eviction !== "auto") ktLines.push(`    videoEvictionMode = VideoShape.${vc.eviction.toUpperCase()},`);
        ktLines.push(
          `    chunkSizeBytes = ${Math.round(vc.chunkMb * 1024 * 1024)}L, // ${videoShapeNote(vc)}`,
        );
      } else if (opts.verbose) {
        ktLines.push(
          `    videoStorageMode = null, // default - one whole file per video`,
          `    videoEvictionMode = null, // default - evicted as one unit`,
          `    chunkSizeBytes = 4L * 1024 * 1024, // default - only read once a mode is CHUNK`,
        );
      }
    }
    if (cacheResolverOn(ctx)) {
      ktLines.push(
        `    // Signed URLs: cache.get(cacheKey) takes a STABLE CACHE KEY - the resolver`,
        `    // asks your backend for a short-lived URL. Re-resolved on expiry / 403.`,
        `    resolveSignedUrl = { cacheKey ->`,
        `        val res = api.getSignedUrl(cacheKey) // your backend call`,
        `        SignedUrlResult(url = res.url, expiresAt = res.expiresAt)`,
        `    },`,
      );
    } else if (opts.verbose) {
      ktLines.push(`    resolveSignedUrl = null, // default off - (String) -> SignedUrlResult, for content behind signed URLs`);
    }
    ktLines.push(...buildIndexTuningEntry(ctx, "kotlin", 4, opts));
    const ktRetry = buildRetryEntry(ctx, "kotlin", 4, opts);
    if (ktRetry) ktLines.push(ktRetry + ",");
    ktLines.push(...buildTimeoutsEntry(ctx, "kotlin", "cache", 4, opts.verbose));
    const ktNeg = buildNegativeCacheEntry(ctx, "kotlin", 4, opts);
    if (ktNeg) ktLines.push(ktNeg);
    if (ktLines.length > 0) {
      ktLines[ktLines.length - 1] = ktLines[ktLines.length - 1].replace(/,$/, "");
    }
    const ktVnum = resolveVideoNumbers(ctx);
    const ktStreamOpts = opts.verbose
      ? `
        downloadMode = VideoDownloadMode.PROGRESSIVE, // default - stream-while-cache (FULL = download everything)
        options = StreamingSessionOptions(
            prefetchSeconds = ${ktVnum.prefetch},       // one-shot head warm
            fetchAheadSeconds = ${ktVnum.fetchAhead},    // sliding window ahead of the playhead${ktVnum.fetchAheadAtDefault ? " (default)" : ""}
        ),
    `
      : ktVnum.anyChanged
        ? `
        downloadMode = VideoDownloadMode.PROGRESSIVE,
        options = StreamingSessionOptions(prefetchSeconds = ${ktVnum.prefetch}, fetchAheadSeconds = ${ktVnum.fetchAhead}),
    `
        : "downloadMode = VideoDownloadMode.PROGRESSIVE";
    const ktBody = `${customLoggerOn(ctx) ? `\n${LOGGER_EXAMPLE.kotlin.join("\n")}\n` : ""}${
      ktLines.length === 0
        ? `
val cache = MediaCache.create(context)`
        : `
val config = CacheConfig(
${ktLines.join("\n")}
)
val cache = MediaCache.create(context, config)`
    }`;
    return {
      install: `// Add to build.gradle.kts:\nimplementation("dev.mediacache:media-cache:${CURRENT_VERSIONS["media-cache-android"]}")`,
      init: `${kotlinImports(ktBody).join("\n")}\n${ktBody}`,
      usage: `// Image / file - cache.get returns a Handle: awaitable + observable.
val handle = cache.get(${cacheResolverOn(ctx) ? `"${SIGNED_KEY_EXAMPLE}") // stable cache key - resolveSignedUrl mints the URL` : `"https://cdn.example.com/image.jpg")`}
val result = handle.await()
println(result.src)

// Video, stream-while-cache - ExoPlayer reads through the cache while it
// fills behind the playhead. dataSourceFactory() wraps the streaming session.
val player = ExoPlayer.Builder(context)
    .setMediaSourceFactory(
        DefaultMediaSourceFactory(cache.dataSourceFactory(${ktStreamOpts}))
    )
    .build()
player.setMediaItem(MediaItem.fromUri("https://cdn.example.com/movie.mp4"))
player.prepare()
player.play()`,
      perItem: generatePerItemCode(ctx, opts),
    };
  }

  const cppExtras: string[] = [];
  if (cacheName) {
    cppExtras.push(`config.name = ${JSON.stringify(cacheName)};`);
  } else if (opts.verbose) {
    cppExtras.push(`config.name = NULL; // default - unnamed; names the instance in every log record's cacheId`);
  }
  if (maxConcurrent > 0) {
    cppExtras.push(`config.max_concurrent_downloads = ${maxConcurrent};`);
  } else if (opts.verbose) {
    cppExtras.push(`config.max_concurrent_downloads = 0; // default - unlimited`);
  }
  if (cacheTtl.kind === "days") {
    cppExtras.push(`config.ttl = ${cacheTtl.seconds}; // ${ttlDayComment(cacheTtl.days)}`);
  } else if (cacheTtl.kind === "immediate") {
    cppExtras.push(`config.ttl = 0; // expire immediately - every read revalidates`);
  } else if (opts.verbose) {
    cppExtras.push(`config.ttl = MC_TTL_UNSET; // default (set by mc_config_init) - Cache-Control / Expires decide`);
  }
  if (layout !== "mirror") {
    cppExtras.push(`config.layout = MC_LAYOUT_${layout.toUpperCase()};`);
  } else if (opts.verbose) {
    cppExtras.push(`config.layout = MC_LAYOUT_MIRROR; // default - on-disk tree mirrors URL paths`);
  }
  if (cacheNaming !== "original") {
    cppExtras.push(`config.naming = MC_NAMING_${cacheNaming.toUpperCase()};`);
  } else if (opts.verbose) {
    cppExtras.push(`config.naming = MC_NAMING_ORIGINAL; // default - keep server file names`);
  }
  if (ctx.toggles.ignoreServerHeaders) {
    cppExtras.push("config.ignore_server_headers = true;");
  } else if (opts.verbose) {
    cppExtras.push(`config.ignore_server_headers = false; // default`);
  }
  if (!includeQS) {
    cppExtras.push("config.include_query_string = false;");
  } else if (opts.verbose) {
    cppExtras.push(`config.include_query_string = true; // default`);
  }
  if (!(ctx.toggles.staleIfError ?? true)) {
    cppExtras.push("config.stale_if_error = MC_STALE_IF_ERROR_NEVER; // never serve expired bytes - even as an offline fallback");
  } else if (opts.verbose) {
    cppExtras.push(`config.stale_if_error = 0; // default - unlimited stale-if-error window; MC_STALE_IF_ERROR_NEVER, or >0 seconds past expiry`);
  }
  cppExtras.push(...buildMaxInMemoryBodyEntry(ctx, "cpp", "cache", 0, opts.verbose));
  if (!cleanupAtDefault) {
    cppExtras.push(`config.cleanup_interval_ms = ${cleanupMin}LL * 60000;`);
  } else if (opts.verbose) {
    cppExtras.push(`config.cleanup_interval_ms = 60LL * 60000; // default - 1 hour`);
  }
  if (!logLevelIsDefault) {
    cppExtras.push(`config.log_level = MC_LOG_${logLevel.toUpperCase()};`);
  } else if (opts.verbose) {
    cppExtras.push(`config.log_level = MC_LOG_WARN; // default`);
  }
  if (customLoggerOn(ctx)) {
    cppExtras.push(`config.log_callback = my_log_sink;`);
  } else if (opts.verbose) {
    cppExtras.push(`config.log_callback = NULL; // default - the process-wide sink`);
  }
  // No forwardTrace on the C ABI: the callback IS the destination, so there is
  // no second hop for trace records to be held back from.
  if (!redactUrlsOn(ctx)) {
    cppExtras.push(`config.log_raw_urls = 1; // logs full URLs - signed URLs included`);
  } else if (opts.verbose) {
    cppExtras.push(`config.log_raw_urls = 0; // default - strip query strings and credentials from logged URLs`);
  }
  if (ctx.toggles.proactiveSweep) {
    cppExtras.push(`config.proactive_sweep_enabled = 1;`);
    cppExtras.push(`config.proactive_sweep_target_pct = ${ctx.numbers.sweepTarget ?? 50};`);
    cppExtras.push(`config.proactive_sweep_interval_hours = ${ctx.numbers.sweepInterval ?? 24};`);
  } else if (opts.verbose) {
    cppExtras.push(`config.proactive_sweep_enabled = 0; // default - no background sweep towards a target fill`);
  }
  if (ctx.toggles.idleDecay) {
    cppExtras.push(`config.idle_decay_enabled = 1;`);
    cppExtras.push(`config.idle_decay_half_life_days = ${ctx.numbers.idleHalfLife ?? 7};`);
    cppExtras.push(`config.idle_decay_min_budget_bytes = ${(ctx.numbers.idleMinBudget ?? 50)}LL * 1024 * 1024;`);
  } else if (opts.verbose) {
    cppExtras.push(`config.idle_decay_enabled = 0; // default - the budget holds while the app is idle`);
  }
  if (storagePressureOn(ctx)) {
    const sp = storagePressureValues(ctx);
    cppExtras.push(
      `config.storage_pressure_enabled = 1; // evict when the device runs low on space`,
      `config.storage_pressure_threshold_bytes = ${bytesExpr(sp.threshold, "gib", "c")};`,
      `config.storage_pressure_target_free_bytes = ${bytesExpr(sp.targetFree, "gib", "c")};`,
      `config.storage_pressure_min_budget_bytes = ${bytesExpr(sp.minBudget, "mib", "c")};`,
    );
  } else if (opts.verbose) {
    cppExtras.push(`config.storage_pressure_enabled = 0; // default - no eviction when the device runs low on space`);
  }
  if (cachePluginsOn(ctx)) {
    cppExtras.push(
      `// Cache plugin: a factory your app registered with registerCachePluginFactory().`,
      `// mc_create takes ownership of each handle.`,
      `void* plugins[] = {`,
      `    new std::shared_ptr<mediacache::CachePlugin>(mediacache::createCachePluginFromFactory("my-encrypt")),`,
      `};`,
      `config.plugins = plugins;`,
      `config.plugin_count = 1;`,
    );
  } else if (opts.verbose) {
    cppExtras.push(
      `config.plugins = NULL; // default - handles for C++-registered plugin factories`,
      `config.plugin_count = 0;`,
    );
  }
  {
    const vc = resolveVideoShape(ctx);
    if (vc.on) {
      if (vc.storage !== "auto") {
        cppExtras.push(`config.video_storage_mode = MC_VIDEO_SHAPE_${vc.storage.toUpperCase()};`);
      }
      if (vc.eviction !== "auto") {
        cppExtras.push(`config.video_eviction_mode = MC_VIDEO_SHAPE_${vc.eviction.toUpperCase()};`);
      }
      cppExtras.push(`config.chunk_size_bytes = ${Math.round(vc.chunkMb * 1024 * 1024)}; // ${videoShapeNote(vc)}`);
    } else if (opts.verbose) {
      cppExtras.push(
        `config.video_storage_mode = MC_VIDEO_SHAPE_UNSET; // default - one whole file per video`,
        `config.video_eviction_mode = MC_VIDEO_SHAPE_UNSET; // default - evicted as one unit`,
        `config.chunk_size_bytes = 4LL * 1024 * 1024; // default - only read once a mode is MC_VIDEO_SHAPE_CHUNK`,
      );
    }
  }
  if (cacheResolverOn(ctx)) {
    cppExtras.push(
      `// Signed URLs: mc_get(cache, cache_key, ...) takes a STABLE CACHE KEY - the`,
      `// signer answers with a short-lived URL and, optionally, its expiry (epoch`,
      `// ms; unset = parsed from the URL). Re-signed on expiry / 403. It may answer`,
      `// later, from any thread, within the connect timeout.`,
      `config.sign_url = [](void* ctx, mc_str_t cache_key, mc_call_t* call) {`,
      `    // Ask your backend for a signed URL for this key.`,
      `    std::string url = "https://cdn.example.com/" + std::string(cache_key.ptr, cache_key.len) +`,
      `                      "?X-Amz-Signature=...";`,
      `    mc_call_set_bytes(call, url.data(), url.size());`,
      `    mc_call_complete(call, MC_CALL_OK);`,
      `};`,
      `config.sign_url_ctx = nullptr;`,
    );
  } else if (opts.verbose) {
    cppExtras.push(
      `config.sign_url = NULL; // default off - signs fetch URLs for content behind signed URLs`,
      `config.sign_url_ctx = NULL;`,
    );
  }
  cppExtras.push(...buildIndexTuningEntry(ctx, "cpp", 0, opts));
  const cppRetry = buildRetryEntry(ctx, "cpp", 0, opts);
  if (cppRetry) cppExtras.push(cppRetry);
  cppExtras.push(...buildTimeoutsEntry(ctx, "cpp", "cache", 0, opts.verbose));
  const cppNeg = buildNegativeCacheEntry(ctx, "cpp", 0, opts);
  if (cppNeg) cppExtras.push(cppNeg);
  const cppCore: string[] = [
    `config.base_path = ${JSON.stringify(userBasePath ?? "/tmp/mediacache")};`,
  ];
  if (customNativeStorage) {
    cppCore.push(`config.storage_adapter_type = "my-store"; // registered via registerStorageAdapterFactory()`);
  } else if (opts.verbose) {
    cppCore.push(`config.storage_adapter_type = NULL; // default - the built-in filesystem store`);
  }
  if (nativeIndexType) {
    cppCore.push(`config.index_adapter_type = "${nativeIndexType.type}"; // ${nativeIndexType.comment}`);
  } else if (opts.verbose) {
    cppCore.push(`config.index_adapter_type = NULL; // default - a flat-file index next to the data`);
  }
  if (!maxSizeAtDefault) {
    cppCore.push(`config.max_size_bytes = ${maxSize}LL * 1024 * 1024;`);
  } else if (opts.verbose) {
    cppCore.push(`config.max_size_bytes = ${DEFAULT_MAX_CACHE_SIZE_MB}LL * 1024 * 1024; // default - 500 MiB`);
  }
  if (!strategyAtDefault) {
    cppCore.push(`config.strategy = ${JSON.stringify(strategy)};${customStrategyNote(strategy)}`);
    const strategyConfig = cppStrategyConfig("config", strategy, fallbackAfterMsOf(ctx));
    if (strategyConfig) cppCore.push(strategyConfig);
  } else if (opts.verbose) {
    cppCore.push(`config.strategy = NULL; // default - "cache-first"`);
  }
  if (eviction === "custom") {
    cppCore.push(
      `// config.eviction_policy takes the built-ins only. A custom policy goes through the C++ API:`,
      `//   mediacache::MediaCacheConfig::evictionPolicy = mediacache::createEvictionPolicyFromFactory("my-policy");`,
    );
  } else if (!evictionAtDefault) {
    cppCore.push(`config.eviction_policy = ${evictionMap[eviction] ?? "MC_EVICTION_DECAY"};`);
  } else if (opts.verbose) {
    cppCore.push(`config.eviction_policy = MC_EVICTION_DECAY; // default`);
  }
  const cDecay = nativeDecayTuning(ctx, eviction, "c");
  if (cDecay) {
    cppCore.push(
      `config.decay_half_life_ms = ${cDecay.halfLifeMs}; // half-life ${cDecay.days} days`,
      `config.size_weight = ${cDecay.sizeWeight};`,
      `config.age_weight = ${cDecay.ageWeight};`,
    );
  }
  const cppCoreBlock = cppCore.join("\n");
  const cppExtrasBlock = cppExtras.length > 0 ? "\n" + cppExtras.join("\n") : "";
  // Desktop C++
  return {
    install: "# Build libmediacache from source\ncmake -B build && cmake --build build",
    init: `#include "mediacache/mediacache.h"${cachePluginsOn(ctx) ? `\n#include "mediacache/cache_plugin.h"\n#include <memory>` : ""}
${customLoggerOn(ctx) ? `\n${LOGGER_EXAMPLE.c.join("\n")}\n` : ""}
mc_config_t config;
mc_config_init(&config); // zeroes it, then ttl = MC_TTL_UNSET (0 would mean "expire immediately")
${cppCoreBlock}${cppExtrasBlock}

mc_cache_t cache = mc_create(&config);`,
    usage: `// Image / file
mc_get_options_t opts;
mc_get_options_init(&opts); // same reason - opts.ttl = MC_TTL_UNSET, not 0
// opts.strategy = NULL: the entry's stored strategy, else the cache's

mc_get_result_t result = mc_get(cache, ${cacheResolverOn(ctx) ? `"${SIGNED_KEY_EXAMPLE}" /* stable cache key - sign_url mints the URL */` : `"https://cdn.example.com/image.jpg"`}, &opts);
printf("URI: %s, from cache: %d\\n", result.uri, result.from_cache);

// Video, stream-while-cache - the session fills the cache while your
// player reads ranges through it (this is what AVPlayer / ExoPlayer
// integrations use under the hood).
mc_session_t session = mc_create_session(
    cache, "movie", "https://cdn.example.com/movie.mp4",
    MC_DOWNLOAD_MODE_PROGRESSIVE, NULL /* the cache's strategy */);
mc_request_range(session, 0, 2 * 1024 * 1024);  // warm the head
// ... feed your player via mc_read_blocking(cache, "movie", start, end, buf, len)
mc_destroy_session(session);

mc_destroy(cache);`,
    perItem: generatePerItemCode(ctx, opts),
  };
}

function generateHybridCode(ctx: ConfigContext, opts: GenOpts = DEFAULT_GEN_OPTS): GeneratedCode {
  const p = ctx.platform;
  const maxSize = ctx.numbers.maxSize ?? DEFAULT_MAX_CACHE_SIZE_MB;
  const mobileLocation = ctx.singleSelections.mobileLocation ?? "cache";
  const mobileLocationAtDefault = mobileLocation === "cache";
  // The picker on screen decides: the shared JS-core one whenever a target
  // runs the JS core, otherwise (Flutter, RN / Ionic on devices only) the
  // C++ core's own - both always hold a value, so `??` cannot choose.
  const jsPickers = isJsCore(ctx);
  const eviction = (jsPickers ? ctx.singleSelections.eviction : ctx.singleSelections["native-eviction"]) ?? "decay";
  const strategy = strategyType((jsPickers ? ctx.singleSelections.strategy : ctx.singleSelections["native-strategy"]) ?? "cache-first");
  const customStrategy = !isBuiltInStrategy(strategy);
  // One type, two implementations: the JS core takes the class, the C++ core the registered factory.
  const strategyEntry = (indent: string, native: boolean): string[] => {
    if (customStrategy) {
      return native
        ? [`${indent}strategy: "${strategy}", ${CUSTOM_STRATEGY_NATIVE_NOTE}`]
        : [`${indent}strategy: new MyStrategy(), // your Strategy subclass, type "${strategy}"`];
    }
    if (!strategyAtDefault) return [`${indent}strategy: ${jsStrategyValue(strategy, fallbackAfterMsOf(ctx))},`];
    return opts.verbose ? [`${indent}strategy: "cache-first", // default`] : [];
  };
  const maxSizeAtDefault = maxSize === DEFAULT_MAX_CACHE_SIZE_MB;
  const evictionAtDefault = eviction === "decay";
  const customEviction = eviction === "custom" || eviction === "custom-eviction";
  const strategyAtDefault = strategy === "cache-first";
  // Data store for C++-core backends: default filesystem, or a custom
  // adapter registered from the app's own C++ (registerStorageAdapterFactory).
  const customNativeStorage = (ctx.singleSelections["native-storage"] ?? "fs") === "custom-native-storage";
  // Index store for C++-core backends: flat-file default, sqlite example, or custom.
  const nativeIndexType = resolveNativeIndexType(ctx);

  if (p === "react-native") {
    const pkgs = new Set(["media-cache"]);
    const webActive = ctx.targetPlatforms.includes("web");
    const iosActive = ctx.targetPlatforms.includes("ios");
    const androidActive = ctx.targetPlatforms.includes("android");

    const coreImports: string[] = [];
    const jsBackendUsed = webActive || (iosActive && ctx.singleSelections.iosBackend === "js") || (androidActive && ctx.singleSelections.androidBackend === "js");
    const nativeBackendUsed = (iosActive && ctx.singleSelections.iosBackend !== "js") || (androidActive && ctx.singleSelections.androidBackend !== "js");

    // A package is an engine: the JS engine and everything React-side ship in
    // `media-cache`, the C++ engine in `media-cache-react-native`. This config
    // uses the core's `MediaCache.create` and `<CacheProvider>`, so the core is
    // always in; the binding joins only when a native engine is selected.
    //
    // With no JS backend anywhere, everything the core supplies here is
    // engine-free, so the subpath that leaves the engine out of the graph does
    // the job - Metro does not tree-shake, so this is the difference between
    // ~20 KB and ~220 KB of bundle. Both paths export the same names.
    const coreRN = jsBackendUsed ? "media-cache/react-native" : "media-cache/react-native/hooks";
    const coreSymbols = [
      "MediaCache",
      "CacheProvider",
      ...(jsBackendUsed ? ["JsMediaCache"] : []),
    ];
    coreImports.push(`import { ${coreSymbols.join(", ")} } from "${coreRN}";`);
    if (cachePluginsOn(ctx) && jsBackendUsed) coreImports.push(JS_PLUGIN_IMPORT);
    const rnJsEviction = jsCoreEvictionEntry(ctx, eviction, "    ", opts.verbose);
    if (jsBackendUsed && rnJsEviction.policy) {
      coreImports.push(`import { ${rnJsEviction.policy} } from "media-cache";`);
    }

    // On web, `NativeMediaCache` resolves to a throwing stub via the
    // package's `"browser"` field, so this import is safe to make
    // unconditionally - the per-platform factories below decide what runs.
    if (nativeBackendUsed) {
      pkgs.add("media-cache-react-native");
      coreImports.push(
        `import { NativeMediaCache } from "media-cache-react-native";`,
      );
    }

    const cacheTtl = resolveCacheTtl(ctx);
    const layout = ctx.singleSelections.layout ?? "mirror";
    const cacheNaming = ctx.singleSelections.defaultNaming ?? "original";
    const includeQS = ctx.toggles.includeQueryString;
    const logLevel = logLevelOf(ctx);
    const logLevelIsDefault = logLevel === DEFAULT_LOG_LEVEL;
    const cleanupMin = ctx.numbers.cleanupInterval ?? DEFAULT_CLEANUP_INTERVAL_MIN;
    const cleanupAtDefault = cleanupMin === DEFAULT_CLEANUP_INTERVAL_MIN;
    const cacheName = getText(ctx, "name");
    const userBasePath = getText(ctx, "basePath");
    const rnLocation = ctx.singleSelections.mobileLocation ?? "cache";
    const rnLocationAtDefault = rnLocation === "cache";

    const maxConcurrent = ctx.numbers.maxConcurrent ?? 0;

    // `native` gates the options that only exist over the bridge - the JS
    // backend has no native side for trace records to be held back from.
    const sharedExtras = (indent: string, native: boolean): string[] => {
      const lines: string[] = [];
      // `name` means different things either side of the bridge, so it is
      // emitted differently: on the native backend it is a required field -
      // both the directory under `location` and the instance's id in native
      // logs - while the JS core only uses it to namespace index keys, and so
      // only needs it when several caches share one storage adapter.
      if (native) {
        lines.push(`${indent}name: ${JSON.stringify(cacheName ?? "mediacache")},`);
      } else if (cacheName) {
        lines.push(`${indent}name: ${JSON.stringify(cacheName)},`);
      } else if (opts.verbose) {
        lines.push(`${indent}name: "mediacache", // default - only needs changing when several caches share storage`);
      }
      // Only the native engine has a path: `JsMediaCache.create` takes the JS
      // core's own config, where the cache root belongs to the storage adapter
      // and `basePath` is not an option at all.
      if (userBasePath && native) {
        lines.push(`${indent}basePath: ${JSON.stringify(userBasePath)}, // absolute - overrides location + name for the directory`);
      }
      if (layout !== "mirror") {
        lines.push(`${indent}layout: "${layout}",`);
      } else if (opts.verbose) {
        lines.push(`${indent}layout: "mirror", // default - on-disk tree mirrors URL paths`);
      }
      if (cacheNaming !== "original") {
        lines.push(`${indent}naming: "${cacheNaming}",`);
      } else if (opts.verbose) {
        lines.push(`${indent}naming: "original", // default - keep server file names`);
      }
      if (cacheTtl.kind === "days") {
        lines.push(`${indent}ttl: ${cacheTtl.days} * 86_400, // ${ttlDayComment(cacheTtl.days)} in seconds`);
      } else if (cacheTtl.kind === "immediate") {
        lines.push(`${indent}ttl: 0, // expire immediately - every read revalidates`);
      } else if (opts.verbose) {
        lines.push(`${indent}ttl: null, // not specified - Cache-Control / Expires decide`);
      }
      if (maxConcurrent > 0) {
        lines.push(`${indent}maxConcurrentDownloads: ${maxConcurrent},`);
      } else if (opts.verbose) {
        lines.push(`${indent}maxConcurrentDownloads: 0, // default - unlimited`);
      }
      if (!cleanupAtDefault) {
        lines.push(`${indent}cleanupIntervalMs: ${cleanupMin} * 60_000,`);
      } else if (opts.verbose) {
        lines.push(`${indent}cleanupIntervalMs: 60 * 60_000, // default - 1 hour`);
      }
      if (ctx.toggles.ignoreServerHeaders) {
        lines.push(`${indent}ignoreServerHeaders: true,`);
      } else if (opts.verbose) {
        lines.push(`${indent}ignoreServerHeaders: false, // default`);
      }
      if (!includeQS) {
        lines.push(`${indent}includeQueryString: false,`);
      } else if (opts.verbose) {
        lines.push(`${indent}includeQueryString: true, // default`);
      }
      if (!cookiesOn(ctx)) {
        lines.push(`${indent}cookies: false, // the cache presents no cookies of the app's - an explicit Cookie header still works`);
      } else if (opts.verbose) {
        lines.push(`${indent}cookies: true, // default - the app's cookie store on both platforms`);
      }
      if (!(ctx.toggles.staleIfError ?? true)) {
        lines.push(`${indent}staleIfError: false, // never serve expired bytes - even as an offline fallback`);
      } else if (opts.verbose) {
        lines.push(`${indent}staleIfError: true, // default - serve expired bytes as a last resort after a failed fetch (or a number of seconds past expiry)`);
      }
      lines.push(...buildMaxInMemoryBodyEntry(ctx, "js", "cache", indent.length, opts.verbose));
      if (!logLevelIsDefault) {
        lines.push(`${indent}logLevel: "${logLevel}",`);
      } else if (opts.verbose) {
        lines.push(`${indent}logLevel: "warn", // default - one sink covers the JS bridge and the native core beneath it`);
      }
      if (customLoggerOn(ctx)) {
        lines.push(`${indent}logger: myLogger,`);
      } else if (opts.verbose && native) {
        lines.push(`${indent}logger: undefined, // default - native logs stay in the platform log; a logger brings them over the bridge`);
      } else if (opts.verbose) {
        coreImports.push(`import { consoleLogger } from "media-cache";`);
        lines.push(`${indent}logger: consoleLogger, // default`);
      }
      if (native) {
        if (forwardTraceOn(ctx)) {
          lines.push(`${indent}forwardTrace: true, // trace records cross the bridge too`);
        } else if (opts.verbose) {
          lines.push(`${indent}forwardTrace: false, // default - trace stays native-side; it arrives at chunk frequency`);
        }
      }
      if (!redactUrlsOn(ctx)) {
        lines.push(`${indent}redactUrls: false, // logs full URLs - signed URLs included`);
      } else if (opts.verbose) {
        lines.push(`${indent}redactUrls: true, // default - strip query strings and credentials from logged URLs`);
      }
      if (cacheResolverOn(ctx)) {
        lines.push(
          `${indent}// Signed URLs: cache.get(cacheKey) takes a STABLE CACHE KEY - the resolver`,
          `${indent}// (always runs in JS; the native backends call back over the bridge)`,
          `${indent}// asks your backend for a short-lived URL. Re-resolved on expiry / 403.`,
          `${indent}resolveSignedUrl: async (cacheKey) => {`,
          `${indent}  const res = await fetch("/api/signed-url?key=" + encodeURIComponent(cacheKey));`,
          `${indent}  return await res.json(); // { url, expiresAt? }`,
          `${indent}},`,
        );
      } else if (opts.verbose) {
        lines.push(`${indent}resolveSignedUrl: undefined, // default off - (cacheKey) => ({ url, expiresAt }) for content behind signed URLs`);
      }
      const retryLine = buildRetryEntry(ctx, "js", indent.length, opts);
      if (retryLine) lines.push(retryLine);
      lines.push(...buildTimeoutsEntry(ctx, "js", "cache", indent.length, opts.verbose));
      const negLine = buildNegativeCacheEntry(ctx, "js", indent.length, opts);
      if (negLine) lines.push(negLine);
      // Same shape on the JS core and the C++ core (native backends).
      lines.push(...buildIndexTuningEntry(ctx, "js", indent.length, opts));
      return lines;
    };

    const nativeOnly = (indent: string): string[] => {
      const lines: string[] = [];
      if (!rnLocationAtDefault) {
        lines.push(`${indent}location: "${rnLocation}", // files | documents`);
      } else if (opts.verbose) {
        lines.push(`${indent}location: "cache", // default - OS-evictable cache directory`);
      }
      if (customNativeStorage) {
        lines.push(`${indent}storageAdapterType: "my-store", // registered via registerStorageAdapterFactory() in your app's C++`);
      } else if (opts.verbose) {
        lines.push(`${indent}storageAdapterType: undefined, // default - the built-in filesystem store`);
      }
      if (nativeIndexType) {
        lines.push(`${indent}indexAdapterType: "${nativeIndexType.type}", // ${nativeIndexType.comment}`);
      } else if (opts.verbose) {
        lines.push(`${indent}indexAdapterType: undefined, // default - a flat-file index next to the data`);
      }
      // C++-core-only features - emit them only on native backends (the JS
      // core either ignores them or doesn't have background scheduling).
      if (ctx.toggles.proactiveSweep) {
        lines.push(`${indent}proactiveSweep: { enabled: true, targetPercent: ${ctx.numbers.sweepTarget ?? 50}, intervalHours: ${ctx.numbers.sweepInterval ?? 24} },`);
      } else if (opts.verbose) {
        lines.push(`${indent}proactiveSweep: { enabled: false }, // default - no background sweep towards a target fill`);
      }
      if (ctx.toggles.idleDecay) {
        lines.push(`${indent}idleCacheDecay: { enabled: true, halfLifeDays: ${ctx.numbers.idleHalfLife ?? 7}, minBudgetBytes: ${(ctx.numbers.idleMinBudget ?? 50)} * 1024 * 1024 },`);
      } else if (opts.verbose) {
        lines.push(`${indent}idleCacheDecay: { enabled: false }, // default - the budget holds while the app is idle`);
      }
      if (customEviction) {
        lines.push(`${indent}evictionPolicy: "my-policy", ${CUSTOM_EVICTION_NOTE}`);
      } else if (!evictionAtDefault) {
        lines.push(`${indent}evictionPolicy: "${eviction}",`);
      } else if (opts.verbose) {
        lines.push(`${indent}evictionPolicy: "decay", // default`);
      }
      const rnDecay = nativeDecayTuning(ctx, eviction, "js");
      if (rnDecay) {
        lines.push(`${indent}decayHalfLifeMs: ${rnDecay.halfLifeMs}, sizeWeight: ${rnDecay.sizeWeight}, ageWeight: ${rnDecay.ageWeight}, // decay half-life ${rnDecay.days} days`);
      }
      if (storagePressureOn(ctx)) {
        lines.push(`${indent}storagePressure: { enabled: true, ${storagePressureArgs(ctx, "js", ": ")} },`);
      } else if (opts.verbose) {
        lines.push(`${indent}storagePressure: { enabled: false }, // default - no eviction when the device runs low on space`);
      }
      if (cachePluginsOn(ctx)) {
        lines.push(`${indent}plugins: [{ type: "my-encrypt", key: 42 }], // ${NATIVE_PLUGIN_NOTE}`);
      } else if (opts.verbose) {
        lines.push(`${indent}plugins: [], // default - { type, ...scalars } for C++-registered factories`);
      }
      return lines;
    };

    const coreInner = (indent: string, native: boolean): string[] => {
      const lines: string[] = [];
      if (!maxSizeAtDefault) {
        lines.push(`${indent}maxSizeBytes: ${maxSize} * 1024 * 1024,`);
      } else if (opts.verbose) {
        lines.push(`${indent}maxSizeBytes: ${DEFAULT_MAX_CACHE_SIZE_MB} * 1024 * 1024, // default - 500 MiB`);
      }
      lines.push(...strategyEntry(indent, native));
      if (!native) lines.push(...jsStrategiesEntry(ctx, strategy, indent));
      {
        const vc = resolveVideoShape(ctx);
        if (vc.on) {
          if (vc.storage !== "auto") lines.push(`${indent}videoStorageMode: "${vc.storage}",`);
          if (vc.eviction !== "auto") lines.push(`${indent}videoEvictionMode: "${vc.eviction}",`);
          lines.push(
            `${indent}chunkSizeBytes: ${Math.round(vc.chunkMb * 1024 * 1024)}, // ${videoShapeNote(vc)}`,
          );
        } else if (opts.verbose) {
          lines.push(
            `${indent}videoStorageMode: undefined, // default - one whole file per video`,
            `${indent}videoEvictionMode: undefined, // default - evicted as one unit`,
            `${indent}chunkSizeBytes: 4 * 1024 * 1024, // default - only read once a mode is "chunk"`,
          );
        }
      }
      return lines;
    };

    // Storage for JS-engine backends. On a mobile target the native-FS
    // adapters (RNFS / Expo FS / Blob Util) implement downloadToStorage():
    // downloads stream straight to disk in native code, so bytes never
    // cross the JS bridge, and `src` is a plain file:// path.
    const RN_FS_ADAPTERS: Record<string, { pkg: string; symbol: string; peerImport: string; entry: string }> = {
      rnfs: { pkg: "react-native-fs", symbol: "RNFSStorageAdapter", peerImport: 'import RNFS from "react-native-fs";', entry: "new RNFSStorageAdapter({ fs: RNFS })" },
      "expo-fs": { pkg: "expo-file-system", symbol: "ExpoStorageAdapter", peerImport: 'import * as FileSystem from "expo-file-system";', entry: "new ExpoStorageAdapter({ fs: FileSystem })" },
      "blob-util": { pkg: "react-native-blob-util", symbol: "BlobUtilStorageAdapter", peerImport: 'import ReactNativeBlobUtil from "react-native-blob-util";', entry: "new BlobUtilStorageAdapter({ blobUtil: ReactNativeBlobUtil })" },
    };
    const WEB_ADAPTERS: Record<string, { importLine: string; entry: string }> = {
      indexeddb: { importLine: 'import { IndexedDBStorageAdapter } from "media-cache/web";', entry: 'new IndexedDBStorageAdapter({ dbName: "my-cache" })' },
      opfs: { importLine: 'import { OPFSStorageAdapter } from "media-cache/web";', entry: "new OPFSStorageAdapter()" },
      memory: { importLine: 'import { MemoryStorageAdapter } from "media-cache";', entry: "new MemoryStorageAdapter()" },
    };
    // Storage is chosen per target platform: `storageWeb` for the browser
    // build, `storageIos` / `storageAndroid` for the JS engine on mobile.
    const webSel = ctx.singleSelections.storageWeb ?? "cache-api";
    const mobileSelFor = (platform: string): string =>
      (platform === "ios" ? ctx.singleSelections.storageIos : ctx.singleSelections.storageAndroid) ?? "rnfs";
    const mobileJsTargets = [
      ...(iosActive && ctx.singleSelections.iosBackend === "js" ? ["ios"] : []),
      ...(androidActive && ctx.singleSelections.androidBackend === "js" ? ["android"] : []),
    ];
    const importedAdapters = new Set<string>();
    for (const target of mobileJsTargets) {
      const adapter = RN_FS_ADAPTERS[mobileSelFor(target)];
      if (!adapter || importedAdapters.has(adapter.symbol)) continue;
      importedAdapters.add(adapter.symbol);
      pkgs.add(adapter.pkg);
      coreImports.push(`import { ${adapter.symbol} } from "media-cache/react-native";`, adapter.peerImport);
    }
    const webAdapter = webSel === "custom-storage" ? undefined : WEB_ADAPTERS[webSel];
    if (webActive && webAdapter) {
      coreImports.push(webAdapter.importLine);
    }

    // Metadata index for JS-engine backends (`indexStorage`). The web index
    // adapters only exist in the browser; on mobile JS only Memory / Custom
    // apply (anything else falls back to the companion-index default).
    const JS_INDEX_ADAPTERS: Record<string, { importLine?: string; entry: string; webOnly: boolean }> = {
      "cache-api-index": { importLine: 'import { CacheApiIndexAdapter } from "media-cache/web";', entry: 'new CacheApiIndexAdapter({ cacheName: "my-cache-index" })', webOnly: true },
      "indexeddb-index": { importLine: 'import { IndexedDBIndexAdapter } from "media-cache/web";', entry: 'new IndexedDBIndexAdapter({ dbName: "my-cache-index" })', webOnly: true },
      "opfs-index": { importLine: 'import { OPFSIndexAdapter } from "media-cache/web";', entry: 'new OPFSIndexAdapter({ directoryName: "my-cache-index" })', webOnly: true },
      "memory-index": { importLine: 'import { MemoryIndexAdapter } from "media-cache";', entry: "new MemoryIndexAdapter()", webOnly: false },
      "custom-index": { entry: "new MyIndexAdapter()", webOnly: false },
    };
    const jsIndexSel = ctx.singleSelections.index ?? "same-as-storage";
    const jsIndexAdapter = JS_INDEX_ADAPTERS[jsIndexSel];
    const jsIndexUsed =
      !!jsIndexAdapter &&
      (webActive || (!jsIndexAdapter.webOnly && mobileJsTargets.length > 0));
    if (jsIndexUsed && jsIndexAdapter.importLine) {
      coreImports.push(jsIndexAdapter.importLine);
    }

    function jsBackendBlock(platform: string): string {
      const inner: string[] = [];
      if (platform === "web") {
        if (webSel === "custom-storage") {
          inner.push(`    storage: new MyStorageAdapter(),`);
        } else if (webAdapter) {
          inner.push(`    storage: ${webAdapter.entry},`);
        } else if (opts.verbose) {
          coreImports.push('import { CacheApiStorageAdapter } from "media-cache/web";');
          inner.push(`    storage: new CacheApiStorageAdapter(), // default - the Cache API where there is one, else memory`);
        }
      } else {
        // iOS / Android with the JS engine: native-FS adapter with the
        // downloadToStorage fast path (network -> disk without the bridge).
        const adapter = RN_FS_ADAPTERS[mobileSelFor(platform)];
        inner.push(
          adapter
            ? `    storage: ${adapter.entry}, // native download-to-storage: bytes never cross the JS bridge`
            : `    storage: new MyStorageAdapter(), // custom - implement downloadToStorage() to keep downloads off the bridge`,
        );
      }
      // Metadata index: web-only adapters never leak into mobile blocks.
      if (jsIndexAdapter && (platform === "web" || !jsIndexAdapter.webOnly)) {
        inner.push(`    indexStorage: ${jsIndexAdapter.entry},`);
      } else if (opts.verbose) {
        const companion = platform === "web" ? jsCompanionIndex(webSel) : jsCompanionIndex("");
        if (companion.importLine) coreImports.push(companion.importLine);
        inner.push(`    ${companion.entry}, // default - ${companion.note}`);
      }
      inner.push(...coreInner("    ", false), ...rnJsEviction.lines, ...sharedExtras("    ", false));
      // JS-core-only extras (RAM read cache) - never emitted on native backends.
      if (ctx.toggles.memoryReadCache) {
        const memMb = ctx.numbers.memoryReadCacheMB ?? 50;
        inner.push(
          memMb === 50
            ? `    memoryReadCache: true, // RAM LRU over storage (default 50 MB)`
            : `    memoryReadCache: { maxBytes: ${memMb} * 1024 * 1024 },`,
        );
      }
      if (cachePluginsOn(ctx)) inner.push(`    plugins: [keepAvatars],`);
      else if (opts.verbose) inner.push(`    plugins: [], // default`);
      if (inner.length === 0) return `  ${platform}: () => JsMediaCache.create({}),`;
      return `  ${platform}: () => JsMediaCache.create({\n${inner.join("\n")}\n  }),`;
    }

    function nativeBackendBlock(platform: string): string {
      // `name` comes from sharedExtras, which emits it unconditionally for
      // native backends - hardcoding it here too produced a duplicate key.
      const inner = [...coreInner("    ", true), ...nativeOnly("    "), ...sharedExtras("    ", true)];
      return `  ${platform}: () => NativeMediaCache.create({\n${inner.join("\n")}\n  }),`;
    }

    const backendLines: string[] = [];
    if (webActive) backendLines.push(jsBackendBlock("web"));
    if (iosActive) backendLines.push(ctx.singleSelections.iosBackend === "js" ? jsBackendBlock("ios") : nativeBackendBlock("ios"));
    if (androidActive) backendLines.push(ctx.singleSelections.androidBackend === "js" ? jsBackendBlock("android") : nativeBackendBlock("android"));

    // Service Worker (web target only): serves cached bytes at the original
    // URL - no blob URLs pinning payloads in memory. The same browser-only
    // registration the web configurator emits, behind the platform guard.
    const rnSw = webActive && ctx.toggles.serviceWorker;
    let rnSwFile: string | undefined;
    const rnSwLines: string[] = [];
    if (rnSw) {
      coreImports.push(
        `import { Platform } from "react-native";`,
        `import { registerMediaCacheSW } from "media-cache/sw-register";`,
      );
      rnSwLines.push(
        "",
        "// Web target: register the media-cache Service Worker (recommended -",
        "// eliminates blob URL memory overhead; everything works without it too).",
        `if (Platform.OS === "web") {`,
        `  await registerMediaCacheSW("/media-cache-sw.js", { waitForControl: true });`,
        `}`,
      );
      rnSwFile = swHandlerFile(ctx.singleSelections.storageWeb, "must match the web storage bucket", opts.verbose);
    }

    // State binding (opt-in). `createBackendCacheStore` bridges backend
    // events (JS or native C++) into the same generic CacheStore that all
    // the state adapters consume - identical wiring on every backend.
    const rnStateLines: string[] = [];
    if (ctx.toggles.stateEnabled === true) {
      const binding = ctx.singleSelections.state ?? "cache-store";
      coreImports.push(`import { createBackendCacheStore${
        binding === "redux" ? ", createReduxBinding, mediaCacheReducer"
        : binding === "zustand" ? ", createZustandSlice"
        : binding === "mobx" ? ", createMobxBinding"
        : ""
      } } from "${coreRN}";`);
      rnStateLines.push("", "// State binding - native cache events land in the CacheStore snapshot");
      rnStateLines.push("const cacheStore = createBackendCacheStore(cache);");
      if (binding === "redux") {
        pkgs.add("@reduxjs/toolkit");
        coreImports.push(`import { configureStore } from "@reduxjs/toolkit";`);
        rnStateLines.push(
          "const reduxStore = configureStore({",
          "  reducer: { mediaCache: mediaCacheReducer /* , ...your reducers */ },",
          "});",
          "const unbind = createReduxBinding(cacheStore).syncToRedux(reduxStore.dispatch);",
          "// select: state.mediaCache.downloads / .entries / .metrics / .queue",
        );
      } else if (binding === "zustand") {
        pkgs.add("zustand");
        coreImports.push(`import { create } from "zustand";`);
        rnStateLines.push(
          "const useAppStore = create((set) => ({",
          "  ...createZustandSlice(cacheStore)(set),",
          "  // ...your other slices",
          "}));",
          "// const downloads = useAppStore((s) => s.cacheDownloads);",
        );
      } else if (binding === "mobx") {
        pkgs.add("mobx");
        coreImports.push(`import { makeAutoObservable, runInAction } from "mobx";`);
        rnStateLines.push(
          "class CacheState {",
          "  cacheState = cacheStore.getSnapshot();",
          "  cacheMetrics = cacheStore.getSnapshot().metrics;",
          "  cacheDownloads = cacheStore.getSnapshot().downloads;",
          "  constructor() { makeAutoObservable(this); }",
          "}",
          "const cacheState = new CacheState();",
          "const unbind = createMobxBinding(cacheStore).syncToObservable(cacheState, runInAction);",
        );
      } else {
        rnStateLines.push(
          "const unsubscribe = cacheStore.subscribe(() => {",
          "  const snap = cacheStore.getSnapshot();",
          "  console.log(snap.metrics.hitRate, snap.activeCount);",
          "});",
        );
      }
    }

    const initCode = [
      ...mergeImportLines(coreImports),
      ...(customLoggerOn(ctx) ? ["", ...LOGGER_EXAMPLE.rn] : []),
      ...(cachePluginsOn(ctx) && jsBackendUsed ? ["", ...JS_PLUGIN_EXAMPLE] : []),
      "",
      "// Each per-platform factory only runs on the matching platform,",
      "// so the native engine is never created on web (and vice versa).",
      "const cache = await MediaCache.create({",
      ...backendLines,
      "});",
      ...rnSwLines,
      ...rnStateLines,
      "",
      "// Wrap your app once at the root - hooks and components resolve the",
      "// cache from the nearest <CacheProvider>.",
      "export default function Root() {",
      "  return (",
      "    <CacheProvider value={cache}>",
      "      <App />",
      "    </CacheProvider>",
      "  );",
      "}",
    ].join("\n");

    const rnVnum = resolveVideoNumbers(ctx);
    const rnSourceExtras = opts.verbose
      ? `
    downloadMode: "progressive",   // default - "full" downloads everything up front
    options: { prefetchSeconds: ${rnVnum.prefetch}, fetchAheadSeconds: ${rnVnum.fetchAhead} },`
      : rnVnum.anyChanged
        ? `
    options: { prefetchSeconds: ${rnVnum.prefetch}, fetchAheadSeconds: ${rnVnum.fetchAhead} },`
        : "";
    return {
      install: `npm install ${[...pkgs].join(" ")}${
        iosOnCppCore(ctx)
          ? `

# iOS: add our CocoaPods spec repo to ios/Podfile once, then install pods.
# Expo: list "media-cache-react-native" under "plugins" in app.json
# instead, and every expo prebuild adds it.
npx media-cache-react-native setup-ios
cd ios && pod install && cd ..`
          : ""
      }`,
      init: initCode,
      usage: `${(() => {
        // Hook style (default) vs bare backend get() - mirrors the Hooks picker.
        if (ctx.toggles.hooksEnabled === true) {
          const chosen = selectedHooks(ctx);
          // Imports are hoisted and merged rather than repeated per block:
          // several selections share `Component` / `Text` / the entrypoint, and
          // seven HOCs would otherwise stack up 21 near-identical lines.
          //
          // The hook definitions name the full entry; retarget them at the
          // engine-free one when no JS backend is in play.
          const imports = mergeImportLines(
            chosen.flatMap((h) =>
              h.importLine
                ? [h.importLine.replaceAll('"media-cache/react-native"', `"${coreRN}"`)]
                : [],
            ),
          );
          const blocks = chosen.map((h) =>
            [`// \u2500\u2500 ${blockLabel(h)} \u2500\u2500`, h.render(opts.verbose)].join("\n"),
          );
          return [...(imports.length > 0 ? [imports.join("\n")] : []), ...blocks].join("\n\n");
        }
        return [
          `// Image / file - imperative backend API (hooks disabled)`,
          `const result = await cache.get(${cacheResolverOn(ctx) ? `"${SIGNED_KEY_EXAMPLE}"); // stable cache key - resolveSignedUrl mints the URL` : `"https://cdn.example.com/image.jpg");`}`,
          `console.log(result.src);          // file:// (native) or blob URL (web)`,
        ].join("\n");
      })()}

// Video, stream-while-cache \u2014 <StreamingVideo> drives ExoPlayer / AVPlayer
// (native) or MSE (web) through the cache while it fills behind the playhead:
import { StreamingVideo } from "${nativeBackendUsed ? "media-cache-react-native" : "media-cache/react-native"}";

<StreamingVideo
  source={{
    cacheKey: "movie",
    url: "https://cdn.example.com/movie.mp4",${rnSourceExtras}
  }}
  controls
/>
${opts.verbose ? `
// Headless warm (no player yet) - a later <StreamingVideo> / session for the
// same key resumes from the cached head:
await cache.prefetchStream("https://cdn.example.com/movie.mp4", { cacheKey: "movie", prefetchSeconds: ${rnVnum.prefetch} });
` : ""}
// Video, download-then-play \u2014 useCachedVideo caches the whole file, then
// plays from the local src. Best for short clips:
import { useCachedVideo, useCacheBackend } from "${coreRN}";
function Player({ url }) {
  const cache = useCacheBackend();     // from the nearest CacheProvider
  const { src, loading } = useCachedVideo(cache, url);
  return loading ? <Spinner /> : <Video source={{ uri: src }} controls />;
}`,
      perItem: generatePerItemCode(ctx, opts),
      sw: rnSwFile,
    };
  }

  if (p === "flutter") {
    const flVnum = resolveVideoNumbers(ctx);
    const cacheName = getText(ctx, "name");
    const userBasePath = getText(ctx, "basePath");
    const layout = ctx.singleSelections.layout ?? "mirror";
    const cacheNaming = ctx.singleSelections.defaultNaming ?? "original";
    const cacheTtl = resolveCacheTtl(ctx);
    const cleanupMin = ctx.numbers.cleanupInterval ?? DEFAULT_CLEANUP_INTERVAL_MIN;
    const cleanupAtDefault = cleanupMin === DEFAULT_CLEANUP_INTERVAL_MIN;
    const maxConcurrent = ctx.numbers.maxConcurrent ?? 0;
    const flutterLines: string[] = [];
    // `location` + `name` on Android and iOS, resolved by the plugin through
    // the same platform SDK React Native and Capacitor use. No path_provider
    // and no hand-built path - which also means the persistent locations get
    // their backup exclusion, which a hand-built path would not.
    //
    // As on Swift, an absolute `basePath` replaces the pair rather than
    // joining it - `CacheConfig` documents `name` as ignored when `basePath`
    // is set - so the two branches are exclusive.
    if (userBasePath) {
      flutterLines.push(`    basePath: ${JSON.stringify(userBasePath)}, // absolute - overrides location + name`);
    } else {
      if (!mobileLocationAtDefault) {
        flutterLines.push(`    location: CacheLocation.${mobileLocation},`);
      } else if (opts.verbose) {
        flutterLines.push(`    location: CacheLocation.cache, // default - reclaimable by the OS`);
      }
      if (cacheName) {
        flutterLines.push(`    name: ${JSON.stringify(cacheName)},`);
      } else if (opts.verbose) {
        flutterLines.push(`    name: 'mediacache', // default - directory name under the location`);
      }
    }
    if (customNativeStorage) {
      flutterLines.push(`    storageAdapterType: 'my-store', // registered via registerStorageAdapterFactory() in your app's C++`);
    } else if (opts.verbose) {
      flutterLines.push(`    storageAdapterType: null, // default - the built-in filesystem store`);
    }
    if (nativeIndexType) {
      flutterLines.push(`    indexAdapterType: '${nativeIndexType.type}', // ${nativeIndexType.comment}`);
    } else if (opts.verbose) {
      flutterLines.push(`    indexAdapterType: null, // default - a flat-file index next to the data`);
    }
    if (!maxSizeAtDefault) {
      flutterLines.push(`    maxSizeBytes: ${maxSize} * 1024 * 1024,`);
    } else if (opts.verbose) {
      flutterLines.push(`    maxSizeBytes: ${DEFAULT_MAX_CACHE_SIZE_MB} * 1024 * 1024, // default - 500 MiB`);
    }
    if (maxConcurrent > 0) {
      flutterLines.push(`    maxConcurrentDownloads: ${maxConcurrent},`);
    } else if (opts.verbose) {
      flutterLines.push(`    maxConcurrentDownloads: 0, // default - unlimited`);
    }
    if (layout !== "mirror") {
      flutterLines.push(`    layout: '${layout}',`);
    } else if (opts.verbose) {
      flutterLines.push(`    layout: 'mirror', // default - on-disk tree mirrors URL paths`);
    }
    if (cacheNaming !== "original") {
      flutterLines.push(`    naming: '${cacheNaming}',`);
    } else if (opts.verbose) {
      flutterLines.push(`    naming: 'original', // default - keep server file names`);
    }
    if (customEviction) {
      flutterLines.push(`    evictionPolicy: 'my-policy', ${CUSTOM_EVICTION_NOTE}`);
    } else if (!evictionAtDefault) {
      flutterLines.push(`    evictionPolicy: EvictionPolicyType.${eviction},`);
    } else if (opts.verbose) {
      flutterLines.push(`    evictionPolicy: EvictionPolicyType.decay, // default`);
    }
    const dartDecay = nativeDecayTuning(ctx, eviction, "dart");
    if (dartDecay) {
      flutterLines.push(
        `    decayHalfLifeMs: ${dartDecay.halfLifeMs}, // half-life ${dartDecay.days} days`,
        `    sizeWeight: ${dartDecay.sizeWeight},`,
        `    ageWeight: ${dartDecay.ageWeight},`,
      );
    }
    if (!strategyAtDefault) {
      flutterLines.push(`    strategy: ${dartStrategy(strategy, fallbackAfterMsOf(ctx))},${customStrategyNote(strategy)}`);
    } else if (opts.verbose) {
      flutterLines.push(`    strategy: CacheStrategy.cacheFirst, // default`);
    }
    if (cacheTtl.kind === "days") {
      flutterLines.push(`    ttl: ${cacheTtl.seconds}, // seconds - ${ttlDayComment(cacheTtl.days)}`);
    } else if (cacheTtl.kind === "immediate") {
      flutterLines.push(`    ttl: 0, // expire immediately - every read revalidates`);
    } else if (opts.verbose) {
      flutterLines.push(`    ttl: null, // not specified - Cache-Control / Expires decide`);
    }
    if (!cleanupAtDefault) {
      flutterLines.push(`    cleanupIntervalMs: ${cleanupMin} * 60 * 1000,`);
    } else if (opts.verbose) {
      flutterLines.push(`    cleanupIntervalMs: 3600000, // default - 1 hour`);
    }
    if (ctx.toggles.ignoreServerHeaders) {
      flutterLines.push(`    ignoreServerHeaders: true,`);
    } else if (opts.verbose) {
      flutterLines.push(`    ignoreServerHeaders: false, // default`);
    }
    if (!ctx.toggles.includeQueryString) {
      flutterLines.push(`    includeQueryString: false,`);
    } else if (opts.verbose) {
      flutterLines.push(`    includeQueryString: true, // default`);
    }
    if (!cookiesOn(ctx)) {
      flutterLines.push(`    cookies: false, // the cache presents no cookies of the app's - an explicit Cookie header still works`);
    } else if (opts.verbose) {
      flutterLines.push(`    cookies: true, // default - the app's cookie store on both platforms`);
    }
    if (cookiesOn(ctx) && !shareDartCookiesOn(ctx)) {
      flutterLines.push(`    shareDartCookies: false, // no global HttpOverrides - hand a login over yourself with cache.cookies.storeFromHeaders(...)`);
    } else if (cookiesOn(ctx) && opts.verbose) {
      flutterLines.push(`    shareDartCookies: true, // default - package:http / dio logins are presented on cache requests too`);
    }
    if (!(ctx.toggles.staleIfError ?? true)) {
      flutterLines.push(`    staleIfError: 0, // never serve expired bytes - even as an offline fallback`);
    } else if (opts.verbose) {
      flutterLines.push(`    staleIfError: null, // default - serve expired bytes as a last resort after a failed fetch (>0 = window in seconds)`);
    }
    flutterLines.push(...buildMaxInMemoryBodyEntry(ctx, "dart", "cache", 4, opts.verbose));
    if (logLevelOf(ctx) !== DEFAULT_LOG_LEVEL) {
      flutterLines.push(`    logLevel: LogLevel.${logLevelOf(ctx)},`);
    } else if (opts.verbose) {
      flutterLines.push(`    logLevel: LogLevel.warn, // default - records go to dart:developer unless you pass a logger`);
    }
    if (customLoggerOn(ctx)) {
      flutterLines.push(`    logger: myLogger,`);
    } else if (opts.verbose) {
      flutterLines.push(`    logger: null, // default - dart:developer log()`);
    }
    if (forwardTraceOn(ctx)) {
      flutterLines.push(`    forwardTrace: true, // trace records from the native core reach the logger too`);
    } else if (opts.verbose) {
      flutterLines.push(`    forwardTrace: false, // default - trace stays native-side; it arrives at chunk frequency`);
    }
    if (!redactUrlsOn(ctx)) {
      flutterLines.push(`    redactUrls: false, // logs full URLs - signed URLs included`);
    } else if (opts.verbose) {
      flutterLines.push(`    redactUrls: true, // default - strip query strings and credentials from logged URLs`);
    }
    if (ctx.toggles.proactiveSweep) {
      flutterLines.push(`    proactiveSweep: const ProactiveSweepConfig(enabled: true, targetPercent: ${(ctx.numbers.sweepTarget ?? 50).toFixed(1)}, intervalHours: ${(ctx.numbers.sweepInterval ?? 24).toFixed(1)}),`);
    } else if (opts.verbose) {
      flutterLines.push(`    proactiveSweep: const ProactiveSweepConfig(), // default - off: no background sweep towards a target fill`);
    }
    if (ctx.toggles.idleDecay) {
      flutterLines.push(`    idleCacheDecay: const IdleCacheDecayConfig(enabled: true, halfLifeDays: ${(ctx.numbers.idleHalfLife ?? 7).toFixed(1)}, minBudgetBytes: ${(ctx.numbers.idleMinBudget ?? 50) * 1024 * 1024}),`);
    } else if (opts.verbose) {
      flutterLines.push(`    idleCacheDecay: const IdleCacheDecayConfig(), // default - off: the budget holds while the app is idle`);
    }
    if (storagePressureOn(ctx)) {
      flutterLines.push(`    storagePressure: const StoragePressureConfig(enabled: true, ${storagePressureArgs(ctx, "dart", ": ")}),`);
    } else if (opts.verbose) {
      flutterLines.push(`    storagePressure: null, // default - off: no eviction when the device runs low on space`);
    }
    if (cachePluginsOn(ctx)) {
      flutterLines.push(`    plugins: const [CachePluginConfig('my-encrypt', {'key': 42})], // ${NATIVE_PLUGIN_NOTE}`);
    } else if (opts.verbose) {
      flutterLines.push(`    plugins: const [], // default - CachePluginConfig(type, config) for C++-registered factories`);
    }
    {
      const vc = resolveVideoShape(ctx);
      if (vc.on) {
        if (vc.storage !== "auto") flutterLines.push(`    videoStorageMode: VideoShape.${vc.storage},`);
        if (vc.eviction !== "auto") flutterLines.push(`    videoEvictionMode: VideoShape.${vc.eviction},`);
        flutterLines.push(
          `    chunkSizeBytes: ${Math.round(vc.chunkMb * 1024 * 1024)}, // ${videoShapeNote(vc)}`,
        );
      } else if (opts.verbose) {
        flutterLines.push(
          `    videoStorageMode: null, // default - one whole file per video`,
          `    videoEvictionMode: null, // default - evicted as one unit`,
          `    chunkSizeBytes: 4 * 1024 * 1024, // default - only read once a mode is VideoShape.chunk`,
        );
      }
    }
    if (cacheResolverOn(ctx)) {
      flutterLines.push(
        `    // Signed URLs: cache.get(cacheKey) takes a STABLE CACHE KEY - the resolver`,
        `    // asks your backend for a short-lived URL. Re-resolved on expiry / 403.`,
        `    resolveSignedUrl: (cacheKey) async {`,
        `      final res = await myApi.getSignedUrl(cacheKey); // your backend call`,
        `      return SignedUrlResult(url: res.url, expiresAt: res.expiresAt);`,
        `    },`,
      );
    } else if (opts.verbose) {
      flutterLines.push(`    resolveSignedUrl: null, // default off - Future<SignedUrlResult> Function(String cacheKey), for content behind signed URLs`);
    }
    flutterLines.push(...buildIndexTuningEntry(ctx, "dart", 4, opts));
    const dartRetry = buildRetryEntry(ctx, "dart", 4, opts);
    if (dartRetry) flutterLines.push(dartRetry + ",");
    flutterLines.push(...buildTimeoutsEntry(ctx, "dart", "cache", 4, opts.verbose));
    const dartNeg = buildNegativeCacheEntry(ctx, "dart", 4, opts);
    if (dartNeg) flutterLines.push(dartNeg);
    // path_provider is no longer part of this: naming a location is enough on
    // Android and iOS. Desktop still needs an absolute `basePath`, and that is
    // where the package belongs - in the app, not in this snippet.
    const flutterImports = ["import 'package:media_cache/media_cache.dart';"];
    const flutterDeps = [`  media_cache: ^${CURRENT_VERSIONS.media_cache}`];
    flutterDeps.push(`  # Video playback: add media_cache_video_player and its two players (see its README).`);
    return {
      install: `# pubspec.yaml
dependencies:
${flutterDeps.join("\n")}${
        iosOnCppCore(ctx)
          ? `

# iOS: add our CocoaPods spec repo at the top of ios/Podfile:
${PODFILE_SOURCES.split("\n").map((l) => `#   ${l}`).join("\n")}`
          : ""
      }`,
      init: `${flutterImports.join("\n")}
${customLoggerOn(ctx) ? `\n${LOGGER_EXAMPLE.dart.join("\n")}\n` : ""}
// Flutter cache plugin targets iOS + Android only.
${
        flutterLines.length === 0
          ? `final cache = await MediaCache.create();`
          : `final cache = await MediaCache.create(CacheConfig(
${flutterLines.join("\n")}
));`
      }`,
      usage: `// Image / file
final result = await cache.get(${cacheResolverOn(ctx) ? `'${SIGNED_KEY_EXAMPLE}'); // stable cache key - resolveSignedUrl mints the URL` : `'https://cdn.example.com/image.jpg');`}
print(result?.fromCache);
print(result?.src);

// Video, stream-while-cache \u2014 all bytes flow through libmediacache.
// Needs media_cache_video_player and its two players in pubspec.yaml.
final controller = CachedVideoPlayerController.streaming(
  cache,
  Uri.parse('https://cdn.example.com/movie.mp4'),${opts.verbose ? `
  downloadMode: VideoDownloadMode.progressive, // default - .full downloads up front
  getOptions: StreamingSessionOptions(prefetchSeconds: ${flVnum.prefetch}, fetchAheadSeconds: ${flVnum.fetchAhead}),${flVnum.anyChanged ? "" : " // default"}` : flVnum.anyChanged ? `
  getOptions: StreamingSessionOptions(prefetchSeconds: ${flVnum.prefetch}, fetchAheadSeconds: ${flVnum.fetchAhead}),` : ""}
);
await controller.initialize();
// VideoPlayer(controller)

// Video, download-then-play \u2014 whole file first, best for short clips:
// final clip = CachedVideoPlayerController.download(cache, Uri.parse(url));`,
      perItem: generatePerItemCode(ctx, opts),
    };
  }

  if (p === "ionic") {
    const ionVnum = resolveVideoNumbers(ctx);
    const cacheName = getText(ctx, "name");
    // Web-only Ionic builds hide the input, so honour that here too rather
    // than emitting a native-only field from a value the user can't see.
    const userBasePath = basePathApplies(ctx) ? getText(ctx, "basePath") : undefined;
    const layout = ctx.singleSelections.layout ?? "mirror";
    const cacheNaming = ctx.singleSelections.defaultNaming ?? "original";
    const cacheTtl = resolveCacheTtl(ctx);
    const cleanupMin = ctx.numbers.cleanupInterval ?? DEFAULT_CLEANUP_INTERVAL_MIN;
    const cleanupAtDefault = cleanupMin === DEFAULT_CLEANUP_INTERVAL_MIN;
    const maxConcurrent = ctx.numbers.maxConcurrent ?? 0;
    const webActive = ctx.targetPlatforms.includes("web");
    // Both engines take these; each engine's own fields go in its factory.
    const ionicLines: string[] = [];
    const nativeLines: string[] = [];
    const jsLines: string[] = [];
    const jsImports: string[] = [];
    if (cacheName) {
      ionicLines.push(`  name: ${JSON.stringify(cacheName)},`);
    } else if (opts.verbose) {
      ionicLines.push(`  name: 'mediacache', // default - only needs changing when several caches share storage`);
    }
    if (!mobileLocationAtDefault) {
      nativeLines.push(`    location: '${mobileLocation}',`);
    } else if (opts.verbose) {
      nativeLines.push(`    location: 'cache', // default - reclaimable by the OS`);
    }
    if (userBasePath) nativeLines.push(`    basePath: ${JSON.stringify(userBasePath)},`);
    if (customNativeStorage) {
      nativeLines.push(`    storageAdapterType: 'my-store', // registered via registerStorageAdapterFactory() in your app's C++`);
    } else if (opts.verbose) {
      nativeLines.push(`    storageAdapterType: undefined, // default - the built-in filesystem store`);
    }
    if (nativeIndexType) {
      nativeLines.push(`    indexAdapterType: '${nativeIndexType.type}', // ${nativeIndexType.comment}`);
    } else if (opts.verbose) {
      nativeLines.push(`    indexAdapterType: undefined, // default - a flat-file index next to the data`);
    }
    if (!maxSizeAtDefault) {
      ionicLines.push(`  maxSizeBytes: ${maxSize} * 1024 * 1024,`);
    } else if (opts.verbose) {
      ionicLines.push(`  maxSizeBytes: ${DEFAULT_MAX_CACHE_SIZE_MB} * 1024 * 1024, // default - 500 MiB`);
    }
    if (maxConcurrent > 0) {
      ionicLines.push(`  maxConcurrentDownloads: ${maxConcurrent},`);
    } else if (opts.verbose) {
      ionicLines.push(`  maxConcurrentDownloads: 0, // default - unlimited`);
    }
    if (layout !== "mirror") {
      ionicLines.push(`  layout: "${layout}",`);
    } else if (opts.verbose) {
      ionicLines.push(`  layout: "mirror", // default - on-disk tree mirrors URL paths`);
    }
    if (cacheNaming !== "original") {
      ionicLines.push(`  naming: "${cacheNaming}",`);
    } else if (opts.verbose) {
      ionicLines.push(`  naming: "original", // default - keep server file names`);
    }
    if (customStrategy) {
      nativeLines.push(...strategyEntry("    ", true));
      jsLines.push(...strategyEntry("    ", false));
    } else {
      ionicLines.push(...strategyEntry("  ", false));
    }
    jsLines.push(...jsStrategiesEntry(ctx, strategy, "    "));
    if (customEviction) {
      nativeLines.push(`    evictionPolicy: "my-policy", ${CUSTOM_EVICTION_NOTE}`);
    } else if (!evictionAtDefault) {
      nativeLines.push(`    evictionPolicy: "${eviction}",`);
    } else if (opts.verbose) {
      nativeLines.push(`    evictionPolicy: "decay", // default`);
    }
    if (cacheTtl.kind === "days") {
      ionicLines.push(`  ttl: ${cacheTtl.days} * 86_400, // ${ttlDayComment(cacheTtl.days)} in seconds`);
    } else if (cacheTtl.kind === "immediate") {
      ionicLines.push(`  ttl: 0, // expire immediately - every read revalidates`);
    } else if (opts.verbose) {
      ionicLines.push(`  ttl: null, // not specified - Cache-Control / Expires decide`);
    }
    if (!cleanupAtDefault) {
      ionicLines.push(`  cleanupIntervalMs: ${cleanupMin} * 60_000,`);
    } else if (opts.verbose) {
      ionicLines.push(`  cleanupIntervalMs: 60 * 60_000, // default - 1 hour`);
    }
    if (ctx.toggles.ignoreServerHeaders) {
      ionicLines.push(`  ignoreServerHeaders: true,`);
    } else if (opts.verbose) {
      ionicLines.push(`  ignoreServerHeaders: false, // default`);
    }
    if (!ctx.toggles.includeQueryString) {
      ionicLines.push(`  includeQueryString: false,`);
    } else if (opts.verbose) {
      ionicLines.push(`  includeQueryString: true, // default`);
    }
    // The JS engine's fetch-level equivalent of `cookies` is `credentials`.
    if (!cookiesOn(ctx)) {
      nativeLines.push(`    cookies: false, // the cache presents no cookies of the app's - an explicit Cookie header still works`);
      jsLines.push(`    credentials: 'omit', // no cookies on the cache's own requests`);
    } else if (opts.verbose) {
      nativeLines.push(`    cookies: true, // default - the app's cookie store`);
      jsLines.push(`    credentials: undefined, // default - fetch decides (same-origin)`);
    }
    if (!(ctx.toggles.staleIfError ?? true)) {
      ionicLines.push(`  staleIfError: false, // never serve expired bytes - even as an offline fallback`);
    } else if (opts.verbose) {
      ionicLines.push(`  staleIfError: true, // default - serve expired bytes as a last resort after a failed fetch (or a number of seconds past expiry)`);
    }
    ionicLines.push(...buildMaxInMemoryBodyEntry(ctx, "js", "cache", 2, opts.verbose));
    if (logLevelOf(ctx) !== DEFAULT_LOG_LEVEL) {
      ionicLines.push(`  logLevel: '${logLevelOf(ctx)}',`);
    } else if (opts.verbose) {
      ionicLines.push(`  logLevel: 'warn', // default - on native one sink covers the bridge and the C++ core beneath it`);
    }
    if (customLoggerOn(ctx)) {
      ionicLines.push(`  logger: myLogger,`);
    } else if (opts.verbose) {
      nativeLines.push(`    logger: undefined, // default - native logs stay in the platform log; a logger brings them over the bridge`);
      jsImports.push(`import { consoleLogger } from 'media-cache';`);
      jsLines.push(`    logger: consoleLogger, // default`);
    }
    if (forwardTraceOn(ctx)) {
      nativeLines.push(`    forwardTrace: true, // trace records cross the bridge too`);
    } else if (opts.verbose) {
      nativeLines.push(`    forwardTrace: false, // default - trace stays native-side; it arrives at chunk frequency`);
    }
    if (!redactUrlsOn(ctx)) {
      ionicLines.push(`  redactUrls: false, // logs full URLs - signed URLs included`);
    } else if (opts.verbose) {
      ionicLines.push(`  redactUrls: true, // default - strip query strings and credentials from logged URLs`);
    }
    if (ctx.toggles.proactiveSweep) {
      nativeLines.push(`    proactiveSweep: { enabled: true, targetPercent: ${ctx.numbers.sweepTarget ?? 50}, intervalHours: ${ctx.numbers.sweepInterval ?? 24} },`);
    } else if (opts.verbose) {
      nativeLines.push(`    proactiveSweep: { enabled: false }, // default - no background sweep towards a target fill`);
    }
    if (ctx.toggles.idleDecay) {
      nativeLines.push(`    idleCacheDecay: { enabled: true, halfLifeDays: ${ctx.numbers.idleHalfLife ?? 7}, minBudgetBytes: ${(ctx.numbers.idleMinBudget ?? 50)} * 1024 * 1024 },`);
    } else if (opts.verbose) {
      nativeLines.push(`    idleCacheDecay: { enabled: false }, // default - the budget holds while the app is idle`);
    }
    const ionicDecay = nativeDecayTuning(ctx, eviction, "js");
    if (ionicDecay) {
      nativeLines.push(`    decayHalfLifeMs: ${ionicDecay.halfLifeMs}, sizeWeight: ${ionicDecay.sizeWeight}, ageWeight: ${ionicDecay.ageWeight}, // decay half-life ${ionicDecay.days} days`);
    }
    if (storagePressureOn(ctx)) {
      nativeLines.push(`    storagePressure: { enabled: true, ${storagePressureArgs(ctx, "js", ": ")} },`);
    } else if (opts.verbose) {
      nativeLines.push(`    storagePressure: { enabled: false }, // default - no eviction when the device runs low on space`);
    }
    if (cachePluginsOn(ctx)) {
      nativeLines.push(`    plugins: [{ type: 'my-encrypt', key: 42 }], // ${NATIVE_PLUGIN_NOTE}`);
    } else if (opts.verbose) {
      nativeLines.push(`    plugins: [], // default - { type, ...scalars } for C++-registered factories`);
    }
    {
      const vc = resolveVideoShape(ctx);
      if (vc.on) {
        if (vc.storage !== "auto") ionicLines.push(`  videoStorageMode: '${vc.storage}',`);
        if (vc.eviction !== "auto") ionicLines.push(`  videoEvictionMode: '${vc.eviction}',`);
        ionicLines.push(
          `  chunkSizeBytes: ${Math.round(vc.chunkMb * 1024 * 1024)}, // ${videoShapeNote(vc)}`,
        );
      } else if (opts.verbose) {
        ionicLines.push(
          `  videoStorageMode: undefined, // default - one whole file per video`,
          `  videoEvictionMode: undefined, // default - evicted as one unit`,
          `  chunkSizeBytes: 4 * 1024 * 1024, // default - only read once a mode is "chunk"`,
        );
      }
    }
    const ionicRetry = buildRetryEntry(ctx, "js", 2, opts);
    if (ionicRetry) ionicLines.push(ionicRetry);
    ionicLines.push(...buildTimeoutsEntry(ctx, "js", "cache", 2, opts.verbose));
    const ionicNeg = buildNegativeCacheEntry(ctx, "js", 2, opts);
    if (ionicNeg) ionicLines.push(ionicNeg);
    if (cacheResolverOn(ctx)) {
      ionicLines.push(
        `  // Signed URLs: requests pass a STABLE CACHE KEY as \`url\` - the resolver`,
        `  // (runs in JS; the native engine calls back over the bridge) asks your`,
        `  // backend for a short-lived URL. Re-resolved on expiry / 403.`,
        `  resolveSignedUrl: async (cacheKey) => {`,
        `    const res = await fetch('/api/signed-url?key=' + encodeURIComponent(cacheKey));`,
        `    return await res.json(); // { url, expiresAt? }`,
        `  },`,
      );
    } else if (opts.verbose) {
      ionicLines.push(`  resolveSignedUrl: undefined, // default off - (cacheKey) => ({ url, expiresAt }) for content behind signed URLs`);
    }
    ionicLines.push(...buildIndexTuningEntry(ctx, "js", 2, opts));

    // The JS engine takes the core's adapter and policy objects themselves.
    const jsChoice = (sectionId: string, id: string) =>
      JS_FEATURES.find((sec) => sec.id === sectionId)?.choices.find((c) => c.id === id);
    const entryOf = (c: { configEntry?: string | ((ctx: ConfigContext) => string) } | undefined) =>
      typeof c?.configEntry === "function" ? c.configEntry(ctx) : c?.configEntry;

    // Each device target runs the engine picked for it; web is always JS.
    const ORDER = ["ios", "android", "web"];
    const active = ORDER.filter((t) => ctx.targetPlatforms.includes(t));
    const engineOf = (t: string) =>
      t !== "web" && ctx.singleSelections[`${t}Backend`] !== "js" ? "native" : "js";
    const nativeTargets = active.filter((t) => engineOf(t) === "native");
    const jsTargets = active.filter((t) => engineOf(t) === "js");

    if (jsTargets.length > 0) {
      const indexSel = ctx.singleSelections.index ?? "same-as-storage";
      const indexChoice = indexSel === "same-as-storage" ? undefined : jsChoice("index", indexSel);
      if (indexChoice && entryOf(indexChoice)) {
        if (indexChoice.importLine) jsImports.push(indexChoice.importLine);
        jsLines.push(`    ${entryOf(indexChoice)},`);
      }
      if (ctx.toggles.memoryReadCache) {
        const memMb = ctx.numbers.memoryReadCacheMB ?? 50;
        jsLines.push(
          memMb === 50
            ? `    memoryReadCache: true, // RAM LRU over storage (default 50 MB)`
            : `    memoryReadCache: { maxBytes: ${memMb} * 1024 * 1024 },`,
        );
      }
      if (cachePluginsOn(ctx)) {
        jsImports.push(JS_PLUGIN_IMPORT);
        jsLines.push(`    plugins: [keepAvatars],`);
      }
      const ionicJsEviction = jsCoreEvictionEntry(ctx, eviction, "    ", opts.verbose);
      jsLines.push(...ionicJsEviction.lines);
      if (ionicJsEviction.policy) jsImports.push(`import { ${ionicJsEviction.policy} } from 'media-cache';`);
    }
    const storageLines = (t: string): string[] => {
      const sel = t === "web" ? ctx.singleSelections.storageWeb ?? "cache-api" : ionicDeviceStorage(ctx, t);
      const choice = jsChoice("storage", sel);
      const lines: string[] = [];
      if (sel !== "cache-api" && choice) {
        if (choice.importLine) jsImports.push(choice.importLine);
        lines.push(`    ${entryOf(choice)},`);
      } else if (opts.verbose) {
        jsImports.push('import { CacheApiStorageAdapter } from "media-cache/web";');
        lines.push(`    storage: new CacheApiStorageAdapter(), // default - the Cache API, in the "mediacache" bucket (IndexedDB where there is none)`);
      }
      const indexSel = ctx.singleSelections.index ?? "same-as-storage";
      if (opts.verbose && indexSel === "same-as-storage") {
        const companion = jsCompanionIndex(sel);
        if (companion.importLine) jsImports.push(companion.importLine);
        lines.push(`    ${companion.entry}, // default - ${companion.note}`);
      }
      return lines;
    };

    // Service Worker (web only): the app registers it, before the first
    // request, so cached bytes are served at the original URL with no blob
    // URL memory overhead. Without it the JS engine streams through MSE.
    const ionicSw = webActive && ctx.toggles.serviceWorker;
    const ionicSwFile = ionicSw
      ? swHandlerFile(ctx.singleSelections.storageWeb, "must match the web storage bucket", opts.verbose)
      : undefined;
    if (ionicSw) jsImports.push(`import { registerMediaCacheSW } from 'media-cache/sw-register';`);

    const capSymbols = [
      "MediaCache",
      ...(nativeTargets.length > 0 ? ["NativeMediaCache"] : []),
      ...(jsTargets.length > 0 ? ["JsMediaCache"] : []),
      "type MediaCachePlayerElement",
    ];
    // One inline factory per target, the same shape as React Native: each
    // carries every field it takes, even where two come out identical.
    const factoryCall = (engine: string, lines: string[], indent: string) => {
      const body = [...ionicLines.map((l) => `  ${l}`), ...lines].map((l) => `${indent}${l}`);
      return body.length === 0
        ? `${engine}.create({})`
        : `${engine}.create({\n${body.join("\n")}\n${indent}  })`;
    };
    const pickerEntries = ["web", "ios", "android"]
      .filter((t) => active.includes(t))
      .map((t) => {
        if (engineOf(t) === "native") return `  ${t}: () => ${factoryCall("NativeMediaCache", nativeLines, "")},`;
        const lines = [...storageLines(t), ...jsLines];
        if (t !== "web" || !ionicSw) return `  ${t}: () => ${factoryCall("JsMediaCache", lines, "")},`;
        return `  ${t}: async () => {
    // Recommended: the SW serves cached bytes at the original URL - no blob
    // URLs pinning payloads in memory (everything works without it too).
    await registerMediaCacheSW('/media-cache-sw.js', { waitForControl: true });
    return ${factoryCall("JsMediaCache", lines, "  ")};
  },`;
      });
    const iosJsVideo = jsTargets.includes("ios");
    const videoEngineNote =
      nativeTargets.length > 0 && jsTargets.length > 0
        ? `On the C++ core an AVPlayer / ExoPlayer
// view tracks the element's box and is clipped to it, so it sits inline with
// your content; on the JS core the element plays a <video> of its own.`
        : nativeTargets.length > 0
          ? `An AVPlayer / ExoPlayer view tracks the
// element's box and is clipped to it, so it sits inline with your content.`
          : `The element plays a <video> of its own,
// laid out and clipped by CSS like the rest of the page.`;
    return {
      // `media-cache` is a required peer of `media-cache-capacitor` (the JS
      // engine is the core itself), so the app installs both - the same shape
      // as the React Native line above. `cap sync` is what copies the plugin's
      // native halves into the iOS / Android projects, so the snippet is only
      // copy-paste complete with it.
      install: `npm install media-cache media-cache-capacitor${customLoggerOn(ctx) ? " pino" : ""}${
        iosOnCppCore(ctx)
          ? `
npx media-cache-capacitor setup-ios   # once: adds our CocoaPods spec repo to ios/App/Podfile`
          : ""
      }
npx cap sync`,
      // `MediaCache.create` calls the factory for the running platform only:
      // `NativeMediaCache` drives the iOS / Android SDKs over the plugin
      // bridge, `JsMediaCache` runs the `media-cache` core in the page. Both
      // implement one `MediaCache` interface, so the rest of the app is the
      // same either way.
      init: `import { ${capSymbols.join(", ")} } from 'media-cache-capacitor';${jsImports.length ? `\n${mergeImportLines(jsImports).join("\n")}` : ""}${customLoggerOn(ctx) ? "\nimport pino from 'pino';" : ""}
${customLoggerOn(ctx) ? `\n${LOGGER_EXAMPLE.js.join("\n")}\n` : ""}${cachePluginsOn(ctx) && jsTargets.length > 0 ? `\n${JS_PLUGIN_EXAMPLE.join("\n")}\n` : ""}
// Each per-platform factory only runs on the matching platform,
// so the native engine is never created on web (and vice versa).
const cache = await MediaCache.create({
${pickerEntries.join("\n")}
});`,
      usage: `// Image / file: cache.get returns a Handle - await it for the entry.
const result = await cache.get(${cacheResolverOn(ctx) ? `'${SIGNED_KEY_EXAMPLE}'` : `'https://cdn.example.com/image.jpg'`});${cacheResolverOn(ctx) ? " // stable cache key - resolveSignedUrl mints the URL" : ""}
console.log(result?.src, result?.fromCache);

// Or keep the Handle for progress, cancel and setPriority - the same shape
// as Swift / Kotlin / RN / JS:
const handle = cache.get(${cacheResolverOn(ctx) ? `'${SIGNED_KEY_EXAMPLE}'` : `'https://cdn.example.com/image.jpg'`});
const off = handle.on('downloadProgress', (e) => {
  console.log(\`\${e.percent}% - \${e.bytesReceived}/\${e.totalBytes} bytes\`);
}, { everyMs: 100 });
const entry = await handle;
off();

// Video, stream-while-cache. ${videoEngineNote}${iosJsVideo ? `
// The JS core on iOS has no MediaSource: video downloads, then plays, and
// HLS / DASH need the C++ core.` : ""}${opts.verbose ? `
// playback-mode "stream" is the default - "download" plays a finished local file;${nativeTargets.length > 0 ? `
// player-position "overlay" is the default - or "behind" (cut-out layout, C++ core only).` : ""}` : ""}
//   <media-cache-player url="https://cdn.example.com/movie.mp4"${opts.verbose ? `
//     playback-mode="stream"${nativeTargets.length > 0 ? ` player-position="overlay"` : ""}` : ""}${opts.verbose || ionVnum.anyChanged ? `
//     stream-options='{"prefetchSeconds":${ionVnum.prefetch},"fetchAheadSeconds":${ionVnum.fetchAhead}}'` : ""}
//     style="width: 100%; aspect-ratio: 16/9;"></media-cache-player>
const player = document.querySelector<MediaCachePlayerElement>('media-cache-player')!;
player.cache = cache;  // an instance can't be named in an attribute
await player.play();

// Feed warm without keeping a session open:
await cache.prefetchStream('https://cdn.example.com/movie.mp4', {
  cacheKey: 'movie',
  prefetchSeconds: ${ionVnum.prefetch},
});`,
      perItem: generatePerItemCode(ctx, opts),
      sw: ionicSwFile,
    };
  }

  return { install: "", init: "", usage: "", perItem: "" };
}

// ─── Sub-Components ─────────────────────────────────────────────────────────

/**
 * The docs URL for the first of `keys` with an entry in `DOCS_LINKS`, for the
 * configured platform unless `platform` names another.
 */
function useDocsHref(keys: Array<string | undefined>, platform?: string): string | undefined {
  const configured = useContext(DocsPlatformContext);
  const path = docsPath(keys, platform ?? configured);
  const href = useBaseUrl(path ?? "/");
  return path ? href : undefined;
}

// Docs links open in a new tab: nothing on this page is persisted, so
// navigating away would throw the configuration away.

/** A heading's text as a link to its docs, or the plain text when it has none. */
function TitleLink({ docs, children }: { docs: string; children: React.ReactNode }) {
  const href = useDocsHref([docs]);
  if (!href) return <>{children}</>;
  return (
    <a className="cfg-title-link" href={href} target="_blank" rel="noopener" title="Open in the docs">
      {children}
      <LuArrowUpRight className="cfg-title-link-icon" aria-hidden />
    </a>
  );
}

/** Network-first's `fallbackAfterMs`, shown under a strategy picker while Network First is selected. */
function FallbackAfterInput({
  opt,
  numbers,
  onNumberChange,
}: {
  opt: NumberOption;
  numbers: Record<string, number>;
  onNumberChange: (id: string, v: number) => void;
}) {
  const sec = numbers[opt.id] ?? 0;
  return (
    <div className="cfg-numbers-grid">
      <NumberStepper opt={opt} value={sec} onChange={(v) => onNumberChange(opt.id, v)} />
      <div className="cfg-decay-hint">
        {sec > 0
          ? `After ${sec} s without a response, the request is answered from the cache while the download carries on and refreshes it. With nothing cached it keeps waiting.`
          : "Off - the request waits for the network, falling back to the cache only when the fetch fails."}
      </div>
    </div>
  );
}

/** `timeouts.connectMs` / `stallMs`: at the cache level, or as a per-request override. */
function TimeoutsSection({
  level,
  numbers,
  onNumberChange,
}: {
  level: "cache" | "item";
  numbers: Record<string, number>;
  onNumberChange: (id: string, v: number) => void;
}) {
  const options = level === "cache" ? TIMEOUT_NUMBER_OPTIONS : PER_ITEM_TIMEOUT_NUMBER_OPTIONS;
  return (
    <div className="cfg-section">
      <div className="cfg-section-header">
        <span className="cfg-section-icon"><Glyph icon={LuTimer} /></span>
        <div>
          <SectionTitle docs={level === "cache" ? "section:timeouts" : "section:perItemTimeouts"}>
            {level === "cache" ? "Timeouts" : "Per-Item Timeouts"}
          </SectionTitle>
          <p className="cfg-section-desc">
            {level === "cache" ? (
              <>
                How long one network attempt may go without progress: <code>connectMs</code> for the handshake
                (default 15 s), <code>stallMs</code> for the longest gap between received bytes (default 30 s).
                There is no total-duration limit - a large file on a slow but steady link keeps downloading.
                A timed-out attempt is a transport failure, so <code>retry.transport</code> decides whether it is retried.
              </>
            ) : (
              <>
                Override the cache-level <code>timeouts</code> for this request - field by field, so setting only{" "}
                <code>stallMs</code> keeps the cache's <code>connectMs</code>. 0 inherits.
              </>
            )}
          </p>
        </div>
      </div>
      <div className="cfg-numbers-grid">
        {options.map((opt) => (
          <NumberStepper
            key={opt.id}
            opt={opt}
            value={numbers[opt.id] ?? opt.value}
            onChange={(v) => onNumberChange(opt.id, v)}
          />
        ))}
      </div>
    </div>
  );
}

function SectionTitle({ docs, badge, children }: { docs: string; badge?: React.ReactNode; children: React.ReactNode }) {
  return (
    <h3 className="cfg-section-title">
      <TitleLink docs={docs}>{children}</TitleLink>
      {badge && <> {badge}</>}
    </h3>
  );
}

/**
 * A control's docs link, as its own small element: the pills, switches and
 * cards it sits beside already own their clicks, so it stops its click from
 * reaching them.
 */
function DocLink({ docs, fallback, label, platform }: { docs: string; fallback?: string; label: string; platform?: string }) {
  const href = useDocsHref([docs, fallback], platform);
  if (!href) return null;
  return (
    <a
      className="cfg-doc-link"
      href={href}
      target="_blank"
      rel="noopener"
      title="Open in the docs"
      aria-label={`${label} - open in the docs`}
      onClick={(e) => e.stopPropagation()}
    >
      <LuArrowUpRight aria-hidden />
    </a>
  );
}

/** A pill and its docs link, which sits on the pill's corner. */
function PillSlot({
  docs,
  fallback,
  label,
  platform,
  children,
}: {
  docs: string;
  fallback?: string;
  label: string;
  platform?: string;
  children: React.ReactNode;
}) {
  return (
    <span className="cfg-pill-slot">
      {children}
      <DocLink docs={docs} fallback={fallback} label={label} platform={platform} />
    </span>
  );
}

function PillPicker({
  section,
  selected,
  onSelect,
  multi,
  ctx,
  markKey,
}: {
  section: FeatureSection;
  selected: string | string[];
  onSelect: (id: string) => void;
  multi?: boolean;
  /** The selection key a template sets, when it is not the section's own id. */
  markKey?: string;
  /** Needed only when the section carries per-choice showWhen/disabledWhen gates. */
  ctx?: ConfigContext;
}) {
  const tplMark = useTemplateMark();
  const isSel = (id: string) =>
    multi ? (selected as string[]).includes(id) : selected === id;

  const visible = ctx
    ? section.choices.filter((c) => !c.showWhen || c.showWhen(ctx))
    : section.choices;

  return (
    <div className="cfg-section">
      <div className="cfg-section-header">
        <span className="cfg-section-icon"><Glyph icon={section.icon} /></span>
        <div>
          <SectionTitle docs={section.id}>{section.label}</SectionTitle>
          {section.description && (
            <p className="cfg-section-desc">{section.description}</p>
          )}
        </div>
        <span className="cfg-section-mode">{multi ? "pick many" : "pick one"}</span>
      </div>
      <div className="cfg-pills">
        {visible.map((c) => {
          const disabled = !!ctx && !!c.disabledWhen && c.disabledWhen(ctx);
          return (
            <PillSlot key={c.id} docs={`${section.id}.${c.id}`} fallback={section.id} label={c.label}>
              <button
                className={`cfg-pill${isSel(c.id) ? ` selected${tplMark(markKey ?? section.id)}` : ""}${disabled ? " disabled" : ""}`}
                onClick={() => { if (!disabled) onSelect(c.id); }}
                disabled={disabled}
                style={disabled ? { opacity: 0.45, cursor: "not-allowed" } : undefined}
                title={disabled && c.disabledMessage ? c.disabledMessage : c.description}
              >
                {c.icon && <span className="cfg-pill-icon"><Glyph icon={c.icon} /></span>}
                <span>{c.label}</span>
              </button>
            </PillSlot>
          );
        })}
      </div>
      {visible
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
  disabled,
  docs,
}: {
  opt: NumberOption;
  value: number;
  onChange: (v: number) => void;
  /** Greyed out and inert - used when a paired switch says "not specified". */
  disabled?: boolean;
  /** The docs entry to use when `opt.id` has none of its own. */
  docs?: string;
}) {
  const tplMark = useTemplateMark();
  return (
    <div className={`cfg-number${disabled ? " disabled" : ""}`}>
      <label className="cfg-number-label">
        <span className="cfg-number-icon"><Glyph icon={opt.icon} /></span>
        {opt.label}
        <DocLink docs={opt.id} fallback={docs} label={opt.label} />
      </label>
      <div className={`cfg-number-control${tplMark(opt.id)}`}>
        {/* The bar and cross are drawn in CSS (see .cfg-stepper-btn), so the
            label has to come from aria rather than the button's text. */}
        <button
          className="cfg-stepper-btn minus"
          aria-label={`Decrease ${opt.label}`}
          disabled={disabled}
          onClick={() => onChange(Math.max(opt.min, +(value - opt.step).toFixed(2)))}
        />
        <input
          type="number"
          className="cfg-number-input"
          value={value}
          min={opt.min}
          max={opt.max}
          step={opt.step}
          disabled={disabled}
          onChange={(e) => {
            const v = parseFloat(e.target.value);
            if (!isNaN(v)) onChange(Math.min(opt.max, Math.max(opt.min, v)));
          }}
        />
        <span className="cfg-number-unit">{opt.unit}</span>
        <button
          className="cfg-stepper-btn plus"
          aria-label={`Increase ${opt.label}`}
          disabled={disabled}
          onClick={() => onChange(Math.min(opt.max, +(value + opt.step).toFixed(2)))}
        />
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
  const tplMark = useTemplateMark();
  return (
    <div className={`cfg-toggle-card${enabled && !disabled ? " enabled" : ""}${disabled ? " disabled" : ""}`}>
      <div className="cfg-toggle-header" onClick={disabled ? undefined : onToggle} style={disabled ? { cursor: "default", opacity: 0.5 } : undefined}>
        <span className="cfg-toggle-icon"><Glyph icon={option.icon} /></span>
        <div className="cfg-toggle-info">
          <span className="cfg-toggle-label">
            {option.label}
            <DocLink docs={option.id} label={option.label} />
          </span>
          {disabled && disabledMessage ? (
            <span className="cfg-toggle-desc cfg-toggle-disabled-msg">{disabledMessage}</span>
          ) : option.description ? (
            <span className="cfg-toggle-desc">{option.description}</span>
          ) : null}
        </div>
        <div className={`cfg-switch${enabled && !disabled ? " on" : ""}${tplMark(option.id)}`}>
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
  const tplMark = useTemplateMark();
  const isMulti = opt.placeholder.includes("\n");
  return (
    <div className="cfg-text-input">
      <label className={`cfg-text-label${tplMark(opt.id)}`}>
        <span className="cfg-text-icon"><Glyph icon={opt.icon} /></span>
        <span>{opt.label}</span>
        <DocLink docs={opt.id} label={opt.label} />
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
  const tplMark = useTemplateMark();
  const httpEnabled = toggles.httpRetryEnabled ?? HTTP_RETRY_DEFAULTS.enabled;
  const httpMaxRetries = numbers.httpMaxRetries ?? HTTP_RETRY_DEFAULTS.maxRetries;
  const httpPerStatus = toggles.httpPerStatusExample ?? false;

  const transportEnabled = toggles.transportRetryEnabled ?? TRANSPORT_RETRY_DEFAULTS.enabled;
  const transportMaxRetries = numbers.transportMaxRetries ?? TRANSPORT_RETRY_DEFAULTS.maxRetries;
  const waitForReconnect = toggles.transportWaitForReconnect ?? TRANSPORT_RETRY_DEFAULTS.waitForReconnect;
  const reconnectWaitSec = numbers.transportReconnectWaitSec ?? TRANSPORT_RETRY_DEFAULTS.reconnectWaitSec;

  // Per-lane backoff curve editor. Both lanes expose the same four knobs
  // (backoff / backoffDelayMs / maxBackoffDelayMs / backoffJitter) but each
  // lane persists them under its own ids - the lanes are fully independent.
  const backoffEditor = (lane: "http" | "transport") => {
    const selectId = `${lane}Backoff`;
    const delayId = `${lane}BackoffDelayMs`;
    const maxDelayId = `${lane}MaxBackoffDelayMs`;
    const jitterId = `${lane}BackoffJitter`;
    const defaults = lane === "http" ? HTTP_RETRY_DEFAULTS : TRANSPORT_RETRY_DEFAULTS;
    const backoff = singleSelections[selectId] ?? defaults.backoff;
    const jitter = numbers[jitterId] ?? defaults.backoffJitter;
    return (
      <>
        <p className="cfg-text-helper" style={{ marginTop: 8 }}>
          Backoff curve for this lane. <code>backoffJitter</code> adds &plusmn;{Math.round(jitter * 100)}% randomness to avoid thundering herds.
        </p>
        <div className="cfg-pills">
          {RETRY_BACKOFF_CHOICES.map((c) => (
            <PillSlot key={c.id} docs="retryBackoff" label={c.label}>
              <button
                className={`cfg-pill${backoff === c.id ? " selected" : ""}`}
                onClick={() => onSelect(selectId, c.id)}
                title={c.description}
              >
                {c.icon && <span className="cfg-pill-icon"><Glyph icon={c.icon} /></span>}
                <span>{c.label}</span>
              </button>
            </PillSlot>
          ))}
        </div>
        <div className="cfg-numbers-grid">
          <NumberStepper
            opt={{ id: delayId, label: "backoffDelayMs - base delay", icon: LuTimer, value: defaults.backoffDelayMs, min: 100, max: 30_000, step: 100, unit: "ms" }}
            value={numbers[delayId] ?? defaults.backoffDelayMs}
            onChange={(v) => onNumberChange(delayId, v)}
            docs="retryBackoff"
          />
          <NumberStepper
            opt={{ id: maxDelayId, label: "maxBackoffDelayMs - delay ceiling", icon: LuArrowUpToLine, value: defaults.maxBackoffDelayMs, min: 1000, max: 600_000, step: 1000, unit: "ms" }}
            value={numbers[maxDelayId] ?? defaults.maxBackoffDelayMs}
            onChange={(v) => onNumberChange(maxDelayId, v)}
            docs="retryBackoff"
          />
          <NumberStepper
            opt={{ id: jitterId, label: "backoffJitter (0\u20131)", icon: LuDices, value: defaults.backoffJitter, min: 0, max: 1, step: 0.05 }}
            value={jitter}
            onChange={(v) => onNumberChange(jitterId, v)}
            docs="retryBackoff"
          />
        </div>
      </>
    );
  };

  return (
    <div className="cfg-section cfg-retry">
      <div className="cfg-section-header">
        <span className="cfg-section-icon"><Glyph icon={LuRepeat} /></span>
        <div>
          <SectionTitle docs="section:retry">Retry</SectionTitle>
          <p className="cfg-section-desc">
            Two fully independent retry objects, each with its own <code>enabled</code> switch and its own backoff
            curve. <strong>Transport</strong> (<code>retry.transport</code>) covers requests that never completed
            (offline / DNS / TCP reset) - <em>on by default</em>. <strong>HTTP</strong> (<code>retry.http</code>)
            covers requests that completed with a retryable error status - <em>off by default</em>. Per-item retry
            settings merge per-lane, per-field onto these cache-level values.
          </p>
        </div>
      </div>

      <div className="cfg-retry-lanes">
        {/* ── Transport lane (retry.transport) ───────── */}
        <div className="cfg-retry-lane">
          <div className="cfg-retry-lane-header">
            <span className="cfg-retry-lane-tag tag-transport">retry.transport</span>
            <span className="cfg-retry-lane-default">on by default</span>
          </div>
          <p className="cfg-retry-lane-desc">
            The request <em>never completed</em> - offline, DNS failure, TCP reset, timeout. Enabled by default so a
            download resumes automatically the moment the network comes back.
          </p>

          <div className="cfg-toggle-inline" onClick={() => onToggle("transportRetryEnabled")}>
            <div className={`cfg-switch small${transportEnabled ? " on" : ""}${tplMark("transportRetryEnabled")}`}>
              <div className="cfg-switch-thumb" />
            </div>
            <div>
              <span><code>enabled</code> - retry connectivity failures<DocLink docs="transportRetryEnabled" label="Transport retry enabled" /></span>
              <p className="cfg-toggle-desc">When off, transport failures surface immediately - no reconnect handling.</p>
            </div>
          </div>

          {transportEnabled && (
            <>
              <div className="cfg-toggle-inline" onClick={() => onToggle("transportWaitForReconnect")}>
                <div className={`cfg-switch small${waitForReconnect ? " on" : ""}${tplMark("transportWaitForReconnect")}`}>
                  <div className="cfg-switch-thumb" />
                </div>
                <div>
                  <span><code>waitForReconnect</code> - park on the <code>online</code> event<DocLink docs="transportWaitForReconnect" label="waitForReconnect" /></span>
                  <p className="cfg-toggle-desc">When off, retries skip the online-wait and just sleep the backoff curve.</p>
                </div>
              </div>

              <div className="cfg-numbers-grid">
                <NumberStepper
                  opt={{ id: "transportMaxRetries", label: "maxRetries (\u22121 = unbounded)", icon: LuRepeat, value: TRANSPORT_RETRY_DEFAULTS.maxRetries, min: -1, max: 20, step: 1 }}
                  value={transportMaxRetries}
                  onChange={(v) => onNumberChange("transportMaxRetries", v)}
                />
                <NumberStepper
                  opt={{ id: "transportReconnectWaitSec", label: "reconnectWaitMs (s here, \u22121 = forever)", icon: LuTimer, value: TRANSPORT_RETRY_DEFAULTS.reconnectWaitSec, min: -1, max: 600, step: 5, unit: "s" }}
                  value={reconnectWaitSec}
                  onChange={(v) => onNumberChange("transportReconnectWaitSec", v)}
                />
              </div>
              <p className="cfg-text-helper">
                {transportMaxRetries < 0 ? "Unbounded retries" : `Up to ${transportMaxRetries} retry attempt${transportMaxRetries === 1 ? "" : "s"}`}
                {" \u00B7 "}
                {waitForReconnect
                  ? (reconnectWaitSec < 0 ? "wait forever for connectivity" : `wait at most ${reconnectWaitSec}s per reconnect cycle`)
                  : "no online-wait - backoff sleeps only"}.
              </p>
              {backoffEditor("transport")}
            </>
          )}
        </div>

        {/* ── HTTP lane (retry.http) ─────────────────── */}
        <div className="cfg-retry-lane">
          <div className="cfg-retry-lane-header">
            <span className="cfg-retry-lane-tag tag-http">retry.http</span>
            <span className="cfg-retry-lane-default">off by default</span>
          </div>
          <p className="cfg-retry-lane-desc">
            The request <em>completed</em> but returned a retryable error status. When enabled,
            <code> 408 / 429 / 5xx</code> are retried; other 4xx are not (override per code
            via <code>perStatusCode</code>).
          </p>

          <div className="cfg-toggle-inline" onClick={() => onToggle("httpRetryEnabled")}>
            <div className={`cfg-switch small${httpEnabled ? " on" : ""}${tplMark("httpRetryEnabled")}`}>
              <div className="cfg-switch-thumb" />
            </div>
            <div>
              <span><code>enabled</code> - retry HTTP error statuses<DocLink docs="httpRetryEnabled" label="HTTP retry enabled" /></span>
              <p className="cfg-toggle-desc">Off (default): 4xx / 5xx surface immediately on the first attempt.</p>
            </div>
          </div>

          {httpEnabled && (
            <>
              <div className="cfg-numbers-grid">
                <NumberStepper
                  opt={{ id: "httpMaxRetries", label: "maxRetries - budget once enabled", icon: LuRepeat, value: HTTP_RETRY_DEFAULTS.maxRetries, min: 0, max: 20, step: 1 }}
                  value={httpMaxRetries}
                  onChange={(v) => onNumberChange("httpMaxRetries", v)}
                />
              </div>
              {backoffEditor("http")}
              <div className="cfg-toggle-inline" onClick={() => onToggle("httpPerStatusExample")}>
                <div className={`cfg-switch small${httpPerStatus ? " on" : ""}${tplMark("httpPerStatusExample")}`}>
                  <div className="cfg-switch-thumb" />
                </div>
                <div>
                  <span><code>perStatusCode</code> - include an example map<DocLink docs="httpPerStatusExample" label="HTTP retry perStatusCode" /></span>
                  <p className="cfg-toggle-desc">
                    Per-status overrides: each code takes <code>{"{ retry?, backoffMs?, maxRetries? }"}</code>.
                    Adds an illustrative <code>429</code> / <code>404</code> entry to the generated config.
                  </p>
                </div>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

/**
 * Negative cache - remembering that a fetch failed, so a broken asset stops
 * being re-requested. Unlike Retry, the whole section collapses to nothing
 * until the master switch is on, because that is exactly how the core behaves.
 */
function NegativeCacheSection({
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
  const tplMark = useTemplateMark();
  const d = NEGATIVE_CACHE_DEFAULTS;
  const enabled = toggles.negativeCacheEnabled ?? d.enabled;
  const consult = toggles.negativeCacheConsult ?? d.consult;
  const remember = toggles.negativeCacheRemember ?? d.remember;
  const honorHeaders = toggles.negativeCacheHonorServerHeaders ?? d.honorServerHeaders;
  const transport = toggles.negativeCacheTransport ?? d.transport;
  const perStatus = toggles.negativeCachePerStatusExample ?? false;
  const backoff = singleSelections.negativeCacheBackoff ?? d.backoff;
  const after = numbers.negativeCacheAfter ?? d.after;
  const ttlSec = numbers.negativeCacheTtlSec ?? d.ttlSeconds;
  const maxTtlSec = numbers.negativeCacheMaxTtlSec ?? d.maxTtlSeconds;

  return (
    <div className="cfg-section cfg-negative-cache">
      <div className="cfg-section-header">
        <span className="cfg-section-icon"><Glyph icon={LuBan} /></span>
        <div>
          <SectionTitle docs="section:negativeCache">Negative Cache</SectionTitle>
          <p className="cfg-section-desc">
            Remembers that a fetch <em>failed</em>, so a permanently broken asset stops being re-requested on every
            render. Composes with Retry in series rather than competing with it: retry decides how hard to try
            <em> within</em> one request, this decides when the asset may be tried <em>again</em>. A suppressed request
            never reaches the retry machinery, because no request is made.
          </p>
        </div>
      </div>

      <div className="cfg-toggle-inline" onClick={() => onToggle("negativeCacheEnabled")}>
        <div className={`cfg-switch small${enabled ? " on" : ""}${tplMark("negativeCacheEnabled")}`}>
          <div className="cfg-switch-thumb" />
        </div>
        <div>
          <span><code>enabled</code> - remember failures<DocLink docs="negativeCacheEnabled" label="Negative cache enabled" /></span>
          <p className="cfg-toggle-desc">
            Off by default, and deliberately so: suppression swallows errors, and in development you want to see them.
            Switch it on for production traffic - <code>{"{ enabled: true }"}</code> is the whole opt-in, since every
            other field already has a recommended default.
          </p>
        </div>
      </div>

      {enabled && (
        <>
          <div className="cfg-toggle-inline" onClick={() => onToggle("negativeCacheConsult")}>
            <div className={`cfg-switch small${consult ? " on" : ""}${tplMark("negativeCacheConsult")}`}>
              <div className="cfg-switch-thumb" />
            </div>
            <div>
              <span><code>consult</code> - actually suppress<DocLink docs="negativeCacheConsult" label="consult" /></span>
              <p className="cfg-toggle-desc">
                Turn this <strong>off</strong> for rollout mode: records and logs every failure, suppresses nothing. Watch
                <code> suppressedRequests</code> climb for a day to see what <em>would</em> have been suppressed, then
                turn it back on.
              </p>
            </div>
          </div>

          <div className="cfg-toggle-inline" onClick={() => onToggle("negativeCacheRemember")}>
            <div className={`cfg-switch small${remember ? " on" : ""}${tplMark("negativeCacheRemember")}`}>
              <div className="cfg-switch-thumb" />
            </div>
            <div>
              <span><code>remember</code> - write new records<DocLink docs="negativeCacheRemember" label="remember" /></span>
              <p className="cfg-toggle-desc">Off with <code>consult</code> on drains the existing records without adding any.</p>
            </div>
          </div>

          <div className="cfg-toggle-inline" onClick={() => onToggle("negativeCacheHonorServerHeaders")}>
            <div className={`cfg-switch small${honorHeaders ? " on" : ""}${tplMark("negativeCacheHonorServerHeaders")}`}>
              <div className="cfg-switch-thumb" />
            </div>
            <div>
              <span><code>honorServerHeaders</code> - the origin gets the last word<DocLink docs="negativeCacheHonorServerHeaders" label="honorServerHeaders" /></span>
              <p className="cfg-toggle-desc">
                <code>Retry-After</code> / <code>Cache-Control</code> on the <em>error</em> response beats the policy below.
                RFC 9111 already makes 404 and 410 cacheable, so an origin with an opinion about its own errors should win.
                <code> no-store</code> on an error means &ldquo;do not remember this&rdquo;.
              </p>
            </div>
          </div>

          <div className="cfg-toggle-inline" onClick={() => onToggle("negativeCacheTransport")}>
            <div className={`cfg-switch small${transport ? " on" : ""}${tplMark("negativeCacheTransport")}`}>
              <div className="cfg-switch-thumb" />
            </div>
            <div>
              <span><code>transport</code> - remember offline / DNS failures too<DocLink docs="negativeCacheTransport" label="Negative cache transport" /></span>
              <p className="cfg-toggle-desc">
                Off by default, and the default worth keeping: a transport failure describes <em>your network</em>, not the
                asset, so remembering one lets a train tunnel poison the cache for every asset you touched underground.
              </p>
            </div>
          </div>

          <p className="cfg-text-helper" style={{ marginTop: 12 }}>
            <strong>Window overrides.</strong> Leave these at <code>0</code> to keep the recommended <em>per-status</em>
            policy, which is what you want: 410 is remembered for 6 h on the first failure, 404 for 5 min, a 5xx only
            after three failures and then for 30 s, and 401/403 never (they are about the caller, and re-authenticating
            would otherwise stay broken). A non-zero value here overrides <strong>every</strong> status at once.
          </p>
          <div className="cfg-numbers-grid">
            <NumberStepper
              opt={{ id: "negativeCacheAfter", label: "after - failures before suppressing (0 = per status)", icon: LuHash, value: d.after, min: 0, max: 10, step: 1 }}
              value={after}
              onChange={(v) => onNumberChange("negativeCacheAfter", v)}
            />
            <NumberStepper
              opt={{ id: "negativeCacheTtlSec", label: "ttlSeconds - base window (0 = per status)", icon: LuTimer, value: d.ttlSeconds, min: 0, max: 86_400, step: 30, unit: "s" }}
              value={ttlSec}
              onChange={(v) => onNumberChange("negativeCacheTtlSec", v)}
            />
            <NumberStepper
              opt={{ id: "negativeCacheMaxTtlSec", label: "maxTtlSeconds - window ceiling (0 = per status)", icon: LuArrowUpToLine, value: d.maxTtlSeconds, min: 0, max: 604_800, step: 300, unit: "s" }}
              value={maxTtlSec}
              onChange={(v) => onNumberChange("negativeCacheMaxTtlSec", v)}
            />
          </div>

          <p className="cfg-text-helper" style={{ marginTop: 8 }}>
            Windows escalate: each consecutive failure grows the window along this curve, up to the ceiling. A dead URL
            gets retried at 5 min, 10, 20, 40, then hourly forever - rather than every 5 minutes for eternity.
          </p>
          <div className="cfg-pills">
            {RETRY_BACKOFF_CHOICES.map((c) => (
              <PillSlot key={c.id} docs="negativeCacheBackoff" label={c.label}>
                <button
                  className={`cfg-pill${backoff === c.id ? " selected" : ""}`}
                  onClick={() => onSelect("negativeCacheBackoff", c.id)}
                  title={c.description}
                >
                  {c.icon && <span className="cfg-pill-icon"><Glyph icon={c.icon} /></span>}
                  <span>{c.label}</span>
                </button>
              </PillSlot>
            ))}
          </div>

          <div className="cfg-numbers-grid" style={{ marginTop: 12 }}>
            <NumberStepper
              opt={{ id: "negativeCacheMaxEntries", label: "maxEntries - ceiling on records", icon: LuPackage, value: d.maxEntries, min: 0, max: 20_000, step: 256 }}
              value={numbers.negativeCacheMaxEntries ?? d.maxEntries}
              onChange={(v) => onNumberChange("negativeCacheMaxEntries", v)}
            />
            <NumberStepper
              opt={{ id: "negativeCacheRetainSec", label: "retainAfterExpirySeconds", icon: LuArchive, value: d.retainAfterExpirySeconds, min: 0, max: 604_800, step: 300, unit: "s" }}
              value={numbers.negativeCacheRetainSec ?? d.retainAfterExpirySeconds}
              onChange={(v) => onNumberChange("negativeCacheRetainSec", v)}
            />
          </div>
          <p className="cfg-text-helper">
            <code>maxEntries</code> bounds an app that walks thousands of dead URLs (2048 records is roughly 400 KB of
            index, least-recent evicted first). <code>retainAfterExpirySeconds</code> is why a record outlives its own
            window: dropping it also drops the failure count, which resets the escalation and hands a chronically dead
            asset its full request budget back.
          </p>

          <div className="cfg-toggle-inline" onClick={() => onToggle("negativeCachePerStatusExample")}>
            <div className={`cfg-switch small${perStatus ? " on" : ""}${tplMark("negativeCachePerStatusExample")}`}>
              <div className="cfg-switch-thumb" />
            </div>
            <div>
              <span><code>perStatusCode</code> - include an example map<DocLink docs="negativeCachePerStatusExample" label="Negative cache perStatusCode" /></span>
              <p className="cfg-toggle-desc">
                Per-status overrides: each code takes <code>{"{ remember?, after?, ttlSeconds?, maxTtlSeconds? }"}</code>.
                Same key space as the retry map, different question - that one asks &ldquo;is this worth re-attempting
                now&rdquo;, this one asks &ldquo;how long is it remembered&rdquo;.
              </p>
            </div>
          </div>
        </>
      )}
    </div>
  );
}

/**
 * Per-item retry override - the same two lanes as the cache-level Retry
 * section, but each lane starts as "Inherit" (emit nothing; the cache-level
 * lane applies as-is). Flipping a lane to "Override" reveals the full lane
 * controls; the generated GetOptions then carries `enabled` plus every field
 * moved off the canonical defaults, merged per-field onto the cache level.
 */
function PerItemRetrySection({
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
  const tplMark = useTemplateMark();
  const httpMode = singleSelections.perItemHttpRetryMode ?? "inherit";
  const transportMode = singleSelections.perItemTransportRetryMode ?? "inherit";
  const httpEnabled = toggles.perItemHttpRetryEnabled ?? HTTP_RETRY_DEFAULTS.enabled;
  const httpPerStatus = toggles.perItemHttpPerStatusExample ?? false;
  const transportEnabled = toggles.perItemTransportRetryEnabled ?? TRANSPORT_RETRY_DEFAULTS.enabled;
  const waitForReconnect = toggles.perItemTransportWaitForReconnect ?? TRANSPORT_RETRY_DEFAULTS.waitForReconnect;
  const transportMaxRetries = numbers.perItemTransportMaxRetries ?? TRANSPORT_RETRY_DEFAULTS.maxRetries;
  const reconnectWaitSec = numbers.perItemTransportReconnectWaitSec ?? TRANSPORT_RETRY_DEFAULTS.reconnectWaitSec;

  const modePills = (sectionId: string, current: string) => (
    <div className="cfg-pills">
      {PER_ITEM_RETRY_MODE_CHOICES.map((c) => (
        <PillSlot key={c.id} docs="perItemRetryMode" label={c.label}>
          <button
            className={`cfg-pill${current === c.id ? " selected" : ""}`}
            onClick={() => onSelect(sectionId, c.id)}
            title={c.description}
          >
            <span>{c.label}</span>
          </button>
        </PillSlot>
      ))}
    </div>
  );

  // Same per-lane backoff editor as the cache-level section, persisted
  // under the per-item lane ids (perItemHttp* / perItemTransport*).
  const backoffEditor = (lane: "perItemHttp" | "perItemTransport") => {
    const selectId = `${lane}Backoff`;
    const delayId = `${lane}BackoffDelayMs`;
    const maxDelayId = `${lane}MaxBackoffDelayMs`;
    const jitterId = `${lane}BackoffJitter`;
    const defaults = lane === "perItemHttp" ? HTTP_RETRY_DEFAULTS : TRANSPORT_RETRY_DEFAULTS;
    const backoff = singleSelections[selectId] ?? defaults.backoff;
    const jitter = numbers[jitterId] ?? defaults.backoffJitter;
    return (
      <>
        <div className="cfg-pills">
          {RETRY_BACKOFF_CHOICES.map((c) => (
            <PillSlot key={c.id} docs="retryBackoff" label={c.label}>
              <button
                className={`cfg-pill${backoff === c.id ? " selected" : ""}`}
                onClick={() => onSelect(selectId, c.id)}
                title={c.description}
              >
                {c.icon && <span className="cfg-pill-icon"><Glyph icon={c.icon} /></span>}
                <span>{c.label}</span>
              </button>
            </PillSlot>
          ))}
        </div>
        <div className="cfg-numbers-grid">
          <NumberStepper
            opt={{ id: delayId, label: "backoffDelayMs - base delay", icon: LuTimer, value: defaults.backoffDelayMs, min: 100, max: 30_000, step: 100, unit: "ms" }}
            value={numbers[delayId] ?? defaults.backoffDelayMs}
            onChange={(v) => onNumberChange(delayId, v)}
            docs="retryBackoff"
          />
          <NumberStepper
            opt={{ id: maxDelayId, label: "maxBackoffDelayMs - delay ceiling", icon: LuArrowUpToLine, value: defaults.maxBackoffDelayMs, min: 1000, max: 600_000, step: 1000, unit: "ms" }}
            value={numbers[maxDelayId] ?? defaults.maxBackoffDelayMs}
            onChange={(v) => onNumberChange(maxDelayId, v)}
            docs="retryBackoff"
          />
          <NumberStepper
            opt={{ id: jitterId, label: "backoffJitter (0\u20131)", icon: LuDices, value: defaults.backoffJitter, min: 0, max: 1, step: 0.05 }}
            value={jitter}
            onChange={(v) => onNumberChange(jitterId, v)}
            docs="retryBackoff"
          />
        </div>
      </>
    );
  };

  return (
    <div className="cfg-section cfg-retry">
      <div className="cfg-section-header">
        <span className="cfg-section-icon"><Glyph icon={LuRepeat} /></span>
        <div>
          <SectionTitle docs="section:perItemRetry">Per-Item Retry Override</SectionTitle>
          <p className="cfg-section-desc">
            <code>GetOptions.retry</code> has the same two-lane shape as the cache-level policy and merges
            <strong> per-lane, per-field</strong> onto it - <code>{"{ transport: { maxRetries: 5 } }"}</code> overrides only
            that field and inherits everything else. Lanes left on <em>Inherit</em> emit nothing.
          </p>
        </div>
      </div>

      <div className="cfg-retry-lanes">
        {/* ── Transport lane (retry.transport) ───────── */}
        <div className="cfg-retry-lane">
          <div className="cfg-retry-lane-header">
            <span className="cfg-retry-lane-tag tag-transport">retry.transport</span>
            <span className="cfg-retry-lane-default">{transportMode === "inherit" ? "inherits the cache-level lane" : "overridden for this request"}</span>
          </div>
          {modePills("perItemTransportRetryMode", transportMode)}
          {transportMode === "override" && (
            <>
              <div className="cfg-toggle-inline" onClick={() => onToggle("perItemTransportRetryEnabled")}>
                <div className={`cfg-switch small${transportEnabled ? " on" : ""}${tplMark("perItemTransportRetryEnabled")}`}>
                  <div className="cfg-switch-thumb" />
                </div>
                <div>
                  <span><code>enabled</code> - retry connectivity failures for this request<DocLink docs="perItemTransportRetryEnabled" label="Per-item transport retry enabled" /></span>
                  <p className="cfg-toggle-desc">Always emitted when overriding - turn it off to make this one request fail fast while the cache keeps reconnect handling on.</p>
                </div>
              </div>
              {transportEnabled && (
                <>
                  <div className="cfg-toggle-inline" onClick={() => onToggle("perItemTransportWaitForReconnect")}>
                    <div className={`cfg-switch small${waitForReconnect ? " on" : ""}${tplMark("perItemTransportWaitForReconnect")}`}>
                      <div className="cfg-switch-thumb" />
                    </div>
                    <div>
                      <span><code>waitForReconnect</code> - park on the <code>online</code> event<DocLink docs="perItemTransportWaitForReconnect" label="Per-item waitForReconnect" /></span>
                      <p className="cfg-toggle-desc">When off, retries skip the online-wait and just sleep the backoff curve.</p>
                    </div>
                  </div>
                  <div className="cfg-numbers-grid">
                    <NumberStepper
                      opt={{ id: "perItemTransportMaxRetries", label: "maxRetries (\u22121 = unbounded)", icon: LuRepeat, value: TRANSPORT_RETRY_DEFAULTS.maxRetries, min: -1, max: 20, step: 1 }}
                      value={transportMaxRetries}
                      onChange={(v) => onNumberChange("perItemTransportMaxRetries", v)}
                    />
                    <NumberStepper
                      opt={{ id: "perItemTransportReconnectWaitSec", label: "reconnectWaitMs (s here, \u22121 = forever)", icon: LuTimer, value: TRANSPORT_RETRY_DEFAULTS.reconnectWaitSec, min: -1, max: 600, step: 5, unit: "s" }}
                      value={reconnectWaitSec}
                      onChange={(v) => onNumberChange("perItemTransportReconnectWaitSec", v)}
                    />
                  </div>
                  {backoffEditor("perItemTransport")}
                </>
              )}
            </>
          )}
        </div>

        {/* ── HTTP lane (retry.http) ─────────────────── */}
        <div className="cfg-retry-lane">
          <div className="cfg-retry-lane-header">
            <span className="cfg-retry-lane-tag tag-http">retry.http</span>
            <span className="cfg-retry-lane-default">{httpMode === "inherit" ? "inherits the cache-level lane" : "overridden for this request"}</span>
          </div>
          {modePills("perItemHttpRetryMode", httpMode)}
          {httpMode === "override" && (
            <>
              <div className="cfg-toggle-inline" onClick={() => onToggle("perItemHttpRetryEnabled")}>
                <div className={`cfg-switch small${httpEnabled ? " on" : ""}${tplMark("perItemHttpRetryEnabled")}`}>
                  <div className="cfg-switch-thumb" />
                </div>
                <div>
                  <span><code>enabled</code> - retry HTTP error statuses for this request<DocLink docs="perItemHttpRetryEnabled" label="Per-item HTTP retry enabled" /></span>
                  <p className="cfg-toggle-desc">Always emitted when overriding - e.g. enable 408/429/5xx retries for just this call (or disable them when the cache has them on).</p>
                </div>
              </div>
              {httpEnabled && (
                <>
                  <div className="cfg-numbers-grid">
                    <NumberStepper
                      opt={{ id: "perItemHttpMaxRetries", label: "maxRetries - budget once enabled", icon: LuRepeat, value: HTTP_RETRY_DEFAULTS.maxRetries, min: 0, max: 20, step: 1 }}
                      value={numbers.perItemHttpMaxRetries ?? HTTP_RETRY_DEFAULTS.maxRetries}
                      onChange={(v) => onNumberChange("perItemHttpMaxRetries", v)}
                    />
                  </div>
                  {backoffEditor("perItemHttp")}
                  <div className="cfg-toggle-inline" onClick={() => onToggle("perItemHttpPerStatusExample")}>
                    <div className={`cfg-switch small${httpPerStatus ? " on" : ""}${tplMark("perItemHttpPerStatusExample")}`}>
                      <div className="cfg-switch-thumb" />
                    </div>
                    <div>
                      <span><code>perStatusCode</code> - include an example map<DocLink docs="perItemHttpPerStatusExample" label="Per-item HTTP retry perStatusCode" /></span>
                      <p className="cfg-toggle-desc">Adds the illustrative <code>429</code> / <code>404</code> per-status entries to this request's override.</p>
                    </div>
                  </div>
                </>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}

const INDEX_MODE_CHOICES = [
  { id: "auto", label: "Auto", icon: LuSparkles, description: "Default - resolves to coalesced write-back" },
  { id: "coalesced", label: "Coalesced", icon: LuCombine, description: "Debounced write-back: mutations batch in memory, flush on the debounce timer / batch cap" },
  { id: "through", label: "Write-through", icon: LuPenLine, description: "Every mutation's record written immediately - needs a granular index backend (O(1) per key)" },
];

/**
 * Index persistence & coherence tuning - applies to BOTH cores: the JS core's
 * `indexPersistence` / `indexCoherence` config groups and the C++ core's
 * identical groups (one `index_tuning_json` doc on the C ABI).
 */
function IndexTuningSection({
  ctx,
  toggles,
  numbers,
  singleSelections,
  onToggle,
  onNumberChange,
  onSelect,
}: {
  ctx: ConfigContext;
  toggles: Record<string, boolean>;
  numbers: Record<string, number>;
  singleSelections: Record<string, string>;
  onToggle: (id: string) => void;
  onNumberChange: (id: string, v: number) => void;
  onSelect: (sectionId: string, choiceId: string) => void;
}) {
  const tplMark = useTemplateMark();
  const mode = singleSelections.indexPersistenceMode ?? INDEX_TUNING_DEFAULTS.mode;
  const coalesced = mode !== "through";
  const shared = toggles.indexShared ?? INDEX_TUNING_DEFAULTS.shared;
  const readThrough = toggles.indexReadThrough ?? INDEX_TUNING_DEFAULTS.readThrough;
  const syncOnStartup = toggles.syncOnStartup ?? SYNC_DEFAULTS.onStartup;
  const syncPeriodic = toggles.syncPeriodic ?? SYNC_DEFAULTS.periodic;
  const syncRemoveOrphans = toggles.syncRemoveOrphanedFiles ?? SYNC_DEFAULTS.removeOrphanedFiles;

  return (
    <div className="cfg-section">
      <div className="cfg-section-header">
        <span className="cfg-section-icon"><Glyph icon={LuPenLine} /></span>
        <div>
          <SectionTitle docs="section:indexTuning">Index Persistence, Coherence &amp; Sync</SectionTitle>
          <p className="cfg-section-desc">
            When in-memory index mutations reach the backing store, whether the
            index is shared across realms (tab + Service Worker, app + extension),
            and how it is reconciled against the files actually on disk.
            Same knobs on the JS and C++ cores. Defaults are pre-selected; the
            generated config only includes what you change.
          </p>
        </div>
      </div>

      {/* ── Write cadence (indexPersistence) ──────────── */}
      <div className="cfg-pills" style={{ marginTop: 12 }}>
        {INDEX_MODE_CHOICES.map((c) => (
          <PillSlot key={c.id} docs="indexPersistenceMode" label={c.label}>
            <button
              className={`cfg-pill${mode === c.id ? " selected" : ""}`}
              onClick={() => onSelect("indexPersistenceMode", c.id)}
              title={c.description}
            >
              {c.icon && <span className="cfg-pill-icon"><Glyph icon={c.icon} /></span>}
              <span>{c.label}</span>
            </button>
          </PillSlot>
        ))}
      </div>
      <p className="cfg-text-helper">
        {INDEX_MODE_CHOICES.find((c) => c.id === mode)?.description}
      </p>

      {coalesced && (
        <div className="cfg-numbers-grid">
          <NumberStepper
            opt={{ id: "indexDebounceMs", label: "Debounce (ms)", icon: LuTimer, value: INDEX_TUNING_DEFAULTS.debounceMs, min: 0, max: 5000, step: 50, unit: "ms" }}
            value={numbers.indexDebounceMs ?? INDEX_TUNING_DEFAULTS.debounceMs}
            onChange={(v) => onNumberChange("indexDebounceMs", v)}
          />
          <NumberStepper
            opt={{ id: "indexMaxDelayMs", label: "Max delay (ms)", icon: LuArrowUpToLine, value: INDEX_TUNING_DEFAULTS.maxDelayMs, min: 100, max: 30_000, step: 100, unit: "ms" }}
            value={numbers.indexMaxDelayMs ?? INDEX_TUNING_DEFAULTS.maxDelayMs}
            onChange={(v) => onNumberChange("indexMaxDelayMs", v)}
          />
          <NumberStepper
            opt={{ id: "indexMaxBatch", label: "Max batch (changes)", icon: LuHash, value: INDEX_TUNING_DEFAULTS.maxBatch, min: 1, max: 10_000, step: 32 }}
            value={numbers.indexMaxBatch ?? INDEX_TUNING_DEFAULTS.maxBatch}
            onChange={(v) => onNumberChange("indexMaxBatch", v)}
          />
        </div>
      )}

      {usesWebJsCore(ctx) && (
        <div className="cfg-toggle-inline" onClick={() => onToggle("indexFlushOnHidden")}>
          <div className={`cfg-switch small${(toggles.indexFlushOnHidden ?? true) ? " on" : ""}${tplMark("indexFlushOnHidden")}`}>
            <div className="cfg-switch-thumb" />
          </div>
          <div>
            <span><code>flushOnHidden</code> <em>(web only)</em><DocLink docs="indexFlushOnHidden" label="flushOnHidden" /></span>
            <p className="cfg-toggle-desc">
              Also flush pending index writes on <code>pagehide</code> / tab hidden / destroy. On by default.
            </p>
          </div>
        </div>
      )}

      {/* ── Cross-realm coherence (indexCoherence) ────── */}
      <div className="cfg-section cfg-optin-section" style={{ marginTop: 12 }}>
        <p className="cfg-section-desc" style={{ margin: "0 0 8px" }}>
          <strong><TitleLink docs="section:indexCoherence">Cross-realm coherence</TitleLink></strong> - share one backing index across
          realms. Requires a <em>granular</em> index backend (IndexedDB / OPFS /
          Cache API index on web, SQLite on native); both off by default.
        </p>
        <div className="cfg-toggle-inline" onClick={() => onToggle("indexReadThrough")}>
          <div className={`cfg-switch small${readThrough ? " on" : ""}${tplMark("indexReadThrough")}`}>
            <div className="cfg-switch-thumb" />
          </div>
          <div>
            <span><code>readThrough</code><DocLink docs="indexReadThrough" label="readThrough" /></span>
            <p className="cfg-toggle-desc">
              Consult the backing index on public reads so cross-realm creates / updates /
              deletes are visible. The designated eviction owner uses this <em>without</em> "shared".
            </p>
          </div>
        </div>
        <div className="cfg-toggle-inline" onClick={() => onToggle("indexShared")}>
          <div className={`cfg-switch small${shared ? " on" : ""}${tplMark("indexShared")}`}>
            <div className="cfg-switch-thumb" />
          </div>
          <div>
            <span><code>shared</code> (secondary realm)<DocLink docs="indexShared" label="shared" /></span>
            <p className="cfg-toggle-desc">
              Marks this holder as a secondary realm: implies read-through and turns local
              periodic sweeps off - exactly one realm should own eviction.
            </p>
          </div>
        </div>
        <div className="cfg-numbers-grid">
          <NumberStepper
            opt={{ id: "indexStaleMs", label: "staleMs (0 = re-check every read)", icon: LuHourglass, value: INDEX_TUNING_DEFAULTS.staleMs, min: 0, max: 60_000, step: 100, unit: "ms" }}
            value={numbers.indexStaleMs ?? INDEX_TUNING_DEFAULTS.staleMs}
            onChange={(v) => onNumberChange("indexStaleMs", v)}
          />
        </div>
      </div>

      {/* ── Index sync ────────────────────────────────── */}
      <div className="cfg-section cfg-optin-section" style={{ marginTop: 12 }}>
        <p className="cfg-section-desc" style={{ margin: "0 0 8px" }}>
          <strong><TitleLink docs="section:indexSync">Index sync</TitleLink></strong> - the index says what the cache believes it
          has; the disk is what it actually has. They drift when the OS purges a
          directory or a process dies mid-write. A pass reconciles them, and by
          default it <em>repairs without deleting</em>.
        </p>
        <div className="cfg-toggle-inline" onClick={() => onToggle("syncOnStartup")}>
          <div className={`cfg-switch small${syncOnStartup ? " on" : ""}${tplMark("syncOnStartup")}`}>
            <div className="cfg-switch-thumb" />
          </div>
          <div>
            <span><code>onStartup</code><DocLink docs="syncOnStartup" label="Sync onStartup" /> <span className="cfg-explainer-default">on by default</span></span>
            <p className="cfg-toggle-desc">
              Reconcile shortly after init, off the calling thread - a large cache
              never delays your first frame. Turn it off and nothing runs
              automatically; <code>cache.sync()</code> by hand still works.
            </p>
          </div>
        </div>
        <div className="cfg-toggle-inline" onClick={() => onToggle("syncPeriodic")}>
          <div className={`cfg-switch small${syncPeriodic ? " on" : ""}${tplMark("syncPeriodic")}`}>
            <div className="cfg-switch-thumb" />
          </div>
          <div>
            <span><code>periodic</code><DocLink docs="syncPeriodic" label="Sync periodic" /></span>
            <p className="cfg-toggle-desc">
              Reconcile on a timer as well. Off by default - once per launch is
              truthful enough, and a repeating background walk is a decision worth
              making knowingly.
            </p>
          </div>
        </div>
        {syncPeriodic && (
          <div className="cfg-numbers-grid">
            <NumberStepper
              opt={{ id: "syncIntervalMin", label: "Interval (min)", icon: LuAlarmClock, value: SYNC_DEFAULTS.intervalMin, min: 5, max: 1440, step: 5, unit: "min" }}
              value={numbers.syncIntervalMin ?? SYNC_DEFAULTS.intervalMin}
              onChange={(v) => onNumberChange("syncIntervalMin", v)}
            />
          </div>
        )}
        <div className="cfg-toggle-inline" onClick={() => onToggle("syncRemoveOrphanedFiles")}>
          <div className={`cfg-switch small${syncRemoveOrphans ? " on" : ""}${tplMark("syncRemoveOrphanedFiles")}`}>
            <div className="cfg-switch-thumb" />
          </div>
          <div>
            <span><code>removeOrphanedFiles</code><DocLink docs="syncRemoveOrphanedFiles" label="removeOrphanedFiles" /></span>
            <p className="cfg-toggle-desc">
              Let the automatic passes delete as well as repair: rows whose bytes are
              gone, and files no entry claims. Off by default, because on the one
              launch where something else is wrong - a rolled-back app version, another
              writer on the same directory - a deleting pass throws away files you
              could still have used.
            </p>
          </div>
        </div>
        {syncRemoveOrphans && (
          <p className="cfg-text-helper">
            A manual <code>cache.sync()</code> is stricter than an automatic pass
            either way: it drops rows whose bytes are gone regardless, because you
            asked the index to reflect reality. Pass{" "}
            <code>{"{ removeOrphans: false }"}</code> to spare unclaimed files for
            one call.
          </p>
        )}
      </div>
    </div>
  );
}

/**
 * The four sections are an ordered sequence - you pick a template, then a
 * platform, then cache-wide options, then per-call ones - so they are numbered
 * rather than coloured.
 *
 * They used to be told apart by hue: a purple, a green, an indigo and an amber,
 * tinting each header's border and every card beneath it. That is four
 * saturated accents in a theme whose house rules allow one, and the hues were
 * arbitrary besides - nothing about "cache options" is indigo. A numeral says
 * something the colour never did, which is where in the sequence you are, and
 * it replaces the emoji as the header's glyph at the same time.
 *
 * The colour was also partly redundant: all four headers are sticky and stack
 * on screen together, so the section you are in is legible from the bar itself.
 */
const SECTION_NUMERALS = {
  templates: "I",
  platform: "II",
  cache: "III",
  item: "IV",
} as const;

function StickyHeader({
  title,
  subtitle,
  variant,
}: {
  title: string;
  subtitle?: string;
  variant: keyof typeof SECTION_NUMERALS;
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
      // just-after the previous wrapper's bottom edge - never overlapping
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
        <span className="cfg-sticky-numeral" aria-hidden="true">
          {SECTION_NUMERALS[variant]}
        </span>
        <div className="cfg-sticky-text">
          <span className="cfg-sticky-title">{title}</span>
          {subtitle && <span className="cfg-sticky-subtitle"> - {subtitle}</span>}
        </div>
        <span className="cfg-sticky-tag">
          {variant === "templates"
            ? "Presets"
            : variant === "platform"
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

/**
 * Prism's name for the language of each panel, per platform. Highlighting is
 * only as good as this: hand Prism the wrong grammar and it quietly returns
 * one plain token per line, which looks exactly like no highlighting at all.
 *
 * `install` is the odd one out, because it is a *different* file on every
 * platform - a Podfile, a Gradle script, a pubspec, a shell line - while the
 * other three panels are all the platform's own language. Every grammar named
 * here has to be in `additionalLanguages` in `docusaurus.config.ts`, which is
 * what registers it on the shared Prism instance.
 */
function panelLanguages(platform: string): Record<CodePanelKey, string> {
  const { code, install } = ((): { code: string; install: string } => {
    switch (platform) {
      case "ios":
        return { code: "swift", install: "ruby" };
      case "android":
        return { code: "kotlin", install: "kotlin" };
      case "flutter":
        return { code: "dart", install: "yaml" };
      case "desktop-cpp":
        return { code: "cpp", install: "bash" };
      default:
        // Every web and hybrid stack generates TypeScript-shaped snippets;
        // `tsx` covers the JSX in the React and Preact usage blocks too.
        return { code: "tsx", install: "bash" };
    }
  })();
  return {
    install,
    init: code,
    usage: code,
    perItem: code,
    // The service worker is a plain JS file whatever generated it.
    sw: "js",
  };
}

interface CodeChange {
  /** Which panel block to scroll + flash. */
  panel: CodePanelKey;
  /**
   * Optional regex (string source) used to find a specific line inside
   * the panel. Only used as a fallback when the diff between the old
   * and new snippet text finds nothing (i.e. the click didn't change
   * the generated code, so there is nothing to diff against).
   */
  linePattern?: string;
  /** Monotonic clock so the same field firing twice still re-triggers. */
  ts: number;
}

/**
 * Line-level diff: returns the indices in `next` that are new or changed
 * relative to `prev`. Modifications surface as an add (the replacement
 * line is flagged); pure deletions flag the line at the removal boundary
 * so the flash still lands where the code disappeared from.
 *
 * Common prefix/suffix are trimmed first, then an LCS walk over the
 * middle region separates genuinely-new lines from lines that merely
 * shifted position - so a single insertion near the top doesn't light
 * up everything below it.
 */
function diffChangedLines(prev: string[], next: string[]): Set<number> {
  const changed = new Set<number>();
  let start = 0;
  while (start < prev.length && start < next.length && prev[start] === next[start]) {
    start++;
  }
  let endPrev = prev.length;
  let endNext = next.length;
  while (endPrev > start && endNext > start && prev[endPrev - 1] === next[endNext - 1]) {
    endPrev--;
    endNext--;
  }
  const pLen = endPrev - start;
  const nLen = endNext - start;
  if (pLen === 0 && nLen === 0) return changed;
  if (nLen === 0) {
    // Deletion-only: flash the boundary line so the eye lands where
    // the block used to be.
    const idx = Math.min(start, next.length - 1);
    if (idx >= 0) changed.add(idx);
    return changed;
  }
  if (pLen === 0) {
    for (let i = start; i < endNext; i++) changed.add(i);
    return changed;
  }
  // Guard: generated snippets are a few hundred lines at most, but if a
  // pathological diff ever shows up, flag the whole middle rather than
  // burning CPU on a quadratic LCS.
  if (pLen * nLen > 500_000) {
    for (let i = start; i < endNext; i++) changed.add(i);
    return changed;
  }
  // LCS table over the trimmed middle.
  const width = nLen + 1;
  const dp = new Uint32Array((pLen + 1) * width);
  for (let i = 1; i <= pLen; i++) {
    for (let j = 1; j <= nLen; j++) {
      dp[i * width + j] =
        prev[start + i - 1] === next[start + j - 1]
          ? dp[(i - 1) * width + (j - 1)] + 1
          : Math.max(dp[(i - 1) * width + j], dp[i * width + (j - 1)]);
    }
  }
  // Backtrack: unmatched `next` lines are additions/modifications;
  // unmatched `prev` lines (deletions) flag the adjacent `next` line.
  let i = pLen;
  let j = nLen;
  while (i > 0 || j > 0) {
    if (i > 0 && j > 0 && prev[start + i - 1] === next[start + j - 1]) {
      i--;
      j--;
    } else if (j > 0 && (i === 0 || dp[i * width + (j - 1)] >= dp[(i - 1) * width + j])) {
      changed.add(start + j - 1);
      j--;
    } else {
      changed.add(Math.min(start + j, next.length - 1));
      i--;
    }
  }
  return changed;
}

function CodePanel({
  code,
  label,
  lang,
  panelKey,
  change,
}: {
  code: string;
  label: string;
  /** A Prism grammar name - see {@link panelLanguages}. */
  lang: string;
  panelKey: CodePanelKey;
  change: CodeChange | null;
}) {
  /**
   * The site's configured Prism theme, which is deliberately empty so that
   * `prism-otoe.css` can colour the `.token.<type>` classes from the same
   * `--otoe-*` variables as the rest of the page - see the `prism` block in
   * `docusaurus.config.ts`. Reading it through the hook rather than
   * highlighting with `prism-react-renderer`'s default theme matters: that
   * default writes literal hexes inline on every token, which would both
   * outrank the stylesheet and ignore the colour mode.
   */
  const prismTheme = usePrismTheme();
  const [copied, setCopied] = useState(false);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const lineRefs = useRef<Array<HTMLDivElement | null>>([]);
  // `flashCount` increments every time we receive a `change` targeted at
  // this panel - we use it as the React key on the flash overlay so the
  // CSS animation re-triggers cleanly even on repeated rapid changes.
  const [flashCount, setFlashCount] = useState(0);
  const [flashLines, setFlashLines] = useState<Set<number> | null>(null);
  // Snapshot of the snippet text as it was BEFORE the current change,
  // so we can diff old vs new and flash exactly the lines that were
  // added or modified - single lines, whole blocks, or scattered edits.
  const prevCodeRef = useRef(code);
  // Each change is handled once even though the effect also depends on
  // `lines` (a later unrelated code regen must not re-run a stale flash).
  const handledTsRef = useRef(0);

  const handleCopy = useCallback(() => {
    navigator.clipboard.writeText(code).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  }, [code]);

  const lines = useMemo(() => code.split("\n"), [code]);

  // When the change targets this panel, diff the previous snippet text
  // against the current one, flash every added/changed line, and scroll
  // the first one into view. The parent updates the selection and the
  // change marker in the same commit, so `lines` here is already the
  // regenerated code while `prevCodeRef` still holds the old text.
  useEffect(() => {
    if (!change || change.panel !== panelKey) {
      setFlashLines(null);
      return;
    }
    if (change.ts === handledTsRef.current) return;
    handledTsRef.current = change.ts;
    setFlashCount((n) => n + 1);

    let marked = diffChangedLines(prevCodeRef.current.split("\n"), lines);
    // The click didn't alter this panel's text (e.g. re-selecting a value
    // that generates identical code) - fall back to the field's regex so
    // the relevant existing line still gets pointed at.
    if (marked.size === 0 && change.linePattern) {
      try {
        const re = new RegExp(change.linePattern);
        const idx = lines.findIndex((l) => re.test(l));
        if (idx >= 0) marked = new Set([idx]);
      } catch {
        // Bad regex source - fall back to whole-panel flash.
      }
    }
    setFlashLines(marked.size > 0 ? marked : null);

    // Defer the scroll so React commits the new line refs first; then
    // prefer scrolling the first changed line into view, falling back
    // to the panel container.
    const firstIdx = marked.size > 0 ? Math.min(...marked) : null;
    const id = window.setTimeout(() => {
      const target =
        (firstIdx !== null && lineRefs.current[firstIdx]) || containerRef.current;
      target?.scrollIntoView({
        behavior: "smooth",
        block: firstIdx !== null ? "center" : "nearest",
      });
    }, 16);
    return () => window.clearTimeout(id);
  }, [change, panelKey, lines]);

  // Track the latest committed text for the next diff. Declared after the
  // diff effect so it runs second within the same commit.
  useEffect(() => {
    prevCodeRef.current = code;
  }, [code]);

  // Auto-clear the line highlights after the flash animation ends
  // so subsequent unrelated re-renders don't keep the lines highlighted.
  useEffect(() => {
    if (!flashLines) return;
    const id = window.setTimeout(() => setFlashLines(null), 1500);
    return () => window.clearTimeout(id);
  }, [flashLines, flashCount]);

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
      {/* Tokenised by the same renderer, grammar and (empty) theme as every
          code block in the docs, so the colours come from `prism-otoe.css`
          and stay in step with it. The lines are still this component's own
          elements rather than the renderer's, because each one needs a ref to
          scroll to and a class to flash. */}
      <Highlight code={code} language={lang} theme={prismTheme}>
        {({ className, tokens, getTokenProps }) => (
          <pre className={className}>
            <code>
              {tokens.map((line, i) => (
                <div
                  // Flashed lines are keyed to the flash generation so a rapid
                  // second change on the same line remounts it and the CSS
                  // animation re-runs (toggling the class alone won't).
                  key={flashLines?.has(i) ? `${i}-f${flashCount}` : i}
                  ref={(el) => {
                    lineRefs.current[i] = el;
                  }}
                  className={`cfg-code-line${flashLines?.has(i) ? " cfg-code-line-flash" : ""}`}
                >
                  {/* A blank line tokenises to nothing, or to one empty
                      token, and either way needs a character to keep its
                      height. */}
                  {line.every((token) => token.content === "")
                    ? "\u200B"
                    : line.map((token, t) => (
                        <span key={t} {...getTokenProps({ token })} />
                      ))}
                </div>
              ))}
            </code>
          </pre>
        )}
      </Highlight>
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
        <span className="cfg-section-icon"><Glyph icon={LuChartColumn} /></span>
        <div>
          <SectionTitle docs="section:evictionPreview">Live Eviction Preview</SectionTitle>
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
                  {r.wouldEvict ? <Glyph icon={LuX} /> : r.rank}
                </span>
                <span className="cfg-sim-cell cfg-sim-name">
                  <span className="cfg-sim-icon"><Glyph icon={r.entry.icon} /></span>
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
        <span className="cfg-sim-legend-item"><span style={{ color: "var(--otoe-danger)" }}><Glyph icon={LuX} inline /></span> Evicted</span>
        <span className="cfg-sim-legend-item"><span style={{ color: "var(--accent)" }}><Glyph icon={LuCheck} inline /></span> Kept</span>
        <span className="cfg-sim-legend-item">{totalMB.toFixed(0)} MB total / {maxSizeMB} MB max</span>
      </div>
    </div>
  );
}

// ─── Main Page ──────────────────────────────────────────────────────────────

/**
 * The ids the generic controls look up in `DOCS_LINKS` - every picker
 * section, toggle card, number and text option - so the smoke script can
 * hold each to having an entry. Choices are left out because they fall back
 * to their section's.
 */
export function controlDocsKeys(): string[] {
  const sections = [
    ...JS_FEATURES, ...NATIVE_FEATURES,
    VIDEO_STORAGE_MODE, VIDEO_EVICTION_MODE, STORAGE_LAYOUT, DEFAULT_NAMING, MOBILE_LOCATION, URL_SOURCE,
    PER_ITEM_STRATEGIES, PER_ITEM_NAMING, PER_ITEM_PRIORITY, PER_ITEM_CREDENTIALS, PER_ITEM_URL_SOURCE,
    PER_ITEM_METHOD, PER_ITEM_RANGE,
  ];
  const numbers = [
    ...NUMBER_OPTIONS, ...VIDEO_NUMBER_OPTIONS, ...TIMEOUT_OPTIONS, DECAY_HALFLIFE_OPTION, ...DECAY_WEIGHT_OPTIONS,
    PER_ITEM_MAX_IN_MEMORY_BODY_OPTION,
    ...TOGGLE_FEATURES.flatMap((t) => t.children ?? []),
  ];
  const texts = [...CACHE_TEXT_OPTIONS, ...PER_ITEM_TEXT_OPTIONS, PER_ITEM_BODY_OPTION];
  return [...sections, ...TOGGLE_FEATURES, ...numbers, ...texts].map((o) => o.id);
}

// ─── Default state builders ─────────────────────────────────────────────────
//
// Shared by the useState initializers AND the template applier - applying
// a template means "reset every knob to these defaults, then overlay the
// template's overrides", so both paths must agree on what "default" means.

export const DEFAULT_PLATFORM = "react";
export const DEFAULT_TARGET_PLATFORMS = ["web", "ios", "android"];

export function buildDefaultSingleSelections(): Record<string, string> {
  const defaults: Record<string, string> = {};
  for (const s of [
    ...JS_FEATURES,
    ...NATIVE_FEATURES,
    PER_ITEM_STRATEGIES,
    STORAGE_LAYOUT,
    DEFAULT_NAMING,
    MOBILE_LOCATION,
    URL_SOURCE,
    PER_ITEM_URL_SOURCE,
    PER_ITEM_NAMING,
    PER_ITEM_PRIORITY,
    PER_ITEM_CREDENTIALS,
    PER_ITEM_METHOD,
    PER_ITEM_RANGE,
  ]) {
    const def = s.choices.find((c) => c.isDefault);
    defaults[s.id] = def?.id ?? s.choices[0]?.id ?? "";
  }
  // Per-item retry lanes: no override by default; lane fields mirror the
  // canonical core defaults (same as the cache-level lanes).
  defaults.perItemHttpRetryMode = "inherit";
  defaults.perItemTransportRetryMode = "inherit";
  defaults.perItemHttpBackoff = HTTP_RETRY_DEFAULTS.backoff;
  defaults.perItemTransportBackoff = TRANSPORT_RETRY_DEFAULTS.backoff;
  defaults.iosBackend = "native";
  defaults.androidBackend = "native";
  // Hybrid stacks pick storage per target platform (web / iOS / Android).
  defaults.storageWeb = "cache-api";
  defaults.storageIos = "rnfs";
  defaults.storageAndroid = "rnfs";
  defaults.httpBackoff = HTTP_RETRY_DEFAULTS.backoff;
  defaults.transportBackoff = TRANSPORT_RETRY_DEFAULTS.backoff;
  defaults.negativeCacheBackoff = NEGATIVE_CACHE_DEFAULTS.backoff;
  defaults.indexPersistenceMode = INDEX_TUNING_DEFAULTS.mode;
  defaults.logLevel = DEFAULT_LOG_LEVEL;
  // Video shape sub-options (visible when the toggle is on). Chunk eviction is
  // the point of turning the feature on, so it is preselected; storage is left
  // unset so the core promotes it to chunks rather than the user having to.
  defaults.videoEvictionMode = "chunk";
  defaults.videoStorageMode = "auto";
  return defaults;
}

export function buildDefaultToggles(): Record<string, boolean> {
  const t: Record<string, boolean> = {};
  for (const f of TOGGLE_FEATURES) t[f.id] = f.enabled;
  t.perItemPinned = false;
  t.perItemIgnoreHeaders = false;
  t.perItemIncludeQueryString = true;
  // Opt-in: also emit a fire-and-forget `cache.prefetch(url, opts)` example
  // that warms this URL ahead of first use (low priority, idempotent).
  t.perItemPrefetch = false;
  // Per-item retry lane fields (only emitted when the lane is overridden).
  t.perItemHttpRetryEnabled = HTTP_RETRY_DEFAULTS.enabled;
  t.perItemHttpPerStatusExample = false;
  t.perItemTransportRetryEnabled = TRANSPORT_RETRY_DEFAULTS.enabled;
  t.perItemTransportWaitForReconnect = TRANSPORT_RETRY_DEFAULTS.waitForReconnect;
  // Negative cache. Off, like the core - suppression swallows errors, and in
  // development you want to see them.
  t.negativeCacheEnabled = NEGATIVE_CACHE_DEFAULTS.enabled;
  t.negativeCacheConsult = NEGATIVE_CACHE_DEFAULTS.consult;
  t.negativeCacheRemember = NEGATIVE_CACHE_DEFAULTS.remember;
  t.negativeCacheHonorServerHeaders = NEGATIVE_CACHE_DEFAULTS.honorServerHeaders;
  t.negativeCacheTransport = NEGATIVE_CACHE_DEFAULTS.transport;
  t.negativeCachePerStatusExample = false;
  t.perItemNegativeCacheBypass = false;
  t.ignoreServerHeaders = false;
  t.includeQueryString = true;
  // TTL: not specified at either tier, which is the runtime default - the
  // server's headers decide. Unchecking one turns its day picker into a real
  // value, where 0 days means "expire immediately".
  t.defaultTtlUnset = true;
  t.perItemTtlUnset = true;
  // stale-if-error (RFC 5861): serve EXPIRED bytes as a last resort after a
  // FAILED fetch. On by default (unlimited window) - mirrors the core.
  t.staleIfError = true;
  // Logging: no sink installed (records go to the platform log), trace stays on
  // the native side of the bridge, URLs redacted. Mirrors the core.
  t.customLogger = false;
  t.forwardTrace = false;
  t.redactUrls = true;
  // The app's cookie store attached to cache requests, as URLSession does by
  // default and the Android SDK now matches. Native only - on the web the
  // browser's jar decides, via `credentials`.
  t.cookies = true;
  // Flutter only: dart:io requests join that same store, which is the parity
  // the other SDKs get from their own HTTP clients for nothing.
  t.shareDartCookies = true;
  // Strongly recommended on the web: the SW serves cached bytes straight to
  // the browser's decoders - no blob URLs pinning payloads in memory.
  t.serviceWorker = true;
  // Two independent retry lanes - defaults mirror the core.
  t.httpRetryEnabled = HTTP_RETRY_DEFAULTS.enabled;
  t.httpPerStatusExample = false;
  t.transportRetryEnabled = TRANSPORT_RETRY_DEFAULTS.enabled;
  t.transportWaitForReconnect = TRANSPORT_RETRY_DEFAULTS.waitForReconnect;
  // Index persistence & coherence - defaults mirror the core; emission
  // is diff-based so untouched values never reach the generated config.
  t.indexFlushOnHidden = INDEX_TUNING_DEFAULTS.flushOnHidden;
  t.indexShared = INDEX_TUNING_DEFAULTS.shared;
  t.indexReadThrough = INDEX_TUNING_DEFAULTS.readThrough;
  // Index sync - the one group here whose default is "do something", so the
  // startup switch starts on and the two that could delete or repeat start off.
  t.syncOnStartup = SYNC_DEFAULTS.onStartup;
  t.syncPeriodic = SYNC_DEFAULTS.periodic;
  t.syncRemoveOrphanedFiles = SYNC_DEFAULTS.removeOrphanedFiles;
  // Section gates.
  // - hooksEnabled drives the framework Hooks picker + the Usage snippet.
  //   On by default: frameworks that ship reactive primitives should show
  //   the idiomatic hook style; flip off for the bare cache.get() Handle API.
  //   (Ignored by stacks without hooks - vanilla JS, native, Flutter, Ionic.)
  // - stateEnabled drives the State Management picker - off by default.
  t.hooksEnabled = true;
  t.stateEnabled = false;
  return t;
}

export function buildDefaultNumbers(): Record<string, number> {
  const n: Record<string, number> = {};
  for (const o of NUMBER_OPTIONS) n[o.id] = o.value;
  for (const o of VIDEO_NUMBER_OPTIONS) n[o.id] = o.value;
  for (const o of TIMEOUT_OPTIONS) n[o.id] = o.value;
  n[PER_ITEM_MAX_IN_MEMORY_BODY_OPTION.id] = PER_ITEM_MAX_IN_MEMORY_BODY_OPTION.value;
  for (const t of TOGGLE_FEATURES) {
    for (const c of t.children ?? []) n[c.id] = c.value;
  }
  n[DECAY_HALFLIFE_OPTION.id] = DECAY_HALFLIFE_OPTION.value;
  for (const d of DECAY_WEIGHT_OPTIONS) n[d.id] = d.value;
  n.perItemTtl = 0;
  // Per-item range windows (used when perItemRange != "none").
  n.perItemRangeFromByte = 0;
  n.perItemRangeToByte = 1_048_576;
  n.perItemRangeFromSec = 0;
  n.perItemRangeToSec = 30;
  // Per-item retry lane fields.
  n.perItemHttpMaxRetries = HTTP_RETRY_DEFAULTS.maxRetries;
  n.perItemHttpBackoffDelayMs = HTTP_RETRY_DEFAULTS.backoffDelayMs;
  n.perItemHttpMaxBackoffDelayMs = HTTP_RETRY_DEFAULTS.maxBackoffDelayMs;
  n.perItemHttpBackoffJitter = HTTP_RETRY_DEFAULTS.backoffJitter;
  n.perItemTransportMaxRetries = TRANSPORT_RETRY_DEFAULTS.maxRetries;
  n.perItemTransportReconnectWaitSec = TRANSPORT_RETRY_DEFAULTS.reconnectWaitSec;
  n.perItemTransportBackoffDelayMs = TRANSPORT_RETRY_DEFAULTS.backoffDelayMs;
  n.perItemTransportMaxBackoffDelayMs = TRANSPORT_RETRY_DEFAULTS.maxBackoffDelayMs;
  n.perItemTransportBackoffJitter = TRANSPORT_RETRY_DEFAULTS.backoffJitter;
  n.httpMaxRetries = HTTP_RETRY_DEFAULTS.maxRetries;
  n.httpBackoffDelayMs = HTTP_RETRY_DEFAULTS.backoffDelayMs;
  n.httpMaxBackoffDelayMs = HTTP_RETRY_DEFAULTS.maxBackoffDelayMs;
  n.httpBackoffJitter = HTTP_RETRY_DEFAULTS.backoffJitter;
  n.transportMaxRetries = TRANSPORT_RETRY_DEFAULTS.maxRetries;
  n.transportReconnectWaitSec = TRANSPORT_RETRY_DEFAULTS.reconnectWaitSec;
  n.transportBackoffDelayMs = TRANSPORT_RETRY_DEFAULTS.backoffDelayMs;
  n.transportMaxBackoffDelayMs = TRANSPORT_RETRY_DEFAULTS.maxBackoffDelayMs;
  n.transportBackoffJitter = TRANSPORT_RETRY_DEFAULTS.backoffJitter;
  // 0 on the three window fields means "leave the recommended per-status
  // policy alone" - see NEGATIVE_CACHE_DEFAULTS.
  n.negativeCacheAfter = NEGATIVE_CACHE_DEFAULTS.after;
  n.negativeCacheTtlSec = NEGATIVE_CACHE_DEFAULTS.ttlSeconds;
  n.negativeCacheMaxTtlSec = NEGATIVE_CACHE_DEFAULTS.maxTtlSeconds;
  n.negativeCacheMaxEntries = NEGATIVE_CACHE_DEFAULTS.maxEntries;
  n.negativeCacheRetainSec = NEGATIVE_CACHE_DEFAULTS.retainAfterExpirySeconds;
  n.indexDebounceMs = INDEX_TUNING_DEFAULTS.debounceMs;
  n.indexMaxDelayMs = INDEX_TUNING_DEFAULTS.maxDelayMs;
  n.indexMaxBatch = INDEX_TUNING_DEFAULTS.maxBatch;
  n.indexStaleMs = INDEX_TUNING_DEFAULTS.staleMs;
  n.syncIntervalMin = SYNC_DEFAULTS.intervalMin;
  return n;
}

// ─── Templates ──────────────────────────────────────────────────────────────
//
// A template is a named bundle of overrides applied on top of a full
// default reset: pick one and every picker below snaps to the template's
// stack + settings, which in turn regenerates the copy-pasteable code.
// Everything stays editable afterwards - touching any control detaches
// the template badge (the settings themselves are kept).

export interface ConfigTemplate {
  id: string;
  icon: IconType;
  label: string;
  /** The scenario first, then why these settings fit it - two or three sentences. */
  description: string;
  platform?: string;
  targetPlatforms?: string[];
  singleSelections?: Record<string, string>;
  multiSelections?: Record<string, string[]>;
  toggles?: Record<string, boolean>;
  numbers?: Record<string, number>;
  texts?: Record<string, string>;
}

export const TEMPLATES: ConfigTemplate[] = [
  // ── Mobile ──
  {
    id: "short-video-feed",
    icon: LuFilm,
    label: "Short-Video Feed",
    description:
      "A swipeable feed of short clips on iOS, Android and the web from one codebase. The next clips are prefetched at low " +
      "priority so a swipe starts instantly, and chunked storage lets a half-watched clip shrink instead of vanishing. " +
      "Feed content is stale within days, so a 2-day lifetime and a sweep every 6 hours keep the cache well inside its 1 GB.",
    platform: "react-native",
    singleSelections: { perItemPriority: "low" },
    toggles: { videoShape: true, proactiveSweep: true, perItemPrefetch: true, defaultTtlUnset: false },
    numbers: {
      maxSize: 1000,
      maxConcurrent: 3,
      defaultTTL: 2,
      sweepInterval: 6,
      sweepTarget: 40,
      videoPrefetchSeconds: 2,
      videoFetchAheadSeconds: 8,
    },
  },
  {
    id: "offline-social-feed",
    icon: LuWifiOff,
    label: "Offline-Ready Social Feed",
    description:
      "A professional-network app whose feed and profile API responses are cached as they arrive. Network-first always tries " +
      "for fresh content; when the train goes underground, stale-if-error serves the last good response instead of an error, " +
      "and downloads resume once the connection is back. A negative cache stops a dead endpoint being hammered, and a SQLite " +
      "index with write-through persistence keeps thousands of small JSON entries cheap to track.",
    platform: "android",
    singleSelections: {
      "native-strategy": "network-first",
      "native-index": "sqlite-index",
      indexPersistenceMode: "through",
    },
    toggles: { negativeCacheEnabled: true, httpRetryEnabled: true },
    numbers: { maxSize: 250 },
    texts: { perItemHeaders: "Authorization: Bearer <token>" },
  },
  {
    id: "music-streaming",
    icon: LuHeadphones,
    label: "Music Streaming with Offline Playlists",
    description:
      "A music player that keeps the tracks you play and lets the rest fade. Decay eviction scores each track by how " +
      "recently and how often it was played, with a 14-day half-life, so last month's obsession drifts out gradually - " +
      "not LRU's hard cut-off, nor LFU's favourites that never leave. Offline playlists are pinned and stored where iOS " +
      "won't purge them, and the cache gives space back when the device runs low or the app goes unused.",
    platform: "ios",
    singleSelections: { mobileLocation: "files" },
    toggles: { perItemPinned: true, ignoreServerHeaders: true, idleDecay: true, storagePressure: true },
    numbers: { maxSize: 4000, decayHalfLife: 14 },
  },
  {
    id: "shopping-catalogue",
    icon: LuShoppingBag,
    label: "Shopping Catalogue",
    description:
      "Product photos and catalogue JSON for a shopping app on iOS and Android. Stale-while-revalidate paints the cached " +
      "image at once and refreshes it in the background, so prices and photos catch up without a spinner, while the next " +
      "page of products is prefetched at low priority. A 7-day lifetime bounds how stale a listing can get, and idle decay " +
      "shrinks the cache for shoppers who haven't opened the app in weeks.",
    platform: "flutter",
    targetPlatforms: ["ios", "android"],
    singleSelections: { "native-strategy": "stale-while-revalidate", perItemPriority: "low" },
    toggles: { perItemPrefetch: true, idleDecay: true, defaultTtlUnset: false },
    numbers: { maxSize: 750, maxConcurrent: 6, defaultTTL: 7 },
  },
  {
    id: "field-service",
    icon: LuWrench,
    label: "Field-Service Toolkit",
    description:
      "Technicians take manuals, schematics and job photos into basements with no signal. One MediaCache.create call runs " +
      "the C++ core on the devices and the JS core in the browser build. Assets are pinned and stored where the OS won't " +
      "purge them, a resolver mints fresh signed URLs behind stable cache keys, the app's cookies stay off the asset CDN, " +
      "and a custom logger forwards cache events to your telemetry.",
    platform: "ionic",
    singleSelections: { mobileLocation: "files", urlSource: "resolver" },
    toggles: { perItemPinned: true, cookies: false, customLogger: true },
    numbers: { maxSize: 2000 },
  },
  // ── Web ──
  {
    id: "video-streaming-site",
    icon: LuClapperboard,
    label: "Video Streaming Site",
    description:
      "A catalogue of films and trailers in the browser. The Service Worker serves cached bytes and fills the cache while " +
      "the player streams, with no blob URLs held in memory. Progressive MP4 starts once 5 seconds are warm and keeps 30 " +
      "seconds ahead of the playhead (HLS titles buffer through hls.js), four downloads run in parallel, and chunked " +
      "storage lets a 2 GB budget reclaim the unwatched tail of a film rather than the whole film.",
    platform: "react",
    multiSelections: { video: ["hls"] },
    toggles: { videoShape: true },
    numbers: { maxSize: 2000, maxConcurrent: 4, videoPrefetchSeconds: 5, videoFetchAheadSeconds: 30 },
  },
  {
    id: "knowledge-base-pwa",
    icon: LuBookOpen,
    label: "Offline Knowledge Base (PWA)",
    description:
      "Docs, manuals and their diagrams in an installable app that reads offline. OPFS holds the bytes as real files and " +
      "IndexedDB holds the index, and stale-while-revalidate shows the cached article at once while a fresh copy loads. " +
      "Pinned reference material survives eviction, an hourly sync reconciles the index with storage, and cache state " +
      "lives in a Pinia store your components already read.",
    platform: "vue",
    singleSelections: {
      storage: "opfs",
      index: "indexeddb-index",
      strategy: "stale-while-revalidate",
      state: "pinia",
    },
    toggles: { stateEnabled: true, perItemPinned: true, syncPeriodic: true },
    numbers: { maxSize: 1500 },
  },
  {
    id: "news-site",
    icon: LuNewspaper,
    label: "News Front Page",
    description:
      "Article images and the headlines API for a busy news site, fetched through ky. Stale-while-revalidate with the " +
      "server's Cache-Control in charge means editors set freshness at the origin and readers never wait on a refresh. " +
      "Transient server errors are retried with backoff and per-status rules, and a negative cache stops a broken image " +
      "being re-requested on every page view.",
    platform: "svelte",
    singleSelections: { strategy: "stale-while-revalidate", http: "ky" },
    toggles: { httpRetryEnabled: true, httpPerStatusExample: true, negativeCacheEnabled: true },
    numbers: { maxSize: 300 },
  },
  {
    id: "enterprise-dashboard",
    icon: LuLayoutDashboard,
    label: "Enterprise Dashboard",
    description:
      "An internal analytics app where storage, requests and logs all go through infrastructure you already own. Custom " +
      "storage and index adapters put bytes and index wherever policy says, axios carries your interceptors, and a " +
      "resolver signs each URL at request time. A custom logger ships redacted cache events to your observability stack, " +
      "a plugin hooks reads, writes and eviction, and network-first keeps charts current with the last good copy as a fallback.",
    platform: "angular",
    singleSelections: {
      storage: "custom-storage",
      index: "custom-index",
      http: "axios",
      urlSource: "resolver",
      strategy: "network-first",
    },
    toggles: { customLogger: true, cachePlugins: true },
  },
  {
    id: "image-gallery",
    icon: LuImage,
    label: "Image Gallery",
    description:
      "A photo gallery with no framework at all. The Service Worker serves cached images at their original URLs, so a " +
      "plain <img src> works with no blob URLs to create or release, and the next photos are prefetched at low priority " +
      "while the user looks at the current one. LFU eviction keeps the photos people come back to, which suits a gallery " +
      "better than recency alone.",
    platform: "vanilla",
    singleSelections: { eviction: "lfu", perItemPriority: "low" },
    toggles: { perItemPrefetch: true },
    numbers: { maxSize: 300 },
  },
  // ── Native & Desktop ──
  {
    id: "digital-signage",
    icon: LuMonitor,
    label: "Digital Signage Player",
    description:
      "An in-store screen that has to keep playing when the network drops. Stale-while-revalidate plays every asset from " +
      "disk and refreshes it in the background, playlists are pinned, and downloads resume when the link returns. An " +
      "hourly sync reconciles the index with the disk and removes orphaned files, storage pressure protects the player's " +
      "small disk, and a plugin registered in your C++ can encrypt content at rest.",
    platform: "desktop-cpp",
    singleSelections: { "native-strategy": "stale-while-revalidate" },
    toggles: {
      perItemPinned: true,
      syncPeriodic: true,
      syncRemoveOrphanedFiles: true,
      storagePressure: true,
      cachePlugins: true,
    },
    numbers: { maxSize: 5000 },
  },
];

/** Which core runs where, for the template's own stack - e.g. "React Native · iOS + Android on the C++ core · Web on the JS core". */
export function templateEngineLine(t: ConfigTemplate): string {
  const platform = t.platform ?? DEFAULT_PLATFORM;
  const label = PLATFORMS.find((p) => p.id === platform)?.label ?? platform;
  const singles = { ...buildDefaultSingleSelections(), ...t.singleSelections };
  const serviceWorker = { ...buildDefaultToggles(), ...t.toggles }.serviceWorker === true;
  if (["ios", "android", "desktop-cpp"].includes(platform)) return `${label} · C++ core`;
  if (!["react-native", "ionic", "flutter"].includes(platform)) {
    return `${label} · JS core in the browser${serviceWorker ? " · Service Worker" : ""}`;
  }
  const targets = (t.targetPlatforms ?? DEFAULT_TARGET_PLATFORMS).filter((id) =>
    allowedHybridTargets(platform).some((a) => a.id === id),
  );
  const onJsCore = (id: string) =>
    id === "web" || (platform !== "flutter" && singles[`${id}Backend`] === "js");
  const names = (ids: string[]) => ids.map((id) => HYBRID_TARGETS.find((h) => h.id === id)?.label ?? id).join(" + ");
  const native = targets.filter((id) => !onJsCore(id));
  const js = targets.filter(onJsCore);
  return [
    label,
    native.length > 0 ? `${names(native)} on the C++ core` : null,
    js.length > 0 ? `${names(js)} on the JS core${js.includes("web") && serviceWorker ? " + Service Worker" : ""}` : null,
  ]
    .filter(Boolean)
    .join(" · ");
}

/**
 * Controls a template set that still hold the template's value and differ
 * from the default. Tweaking one afterwards clears only that control's mark.
 */
export function templateMarks(t: ConfigTemplate, ctx: ConfigContext): Set<string> {
  const marks = new Set<string>();
  const check = <V,>(overrides: Record<string, V> | undefined, defaults: Record<string, V>, current: Record<string, V>) => {
    for (const [id, value] of Object.entries(overrides ?? {})) {
      if (value !== defaults[id] && current[id] === value) marks.add(id);
    }
  };
  if (t.platform && t.platform !== DEFAULT_PLATFORM && ctx.platform === t.platform) marks.add("platform");
  const sameList = (a: string[], b: string[]) => a.length === b.length && a.every((x) => b.includes(x));
  if (t.targetPlatforms && !sameList(t.targetPlatforms, DEFAULT_TARGET_PLATFORMS) && sameList(t.targetPlatforms, ctx.targetPlatforms)) {
    marks.add("targetPlatforms");
  }
  check(t.singleSelections, buildDefaultSingleSelections(), ctx.singleSelections);
  check(t.toggles, buildDefaultToggles(), ctx.toggles);
  check(t.numbers, buildDefaultNumbers(), ctx.numbers);
  check(t.texts, {}, ctx.texts);
  for (const [id, value] of Object.entries(t.multiSelections ?? {})) {
    if (value.length > 0 && sameList(value, ctx.multiSelections[id] ?? [])) marks.add(id);
  }
  return marks;
}

/** The marks for the applied template, read by every control that can carry one. */
const TemplateMarksContext = createContext<ReadonlySet<string>>(new Set());

/** `" tpl-marked"` for a control the applied template set, otherwise `""`. */
function useTemplateMark(): (id: string) => string {
  const marks = useContext(TemplateMarksContext);
  return (id) => (marks.has(id) ? " tpl-marked" : "");
}

/** The configured platform, which every docs link selects on the docs site. */
const DocsPlatformContext = createContext<string | undefined>(undefined);

export function ConfiguratorPage() {
  const [platform, setPlatform] = useState(DEFAULT_PLATFORM);
  const [targetPlatforms, setTargetPlatforms] = useState<string[]>([...DEFAULT_TARGET_PLATFORMS]);

  const [singleSelections, setSingleSelections] = useState<Record<string, string>>(buildDefaultSingleSelections);

  const [multiSelections, setMultiSelections] = useState<Record<string, string[]>>({
    video: [],
    // Multi-select hooks picker (min 1). Ids are filtered per platform in
    // selectedHookIds(); invalid ids fall back to the first hook in the list.
    hooks: ["useCachedMedia"],
  });

  const [toggles, setToggles] = useState<Record<string, boolean>>(buildDefaultToggles);

  const [texts, setTexts] = useState<Record<string, string>>({});

  const [numbers, setNumbers] = useState<Record<string, number>>(buildDefaultNumbers);

  // Active template badge - null means custom / hand-rolled settings.
  // Applying a template resets everything to defaults, then overlays the
  // template's overrides; manually touching any control afterwards
  // detaches the badge (the settings themselves are kept).
  const [activeTemplate, setActiveTemplate] = useState<string | null>(null);
  // The last template applied, kept after the badge detaches: its marks stay
  // on every control that still holds the template's value.
  const [markedTemplate, setMarkedTemplate] = useState<string | null>(null);
  // Which template the detail pane describes: hover/focus preview wins,
  // then the applied one, then the first in the catalog.
  const [previewTemplate, setPreviewTemplate] = useState<string | null>(null);
  const shownTemplate =
    TEMPLATES.find((t) => t.id === (previewTemplate ?? activeTemplate)) ?? TEMPLATES[0];

  const ctx: ConfigContext = useMemo(
    () => ({ platform, targetPlatforms, singleSelections, multiSelections, toggles, numbers, texts }),
    [platform, targetPlatforms, singleSelections, multiSelections, toggles, numbers, texts],
  );

  const marks = useMemo(() => {
    const t = TEMPLATES.find((x) => x.id === markedTemplate);
    return t ? templateMarks(t, ctx) : new Set<string>();
  }, [markedTemplate, ctx]);
  const tplMark = (id: string) => (marks.has(id) ? " tpl-marked" : "");

  const jsActive = isJsCore(ctx);
  const nativeActive = isCppCore(ctx);
  const hybridActive = isHybrid(ctx);
  const isDecaySelected = ctx.singleSelections.eviction === "decay";

  // Storage adapters are stack-dependent (web adapters vs RN adapters vs
  // Node FS). When the current selection becomes hidden or disabled - a
  // platform switch, backend flip, or the SW toggle knocking out Memory -
  // snap back to the first visible default so the UI and the generated
  // code never reference an adapter that doesn't exist on this stack.
  useEffect(() => {
    // Hybrid stacks use the per-target keys (storageWeb / storageIos /
    // storageAndroid) whose choice lists are fixed per target - the only
    // invalid state is Memory on the web build after the SW toggles on.
    if (isHybrid(ctx)) {
      if (ctx.toggles.serviceWorker && ctx.singleSelections.storageWeb === "memory") {
        setSingleSelections((prev) => ({ ...prev, storageWeb: "cache-api" }));
      }
      return;
    }
    const storageSection = JS_FEATURES.find((s) => s.id === "storage");
    if (!storageSection) return;
    const isUsable = (c: Choice) =>
      (!c.showWhen || c.showWhen(ctx)) && !(c.disabledWhen && c.disabledWhen(ctx));
    const sel = storageSection.choices.find((c) => c.id === ctx.singleSelections.storage);
    if (sel && isUsable(sel)) return;
    const fallback =
      storageSection.choices.find((c) => c.isDefault && isUsable(c)) ??
      storageSection.choices.find(isUsable);
    if (fallback && fallback.id !== ctx.singleSelections.storage) {
      setSingleSelections((prev) => ({ ...prev, storage: fallback.id }));
    }
  }, [ctx]);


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
          perItemUrlSource: "(resolveSignedUrl|sign_url|cacheKey|cache_key)",
          perItemStrategy: "(strategy[: =])",
          perItemNaming: "(naming[: =])",
          perItemPriority: "(priority[: =])",
          perItemCredentials: "(credentials[: =])",
          perItemCacheKey: "(cacheKey[: =]|cache_key)",
          perItemFilename: "(filename[: =])",
          perItemTags: "(tags[: =])",
          perItemHeaders: "(headers[: =])",
          perItemTtl: "(ttl[: =])",
          perItemTtlUnset: "(ttl[: =])",
          perItemPinned: "(pinned[: =])",
          perItemNegativeCacheBypass: "(negativeCache|negative_cache_json)",
          perItemPrefetch: "(prefetch|mc_prefetch)",
          perItemIgnoreHeaders: "(ignoreServerHeaders|ignore_server_headers)",
          perItemIncludeQueryString: "(includeQueryString|include_query_string)",
          perItemMethod: "(method[: =])",
          perItemBody: "(body[: =])",
          perItemRange: "(range[: =]|rangeSeconds|from_bytes|from_seconds)",
          perItemRangeFromByte: "(fromBytes|from_bytes|ByteRange|range: )",
          perItemRangeToByte: "(toBytes|to_bytes|ByteRange|range: )",
          perItemRangeFromSec: "(fromSeconds|from_seconds|rangeSeconds)",
          perItemRangeToSec: "(toSeconds|to_seconds|rangeSeconds)",
          perItemHttpRetryMode: "(http[: =]|\"http\")",
          perItemHttpRetryEnabled: "(enabled[: =])",
          perItemHttpMaxRetries: "(maxRetries|max_retries)",
          perItemHttpBackoff: "(backoff[: =\"])",
          perItemHttpBackoffDelayMs: "(backoffDelayMs)",
          perItemHttpMaxBackoffDelayMs: "(maxBackoffDelayMs)",
          perItemHttpBackoffJitter: "(backoffJitter)",
          perItemHttpPerStatusExample: "(perStatusCode)",
          perItemTransportRetryMode: "(transport[: =]|\"transport\")",
          perItemTransportRetryEnabled: "(enabled[: =])",
          perItemTransportMaxRetries: "(maxRetries|max_retries)",
          perItemTransportWaitForReconnect: "(waitForReconnect)",
          perItemTransportReconnectWaitSec: "(reconnectWaitMs)",
          perItemTransportBackoff: "(backoff[: =\"])",
          perItemTransportBackoffDelayMs: "(backoffDelayMs)",
          perItemTransportMaxBackoffDelayMs: "(maxBackoffDelayMs)",
          perItemTransportBackoffJitter: "(backoffJitter)",
        };
        return { panel: "perItem", linePattern: map[fieldId] };
      }
      // Hook selection drives the Usage panel.
      if (fieldId === "hooks" || fieldId === "hooksEnabled") {
        return { panel: "usage" };
      }
      // Streaming session knobs surface in the Usage snippet.
      if (fieldId === "videoPrefetchSeconds") {
        return { panel: "usage", linePattern: "(prefetchSeconds|prefetch_seconds)" };
      }
      if (fieldId === "videoFetchAheadSeconds") {
        return { panel: "usage", linePattern: "(fetchAheadSeconds|fetch_ahead_seconds)" };
      }
      // Everything else lives in the Initialize block.
      const initPatterns: Record<string, string> = {
        urlSource: "(resolveSignedUrl|sign_url)",
        layout: "^\\s*layout[: =]",
        defaultNaming: "(^\\s*naming[: =]|config\\.naming)",
        eviction: "(EvictionPolicy|eviction_policy|MC_EVICTION_)",
        "native-eviction": "(EvictionPolicy|eviction_policy|MC_EVICTION_)",
        strategy: "(^\\s*strategy[: =]|config\\.strategy)",
        "native-strategy": "(^\\s*strategy[: =]|config\\.strategy)",
        storage: "(StorageAdapter|storage[: =])",
        storageWeb: "(StorageAdapter|storage[: =])",
        storageIos: "(StorageAdapter|storage[: =])",
        storageAndroid: "(StorageAdapter|storage[: =])",
        ionicStorageIos: "(StorageAdapter|storage[: =])",
        ionicStorageAndroid: "(StorageAdapter|storage[: =])",
        "native-storage": "(storageAdapterType|storage_adapter_type)",
        index: "(indexStorage|IndexAdapter)",
        "native-index": "(indexAdapterType|index_adapter_type)",
        indexPersistenceMode: "(indexPersistence|index_tuning)",
        indexDebounceMs: "(debounceMs|index_tuning)",
        indexMaxDelayMs: "(maxDelayMs|index_tuning)",
        indexMaxBatch: "(maxBatch|index_tuning)",
        indexFlushOnHidden: "(flushOnHidden|indexPersistence)",
        indexShared: "(indexCoherence|index_tuning)",
        indexReadThrough: "(indexCoherence|index_tuning)",
        indexStaleMs: "(staleMs|index_tuning)",
        syncOnStartup: "(onStartup|sync_skip_on_startup)",
        syncPeriodic: "(periodic|sync_periodic)",
        syncIntervalMin: "(intervalMs|sync_interval_ms)",
        syncRemoveOrphanedFiles: "(removeOrphanedFiles|sync_remove_orphaned_files)",
        http: "(request[: =]|axios|ky)",
        logger: "(logLevel|log_level|logger)",
        state: "(createCacheStore|createBackendCacheStore|createReduxBinding|createZustandSlice|createMobxBinding|mediaCacheReducer|createVuexPlugin|createPiniaCacheStore)",
        stateEnabled: "(createCacheStore|createBackendCacheStore|createReduxBinding|createZustandSlice|createMobxBinding|mediaCacheReducer|createVuexPlugin|createPiniaCacheStore)",
        mobileLocation: "(location[: =]|CacheLocation|resolveBasePath|basePath|base_path)",
        // On Android the cache name is an argument to `resolveBasePath`
        // rather than a `name:` line of its own, and on Node the base path
        // is the storage adapter's `directory`.
        name: "(^\\s*name[: =]|config\\.name|resolveBasePath)",
        basePath: "(basePath|base_path|directory:)",
        maxSize: "(maxSizeBytes|max_size_bytes)",
        maxConcurrent: "(maxConcurrentDownloads|max_concurrent_downloads)",
        defaultTTL: "(^\\s*ttl[: =]|config\\.ttl)",
        defaultTtlUnset: "(^\\s*ttl[: =]|config\\.ttl)",
        cleanupInterval: "(cleanupIntervalMs|cleanup_interval_ms)",
        maxInMemoryBodyMb: "(maxInMemoryBodyBytes|max_in_memory_body_bytes)",
        perItemMaxInMemoryBodyMb: "(maxInMemoryBodyBytes|max_in_memory_body_bytes)",
        ignoreServerHeaders: "(ignoreServerHeaders|ignore_server_headers)",
        includeQueryString: "(includeQueryString|include_query_string)",
        staleIfError: "(staleIfError|stale_if_error)",
        cookies: "(cookies[ :=])",
        shareDartCookies: "(shareDartCookies|HttpOverrides)",
        cacheCredentials: "(credentials[: =])",
        logLevel: "(logLevel|log_level)",
        customLogger: "(logger[ :=]|log_callback|MyLogger|my_log_sink|myLogger)",
        forwardTrace: "(forwardTrace|forward_trace)",
        redactUrls: "(redactUrls|log_raw_urls)",
        decayHalfLife: "(decayHalfLifeMs|half_life)",
        decaySizeWeight: "(sizeWeight|size_weight)",
        decayAgeWeight: "(ageWeight|age_weight)",
        proactiveSweep: "(proactiveSweep|proactive_sweep)",
        sweepTarget: "(targetPercent|target_percent)",
        sweepInterval: "(intervalHours|interval_hours)",
        idleDecay: "(idleCacheDecay|idle_cache_decay)",
        idleHalfLife: "(halfLifeDays|half_life_days)",
        idleMinBudget: "(minBudgetBytes|min_budget_bytes)",
        storagePressure: "(storagePressure|storage_pressure)",
        pressureThresholdGb: "(thresholdBytes|storage_pressure_threshold)",
        pressureTargetFreeGb: "(targetFreeBytes|storage_pressure_target_free)",
        pressureMinBudgetMb: "(storagePressure|storage_pressure_min_budget)",
        cachePlugins: "(plugins|keepAvatars|MediaCachePlugin|plugin_count|CachePlugin)",
        videoShape: "(chunkSizeBytes|chunk_size_bytes)",
        chunkSize: "(chunkSizeBytes|chunk_size_bytes)",
        videoEvictionMode: "(videoEvictionMode|video_eviction_mode)",
        videoStorageMode: "(videoStorageMode|video_storage_mode)",
        memoryReadCache: "(memoryReadCache)",
        memoryReadCacheMB: "(memoryReadCache)",
        httpRetryEnabled: "(http[: =]|\"http\")",
        httpMaxRetries: "(maxRetries|max_retries)",
        httpBackoff: "(backoff[: =\"])",
        httpBackoffDelayMs: "(backoffDelayMs)",
        httpMaxBackoffDelayMs: "(maxBackoffDelayMs)",
        httpBackoffJitter: "(backoffJitter)",
        httpPerStatusExample: "(perStatusCode)",
        transportRetryEnabled: "(transport[: =]|\"transport\")",
        transportMaxRetries: "(maxRetries|max_retries)",
        transportWaitForReconnect: "(waitForReconnect)",
        transportReconnectWaitSec: "(reconnectWaitMs)",
        transportBackoff: "(backoff[: =\"])",
        transportBackoffDelayMs: "(backoffDelayMs)",
        transportMaxBackoffDelayMs: "(maxBackoffDelayMs)",
        transportBackoffJitter: "(backoffJitter)",
        negativeCacheEnabled: "(negativeCache|negative_cache_json)",
        negativeCacheConsult: "(consult)",
        negativeCacheRemember: "(remember[: =])",
        negativeCacheHonorServerHeaders: "(honorServerHeaders)",
        negativeCacheTransport: "^\\s*\\\"?transport\\\"?[: =]",
        negativeCacheBackoff: "(backoff[: =\"])",
        negativeCacheAfter: "^\\s*\\\"?after\\\"?[: =]",
        negativeCacheTtlSec: "(ttlSeconds)",
        negativeCacheMaxTtlSec: "(maxTtlSeconds)",
        negativeCacheMaxEntries: "(maxEntries)",
        negativeCacheRetainSec: "(retainAfterExpirySeconds)",
        negativeCachePerStatusExample: "(perStatusCode)",
        serviceWorker: "(registerMediaCacheSW|serviceWorker)",
      };
      return { panel: "init", linePattern: initPatterns[fieldId] };
    },
    [],
  );

  const handleSingleSelect = useCallback((sectionId: string, choiceId: string) => {
    setSingleSelections((prev) => ({ ...prev, [sectionId]: choiceId }));
    setActiveTemplate(null);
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
    setActiveTemplate(null);
    const { panel, linePattern } = panelForField(sectionId);
    markChange(panel, linePattern);
  }, [markChange, panelForField]);

  const handleToggle = useCallback((id: string) => {
    setToggles((prev) => ({ ...prev, [id]: !prev[id] }));
    setActiveTemplate(null);
    const { panel, linePattern } = panelForField(id);
    markChange(panel, linePattern);
  }, [markChange, panelForField]);

  const handleNumberChange = useCallback((id: string, value: number) => {
    setNumbers((prev) => ({ ...prev, [id]: value }));
    setActiveTemplate(null);
    const { panel, linePattern } = panelForField(id);
    markChange(panel, linePattern);
  }, [markChange, panelForField]);

  const handleTextChange = useCallback((id: string, value: string) => {
    setTexts((prev) => ({ ...prev, [id]: value }));
    setActiveTemplate(null);
    const { panel, linePattern } = panelForField(id);
    markChange(panel, linePattern);
  }, [markChange, panelForField]);

  const handleTargetToggle = useCallback((id: string) => {
    setTargetPlatforms((prev) =>
      prev.includes(id) ? prev.filter((t) => t !== id) : [...prev, id],
    );
    setActiveTemplate(null);
  }, []);

  const handlePlatformSwitch = useCallback((id: string) => {
    setPlatform(id);
    setActiveTemplate(null);
    // Flutter has no Web target - drop it from the active target set
    // so the user never sees an invalid combination.
    if (id === "flutter") {
      setTargetPlatforms((prev) => {
        const filtered = prev.filter((t) => t !== "web");
        return filtered.length > 0 ? filtered : ["ios", "android"];
      });
    }
  }, []);

  // Full reset to defaults, then overlay the template's overrides. Every
  // state atom is replaced (not merged with the current values) so two
  // template applications in a row always land on the same result.
  const applyTemplate = useCallback((t: ConfigTemplate) => {
    setPlatform(t.platform ?? DEFAULT_PLATFORM);
    setTargetPlatforms(t.targetPlatforms ? [...t.targetPlatforms] : [...DEFAULT_TARGET_PLATFORMS]);
    setSingleSelections({ ...buildDefaultSingleSelections(), ...t.singleSelections });
    setMultiSelections({ video: [], hooks: ["useCachedMedia"], ...t.multiSelections });
    setToggles({ ...buildDefaultToggles(), ...t.toggles });
    setNumbers({ ...buildDefaultNumbers(), ...t.numbers });
    setTexts({ ...t.texts });
    setActiveTemplate(t.id);
    setMarkedTemplate(t.id);
    markChange("init");
  }, [markChange]);

  const setTtlMode = useCallback((mode: TtlMode) => {
    setActiveTemplate(null);
    if (mode === "server-driven") {
      setToggles((prev) => ({ ...prev, ignoreServerHeaders: false, defaultTtlUnset: true }));
    } else if (mode === "explicit") {
      setNumbers((prev) => ({ ...prev, defaultTTL: prev.defaultTTL > 0 ? prev.defaultTTL : 7 }));
      setToggles((prev) => ({ ...prev, ignoreServerHeaders: false, defaultTtlUnset: false }));
    } else {
      // Cache everything: no lifetime of our own and no headers either, so
      // entries live until eviction. An explicit TTL would undercut that.
      setToggles((prev) => ({ ...prev, ignoreServerHeaders: true, defaultTtlUnset: true }));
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

  // The two panes: draggable on a wide screen, one at a time on a narrow one.
  // The signature is what tells the pane whether a selection changed anything
  // the reader cannot currently see.
  const pane = useSplitPane(
    `${code.install}\u0000${code.init}\u0000${code.usage}\u0000${code.perItem}\u0000${code.sw ?? ""}`,
  );

  // Per-item fields that only exist on some bindings (identity bucket,
  // method/body) gate their UI on the selected stack.
  const itemCaps = perItemCaps(platform);

  const langs = useMemo(() => panelLanguages(platform), [platform]);

  return (
    <TemplateMarksContext.Provider value={marks}>
    <DocsPlatformContext.Provider value={platform}>
    <div className="cfg-page" data-pane-mode={pane.mode} data-narrow={pane.narrow}>
      <div
        ref={pane.layoutRef}
        className="cfg-layout"
        style={{ "--cfg-code-w": `${pane.codePanelW}px` } as React.CSSProperties}
      >
        {/* Left: Pickers */}
        <div className="cfg-pickers">
          <ConfiguratorHero />

          {/* Everything below the masthead, on one opaque sheet: the sheet is
              what slides up over the logo, so a gap between two cards cannot
              leave a strip of it showing through. */}
          <div className="cfg-pickers-body">

            {/* Templates - preconfigured starting points */}
            <StickyHeader
              title="Templates"
              subtitle="Preconfigured starting points"
              variant="templates"
            />

            <div className="cfg-section cfg-templates">
              <p className="cfg-section-desc cfg-templates-intro">
                One click applies the template's stack and settings to every picker below - and with it
                the copy-pasteable code on the right. Everything stays editable afterwards.
              </p>
              <div className="cfg-template-split">
                <div
                  className="cfg-template-list"
                  onMouseLeave={() => setPreviewTemplate(null)}
                >
                  {TEMPLATES.map((t) => (
                    <button
                      key={t.id}
                      className={`cfg-template-row${activeTemplate === t.id ? " active" : ""}${shownTemplate.id === t.id ? " previewed" : ""}`}
                      onMouseEnter={() => setPreviewTemplate(t.id)}
                      onFocus={() => setPreviewTemplate(t.id)}
                      onClick={() => applyTemplate(t)}
                    >
                      <span className="cfg-template-icon"><Glyph icon={t.icon} /></span>
                      <span className="cfg-template-label">{t.label}</span>
                      {activeTemplate === t.id && (
                        <span className="cfg-template-badge">applied</span>
                      )}
                    </button>
                  ))}
                </div>
                <div className="cfg-template-detail">
                  <div className="cfg-template-head">
                    <span className="cfg-template-icon"><Glyph icon={shownTemplate.icon} /></span>
                    <span className="cfg-template-label">{shownTemplate.label}</span>
                    {activeTemplate === shownTemplate.id && (
                      <span className="cfg-template-badge">applied</span>
                    )}
                  </div>
                  <p className="cfg-template-engine">{templateEngineLine(shownTemplate)}</p>
                  <p className="cfg-template-description">{shownTemplate.description}</p>
                </div>
              </div>
              <p className="cfg-template-footnote">
                Applying a template first resets every option to its default, then applies the
                template's settings - so templates are repeatable, never additive. Each control it
                set carries a <span className="cfg-tpl-mark-legend" aria-hidden="true" /> marker
                until you change it.
              </p>
            </div>

            <StickyHeader
              title="Platform & Framework"
              subtitle="Choose where your app runs"
              variant="platform"
            />

            {/* Platform */}
            <div className="cfg-section cfg-platform-section">
              {PLATFORM_GROUPS.map((group) => (
                <div key={group} className="cfg-platform-group">
                  <div className="cfg-platform-group-label">
                    <TitleLink docs={`platformGroup:${group}`}>{group}</TitleLink>
                  </div>
                  <div className="cfg-pills">
                    {PLATFORMS.filter((p) => p.group === group).map((p) => (
                      <PillSlot key={p.id} docs="platform" label={p.label} platform={p.id}>
                        <button
                          className={`cfg-pill cfg-pill-platform${platform === p.id ? ` selected${tplMark("platform")}` : ""}`}
                          onClick={() => handlePlatformSwitch(p.id)}
                          title={p.description}
                        >
                          <span className="cfg-pill-icon cfg-pill-logo">
                            <PlatformLogo id={p.id} />
                          </span>
                          <span>{p.label}</span>
                        </button>
                      </PillSlot>
                    ))}
                  </div>
                </div>
              ))}
            </div>

            {/* Hybrid target platforms */}
            {hybridActive && (
              <div className="cfg-section">
                <div className="cfg-section-header">
                  <span className="cfg-section-icon"><Glyph icon={LuTarget} /></span>
                  <div>
                    <SectionTitle docs="section:targetPlatforms">Target Platforms</SectionTitle>
                    <p className="cfg-section-desc">Which platforms will your {platform === "react-native" ? "React Native" : platform === "flutter" ? "Flutter" : "Ionic"} app run on?</p>
                  </div>
                  <span className="cfg-section-mode">pick many</span>
                </div>
                <div className="cfg-pills">
                  {allowedHybridTargets(platform).map((t) => (
                    <PillSlot key={t.id} docs="section:targetPlatforms" label={t.label}>
                      <button
                        className={`cfg-pill${targetPlatforms.includes(t.id) ? ` selected${tplMark("targetPlatforms")}` : ""}`}
                        onClick={() => handleTargetToggle(t.id)}
                      >
                        <span className="cfg-pill-icon cfg-pill-logo">
                          <Glyph icon={t.icon} />
                        </span>
                        <span>{t.label}</span>
                      </button>
                    </PillSlot>
                  ))}
                </div>
                {(platform === "react-native" || platform === "ionic") && (targetPlatforms.includes("ios") || targetPlatforms.includes("android")) && (
                  <div className="cfg-backend-pickers">
                    {targetPlatforms.includes("ios") && (
                      <div className="cfg-backend-row">
                        <span className="cfg-backend-label">
                          <PlatformLogo id="ios" size={14} />
                          iOS backend:
                        </span>
                        <div className="cfg-pills cfg-pills-compact">
                          <PillSlot docs="backend" label="iOS C++ Core">
                            <button className={`cfg-pill cfg-pill-sm${singleSelections.iosBackend !== "js" ? " selected" : ""}`} onClick={() => handleSingleSelect("iosBackend", "native")}>
                              C++ Core
                            </button>
                          </PillSlot>
                          <PillSlot docs="backend" label="iOS JS Core">
                            <button className={`cfg-pill cfg-pill-sm${singleSelections.iosBackend === "js" ? " selected" : ""}`} onClick={() => handleSingleSelect("iosBackend", "js")}>
                              JS Core
                            </button>
                          </PillSlot>
                        </div>
                      </div>
                    )}
                    {targetPlatforms.includes("android") && (
                      <div className="cfg-backend-row">
                        <span className="cfg-backend-label">
                          <PlatformLogo id="android" size={14} />
                          Android backend:
                        </span>
                        <div className="cfg-pills cfg-pills-compact">
                          <PillSlot docs="backend" label="Android C++ Core">
                            <button className={`cfg-pill cfg-pill-sm${singleSelections.androidBackend !== "js" ? " selected" : ""}`} onClick={() => handleSingleSelect("androidBackend", "native")}>
                              C++ Core
                            </button>
                          </PillSlot>
                          <PillSlot docs="backend" label="Android JS Core">
                            <button className={`cfg-pill cfg-pill-sm${singleSelections.androidBackend === "js" ? " selected" : ""}`} onClick={() => handleSingleSelect("androidBackend", "js")}>
                              JS Core
                            </button>
                          </PillSlot>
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
                <span className="cfg-engine-dot" />
                <span className="cfg-engine-label">JS Core</span>
                <span className="cfg-engine-detail">media-cache (npm)</span>
              </div>
              <div className={`cfg-engine${nativeActive ? " active" : ""}`}>
                <span className="cfg-engine-dot" />
                <span className="cfg-engine-label">C++ Core</span>
                <span className="cfg-engine-detail">libmediacache</span>
              </div>
            </div>

            <StickyHeader
              title="Cache Init Options"
              subtitle="set once, applies to every entry"
              variant="cache"
            />

            {/* Service Worker - first because it changes how every cached byte
                is served on the web. Shown for any stack whose web build runs
                the JS core (web frameworks, RN + web target, Ionic + web). */}
            {usesWebJsCore(ctx) && (
              <div className="cfg-section">
                <div className="cfg-section-header">
                  <span className="cfg-section-icon"><Glyph icon={LuZap} /></span>
                  <div>
                    <SectionTitle docs="section:serviceWorker">Service Worker</SectionTitle>
                    <p className="cfg-section-desc">
                      <strong>Strongly recommended</strong> for web builds - serves cached bytes at the
                      original URL with no blob URL memory overhead
                    </p>
                  </div>
                </div>
                <div className="cfg-toggle-inline" onClick={() => handleToggle("serviceWorker")}>
                  <div className={`cfg-switch small${toggles.serviceWorker ? " on" : ""}${tplMark("serviceWorker")}`}>
                    <div className="cfg-switch-thumb" />
                  </div>
                  <span>Service Worker enabled (recommended)<DocLink docs="serviceWorker" label="Service Worker enabled" /></span>
                </div>
                <div className="cfg-sw-details">
                  {toggles.serviceWorker ? (
                    <ul className="cfg-sw-explainer-list">
                      <li>
                        The SW intercepts the browser&apos;s fetch and streams cached bytes straight into
                        the image / audio / video decoder - <strong>no blob URLs, no extra copy in
                        memory, nothing to clean up</strong>. <code>handle.src</code> is simply the
                        original URL.
                      </li>
                      <li>
                        <code>cache.get()</code> works identically either way - you can disable this and
                        everything keeps working, just via blob URLs instead.
                      </li>
                    </ul>
                  ) : (
                    <ul className="cfg-sw-explainer-list">
                      <li>
                        Everything still works without the SW - but <code>handle.src</code> becomes a{" "}
                        <code>blob:</code> URL, so <strong>each displayed asset also uses its file size in
                        memory until it is released</strong>. Any cache costs this without a SW: a{" "}
                        <code>blob:</code> URL is the only way a page can hand cached bytes to an image or
                        audio element.
                      </li>
                      <li>
                        Framework hooks call <code>handle.release()</code> automatically on unmount; in
                        vanilla JS the cleanup is your call to make.
                      </li>
                      <li>
                        Fine to skip for few / small assets, or where a SW isn&apos;t available (embedded
                        WebViews, iframes, non-HTTPS dev servers).
                      </li>
                    </ul>
                  )}
                </div>
              </div>
            )}

            {/* Hooks - framework-specific reactive primitives. On by default for
                frameworks that ship them; multi-select (min 1), every selected
                hook renders its example in the Usage snippet. */}
            {jsActive && hooksFor(ctx.platform).length > 0 && (() => {
              const list = hooksFor(ctx.platform);
              const on = toggles.hooksEnabled === true;
              const chosen = selectedHookIds(ctx);
              const toggleHook = (id: string) => {
                const next = chosen.includes(id) ? chosen.filter((x) => x !== id) : [...chosen, id];
                if (next.length === 0) return; // at least one hook stays selected
                setMultiSelections((prev) => ({ ...prev, hooks: next }));
                setActiveTemplate(null);
                markChange("usage");
              };
              return (
                <div className="cfg-section cfg-optin-section">
                  <div className="cfg-section-header">
                    <span className="cfg-section-icon"><Glyph icon={PLATFORM_LOGOS[ctx.platform] ?? SiReact} /></span>
                    <div>
                      <SectionTitle docs="section:hooks">Hooks</SectionTitle>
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
                    <div className={`cfg-switch small${on ? " on" : ""}${tplMark("hooksEnabled")}`}>
                      <div className="cfg-switch-thumb" />
                    </div>
                    <div>
                      <span>Use framework hooks (recommended)<DocLink docs="hooksEnabled" label="Use framework hooks" /></span>
                      <p className="cfg-toggle-desc">
                        On by default - the Usage snippet shows the idiomatic reactive
                        primitives. Flip off for the imperative <code>cache.get(url)</code>{" "}
                        Handle API, which works in any environment.
                      </p>
                    </div>
                  </div>
                  {on && (
                    <>
                      {/* Two rows where the framework ships HOCs (React /
                          Preact / RN), one everywhere else - the HOC row would
                          otherwise double the pill count with no divider. */}
                      {[
                        { kind: undefined, label: "Hooks" },
                        { kind: "hoc" as const, label: "Class components (HOC)" },
                      ]
                        .map((row) => ({ ...row, items: list.filter((h) => h.kind === row.kind) }))
                        .filter((row) => row.items.length > 0)
                        .map((row) => (
                          <div key={row.label} className="cfg-pill-group">
                            {list.some((h) => h.kind === "hoc") && (
                              <div className="cfg-pill-group-label">{row.label}</div>
                            )}
                            <div className="cfg-pills">
                              {row.items.map((h) => (
                                <PillSlot key={h.id} docs={h.kind === "hoc" ? "hocs" : "hooks"} label={h.label}>
                                  <button
                                    className={`cfg-pill${chosen.includes(h.id) ? " selected" : ""}`}
                                    onClick={() => toggleHook(h.id)}
                                    title={h.description}
                                  >
                                    <span className="cfg-pill-icon cfg-pill-logo"><Glyph icon={PLATFORM_LOGOS[ctx.platform] ?? SiReact} /></span>
                                    <span>{h.label}</span>
                                  </button>
                                </PillSlot>
                              ))}
                            </div>
                          </div>
                        ))}
                      <p className="cfg-section-desc" style={{ marginTop: 8 }}>
                        Select any combination - at least one stays selected. Each selected
                        hook renders its own example in the Usage snippet.
                      </p>
                      <ul className="cfg-sw-explainer-list" style={{ marginTop: 4 }}>
                        {list.filter((h) => chosen.includes(h.id)).map((h) => (
                          <li key={h.id}>
                            <code>{h.label}</code> - {h.description}
                          </li>
                        ))}
                      </ul>
                    </>
                  )}
                </div>
              );
            })()}

            {/* Identity & path (name, basePath, location) */}
            <div className="cfg-section">
              <div className="cfg-section-header">
                <span className="cfg-section-icon"><Glyph icon={LuTag} /></span>
                <div>
                  <SectionTitle docs="section:identity">Identity &amp; Path</SectionTitle>
                  <p className="cfg-section-desc">Cache name (used as a namespace) and where files live on disk.</p>
                </div>
              </div>
              <div className="cfg-text-grid">
                {CACHE_TEXT_OPTIONS.filter((opt) => !opt.showWhen || opt.showWhen(ctx)).map((opt) => (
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

            {/* URL source: direct URLs vs signed-URL resolver */}
            <PillPicker
              section={URL_SOURCE}
              selected={singleSelections.urlSource ?? "direct"}
              onSelect={(id) => handleSingleSelect("urlSource", id)}
            />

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
                <span className="cfg-section-icon"><Glyph icon={LuSettings} /></span>
                <div>
                  <SectionTitle docs="section:general">General</SectionTitle>
                  <p className="cfg-section-desc">Cache size, concurrency, TTL, cleanup interval, and the largest body held in memory (<code>maxInMemoryBodyBytes</code>, default 100 MB) - a <code>network-only</code> result, its video window, or a file-less body bridged to a webview / RN iOS</p>
                </div>
              </div>
              <div className="cfg-numbers-grid">
                {NUMBER_OPTIONS.map((opt) => (
                  <NumberStepper
                    key={opt.id}
                    opt={opt}
                    value={numbers[opt.id] ?? opt.value}
                    onChange={(v) => handleNumberChange(opt.id, v)}
                    disabled={opt.id === "defaultTTL" && toggles.defaultTtlUnset !== false}
                  />
                ))}
              </div>

              <div className="cfg-toggle-inline" data-cfg-control="defaultTtlUnset" onClick={() => handleToggle("defaultTtlUnset")}>
                <div className={`cfg-switch small${toggles.defaultTtlUnset !== false ? " on" : ""}${tplMark("defaultTtlUnset")}`}>
                  <div className="cfg-switch-thumb" />
                </div>
                <div>
                  <span>Default TTL not specified<DocLink docs="defaultTtlUnset" label="Default TTL not specified" /> <span className="cfg-explainer-default">default on</span></span>
                  <p className="cfg-toggle-desc">
                    Emits <code>null</code> - the cache has no lifetime of its own, so <code>Cache-Control</code> / <code>Expires</code> decide, and entries with no headers live until eviction. Turn this off to name a lifetime with the picker above; a picker left at <strong>0 days</strong> then emits a literal <code>0</code>, which means <em>expire immediately</em> - still cached, but every read revalidates.
                  </p>
                </div>
              </div>
              {toggles.defaultTtlUnset === false && (numbers.defaultTTL ?? 0) === 0 && (
                <div className="cfg-ttl-zero-hint">
                  <code>ttl: 0</code> - written, then immediately stale. Not a way to skip caching: use the <code>network-only</code> strategy for that.
                </div>
              )}

              <div className="cfg-toggle-inline" onClick={() => handleToggle("ignoreServerHeaders")}>
                <div className={`cfg-switch small${toggles.ignoreServerHeaders ? " on" : ""}${tplMark("ignoreServerHeaders")}`}>
                  <div className="cfg-switch-thumb" />
                </div>
                <div>
                  <span>Ignore Server Cache Headers<DocLink docs="ignoreServerHeaders" label="Ignore Server Cache Headers" /></span>
                  <p className="cfg-toggle-desc">Bypass Cache-Control / Expires headers globally. Content is cached indefinitely unless you set an explicit TTL.</p>
                </div>
              </div>

              <div className="cfg-toggle-inline" onClick={() => handleToggle("includeQueryString")}>
                <div className={`cfg-switch small${toggles.includeQueryString ? " on" : ""}${tplMark("includeQueryString")}`}>
                  <div className="cfg-switch-thumb" />
                </div>
                <div>
                  <span>Include query string in cache key<DocLink docs="includeQueryString" label="Include query string in cache key" /> <span className="cfg-explainer-default">default on</span></span>
                  <p className="cfg-toggle-desc">When off, <code>?v=2</code> and <code>?t=cached</code> hit the same cache entry - the query is stripped before hashing.</p>
                </div>
              </div>

              {["react-native", "flutter", "ionic", "ios", "android"].includes(platform) && (
                <div className="cfg-toggle-inline" data-cfg-control="cookies" onClick={() => handleToggle("cookies")}>
                  <div className={`cfg-switch small${toggles.cookies !== false ? " on" : ""}${tplMark("cookies")}`}>
                    <div className="cfg-switch-thumb" />
                  </div>
                  <div>
                    <span>App cookie store<DocLink docs="cookies" label="App cookie store" /> <span className="cfg-explainer-default">default on</span></span>
                    <p className="cfg-toggle-desc">Cache requests take part in the session the rest of your app already has - <code>HTTPCookieStorage</code> on iOS, the WebView store on Android - so a login performed anywhere is presented here, and a <code>Set-Cookie</code> is stored for the next request. The cache never keeps a cookie itself. Turn off for a public or shared origin that should never see ambient credentials; a <code>Cookie</code> header you pass yourself still works either way.</p>
                  </div>
                </div>
              )}

              {WEB_FRAMEWORKS.includes(platform) && (
                <div className="cfg-section" data-cfg-control="cacheCredentials">
                  <div className="cfg-section-header">
                    <span className="cfg-section-icon"><Glyph icon={LuCookie} /></span>
                    <div>
                      <SectionTitle docs="cacheCredentials" badge={<span className="cfg-explainer-default">default unset</span>}>Credentials Mode</SectionTitle>
                      <p className="cfg-section-desc">
                        Whether cache requests carry the user's cookies. The
                        browser owns the jar - there is no store to opt into the
                        way there is on iOS and Android - so this is
                        fetch's <code>credentials</code> mode, set once for every
                        request the cache makes. Still overridable per{" "}
                        <code>get()</code>.
                      </p>
                    </div>
                  </div>
                  <div className="cfg-pills" style={{ marginTop: 12 }}>
                    {CACHE_CREDENTIALS_CHOICES.map((c) => (
                      <PillSlot key={c.id} docs={`cacheCredentials.${c.id}`} fallback="cacheCredentials" label={c.label}>
                        <button
                          className={`cfg-pill${(singleSelections.cacheCredentials ?? DEFAULT_CACHE_CREDENTIALS) === c.id ? " selected" : ""}`}
                          onClick={() => handleSingleSelect("cacheCredentials", c.id)}
                          title={c.description}
                        >
                          {c.icon && <span className="cfg-pill-icon"><Glyph icon={c.icon} /></span>}
                          <span>{c.label}</span>
                        </button>
                      </PillSlot>
                    ))}
                  </div>
                  <p className="cfg-text-helper">
                    {CACHE_CREDENTIALS_CHOICES.find((c) => c.id === (singleSelections.cacheCredentials ?? DEFAULT_CACHE_CREDENTIALS))?.description}
                  </p>
                </div>
              )}

              {platform === "flutter" && toggles.cookies !== false && (
                <div className="cfg-toggle-inline" data-cfg-control="shareDartCookies" onClick={() => handleToggle("shareDartCookies")}>
                  <div className={`cfg-switch small${toggles.shareDartCookies !== false ? " on" : ""}${tplMark("shareDartCookies")}`}>
                    <div className="cfg-switch-thumb" />
                  </div>
                  <div>
                    <span>Share cookies with Dart's HTTP client<DocLink docs="shareDartCookies" label="Share cookies with Dart's HTTP client" /> <span className="cfg-explainer-default">default on</span></span>
                    <p className="cfg-toggle-desc">Flutter is the one SDK where the app's HTTP client is not the cache's: <code>dart:io</code> - and so <code>package:http</code> and dio - keeps its cookies in the VM, where <code>URLSession</code> and OkHttp cannot see them, so a login would leave cache requests unauthenticated. Creating the cache installs a global <code>HttpOverrides</code> that carries cookies both ways, and <code>dispose()</code> takes it back out. Turn off if a process-wide override is too much reach - every <code>dart:io</code> request passes through it - and either scope it yourself with <code>MediaCacheHttpOverrides.install(cache.cookies, shouldSync: ...)</code> or hand each login over through <code>cache.cookies</code>.</p>
                  </div>
                </div>
              )}

              <div className="cfg-toggle-inline" onClick={() => handleToggle("staleIfError")}>
                <div className={`cfg-switch small${toggles.staleIfError ? " on" : ""}${tplMark("staleIfError")}`}>
                  <div className="cfg-switch-thumb" />
                </div>
                <div>
                  <span>Stale-if-error fallback<DocLink docs="staleIfError" label="Stale-if-error fallback" /> <span className="cfg-explainer-default">default on</span></span>
                  <p className="cfg-toggle-desc">Serve <em>expired</em> cached bytes as a last resort when the refetch fails (RFC 5861) - great for flaky networks and offline. When off, a failed fetch with only expired bytes throws instead. Accepts a window in seconds via <code>staleIfError</code>; overridable per request.</p>
                </div>
              </div>

              <div className="cfg-section" data-cfg-control="logLevel">
                <div className="cfg-section-header">
                  <span className="cfg-section-icon"><Glyph icon={LuScrollText} /></span>
                  <div>
                    <SectionTitle docs="logLevel" badge={<span className="cfg-explainer-default">default warn</span>}>Log Level</SectionTitle>
                    <p className="cfg-section-desc">
                      Minimum severity the cache emits. Records are structured -
                      a stable event name plus typed fields - and go to the
                      platform log until you pass a <code>logger</code>. The level
                      lives on the cache, so anything below it costs a comparison
                      rather than a formatted string.
                    </p>
                  </div>
                </div>
                <div className="cfg-pills" style={{ marginTop: 12 }}>
                  {LOG_LEVEL_CHOICES.map((c) => (
                    <PillSlot key={c.id} docs={`logLevel.${c.id}`} fallback="logLevel" label={c.label}>
                      <button
                        className={`cfg-pill${(singleSelections.logLevel ?? DEFAULT_LOG_LEVEL) === c.id ? " selected" : ""}`}
                        onClick={() => handleSingleSelect("logLevel", c.id)}
                        title={c.description}
                      >
                        {c.icon && <span className="cfg-pill-icon"><Glyph icon={c.icon} /></span>}
                        <span>{c.label}</span>
                      </button>
                    </PillSlot>
                  ))}
                </div>
                <p className="cfg-text-helper">
                  {LOG_LEVEL_CHOICES.find((c) => c.id === (singleSelections.logLevel ?? DEFAULT_LOG_LEVEL))?.description}
                </p>

                <div className="cfg-toggle-inline" data-cfg-control="customLogger" onClick={() => handleToggle("customLogger")}>
                  <div className={`cfg-switch small${toggles.customLogger ? " on" : ""}${tplMark("customLogger")}`}>
                    <div className="cfg-switch-thumb" />
                  </div>
                  <div>
                    <span>Custom logger<DocLink docs="customLogger" label="Custom logger" /> <span className="cfg-explainer-default">default off</span></span>
                    <p className="cfg-toggle-desc">Install your own sink - one method, called with a level, a stable event name and typed fields. Off, records go to the platform log (<code>console</code>, <code>os_log</code>, logcat, <code>dart:developer</code>). Filtering already happened, so the sink never re-checks the level.</p>
                  </div>
                </div>

                {["react-native", "flutter", "ionic", "ios", "android"].includes(platform) && (
                  <div className="cfg-toggle-inline" data-cfg-control="forwardTrace" onClick={() => handleToggle("forwardTrace")}>
                    <div className={`cfg-switch small${toggles.forwardTrace ? " on" : ""}${tplMark("forwardTrace")}`}>
                      <div className="cfg-switch-thumb" />
                    </div>
                    <div>
                      <span>Forward trace from native<DocLink docs="forwardTrace" label="Forward trace from native" /> <span className="cfg-explainer-default">default off</span></span>
                      <p className="cfg-toggle-desc">Let <code>trace</code> records from the C++ core reach your logger too. They arrive at chunk frequency, so the bridge holds them back unless you ask - turn this on while debugging a single playback session, not in production.</p>
                    </div>
                  </div>
                )}

                <div className="cfg-toggle-inline" data-cfg-control="redactUrls" onClick={() => handleToggle("redactUrls")}>
                  <div className={`cfg-switch small${toggles.redactUrls !== false ? " on" : ""}${tplMark("redactUrls")}`}>
                    <div className="cfg-switch-thumb" />
                  </div>
                  <div>
                    <span>Redact URLs<DocLink docs="redactUrls" label="Redact URLs" /> <span className="cfg-explainer-default">default on</span></span>
                    <p className="cfg-toggle-desc">Strip the query string and any credentials before a URL is logged - a signed S3 or CloudFront URL carries its authorisation there, and log aggregators keep what you send them. Turn off only against a local origin.</p>
                  </div>
                </div>
              </div>

              <div className="cfg-ttl-explainer">
                <div className="cfg-section-header">
                  <span className="cfg-section-icon"><Glyph icon={LuTimer} /></span>
                  <div>
                    <SectionTitle docs="section:ttl">TTL Resolution</SectionTitle>
                    <p className="cfg-section-desc">How freshness is determined - click a mode to configure</p>
                  </div>
                </div>
                <div className="cfg-explainer-grid">
                  <div className={`cfg-explainer-card${ttlMode === "server-driven" ? " active" : ""}`} onClick={() => setTtlMode("server-driven")}>
                    <strong>Server-Driven</strong><DocLink docs="ttlMode.server-driven" label="Server-driven TTL" /> <span className="cfg-explainer-default">default</span> - <code>ttl</code> not specified. <code>Cache-Control</code> / <code>Expires</code> drive freshness; with no headers, entries live until eviction.
                  </div>
                  <div className={`cfg-explainer-card${ttlMode === "explicit" ? " active" : ""}`} onClick={() => setTtlMode("explicit")}>
                    <strong>Explicit</strong><DocLink docs="ttlMode.explicit" label="Explicit TTL" /> - <code>ttl</code> is a positive number of seconds. You control freshness; server headers are ignored.
                  </div>
                  <div className={`cfg-explainer-card${ttlMode === "cache-everything" ? " active" : ""}`} onClick={() => setTtlMode("cache-everything")}>
                    <strong>Cache-Everything</strong><DocLink docs="ttlMode.cache-everything" label="Cache-everything TTL" /> - <code>ignoreServerHeaders: true</code> with no TTL. Entries never expire; only eviction removes them.
                  </div>
                </div>
                <div className="cfg-ttl-cascade">
                  <strong>Three values, three meanings</strong> - the same on every SDK:
                  <ol>
                    <li><strong>Not specified</strong> (<code>undefined</code> / <code>null</code> / <code>nil</code> / <code>MC_TTL_UNSET</code>) - fall through to the next tier.</li>
                    <li><strong><code>0</code></strong> - expire immediately. The body is still written and can still be served stale; it just starts out stale, so every read revalidates. Not a way to skip caching - that is the <code>network-only</code> strategy.</li>
                    <li><strong>A positive number</strong> - an explicit lifetime in seconds. Server headers are ignored.</li>
                  </ol>
                  <strong>Resolution cascade</strong> (first match wins):
                  <ol>
                    <li>Per-request <code>ttl</code>, if specified</li>
                    <li>Config <code>ttl</code>, if specified</li>
                    <li><code>ignoreServerHeaders: true</code> - no expiry</li>
                    <li>Server headers (<code>Cache-Control</code>, then <code>Expires</code>)</li>
                    <li>Nothing specified anywhere - no expiry</li>
                  </ol>
                  <p className="cfg-ttl-cascade-note">Your explicit settings always win. Server headers are a fallback, never a co-pilot. Expiring is not deleting: a stale entry stays on disk and still backs <code>stale-while-revalidate</code> and stale-if-error.</p>
                </div>
              </div>
            </div>

            {/* Video streaming session defaults - same knobs on every binding */}
            <div className="cfg-section">
              <div className="cfg-section-header">
                <span className="cfg-section-icon"><Glyph icon={LuClapperboard} /></span>
                <div>
                  <SectionTitle docs="section:videoStreaming">Video Streaming Defaults</SectionTitle>
                  <p className="cfg-section-desc">
                    Per-session streaming knobs shown in the Usage snippet - the one-shot head warm
                    before playback and the sliding fetch-ahead window kept buffered ahead of the
                    playhead. Same names on every binding (<code>StreamOptions</code> /{" "}
                    <code>StreamingSessionOptions</code>).
                  </p>
                </div>
              </div>
              <div className="cfg-numbers-grid">
                {VIDEO_NUMBER_OPTIONS.map((opt) => (
                  <NumberStepper
                    key={opt.id}
                    opt={opt}
                    value={numbers[opt.id] ?? opt.value}
                    onChange={(v) => handleNumberChange(opt.id, v)}
                  />
                ))}
              </div>
            </div>

            {/* JS Core features */}
            {(jsActive || platform === "react-native") &&
              JS_FEATURES.map((section) => {
                // On an all-native RN stack only the State Management section
                // applies (createBackendCacheStore bridges the C++ backend into
                // the same CacheStore the adapters consume) - skip the rest.
                if (!jsActive && section.id !== "state") return null;
                // The State Management section is special: gated behind an
                // opt-in switch (toggles.stateEnabled). The switch always
                // renders; the picker only when on. We render the switch
                // header here and short-circuit if `showWhen` would have
                // hidden the picker, so the user still sees + can flip the
                // toggle even when no binding has been chosen.
                if (section.id === "state") {
                  // Capacitor has no CacheStore / state-adapter surface - the
                  // plugin exposes per-URL watchers only. Hide the section.
                  if (platform === "ionic") return null;
                  const on = toggles.stateEnabled === true;
                  return (
                    <div key={section.id} className="cfg-section cfg-optin-section">
                      <div className="cfg-section-header">
                        <span className="cfg-section-icon"><Glyph icon={section.icon} /></span>
                        <div>
                          <SectionTitle docs={section.id}>{section.label}</SectionTitle>
                          <p className="cfg-section-desc">{section.description}</p>
                        </div>
                      </div>
                      <div
                        className="cfg-toggle-inline"
                        onClick={() => handleToggle("stateEnabled")}
                      >
                        <div className={`cfg-switch small${on ? " on" : ""}${tplMark("stateEnabled")}`}>
                          <div className="cfg-switch-thumb" />
                        </div>
                        <div>
                          <span>Bind cache to a state manager<DocLink docs="stateEnabled" label="Bind cache to a state manager" /></span>
                          <p className="cfg-toggle-desc">
                            Off by default - the cache works without one. Pick a
                            binding here only if your app already lives in Redux,
                            Zustand, MobX (framework-agnostic), Vuex / Pinia (Vue),
                            or you want the built-in observable
                            <code> CacheStore</code>. On React Native the same
                            bindings work over the native C++ backend.
                          </p>
                        </div>
                      </div>
                      {on && (
                        <PillPicker
                          section={{ ...section, label: "Pick a binding" }}
                          selected={singleSelections[section.id] ?? "cache-store"}
                          onSelect={(id) => handleSingleSelect(section.id, id)}
                          ctx={ctx}
                        />
                      )}
                    </div>
                  );
                }

                // Hybrid stacks choose storage per selected target platform:
                // each target runs its own backend with its own adapter
                // universe (web adapters vs RN native-FS adapters).
                if (section.id === "storage" && hybridActive) {
                  const webTarget = targetPlatforms.includes("web");
                  const iosJs = platform === "react-native" && targetPlatforms.includes("ios") && singleSelections.iosBackend === "js";
                  const androidJs = platform === "react-native" && targetPlatforms.includes("android") && singleSelections.androidBackend === "js";
                  const ionicIosJs = platform === "ionic" && targetPlatforms.includes("ios") && singleSelections.iosBackend === "js";
                  const ionicAndroidJs = platform === "ionic" && targetPlatforms.includes("android") && singleSelections.androidBackend === "js";
                  const nativeTargets = HYBRID_TARGETS.filter(
                    (t) =>
                      t.id !== "web" &&
                      targetPlatforms.includes(t.id) &&
                      !((platform === "react-native" || platform === "ionic") && singleSelections[`${t.id}Backend`] === "js"),
                  );
                  if (!webTarget && !iosJs && !androidJs && !ionicIosJs && !ionicAndroidJs && nativeTargets.length === 0) return null;
                  return (
                    // Match the parent .cfg-pickers rhythm (flex column, 16px gap)
                    // so per-target pickers + cards don't collapse together.
                    <div key={section.id} style={{ display: "flex", flexDirection: "column", gap: 16 }}>
                      {webTarget && (
                        <PillPicker
                          section={storageSubsection(
                            "Storage \u2014 Web",
                            platform === "ionic"
                              ? "Adapter for the browser build - the JsMediaCache storage"
                              : "Adapter for the browser build (JS core)",
                            WEB_STORAGE_IDS,
                          )}
                          markKey="storageWeb"
                          selected={singleSelections.storageWeb ?? "cache-api"}
                          onSelect={(id) => handleSingleSelect("storageWeb", id)}
                          ctx={ctx}
                        />
                      )}
                      {iosJs && (
                        <PillPicker
                          section={storageSubsection(
                            "Storage \u2014 iOS (JS engine)",
                            "Native-FS adapter for the JS core on iOS",
                            RN_MOBILE_STORAGE_IDS,
                          )}
                          markKey="storageIos"
                          selected={singleSelections.storageIos ?? "rnfs"}
                          onSelect={(id) => handleSingleSelect("storageIos", id)}
                          ctx={ctx}
                        />
                      )}
                      {androidJs && (
                        <PillPicker
                          section={storageSubsection(
                            "Storage \u2014 Android (JS engine)",
                            "Native-FS adapter for the JS core on Android",
                            RN_MOBILE_STORAGE_IDS,
                          )}
                          markKey="storageAndroid"
                          selected={singleSelections.storageAndroid ?? "rnfs"}
                          onSelect={(id) => handleSingleSelect("storageAndroid", id)}
                          ctx={ctx}
                        />
                      )}
                      {ionicIosJs && (
                        <PillPicker
                          section={storageSubsection(
                            "Storage \u2014 iOS (JS core)",
                            "Adapter for the JS core in the iOS WebView",
                            WEB_STORAGE_IDS,
                            true,
                          )}
                          selected={ionicDeviceStorage(ctx, "ios")}
                          onSelect={(id) => handleSingleSelect("ionicStorageIos", id)}
                          ctx={ctx}
                        />
                      )}
                      {ionicAndroidJs && (
                        <PillPicker
                          section={storageSubsection(
                            "Storage \u2014 Android (JS core)",
                            "Adapter for the JS core in the Android WebView",
                            WEB_STORAGE_IDS,
                            true,
                          )}
                          selected={ionicDeviceStorage(ctx, "android")}
                          onSelect={(id) => handleSingleSelect("ionicStorageAndroid", id)}
                          ctx={ctx}
                        />
                      )}
                      {/* Ionic's JS core on a device is a browser engine inside
                          the app: browser rules apply where the C++ core's
                          native requests are exempt. */}
                      {(ionicIosJs || ionicAndroidJs) && (
                        <div className="cfg-section cfg-optin-section" style={{ borderLeft: "3px solid var(--otoe-warning)" }}>
                          <p className="cfg-section-desc" style={{ margin: 0 }}>
                            <Glyph icon={LuTriangleAlert} inline /><strong>JS core in the device WebView:</strong>{" "}
                            its requests are the WebView&apos;s, so the media host must allow CORS from the
                            app&apos;s origin (<code>capacitor://localhost</code> / <code>https://localhost</code>),
                            including the <code>Range</code> header for video. On Android an{" "}
                            <code>http://</code> URL is mixed content and fails unless{" "}
                            <code>android.allowMixedContent</code> is set. Storage is the WebView&apos;s, with its
                            quota, and no Service Worker fronts it.
                          </p>
                          {ionicIosJs && (
                            <p className="cfg-section-desc" style={{ margin: "8px 0 0" }}>
                              <Glyph icon={LuFilm} inline />iOS&apos;s WebView has no <code>MediaSource</code>, so
                              video downloads, then plays, and HLS / DASH need the C++ core.
                            </p>
                          )}
                        </div>
                      )}
                      {/* RN with the JS engine on a mobile target: the native-FS
                          adapters implement downloadToStorage(), a native
                          fetch-to-disk fast path that keeps downloaded bytes off
                          the JS bridge entirely. */}
                      {(iosJs || androidJs) && (
                        <div className="cfg-section cfg-optin-section" style={{ borderLeft: "3px solid var(--otoe-warning)" }}>
                          <p className="cfg-section-desc" style={{ margin: 0 }}>
                            <Glyph icon={LuZap} inline /><strong>JS engine on iOS/Android - use a native-FS adapter:</strong>{" "}
                            <strong>RNFS</strong>, <strong>Expo FS</strong>, and{" "}
                            <strong>Blob Util</strong> implement a native <em>download-to-storage</em>{" "}
                            fast path: the download streams straight to the device filesystem in
                            native code (<code>RNFS.downloadFile</code> /{" "}
                            <code>FileSystem.downloadAsync</code> / blob-util's{" "}
                            <code>.config({"{ path }"}).fetch</code>), so the bytes never enter the
                            JS heap or cross the bridge - and reads stay native too, since{" "}
                            <code>src</code> is a plain <code>file://</code> path. With any other
                            adapter every downloaded byte is ferried across the bridge into JS and
                            back out to storage.
                          </p>
                          <p className="cfg-section-desc" style={{ margin: "8px 0 0" }}>
                            <Glyph icon={LuTriangleAlert} inline />The fast path is only taken with the default{" "}
                            <strong>fetch</strong> HTTP adapter. Configuring a custom fetcher
                            (Axios, ky, custom <code>request:</code>) - or a{" "}
                            <code>cacheWillWrite</code> plugin that transforms bytes in JS - forces
                            the standard fetch path and reintroduces the bridge crossing.
                          </p>
                        </div>
                      )}
                      {nativeTargets.length > 0 && (
                        <div className="cfg-section cfg-optin-section">
                          <p className="cfg-section-desc" style={{ margin: 0 }}>
                            {"\u2139\uFE0F"} <strong>{nativeTargets.map((t) => t.label).join(" & ")}:</strong>{" "}
                            the C++ core defaults to its built-in filesystem store
                            (tuned via <code>basePath</code> / <code>location</code>) -
                            or bring your own adapter (SQLite, Redis, encrypted FS, ...).
                            Pick in <strong>Storage (C++ core)</strong> further down, in the
                            C++ core options.
                          </p>
                        </div>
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
                    ctx={ctx}
                  />
                ) : (
                  <PillPicker
                    key={section.id}
                    section={section}
                    selected={singleSelections[section.id] ?? ""}
                    onSelect={(id) => handleSingleSelect(section.id, id)}
                    ctx={ctx}
                  />
                );

                return (
                  <div key={section.id}>
                    {node}
                    {section.id === "strategy" && singleSelections.strategy === "network-first" && (
                      <FallbackAfterInput opt={FALLBACK_AFTER_OPTION} numbers={numbers} onNumberChange={handleNumberChange} />
                    )}
                    {/* RN JS engine + non-default fetcher: the native download
                        fast path is disabled (engine only routes through
                        downloadToStorage with the default transport). */}
                    {section.id === "http" && rnJsOnMobile(ctx) &&
                      (singleSelections.http ?? "fetch") !== "fetch" && (
                      <div className="cfg-section cfg-optin-section" style={{ borderLeft: "3px solid var(--otoe-warning)", marginTop: 8 }}>
                        <p className="cfg-section-desc" style={{ margin: 0 }}>
                          <Glyph icon={LuTriangleAlert} inline /><strong>Custom fetcher disables native downloads:</strong>{" "}
                          with the JS engine on iOS/Android, a custom <code>request:</code> fetcher
                          bypasses the storage adapter's native <em>download-to-storage</em> fast
                          path - the engine can't hand the URL to native code because your fetcher
                          owns the transport. Every downloaded byte then crosses the JS bridge.
                          Keep the default <strong>fetch</strong> adapter (put auth headers in{" "}
                          <code>options.headers</code> instead) unless you truly need a custom
                          transport.
                        </p>
                      </div>
                    )}
                    {section.id === "eviction" && (
                      <div className="cfg-eviction-explainer">
                        <div className="cfg-explainer-grid">
                          <div className={`cfg-explainer-card${ctx.singleSelections.eviction === "decay" ? " active" : ""}`} onClick={() => handleSingleSelect("eviction", "decay")}>
                            <strong>Decay</strong><DocLink docs="eviction.decay" fallback="eviction" label="Decay" /> <span className="cfg-explainer-default">default</span> - Combines recency and frequency using exponential decay. Each access boosts the entry's score, but that score naturally fades over time (controlled by the half-life). Adapts to changing usage patterns - an item that was popular last week but unused this week will gracefully lose priority. Optional size and age weights let you further tune the trade-off.
                          </div>
                          <div className={`cfg-explainer-card${ctx.singleSelections.eviction === "lru" ? " active" : ""}`} onClick={() => handleSingleSelect("eviction", "lru")}>
                            <strong>LRU</strong><DocLink docs="eviction.lru" fallback="eviction" label="LRU" /> - Evicts the entry that was <em>accessed longest ago</em>. Simple and predictable. Works well when recent access is a good predictor of future access. No configuration needed.
                          </div>
                          <div className={`cfg-explainer-card${ctx.singleSelections.eviction === "lfu" ? " active" : ""}`} onClick={() => handleSingleSelect("eviction", "lfu")}>
                            <strong>LFU</strong><DocLink docs="eviction.lfu" fallback="eviction" label="LFU" /> - Evicts the entry with the <em>fewest total accesses</em>. Keeps permanently popular items. Can be slow to adapt if access patterns change, since old popular items hold their counts.
                          </div>
                        </div>
                      </div>
                    )}
                    {/* Decay config inputs shown inline after eviction picker */}
                    {section.id === "eviction" && isDecaySelected && (
                      <div className="cfg-section cfg-decay-config">
                        <div className="cfg-section-header">
                          <span className="cfg-section-icon"><Glyph icon={LuSlidersHorizontal} /></span>
                          <div>
                            <SectionTitle docs="section:decay">Decay Settings</SectionTitle>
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
                    {section.id === "native-strategy" && singleSelections["native-strategy"] === "network-first" && (
                      <FallbackAfterInput opt={FALLBACK_AFTER_OPTION} numbers={numbers} onNumberChange={handleNumberChange} />
                    )}
                    {isNativeEviction && (
                      <div className="cfg-eviction-explainer">
                        <div className="cfg-explainer-grid">
                          <div className={`cfg-explainer-card${nativePolicy === "decay" ? " active" : ""}`} onClick={() => handleSingleSelect("native-eviction", "decay")}>
                            <strong>Decay</strong><DocLink docs="native-eviction.decay" fallback="native-eviction" label="Decay" /> <span className="cfg-explainer-default">default</span> - C++ core mirrors the JS algorithm: time-weighted decay with a configurable half-life. Each access boosts the score; size/age weights tune the trade-off.
                          </div>
                          <div className={`cfg-explainer-card${nativePolicy === "lru" ? " active" : ""}`} onClick={() => handleSingleSelect("native-eviction", "lru")}>
                            <strong>LRU</strong><DocLink docs="native-eviction.lru" fallback="native-eviction" label="LRU" /> - Evicts the entry that was <em>accessed longest ago</em>. Fast, predictable, no tuning needed.
                          </div>
                          <div className={`cfg-explainer-card${nativePolicy === "lfu" ? " active" : ""}`} onClick={() => handleSingleSelect("native-eviction", "lfu")}>
                            <strong>LFU</strong><DocLink docs="native-eviction.lfu" fallback="native-eviction" label="LFU" /> - Evicts the entry with the <em>fewest total accesses</em>. Keeps permanently-popular items.
                          </div>
                          <div className={`cfg-explainer-card${nativePolicy === "custom" ? " active" : ""}`} onClick={() => handleSingleSelect("native-eviction", "custom")}>
                            <strong>Custom</strong><DocLink docs="native-eviction.custom" fallback="native-eviction" label="Custom" /> - Implement <code>IEvictionPolicy</code> in C++, register a factory with <code>registerEvictionPolicyFactory</code>, and select it by type.
                          </div>
                        </div>
                      </div>
                    )}
                    {isNativeDecay && (
                      <div className="cfg-section cfg-decay-config">
                        <div className="cfg-section-header">
                          <span className="cfg-section-icon"><Glyph icon={LuSlidersHorizontal} /></span>
                          <div>
                            <SectionTitle docs="section:decay">Decay Settings (C++ core)</SectionTitle>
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

            {/* Toggle features */}
            {TOGGLE_FEATURES.map((opt) => {
              const isDisabled = opt.disabledWhen?.(ctx) ?? false;
              const toggle = (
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
              // Video Shape carries two extra pickers (storage + eviction) that
              // only make sense while the toggle is on, plus a line spelling out
              // what the pair resolves to - two of the combinations do not
              // resolve to what they literally say.
              if (opt.id === "videoShape" && toggles.videoShape) {
                const vc = resolveVideoShape(ctx);
                return (
                  <div key={opt.id}>
                    {toggle}
                    <PillPicker
                      section={VIDEO_STORAGE_MODE}
                      selected={singleSelections.videoStorageMode ?? "auto"}
                      onSelect={(id) => handleSingleSelect("videoStorageMode", id)}
                      ctx={ctx}
                    />
                    <PillPicker
                      section={VIDEO_EVICTION_MODE}
                      selected={singleSelections.videoEvictionMode ?? "chunk"}
                      onSelect={(id) => handleSingleSelect("videoEvictionMode", id)}
                      ctx={ctx}
                    />
                    <p className={vc.contradictory ? "cfg-video-shape-warn" : "cfg-video-shape-note"}>
                      {vc.contradictory
                        ? "A whole file has nothing to reclaim piecewise, so the core refuses this pairing: eviction is downgraded to whole and a warning is logged. Leave the storage mode unset to get chunk eviction."
                        : `Resolves to: ${videoShapeNote(vc)}.`}
                    </p>
                  </div>
                );
              }
              return toggle;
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

            <TimeoutsSection level="cache" numbers={numbers} onNumberChange={handleNumberChange} />

            {/* Negative cache - the other half of the failure story */}
            <NegativeCacheSection
              toggles={toggles}
              numbers={numbers}
              singleSelections={singleSelections}
              onToggle={handleToggle}
              onNumberChange={handleNumberChange}
              onSelect={handleSingleSelect}
            />

            {/* Index persistence & coherence - same knobs on both cores */}
            <IndexTuningSection
              ctx={ctx}
              toggles={toggles}
              numbers={numbers}
              singleSelections={singleSelections}
              onToggle={handleToggle}
              onNumberChange={handleNumberChange}
              onSelect={handleSingleSelect}
            />

            <StickyHeader
              title="Per-Item Options"
              subtitle="override per get() / put() call"
              variant="item"
            />

            <PillPicker
              section={PER_ITEM_STRATEGIES}
              selected={singleSelections.perItemStrategy ?? "inherit"}
              onSelect={(id) => handleSingleSelect("perItemStrategy", id)}
            />
            {singleSelections.perItemStrategy === "network-first" && (
              <FallbackAfterInput opt={PER_ITEM_FALLBACK_AFTER_OPTION} numbers={numbers} onNumberChange={handleNumberChange} />
            )}

            {itemCaps.identity && (
              <PillPicker
                section={PER_ITEM_NAMING}
                selected={singleSelections.perItemNaming ?? "inherit"}
                onSelect={(id) => handleSingleSelect("perItemNaming", id)}
              />
            )}

            <PillPicker
              section={PER_ITEM_PRIORITY}
              selected={singleSelections.perItemPriority ?? "default"}
              onSelect={(id) => handleSingleSelect("perItemPriority", id)}
            />

            {itemCaps.identity && (
              <PillPicker
                section={PER_ITEM_CREDENTIALS}
                selected={singleSelections.perItemCredentials ?? "default"}
                onSelect={(id) => handleSingleSelect("perItemCredentials", id)}
              />
            )}

            {/* Per-item URL source (direct vs per-request signed-URL resolver) */}
            <PillPicker
              section={PER_ITEM_URL_SOURCE}
              selected={singleSelections.perItemUrlSource ?? "inherit"}
              onSelect={(id) => handleSingleSelect("perItemUrlSource", id)}
              ctx={ctx}
            />

            {/* HTTP method + body - JS core only (fetch-time, not persisted) */}
            {itemCaps.methodBody && (
              <>
                <PillPicker
                  section={PER_ITEM_METHOD}
                  selected={singleSelections.perItemMethod ?? "default"}
                  onSelect={(id) => handleSingleSelect("perItemMethod", id)}
                />
                {["post", "put", "patch"].includes(singleSelections.perItemMethod ?? "default") && (
                  <div className="cfg-section">
                    <div className="cfg-text-grid">
                      <TextInput
                        opt={PER_ITEM_BODY_OPTION}
                        value={texts.perItemBody ?? ""}
                        onChange={(v) => handleTextChange("perItemBody", v)}
                      />
                    </div>
                  </div>
                )}
              </>
            )}

            {/* Range (partial fetch) - every binding */}
            <PillPicker
              section={PER_ITEM_RANGE}
              selected={singleSelections.perItemRange ?? "none"}
              onSelect={(id) => handleSingleSelect("perItemRange", id)}
            />
            {(singleSelections.perItemRange ?? "none") === "bytes" && (
              <div className="cfg-section">
                <div className="cfg-numbers-grid">
                  <NumberStepper
                    opt={{ id: "perItemRangeFromByte", label: "fromBytes (inclusive)", icon: LuScissors, value: 0, min: 0, max: 1_073_741_824, step: 65_536, unit: "B" }}
                    value={numbers.perItemRangeFromByte ?? 0}
                    onChange={(v) => handleNumberChange("perItemRangeFromByte", v)}
                  />
                  <NumberStepper
                    opt={{ id: "perItemRangeToByte", label: "toBytes (exclusive)", icon: LuScissors, value: 1_048_576, min: 0, max: 1_073_741_824, step: 65_536, unit: "B" }}
                    value={numbers.perItemRangeToByte ?? 1_048_576}
                    onChange={(v) => handleNumberChange("perItemRangeToByte", v)}
                  />
                </div>
              </div>
            )}
            {(singleSelections.perItemRange ?? "none") === "seconds" && (
              <div className="cfg-section">
                <div className="cfg-numbers-grid">
                  <NumberStepper
                    opt={{ id: "perItemRangeFromSec", label: "fromSeconds (inclusive)", icon: LuTimer, value: 0, min: 0, max: 36_000, step: 1, unit: "s" }}
                    value={numbers.perItemRangeFromSec ?? 0}
                    onChange={(v) => handleNumberChange("perItemRangeFromSec", v)}
                  />
                  <NumberStepper
                    opt={{ id: "perItemRangeToSec", label: "toSeconds (exclusive)", icon: LuTimer, value: 30, min: 0, max: 36_000, step: 1, unit: "s" }}
                    value={numbers.perItemRangeToSec ?? 30}
                    onChange={(v) => handleNumberChange("perItemRangeToSec", v)}
                  />
                </div>
              </div>
            )}

            {/* Per-item retry override - two independent lanes, inherit/override */}
            <PerItemRetrySection
              toggles={toggles}
              numbers={numbers}
              singleSelections={singleSelections}
              onToggle={handleToggle}
              onNumberChange={handleNumberChange}
              onSelect={handleSingleSelect}
            />

            <TimeoutsSection level="item" numbers={numbers} onNumberChange={handleNumberChange} />

            <div className="cfg-section">
              <div className="cfg-section-header">
                <span className="cfg-section-icon"><Glyph icon={LuHardDrive} /></span>
                <div>
                  <SectionTitle docs="section:perItemMemory">Per-Item In-Memory Cap</SectionTitle>
                  <p className="cfg-section-desc">
                    Override the cache-level <code>maxInMemoryBodyBytes</code> for this request - the largest body it may hold
                    in memory, such as a <code>network-only</code> result. Larger fails with <code>BODY_TOO_LARGE</code>. 0 inherits.
                  </p>
                </div>
              </div>
              <div className="cfg-numbers-grid">
                <NumberStepper
                  opt={PER_ITEM_MAX_IN_MEMORY_BODY_OPTION}
                  value={numbers[PER_ITEM_MAX_IN_MEMORY_BODY_OPTION.id] ?? PER_ITEM_MAX_IN_MEMORY_BODY_OPTION.value}
                  onChange={(v) => handleNumberChange(PER_ITEM_MAX_IN_MEMORY_BODY_OPTION.id, v)}
                />
              </div>
            </div>

            {/* Per-item identity & overrides */}
            <div className="cfg-section">
              <div className="cfg-section-header">
                <span className="cfg-section-icon"><Glyph icon={LuKey} /></span>
                <div>
                  <SectionTitle docs="section:perItemIdentity">Identity Overrides &amp; Headers</SectionTitle>
                  <p className="cfg-section-desc">Custom cacheKey{itemCaps.identity ? ", filename" : ""}, tags and request headers - leave blank to skip.</p>
                </div>
              </div>
              <div className="cfg-text-grid">
                {PER_ITEM_TEXT_OPTIONS
                  .filter((opt) => itemCaps.identity || opt.id !== "perItemFilename")
                  .map((opt) => (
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
                  opt={{ id: "perItemTtl", label: "TTL (days)", icon: LuTimer, value: 0, min: 0, max: 365, step: 1, unit: "days" }}
                  value={numbers.perItemTtl ?? 0}
                  onChange={(v) => handleNumberChange("perItemTtl", v)}
                  disabled={toggles.perItemTtlUnset !== false}
                />
              </div>
              <div className="cfg-toggle-inline" data-cfg-control="perItemTtlUnset" onClick={() => handleToggle("perItemTtlUnset")}>
                <div className={`cfg-switch small${toggles.perItemTtlUnset !== false ? " on" : ""}${tplMark("perItemTtlUnset")}`}>
                  <div className="cfg-switch-thumb" />
                </div>
                <div>
                  <span>TTL not specified<DocLink docs="perItemTtlUnset" label="Per-item TTL not specified" /> <span className="cfg-explainer-default">default on</span></span>
                  <p className="cfg-toggle-desc">
                    Emits <code>null</code> - this request inherits the cache's <code>ttl</code>, then the server headers. Turn it off to override for this entry only; <strong>0 days</strong> then emits a literal <code>0</code>, meaning <em>expire immediately</em> - the body is still stored, it just starts out stale.
                  </p>
                </div>
              </div>
              {toggles.perItemTtlUnset === false && (numbers.perItemTtl ?? 0) === 0 && (
                <div className="cfg-ttl-zero-hint">
                  <code>ttl: 0</code> overrides an inherited <code>ttl</code> and any <code>Cache-Control</code> - this entry is stale the moment it lands.
                </div>
              )}
              <div className="cfg-toggle-inline" onClick={() => handleToggle("perItemNegativeCacheBypass")}>
                <div className={`cfg-switch small${toggles.perItemNegativeCacheBypass ? " on" : ""}${tplMark("perItemNegativeCacheBypass")}`}>
                  <div className="cfg-switch-thumb" />
                </div>
                <div>
                  <span>Force through an active suppression window<DocLink docs="perItemNegativeCacheBypass" label="Force through an active suppression window" /></span>
                  <p className="cfg-toggle-desc">
                    Emits <code>{"negativeCache: { consult: false }"}</code> - the escape hatch a &ldquo;try again&rdquo;
                    button sends. Only meaningful with the Negative Cache section switched on above.
                  </p>
                </div>
              </div>
              <div className="cfg-toggle-inline" onClick={() => handleToggle("perItemPinned")}>
                <div className={`cfg-switch small${toggles.perItemPinned ? " on" : ""}${tplMark("perItemPinned")}`}>
                  <div className="cfg-switch-thumb" />
                </div>
                <div>
                  <span>Pin entry (exclude from eviction &amp; sweeps)<DocLink docs="perItemPinned" label="Pin entry" /></span>
                  <p className="cfg-toggle-desc">Pinned entries are kept regardless of size pressure.</p>
                </div>
              </div>
              <div className="cfg-toggle-inline" onClick={() => handleToggle("perItemPrefetch")}>
                <div className={`cfg-switch small${toggles.perItemPrefetch ? " on" : ""}${tplMark("perItemPrefetch")}`}>
                  <div className="cfg-switch-thumb" />
                </div>
                <div>
                  <span>Prefetch this URL (warm ahead of first use)<DocLink docs="perItemPrefetch" label="Prefetch this URL" /></span>
                  <p className="cfg-toggle-desc">Fetches the entry into the cache before it's first needed, fire-and-forget at low priority so it stays behind foreground requests. Idempotent - a no-op if it's already cached.</p>
                </div>
              </div>
              <div className="cfg-toggle-inline" onClick={() => handleToggle("perItemIgnoreHeaders")}>
                <div className={`cfg-switch small${toggles.perItemIgnoreHeaders ? " on" : ""}${tplMark("perItemIgnoreHeaders")}`}>
                  <div className="cfg-switch-thumb" />
                </div>
                <div>
                  <span>Ignore server cache headers (this entry only)<DocLink docs="perItemIgnoreHeaders" label="Ignore server cache headers for this entry" /></span>
                  <p className="cfg-toggle-desc">Overrides the cache-level <code>ignoreServerHeaders</code> for this single call.</p>
                </div>
              </div>
              <div className="cfg-toggle-inline" onClick={() => handleToggle("perItemIncludeQueryString")}>
                <div className={`cfg-switch small${toggles.perItemIncludeQueryString ? " on" : ""}${tplMark("perItemIncludeQueryString")}`}>
                  <div className="cfg-switch-thumb" />
                </div>
                <div>
                  <span>Include query string in cache key<DocLink docs="perItemIncludeQueryString" label="Per-item include query string in cache key" /> <span className="cfg-explainer-default">default on</span></span>
                  <p className="cfg-toggle-desc">When off, <code>?v=2</code> and <code>?t=cached</code> hit the same cache entry - the query is stripped before hashing. Per-item override of the cache-level setting.</p>
                </div>
              </div>
            </div>

            <Colophon className="cfg-colophon" />
          </div>
        </div>

        {/* Draggable divider - resizes the code column. Double-click resets. */}
        <div
          className="cfg-resizer"
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize code panel"
          title="Drag to resize - double-click to reset"
          onPointerDown={pane.onResizeStart}
          onPointerMove={pane.onResizeMove}
          onPointerUp={pane.onResizeEnd}
          onPointerCancel={pane.onResizeEnd}
          onDoubleClick={pane.onResizeReset}
        />

        {/* Right: Code Output */}
        <div className="cfg-code-panel">
          <div className="cfg-code-sticky">
            <div className="cfg-code-title-row">
              <div className="cfg-code-title">Code</div>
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
            <CodePanel code={code.install} label="Install" lang={langs.install} panelKey="install" change={lastChange} />
            <CodePanel code={code.init} label="Initialize" lang={langs.init} panelKey="init" change={lastChange} />
            <CodePanel code={code.perItem} label="Per-Item" lang={langs.perItem} panelKey="perItem" change={lastChange} />
            <CodePanel code={code.usage} label="Usage" lang={langs.usage} panelKey="usage" change={lastChange} />
            {code.sw && <CodePanel code={code.sw} label="Service Worker (sw.js)" lang={langs.sw} panelKey="sw" change={lastChange} />}
          </div>
        </div>
      </div>

      {/* The handle that swaps panes where only one fits, and un-parks a pane
          dragged off the edge where both do. It rides whichever edge the
          hidden pane is behind, so it always points at what it will reveal. */}
      {pane.tabVisible && (
        <button
          type="button"
          className="cfg-pane-tab"
          data-target={pane.tabTarget}
          data-unseen={pane.unseenChanges}
          onClick={pane.toggleTab}
          aria-expanded={pane.tabTarget === "pickers"}
          title={
            pane.tabTarget === "code"
              ? "Show the generated code"
              : "Back to the selections"
          }
        >
          <span className="cfg-pane-tab-label">
            {pane.tabTarget === "code" ? "Code" : "Options"}
          </span>
        </button>
      )}
    </div>
    </DocsPlatformContext.Provider>
    </TemplateMarksContext.Provider>
  );
}
