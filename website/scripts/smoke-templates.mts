/**
 * Smoke test: apply every Configurator template exactly the way the UI
 * does (defaults + overrides), generate code in minimal + verbose mode,
 * and assert the template's promises actually show up in the output.
 *
 * Run: npx tsx scripts/smoke-templates.mts
 */
import {
  TEMPLATES,
  DEFAULT_PLATFORM,
  DEFAULT_TARGET_PLATFORMS,
  buildDefaultSingleSelections,
  buildDefaultToggles,
  buildDefaultNumbers,
  generateCode,
  templateEngineLine,
  templateMarks,
  controlDocsKeys,
  type ConfigTemplate,
} from "../src/components/configurator/Configurator.js";
import { DOCS_LINKS } from "../src/components/configurator/docsLinks.js";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import GithubSlugger from "github-slugger";

function ctxFor(t: ConfigTemplate) {
  return {
    platform: t.platform ?? DEFAULT_PLATFORM,
    targetPlatforms: t.targetPlatforms ? [...t.targetPlatforms] : [...DEFAULT_TARGET_PLATFORMS],
    singleSelections: { ...buildDefaultSingleSelections(), ...t.singleSelections },
    multiSelections: { video: [], hooks: ["useCachedMedia"], ...t.multiSelections },
    toggles: { ...buildDefaultToggles(), ...t.toggles },
    numbers: { ...buildDefaultNumbers(), ...t.numbers },
    texts: { ...t.texts },
  };
}

