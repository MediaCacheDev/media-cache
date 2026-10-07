/**
 * Where each configurator control is explained in the docs.
 *
 * Keys are the ids the configurator already uses: a picker section's id
 * (`storage`), one of its choices as `section.choice` (`storage.opfs`), or a
 * toggle / number / text option's id (`proactiveSweep`). Hand-built sections
 * that have no id of their own are keyed `section:<name>`. A choice without
 * an entry falls back to its section's, so a picker's options only need one
 * when the docs say something about that option in particular.
 *
 * Values are a doc path relative to the docs root, optionally with a heading
 * anchor. `scripts/smoke-templates.mts` checks every one against the
 * generated docs, since Docusaurus only warns about broken anchors and the
 * configurator decides most links at runtime anyway.
 *
 * A heading inside a `<PlatformSection>` is only rendered when the reader's
 * platform passes that section's gate, so anchor into one only from a control
 * the configurator shows on no other platforms - otherwise link the page.
 */
export const DOCS_LINKS: Record<string, string> = {
  // ── Platform & Framework ──────────────────────────────────────────
  "platformGroup:Web": "introduction#web-frameworks-js-core",
  "platformGroup:Hybrid": "introduction#hybrid-frameworks-js-core-on-web-c-core-on-native",
  "platformGroup:Native": "introduction#native-frameworks--platforms-c-core",
  platform: "getting-started/quick-start#installation",
  "section:targetPlatforms": "introduction#hybrid-frameworks-js-core-on-web-c-core-on-native",
  backend: "anatomy-of-mediacache#overview-one-core-many-front-doors",

  // ── Cache Init Options ────────────────────────────────────────────
  "section:serviceWorker": "web-serving/service-worker",
  serviceWorker: "web-serving/service-worker-do-you-need-one",

  "section:hooks": "core-concepts/hooks-and-reactivity",
  hooksEnabled: "core-concepts/hooks-and-reactivity",
  hooks: "core-concepts/hooks-and-reactivity",
  hocs: "core-concepts/hooks-and-reactivity#class-components-hoc-wrappers-with",

  "section:identity": "getting-started/configuration",
  name: "core-concepts/multi-cache#creating-multiple-caches",
  basePath: "getting-started/configuration",
  mobileLocation: "getting-started/configuration",

  urlSource: "core-concepts/signed-urls-custom-keys",
  "urlSource.direct": "core-concepts/signed-urls-custom-keys#without-a-resolver-custom-keys-only",
  "urlSource.resolver": "core-concepts/signed-urls-custom-keys#cache-level-resolver",
  layout: "storage/storage-layout-filenaming#layout-cache-level",
  defaultNaming: "storage/storage-layout-filenaming#naming-cache-level-and-per-request",

  "section:general": "getting-started/configuration",
  maxSize: "eviction-cleanup/eviction-expiry",
  maxConcurrent: "getting-started/configuration",
  defaultTTL: "core-concepts/ttl-and-cache-headers#where-a-ttl-comes-from",
  defaultTtlUnset: "core-concepts/ttl-and-cache-headers#where-a-ttl-comes-from",
  cleanupInterval: "getting-started/configuration",
  maxInMemoryBodyMb: "core-concepts/ttl-and-cache-headers#no-store-in-detail",
  perItemMaxInMemoryBodyMb: "core-concepts/ttl-and-cache-headers#no-store-in-detail",
  "section:perItemMemory": "core-concepts/ttl-and-cache-headers#no-store-in-detail",
  ignoreServerHeaders: "core-concepts/ttl-and-cache-headers#header-behavior-server-driven-mode",
  includeQueryString: "core-concepts/signed-urls-custom-keys#without-a-resolver-custom-keys-only",
  cookies: "platform-integration/networking-http-adapters#cookies-and-sessions",
  shareDartCookies: "platform-integration/networking-http-adapters#flutter-sharing-the-session-with-dart",
  cacheCredentials: "platform-integration/networking-http-adapters#cookies-and-sessions",
  staleIfError: "getting-started/configuration",

  logLevel: "core-concepts/logging-error-handling#levels",
  customLogger: "core-concepts/logging-error-handling#installing-a-sink",
  forwardTrace: "core-concepts/logging-error-handling#what-crosses-the-bridge",
  redactUrls: "core-concepts/logging-error-handling#redaction",

  "section:ttl": "core-concepts/ttl-and-cache-headers",
  "ttlMode.server-driven": "core-concepts/ttl-and-cache-headers#header-behavior-server-driven-mode",
  "ttlMode.explicit": "core-concepts/ttl-and-cache-headers#where-a-ttl-comes-from",
  "ttlMode.cache-everything": "core-concepts/ttl-and-cache-headers#where-a-ttl-comes-from",

  "section:videoStreaming": "video/video-prefetch-strategies",
  videoPrefetchSeconds: "video/video-prefetch-strategies#head-warming-prefetchstream-the-everyday-video-prefetch-verb",
  videoFetchAheadSeconds: "video/video-prefetch-strategies#controlling-when-a-stream-caches-prefetch-fetch-ahead-and-autostart",

  // JS core pickers
  state: "core-concepts/event-system#state-adapters-js",
  stateEnabled: "core-concepts/event-system#state-adapters-js",
  storage: "core-concepts/pluggable-storage-index#web-storage-adapters-comparison",
  "storage.rnfs": "storage/inserting-entries-put#bridge-free-downloads-on-react-native-js-core-downloadtostorage",
  "storage.expo-fs": "storage/inserting-entries-put#bridge-free-downloads-on-react-native-js-core-downloadtostorage",
  "storage.blob-util": "storage/inserting-entries-put#bridge-free-downloads-on-react-native-js-core-downloadtostorage",
  "storage.custom-storage": "core-concepts/pluggable-storage-index#custom-adapters",
  index: "core-concepts/pluggable-storage-index#js-index-adapters-comparison",
  "index.custom-index": "storage/metadata-index#writing-a-custom-index-adapter",
  eviction: "eviction-cleanup/eviction-expiry#built-in-eviction-policies",
  "eviction.decay": "eviction-cleanup/eviction-expiry#tuning-the-decay-policy",
  "eviction.custom-eviction": "eviction-cleanup/eviction-expiry#custom-eviction-policies",
  strategy: "core-concepts/cache-strategies",
  "strategy.stale-while-revalidate": "core-concepts/cache-strategies#reactive-stale-while-revalidate",
  "strategy.custom-strategy": "core-concepts/cache-strategies#custom-strategies",
  http: "platform-integration/networking-http-adapters",
  "http.fetch": "platform-integration/networking-http-adapters#default-fetch--headers",
  "http.axios": "platform-integration/networking-http-adapters#axios",
  "http.ky": "platform-integration/networking-http-adapters#ky",
  "http.custom-http": "platform-integration/networking-http-adapters#the-fetcher-interface",
  video: "video/hls-dash-streaming",

  "section:decay": "eviction-cleanup/eviction-expiry#tuning-the-decay-policy",
  decayHalfLife: "eviction-cleanup/eviction-expiry#tuning-the-decay-policy",
  decaySizeWeight: "eviction-cleanup/eviction-expiry#tuning-the-decay-policy",
  decayAgeWeight: "eviction-cleanup/eviction-expiry#tuning-the-decay-policy",
  "section:evictionPreview": "eviction-cleanup/eviction-playground",

  // C++ core pickers
  "native-storage": "core-concepts/pluggable-storage-index#native-c-core-backends",
  "native-storage.custom-native-storage": "storage/metadata-index#writing-a-custom-c-adapter",
  "native-index": "storage/metadata-index#native-pluggable-backends-c-swappable-storage--index",
  "native-index.sqlite-index": "storage/metadata-index#example-sqlite-backend-sqlite",
  "native-index.custom-native-index": "storage/metadata-index#writing-a-custom-c-adapter",
  "native-eviction": "eviction-cleanup/eviction-expiry#built-in-eviction-policies",
  "native-eviction.decay": "eviction-cleanup/eviction-expiry#tuning-the-decay-policy",
  "native-eviction.custom": "eviction-cleanup/eviction-expiry#custom-c-eviction-policies-ios--android",
  "native-strategy": "core-concepts/cache-strategies",
  "native-strategy.stale-while-revalidate": "core-concepts/cache-strategies#reactive-stale-while-revalidate",
  "native-strategy.custom-strategy": "core-concepts/cache-strategies#custom-c-strategies",

  // Toggle cards
  proactiveSweep: "eviction-cleanup/proactive-storage-sweep#configuration",
  sweepTarget: "eviction-cleanup/proactive-storage-sweep#configuration",
  sweepInterval: "eviction-cleanup/proactive-storage-sweep#configuration",
  idleDecay: "eviction-cleanup/idle-cache-decay#configuration",
  idleHalfLife: "eviction-cleanup/idle-cache-decay#configuration",
  idleMinBudget: "eviction-cleanup/idle-cache-decay#budget-formula",
  storagePressure: "eviction-cleanup/storage-pressure-eviction#configuration",
  pressureThresholdGb: "eviction-cleanup/storage-pressure-eviction#configuration",
  pressureTargetFreeGb: "eviction-cleanup/storage-pressure-eviction#configuration",
  pressureMinBudgetMb: "eviction-cleanup/storage-pressure-eviction#configuration",
  cachePlugins: "advanced/cache-plugins",
  videoShape: "video/chunk-level-video-eviction#configuration",
  chunkSize: "video/chunk-level-video-eviction#configuration",
  videoStorageMode: "video/chunk-level-video-eviction#resolving-the-two-modes",
  videoEvictionMode: "video/chunk-level-video-eviction#resolving-the-two-modes",
  memoryReadCache: "web-serving/in-memory-read-cache",
  memoryReadCacheMB: "web-serving/in-memory-read-cache#mind-the-memory-budget-non-sw-mode",

  // Retry
  "section:retry": "core-concepts/retry-network-reconnect#configuration-shape",
  transportRetryEnabled: "core-concepts/retry-network-reconnect#two-lane-model",
  transportWaitForReconnect: "core-concepts/retry-network-reconnect#transport-lane-decision-matrix",
  transportMaxRetries: "core-concepts/retry-network-reconnect#configuration-shape",
  transportReconnectWaitSec: "core-concepts/retry-network-reconnect#transport-lane-decision-matrix",
  httpRetryEnabled: "core-concepts/retry-network-reconnect#two-lane-model",
  httpMaxRetries: "core-concepts/retry-network-reconnect#configuration-shape",
  httpPerStatusExample: "core-concepts/retry-network-reconnect#configuration-shape",

  // Timeouts
  "section:timeouts": "core-concepts/retry-network-reconnect#timeouts",
  connectTimeoutSec: "core-concepts/retry-network-reconnect#timeouts",
  stallTimeoutSec: "core-concepts/retry-network-reconnect#timeouts",
  "section:perItemTimeouts": "core-concepts/retry-network-reconnect#timeouts",
  perItemConnectTimeoutSec: "core-concepts/retry-network-reconnect#timeouts",
  perItemStallTimeoutSec: "core-concepts/retry-network-reconnect#timeouts",
  fallbackAfterSec: "core-concepts/cache-strategies#custom-strategies",
  perItemFallbackAfterSec: "core-concepts/cache-strategies#custom-strategies",
  retryBackoff: "core-concepts/retry-network-reconnect#configuration-shape",

  // Negative cache
  "section:negativeCache": "core-concepts/negative-caching#configuration-shape",
  negativeCacheEnabled: "core-concepts/negative-caching#why-it-is-off-by-default",
  negativeCacheConsult: "core-concepts/negative-caching#rollout-mode-count-without-suppressing",
  negativeCacheRemember: "core-concepts/negative-caching#configuration-shape",
  negativeCacheHonorServerHeaders: "core-concepts/negative-caching#the-origin-gets-the-last-word",
  negativeCacheTransport: "core-concepts/negative-caching#how-it-differs-from-retry",
  negativeCacheAfter: "core-concepts/negative-caching#the-recommended-policy",
  negativeCacheTtlSec: "core-concepts/negative-caching#the-recommended-policy",
  negativeCacheMaxTtlSec: "core-concepts/negative-caching#the-recommended-policy",
  negativeCacheBackoff: "core-concepts/negative-caching#configuration-shape",
  negativeCacheMaxEntries: "core-concepts/negative-caching#configuration-shape",
  negativeCacheRetainSec: "core-concepts/negative-caching#configuration-shape",
  negativeCachePerStatusExample: "core-concepts/negative-caching#configuration-shape",

  // Index persistence, coherence & sync
  "section:indexTuning": "storage/metadata-index#index-persistence-cadence-indexpersistence",
  indexPersistenceMode: "storage/metadata-index#index-persistence-cadence-indexpersistence",
  indexDebounceMs: "storage/metadata-index#index-persistence-cadence-indexpersistence",
  indexMaxDelayMs: "storage/metadata-index#index-persistence-cadence-indexpersistence",
  indexMaxBatch: "storage/metadata-index#index-persistence-cadence-indexpersistence",
  indexFlushOnHidden: "storage/metadata-index#index-persistence-cadence-indexpersistence",
  "section:indexCoherence": "storage/metadata-index#cross-realm-coherence-indexcoherence",
  "section:indexSync": "storage/maintenance-reconciliation#sync-keeping-the-index-and-the-disk-in-agreement",
  indexReadThrough: "storage/metadata-index#cross-realm-coherence-indexcoherence",
  indexShared: "storage/metadata-index#cross-realm-coherence-indexcoherence",
  indexStaleMs: "storage/metadata-index#cross-realm-coherence-indexcoherence",
  syncOnStartup: "storage/maintenance-reconciliation#sync-keeping-the-index-and-the-disk-in-agreement",
  syncPeriodic: "storage/maintenance-reconciliation#sync-keeping-the-index-and-the-disk-in-agreement",
  syncIntervalMin: "storage/maintenance-reconciliation#sync-keeping-the-index-and-the-disk-in-agreement",
  syncRemoveOrphanedFiles: "storage/maintenance-reconciliation#sync-keeping-the-index-and-the-disk-in-agreement",

  // ── Per-Item Options ──────────────────────────────────────────────
  perItemStrategy: "getting-started/per-request-options",
  "perItemStrategy.cache-first": "core-concepts/cache-strategies",
  "perItemStrategy.network-first": "core-concepts/cache-strategies",
  "perItemStrategy.stale-while-revalidate": "core-concepts/cache-strategies#reactive-stale-while-revalidate",
  "perItemStrategy.cache-only": "core-concepts/cache-strategies",
  "perItemStrategy.network-only": "core-concepts/cache-strategies",
  "perItemStrategy.custom-strategy": "core-concepts/cache-strategies#custom-strategies",
  perItemNaming: "storage/storage-layout-filenaming#naming-cache-level-and-per-request",
  perItemPriority: "getting-started/per-request-options",
  perItemCredentials: "platform-integration/networking-http-adapters#cookies-and-sessions",
  perItemUrlSource: "core-concepts/signed-urls-custom-keys#item-level-resolver-takes-precedence",
  perItemMethod: "getting-started/per-request-options",
  perItemBody: "getting-started/per-request-options",
  perItemRange: "video/composite-entries-byte-ranges#range-option-partial-fetch-for-any-asset",
  perItemRangeFromByte: "video/composite-entries-byte-ranges#range-option-partial-fetch-for-any-asset",
  perItemRangeToByte: "video/composite-entries-byte-ranges#range-option-partial-fetch-for-any-asset",
  perItemRangeFromSec: "video/composite-entries-byte-ranges#range-option-partial-fetch-for-any-asset",
  perItemRangeToSec: "video/composite-entries-byte-ranges#range-option-partial-fetch-for-any-asset",

  "section:perItemRetry": "core-concepts/retry-network-reconnect#configuration-shape",
  perItemRetryMode: "core-concepts/retry-network-reconnect#configuration-shape",
  perItemTransportRetryEnabled: "core-concepts/retry-network-reconnect#two-lane-model",
  perItemTransportWaitForReconnect: "core-concepts/retry-network-reconnect#transport-lane-decision-matrix",
  perItemTransportMaxRetries: "core-concepts/retry-network-reconnect#configuration-shape",
  perItemTransportReconnectWaitSec: "core-concepts/retry-network-reconnect#transport-lane-decision-matrix",
  perItemHttpRetryEnabled: "core-concepts/retry-network-reconnect#two-lane-model",
  perItemHttpMaxRetries: "core-concepts/retry-network-reconnect#configuration-shape",
  perItemHttpPerStatusExample: "core-concepts/retry-network-reconnect#configuration-shape",

  "section:perItemIdentity": "getting-started/per-request-options",
  perItemCacheKey: "core-concepts/signed-urls-custom-keys#without-a-resolver-custom-keys-only",
  perItemFilename: "storage/storage-layout-filenaming#naming-cache-level-and-per-request",
  perItemTags: "core-concepts/cache-invalidation",
  perItemHeaders: "platform-integration/networking-http-adapters#dynamic-auth-headers",

  perItemTtl: "core-concepts/ttl-and-cache-headers#where-a-ttl-comes-from",
  perItemTtlUnset: "core-concepts/ttl-and-cache-headers#where-a-ttl-comes-from",
  perItemNegativeCacheBypass: "core-concepts/negative-caching#reading-and-clearing-failures",
  perItemPinned: "eviction-cleanup/pinned-entries",
  perItemPrefetch: "core-concepts/prefetching",
  perItemIgnoreHeaders: "core-concepts/ttl-and-cache-headers#header-behavior-server-driven-mode",
  perItemIncludeQueryString: "core-concepts/signed-urls-custom-keys#without-a-resolver-custom-keys-only",
};

/** The docs site's platform ids, where they differ from the configurator's. */
const DOCS_PLATFORM_IDS: Record<string, string> = {
  "desktop-cpp": "desktop",
};

/**
 * The first of `keys` that has a docs entry, as a site-relative URL. The
 * `?platform=` query selects the reader's platform on the docs site, so every
 * platform-tabbed block on the page opens on the stack they configured - and
 * platform-gated sections, which some anchors point into, are shown at all.
 *
 * The trailing slash matches the site's `trailingSlash: true`: without it the
 * host redirects, and a redirect is free to drop the query.
 */
export function docsPath(keys: Array<string | undefined>, platform?: string): string | undefined {
  const target = keys.map((k) => (k ? DOCS_LINKS[k] : undefined)).find(Boolean);
  if (!target) return undefined;
  const [page, anchor] = target.split("#");
  const query = platform ? `?platform=${DOCS_PLATFORM_IDS[platform] ?? platform}` : "";
  return `/${page}/${query}${anchor ? `#${anchor}` : ""}`;
}
