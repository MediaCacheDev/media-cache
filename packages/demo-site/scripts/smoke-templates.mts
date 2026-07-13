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
  type ConfigTemplate,
} from "../src/pages/Configurator.js";

function ctxFor(t: ConfigTemplate) {
  return {
    platform: t.platform ?? DEFAULT_PLATFORM,
    targetPlatforms: t.targetPlatforms ? [...t.targetPlatforms] : [...DEFAULT_TARGET_PLATFORMS],
    singleSelections: { ...buildDefaultSingleSelections(), ...t.singleSelections },
    multiSelections: { video: [], ...t.multiSelections },
    toggles: { ...buildDefaultToggles(), ...t.toggles },
    numbers: { ...buildDefaultNumbers(), ...t.numbers },
    texts: { ...t.texts },
  };
}

const EXPECT: Record<string, { all: RegExp[]; verboseOnly?: RegExp[] }> = {
  "cross-platform-mobile": {
    all: [
      /stale.?while.?revalidate|STALE_WHILE_REVALIDATE/i,
      /through/, // write-through index persistence
      /proactive.?sweep/i,
      /resolveSignedUrl/, // signed URLs via config-level resolver
      /user-avatars\/alice/, // usage + per-item go by stable cache key
      /prefetchSeconds[:= ]+10/,
      /fetchAheadSeconds[:= ]+5/,
      /Authorization/,
      /pinned/i,
      /defaultTTL|default_ttl/i,
    ],
  },
  "offline-first-pwa": {
    // Cache API is the default adapter, so minimal mode correctly omits
    // the storage line - only require it in verbose output.
    all: [/registerServiceWorker|serviceWorker/i, /1000 \* 1024 \* 1024|maxSizeBytes: 1000/],
    verboseOnly: [/CacheApiStorageAdapter/],
  },
  "video-streaming-web": {
    all: [/hls/i, /LRUEvictionPolicy/, /maxConcurrentDownloads: 4/, /prefetchSeconds[:= ]+5/, /fetchAheadSeconds[:= ]+15/],
  },
  "native-video-feed": {
    all: [/videoChunking|VideoChunkingConfig/, /proactiveSweep|ProactiveSweepConfig/, /1000/],
  },
  "vanilla-image-cache": {
    all: [/memoryReadCache/, /release\(\)/, /200/],
  },
};

let failures = 0;
for (const t of TEMPLATES) {
  const ctx = ctxFor(t);
  for (const verbose of [false, true]) {
    const code = generateCode(ctx as never, { verbose });
    const blob = [code.install, code.init, code.usage, code.perItem].join("\n\n");
    const spec = EXPECT[t.id];
    if (!spec) {
      console.error(`✗ ${t.id}: no expectations defined`);
      failures++;
      continue;
    }
    const patterns = verbose ? [...spec.all, ...(spec.verboseOnly ?? [])] : spec.all;
    for (const re of patterns) {
      if (!re.test(blob)) {
        console.error(`✗ ${t.id} (verbose=${verbose}): missing ${re}`);
        failures++;
      }
    }
  }
  console.log(`✓ ${t.id}`);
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
      perItemOnCancel: "keep",
      perItemRange: "bytes",
      perItemNaming: "uuid",
      perItemCredentials: "include",
    },
    multiSelections: { video: [] },
    toggles: {
      ...buildDefaultToggles(),
      perItemHttpRetryEnabled: true,
      perItemTransportRetryEnabled: false,
    },
    numbers: { ...buildDefaultNumbers(), perItemHttpMaxRetries: 5 },
    texts: { perItemBody: '{"q":1}', perItemFilename: "custom.bin", perItemVersion: "v9" },
  };
}

const PER_ITEM_EXPECT: Record<string, { has: RegExp[]; hasNot: RegExp[] }> = {
  vanilla: {
    has: [/retry: \{/, /enabled: true/, /maxRetries: 5/, /enabled: false/, /fromByte: 0/, /method: "POST"/, /onCancel: "keep"/, /naming: "uuid"/, /filename: "custom\.bin"/],
    hasNot: [],
  },
  "react-native": {
    has: [/retry: \{/, /range: \{ start: 0/],
    hasNot: [/naming:/, /credentials:/, /filename:/, /method:/, /onCancel:/],
  },
  ionic: {
    has: [/retry: \{/, /range: \{ start: 0/],
    hasNot: [/naming:/, /credentials:/, /method:/, /onCancel:/],
  },
  flutter: {
    has: [/retry: RetryConfig\(/, /HttpRetryConfig\(/, /TransportRetryConfig\(/, /ByteRange\(start: 0/],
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
    has: [/retry_config_json/, /"maxRetries": 5/, /opts\.range_start = 0/, /opts\.naming = "uuid"/, /opts\.credentials = "include"/, /opts\.priority = 1/],
    hasNot: [/method/, /onCancel/],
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

const FULL_VIEW_RETRY: Record<string, RegExp> = {
  vanilla: /retry: \{[\s\S]*http: \{[\s\S]*maxRetries: 3[\s\S]*transport: \{[\s\S]*backoffJitter/,
  "react-native": /retry: \{[\s\S]*http: \{[\s\S]*maxRetries: 3[\s\S]*transport: \{/,
  ionic: /retry: \{[\s\S]*http: \{[\s\S]*maxRetries: 3[\s\S]*transport: \{/,
  flutter: /retry: RetryConfig\([\s\S]*HttpRetryConfig\([\s\S]*maxRetries: 3[\s\S]*TransportRetryConfig\(/,
  ios: /retry: RetryConfig\([\s\S]*HttpRetryConfig\([\s\S]*maxRetries: 3[\s\S]*TransportRetryConfig\(/,
  android: /retry = RetryConfig\([\s\S]*HttpRetryConfig\([\s\S]*maxRetries = 3[\s\S]*TransportRetryConfig\(/,
  "desktop-cpp": /retry_config_json[\s\S]*"http"[\s\S]*"maxRetries": 3[\s\S]*"transport"/,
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
  if (!FULL_VIEW_RETRY[platform].test(full.init)) {
    console.error(`✗ full-view ${platform}: verbose init missing the full retry block`);
    failures++;
  }
  if (!FULL_VIEW_INDEX[platform].test(full.init)) {
    console.error(`✗ full-view ${platform}: verbose init missing the index tuning block`);
    failures++;
  }
  console.log(`✓ full-view ${platform}`);
}

// Per-item Full view: an overridden lane surfaces its untouched fields as
// commented-out rows (real code would pin the value instead of inheriting
// per-field), and the lane left on Inherit gets an explanatory hint.
{
  const ctx = perItemCtx("vanilla");
  ctx.singleSelections.perItemTransportRetryMode = "inherit";
  const full = generateCode(ctx as never, { verbose: true });
  for (const re of [
    /\/\/ backoff: "exponential", \/\/ default - inherits the cache-level value unless set/,
    /maxRetries: 5/,
    /retry\.transport - inherited/,
  ]) {
    if (!re.test(full.perItem)) {
      console.error(`✗ per-item full-view: missing ${re}`);
      failures++;
    }
  }
  console.log(`✓ per-item full-view`);
}

if (failures > 0) {
  console.error(`\n${failures} failure(s)`);
  process.exit(1);
}
console.log("\nAll templates OK");
