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

if (failures > 0) {
  console.error(`\n${failures} failure(s)`);
  process.exit(1);
}
console.log("\nAll templates OK");