const EXPECT: Record<string, { all: RegExp[]; minimalOnly?: RegExp[]; verboseOnly?: RegExp[] }> = {
  "short-video-feed": {
    all: [
      /web: \(\) => JsMediaCache\.create\(\{[^}]*videoEvictionMode: "chunk"/, // chunked on the JS core too
      /ios: \(\) => NativeMediaCache\.create\(\{[^}]*videoEvictionMode: "chunk"/,
      /proactiveSweep: \{ enabled: true, targetPercent: 40, intervalHours: 6 \}/,
      /defaultTTL: 2 \* 86_400/,
      /prefetchSeconds: 2/,
      /fetchAheadSeconds: 8/,
      /priority: "low"/,
      /cache\.prefetch\(/,
    ],
  },
  "offline-social-feed": {
    all: [
      /CacheStrategy\.NETWORK_FIRST/,
      /indexAdapterType = "sqlite"/,
      /IndexPersistenceConfig\(mode = "through"\)/,
      /negativeCache = NegativeCacheConfig\(/,
      /http = HttpRetryConfig\(/,
      /"Authorization" to "Bearer <token>"/,
    ],
  },
  "music-streaming": {
    all: [
      /location: \.files/,
      /DecayEvictionPolicy\(DecayEvictionConfig\(decayHalfLifeMs: 14 \* 24 \* 60 \* 60 \* 1000/,
      /idleCacheDecay: IdleCacheDecayConfig\(enabled: true/,
      /storagePressure: StoragePressureConfig\(enabled: true/,
      /ignoreServerHeaders: true/,
      /pinned: true/,
    ],
  },
  "shopping-catalogue": {
    all: [
      /defaultStrategy: CacheStrategy\.staleWhileRevalidate/,
      /defaultTTL: 604800/,
      /maxConcurrentDownloads: 6/,
      /idleCacheDecay: const IdleCacheDecayConfig\(enabled: true/,
      /priority: DownloadPriority\.low/,
      /prefetchUrl\(/,
    ],
  },
  "field-service": {
    all: [
      /web: async \(\) => \{/,
      /ios: \(\) => NativeMediaCache\.create\(/,
      /location: 'files'/,
      /resolveSignedUrl/,
      /cookies: false/,
      /credentials: 'omit'/,
      /logger: myLogger/,
      /pinned: true/,
    ],
  },
  "video-streaming-site": {
    all: [
      /hlsLib: Hls/,
      /maxConcurrentDownloads: 4/,
      /videoEvictionMode: "chunk"/,
      /prefetchSeconds: 5/,
      /fetchAheadSeconds: 30/,
      /registerMediaCacheSW/,
    ],
  },
  "knowledge-base-pwa": {
    all: [
      /storage: new OPFSStorageAdapter\(\)/,
      /indexStorage: new IndexedDBIndexAdapter/,
      /defaultStrategy: "stale-while-revalidate"/,
      /createPiniaCacheStore\(cache\)/,
      /periodic: true/,
      /pinned: true/,
      // The worker reads the page's OPFS store - the Cache API fast path would find nothing,
      // so the bucket name it would use is left out in both modes.
      /createMediaCacheSWHandler\(\{\n  storage: new OPFSStorageAdapter\(\),.*\n\}\);/,
    ],
  },
  "news-site": {
    all: [
      /request: kyFetcher/,
      /const kyFetcher: Fetcher = /,
      /import ky from "ky";/,
      /defaultStrategy: "stale-while-revalidate"/,
      /perStatusCode: \{/,
      /negativeCache: \{/,
    ],
  },
  "enterprise-dashboard": {
    all: [
      /storage: new MyStorageAdapter\(\)/,
      /indexStorage: new MyIndexAdapter\(\)/,
      /request: axiosFetcher/,
      /const axiosFetcher: Fetcher = /,
      /defaultStrategy: "network-first"/,
      /logger: myLogger/,
      /resolveSignedUrl/,
      /plugins: \[keepAvatars\]/,
      /storage: new MyStorageAdapter\(\), \/\/ the page's adapter - import it into the worker too/,
    ],
  },
  "image-gallery": {
    all: [/new LFUEvictionPolicy\(\)/, /300 \* 1024 \* 1024/, /registerMediaCacheSW/, /priority: "low"/, /cache\.prefetch\(/],
    // The worker's bucket is the adapter's default, so only the full output names it.
    minimalOnly: [/const handler = createMediaCacheSWHandler\(\);/],
    verboseOnly: [/createMediaCacheSWHandler\(\{\n  cacheName: "mediacache", \/\/ default - /],
  },
  "digital-signage": {
    all: [
      /config\.default_strategy = MC_STRATEGY_SWR;/,
      /config\.max_size_bytes = 5000LL \* 1024 \* 1024;/,
      /config\.storage_pressure_enabled = 1;/,
      /createCachePluginFromFactory\("my-encrypt"\)/,
      /config\.sync_periodic = 1;/,
      /config\.sync_remove_orphaned_files = 1;/,
      /opts\.pinned = 1;/,
    ],
  },
};

let failures = 0;
const defaults = {
  singleSelections: buildDefaultSingleSelections(),
  toggles: buildDefaultToggles(),
  numbers: buildDefaultNumbers(),
} as Record<string, Record<string, unknown>>;
for (const t of TEMPLATES) {
  const ctx = ctxFor(t);
  // An override equal to its default changes nothing and would carry no marker.
  for (const group of ["singleSelections", "toggles", "numbers"] as const) {
    for (const [id, value] of Object.entries(t[group] ?? {})) {
      if (defaults[group][id] === value) {
        console.error(`✗ ${t.id}: ${group}.${id} repeats the default (${String(value)})`);
        failures++;
      }
    }
  }
  if (templateMarks(t, ctx as never).size === 0) {
    console.error(`✗ ${t.id}: applying it marks no control`);
    failures++;
  }
  if (!templateEngineLine(t)) {
    console.error(`✗ ${t.id}: empty engine line`);
    failures++;
  }
  for (const verbose of [false, true]) {
    const code = generateCode(ctx as never, { verbose });
    const blob = [code.install, code.init, code.usage, code.perItem, code.sw ?? ""].join("\n\n");
    const spec = EXPECT[t.id];
    if (!spec) {
      console.error(`✗ ${t.id}: no expectations defined`);
      failures++;
      continue;
    }
    const patterns = [...spec.all, ...((verbose ? spec.verboseOnly : spec.minimalOnly) ?? [])];
    for (const re of patterns) {
      if (!re.test(blob)) {
        console.error(`✗ ${t.id} (verbose=${verbose}): missing ${re}`);
        failures++;
      }
    }
    // A top-level class or const the config names is unusable until its
    // declaration has run, so it has to come before the create call.
    const createAt = code.init.indexOf("MediaCache.create(");
    for (const [, name] of code.init.matchAll(/(?:new |request: |logger: )([A-Za-z]\w+)/g)) {
      const declaredAt = code.init.search(new RegExp(`(?:class|const) ${name}\\b`));
      if (declaredAt > createAt) {
        console.error(`✗ ${t.id} (verbose=${verbose}): ${name} is declared after MediaCache.create`);
        failures++;
      }
    }
  }
  console.log(`✓ ${t.id}`);
}

// ─── Hybrid stacks without a JS-core target read the C++ core's pickers ─────
//
// Flutter, and RN / Ionic on devices only, show the C++ core's strategy and
// eviction pickers - the shared JS ones are hidden, yet always hold a value.

for (const [platform, targets] of [["flutter", ["ios", "android"]], ["react-native", ["ios", "android"]], ["ionic", ["ios", "android"]]] as const) {
  const ctx = { ...defaultCtx(platform), targetPlatforms: [...targets] };
  ctx.singleSelections = { ...ctx.singleSelections, "native-strategy": "network-first", "native-eviction": "lru" };
  const { init } = generateCode(ctx as never, { verbose: false });
  if (!/network.?first|networkFirst/i.test(init) || !/lru/i.test(init)) {
    console.error(`✗ hybrid native pickers ${platform}: strategy / eviction picker ignored`);
    failures++;
  } else {
    console.log(`✓ hybrid native pickers ${platform}`);
  }
}

// ─── Decay tuning reaches every C++-core generator ──────────────────────────

{
  const DECAY_EXPECT: Record<string, RegExp> = {
    ios: /DecayEvictionConfig\(decayHalfLifeMs: 14 \* 24 \* 60 \* 60 \* 1000, sizeWeight: 0\.25, ageWeight: 0\)/,
    android: /DecayEvictionConfig\(decayHalfLifeMs = 14L \* 24 \* 60 \* 60 \* 1000, sizeWeight = 0\.25, ageWeight = 0\.0\)/,
    "desktop-cpp": /config\.decay_half_life_ms = 14LL \* 24 \* 60 \* 60 \* 1000;[\s\S]*config\.size_weight = 0\.25;/,
    flutter: /decayHalfLifeMs: 14 \* 24 \* 60 \* 60 \* 1000,[\s\S]*sizeWeight: 0\.25,/,
    "react-native": /decayHalfLifeMs: 14 \* 24 \* 60 \* 60 \* 1000, sizeWeight: 0\.25, ageWeight: 0/,
    ionic: /decayHalfLifeMs: 14 \* 24 \* 60 \* 60 \* 1000, sizeWeight: 0\.25, ageWeight: 0/,
  };
  for (const [platform, re] of Object.entries(DECAY_EXPECT)) {
    const ctx = defaultCtx(platform);
    if (platform === "flutter" || platform === "react-native" || platform === "ionic") ctx.targetPlatforms = ["ios", "android"];
    ctx.numbers = { ...ctx.numbers, decayHalfLife: 14, decaySizeWeight: 0.25 };
    const { init } = generateCode(ctx as never, { verbose: false });
    if (!re.test(init)) {
      console.error(`✗ decay tuning ${platform}: missing ${re}`);
      failures++;
    } else {
      console.log(`✓ decay tuning ${platform}`);
    }
  }
}

// A hybrid stack's JS-core factory takes the policy object - the type string
// the native factories take has nowhere to put the half-life.
for (const platform of ["react-native", "ionic"]) {
  const ctx = defaultCtx(platform);
  ctx.numbers = { ...ctx.numbers, decayHalfLife: 14 };
  const { init } = generateCode(ctx as never, { verbose: false });
  const problems = [
    ...(/web: (async )?\(\) => \{?[\s\S]*?JsMediaCache\.create\(\{\n\s+evictionPolicy: new DecayEvictionPolicy\(\{\n\s+decayHalfLifeMs: 14 \* 24 \* 60 \* 60 \* 1000, \/\/ 14 days/.test(init) ? [] : ["web factory lacks the tuned DecayEvictionPolicy"]),
    ...(/import \{ DecayEvictionPolicy \} from ["']media-cache["'];/.test(init) ? [] : ["DecayEvictionPolicy not imported"]),
    ...(/evictionPolicy: ["']decay["']/.test(init) ? ["a factory still takes the type string"] : []),
  ];
  for (const p of problems) {
    console.error(`✗ hybrid JS-core eviction ${platform}: ${p}`);
    failures++;
  }
  if (problems.length === 0) console.log(`✓ hybrid JS-core eviction ${platform}`);
}

// ─── Plugins + storage pressure: on every generator that has them ───────────

{
  const PLUGIN_PRESSURE: Record<string, RegExp[]> = {
    vanilla: [/plugins: \[keepAvatars\]/, /const keepAvatars: MediaCachePlugin/],
    ios: [/plugins: \[NativeCustomCachePlugin\(type: "my-encrypt"/, /storagePressure: StoragePressureConfig\(enabled: true/],
    android: [/plugins = listOf\(NativeCustomCachePlugin\("my-encrypt"/, /storagePressure = StoragePressureConfig\(enabled = true/],
    "desktop-cpp": [/config\.plugin_count = 1;/, /config\.storage_pressure_enabled = 1;/],
    flutter: [/plugins: const \[CachePluginConfig\('my-encrypt'/, /storagePressure: const StoragePressureConfig\(/],
    "react-native": [/plugins: \[\{ type: "my-encrypt", key: 42 \}\]/, /plugins: \[keepAvatars\]/, /storagePressure: \{ enabled: true/],
    ionic: [/plugins: \[\{ type: 'my-encrypt', key: 42 \}\]/, /plugins: \[keepAvatars\]/, /storagePressure: \{ enabled: true/],
  };
  for (const [platform, patterns] of Object.entries(PLUGIN_PRESSURE)) {
    const ctx = defaultCtx(platform);
    ctx.toggles = { ...ctx.toggles, cachePlugins: true, storagePressure: true };
    const { init } = generateCode(ctx as never, { verbose: false });
    const missing = patterns.filter((re) => !re.test(init));
    if (missing.length > 0) {
      console.error(`✗ plugins + pressure ${platform}: missing ${missing.join(", ")}`);
      failures++;
    } else {
      console.log(`✓ plugins + pressure ${platform}`);
    }
  }
}

// ─── Per-item option smoke: retry override / range / method / caps gating ───
//
// One shared state bundle exercised against every platform generator; each
// platform asserts what its binding supports (and that unsupported fields
// stay OUT of the snippet).

function perItemCtx(platform: string) {
  return {
    platform,
    targetPlatforms: [...DEFAULT_TARGET_PLATFORMS],
    singleSelections: {
      ...buildDefaultSingleSelections(),
      perItemHttpRetryMode: "override",
      perItemTransportRetryMode: "override",
      perItemMethod: "post",
      perItemRange: "bytes",
      perItemNaming: "uuid",
      perItemCredentials: "include",
    },
    multiSelections: { video: [] },
    toggles: {
      ...buildDefaultToggles(),
      perItemHttpRetryEnabled: true,
      perItemTransportRetryEnabled: false,
      perItemNegativeCacheBypass: false,
    },
    numbers: { ...buildDefaultNumbers(), perItemHttpMaxRetries: 5 },
    texts: { perItemBody: '{"q":1}', perItemFilename: "custom.bin", perItemVersion: "v9" },
  };
}

const PER_ITEM_EXPECT: Record<string, { has: RegExp[]; hasNot: RegExp[] }> = {
  vanilla: {
    has: [/retry: \{/, /enabled: true/, /maxRetries: 5/, /enabled: false/, /fromBytes: 0/, /method: "POST"/, /naming: "uuid"/, /filename: "custom\.bin"/],
    hasNot: [],
  },
  "react-native": {
    has: [/retry: \{/, /range: \{ fromBytes: 0/],
    hasNot: [/naming:/, /credentials:/, /filename:/, /method:/],
  },
  ionic: {
    has: [/retry: \{/, /range: \{ fromBytes: 0/],
    hasNot: [/naming:/, /credentials:/, /method:/],
  },
  flutter: {
    has: [/retry: RetryConfig\(/, /HttpRetryConfig\(/, /TransportRetryConfig\(/, /ByteRange\(fromBytes: 0/],
    hasNot: [/naming:/, /credentials:/, /filename:/],
  },
  ios: {
    has: [/retry: RetryConfig\(/, /HttpRetryConfig\(/, /range: 0\.\.<1048576/],
    hasNot: [/naming:/, /credentials:/, /filename:/],
  },
  android: {
    has: [/retry = RetryConfig\(/, /HttpRetryConfig\(/, /ByteRange\(0L, 1048576L\)/],
    hasNot: [/naming =/, /credentials =/, /filename =/],
  },
  "desktop-cpp": {
    has: [/retry_config_json/, /"maxRetries": 5/, /opts\.from_bytes = 0/, /opts\.naming = "uuid"/, /opts\.credentials = "include"/, /opts\.priority = 1/],
    hasNot: [/method/],
  },
};

for (const [platform, spec] of Object.entries(PER_ITEM_EXPECT)) {
  const code = generateCode(perItemCtx(platform) as never, { verbose: false });
  for (const re of spec.has) {
    if (!re.test(code.perItem)) {
      console.error(`✗ per-item ${platform}: missing ${re}`);
      failures++;
    }
  }
  for (const re of spec.hasNot) {
    if (re.test(code.perItem)) {
      console.error(`✗ per-item ${platform}: unsupported field leaked ${re}`);
      failures++;
    }
  }
  console.log(`✓ per-item ${platform}`);
}

// ─── React Native construction: MediaCache.create, one factory per engine ───
//
// The deprecated names are gone from the packages; this keeps generated code
// from drifting back to them.

for (const [label, targets, sel] of [
  ["all targets", ["ios", "android", "web"], {}],
  ["native only", ["ios", "android"], {}],
  ["JS engine on android", ["ios", "android"], { androidBackend: "js" }],
] as const) {
  const ctx = { ...defaultCtx("react-native"), targetPlatforms: [...targets] };
  ctx.singleSelections = { ...ctx.singleSelections, ...sel };
  for (const verbose of [false, true]) {
    const { init } = generateCode(ctx as never, { verbose });
    const problems = [
      ...(/const cache = await MediaCache\.create\(\{\n  (ios|android|web): \(\) => /.test(init) ? [] : ["no flat MediaCache.create map"]),
      ...(/createReactNativeCache|createJSBackend|createNativeBackend|MediaCacheBackend|backends:/.test(init) ? ["deprecated construction API"] : []),
      ...((targets as readonly string[]).includes("web") && !/web: \(\) => JsMediaCache\.create\(/.test(init) ? ["web entry is not JsMediaCache.create"] : []),
      ...(sel.androidBackend === "js" && !/android: \(\) => JsMediaCache\.create\(/.test(init) ? ["android JS entry is not JsMediaCache.create"] : []),
      ...(!("androidBackend" in sel) && !/android: \(\) => NativeMediaCache\.create\(/.test(init) ? ["android entry is not NativeMediaCache.create"] : []),
    ];
    for (const p of problems) {
      console.error(`✗ react-native construction (${label}${verbose ? ", verbose" : ""}): ${p}`);
      failures++;
    }
  }
  console.log(`✓ react-native construction ${label}`);
}

// ─── React Native Service Worker: the web API, and only with a web target ───

for (const [label, targets] of [
  ["with web", ["ios", "android", "web"]],
  ["native only", ["ios", "android"]],
] as const) {
  const ctx = { ...defaultCtx("react-native"), targetPlatforms: [...targets] };
  ctx.toggles = { ...ctx.toggles, serviceWorker: true };
  const withWeb = (targets as readonly string[]).includes("web");
  for (const verbose of [false, true]) {
    const { init } = generateCode(ctx as never, { verbose });
    const problems = [
      ...(/setupWebServiceWorker|isWebServiceWorkerActive/.test(init) ? ["removed React Native SW helper"] : []),
      ...(withWeb && !/import \{ registerMediaCacheSW \} from "media-cache\/sw-register";/.test(init) ? ["no media-cache/sw-register import"] : []),
      ...(withWeb && !/if \(Platform\.OS === "web"\) \{\n  await registerMediaCacheSW\(/.test(init) ? ["registration is not behind the web guard"] : []),
      ...(!withWeb && /registerMediaCacheSW/.test(init) ? ["SW registration without a web target"] : []),
    ];
    for (const p of problems) {
      console.error(`✗ react-native service worker (${label}${verbose ? ", verbose" : ""}): ${p}`);
      failures++;
    }
  }
  console.log(`✓ react-native service worker ${label}`);
}

// ─── Full-view smoke: verbose mode surfaces every option incl. defaults ─────
//
// With everything at its default, minimal mode must omit the retry /
// index-tuning blocks entirely, while the Full switch must render them
// (the entire two-lane retry surface) on EVERY platform - not just JS.

function defaultCtx(platform: string) {
  return {
    platform,
    targetPlatforms: [...DEFAULT_TARGET_PLATFORMS],
    singleSelections: buildDefaultSingleSelections(),
    multiSelections: { video: [] },
    toggles: buildDefaultToggles(),
    numbers: buildDefaultNumbers(),
    texts: {},
  };
}

// Both lanes and the shared default have to appear; which lane the generator
// prints first is presentation, not contract, so these are matched
// independently rather than as one ordered pattern.
const FULL_VIEW_RETRY: Record<string, RegExp[]> = {
  vanilla: [/retry: \{/, /http: \{/, /transport: \{/, /maxRetries: 3/, /backoffJitter/],
  "react-native": [/retry: \{/, /http: \{/, /transport: \{/, /maxRetries: 3/],
  ionic: [/retry: \{/, /http: \{/, /transport: \{/, /maxRetries: 3/],
  flutter: [/retry: RetryConfig\(/, /HttpRetryConfig\(/, /TransportRetryConfig\(/, /maxRetries: 3/],
  ios: [/retry: RetryConfig\(/, /HttpRetryConfig\(/, /TransportRetryConfig\(/, /maxRetries: 3/],
  android: [/retry = RetryConfig\(/, /HttpRetryConfig\(/, /TransportRetryConfig\(/, /maxRetries = 3/],
  "desktop-cpp": [/retry_config_json/, /"http"/, /"transport"/, /"maxRetries": 3/],
};

const FULL_VIEW_INDEX: Record<string, RegExp> = {
  vanilla: /indexPersistence: \{[\s\S]*debounceMs: 100/,
  "react-native": /indexPersistence: \{[\s\S]*debounceMs: 100/,
  ionic: /indexPersistence: \{[\s\S]*debounceMs: 100/,
  flutter: /indexPersistence: IndexPersistenceConfig\(.*debounceMs: 100/,
  ios: /indexPersistence: IndexPersistenceConfig\(.*debounceMs: 100/,
  android: /indexPersistence = IndexPersistenceConfig\(.*debounceMs = 100L/,
  "desktop-cpp": /index_tuning_json[\s\S]*"debounceMs":100/,
};

for (const platform of Object.keys(FULL_VIEW_RETRY)) {
  const minimal = generateCode(defaultCtx(platform) as never, { verbose: false });
  const full = generateCode(defaultCtx(platform) as never, { verbose: true });
  if (/retry/i.test(minimal.init)) {
    console.error(`✗ full-view ${platform}: minimal mode leaked a retry block at all-defaults`);
    failures++;
  }
  const missingRetry = FULL_VIEW_RETRY[platform].filter((re) => !re.test(full.init));
  if (missingRetry.length > 0) {
    console.error(
      `✗ full-view ${platform}: verbose init missing from the retry block: ${missingRetry.join(", ")}`,
    );
    failures++;
  }
  if (!FULL_VIEW_INDEX[platform].test(full.init)) {
    console.error(`✗ full-view ${platform}: verbose init missing the index tuning block`);
    failures++;
  }
  console.log(`✓ full-view ${platform}`);
}

// Per-item Full view: an overridden lane passes its untouched fields empty
// (the default value would pin them instead of inheriting per-field), and
// the lane left on Inherit is passed empty too.
{
  const ctx = perItemCtx("vanilla");
  ctx.singleSelections.perItemTransportRetryMode = "inherit";
  const full = generateCode(ctx as never, { verbose: true });
  for (const re of [
    /^\s+backoff: undefined, \/\/ default - inherits the cache-level value$/m,
    /maxRetries: 5/,
    /^\s+transport: undefined, \/\/ inherits the cache-level lane$/m,
  ]) {
    if (!re.test(full.perItem)) {
      console.error(`✗ per-item full-view: missing ${re}`);
      failures++;
    }
  }
  console.log(`✓ per-item full-view`);
}

// ─── State management bindings: real APIs, any framework ────────────────────
//
// Every adapter operates on the generic CacheStore, so the generated code
// must (a) create a CacheStore first, (b) call the real binding entry points
// (syncToRedux / slice-creator spread / syncToObservable), and (c) on RN use
// createBackendCacheStore from media-cache/react-native. Vuex/Pinia are
// Vue-only and must not leak to other platforms.

{
  const stateCtx = (platform: string, binding: string) => {
    const ctx = defaultCtx(platform);
    ctx.toggles.stateEnabled = true;
    ctx.singleSelections.state = binding;
    return ctx;
  };
  const STATE_EXPECT: Array<[string, string, RegExp[]]> = [
    ["react", "cache-store", [/createCacheStore\(cache\)/, /cacheStore\.subscribe\(/, /getSnapshot\(\)/]],
    ["react", "redux", [/createCacheStore\(cache\)/, /mediaCacheReducer/, /createReduxBinding\(cacheStore\)\.syncToRedux\(reduxStore\.dispatch\)/]],
    ["svelte", "zustand", [/createCacheStore\(cache\)/, /\.\.\.createZustandSlice\(cacheStore\)\(set\)/]],
    ["vanilla", "mobx", [/createMobxBinding\(cacheStore\)\.syncToObservable\(cacheState, runInAction\)/, /makeAutoObservable\(this\)/]],
    ["vue", "vuex", [/createVuexPlugin.*"media-cache\/vue"/, /plugins: \[createVuexPlugin\(cache\)\]/]],
    ["vue", "pinia", [/createPiniaCacheStore\(cache\)/, /defineStore\(cacheStoreDef\.id, cacheStoreDef\)/]],
    ["react-native", "redux", [/createBackendCacheStore/, /media-cache\/react-native/, /createReduxBinding\(cacheStore\)\.syncToRedux\(reduxStore\.dispatch\)/]],
    ["react-native", "zustand", [/createBackendCacheStore\(cache\)/, /\.\.\.createZustandSlice\(cacheStore\)\(set\)/]],
  ];
  for (const [platform, binding, patterns] of STATE_EXPECT) {
    const code = generateCode(stateCtx(platform, binding) as never, { verbose: false });
    for (const re of patterns) {
      if (!re.test(code.init)) {
        console.error(`✗ state ${platform}/${binding}: missing ${re}`);
        failures++;
      }
    }
    console.log(`✓ state ${platform}/${binding}`);
  }
  // Vue-only adapters must not leak into other platforms' output.
  const leaked = generateCode(stateCtx("react", "vuex") as never, { verbose: false });
  if (/createVuexPlugin/.test(leaked.init)) {
    console.error(`✗ state: Vuex leaked into React output`);
    failures++;
  }
  // Old, wrong call shapes must be gone.
  const legacy = generateCode(stateCtx("react", "redux") as never, { verbose: false });
  if (/createReduxBinding\(cache[,)]/.test(legacy.init)) {
    console.error(`✗ state: legacy createReduxBinding(cache, ...) shape still emitted`);
    failures++;
  }
  console.log(`✓ state gating + legacy shapes`);
}

// ─── Video shape: storage + eviction, three flat knobs on every core ────────
//
// The knobs are unset by default, and leaving a mode out is load-bearing: it
// is what lets the core promote storage to chunks when chunk eviction is
// asked for. So the generators must emit only what the user actually chose,
// and must never fill an unset mode in on their behalf.

{
  const vsCtx = (platform: string, storage: string, eviction: string) => {
    const ctx = defaultCtx(platform);
    ctx.toggles.videoShape = true;
    ctx.singleSelections.videoStorageMode = storage;
    ctx.singleSelections.videoEvictionMode = eviction;
    return ctx;
  };

  // Chunk eviction with the storage left unset - the common case. Every
  // generator emits the eviction mode and the size, and nothing for storage.
  // Trailing commas are not asserted: the generators drop one on whichever
  // field lands last in the block.
  const CHUNK_EVICTION: Record<string, RegExp[]> = {
    ios: [/videoEvictionMode: \.chunk/, /chunkSizeBytes: \d+/],
    android: [/videoEvictionMode = VideoShape\.CHUNK/, /chunkSizeBytes = \d+L/],
    "desktop-cpp": [/config\.video_eviction_mode = MC_VIDEO_SHAPE_CHUNK;/, /config\.chunk_size_bytes = \d+;/],
    flutter: [/videoEvictionMode: VideoShape\.chunk/, /chunkSizeBytes: \d+/],
    "react-native": [/videoEvictionMode: "chunk"/, /chunkSizeBytes: \d+/],
    ionic: [/videoEvictionMode: 'chunk'/, /chunkSizeBytes: \d+/],
    vanilla: [/videoEvictionMode: "chunk"/, /chunkSizeBytes: \d+/],
    react: [/videoEvictionMode: "chunk"/, /chunkSizeBytes: \d+/],
  };
  for (const [platform, patterns] of Object.entries(CHUNK_EVICTION)) {
    const code = generateCode(vsCtx(platform, "auto", "chunk") as never, { verbose: false });
    let ok = true;
    for (const re of patterns) {
      if (!re.test(code.init)) {
        console.error(`✗ video-shape ${platform}: missing ${re}`);
        failures++;
        ok = false;
      }
    }
    // An unset storage must stay unset - emitting it would defeat promotion.
    if (/^\s*(config\.video_storage_mode|videoStorageMode)\b/m.test(code.init)) {
      console.error(`✗ video-shape ${platform}: emitted a storage mode the user left unset`);
      failures++;
      ok = false;
    }
    if (ok) console.log(`✓ video-shape ${platform} (chunk eviction, storage promoted)`);
  }

  // An explicit storage choice is emitted alongside the eviction mode.
  const explicit = generateCode(vsCtx("ios", "chunk", "whole") as never, { verbose: false });
  if (!/videoStorageMode: \.chunk/.test(explicit.init) || !/videoEvictionMode: \.whole/.test(explicit.init)) {
    console.error(`✗ video-shape ios: explicit storage + whole eviction not both emitted`);
    failures++;
  } else {
    console.log(`✓ video-shape ios (explicit storage, whole eviction)`);
  }

  // Neither mode chosen: only the size is emitted, both modes stay unset.
  const sizeOnly = generateCode(vsCtx("vanilla", "auto", "auto") as never, { verbose: false });
  if (/videoStorageMode|videoEvictionMode/.test(sizeOnly.init)) {
    console.error(`✗ video-shape vanilla: emitted a mode with both left unset`);
    failures++;
  } else if (!/chunkSizeBytes: \d+/.test(sizeOnly.init)) {
    console.error(`✗ video-shape vanilla: missing chunkSizeBytes`);
    failures++;
  } else {
    console.log(`✓ video-shape vanilla (both unset, size only)`);
  }

  // The one pairing the core refuses. The generator still emits it verbatim -
  // it is what the user asked for - but the comment must say it is downgraded
  // rather than claim chunk reclaim that will not happen.
  const refused = generateCode(vsCtx("vanilla", "whole", "chunk") as never, { verbose: false });
  if (!/refused and downgraded to whole/.test(refused.init)) {
    console.error(`✗ video-shape vanilla: contradictory pairing not flagged as downgraded`);
    failures++;
  } else {
    console.log(`✓ video-shape vanilla (whole storage refuses chunk eviction)`);
  }

  // The per-stream form of the eviction mode reaches the stream() options.
  const perStream = generateCode(vsCtx("vanilla", "auto", "whole") as never, { verbose: false });
  if (!/videoEvictionMode: "whole"/.test(perStream.usage)) {
    console.error(`✗ video-shape web: eviction mode missing from stream() usage`);
    failures++;
  } else {
    console.log(`✓ video-shape web per-stream override`);
  }
}

// ─── TTL: three states, one meaning each, on every generator ────────────────
//
// A TTL is either not specified, a literal 0 ("expire immediately"), or a
// positive lifetime. The day picker can only reach the last two, so an
// "unset" switch supplies the first. Minimal mode must emit nothing at all
// for unset, and must keep 0 distinct from it - folding the two together is
// the bug this pins (0 became "never expire" on several bindings).

{
  /**
   * Drop `//` and `/* *\/` comments. Every generator explains the TTL
   * contract in prose next to the code, and "not specified" is asserted by
   * the *absence* of a TTL line - so the prose has to go first.
   */
  const stripComments = (code: string): string =>
    code.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");

  const ttlCtx = (platform: string, kind: "unset" | "immediate" | "days") => {
    const ctx = defaultCtx(platform);
    ctx.toggles.defaultTtlUnset = kind === "unset";
    ctx.toggles.perItemTtlUnset = kind === "unset";
    ctx.numbers.defaultTTL = kind === "days" ? 7 : 0;
    ctx.numbers.perItemTtl = kind === "days" ? 7 : 0;
    return ctx;
  };
  // `days` / `immediate` are matched against the init (cache config) panel,
  // `itemDays` / `itemImmediate` against the per-item panel.
  const TTL_EXPECT: Record<string, { days: RegExp; immediate: RegExp; itemDays: RegExp; itemImmediate: RegExp }> = {
    vanilla: { days: /defaultTTL: 7 \* 86_400/, immediate: /defaultTTL: 0,/, itemDays: /ttl: 7 \* 86_400/, itemImmediate: /ttl: 0,/ },
    "react-native": { days: /defaultTTL: 7 \* 86_400/, immediate: /defaultTTL: 0,/, itemDays: /ttl: 7 \* 86_400/, itemImmediate: /ttl: 0,/ },
    ionic: { days: /defaultTTL: 7 \* 86_400/, immediate: /defaultTTL: 0,/, itemDays: /ttl: 7 \* 86_400/, itemImmediate: /ttl: 0,/ },
    flutter: { days: /defaultTTL: 604800,/, immediate: /defaultTTL: 0,/, itemDays: /ttl: 604800,/, itemImmediate: /ttl: 0,/ },
    // Swift drops the trailing comma on the last argument, so the config
    // lines are matched without one.
    ios: { days: /defaultTTL: 604800\b/, immediate: /defaultTTL: 0\b/, itemDays: /ttl: 604800\b/, itemImmediate: /ttl: 0\b/ },
    android: { days: /defaultTTL = 604800L,/, immediate: /defaultTTL = 0L,/, itemDays: /ttl = 604800L,/, itemImmediate: /ttl = 0L,/ },
    "desktop-cpp": { days: /config\.default_ttl = 604800;/, immediate: /config\.default_ttl = 0;/, itemDays: /opts\.ttl = 604800;/, itemImmediate: /opts\.ttl = 0;/ },
  };
  for (const [platform, spec] of Object.entries(TTL_EXPECT)) {
    const unset = generateCode(ttlCtx(platform, "unset") as never, { verbose: false });
    if (/default_?ttl/i.test(stripComments(unset.init))) {
      console.error(`✗ ttl ${platform}: minimal mode emitted a defaultTTL while it is not specified`);
      failures++;
    }
    if (/\bttl\b/i.test(stripComments(unset.perItem))) {
      console.error(`✗ ttl ${platform}: minimal mode emitted a per-item ttl while it is not specified`);
      failures++;
    }
    const immediate = generateCode(ttlCtx(platform, "immediate") as never, { verbose: false });
    if (!spec.immediate.test(immediate.init)) {
      console.error(`✗ ttl ${platform}: a TTL of 0 did not survive into the config (${spec.immediate})`);
      failures++;
    }
    if (!spec.itemImmediate.test(immediate.perItem)) {
      console.error(`✗ ttl ${platform}: a per-item TTL of 0 did not survive (${spec.itemImmediate})`);
      failures++;
    }
    const days = generateCode(ttlCtx(platform, "days") as never, { verbose: false });
    if (!spec.days.test(days.init)) {
      console.error(`✗ ttl ${platform}: 7 days missing from the config (${spec.days})`);
      failures++;
    }
    if (!spec.itemDays.test(days.perItem)) {
      console.error(`✗ ttl ${platform}: 7 days missing from the per-item options (${spec.itemDays})`);
      failures++;
    }
    console.log(`✓ ttl ${platform}`);
  }
  // The C ABI zero-initialises, and for a TTL 0 is a real value - so the
  // generated snippet has to go through the initialisers.
  const cpp = generateCode(defaultCtx("desktop-cpp") as never, { verbose: false });
  for (const re of [/mc_config_init\(&config\)/, /mc_get_options_init\(&opts\)/]) {
    if (!re.test([cpp.init, cpp.usage, cpp.perItem].join("\n"))) {
      console.error(`✗ ttl desktop-cpp: snippet skips ${re} - zero-init would mean "expire immediately"`);
      failures++;
    }
  }
  console.log(`✓ ttl C ABI initialisers`);
}

// ─── Index sync: default-on, and each switch reaching every generator ───────
//
// Sync is the one config group here whose default is "do something" - a
// repair-only pass shortly after init. Minimal mode must therefore emit
// nothing while the switches sit at their defaults, and each flip has to reach
// the generated config. The C ABI is the interesting one: `onStartup` is
// inverted there (`sync_skip_on_startup`) so a zero-initialised struct still
// reconciles, and getting that polarity backwards would silently disable it.

{
  const syncCtx = (platform: string, over: Record<string, boolean> = {}) => {
    const ctx = defaultCtx(platform);
    Object.assign(ctx.toggles, over);
    return ctx;
  };

  const SYNC_EXPECT: Record<string, { off: RegExp; periodic: RegExp; orphans: RegExp }> = {
    vanilla: { off: /sync: \{ onStartup: false \}/, periodic: /periodic: true/, orphans: /removeOrphanedFiles: true/ },
    "react-native": { off: /sync: \{ onStartup: false \}/, periodic: /periodic: true/, orphans: /removeOrphanedFiles: true/ },
    ionic: { off: /sync: \{ onStartup: false \}/, periodic: /periodic: true/, orphans: /removeOrphanedFiles: true/ },
    flutter: { off: /sync: const SyncConfig\(onStartup: false\)/, periodic: /periodic: true/, orphans: /removeOrphanedFiles: true/ },
    ios: { off: /sync: SyncConfig\(onStartup: false\)/, periodic: /periodic: true/, orphans: /removeOrphanedFiles: true/ },
    android: { off: /sync = SyncConfig\(onStartup = false\)/, periodic: /periodic = true/, orphans: /removeOrphanedFiles = true/ },
    "desktop-cpp": { off: /config\.sync_skip_on_startup = 1;/, periodic: /config\.sync_periodic = 1;/, orphans: /config\.sync_remove_orphaned_files = 1;/ },
  };

  for (const [platform, spec] of Object.entries(SYNC_EXPECT)) {
    const bare = generateCode(syncCtx(platform) as never, { verbose: false });
    if (/\bsync[ :=]|sync_skip_on_startup|sync_periodic|sync_remove_orphaned/i.test(bare.init.replace(/\/\/.*$/gm, ""))) {
      console.error(`✗ sync ${platform}: minimal mode emitted a sync group while every switch is at its default`);
      failures++;
    }
    const off = generateCode(syncCtx(platform, { syncOnStartup: false }) as never, { verbose: false });
    if (!spec.off.test(off.init)) {
      console.error(`✗ sync ${platform}: turning the startup pass off did not reach the config (${spec.off})`);
      failures++;
    }
    const periodic = generateCode(syncCtx(platform, { syncPeriodic: true }) as never, { verbose: false });
    if (!spec.periodic.test(periodic.init)) {
      console.error(`✗ sync ${platform}: the timer switch did not reach the config (${spec.periodic})`);
      failures++;
    }
    const orphans = generateCode(syncCtx(platform, { syncRemoveOrphanedFiles: true }) as never, { verbose: false });
    if (!spec.orphans.test(orphans.init)) {
      console.error(`✗ sync ${platform}: opting into deletion did not reach the config (${spec.orphans})`);
      failures++;
    }
    console.log(`✓ sync ${platform}`);
  }

  // `intervalMs` only means anything with the timer on, so it follows
  // `periodic` rather than standing alone.
  const intervalOnly = defaultCtx("vanilla");
  intervalOnly.numbers.syncIntervalMin = 15;
  if (/intervalMs/.test(generateCode(intervalOnly as never, { verbose: false }).init)) {
    console.error(`✗ sync vanilla: an interval was emitted without the timer switch on`);
    failures++;
  }
  const withTimer = defaultCtx("vanilla");
  withTimer.toggles.syncPeriodic = true;
  withTimer.numbers.syncIntervalMin = 15;
  if (!/intervalMs: 900000/.test(generateCode(withTimer as never, { verbose: false }).init)) {
    console.error(`✗ sync vanilla: 15 min did not become intervalMs: 900000`);
    failures++;
  }
  console.log(`✓ sync interval follows the timer switch`);
}

// ─── Provider wrapping + hooks defaults ──────────────────────────────────────
//
// Frameworks with a provider always wrap the app in it (init panel), and
// hook-capable frameworks default to hook-style Usage. Flipping hooks off
// must fall back to the imperative cache.get() Handle API. The hooks picker
// is multi-select: every selected hook renders its example.

const PROVIDER_EXPECT: Record<string, { init: RegExp; usageHooksOn: RegExp }> = {
  react: { init: /<CacheProvider value=\{cache\}>/, usageHooksOn: /useCachedMedia\(/ },
  preact: { init: /<MediaCacheProvider value=\{cache\}>/, usageHooksOn: /useCachedMedia\(/ },
  vue: { init: /app\.use\(createCachePlugin\(cache\)\)/, usageHooksOn: /useCachedMedia\(/ },
  solid: { init: /<CacheProvider value=\{cache\}>/, usageHooksOn: /createCachedMedia\(/ },
  svelte: { init: /export \{ cache \};/, usageHooksOn: /createCachedMediaStore\(/ },
  angular: { init: /MEDIA_CACHE_TOKEN, useValue: cache/, usageHooksOn: /watchMedia\(/ },
  "react-native": { init: /<CacheProvider value=\{cache\}>/, usageHooksOn: /useCachedMedia\(/ },
};

for (const [platform, spec] of Object.entries(PROVIDER_EXPECT)) {
  const on = generateCode(defaultCtx(platform) as never, { verbose: false });
  if (!spec.init.test(on.init)) {
    console.error(`✗ provider ${platform}: init missing provider wiring ${spec.init}`);
    failures++;
  }
  if (!spec.usageHooksOn.test(on.usage)) {
    console.error(`✗ provider ${platform}: usage missing default hook style ${spec.usageHooksOn}`);
    failures++;
  }
  const offCtx = defaultCtx(platform);
  offCtx.toggles.hooksEnabled = false;
  const off = generateCode(offCtx as never, { verbose: false });
  if (!/cache\.get\(|MediaCacheService/.test(off.usage)) {
    console.error(`✗ provider ${platform}: hooks-off usage missing the imperative API`);
    failures++;
  }
  if (spec.usageHooksOn.test(off.usage) && platform !== "react-native") {
    console.error(`✗ provider ${platform}: hooks-off usage still renders the hook example`);
    failures++;
  }
  console.log(`✓ provider+hooks ${platform}`);
}

// Multi-select: two hooks selected -> both examples render.
{
  const ctx = defaultCtx("react");
  (ctx.multiSelections as Record<string, string[]>).hooks = ["useCachedMedia", "useCacheDownload"];
  const code = generateCode(ctx as never, { verbose: false });
  for (const re of [/useCachedMedia\(/, /useCacheDownload\(/]) {
    if (!re.test(code.usage)) {
      console.error(`✗ multi-hooks: usage missing ${re}`);
      failures++;
    }
  }
  // Imports for both hooks merge into a single line.
  if (!/import \{ [^}]*useCachedMedia[^}]*useCacheDownload[^}]* \} from "media-cache\/react";|import \{ [^}]*useCacheDownload[^}]*useCachedMedia[^}]* \} from "media-cache\/react";/.test(code.init)) {
    console.error(`✗ multi-hooks: init missing merged hook imports`);
    failures++;
  }
  console.log(`✓ multi-hooks react`);
}

// ─── Negative cache ─────────────────────────────────────────────────────────
//
// Different contract from retry, and the difference is the point: an
// all-defaults retry block is redundant (the defaults are already active), so
// minimal mode omits it. An all-defaults negative-cache block is the *entire*
// feature, so once the switch is on it has to be emitted on every platform
// even though nothing else was touched - otherwise the generated snippet
// silently leaves the feature off.

const NEGATIVE_ON: Record<string, RegExp[]> = {
  vanilla: [/negativeCache: \{/, /enabled: true/],
  "react-native": [/negativeCache: \{/, /enabled: true/],
  ionic: [/negativeCache: \{/, /enabled: true/],
  flutter: [/negativeCache: NegativeCacheConfig\(/, /enabled: true/],
  ios: [/negativeCache: NegativeCacheConfig\(/, /enabled: true/],
  android: [/negativeCache = NegativeCacheConfig\(/, /enabled = true/],
  "desktop-cpp": [/negative_cache_json/, /"enabled": true/],
};

for (const platform of Object.keys(NEGATIVE_ON)) {
  // Off is off: nothing may leak at defaults, on any platform.
  const off = generateCode(defaultCtx(platform) as never, { verbose: false });
  if (/negativeCache|negative_cache_json/.test(off.init)) {
    console.error(`✗ negative-cache ${platform}: minimal mode leaked a block while disabled`);
    failures++;
  }

  const ctx = defaultCtx(platform);
  ctx.toggles.negativeCacheEnabled = true;
  const on = generateCode(ctx as never, { verbose: false });
  const missing = NEGATIVE_ON[platform].filter((re) => !re.test(on.init));
  if (missing.length > 0) {
    console.error(
      `✗ negative-cache ${platform}: enabled but init missing: ${missing.join(", ")}`,
    );
    failures++;
  }
  // At defaults the block is just the switch - no window fields, because 0
  // means "keep the recommended per-status policy" and emitting `after: 0`
  // would mean "suppress before any failure has happened".
  if (/\bafter\b\s*[:=]\s*0|"after":\s*0/.test(on.init)) {
    console.error(`✗ negative-cache ${platform}: emitted a zero window override`);
    failures++;
  }
  console.log(`✓ negative-cache ${platform}`);
}

// Non-default knobs and the example per-status map reach the generated code.
{
  const ctx = defaultCtx("vanilla");
  ctx.toggles.negativeCacheEnabled = true;
  ctx.toggles.negativeCacheConsult = false;
  ctx.toggles.negativeCacheTransport = true;
  ctx.toggles.negativeCachePerStatusExample = true;
  ctx.numbers.negativeCacheAfter = 2;
  ctx.numbers.negativeCacheTtlSec = 120;
  const code = generateCode(ctx as never, { verbose: false });
  for (const re of [
    /consult: false/,
    /transport: true/,
    /after: 2/,
    /ttlSeconds: 120/,
    /\/\/ perStatusCode: \{/,
    /403: \{ remember: true, ttlSeconds: 60 \}/,
  ]) {
    if (!re.test(code.init)) {
      console.error(`✗ negative-cache knobs: init missing ${re}`);
      failures++;
    }
  }
  console.log(`✓ negative-cache knobs vanilla`);
}

// The C ABI takes the policy as a raw JSON string, so the example map is
// emitted for real rather than commented out - and has to stay valid JSON.
{
  const ctx = defaultCtx("desktop-cpp");
  ctx.toggles.negativeCacheEnabled = true;
  ctx.toggles.negativeCachePerStatusExample = true;
  const code = generateCode(ctx as never, { verbose: false });
  const raw = code.init.match(/negative_cache_json = R"\(([\s\S]*?)\)";/);
  if (!raw) {
    console.error(`✗ negative-cache cpp: no negative_cache_json literal`);
    failures++;
  } else {
    try {
      const parsed = JSON.parse(raw[1]);
      if (parsed.enabled !== true || !parsed.perStatusCode?.["503"]) {
        console.error(`✗ negative-cache cpp: JSON parsed but lost fields`);
        failures++;
      }
    } catch (e) {
      console.error(`✗ negative-cache cpp: emitted invalid JSON - ${(e as Error).message}`);
      failures++;
    }
  }
  console.log(`✓ negative-cache cpp JSON`);
}

// Per-item: the only per-request knob is the escape hatch that forces one
// request through an active suppression window.
{
  for (const [platform, re] of [
    ["vanilla", /negativeCache: \{ consult: false \}/],
    ["ios", /negativeCache: NegativeCacheConfig\(consult: false\)/],
    ["android", /negativeCache = NegativeCacheConfig\(consult = false\)/],
    ["flutter", /negativeCache: NegativeCacheConfig\(consult: false\)/],
    ["desktop-cpp", /negative_cache_json = R"\(\{ "consult": false \}\)"/],
  ] as const) {
    const ctx = perItemCtx(platform);
    ctx.toggles.perItemNegativeCacheBypass = true;
    const code = generateCode(ctx as never, { verbose: false });
    if (!re.test(code.perItem)) {
      console.error(`✗ negative-cache per-item ${platform}: missing ${re}`);
      failures++;
    }
  }
  console.log(`✓ negative-cache per-item`);
}

// Docs links: every control resolves to a page and heading that exist.
// Docusaurus only warns about a broken anchor, and could not see these
// anyway - the configurator builds them at runtime.
{
  const docsDir = fileURLToPath(new URL("../docs/", import.meta.url));
  const configuratorSrc = readFileSync(
    fileURLToPath(new URL("../src/components/configurator/Configurator.tsx", import.meta.url)),
    "utf8",
  );
  const anchorsByPage = new Map<string, Set<string> | null>();
  // The ids Docusaurus gives a page's headings: github-slugger over the
  // heading's text, deduplicated per page, skipping fenced code.
  const anchorsOf = (page: string): Set<string> | null => {
    if (anchorsByPage.has(page)) return anchorsByPage.get(page)!;
    const file = [".mdx", ".md"].map((ext) => `${docsDir}${page}${ext}`).find(existsSync);
    let anchors: Set<string> | null = null;
    if (file) {
      anchors = new Set();
      const slugger = new GithubSlugger();
      let fence: string | null = null;
      for (const line of readFileSync(file, "utf8").split("\n")) {
        const marker = line.match(/^\s*(```|~~~)/)?.[1];
        if (marker) fence = fence === marker ? null : (fence ?? marker);
        if (fence || marker) continue;
        const heading = line.match(/^#{2,6}\s+(.+?)\s*$/)?.[1];
        if (!heading) continue;
        const text = heading
          .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
          .replace(/<[^>]+>/g, "")
          .replace(/[`*]/g, "");
        anchors.add(slugger.slug(text));
      }
    }
    anchorsByPage.set(page, anchors);
    return anchors;
  };

  const broken: string[] = [];
  for (const [key, target] of Object.entries(DOCS_LINKS)) {
    const [page, anchor] = target.split("#");
    const anchors = anchorsOf(page);
    if (!anchors) broken.push(`${key}: no doc ${page}`);
    else if (anchor && !anchors.has(anchor)) broken.push(`${key}: no heading #${anchor} in ${page}`);
  }

  // Choice keys (`section.choice`) fall back to their section's entry, so
  // only the rest have to exist.
  const sourceKeys = [...configuratorSrc.matchAll(/\b(?:docs|fallback)="([^"]+)"|opt=\{\{ id: "([^"]+)"/g)]
    .map((m) => m[1] ?? m[2]);
  const missing = [...new Set([...controlDocsKeys(), ...sourceKeys])]
    .filter((key) => !key.includes(".") && !(key in DOCS_LINKS));

  for (const b of broken) console.error(`✗ docs link ${b}`);
  for (const key of missing) console.error(`✗ docs link: no entry for control "${key}"`);
  failures += broken.length + missing.length;
  if (broken.length + missing.length === 0) {
    console.log(`✓ docs links (${Object.keys(DOCS_LINKS).length} entries)`);
  }
}

if (failures > 0) {
  console.error(`\n${failures} failure(s)`);
  process.exit(1);
}
console.log("\nAll templates OK");
