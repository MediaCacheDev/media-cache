# Pre-release Audit — Findings

Date: 2026-04-10 — last refreshed 2026-07-02.

**2026-07-02 refresh.** Sections A–Q were current through 2026-05-08 (§Q Tier 3 closed 2026-06-01). Everything landed since is summarised in the new **§R (post-Q workstreams)** at the bottom: the full video-streaming workstream (unified `cache.stream()`, composite entries / `VideoMemberStore`, native streaming parity, HLS/DASH native + hybrid-web auto-wiring), the storage-index separation (pluggable `IStorageAdapter`/`IIndexAdapter`, always-on `FilesystemStorageAdapter`, SQLite example, reconciliation hardening), storage layout + `put()`-from-path, and the cache-ownership / shared-config-parser refactor. TEST_MATRIX §7/§9/§11/§17 were updated in the same pass. The remaining release-track item is the **Stage-5 video e2e sweep**, now planned in `video-e2e-test-plan.md`.

Scope: release-readiness review of media-cache, cross-checking `README.md` + `TEST_MATRIX.md` claims against actual code and tests. Organized by severity. Every item has a file:line citation so it's actionable.

**2026-04-25 refresh.** Second-pass doc-consistency sweep against disk, triggered after the retry workstream landed (4 new RN Detox cases, 4 new Maestro flows, 4 new Flutter integration cases, +13 iOS XCTest in `RetryTests.swift`, +10 Android instrumented in `RetryInstrumentedTest.kt`, +33 C++ in `test_retry.cpp`, +13 JS in `retry.test.ts`). Findings:

- §C2 below logs the second drift. All numbers in `TEST_MATRIX.md` Test Count Summary, §P0.1, §Next Steps #24, and the closing notes are now back in sync with disk.
- Stale "❌ not tested" rows in §16 (React/RN bindings) and §17c (RN hooks) were resolved — `useCachedVideo`, `useBackendEvents`, `usePlayerAdapter` all have unit coverage in `rn-hooks.test.ts` and the native event bridge is exercised by every Detox case.
- §5 "Custom policy" row was upgraded to point at the §0 Phase G′ tester-plugin coverage on every hybrid SDK (was showing ❌ for L1 iOS / RN / Flutter / Capacitor despite the green Phase G′ work).
- §Next Steps #24/#25 reordered (24 was below 25 in source).

Genuinely open items surfaced in the same sweep (now tracked in the progress tracker below):
- ~~Multi-instance RN — no Detox test exercises two `NativeBackend`s with distinct C++ caches.~~ ✅ **C3 closed 2026-04-26.** New op `multi-instance-isolation` in `test-app-rn/src/screens/TestRunnerScreen.tsx` + Detox case in `cache-integration.test.ts` asserts distinct `cacheInstanceId`s, storage isolation, event-stream isolation, and destroy isolation across two fresh `createNativeBackend` instances.
- ~~Cross-language `EventType` integer parity — no dedicated unit test pinning the C++ enum ↔ JS const map.~~ ✅ **C4 closed 2026-04-26.** Four sibling test files lock the canonical `(name → integer)` pairs against `libmediacache/include/mediacache/event_emitter.h`: Android JVM (2), iOS XCTest (2), RN Vitest (20 via `it.each`), Flutter Dart (3). Capacitor inherits parity from MediaCacheKit.
- ~~SwiftPM public distribution (root `Package.swift`) — known gap, see §H.~~ ✅ **Closed 2026-04-30.** Root `/Package.swift` lands with `.binaryTarget(url:, checksum:)` entries for `CMediaCache` + `MediaCacheKit`, and `scripts/publish_release.sh` (wrapped by `make publish-spm VERSION=<X>`) re-templates URLs/checksums + computes them with `swift package compute-checksum` + commits + tags + pushes + creates the GitHub Release with both xcframework zips attached + smoke-tests `swift package resolve` from a throw-away consumer. SwiftPM can now ship alongside CocoaPods at v1.0.0. See §H closing note.
- ~~SW `precacheOnInstall` — keep-or-drop decision still pending.~~ ✅ **Closed 2026-04-30.** Decision: **keep as a documented Service Worker recipe**, but make it explicit that `cache.prefetch([urls])` is the recommended path for any asset that should be tracked by media-cache (eviction, tagging, integrity). `packages/media-cache/src/sw/precache.ts` JSDoc rewritten to lead with that recommendation; the example now precaches only true app-shell assets (`/`, `/index.html`, CSS/JS/icons) — not media URLs.
- ~~**Hybrid web targets — RN Web (`react-native-web`) and Capacitor / Ionic Web — never driven end-to-end in a real served browser.**~~ ✅ **Closed 2026-04-30** (C5 + C6 + C9-partial + Bonus). Playwright suites at `test-app-rn/e2e/web-runtime.spec.ts` (14 / 14) and `test-app-ionic/e2e/web-runtime.spec.ts` (13 / 13) drive the same op-id tables that Detox / Maestro use on iOS / Android, against `expo export -p web` + `npx serve` and `vite preview` respectively, wired via `make e2e-rn-web` / `make e2e-ionic-web` / `make e2e-web`. Bonus: `createReactNativeCache` API was reshaped so apps can declare per-platform backends in a single non-conditional `{ ios, android, web }` config (see §I "Bonus" below). Flutter Web stays out of scope (intentionally not shipped). C9 (`<CachedVideo>` SW range serving) is the only remaining piece — scoped to v1.1. See TEST_MATRIX §21 and §I below.

## Progress tracker (live)

| ID | Item | Status |
|---|---|---|
| A1 | `cache.prefetchVideo()` references → remove from matrix + mark as superseded | ✅ Done |
| A2 | Capacitor iOS `getEntry` registration | ✅ Done — added to `pluginMethods` in `MediaCachePlugin.swift` |
| A3 | JS integrity silent-bypass | ✅ Resolved via removal — integrity feature deleted from all layers (2026-04). See §D. |
| A4 | Kotlin/Swift bridges drop integrity `error` field | ✅ Resolved via removal — feature no longer exists. See §D. |
| A5 | `MediaCacheConfig.videoChunking` JS dead wiring | ✅ Documented as JS-ignored / native-honoured in TSDoc. Re-classified as a future JS-parity enhancement, not a release blocker. |
| A6 | Capacitor web `invalidateByTag` returns count | ✅ Done — JS core now returns `Promise<number>`; web wrapper surfaces it; +2 tests. |
| A7 | Retry `perStatusCode` / `retryOnReconnect` parity | ✅ Resolved (2026-04) — unified `RetryConfig` shape shipped at cache + item level across C++, C API (JSON), JS, Swift, Kotlin, Dart, RN, Flutter, Capacitor. Two-lane model (HTTP vs transport), granular retry events, interruptible sleeps. See §A7 below. |
| A8 | iOS `MCNativeCache` forwards `ignoreServerHeaders` | ✅ Done — added `ignoreServerHeaders:(BOOL)` parameter to `MCNativeCache` init (`MCNativeCache.h` + `MCNativeCache.mm`), set `cfg.ignoreServerHeaders = ignoreServerHeaders` before constructing `mediacache::MediaCache`, added `CacheConfig.ignoreServerHeaders` to Swift `MediaCache.swift` so the cache-level flag actually exists on iOS. Android already forwarded it (`MediaCache.kt:802`). Capacitor iOS/Android/web and Flutter iOS/Dart bridges were also audited and fixed to thread the cache-level `ignoreServerHeaders` from config JSON through to native. |
| Q4 | E2E tests for `ignoreServerHeaders` (cache-level + per-request) | ✅ Done — JS: existing `packages/media-cache/src/__tests__/ttl-resolution.test.ts` (27 tests, including no-store + per-request override). C++: 4 new GTests in `libmediacache/tests/test_media_cache.cpp` (`IgnoreServerHeadersThreading.*`) verifying `MediaCache → StrategyEngine` threading. Swift: 4 new XCTest cases in `MediaCacheKitTests/MediaCacheTests.swift` covering `CacheConfig.ignoreServerHeaders` + `GetOptions.ignoreServerHeaders` with a live HTTP fixture. Kotlin: 2 new unit tests in `MediaCacheParsingTest.kt` for `CacheConfig` + `GetOptions`. Capacitor: 3 new integration tests in `capacitor-media-cache/src/__tests__/web-integration.test.ts` covering cache-level true / default false / per-request override. Flutter: 2 new tests in `flutter_media_cache/test/media_cache_channel_test.dart` verifying the `configIgnoreServerHeaders` wire payload. |
| —  | Rename native `PrefetchStrategy` → `DownloadMode` for JS/native naming parity | ✅ Done — C++ enum (`mediacache::PrefetchStrategy` → `DownloadMode`), C API (`prefetch_strategy` → `download_mode`, `MC_PREFETCH_*` → `MC_DOWNLOAD_MODE_*`, `default_prefetch_strategy` → `default_download_mode`), Swift (`VideoPrefetchStrategy` → `VideoDownloadMode`), Kotlin (`VideoPrefetchStrategy` → `VideoDownloadMode`), Dart (`VideoPrefetchStrategy` → `VideoDownloadMode`), RN TS (`PrefetchStrategy` → `DownloadMode`), plus every bridge field/param/wire key (`prefetchStrategy` → `downloadMode`) and JSON payload key (`"prefetchStrategy"` → `"downloadMode"`) across MediaCacheKit, mediacache-android, media-cache-react-native, flutter_media_cache, cached_video_player_{android,avfoundation}, and capacitor-media-cache. Breaking change — no aliasing, pre-release cleanup. |
| B  | README video prefetch section rewrite | ✅ Done — section now describes current unified state (prefetchSeconds / downloadMode / bufferAheadMs) instead of proposing it. |
| C1 | README integrity scope claim | ✅ Done — initially downgraded to honest "Partial" wording, then superseded 2026-04 by removing the integrity feature entirely (see §D). |
| C2 | TEST_MATRIX drift (counts, ghost files, prefetchVideo) | ✅ Done — re-measured counts, annotated stale claims, superseded prefetchVideo references. **Refreshed 2026-04-25** after retry workstream drift (see §C2). |
| C3 | Multi-instance RN Detox case (two NativeBackends, independent event streams) | ✅ Test added 2026-04-26 — awaiting device run. New op `multi-instance-isolation` in `test-app-rn/src/screens/TestRunnerScreen.tsx` creates two fresh `createNativeBackend` instances and asserts (1) distinct `cacheInstanceId`s, (2) storage isolation (entry in A is invisible to B via `has` + `list`), (3) event-stream isolation (A's events do NOT leak to B and vice-versa), (4) destroy isolation (destroying A leaves B usable). Detox case wired in `cache-integration.test.ts`. Run via `make e2e-rn-android` / `make e2e-rn-ios`. |
| C4 | Cross-language `EventType` integer parity unit test | ✅ Closed (2026-04-26). Four sibling test files lock the canonical `(name → integer)` pairs down on every SDK that routes events as integers, against `libmediacache/include/mediacache/event_emitter.h`: `mediacache-android/src/test/java/com/mediacache/EventTypeMappingTest.kt` (2 cases, JVM unit), `MediaCacheKit/Tests/MediaCacheKitTests/EventTypeParityTests.swift` (2 cases, XCTest), `media-cache-react-native/src/__tests__/event-type-parity.test.ts` (20 cases, Vitest, `EVENT_TYPE_MAP` exported for the test), `flutter_media_cache/test/event_type_parity_test.dart` (3 cases, Dart unit). Capacitor inherits parity from MediaCacheKit (its TS uses string event names; integer translation happens at the iOS/Android plugin via the SDK enum). All four pass on their own runners. |
| C5 | RN Web (`react-native-web`) Playwright e2e against `expo export -p web` | ⏳ Open — surfaced in 2026-04-25 sweep. See §I + TEST_MATRIX §21c. |
| C6 | Capacitor / Ionic Web Playwright e2e against `vite preview` of `test-app-ionic` | ⏳ Open — surfaced in 2026-04-25 sweep. See §I + TEST_MATRIX §21c. |
| C7 | Direct Vitest unit suite for `media-cache-react-native/src/web-helpers.ts` (`setupWebServiceWorker`, `isWebServiceWorkerActive`) | ⏳ Open — surfaced in 2026-04-25 sweep. See §I + TEST_MATRIX §21c. |
| C8 | Capacitor Web `WebPlatformConfig.serviceWorker` wiring tests | ⏳ Open — surfaced in 2026-04-25 sweep. See §I + TEST_MATRIX §21c. |
| C9 | RN Web `<CachedVideo>` + SW range-serving Playwright cases | ⏳ Open — folds into C5 harness. See §I + TEST_MATRIX §21c. |
| C10 | RN Web + Capacitor Web eviction-under-config-shape tests (2 cases per target) | ⏳ Open — surfaced in 2026-04-25 sweep. See §I + TEST_MATRIX §21c. |
| C11 | Decision: ship a tester `media-cache-sw.ts` for `test-app-rn` Web, or document BYO-SW + leave to consumers | ⏳ Open — surfaced in 2026-04-25 sweep. See §I + TEST_MATRIX §21c. |
| C13 | `bind()` parity for hybrid SDKs (RN / Flutter / Capacitor) | ✅ Closed for RN (2026-04-26). Native Android Kotlin (`MediaCache.bind`) and iOS Swift (`MediaCache.bind(url:)`) ship a one-call SWR + auto-update primitive built on top of the `entryRevalidated` event. The hybrid SDKs deliberately *don't* ship `bind()` — instead, the `entryRevalidated` event is exposed as a first-class native bridge event (event id 16, locked by `event-type-parity` tests across Android JVM / iOS XCTest / RN Vitest / Flutter Dart) so users compose the same workflow themselves: SWR get → wait for `entryRevalidated` → cache-only get. The new RN Detox case `bind() parity: SWR get → entryRevalidated → cache-only get returns fresh bytes` (test op `bind-equivalence-via-events` in `test-app-rn/src/screens/TestRunnerScreen.tsx` + Detox case in `cache-integration.test.ts`) drives this recipe through the real RN → native bridge against the deterministic `/swr/changed` endpoint and asserts (a) the event fires at least once for the cached key, (b) the post-revalidation `cache-only` get returns *different* bytes than the cold get (proving the cache actually swapped to v2). Implementation note: `NativeBackend.on()` deliberately exposes only the 8 store-driving events; this test uses the lower-level `MediaCache` wrapper directly because `entryRevalidated` is on the full native event surface. Flutter integration_test + Capacitor Maestro analogues remain a future pass — both already have SWR 304/200 e2e cases and `entryRevalidated` parity tests, so the underlying primitives are validated; only the explicit recipe-level test is missing. |
| C14 | RN `useCachedEntry` does not subscribe to `entryRevalidated` — SWR background revalidation produces fresh bytes but the hook never re-renders | ✅ Closed (2026-04-26). `"entryRevalidated"` added to `CacheEventType` (`packages/media-cache/src/types.ts`), `ALL_EVENTS` + `MUTATION_EVENTS` (`packages/media-cache/src/state-store.ts`), `BackendEventType` (`packages/media-cache/src/react-native/backend.ts`), `BACKEND_TO_NATIVE_EVENT` (`media-cache-react-native/src/native-backend.ts`), `BACKEND_TO_CACHE_EVENT` (`packages/media-cache/src/react-native/backend-store.ts`, with handler that calls `refreshEntry(key)`), and `EVENT_MAP` (`packages/media-cache/src/react-native/js-backend.ts`). New high-level `useCachedMedia(store, url)` hook (`packages/media-cache/src/react-native/use-cached-media.ts`) stamps the URI with `#v=<stamp>` (etag → version → `size:lastAccessedAt` fallback) so `RCTImageLoader` busts its in-memory cache on every mutation. 10 Vitest cases in `__tests__/use-cached-media.test.tsx` + Detox `usecachedmedia-revalidation` case in `test-app-rn/e2e/cache-integration.test.ts` exercise the full C++ → native bridge → JS store → `src` flip path. |
| C15 | Flutter `MediaCache.watch(url): Stream<CachedMediaState>` reactive SWR helper | ✅ Closed (2026-04-26). Public method on `MediaCache` (`flutter_media_cache/lib/src/media_cache_io.dart`) backed by testable core in `lib/src/watch_stream.dart` (`buildWatchStream` takes injected `getFn` / `getEntryFn` / `eventStreamFn`). Emits initial loading → resolved (path + `${cachedBytes}:${lastAccessedAt}` version) → re-emits on every `entryRevalidated` for the matching key with `cacheOnly` re-fetch. New `CachedMediaState` type exported from `lib/src/types.dart`. 11 unit tests in `test/watch_stream_test.dart` (no FFI/channel dependency) + 3 integration_test cases in `test-app-flutter/integration_test/media_cache_test.dart` (initial emit shape, SWR 200 → flipped version against `/etag/update`, cancel stops emissions). All 57 unit tests in `flutter_media_cache` pass. |
| C16 | Capacitor `watchMedia(plugin, cacheId, url)` reactive SWR primitive (closes cross-framework parity with RN/Flutter) | ✅ Closed (2026-04-26). New `capacitor-media-cache/src/use-cached-media.ts` exports `watchMedia()` returning a framework-agnostic `MediaWatcher` (`subscribe` / `getSnapshot` / `refresh` / `destroy`) that works as a `useSyncExternalStore` source in React, a `customRef` in Vue, a `BehaviorSubject` in Angular, etc. — no framework peer-dep added. Stamps the resolved URI as `<file://…>#v=<version>` for `<img>` / `<video>` cache busting. Wires `plugin.on({eventType: 'entryRevalidated'})` (native filter) with `plugin.addListener('MediaCacheEvent', cb)` (broadcast); filters every event on `(cacheId, key, type)` to avoid cross-watcher fan-out. Revalidation re-fetches use `strategy: 'cache-only'` to read from disk without looping. `addListener('MediaCacheEvent', …)` overload added to `MediaCachePlugin` in `definitions.ts` along with new `MediaCacheEventPayload` type. 27 Vitest cases in `src/__tests__/use-cached-media.test.ts` cover initial state, version derivation (with + without entry), URI stamping (clean + with existing fragment + special chars), forwarding user options, version flip on revalidation, `cache-only` enforcement on re-fetch, ignored events (other cacheId / other key / non-revalidation type), `null` result handling, error surfacing, fallback version when `getEntry` returns null or throws, working unsubscribe, manual `refresh()`, idempotent `destroy()` detaching both the JS broadcast handler and the native filter, best-effort fallback when `plugin.on()` is unsupported, in-flight refresh coalescing, and snapshot identity stability. Maestro flow `test-app-ionic/.maestro/56-watchmedia-revalidation.yaml` drives the full path on a real iOS/Android device via the new `watchmedia-revalidation` test op in `TestRunnerPage.tsx` (primes cache → mounts watcher → triggers SWR via `/etag/update` → asserts version flipped + src flipped + `#v=` stamp present). All 97 Capacitor unit tests pass. |
| C19 | README-only doc drift (Bucket A) after the Stage-5/6 + body-methods workstreams | ✅ Closed (2026-04-29). Eight concrete corrections landed in `README.md` (148 +, 19 −, code untouched): (1) **RN §Quick Start ~771-775** — replaced "JS backend accepts the same fields plus `storage`" claim with an explicit field-name diff table (`maxCacheSize` vs `maxSizeBytes`, `defaultTtl` vs `defaultTTL`, `cleanupInterval` vs `cleanupIntervalMs`, `concurrency: { maxConcurrent }` vs `maxConcurrentDownloads`, storage-adapter-derived identity vs `name`+`location`); (2) **RN `perStatusCode` example** — corrected the inline comment to the actual RN `StatusCodeRetryConfig` shape (`enabled` / `backoffDelay` / full lane fields) instead of the web 3-field shape; (3) **Flutter quick start** — added missing `await` to `cache.get(...)` calls (returns `Future<CachedMedia?>`) and `?.src` on the nullable result; (4) **Flutter retry comment + main RetryConfig example** — switched to the actual Dart class field names (`backoffDelayMs` / `maxBackoffDelayMs` with `Ms` suffix) + corrected the `StatusCodeRetryConfig` example to `enabled` / `backoffDelayMs` / `maxRetries`; (5) **Capacitor `resolveSignedUrl` signature** — replaced `(key) => string \| { url, expiresAt }` with the actual `SignedUrlResult \| Promise<SignedUrlResult>` (Capacitor doesn't accept a plain string); (6) **Capacitor §Configuration Reference `defaultTTL` row** — corrected the unit from "ms (0 = no expiry)" to "**seconds**, omitted = honour server headers, `0` = always revalidate, `>0` = explicit"; (7) **Body-method docs** — added new "Reading cached data directly (X)" subsections for **Flutter** (`data() / text() / json() / jsonList()`), **Ionic / Capacitor** (`data() / text() / json<T>()`), **iOS / Swift** (`data() / text() / json() / json<T: Decodable>()`), **Android / Kotlin** (`data() / text() / json() / jsonArray()`) with correct return types per binding; (8) **§Retry split** — broke "TypeScript (JS / Web / RN / Capacitor)" into separate **Web/Capacitor** and **React Native** examples (because RN's expanded `StatusCodeRetryConfig` differs from the web 3-field shape) + corrected the Dart retry example to `backoffDelayMs`. C++ `result.uri` left as-is (the C++ public surface deliberately kept `uri`; only the bindings renamed `uri → src`). All remaining cross-SDK shape differences (Bucket B) are intentional API differences logged in C20 below. |
| C20 | Cross-SDK config + per-request **shape** alignment (Bucket B) | ✅ Closed (2026-04-29) — Bucket B fully landed: B1 + B2 + B3 + B4 + B5 + B6 + B7. **B1 (web `MediaCacheConfig` field renames + `ConcurrencyConfig` wrapper deletion):** `packages/media-cache/src/types.ts` — `defaultTtl → defaultTTL`, `maxCacheSize → maxSizeBytes`, `cleanupInterval → cleanupIntervalMs`, and the `ConcurrencyConfig` interface deleted entirely (its sole remaining `maxConcurrent` field promoted to a top-level `maxConcurrentDownloads: number \| null` on `MediaCacheConfig`). **Unit semantics fix:** `cleanupIntervalMs` now interpreted as milliseconds (was seconds) to match every native binding; `EvictionManager.runCleanup` no longer multiplies by 1000. Updated consumers: `media-cache.ts` (queue ctor + EvictionManager ctor + stats), `eviction.ts` (private fields + 9 sites), `strategies.ts` (`resolveTTL`), Capacitor `web.ts` (translation between native config and web `createMediaCache(...)` collapses to identity for these four fields). Test fixtures + tester apps updated: `media-cache.test.ts` (5), `ttl-resolution.test.ts` (8), `etag-revalidation.test.ts` (10), `strategies-e2e.test.ts` (1), `eviction-policy.test.ts` (4), `queue.test.ts` (4 — `concurrency: { maxConcurrent: N }` → `maxConcurrentDownloads: N`), `js-backend-integration.test.ts` (1), `sw-http-headers-ttl.spec.ts` (1), demo-site `cache.ts` + `Configurator.tsx` + `SignedUrls.tsx`, `test-app-rn/App.tsx`. README quick-start, `Full configuration surface (web)`, configuration reference table, and `Full configuration surface (React Native)` updated to reflect single canonical shape (the explicit field-name diff table from C19 is gone — both backends now share identical names for the overlap). 1335/1335 web Vitest pass, 58/58 RN Vitest pass, 106/106 Capacitor Vitest pass; web `tsc --noEmit` clean. **B2 (Swift / Kotlin TTL sentinel → nullable):** Swift `CacheConfig.defaultTTL` (`Int64 = -1` → `Int64? = nil`) and `GetOptions.ttl` (`Int64 = -1` → `Int64? = nil`) made nullable, plus every Swift convenience overload with a `ttl:` parameter (`get(_:strategy:ttl:)` × 2, `getStream(_:strategy:ttl:)`, `bind(url:strategy:ttl:onUpdate:)`, `bind(_:url:strategy:ttl:)`); same for Kotlin (`CacheConfig.defaultTTL: Long? = null`, `GetOptions.ttl: Long? = null`, `get` × 2 / `getBlocking` × 2 / `getFlow` / `bind` × 2 convenience overloads). C++ engine + `MC_TTL_UNSET (-1)` C-ABI sentinel **kept as-is** — the translation `nil/null → -1` happens at exactly two sites per binding: the cache-construction path (Swift `defaultTTL: config.defaultTTL ?? -1` in `MediaCacheKit/Sources/MediaCacheKit/MediaCache.swift`; Kotlin `config.defaultTTL ?: -1L` in `mediacache-android/.../MediaCache.kt:1036`) and the per-request `get` path (Swift `mcOpts.ttl = options.ttl ?? -1`; Kotlin `options.ttl ?: -1L`). Capacitor / Flutter / RN-native bridges' Kotlin sides updated to surface `null` (not `-1L`) when the JS / Dart caller omits the field: `media-cache-react-native/.../MediaCacheModule.kt` (config + per-request `ttl` JSON unpack), `capacitor-media-cache/android/.../MediaCachePlugin.kt` (`defaultTTL = if (config.has("defaultTTL")) config.optLong("defaultTTL") else null`); the iOS Capacitor plugin (`capacitor-media-cache/ios/Plugin/MediaCachePlugin.swift`) loses its `?? -1` fallback and now passes through `nil`. The Flutter Android plugin (`flutter_media_cache/.../FlutterMediaCachePlugin.kt`) is **left as-is** — it sits at the C-ABI boundary itself (calls JNI directly without going through the public `CacheConfig` Kotlin type), so its `?: -1L` is the C-ABI translation, not a public-API leak. Tests: `MediaCacheParsingTest.kt` switched from `assertEquals(-1L, …)` to `assertNull(…)` for both `CacheConfig.defaultTTL` defaults and `GetOptions.ttl` defaults (105/105 JVM unit tests pass); `CachePluginTests.swift`, `DemoPluginsE2ETests.swift`, `DemoEvictionPoliciesE2ETests.swift`, `PluginE2ETest.kt`, `EvictionPolicyE2ETest.kt` all swapped `defaultTTL: -1` → `defaultTTL: nil` / `defaultTTL = null`. `swift build` clean (5/5 modules); `swift test` 124/124 pass; `compileDebugKotlin` clean on `mediacache-android` core; `test-app-android` instrumented test compile clean; `test-app-rn` Android compile clean (the new core AAR consumes the existing bridge code, which is wire-compatible). Doc updates: `docs/ttl-and-cache-headers.md` SDK Mapping table now shows `null`/`nil` for Kotlin/Swift instead of `-1` (with C++ moved to a separate "internal" column documenting `MC_TTL_UNSET`); README Swift + Kotlin "Full configuration surface" examples switched to `nil` / `null`. **B3 (`StatusCodeRetryConfig` shape narrowed to 3 fields on every binding — option β / "Option A"):** RN `media-cache-react-native/src/types.ts` and Flutter `flutter_media_cache/lib/src/types.dart` `StatusCodeRetryConfig` narrowed from the wide "full mirror" surface (`enabled` / `backoff` / `backoffDelay` / `maxBackoffDelay` / `backoffJitter` / `retryOnReconnect` / `reconnectWaitMs` / `maxReconnectRetries` + `maxRetries`) down to the 3 fields the C++ engine's `StatusCodeRetryPolicy` actually consumes: `retry` / `backoffMs` / `maxRetries`. **Silent bug fix:** before B3, RN/Flutter callers could set per-status `enabled` / `backoffDelay` / `backoffJitter` / `retryOnReconnect` / etc. and the C++ JSON parser silently dropped every key except `maxRetries` (Flutter) or none (RN didn't even use the right key for `retry`) — leading to misleading type signatures and unreproducible per-status retry policies. After B3, the type system rejects those fields at compile time so the failure surfaces immediately. Wire format change: Flutter `StatusCodeRetryConfig.toJson()` now emits the engine's canonical keys `{retry, backoffMs, maxRetries}` instead of the previous `{enabled, maxRetries, backoff, backoffDelay, maxBackoffDelay, backoffJitter, retryOnReconnect, reconnectWaitMs, maxReconnectRetries}`. RN serialisation was already a `JSON.stringify(config.retry)` pass-through, so narrowing the input type was sufficient. Test fixtures + tester apps + READMEs updated: `flutter_media_cache/test/media_cache_channel_test.dart` (`backoffDelayMs: 2000` → `backoffMs: 2000` + assertion now checks the 3 canonical keys); RN `MediaCache.test.ts` already used the canonical 3-field shape; no `perStatusCode` references in any tester app. README §Retry — RN section's "expanded mirror" paragraph removed and example switched to `{ retry, backoffMs, maxRetries }`; Flutter section's example switched to `StatusCodeRetryConfig(retry: true, backoffMs: 5000, maxRetries: 10)`; full-config-surface inline comments at lines 821-826 (RN) and 1003 (Flutter) updated. C19's "(2) RN `perStatusCode` example" historical note left as-is (records what the README briefly said before B3 reversed it). The parent `RetryConfig` (HTTP-lane + transport-lane fields like `enabled` / `backoff` / `backoffJitter` / `retryOnReconnect` / `reconnectWaitMs` / `maxReconnectRetries`) is **untouched** — B3 only narrows the per-status override, not the cache-wide retry policy. Verification: 1335/1335 web Vitest pass, 58/58 RN Vitest pass, 64/64 Flutter `flutter test` pass; RN `tsc --noEmit` clean (only pre-existing `@types/react` noise from the `CachedVideo` components); Flutter `dart analyze` clean (only pre-existing warnings in `media_cache_io.dart` unrelated to B3). **B4 (`SignedUrlResolver` signature unification — option β):** every binding now accepts `SignedUrlResult` either synchronously or asynchronously; the plain-string overload is gone from web + RN, and Swift's resolver became `@Sendable (String) async throws -> SignedUrlResult` to match the JS / Dart / Capacitor runtime model. Web (`packages/media-cache/src/types.ts`) and RN (`media-cache-react-native/src/types.ts`) `SignedUrlResolver` narrowed from `Promise<string \| SignedUrlResult> \| string \| SignedUrlResult` to `Promise<SignedUrlResult> \| SignedUrlResult` (1 form, 2 timing modalities). `packages/media-cache/src/signed-url.ts::normalizeResolverResult` lost its bare-string branch — its purpose is now exclusively "fill in `expiresAt` from common signed-URL query-string formats when the resolver omitted it" (`X-Amz-Expires` / `X-Goog-Expires` / `se` / `exp`). RN's `MediaCache.ts::get()` lost its inline `normalize()` helper that wrapped bare strings into `{url}` — `await resolver(cacheKey)` now returns a typed `SignedUrlResult` directly. Swift `MediaCacheKit/Sources/MediaCacheKit/MediaCache.swift` typealias changed from `@Sendable (String) -> SignedUrlResult` to `@Sendable (String) async throws -> SignedUrlResult` (Swift implicitly upgrades sync non-throwing closures to async-throwing closure types — every existing test fixture compiles unchanged). Bridge wrapper introduced at the C-API boundary (`internal func bridgeAsyncResolver(...)`): the synchronous `MCSignedUrlResolverBlock` shape that the C++ download dispatcher invokes still exists, but inside it we spawn a `Task` that awaits the user's async resolver and signal a `DispatchSemaphore` when done — the C++ worker thread blocks for the duration. This matches the threading model every other binding uses (JS / Dart resolve in JS-land before passing the URL to native; Capacitor on web does the same; Swift now does it under the hood). Errors thrown from the resolver are surfaced to the C++ engine as an empty URL, which fails the download with the same shape an empty `SignedUrlResult` already produced. **Out of scope intentionally:** Kotlin's `fun interface SignedUrlResolver { fun resolve(key: String): SignedUrlResult }` left synchronous — the JNI bridge invokes it directly from the C++ download thread, which matches the existing C-API contract; Kotlin coroutine consumers can wrap with `runBlocking { … }` inside their resolver if they need to call `suspend` code. Flutter `Future<SignedUrlResult> Function(String)` and Capacitor `SignedUrlResult \| Promise<SignedUrlResult>` were already canonical and untouched. Test fixtures + tester apps + README updated: `packages/media-cache/src/__tests__/signed-url.test.ts` lost the "wraps string result" test and replaced the AWS auto-parse-from-string test with an auto-parse-from-`{url}` variant; `packages/media-cache/src/__tests__/media-cache.test.ts` 403-re-resolve fixture now returns `{url}` instead of bare strings; no RN unit tests, tester apps or demo-site changes needed (none returned bare strings). README full-config-surface inline comments at lines 484, 847, 1841 updated (Web/RN: `(key) => SignedUrlResult \| Promise<SignedUrlResult>`; Swift: `@Sendable (String) async throws -> SignedUrlResult`). Verification: 1334/1334 web Vitest pass (was 1335 — one test removed), 58/58 RN Vitest pass, 106/106 Capacitor Vitest pass, 124/124 Swift `swift test` pass, 64/64 Flutter `flutter test` pass, Kotlin JVM `:mediacache-android:test` BUILD SUCCESSFUL; `tsc --noEmit` clean across `packages/media-cache`, `media-cache-react-native`, `capacitor-media-cache`. **Still open:** (B5) `GetOptions` field-set parity (web has `body` / `method` / `signal` / `onCancel` / `filename` / `naming` / `version` / `priority`; native bridges expose tight, non-overlapping subsets — recommendation: add `priority` to Swift+Kotlin+Flutter, add `pinned` to Flutter); (B6) `CachedMedia.json()` return-type alignment (`Promise<T>` generic vs `JSONObject` vs `Map<String, dynamic>` vs `Any` / `Decodable` — already aligned by name in C19, just needs an inventory lock); (B7) `useCachedEntry` `StoreEntry.uri` retained the old name while `useCachedMedia` returns `{ src }` — minor RN-internal drift to resolve. Recommended next: B7 (cheap rename) → B6 (zero-effort doc lock) → B5 (the only stage with new fields to cross). |
| C18 | RN `CachedMedia.data() / .text() / .json()` body methods — native fast path with bridgeless-new-arch parity | ✅ Closed (2026-04-28). Three-tier dispatch chain in `media-cache-react-native/src/jsi-bridge.ts` (`readCachedBytes`): (1) JSI fast path (`globalThis.__mc_readBytes`) — zero-copy `ArrayBuffer` backed by an mmap'd C++ buffer; (2) native bridge fallback (`readBytes` returning base64) — TurboModule `Spec` extended with `readBytes(instanceId, key): Promise<string>` (`NativeMediaCache.ts`), iOS impl uses `cache->mapFile` + `[NSData base64EncodedStringWithOptions:0]`, Android impl uses `cache.mapFile(key).buffer` + `android.util.Base64.NO_WRAP`, JS decodes via `base64ToArrayBuffer` (`atob` fast path + pure-JS fallback); (3) `fetch(src)` last-resort for non-RN runtimes only. JSI install on iOS now covers **bridgeless new arch** via `params.jsInvoker->invokeAsync(CallFunc&&)` scheduled from `getTurboModule:` (the only mechanism that works when `RCTBridge` is nil — `RuntimeExecutor` is Android-only on `ObjCTurboModule::InitParams`); old arch + new arch with bridge keep the synchronous `installJSI()` blocking-sync method for first-call latency. Android continues to use `javaScriptContextHolder.get()` from a sync TurboModule method (works in 0.76 bridgeless via the compat shim). 27 + 11 Vitest cases (`MediaCache.test.ts`, `jsi-bridge.test.ts`) cover all three tiers, JSI-over-bridge priority, base64 round-trip, and JSI-throws propagation. 7 Detox cases in `test-app-rn/e2e/cache-integration.test.ts` exercise `.data()` / `.text()` / `.json()` end-to-end on iOS + Android: byte-identical miss-vs-hit, JSI host fn installed on `globalThis`, the strict `body methods: actually dispatch through JSI (not fetch fallback)` case (spies on `globalThis.__mc_readBytes`, makes `fetch` throw), and a `body methods: native bridge fallback path also returns correct bytes` case that removes the JSI binding and asserts the base64 path returns identical bytes. All 69 RN iOS Detox + 69 RN Android Detox cases green (`make e2e-rn-ios` 2026-04-28). |
| C17 | 17 Vitest failures across `packages/media-cache` from synthetic-fetch-error tests parking on the transport-lane retry loop (jsdom never fires `online`) | ✅ Closed (2026-04-26). Root cause: `classify(error)` in `packages/media-cache/src/retry.ts` treated *every* throw without an extractable status code as `lane: "transport"`, so `request: () => Promise.reject(new Error("Download failed"))`-style fixtures (the dominant pattern in network-failure tests) tripped the transport lane and either timed out at 5 s or asserted `resolveStatus: "resolving"` mid-loop. Fix: introduced exported `isTransportLike(error)` predicate that only classifies positively identifiable connectivity failures as transport — `NetworkTimeoutError` / `OfflineError`, `error.code` / `error.cause?.code` ∈ `{ECONNRESET, ECONNREFUSED, ECONNABORTED, ETIMEDOUT, ENOTFOUND, EAI_AGAIN, EAI_FAIL, EAI_NODATA, ENETUNREACH, ENETDOWN, EHOSTUNREACH, EHOSTDOWN, EPIPE, ECONNCLOSED, ESOCKETTIMEDOUT, EPROTO}`, `error.name === "NetworkError"` (DOMException), `TypeError` whose message matches `/failed to fetch|network ?error|load failed/i` (browser fetch transport markers), `Error` whose message matches `/network request failed/i` (RN polyfilled fetch), and any `Error.message` literally containing one of the TRANSPORT_ERRNO codes (covers `new Error("ECONNRESET")` test idioms). Anything else with no status code falls through to `lane: "http"` with `status: undefined`; under the default `maxRetries: 0` the loop exits on first attempt and the error propagates immediately (1 ms vs. ~7 s). Behaviour preserved for the Playwright transport-lane suite (`packages/media-cache/e2e/retry-reconnect.spec.ts`) and all C++ / Swift / Kotlin / Dart retry tests — those drive real `TypeError("Failed to fetch")` / `ECONNRESET` errors which still classify as transport. 20 new classifier-locking cases added to `packages/media-cache/src/__tests__/retry.test.ts` (positive: 11 transport shapes; negative: 7 application/HTTP shapes; behavioural: plain Error fails fast under default policy + transport-shaped error still parks on transport lane). Final count: 1317/1317 vitest pass (was 1280/1297) across `packages/media-cache`, `media-cache-react-native` (29/29), and `capacitor-media-cache` (97/97); suite duration 25s → 5s due to no more 7-second backoff hangs on synthetic errors. Zero new TS errors (56 pre-existing in unrelated test files preserved). |
| C12 | `CacheSweepWorker` Robolectric scheduling test | ✅ Closed (2026-04-26). New `mediacache-android/src/test/java/com/mediacache/CacheSweepWorkerSchedulingTest.kt` (8 cases) drives `CacheSweepWorker.schedule(...)` / `cancel(...)` against `WorkManagerTestInitHelper`: no-op when both sweeps disabled, single periodic enqueue when proactive enabled, single periodic enqueue when only idle decay enabled, repeat-interval picks min of two enabled sweeps, WorkManager 15-min floor honoured (no `IllegalArgumentException`), `cancel(...)` removes the per-`basePath` unique work, two distinct `basePath`s produce independent unique-work entries (cancelling A leaves B), and `ExistingPeriodicWorkPolicy.UPDATE` keeps a single entry on re-`schedule(...)`. Run via `./gradlew :mediacache-android:testDebugUnitTest --tests "com.mediacache.CacheSweepWorkerSchedulingTest"`. |
| E  | Dead/unwired config fields (`maxConcurrentPerHost`, `maxBandwidth`, JS `retryOnReconnect`) | ✅ Resolved (2026-04-26). `maxConcurrentPerHost` and `maxBandwidth` **removed entirely** from `ConcurrencyConfig` — the former is HTTP/2's job (one connection per host, multiplexed), the latter belongs at the HTTP-client layer (custom `PlatformHttp` / custom `request`), not in a cache. `verifyIntegrity` had already been removed alongside the integrity surface (§D). JS `retryOnReconnect` is fully wired end-to-end via the unified `RetryConfig` (see A7). Same sweep also dropped the dead-end `maxConcurrentDownloads = 6` default in favour of "0 / -1 = unlimited (caps internally at 64 worker threads); positive int = strict cap" — see §J. |
| —  | Publish-path parity (Android AAR → `mavenLocal` / Maven Central; iOS XCFramework → local CocoaPods spec repo / CocoaPods trunk) | ✅ Done — `make build-aar` + `make build-xcframework` produce the exact artifacts that will be published, and every tester app now resolves them from the per-user local registry (no symlinks, no vendored source). Dev ↔ prod flow is 1:1. See README §Packaging & Distribution. |
| —  | Tester-app e2e on all 5 apps × iOS + Android (plugin system) | ✅ Done — `make e2e-ios` (all 5) + `make e2e-android` (all 5) green. Ionic iOS needed a `MainViewController` subclass of `CAPBridgeViewController` to register the tester-only `DemoPluginCountersPlugin` programmatically (local Podfile pod → not in `packageClassList` → bridge doesn't auto-register). Pattern now documented in README §Installing Cache Plugins. |
| —  | SW `precacheOnInstall` | ✅ **Closed 2026-04-30** — kept; `precache.ts` JSDoc rewritten to position it as a textbook SW app-shell recipe and explicitly recommend `cache.prefetch([urls])` for media-cache-tracked assets. |
| —  | SwiftPM public distribution (`Package.swift` at repo root + GitHub Releases) | ✅ **Closed 2026-04-30** — root `/Package.swift` shipped with `.binaryTarget(url:, checksum:)` entries; `scripts/publish_release.sh` + `make publish-spm VERSION=<X>` automates the full release flow (rebuild xcframeworks → `swift package compute-checksum` → template `Package.swift` → commit → tag → push → `gh release create` → smoke-test `swift package resolve` from a throw-away consumer). See §H closing note. |
| —  | CocoaPods Trunk + Maven Central + npm public distribution scripts | ✅ **Closed 2026-04-30** — completes the end-to-end publish pipeline alongside SwiftPM. Single-source version bumper `scripts/bump_versions.sh <semver>` writes the new SemVer into ~10 files (Package.swift, 3 podspecs, mediacache-android/build.gradle, flutter_media_cache/pubspec.yaml, 3 package.jsons, Makefile constants), with `--check` / `--dry-run` modes. **CocoaPods (`scripts/publish_pods.sh`):** generates trunk-shape `dist/podspecs/{CMediaCache,MediaCacheKit}.podspec` from a template (binary `s.vendored_frameworks` + `:http => 'https://github.com/.../v<X>/<artifact>.xcframework.zip'`); pushes the 5 podspecs (`CMediaCache` → `MediaCacheKit` → `media-cache-react-native` / `CapacitorMediaCache` / `flutter_media_cache`) in dep order with retry/backoff for Trunk's 30–120 s index propagation. **Maven Central (`scripts/publish_maven.sh`):** wraps `./gradlew :mediacache-android:publishAndReleaseToMavenCentral` via the `com.vanniktech.maven.publish` plugin (added to `mediacache-android/build.gradle` alongside the existing `mavenLocal()` flow — both targets share the same artifact set). Plugin handles GPG signing + sources jar + javadoc jar + Sonatype Central Portal API two-phase stage→release + index polling. Reads credentials from `ORG_GRADLE_PROJECT_*` env vars (Sonatype user tokens + in-memory armored GPG key — full one-time-setup walkthrough in the script's docstring). **npm (`scripts/publish_npm.sh`):** publishes `media-cache` first (peerDep target), polls npm index, then `media-cache-react-native` + `capacitor-media-cache`. Idempotent — re-publishing an existing version is silently treated as success for partial-failure recovery. Umbrella `make publish VERSION=<X>` orchestrates SwiftPM → CocoaPods → Maven → npm in that exact order (npm last because hybrid SDK postinstalls reach for native artifacts; if npm goes first, an over-eager consumer `npm install` 404s on `pod install` / Gradle sync). Per-registry targets `make publish-{spm,pods,maven,npm}` for partial republishes. |
| —  | Same-version republish in local-mirror flow | ✅ **Closed 2026-04-30** — addresses dev feedback that local-mirror publishes were treating same-version re-runs as no-ops, forcing a version bump for every code edit. Both `publish_local_npm.sh` and `publish_local_pub.sh` now default to **force mode** (`--no-force` to opt out): wipe the existing version in the local registry, then publish fresh. **npm side:** runs `npm unpublish <pkg>@<ver> --force --registry=http://localhost:4873` per package before delegating to publish_npm.sh — Verdaccio's `unpublish: $all` config (set in tools/verdaccio.config.yaml) grants anonymous unpublish so this works without auth. 404s on first publish are silently swallowed. **Flutter side:** stop unpub → drop MongoDB `dart_pub.packages` collection via `mongosh` → wipe `.local-registries/unpub/unpub-packages/` tarball dir → restart unpub → publish fresh. Falls back to legacy `mongo` shell if mongosh is missing; warns clearly if neither is installed (`brew install mongosh`). The unpub daemon was also fixed in this session: my initial implementation passed `--database filesystem://...` which unpub doesn't actually accept — its `--database` flag takes a MongoDB URI only. unpub stores **tarballs on the filesystem** but **metadata in MongoDB** (no built-in filesystem-only metadata mode). `unpub_daemon.sh` now explicitly probes MongoDB on `localhost:27017` (via `nc -z` or `/dev/tcp` fallback) before starting, surfaces a clear error with the `brew install mongodb-community` instructions if it's not running, and `cd`s into the storage dir before launching unpub so tarballs land in our gitignored location. New `make mongo-status` and `scripts/unpub_daemon.sh check-mongo` for verifying the MongoDB requirement. README §Local publish updated with a "Same-version republish — the dev-loop reality" subsection laying out exactly what force mode does for each of the 5 ecosystems. `clean-local-registries` extended to also drop the MongoDB collection (was previously leaving stale package metadata behind even after wiping the tarball dir). |
| —  | unpub Google-OAuth bypass for fully-offline local pub publish | ✅ **Closed 2026-04-30** — final blocker on `make publish-local-pub` was unpub's bundled `bin/unpub.dart` calling `oauth2.googleapis.com/tokeninfo` to validate every upload's bearer token. With our dummy local token (registered into the user's `pub-tokens.json` so `dart pub publish` even sends an Authorization header), Google rejects validation → unpub returns the upload finalizer's `?error=DetailedApiRequestError(status: 400)` redirect → `dart pub publish flutter_media_cache@1.0.0 failed`. Fully offline operation was impossible without code changes. **Fix:** new `tools/unpub_local/` Dart project — a 30-line wrapper around `unpub.App` that passes `overrideUploaderEmail: 'local-dev@unpub-local'`. unpub's `App._getUploaderEmail` short-circuits when that field is non-null (see `unpub-2.1.0/lib/src/app.dart:97`), bypassing the Google call entirely. No fork, no patched pub-cache. Also exposes `--packages-dir` (the bundled CLI infers it from cwd; the wrapper takes it as a flag for cleaner daemon spawning). `unpub_daemon.sh` now invokes `dart run` from `tools/unpub_local/` instead of `~/.pub-cache/bin/unpub`; `ensure_unpub_local_ready()` runs `dart pub get` once on first start. README §Local publish updated with a "Why a wrapper around unpub?" callout. End-to-end verified: all 4 Flutter packages (`flutter_media_cache@1.0.0`, `cached_video_player_{android,avfoundation}@0.1.0`, `flutter_cached_video_player@2.0.0`) publish cleanly to `localhost:4000` with no network egress to googleapis. |
| —  | `versions.env` source-of-truth + local registries (Verdaccio + unpub) + pub.dev + Flutter video-player publish | ✅ **Closed 2026-04-30** — refactored the entire versioning + publish model after dev feedback. **Versioning model (`/versions.env`):** committed env-var file at repo root holding 8 per-package version pins (`MEDIA_CACHE_JS_VERSION`, `_RN_VERSION`, `_CAPACITOR_VERSION`, `_NATIVE_VERSION`, `_FLUTTER_VERSION`, `_VIDEO_PLAYER_VERSION`, `_VIDEO_PLAYER_ANDROID_VERSION`, `_VIDEO_PLAYER_AVFOUNDATION_VERSION`). The dev decides per-package bumps by editing this file; `make bump-versions` propagates to derived files (no positional VERSION arg anywhere — versions live only in `versions.env`). All 5 publish scripts refactored to source `versions.env` and pick the right version per package. **Local registries (mirrors public publish 1:1):** `make publish-local` umbrella + 5 per-registry targets — `publish-local-npm` (Verdaccio @ localhost:4873), `publish-local-pub` (unpub @ localhost:4000), `publish-local-maven` (alias to `build-aar` → `~/.m2/repository`), `publish-local-pods` (alias to `build-xcframework` → `~/.cocoapods/repos/media-cache-local`), `publish-local-spm` (no-op — `MediaCacheKit/Package.swift` already references in-repo `dist/`). New scripts: `tools/verdaccio.config.yaml` (committed), `scripts/{verdaccio,unpub}_daemon.sh` (lifecycle: start/stop/status/restart/logs/ensure), `scripts/publish_local_{npm,pub}.sh` (thin wrappers that ensure-daemon then delegate to the public publish script with a `--registry` / `--hosted-url` redirect — same code path covers both flows). Daemon controls exposed as Make targets: `make verdaccio-{start,stop,status,restart,logs}` + same for unpub. `make clean-local-registries` resets state. **Test apps switched to local-by-name installs:** `test-app-rn/package.json` + `test-app-ionic/package.json` reference packages by name+range (`"media-cache": "^1.0.0"`) instead of relative tarball paths; new `.npmrc` files in both apps point at Verdaccio (which proxies to npmjs.org for upstream packages, so public deps still resolve). `test-app-flutter/pubspec.yaml` and `flutter_cached_video_player/pubspec.yaml` (inter-package deps) switched from `path: ../...` to plain version constraints — `make install-test-app-flutter` runs `flutter pub get` with `PUB_HOSTED_URL=http://localhost:4000` to redirect resolution to unpub. **Public Flutter publish (`scripts/publish_pub.sh`):** new — publishes 4 Flutter packages in federated-plugin dep order (`flutter_media_cache` → `cached_video_player_{android,avfoundation}` → `flutter_cached_video_player`) via `dart pub publish`; reused for local-pub by setting `PUB_HOSTED_URL`. Wait-for-pub-index polling between dependent publishes. **bump_versions.sh extended:** now also writes the 4 Dart pubspecs (the 3 video-player packages + `flutter_media_cache`). **Source-form podspecs fixed:** `media-cache-react-native.podspec` and `CapacitorMediaCache.podspec` `:tag =>` switched from `s.version` to `"v#{s.version}"` to match every git release tag (`v$NATIVE_VERSION`). `flutter_media_cache.podspec` removed from CocoaPods Trunk push list — Flutter plugin podspecs ship inside the pub.dev package and are consumed via Flutter's plugin embedding mechanism, not CocoaPods directly (same pattern as `flutter_video_player`). **Umbrella `make publish` extended:** now sequences SwiftPM → CocoaPods → Maven → npm → pub.dev. README §Packaging & Distribution rewritten with separate "Versioning model", "Cutting a public release", "Local publish" subsections + per-script descriptions for `publish_pub.sh`. |

---

## A. Release-blockers (fix before ship)

### A1. `cache.prefetchVideo()` does not exist — only documented ✅ RESOLVED

The API was referenced in `TEST_MATRIX.md` as if it were a real main-thread method, but no implementation existed.

**Resolution:** TEST_MATRIX now contains a leading audit callout, §Next Steps #17 notes the supersession, and the SW-design-doc snippet explicitly labels the `cache.prefetchVideo()` line as historical design intent with a pointer to the replacement (`cache.prefetch([url])` + `VideoSessionConfig.prefetchSeconds`). README video-prefetch section rewritten around the shipped unified model.

### A2. Capacitor iOS: `getEntry` is implemented but not registered ✅ RESOLVED

`MediaCachePlugin.swift` was missing `getEntry` from its `CAPBridgedPlugin.pluginMethods` array, so the `@objc func getEntry` implementation was unreachable from the JS bridge. The legacy Obj-C `MediaCachePlugin.m` did register it via `CAP_PLUGIN_METHOD`, but modern Capacitor (v6+) uses the Swift list exclusively when `CAPBridgedPlugin` is adopted.

**Resolution:** Added `CAPPluginMethod(name: "getEntry", returnType: CAPPluginReturnPromise)` to `pluginMethods` in `capacitor-media-cache/ios/Plugin/MediaCachePlugin.swift`. No other changes needed — the Swift function body was correct.

### A3 / A4. Integrity feature — resolved via removal (2026-04)

Both A3 (JS silent-skip) and A4 (native bridges drop the `error` field) have been resolved by **removing the entire integrity feature** from every layer. Reasoning and full removal scope are in §D.

Summary of the delete:

- **C++:** `libmediacache/src/integrity.cpp`, `include/mediacache/integrity.h`, `tests/test_integrity.cpp` deleted (13 GTests gone). `GetOptions::integrity`, `CachedMedia::integrity`, `StreamingConfig::integrity`, `mc_get_options_t.integrity` removed. Call-site in `strategy_engine.cpp:708` removed. CMake updated.
- **JS:** `verifyIntegritySRI` removed from `strategies.ts`; `IntegrityMismatchError` removed from `errors.ts` + `index.ts`; `CacheEntry.integrity`, `MediaCacheConfig.verifyIntegrity`, `CacheRequestOptions.integrity` / `verifyIntegrity` removed from `types.ts`. 1270/1270 tests still pass.
- **Native bindings:** `integrity` field stripped from all Swift/Kotlin/Dart/TypeScript option types, JNI signature, C API header (`CMediaCache.h`), FFI struct (`McGetOptions`), method-channel payloads, and all RN / Capacitor / Flutter plugin bridges.
- **Vendored mirrors:** `MediaCacheKit/libmediacache/`, `media-cache-react-native/ios/vendor/` synced via `scripts/sync_libmediacache.sh`. Dead header copies deleted.

Users who need content verification now implement it via the **plugin system** (`cacheWillWrite` / `cacheWillRead` hooks — Phase C-F of the 2026-04 native plugin port) or via an app-side hash check after `get()`. For "has the server's copy changed?", ETag + `stale-while-revalidate` remains fully supported.

### A5. `MediaCacheConfig.videoChunking` is JS dead code ✅ RESOLVED (via documentation)

JS-side non-wiring is now clearly called out in the public type's TSDoc (`packages/media-cache/src/types.ts`). The field is kept in the JS `MediaCacheConfig` because Flutter/Capacitor/RN forward it to native, so removing it would break hybrid SDK configs. Re-classified as a future JS-parity enhancement (wire into `EvictionManager`), not a release blocker.

### A6. `invalidateByTag` on Capacitor web always reports `count: 0` ✅ RESOLVED

**Resolution:** JS core `invalidateByTag` now returns `Promise<number>` (the count of entries invalidated) instead of `Promise<void>`. `capacitor-media-cache/src/web.ts` now forwards that count to JS callers. iOS + Android native already returned real counts, so all platforms are now consistent. Test coverage added: +2 assertions in `packages/media-cache/src/__tests__/media-cache.test.ts` (non-zero count on match, zero count on no-match).

### A7. Retry config: unified across every layer ✅ RESOLVED (2026-04)

Retry is now a single `RetryConfig` shape shared by the cache (`CacheConfig.retry`) and every individual `get()` call (`GetOptions.retry`). Item-level overrides shallow-merge onto the cache-level default, so omitted fields inherit. The same fields appear in every SDK (JS / Swift / Kotlin / Dart / RN / Flutter / Capacitor) with the same JSON on the wire.

**Two-lane model.** Retry is split into two independent lanes so HTTP errors and offline phones don't share a counter:

- **HTTP lane** — non-zero status (5xx, 429, etc.). Default `maxRetries: 0` (no blind retry), opt-in via `enabled` / `maxRetries` / `perStatusCode`.
- **Transport lane** — status 0 (DNS / timeout / offline). Default `retryOnReconnect: true`, `reconnectWaitMs: -1` (unbounded patience for an `online` event), `maxReconnectRetries: 3` (bounded total retries — `-1` = unbounded, `0` = off). Downloads pause while offline and resume the instant the network comes back, but a persistently failing transport (CORS refused, dead host) can't spin an unbounded retry loop.

Both lanes share `backoff`, `backoffDelay`, `maxBackoffDelay`, `backoffJitter` (default `0.2`).

**Bridge plumbing.**
- C ABI now carries retry as a single JSON string (`mc_config_t::retry_config_json`, `mc_get_options_t::retry_config_json`) decoded by the shared helper `mediacache::parseRetryPolicyJson` (`libmediacache/include/mediacache/retry_policy_json.h`). Native bridges (Objective-C++, JNI, Flutter iOS/Android, RN iOS/Android, Capacitor iOS/Android) all use the same helper, so adding fields is O(1): land them in `RetryPolicy` + schema, every SDK inherits.
- `DownloadManager` now emits `RetryEvent` kinds (`scheduled`, `reconnectWaiting`, `reconnectResumed`, `reconnectTimeout`, `exhausted`). JS exposes them through `RetryEventCallback`; native via `DownloadManager::setRetryEventCallback`.
- Backoff sleeps and reconnect waits run on a shared condition variable — `cancel()` / `stop()` / `AbortSignal` wake everything immediately.

**Tests.**
- C++: new cases in `libmediacache/tests/test_retry.cpp` — `DefaultHttpLane_NoRetriesOn500`, `PerRequestRetryOverride_WinsOverCacheDefault`, `RetryEvents_EmitScheduledAndExhausted`, `TransportLane_ReconnectWaitsAndResumes`, `TransportLane_ReconnectTimeout`, `CancelDuringBackoff_StopsFurtherAttempts`, `WaitForOnline_Unbounded`.
- JS: full rewrite of `packages/media-cache/src/__tests__/retry.test.ts` (26 tests, all pass) covering the new `resolveRetryOptions` semantics, event emission, two-lane behaviour, signal merging.
- Kotlin: `MediaCacheParsingTest.RetryConfig fromJsonString round-trip`, `_returns null for empty or invalid input`, `_ignores unknown fields`, plus the pre-existing `serialises only set fields`.
- Flutter: `flutter_media_cache/test/media_cache_channel_test.dart` asserts `retryConfigJson` is generated for both `init()` and `get()`.
- RN: `media-cache-react-native/src/__tests__/MediaCache.test.ts` asserts `serializeConfig` emits the full JSON payload.
- Capacitor: new test cases in `capacitor-media-cache/src/__tests__/index-proxy.test.ts` verify the full `RetryConfig` (both lanes + `perStatusCode`) forwards unchanged through the proxy for both `create()` and `get()`.
- iOS XCTest: `MediaCacheKit/Tests/MediaCacheKitTests/RetryTests.swift` (10 cases) covers `RetryConfig.toJsonString` shape + the full Swift → C-API → C++ HTTP-lane path against a `NWListener`-backed embedded server (success-on-3rd, default-no-retry, exhausted, `perStatusCode` opens 429, per-request override, per-request `enabled:false`, non-retriable 4xx).
- Android instrumented: `mediacache-android/src/androidTest/.../RetryInstrumentedTest.kt` (7 cases) mirrors the iOS suite through `MediaCache.getBlocking` against `MockWebServer`.
- Web e2e (Playwright): `packages/media-cache/e2e/retry.spec.ts` (6 HTTP-lane cases) + `retry-reconnect.spec.ts` (4 transport-lane cases via `context.setOffline()`); the latter surfaced and fixed a real `onCallerAbort` bug where AbortSignal during a pending reconnect-wait failed to propagate `queueHandle.cancel()`.
- React Native Detox: `test-app-rn/e2e/cache-integration.test.ts` adds 4 HTTP-lane cases driving the real bridge → native → C++ stack against the deterministic `/retry/flaky` and `/retry/always-fail` endpoints in `test-server/index.js`. Green on both iOS (`make e2e-rn-ios`) and Android.
- Flutter integration_test: `test-app-flutter/integration_test/media_cache_test.dart` adds a "Retry (HTTP lane)" group with the same 4 cases. Each test resets the per-id counter via `POST /retry/reset` then exercises flaky/always-fail. Green via `make e2e-flutter-android`.
- Ionic Maestro: `test-app-ionic/.maestro/52-retry-http-recovers.yaml` through `55-retry-exhausted.yaml` (registered in `test-app-ionic/src/pages/TestRunnerPage.tsx`) cover the same 4 cases through the Capacitor plugin. Green on both iOS and Android emulators.

**Note on packing during this work.** Rolling these changes through the hybrid SDKs surfaced a few stale-`node_modules` traps: the `media-cache-react-native` and `capacitor-media-cache` tarballs in the test apps' `node_modules` have to be re-packed (`make pack-rn` / `make pack-capacitor`) and reinstalled after every SDK type-surface change, otherwise the tester apps compile against the *old* `RetryConfig` shape and silently drop the field. The Makefile targets do this automatically; manual workflows should follow the same pattern.

**Note on RN Android Metro requirement (false-positive crash).** During this round the RN Android Detox suite intermittently reported an "eviction test crash" via `device.openURL` throwing `Attempt to invoke virtual method 'java.lang.Class java.lang.Object.getClass()' on a null object reference`. Logcat showed the real failure was `RuntimeException: Unable to load script` from `Failed to connect to /10.0.2.2:8081` — i.e. Metro wasn't reachable from the emulator, so the RN context never built and Detox crashed when it tried to drive a non-existent context. **Mitigation:** ensure `npm start` is running and `adb reverse tcp:8081 tcp:8081` is active before launching `npx detox test -c android.emu.debug`. Once Metro is reachable, all 58 Detox tests (incl. eviction + 4 retry cases) pass cleanly. No bug in cache or eviction logic.

**Backward compatibility dropped.** Scalar fields (`retryEnabled`, `retryMaxRetries`, `retryBackoff`, `retryBackoffDelayMs`, `retryOnReconnect`) were removed from `MediaCacheConfig`, Capacitor `CacheConfigBase`, RN `NativeCreateConfig`, Flutter `CacheConfig`, Kotlin `CacheConfig`, Swift `CacheConfig`. Callers migrate to `retry: RetryConfig`.

### A8. iOS `MCNativeCache` never forwards `ignoreServerHeaders` ✅ RESOLVED

`MediaCacheKit/Sources/CMediaCache/MCNativeCache.mm` previously built `mediacache::MediaCacheConfig` without assigning `ignoreServerHeaders`. Android JNI did (`MediaCache.kt:797–802`). Net: cache-level `ignoreServerHeaders` only worked on Android. Swift `CacheConfig` also had no cache-level field, only per-request `GetOptions.ignoreServerHeaders`.

**Resolution:** Added `ignoreServerHeaders:(BOOL)` parameter to `-[MCNativeCache initWithBasePath:...]` (`MCNativeCache.h` + `MCNativeCache.mm`) and assign `cfg.ignoreServerHeaders = ignoreServerHeaders` before constructing the C++ `MediaCache`. Added the missing `CacheConfig.ignoreServerHeaders` property + initializer default to `MediaCacheKit/.../MediaCache.swift`, so the cache-level flag now exists on iOS. Capacitor iOS/Android/web and Flutter iOS/Dart bridges were also audited and fixed to thread the cache-level flag from config JSON through to native. E2E tests added across JS, C++, Swift, Kotlin, Capacitor, and Flutter (see §G "Tests added").

---

## B. Prefetch/download-mode — reality vs README

The README's "Tracked Gaps → Video prefetch unification" at **line 4594** describes a pre-unification world; much of the unification has **already shipped** but the README never got updated.

| Concept | README claim | Actual state |
|---|---|---|
| `cache.prefetch(urls[])` | Exists | ✅ Exists: `media-cache.ts:320–333` → parallel `get()` at low priority, goes through strategy engine. C++ equivalent `strategy_engine.cpp:741–751` uses a different code path (direct `downloads_.enqueue`, bypasses `get()`/strategy). **No JS unit test** exists for it. |
| `cache.prefetchVideo(url)` | Documented in matrix | ❌ **Does not exist** (see A1). |
| `prefetchSeconds` / `prefetchBytes` (per session & cache) | — | ✅ Wired end-to-end: `types.ts:178–195`, `mse-session.ts:239–247`, C API `mediacache.h:67–71, 140–145`. Tested (`prefetch-seconds.test.ts`). |
| `downloadMode: "progressive" \| "full"` | README **4603** says "JS has no equivalent" | ❌ **README is stale** — JS has it: `types.ts:193–194`, `mse-session.ts:247–248, 797+`. |
| `bufferAheadMs` (cache-level) | README **4602** says "NOT wired through VideoSessionConfig → MSE path" | ❌ **README is partly stale** — cache-level `videoPrefetch.bufferAheadMs` **is** wired to MSE as `prefetchWindowMs` (`mse-session.ts:246–271`). What's missing is a **per-session** `bufferAheadMs` on `VideoSessionConfig` (lines 21–66 — the field doesn't exist there). |
| `WINDOW_DURATION_MS` / `BUFFER_AHEAD_SEC` | README acknowledges inconsistency | ⚠️ Still inconsistent: Android hardcodes `30_000` ms (`CacheDataSource.kt:315`), JS MSE has internal `BUFFER_AHEAD_SEC = 15` (`mse-session.ts:332,538–542`). |
| `AdaptivePrefetchConfig` (C++) | README **4601** calls it "orphaned" | ✅ **Removed** — `libmediacache/include/mediacache/adaptive_prefetch.h` + `src/adaptive_prefetch.cpp` deleted (plus `MediaCacheKit` and `media-cache-react-native/ios/vendor` copies); removed from `libmediacache/CMakeLists.txt:41` and `mediacache-android/CMakeLists.txt:35`. The shipped implementation uses `StreamingSession` + `resolvePrefetchSecondsToBytes` + `mc_session_prefetch_seconds`; the adaptive class duplicated those ideas but was never instantiated. |
| `HLS/DASH prefetchSegments` | Documented | ✅ Works: `hls-plugin.ts:99–117`, `dash-plugin.ts` parallel. Calls `cache.get()` per segment — same strategy engine path as `cache.prefetch(urls)`. Tested in `hls-dash-integration.spec.ts`. |
| SW `precacheOnInstall` | README 1998–2029, 2054–2064 | ✅ Implemented (`sw/precache.ts:36–52`), exported, **but no in-repo consumer and no test**. Dead unless an external consumer uses it. |

### The mental model, clarified

| Concept | Where to set it | What it does |
|---|---|---|
| **Precache/prefetch arbitrary files** | `cache.prefetch([urls])` | Background-downloads full files at low priority via the strategy engine. Goes through `get()`, so TTL / eviction / plugin hooks all apply. |
| **Prefetch first N seconds of a video before playback** | `videoPrefetch.prefetchSeconds` (cache-level default) or per-session `VideoSessionConfig.prefetchSeconds` | Resolves seconds → bytes via moov duration/bitrate and downloads that byte range before driving `"prefetchReady"` phase. |
| **Download mode during/after prefetch** | `videoPrefetch.downloadMode` (cache-level) or per-session | `"progressive"`: stop downloading when buffer is sufficient; resume as playhead moves. `"full"`: keep downloading the entire file in the background while playback is available. |
| **Playback window size** | `videoPrefetch.bufferAheadMs` (cache-level only — **missing per-session**) | How far ahead of the playhead to keep cached during active playback. |

The README's "Proposed Unification" bullets at line 4607+ **describe what was already implemented** — just under slightly different naming (`prefetchSeconds` vs the proposed `videoPrefetchSeconds`, `bufferAheadMs` vs proposed `bufferAheadSeconds`). It's essentially a stale design doc embedded in the README.

---

## C. Documentation drift (concrete)

### C1. README wrong-facts

| README | Claim | Reality |
|---|---|---|
| 4587 | "Integrity Verification: SubtleCrypto SHA-256/384/512" | ✅ Resolved — entire integrity surface removed 2026-04. README + TEST_MATRIX updated to reflect removal (see §D). |
| 4602 | `prefetchWindowMs` NOT wired through MSE | It IS wired (`mse-session.ts:246–271`) — just at cache level, not per-session. |
| 4603 | "JS has no equivalent" of progressive/full | JS has `downloadMode` (`types.ts:193`, `mse-session.ts:797+`). |
| 4611–4615 | Proposes `videoPrefetchSeconds` as new | Already exists as `prefetchSeconds`. |
| 2029 | "no `precacheOnInstall`" | Ambiguous phrasing; it does exist as an escape hatch (acknowledged at 2064 but 2029 reads wrong out of context). |

### C2. TEST_MATRIX drift

> **Re-measured 2026-04-25** after the retry workstream landed. The table below logs the original findings (left intact for history) plus a "2026-04-25 reality" column where numbers have moved again. Test Count Summary has been updated in lockstep.

| Location | Original claim (2026-04-10) | Reality 2026-04-10 | Reality 2026-04-25 |
|---|---|---|---|
| 1115 vs 1199/1217/1264/1268 | `prefetchVideo` remaining vs documented as existing | Internal contradiction. API doesn't exist. | ✅ Resolved — annotated as historical design intent throughout. |
| 539 | "L2 JS integrity ✅ (via strategies-e2e)" | ✅ Moot — integrity removed 2026-04 (§D). | Same. |
| §P0.1 `native-backend.test.ts` (18) | File referenced as if it exists | Doesn't exist on disk. | Still doesn't — bridge mock tests live in `MediaCache.test.ts` only (9 cases incl. retry-config serialisation). |
| §P0.1 `backend-store (20)` | — | Actual: 41 tests. | 41 (unchanged). Matrix updated. |
| §P0.1 `MediaCache.test.ts` (31) | — | Actual: 7 tests. | **9** tests (added retry + plugin shorthand serialisation). Matrix updated. |
| §P0.1 separate `js-backend.test.ts` / `storage-adapters.test.ts` / `player-adapter.test.ts` files | — | Don't exist as named. | Consolidated into `js-backend-integration.test.ts`, `factory.test.ts`, `factory-integration.test.ts`. |
| §Test Count Summary Capacitor | 4 files / 67 | Actual 65 (web-integration was 20 not 22). | **70** (web-integration 23 + index-proxy 25 + media-cache-player 19 + plugin-ref 3). |
| §Test Count Summary Flutter row | 27 bridge mock + 29 integration | 36 + 55. | **43 unit + 66 device E2E across 3 files** (`media_cache_test.dart` 59 + `plugins_test.dart` 4 + `eviction_policy_test.dart` 3). |
| §Test Count Summary Android row | 11 files / 184 | 11 / 185 (107 instrumented). | **13 files / 211** (added `RetryInstrumentedTest.kt` 10 + `CachePluginTest.kt` 5; `MediaCacheParsingTest` grew 16 → 22 with retry-config parsing). |
| §Test Count Summary iOS row | 3 files / 96 | 3 / 97. | **5 files / 122** (added `RetryTests.swift` 13 + `CachePluginTests.swift` 8; `MediaCacheTests` grew). |
| §Test Count Summary L0 C++ | 23 / 521 | 25 / ~546. | **25 / 566** (added `test_retry.cpp` 33; concurrent_gets +0 stable; rest stable). |
| §Test Count Summary L2 JS core | 73 / 1,267 | — | 73 / **1,270** (retry rewrite + invalidateByTag count). |
| §Test Count Summary L2 JS Playwright | 15 / ~183 | — | **17 / 194**. |
| Maestro "26 steps" | — | 44 `.yaml` flow files (mid-April). | **55 numbered flows** in `test-app-ionic/.maestro/` (excludes `flows/setup.yaml` + `flows/confirm-open.yaml`). 4 new retry flows, 4 plugin flows, 3 custom-policy flows, 2 event-stress flows added since 2026-04-10. |
| RN Detox count | "47" / "29" | 47 (mid-April). | **58** (added 4 retry + 4 plugin + 3 custom-policy + 4 state-sync). |
| Silent drift (server-simulator) | — | 29 tests, not listed. | ✅ Now listed as a dedicated row in Test Count Summary. |

---

## D. Integrity — resolved via removal (2026-04)

**Decision: removed.** The integrity surface was audited against the original session design docs (`media-cache-design.md`, `media-cache-session3-web.md`, `…-session4-native-design.md`, `…-session5-improvements.md`) and found to be (a) partially implemented across layers, (b) an awkward fit for a media cache (application-level concern), and (c) redundant with what the cache already offers for the "has the server's copy changed?" question (ETag + stale-while-revalidate).

### What was removed

| Layer | Before | After |
|---|---|---|
| C++ core | `integrity.{h,cpp}`, `test_integrity.cpp` (13 GTests), SRI sha256, `GetOptions.integrity`, `CachedMedia.integrity`, `StreamingConfig.integrity`, call-site in `strategy_engine.cpp` | All deleted; CMake updated; 540 C++ tests (was 553) still pass |
| C API | `mc_get_options_t.integrity`, `MC_DOWNLOAD_MODE_*` unchanged | `integrity` field dropped from `CMediaCache.h` + `mediacache.h` |
| JS | `verifyIntegritySRI` (`strategies.ts`), `IntegrityMismatchError`, `CacheEntry.integrity`, `MediaCacheConfig.verifyIntegrity`, `CacheRequestOptions.integrity` / `verifyIntegrity`, every test mock carrying `integrity: null` | All removed; 1270/1270 Vitest tests still pass |
| Swift | `CacheConfig` / `GetOptions` `integrity` property in `MediaCache.swift`; Obj-C++ wiring in `MCNativeCache.mm` + `MCNativeCache.h` | Removed |
| Kotlin | `GetOptions.integrity` in `MediaCache.kt`; JNI parameter in `NativeBridge.kt` + `jni_bridge.cpp` | Removed |
| Dart | `GetOptions.integrity` + FFI `McGetOptions.integrity` + method-channel payload in `media_cache_channel.dart` + `media_cache_io.dart` + plugin iOS/Android | Removed |
| RN / Capacitor / Flutter | All bridge definitions, plugin modules, and web wrappers | Removed |
| Vendored mirrors | `MediaCacheKit/libmediacache/{include,src}/…/integrity.*`, `media-cache-react-native/ios/vendor/include/…/integrity.h` | Deleted |
| Docs | README "Integrity Verification" table rows + §Tracked Gaps note; TEST_MATRIX §14 | Rewritten to describe removal + plugin-system alternative |

### What replaces it

- **"Has the server's copy changed?"** → ETag + `stale-while-revalidate` (fully implemented and tested in every layer).
- **"Does my asset match an expected hash?"** → user-implemented via the **plugin system**, specifically the `cacheWillWrite` / `cacheWillRead` hooks (Phase C-F of the 2026-04 native plugin port), or a one-off check in user code after `cache.get()`.

This preserves the option without making a false built-in security promise.

---

## E. Dead code / partially implemented (lower priority)

| Surface | File:line | Status |
|---|---|---|
| ~~`ConcurrencyConfig.maxConcurrentPerHost` / `maxBandwidth`~~ | ~~`types.ts:269–273`~~ | ✅ Removed entirely (2026-04-26). Per-host throttling is HTTP/2's job; bandwidth shaping belongs at the HTTP-client layer (custom `PlatformHttp` / custom `request`), not the cache. See §J. |
| `MediaCacheConfig.videoChunking` | `types.ts:247–253` | ✅ TSDoc-annotated (honoured by native, ignored by JS). |
| `RetryConfig.retryOnReconnect` (JS) | `types.ts` | ✅ Fully wired end-to-end via the unified `RetryConfig` (2026-04). See A7. |
| ~~`MediaCacheConfig.verifyIntegrity` / `CacheRequestOptions.verifyIntegrity`~~ | ~~`types.ts`~~ | ✅ Removed 2026-04 along with the rest of the integrity surface (§D). |
| SW `precacheOnInstall` | `sw/precache.ts:36–52` | Exported, documented, **zero in-repo consumers, zero tests**. Flag as "external escape hatch only" or remove. |
| ~~C++ `AdaptivePrefetchConfig`~~ | ~~`libmediacache/include/mediacache/adaptive_prefetch.h`~~ | ✅ Removed from the repo (see §F). |
| Capacitor web `cancelDownload`/`cancelAllDownloads`/`markActive`/`runProactiveSweep`/`runIdleSweep`/`runBackgroundSweep` | `web.ts:428–469` | Empty no-ops (mostly correct — web has no native analogue — but undocumented that they don't do anything on web). |

---

## F. Recommended sequencing for release

Ordered by fix/remove effort and release risk:

1. **Hour-scale, done in this pass:**
   - ✅ A2 (Capacitor iOS `getEntry` registration — one-line fix)
   - ✅ A6 (Capacitor web `invalidateByTag` count — JS core widened return type, Capacitor wrapper forwards, +2 tests)
   - ✅ C2 matrix drift: corrected test counts, removed bogus file references in the Test Count Summary, annotated self-contradictory claims
   - ✅ A1: `prefetchVideo` references in `TEST_MATRIX.md` annotated as historical design intent with pointers to the shipped replacement

2. **Half-day, done in this pass:**
   - ✅ A5: `videoChunking` documented (JS-ignored / native-honoured) rather than removed — preserves hybrid SDK config forwarding.
   - ✅ E: all dead JS config fields TSDoc-annotated as "Reserved"
   - ✅ B (README update): rewrote "Video prefetch unification" section around the shipped model, plus a new "Integrity verification" honesty note in §Tracked Gaps

3. **Still open — decide before ship:**
   - ~~A3 / A4: integrity~~ ✅ Resolved via removal (§D).
   - ~~A7: Retry parity — decide which of (i) add `perStatusCode` to native, (ii) remove from JS, (iii) ship as JS-only~~ ✅ Resolved (2026-04) — unified `RetryConfig` with full two-lane parity across every SDK. See A7.

4. ~~**Ship decision required (not code-level):**~~ ✅ **Closed 2026-04-30.**
   - ~~SW `precacheOnInstall`: keep as documented escape hatch or drop.~~ Kept. `packages/media-cache/src/sw/precache.ts` JSDoc rewritten to clarify it as a textbook SW app-shell precache recipe (HTML/CSS/JS/icons only), and to point users at `cache.prefetch([urls])` as the recommended path for any asset that should be tracked by media-cache.

---

## G. Tests to add once A-list is fixed

### Added in this pass (A8 / Q4 — `ignoreServerHeaders`)

- **JS core (`packages/media-cache/src/__tests__/ttl-resolution.test.ts`)** — 30 tests total, including the "user TTL wins over server `max-age` when `ignoreServerHeaders=true`" contract at both `defaultTtl` and per-request level, plus `no-store` override.
- **C++ pure-function (`libmediacache/tests/test_ttl.cpp`)** — added 3 new `ResolveTtl.*` cases pinning down `ignoreServerHeaders` + user TTL precedence (covers every native bridge that routes through `resolveTtl`).
- **C++ integration (`libmediacache/tests/test_media_cache.cpp`)** — 4 new `IgnoreServerHeadersThreading.*` GTests verifying `MediaCache → StrategyEngine` threading (cache-level true/false, per-request override, past-max-age survival).
- **Swift (`MediaCacheKit/Tests/MediaCacheKitTests/MediaCacheTests.swift`)** — 4 new XCTests covering `CacheConfig.ignoreServerHeaders` + `GetOptions.ignoreServerHeaders` with a live HTTP fixture.
- **Kotlin (`mediacache-android/src/test/java/com/mediacache/MediaCacheParsingTest.kt`)** — 2 new parsing tests for `CacheConfig` + `GetOptions`.
- **Capacitor (`capacitor-media-cache/src/__tests__/web-integration.test.ts`)** — 3 new integration tests: cache-level true / default false / per-request override.
- **Flutter (`flutter_media_cache/test/media_cache_channel_test.dart`)** — 2 new tests verifying the `configIgnoreServerHeaders` method-channel payload.

### Still to add

- ~~JS unit test for `cache.prefetch([urls])` (there is none).~~ ✅ **Closed 2026-04-26.** 7 new cases in `packages/media-cache/src/__tests__/media-cache.test.ts` covering single URL, array, allSettled-on-failure with mixed 200/500, default `priority: "low"` + caller override, no-refetch on warm cache, tag forwarding for `invalidateByTag`, empty-array no-op. Logged in TEST_MATRIX `Test Count Summary` 2026-04-26 deltas + `§Next Steps` row #5.
- Capacitor iOS Maestro step covering `getEntry` specifically (would have caught A2).
- ~~Plugin-system tests once Phase C-F lands~~ ✅ **Landed 2026-04** (all six phases A-F complete):
  - **Phase A (integrity removal):** see §D.
  - **Phase B (JS hook surface):** trimmed to 6 sync/blocking hooks — `requestWillStart`, `cacheKeyWillResolve`, `cacheWillRead`, `cacheWillWrite`, `cacheWillEvict`, `handlerDidError`. Dropped 6 observational hooks (use the event system for those).
  - **Phase C (C++ core):** abstract `CachePlugin` interface + thread-safe factory registry + `CachePluginRegistry` dispatcher wired into `StrategyEngine` and `EvictionManager`. 13 new GTests in `test_cache_plugins.cpp`. Hooks operate on file paths so mmap / on-disk transforms stay zero-copy.
  - **Phase D (Swift + Kotlin):** `NativeCustomCachePlugin` in both `MediaCacheKit` and `mediacache-android` that resolves a C++ factory by string name with a scalar config map. 8 new Swift tests (including `CMediaCacheTestSupport` for registering test plugins into the C++ registry) + JVM + JNI-instrumented tests.
  - **Phase E (hybrid SDKs):** RN (TS + iOS/Android native modules), Capacitor (TS + iOS/Android plugin), Flutter (Dart + iOS/Android channel handler) thread a `plugins: [{ type, ...scalarConfig } | string]` array from the host language through to C++ **without ever crossing the bridge with data** — only factory names + scalar config cross, and only once, at cache-creation time. Data-heavy plugin logic stays in user-authored C++ (same pattern as Custom C++ Eviction Policies). RN + Flutter + Capacitor all have serialisation tests covering both string-shorthand and object-form, default empty behaviour, and the no-large-data guarantee.
  - **Phase F (docs):** README "Cache Plugins" section (the 6 hooks, JS plugin example, full C++ factory + cross-language wiring walkthrough). TEST_MATRIX plugin row now lists all concrete test counts per layer.
  - **Phase G (tester-app e2e, 2026-04-22; iOS fully green 2026-04-23):** a single shared C++ source — `tester-plugins/demo_plugins.cpp` — now ships four reusable factories (`xor-encrypt`, `hook-counter`, `key-prefix`, `evict-veto`) that exercise all six hooks + a minimal C counter API (`mc_demo_plugins_loaded` / `mc_demo_get_counter` / `mc_demo_reset_counters`) for host-language assertions. It's symlinked — never copied — into all five tester apps so the same C++ is compiled into every binary. Android e2e landed first; iOS followed once the **XCFramework + local CocoaPods spec repo** pipeline was in place (see the "Publish-path parity" row above) — `make e2e-ios` now runs native, RN, Flutter, Capacitor/Ionic back-to-back and reports green end-to-end:
    - **test-app-ios** — `DemoPlugins` SwiftPM target + `DemoPluginsE2ETests.swift` (4 XCTest cases)
    - **test-app-android** — app-level CMake `externalNativeBuild` + `libtester_plugins.so` via prefab-consumed `mediacache_jni` + `PluginE2ETest.kt` (4 instrumented cases) — 4/4 green on Pixel_9_Pro emulator
    - **test-app-rn** — `DemoPlugins.podspec` (iOS) + CMake prefab (Android) + `DemoPluginCounters` native module + 4 Detox cases appended to `cache-integration.test.ts`
    - **test-app-flutter** — `DemoPlugins.podspec` (iOS) + CMake prefab (Android) + `DemoPluginCountersPlugin.kt` + `DemoPluginCountersChannel.mm` + `demo_plugin_counters.dart` + `plugins_test.dart` (4 integration_test cases)
    - **test-app-ionic** — `DemoPlugins.podspec` (iOS) + CMake prefab (Android) + Capacitor `DemoPluginCountersPlugin.{swift,kt}` + `demoPluginCounters.ts` + 4 `TestRunnerPage` deep-link ops + 4 Maestro flows (`.maestro/45-48-plugins-*.yaml`). **iOS-specific gotcha (fixed 2026-04-23):** Capacitor's CLI only auto-populates `capacitor.config.json` → `packageClassList` from `@capacitor/*` npm entries, so a local-Podfile pod's Capacitor plugin class is linked into the binary but never registered with the bridge — JS calls land in `CapacitorException: "DemoPluginCounters" plugin is not implemented on ios`. Fixed by adding `test-app-ionic/ios/App/App/MainViewController.swift` (subclass of `CAPBridgeViewController`) that programmatically calls `bridge?.registerPluginInstance(DemoPluginCountersPlugin())` in `capacitorDidLoad()`, updating `Main.storyboard` to reference it, and bumping the App target's deployment target from iOS 13.0 → 15.0 to match `DemoPlugins`. The pattern is documented in README §Installing Cache Plugins. 48/48 Maestro flows green.

    **Bridge-safety guarantee, enforced end-to-end:** every tester's cache is constructed with plugin entries containing only a factory name and scalar config — no plugin payload data ever crosses the Capacitor / RN / Flutter / Swift bridge for `cacheWillRead` / `cacheWillWrite` / `cacheWillEvict` execution. The counter API is queried out-of-band via a dedicated 3-method channel (`pluginsLoaded` / `getCounter` / `reset`), keeping the "user-authored C++ is the only way to touch cache data" contract bit-identical with the Custom Eviction Policy pattern.

    **SDK public-header change (iOS):** `MediaCacheKit/Sources/CMediaCache/include/module.modulemap` was rewritten from `umbrella header "CMediaCache.h"` to an explicit header list. This was required so that `mediacache/*.h` (the C++ plugin-author headers, exposed at `MediaCacheKit/Sources/CMediaCache/include/mediacache/`) don't get implicitly pulled into the Swift-importable `CMediaCache` module — which would break any consumer that has `import MediaCacheKit` without a C++ toolchain on the Swift-interface path. For CocoaPods, `MediaCacheKit.podspec` now exposes the same headers via `HEADER_SEARCH_PATHS` rather than `public_header_files`, for the same reason. The `MediaCacheKit/Sources/CMediaCache/src` and `MediaCacheKit/Sources/CMediaCache/private_headers/mediacache` symlinks were also repointed to the vendored `MediaCacheKit/libmediacache/` tree so the package is fully self-contained for standalone distribution.

    **Makefile:** new `verify-tester-plugins` target validates all 32 tester-plugin symlinks — 16 `demo_plugins.{cpp,h}` + 16 `demo_eviction_policies.{cpp,h}` (2 files × 2 platforms × 4 hybrid apps + 2 files × 1 native app × 2 platforms) — and is wired as a prereq of every `e2e-*` suite so a broken symlink fails fast.

  - **Phase G′ (custom eviction-policy e2e, 2026-04; iOS fully green 2026-04-23, Android fully green 2026-04-24):** mirror of Phase G's plugin e2e plumbing, but for the `IEvictionPolicy` + `EvictionPolicyFactory` ABI (already unit-tested in `test_eviction_factory.cpp`). A second shared C++ source — `tester-plugins/demo_eviction_policies.cpp` — now ships three reusable factories (`fifo` / `priority-prefix` / `evict-none`) and a minimal C counter API (`mc_demo_policies_loaded` / `mc_demo_policy_created_count` / `mc_demo_policy_candidates_count` / `mc_demo_policy_reset_counters`). All five tester apps symlink it into the same native target that already compiles `demo_plugins.cpp`, so one `libtester_plugins.so` / `DemoPlugins` pod now carries both factory families. Kotlin `EvictionPolicy.Companion.isRegistered(type)` and Swift `NativeCustomEvictionPolicy.isRegistered(type:)` static helpers were added for API parity with the plugin `isRegistered` surface.
    - **test-app-ios** — `DemoPlugins` SwiftPM target (already existed) + `DemoEvictionPoliciesE2ETests.swift` (3 XCTest cases: library loaded + all three factories registered, priority-prefix protects `pinned/`, evict-none preserves all entries past budget)
    - **test-app-android** — existing CMake prefab target + `DemoEvictionPolicyCounters.kt` + `EvictionPolicyE2ETest.kt` (3 instrumented cases, mirrors iOS matrix)
    - **test-app-rn** — existing `DemoPlugins.podspec` / prefab target + 4 new bridge methods on `DemoPluginCountersModule.{kt,mm}` + 3 new `TestRunnerScreen` ops (`policy-loaded` / `policy-priority-prefix` / `policy-evict-none`) + 3 new Detox cases in `cache-integration.test.ts`
    - **test-app-flutter** — existing `DemoPlugins.podspec` / CMake prefab + 4 new method handlers on `DemoPluginCountersPlugin.kt` + `DemoPluginCountersChannel.mm` + 4 new Dart methods on `demo_plugin_counters.dart` + new `eviction_policy_test.dart` (3 integration_test cases). `Makefile` now invokes `flutter test integration_test/{media_cache,plugins,eviction_policy}_test.dart` for both iOS and Android suites, closing a pre-existing gap where `plugins_test.dart` was present in the tree but never actually run by `make e2e-flutter-*`.
    - **test-app-ionic** — existing `DemoPlugins.podspec` / CMake prefab + 4 new Capacitor methods on `DemoPluginCountersPlugin.{swift,kt}` + 4 new TS method shapes on `demoPluginCounters.ts` + 3 new `TestRunnerPage` deep-link ops + 3 new Maestro flows (`.maestro/49-51-policy-*.yaml`)

    **Bridge-safety guarantee — identical to Phase G:** every tester's cache is constructed with `evictionPolicy: { type, ...scalarConfig }` containing only a factory name and scalar config — no policy decision data ever crosses the Capacitor / RN / Flutter / Swift bridge. `IEvictionPolicy::onAccess` / `getEvictionCandidates` run entirely inside libmediacache_jni.so / CMediaCache.xcframework on the C++ side. Counter read-back happens out-of-band via the same `DemoPluginCounters` channel that already serves the plugin counters (4 new methods added beside the existing 3), keeping the channel-surface minimal and bit-identical across all five tester apps.

    **Verification (full e2e matrix):** `make e2e-ios` and `make e2e-android` both green end-to-end, including all three new policy cases per app:
    - **iOS** — native (`DemoEvictionPoliciesE2ETests.swift`, 3/3) + RN (3/3 Detox `policy-*` cases) + Flutter (3/3 `eviction_policy_test.dart` cases) + Capacitor/Ionic (3/3 Maestro flows `49-51-policy-*.yaml`)
    - **Android** — native (`EvictionPolicyE2ETest.kt`, 3/3 of 112 instrumented total) + RN (3/3 of 54 Detox cases) + Flutter (3/3 of 62 integration_test cases) + Capacitor/Ionic (3/3 of 51 Maestro flows). All Android suites passed first run on Pixel_9_Pro emulator.

    **CocoaPods cache trap (fixed alongside this phase):** path-based pods (`DemoPlugins` in `test-app-flutter/ios` and `test-app-ionic/ios/App`) don't pick up newly-added source files unless `pod install` is re-run after the `Podfile.lock` is regenerated — `flutter test` / `cap sync` won't trigger that themselves. Both `e2e-flutter-ios` and `e2e-ionic-ios` Makefile targets now run an explicit `LANG=en_US.UTF-8 LC_ALL=en_US.UTF-8 pod install` step before launching tests, so adding more `tester-plugins/*.cpp` sources in future will Just Work.

    **Capacitor iOS bridging trap (fixed alongside this phase):** new `@objc` Swift methods on a Capacitor plugin are *not* automatically callable from JS — they must also be declared in the plugin's Objective-C `.m` shim via `CAP_PLUGIN_METHOD(name, returnType)` *and* listed in the Swift `pluginMethods` array. The four new policy counter methods needed both edits in `test-app-ionic/ios/DemoPlugins/DemoPluginCountersPlugin.{m,swift}` before the JS bridge would resolve them. README §Installing Cache Plugins now documents the dual-registration requirement.

  - **Phase H (publishable artifact pipeline, 2026-04-23):** SDKs are now produced as the exact binaries that will be pushed to public registries, and every tester app consumes them via the local-registry equivalents of those registries. No vendored source inside consumers, no bundled native binaries inside npm packages.
    - **Android AAR** (`make build-aar`) → `~/.m2/repository/com/mediacache/mediacache-android/<v>/` via `mavenLocal()`. Consumer `build.gradle` just adds `mavenLocal()` + `implementation 'com.mediacache:mediacache-android:<v>'`.
    - **iOS XCFrameworks** (`make build-xcframework`) → `dist/{CMediaCache,MediaCacheKit}.xcframework` + published to a local CocoaPods spec repo at `~/.cocoapods/repos/media-cache-local/` with generated podspecs pinning `s.vendored_frameworks` + SHA256 checksums. Consumer Podfiles add the local repo as a `source`, `pod 'MediaCacheKit'` pulls `CMediaCache` transitively.
    - **Cache invalidation:** `scripts/invalidate_cocoapods_caches.sh` clears CocoaPods' auto-mirror + Release cache for the two pods on every `build-xcframework` call (checksum churn on rebuild would otherwise break `pod install` with `Verification checksum was incorrect`). Wired unconditionally into the Makefile target.
    - **React Native Podfile gotcha (fixed 2026-04-23):** `media-cache-react-native.podspec` and `test-app-rn/DemoPlugins.podspec` must **not** set `s.static_framework = true` — doing so flips React-Core into modular-headers mode only on the subgraph that transitively depends on them, which makes CocoaPods split React-Core into two pod targets (`React-Core-<hash>` + `React-Core.common`) with different umbrella headers, breaking `ExpoModulesCore` with `'React/React-Core-umbrella.h' file not found`. The vendored-binary chain (`MediaCacheKit` + `CMediaCache` podspecs) already carries `static_framework = true` where it's actually required. `pod 'DemoPlugins', :path => '..'` also has to be declared *inside* the `target 'MediaCacheDemo' do` block — after `use_expo_modules!` — so it inherits the target-wide modular-headers setting on React-Core. Both traps are commented in the podspecs / Podfile for posterity.
    - **Publish path:** swapping `mavenLocal()` → `mavenCentral()` on Android and the local CocoaPods spec-repo source → `https://cdn.cocoapods.org/` on iOS is the *only* consumer-side change required at ship time. Dev flow is a 1:1 dry run of the public install flow.
    - **Publish automation — ✅ closed 2026-04-30.** The full release-to-public-registries pipeline is now scripted end-to-end across all four targets (SwiftPM + CocoaPods Trunk + Maven Central + npm). Single-source version control: `scripts/bump_versions.sh <semver>` writes the new SemVer into ~10 files (Package.swift, 3 podspecs, mediacache-android/build.gradle, flutter_media_cache/pubspec.yaml, 3 package.jsons, Makefile constants), with `--check` (CI guard) and `--dry-run` (preview) modes. Per-registry publishers: `scripts/publish_release.sh` (SwiftPM — bumps + tags + GH Release + smoke-tests `swift package resolve` from a /tmp consumer), `scripts/publish_pods.sh` (5 podspecs in dep order with Trunk-propagation retry/backoff; binary CMediaCache + MediaCacheKit specs auto-generated from a template, source-form RN/Flutter/Capacitor specs picked up at the bumped tag), `scripts/publish_maven.sh` (`./gradlew :mediacache-android:publishAndReleaseToMavenCentral` via the `com.vanniktech.maven.publish` plugin, which handles GPG signing + sources jar + javadoc jar + Sonatype Central Portal API two-phase stage→release + index polling), `scripts/publish_npm.sh` (`media-cache` first, then `media-cache-react-native` + `capacitor-media-cache` after polling for npm index propagation). Umbrella `make publish VERSION=<X>` orchestrates all four in the order SwiftPM → CocoaPods → Maven → npm (npm last because hybrid SDK postinstalls reach for the native artifacts; if npm goes first, a too-eager consumer `npm install` 404s on `pod install` / Gradle sync). Per-registry targets `make publish-{spm,pods,maven,npm}` for partial republishes; everything is idempotent (re-running an already-published version is a no-op via "version already exists" error suppression).
    - **SwiftPM distribution — ✅ closed 2026-04-30** (was open through 2026-04-29). Background: CocoaPods coverage was in place for v1.0.0, but **SwiftPM was not wired for external consumption** — `test-app-ios/Package.swift` uses `.binaryTarget(path: "../dist/…")` which only works for in-repo consumers. For public SwiftPM users we needed a **root `Package.swift`** at the monorepo root exposing `MediaCacheKit` + `CMediaCache` as `.binaryTarget(url:, checksum:)` entries pointing at `https://github.com/danielkpl2/media-cache/releases/download/v<X>/{MediaCacheKit,CMediaCache}.xcframework.zip`. (SwiftPM resolves one `Package.swift` per git URL at the repo root — it can't point to a subfolder, so mono-repo Option A meant one root manifest that wraps both xcframeworks as products; Firebase iOS uses this exact shape. Option B would have been a separate thin `github.com/danielkpl2/MediaCacheKit` publishing repo — AWS iOS pattern — but not worth the two-repo tax here.)
      - **What landed (2026-04-30):**
         - **(1)** `/Package.swift` at repo root with two `.binaryTarget(url:, checksum:)` entries + matching `.library(name:, targets:)` products (`MediaCacheKit` pulls `CMediaCache` transitively; standalone `CMediaCache` library exposed for plugin authors). Pre-1.0.0 placeholder zeros for the checksums; `swift package describe --type json` parses cleanly.
         - **(2)** `scripts/publish_release.sh` automates the full publish pipeline: pre-flight (clean tree, `gh` authenticated, no duplicate tag) → ensure both xcframework zips exist (`make build-xcframework` if not) → `swift package compute-checksum` (the SwiftPM-blessed primitive — raw `shasum` produces a *different* hash that SwiftPM rejects) → in-place template the new version + checksums into `/Package.swift` via `sed`/`awk` → re-validate with `swift package describe` → commit `chore(release): v<X>` → annotated/signed tag → push → `gh release create v<X> dist/*.xcframework.zip` → smoke-test by resolving `.package(url: <repo>, exact: "<X>")` from a throw-away `/tmp/Package.swift` consumer (catches checksum drift between archive + tag immediately).
         - **(3)** `make publish-spm VERSION=<semver>` Makefile target wraps the script. Supports `ARGS=--rebuild`, `ARGS=--dry-run`, `ARGS=--no-push`, `ARGS=--no-verify`. Listed in `.PHONY` and re-exports the CocoaPods-cache-invalidation step transitively via `make build-xcframework`.
      - **Verification:** `swift package describe --type json` against the new manifest succeeds (parses both binaryTargets + both libraries). Templating logic verified against a `/tmp` copy of `Package.swift` with synthetic `9.9.9` + `aaa…` / `bbb…` checksums — sed/awk patches produce a 3-line diff (version + 2 checksums) and re-parse cleanly. CI job to verify `.package(url:, from:)` resolves from a clean consumer is now folded into the publish script itself (`--no-verify` flag opts out for offline / restricted-network environments).
      - SwiftPM ships alongside CocoaPods at v1.0.0 — no longer needs to be deferred to v1.0.1 / v1.1.0.

---

## I. Hybrid Web Targets — RN Web + Capacitor / Ionic Web (open, scoped 2026-04-25)

### Why this is on the list

`media-cache` ships two hybrid SDKs that have a real, claimed-supported web target:

- **`media-cache-react-native`** runs under `react-native-web` (e.g. via Expo Web). `setupWebServiceWorker(...)` + `isWebServiceWorkerActive()` are public API in `media-cache-react-native/src/web-helpers.ts`. `createReactNativeCache({ backends: { web: ... } })` exposes a `web` backend slot, and `detectPlatform()` returns `"web"` when DOM globals exist. `test-app-rn` already has Expo Web wired (`expo start --web`, `expo export -p web`, `react-native-web ~0.19.6`).
- **`capacitor-media-cache`** runs under `Capacitor.getPlatform() === 'web'` via the `MediaCacheWeb` `WebPlugin`. `WebPlatformConfig` accepts web-only `storage` / `serviceWorker` / `webEvictionPolicy` overrides. `test-app-ionic` is a Vite + Capacitor app — the `vite dev` / `vite preview` build is the *primary* dev surface for an Ionic app; mobile sync is a downstream step.

**Flutter Web is intentionally not in scope** — `flutter_media_cache` deliberately does not ship Flutter Web; the `MediaCacheWeb` Dart shim was removed (see TEST_MATRIX §"Flutter Web not supported"). Web Flutter consumers are pointed at the `media-cache` npm package directly.

### Current state vs gap

| Surface | Implemented | Unit-tested (jsdom) | Served-browser e2e | Gap |
|---------|-------------|---------------------|---------------------|------|
| RN Web — platform detect / factory / storage | ✅ | ✅ 12 cases (factory.test 4, platform-storage.test 8) | ✅ **C5 closed (2026-04-30)** — Playwright suite at `test-app-rn/e2e/web-runtime.spec.ts` driving the same op-ids Detox uses on iOS/Android, against `expo export -p web` + `npx serve` + `make e2e-rn-web`, **14 / 14 passing** | — |
| RN Web — `setupWebServiceWorker` / `isWebServiceWorkerActive` | ✅ | ❌ — zero direct tests | ➖ — exercised indirectly when SW is registered by App.tsx | C7 (still open, low priority — JS core covers SW lifecycle directly) |
| RN Web — `<CachedImage>` / `<CachedVideo>` SW range serving | ✅ via JS core | ➖ — JS core has 11 Playwright cases for `<video>` directly, not for the RN-Web component | ➖ | C9 (still open, scoped to v1.1) |
| Capacitor Web — `MediaCacheWeb` plugin surface | ✅ | ✅ 23 cases (`web-integration.test.ts`) | ✅ **C6 closed (2026-04-30)** — Playwright suite at `test-app-ionic/e2e/web-runtime.spec.ts` driving 13 op-ids against `vite preview` + `make e2e-ionic-web`, **all 13 passing** | — |
| Capacitor Web — runtime auto-routing (Capacitor.getPlatform()) | ✅ | ✅ 25 cases (`index-proxy.test.ts`) | ✅ — covered by the C6 suite (every op runs through `MediaCacheWeb`) | — |
| Capacitor Web — `WebPlatformConfig.serviceWorker` registration | ✅ | ❌ — config field parsed but no test asserts SW registration is triggered | ❌ | C8 (still open, low priority) |
| Both — eviction under hybrid config shape | ✅ via JS core | ⚠️ — JS-core eviction tested directly; not via the hybrid wrapper's config merge | ➖ — pinned-eviction case covered by C5/C6 suites; full size-cap eviction is JS-core territory | C10 (largely covered, formal case open) |
| RN Web — tester `media-cache-sw.ts` artefact | ❌ — `test-app-ionic/src/media-cache-sw.ts` exists but `test-app-rn` has no equivalent | ➖ | ➖ | C11 (decision still open — see below) |

### Suggested implementation sequence

Mirroring TEST_MATRIX §21e — same numbering. **C5 and C6 are now closed (2026-04-30).** Remaining open items below.

1. ✅ **C5 + C9 (partial) — RN Web Playwright (closed 2026-04-30).** `test-app-rn/playwright.config.ts` + `test-app-rn/e2e/web-runtime.spec.ts` reuse the same `testRegistry` op table that Detox drives on native, exposed on `window.__mctest` from `App.tsx` whenever `Platform.OS === 'web'`. The suite is wired into `make e2e-rn-web` (rebuilds via `expo export -p web`, then `npx serve dist` + Playwright). **14 cases, all 14 passing on first run after the test-cache helper landed**: 9 basic ops + 2 GetOptions (pinned-survives-eviction, priority high→normal→low — both built on top of a `Platform.OS`-aware `createTestCache(...)` helper that uses `MediaCache.create()` on native and `createJSBackend({ storage: new MemoryStorageAdapter() })` on web, exercising the same C++ priority-queue contract through the JS engine on web) + 3 registry sanity (op-list non-empty, unknown op surfaces a descriptive error, factory-backend-resolution proves the `web:` factory ran by reaching the wired registry — native code is **not** bundled, verified independently by `grep -c "not available on web"` on the exported `_expo/static/js/web/index-*.js`). C9 (`<CachedVideo>` SW range serving) is the remaining piece — defers to v1.1.
2. ✅ **C6 — Capacitor Web Playwright (closed 2026-04-30).** `test-app-ionic/playwright.config.ts` + `test-app-ionic/e2e/web-runtime.spec.ts` drive 13 ops via `window.__mctest.runAndWait(id)` against `vite preview`, wired via `make e2e-ionic-web`. All 13 passing on first run.
3. **C7 + C8** (1-2 hours, no new infra) — Vitest unit suite for `web-helpers.ts`; extend `web-integration.test.ts` (or sibling) for `WebPlatformConfig.serviceWorker` wiring. Still open but low priority — the JS core covers SW lifecycle directly and C5/C6 prove the hybrid wrapper round-trips events end-to-end.
4. **C10** (1 hour) — formal eviction test: 2 cases per target asserting `maxCacheSize` enforcement under the hybrid config shape. Largely covered indirectly by the C5 / C6 pinned-eviction cases; a focused size-cap case stays open.
5. **C11** (decision) — either (a) ship a tester `test-app-rn/web/media-cache-sw.ts` + Expo Web `public/` serving step + cover via §C5, or (b) document BYO-SW in the README RN quickstart and surface an example pattern. Decide before v1.0.0.

### Bonus: RN multi-backend initialization API simplified (closed 2026-04-30)

While closing C5, the multi-backend init API was reshaped so apps can declare per-platform backends in a **single non-conditional config**:

- **`BackendSpec`** (`packages/media-cache/src/react-native/factory.ts`) was widened from `MediaCacheBackend` to `MediaCacheBackend | (() => MediaCacheBackend | Promise<MediaCacheBackend>)`. Factory functions are only invoked for the platform that matches the current runtime, so platform-specific imports inside the factory body (`createNativeBackend()` from `media-cache-react-native`) are never evaluated on the wrong platform.
- **`createReactNativeCache` is now `async`** — backend factories may legitimately be async (`createNativeBackend()` opens the native cache before resolving), and forcing the call site to be async unlocks the simpler "no Platform.OS branching" pattern.
- **`media-cache-react-native/src/index.web.ts`** is a new web-entry stub picked up by webpack/vite via the package's new `"browser"` field (Metro continues to honour platform-extension resolution for the same effect on Expo Web). On web, `createNativeBackend` / `NativeBackend` / `MediaCache` are throwing stubs with an actionable migration message; `createJSBackend` is re-exported from `media-cache/react-native` for one-import symmetry.
- **`test-app-rn/App.tsx` was collapsed** from a 40-line `Platform.OS` conditional to a 25-line declarative config (`{ ios: () => createNativeBackend(...), android: () => createNativeBackend(...), web: () => { const { CacheApiStorageAdapter } = require("media-cache/web"); return createJSBackend({ storage: new CacheApiStorageAdapter(), ... }); } }`). The `require()` (vs. `await import()`) inside the web factory is intentional — Metro on Expo Web struggled to resolve the dynamic chunk for `media-cache/web` at runtime; `require()` lets Metro statically wire the dependency and webpack / vite still tree-shake unused subpaths cleanly. The README RN quickstart documents both the lazy-`require()` and the static-import variants.
- **Two failing GetOptions ops on web** (`getoptions-pinned-survives-eviction` + `getoptions-priority-ordering`) were the last red boxes — both originally constructed an isolated mini-cache via `MediaCache.create({...})`, which on web throws because `MediaCache` is part of the native-bridge bundle. They were rewritten to call a tiny `createTestCache(config)` helper inside `TestRunnerScreen.tsx` that uses `MediaCache.create()` on native and `createJSBackend({ storage: new MemoryStorageAdapter(), ... })` on web. Both ops now pass on web, exercising the same priority-queue / pinned-eviction contracts the native ops do — proving cross-engine parity for `GetOptions.priority` + `GetOptions.pinned`.
- **Tests:** factory.test.ts gained 7 new cases for factory functions (only-matching-platform invoked, async factories, errors propagated, falsy return rejected, mixed-instance-and-factory). 70 vitest tests pass in `media-cache-react-native` (was 58). 1,343 vitest tests pass in the JS core.

### Why this matters for v1.0.0

- README quickstart for RN already names `react-native-web` as the web entry. Shipping with code-only-never-proven web support invites consumer bug reports we can't reproduce.
- Capacitor / Ionic Web is the *primary daily-dev surface* for most Ionic teams. Mobile-only e2e leaves the most-frequently-used path untested.
- The fix is small, self-contained, and reuses existing harnesses (Playwright `webServer`, the `mctest://` deep-link pattern, the `TestRunnerPage` op registry). No SDK code changes anticipated unless C5/C6 surface real bugs.

### Out of scope

- **Flutter Web** — by design (see above).
- **React Native macOS / Windows** — `react-native-windows` and `react-native-macos` are theoretically callable through `createReactNativeCache`'s `macos` / `windows` backend slots, but neither is shipped or supported. Those slots exist for forward-compatibility only and stay unverified at v1.0.0.
- **Web SW versioning / upgrade flows** — covered by the JS-core `sw-register` tests; the hybrid wrappers just call into it.

---

## J. Concurrency config cleanup (2026-04-26)

**Removed (breaking change, but clean — these fields had zero runtime effect):**
- `ConcurrencyConfig.maxConcurrentPerHost` — declared on the public type since the early design doc, never wired to the JS `DownloadQueue` or any native SDK. Per-host throttling is HTTP/2's responsibility (one connection per host, multiplexed) and the dual-spec problem of doing it in user-space (TCP socket pool ↔ TLS sessions ↔ keep-alive recycling) is not a cache concern. Removed from `packages/media-cache/src/types.ts`, design doc, and README.
- `ConcurrencyConfig.maxBandwidth` — declared since the early design doc as a `"5mbps"` string field, never enforced by any runtime. Bandwidth shaping requires per-byte accounting across every active download, OS-level QoS hooks, and per-platform APIs that no two SDK targets agree on. Apps that need bandwidth caps should impose them at the HTTP-client layer (custom `PlatformHttp` on native, custom `request` on JS), where the responsibility actually lives. Removed from `packages/media-cache/src/types.ts`, design doc §10 ("Bandwidth Throttling — out of scope, removed"), and README.

**Changed (default flip, conservative):**
- `MediaCacheConfig.maxConcurrentDownloads` (and the JS `concurrency.maxConcurrent` equivalent) now defaults to `0`, which the underlying download queue treats as "unlimited" — i.e. **no app-imposed cap**. The previous default of `6` was a guess that pre-dated the HTTP/2 era and was forwarded to native unchanged; it artificially throttled apps that wanted to drive a product grid or a long prefetch. New semantics:
  - `undefined` / `null` / `0` / `-1` → "unlimited" → the queue clamps internally at a generous safety ceiling (`DownloadQueue.UNLIMITED_CONCURRENCY_CAP` in JS = 64; `DownloadManager::kUnlimitedConcurrencyCap` in C++ = 64) so the worker pool stays bounded on memory-constrained devices, but the OS HTTP stack is in charge of deciding what's actually sensible.
  - Positive integer → strict app-level cap (e.g. `2` on metered connections).
  - The clamp is well above what TCP / HTTP can usefully drive on a mobile device (HTTP/2 multiplexes over one connection per host; HTTP/1.1 user agents typically cap at ~6 connections per host anyway), so in practice "unlimited" means "the network stack throttles, not us".

**Why this is safe to ship:**
- `maxConcurrentPerHost` and `maxBandwidth` were the textbook definition of dead code — every consumer that set them was getting **silently no behaviour change**. Removing them eliminates a user-facing lie. No SDK was branching on either field.
- The `maxConcurrentDownloads` default flip is a behaviour change but a strictly more permissive one: every existing config that explicitly set `maxConcurrentDownloads: N` (positive `N`) keeps working unchanged. Configs that relied on the implicit `6` default now get "unlimited up to 64", which is what the field name implies. We considered the alternative ("keep `6` as a default, treat `0` as unlimited") but the dishonesty of an arbitrary cap that nobody asked for outweighed the surprise of "downloads now run at the speed the network allows".
- The internal safety ceiling of 64 means the worst case ("user opts into unlimited and submits 1000 requests") is bounded — the queue holds the rest until slots free up, exactly like before.
- Tests added: 4 new Vitest cases in `queue.test.ts` covering `maxConcurrent` of `undefined` / `null` / `0` / `-1` all routing to the safety-ceiling path. C++ `DownloadManager::start()` clamps `<= 0` defensively (would otherwise spawn 0 workers and deadlock the queue).

**Files touched (one focused commit):**
- C++: `libmediacache/include/mediacache/{media_cache,download_manager}.h` (default + `kUnlimitedConcurrencyCap`), `libmediacache/src/download_manager.cpp` (clamp in `start()`).
- Android SDK: `mediacache-android/src/main/java/com/mediacache/MediaCache.kt` (default + KDoc).
- iOS SDK: `MediaCacheKit/Sources/MediaCacheKit/MediaCache.swift` (default + Swift doc).
- JS package: `packages/media-cache/src/{types,queue,media-cache}.ts` (remove dead fields, accept `null`, internal clamp).
- React Native bridge: `media-cache-react-native/src/{types,MediaCache}.ts` + Android/iOS module defaults.
- Flutter plugin: `flutter_media_cache/lib/src/types.dart` (default + dartdoc) + Android/iOS plugin defaults.
- Capacitor plugin: `capacitor-media-cache/src/{definitions,web}.ts` (TSDoc + plumb-through) + Android/iOS plugin defaults.
- Demo + tester apps: `packages/demo-site/src/pages/Configurator.tsx` (slider min `1` → `0` "unlimited"), all 5 tester apps drop the redundant `maxConcurrentDownloads: 6` overrides.
- Docs: `README.md` (4 quickstarts × 2 sections each), `media-cache-design.md` §10 (rewritten), `capacitor-media-cache/README.md`.

---

## K. Reactive SWR (entryRevalidated) reach across frameworks (2026-04-26)

**Context.** Native Android (`MediaCache.bind(url, cb)`) and native iOS (`MediaCache.bind(url:)`) ship a one-call SWR + auto-update primitive layered on top of the `entryRevalidated` event (event id 16). The hybrid SDKs deliberately do *not* ship `bind()`. The question that triggered this section: *can users still achieve the same SWR + dynamic-update workflow through each hybrid framework's idiomatic reactivity, without us shipping `bind()`?*

**Verified per-framework state** (cross-checked against `libmediacache/src/strategy_engine.cpp` lines 380–438, which on SWR background revalidation emit **only** `EntryRevalidated` — never `CacheStored` or `DownloadCompleted`):

| Path | Reactive SWR + dynamic update | Mechanism | Notes |
|---|---|---|---|
| Native Android (Kotlin) | ✅ shipped | `MediaCache.bind(url, cb)` / `getFlow(url)` | `bind()` covers `ImageView` directly. |
| Native iOS (Swift) | ✅ shipped | `MediaCache.bind(url:)` / `getStream(url:)` | `bind()` covers `UIImageView` directly. |
| JS web / Vanilla | ✅ shipped | `DownloadHandle.onChange(cb)` / `bindElement(img)` | The web equivalent of `bind()`; lives at the JS-core layer. |
| React / Preact / Vue / Solid (web bindings) | ✅ shipped | `useCachedMedia` hook subscribes to `DownloadHandle.onChange` | Re-renders on every entry mutation incl. SWR revalidation. |
| **React Native** | ✅ shipped (2026-04-26) | `useCachedMedia(store, url)` returns reactive `{src, version, loading, error, entry, refresh}` | C14 fixed — `state-store.ts` now subscribes to `entryRevalidated`, native backend forwards event id 16, and the new `useCachedMedia` hook stamps the URI as `file://…#v=<stamp>` so `RCTImageLoader` reloads on every SWR mutation. 10 Vitest cases + Detox `usecachedmedia-revalidation` op exercise the full path. |
| Flutter | ✅ shipped (2026-04-26) | `MediaCache.watch(url): Stream<CachedMediaState>` | Idiomatic `StreamBuilder` integration. Initial loading snapshot → resolved snapshot (path + version) → re-emits on every `entryRevalidated` for the matching key. Version derived from `${cachedBytes}:${lastAccessedAt}` so it flips on both 200 swap and 304 TTL refresh. 11 unit tests in `flutter_media_cache/test/watch_stream_test.dart` + 3 integration cases in `test-app-flutter/integration_test/media_cache_test.dart`. |
| Capacitor (Ionic — native iOS/Android) | ✅ shipped (2026-04-26) | `watchMedia(plugin, cacheId, url)` → subscribable `MediaWatcher` | Framework-agnostic core (`useSyncExternalStore`-compatible `subscribe` / `getSnapshot`) so Ionic React, Vue, Angular consumers can wire it into their preferred reactivity primitive in 5 lines. Stamps `<src>#v=<version>` for `<img>` / `<video>` cache busting. 27 Vitest cases in `capacitor-media-cache/src/__tests__/use-cached-media.test.ts` + Maestro flow `56-watchmedia-revalidation.yaml` driving a real iOS/Android device end-to-end. |
| Capacitor (Ionic — Web platform) | ✅ shipped | `watchMedia` works uniformly through the bridge (web `MediaCacheWeb` re-emits `MediaCacheEvent` from JS core); native primitive `DownloadHandle.onChange` still available for direct JS-core consumers. | Same hook works on all 3 platforms. |

**Conclusions.**

1. **`bind()` itself doesn't need to be ported to hybrid SDKs.** Every framework either already has a richer reactivity primitive (React hooks, Vue refs, Flutter Streams, Angular RxJS) or — for the imperative web path — already exposes `DownloadHandle.onChange` / `bindElement()` from the JS core. A dedicated `bind(url, cb)` API on RN/Flutter/Capacitor would just be a wrapper around primitives the user can already compose, and would force us to invent a "ImageView-equivalent" sink for declarative UIs (no good answer in React / Flutter widgets).

2. **RN bug fixed (C14, 2026-04-26).** `state-store.ts` now subscribes to `entryRevalidated` (added to both `ALL_EVENTS` and `MUTATION_EVENTS`), the React Native backend store maps the native event id 16 to a snapshot refresh, and the new high-level `useCachedMedia(store, url)` hook stamps the resolved URI with `#v=<stamp>` so `<Image source={{ uri: src }}>` reloads on every SWR mutation. The earlier "stale-then-stale" failure mode is gone — verified end-to-end by the new Detox case `usecachedmedia-revalidation` driving the real C++ → native bridge → JS store path.

3. **Flutter shipped (2026-04-26).** Rather than only documenting the recipe, we shipped `MediaCache.watch(url) → Stream<CachedMediaState>` as a first-class reactive primitive. It composes natively with `StreamBuilder` and uses `ValueKey(state.version)` to force `Image.file` / `VideoPlayerController.file` rebuilds on revalidation. Core logic lives in `lib/src/watch_stream.dart` (`buildWatchStream`) so it's directly unit-testable with fake `getFn` / `getEntryFn` / `eventStreamFn` — 11 cases in `test/watch_stream_test.dart`, plus 3 integration cases against the real native bridge in `test-app-flutter/integration_test/media_cache_test.dart` (initial loading + resolved emission, SWR 200 → flipped version, cancel-stops-emissions).

4. **Capacitor shipped (2026-04-26).** Rather than ship 3 framework-specific hooks (React + Vue + Angular) and pull each one in as an optional peer dep, we ship a single framework-agnostic primitive: `watchMedia(plugin, cacheId, url, options) → MediaWatcher`. `MediaWatcher` exposes `getSnapshot()` (current `CachedMediaState`) and `subscribe(listener)` (returns unsubscribe), so it drops directly into React's `useSyncExternalStore`, Vue's `customRef`, Solid's `createStore`, Angular RxJS, etc. — no framework lock-in, no extra peer deps. Internally it pairs `plugin.on({eventType: 'entryRevalidated'})` (installs the native filter) with `plugin.addListener('MediaCacheEvent', cb)` (receives the broadcast), filters every event on `(cacheId, key, type)` to avoid cross-watcher fan-out, and re-fetches with `cache-only` strategy on every match to read the freshly revalidated bytes from disk without re-issuing a network request. Same path works on web (where `MediaCacheWeb` already re-emits cache events through `notifyListeners('MediaCacheEvent', …)`) — single hook, all three platforms. 27 Vitest cases cover stamping, version derivation, event filtering (cacheId / key / type), `cache-only` strategy on revalidation, error surfacing, fallback version when `getEntry` fails, idempotent destroy, race-safe registration when destroy() runs before `on()` resolves, and snapshot identity stability. Maestro flow `56-watchmedia-revalidation.yaml` exercises the full path on a real iOS/Android device against `${TEST_SERVER}/etag/update` (the same endpoint as `30-etag-swr-200`).

**Recommended actions before v1.0.0.**

1. ✅ Done — C14 fix + RN `useCachedMedia` hook (2026-04-26).
2. ✅ Done — Flutter `MediaCache.watch(url)` (2026-04-26).
3. ✅ Done — Capacitor `watchMedia(plugin, cacheId, url)` (2026-04-26).

---

## L. Cross-SDK config + per-request shape alignment plan (2026-04-29)

**Context.** After the C19 README sweep, the docs accurately describe what
each binding actually exposes. But six logical concepts still have *different
shapes* on different SDKs — every native binding is locally consistent, but a
user moving between platforms (RN ↔ web ↔ Flutter ↔ Capacitor ↔ Swift ↔
Kotlin) hits a different API for the same idea. This is the cross-SDK
parity gap (Bucket B in the audit conversation). Each item below is a
breaking change on at least one binding; we are pre-release with zero
external users, so all of these are still cheap.

### L0. Inventory of shape inconsistencies

| # | Concept | Shape variations | Source-of-truth files |
|---|---|---|---|
| **B1** | Cache-init field names | Web: `defaultTtl` / `maxCacheSize` / `cleanupInterval` / `concurrency: { maxConcurrent }`. **Native (RN / Cap / Flutter / Swift / Kotlin):** `defaultTTL` / `maxSizeBytes` / `cleanupIntervalMs` / `maxConcurrentDownloads`. | `packages/media-cache/src/types.ts`; `media-cache-react-native/src/types.ts`; `capacitor-media-cache/src/definitions.ts`; `flutter_media_cache/lib/src/types.dart`; `MediaCacheKit/Sources/MediaCacheKit/MediaCache.swift`; `mediacache-android/.../MediaCache.kt`. |
| **B2** | "Use server headers" sentinel for `defaultTTL` / per-request `ttl` | **JS / RN / Cap:** `undefined` / `null`. **Flutter:** `null`. **Swift / Kotlin:** **`-1`** sentinel. | Same as B1 — type / field comments. |
| **B3** | ✅ **Closed (2026-04-29).** `StatusCodeRetryConfig` is now the same 3-field shape on every binding: `retry` / `backoffMs` / `maxRetries`. (Was: web/Cap/Swift/Kotlin 3 fields; RN full mirror; Flutter full mirror with `Ms` suffix.) | `packages/media-cache/src/types.ts`; `capacitor-media-cache/src/definitions.ts`; `MediaCacheKit/.../MediaCache.swift`; `mediacache-android/.../MediaCache.kt`; `media-cache-react-native/src/types.ts`; `flutter_media_cache/lib/src/types.dart`. |
| **B4** | ✅ **Closed (2026-04-29).** Web + RN narrowed to `Promise<SignedUrlResult> \| SignedUrlResult` (no plain string); Swift typealias became `@Sendable (String) async throws -> SignedUrlResult` with a `DispatchSemaphore`-bridge inside the C-API wrapper. Kotlin (`fun interface … fun resolve(key: String): SignedUrlResult`) deliberately left synchronous — matches the C++ download-thread invocation model; coroutine consumers can `runBlocking` inside their resolver if needed. Flutter + Capacitor were already canonical. | `packages/media-cache/src/types.ts`; `packages/media-cache/src/signed-url.ts`; `media-cache-react-native/src/types.ts`; `media-cache-react-native/src/MediaCache.ts`; `MediaCacheKit/Sources/MediaCacheKit/MediaCache.swift`. |
| **B5** | `GetOptions` (per-request) field set | **Web `CacheRequestOptions`** is the superset: `body` / `method` / `signal` / `onCancel` / `onProgress` / `filename` / `naming` / `version` / `priority` / `strategy` / `ttl` / `tags` / `headers` / `cacheKey` / `pinned` / `includeQueryString` / `ignoreServerHeaders` / `resolveSignedUrl` / `retry`. **RN:** subset — no `signal` / `body` / `method` / `onCancel` / `filename` / `naming` / `version`. **Capacitor:** similar subset to RN. **Flutter:** subset *and* missing `pinned`. **Swift / Kotlin:** native subset (have `pinned`, no `priority` exposed even though C++ `GetOptions::priority` exists). | Same `types.ts` files for each binding. |
| **B6** | `CachedMedia.json()` return type | **TS (web / RN / Cap):** `Promise<T>` generic. **Swift:** dual overload — `func json() throws -> Any` *and* `func json<T: Decodable>(_:) throws -> T`. **Kotlin:** `fun json(): JSONObject` + separate `fun jsonArray(): JSONArray`. **Dart:** `Future<Map<String, dynamic>>` + separate `Future<List<dynamic>> jsonList()`. | `packages/media-cache/src/types.ts`; `MediaCacheKit/.../MediaCache.swift:351-359`; `mediacache-android/.../MediaCache.kt:288-298`; `flutter_media_cache/lib/src/media_cache_io.dart:889-919`. |
| **B7** | Lower-level RN snapshot `StoreEntry.uri` vs higher-level `CachedMedia.src` | `useCachedEntry` returns `StoreEntry` with `.uri` (legacy field, never renamed in Stage 5). `useCachedMedia` returns `{ src, … }`. Two fields on adjacent JS surface for the same concept. | `packages/media-cache/src/react-native/use-cache-state.ts:31-39`. |

### L1. Staging order (recommended)

The data-only renames (B1, B2, B7) land first because they're cheap and
unblock everything downstream that has to refer to the new names. Surface
shape changes (B3, B4, B5, B6) follow in dependency order.

#### Stage B1 + B2 — Field-name canonicalisation + sentinel unification

**Decision required up-front (chooses the one canonical name for every
binding):**

| Concept | Option α — **align native to web** | Option β — **align web to native** | Recommendation |
|---|---|---|---|
| Default TTL field | `defaultTtl` everywhere | `defaultTTL` everywhere | β — already 5/6 bindings |
| Cache size | `maxCacheSize` | `maxSizeBytes` | β — explicit unit, 5/6 already |
| Cleanup cadence | `cleanupInterval` (ms) | `cleanupIntervalMs` | β — explicit unit, 4/6 already |
| Concurrency | `concurrency: { maxConcurrent }` | `maxConcurrentDownloads` (flat) | β — flat is friendlier in the bindings; web nesting was speculative. **Also delete the `ConcurrencyConfig` wrapper entirely on web** — after the §J cleanup it only carries this single field, so the wrapper buys nothing and just adds an extra dot in every config example. |
| "Use server headers" sentinel | `undefined` / `null` | `-1` | α — `undefined` is more idiomatic in TS/Dart and Swift/Kotlin Optional types support `nil`/`null` cleanly. Drop the `-1` magic number. |

Rough scope (under recommendation):

- **Web `MediaCacheConfig`** (`packages/media-cache/src/types.ts`): rename `defaultTtl → defaultTTL`, `maxCacheSize → maxSizeBytes`, `cleanupInterval → cleanupIntervalMs`. **Flatten + delete `concurrency`:** drop the `ConcurrencyConfig` wrapper (`packages/media-cache/src/types.ts:277-290`) entirely; the single remaining `maxConcurrent` field becomes a top-level `maxConcurrentDownloads: number | null` on `MediaCacheConfig`. Reasoning: after the §J cleanup of `maxConcurrentPerHost` + `maxBandwidth`, `ConcurrencyConfig` is a one-field wrapper — nothing to group, no future fields planned (per-host throttling is HTTP/2's job, bandwidth shaping is a `PlatformHttp` / `request` concern). Mirrors the native bindings, which already use a flat field. Cross-cutting touch points: every `cfg.concurrency?.maxConcurrent` read in `packages/media-cache/src/queue.ts`, `media-cache.ts`, `download-manager.ts`, the React Native JS-backend factory, and ~25 test sites; bridge serialisation in `media-cache-react-native/src/MediaCache.ts` and `capacitor-media-cache/src/web.ts` (already write the flat key). Update `media-cache.ts` consumers + `factory.ts`. ~30 sites in core.
- **Swift / Kotlin** — switch the `-1`-as-sentinel TTL to `Optional<Int64>` (`Int64?`) / `Long?` and treat `nil` as "use headers". `0` continues to mean "always revalidate". Internal C++ wire still uses `-1`; the bindings' `toNative()` helpers translate. ~6 sites total.
- **Codegen / wire compatibility:** the JSON sent to the C++ core uses the *unsuffixed* names today (`defaultTTL`, `maxSizeBytes`, `cleanupIntervalMs`, `maxConcurrentDownloads`). Aligning the **web JS binding** to native names means the JS wire payload is now consistent with every other binding — no special-casing in `MediaCacheConfigBridge`.
- **Tests:** `packages/media-cache` Vitest suite (about 80 sites mention the four field names), demo site, all 5 tester apps' `TestRunnerScreen.tsx` / `TestRunnerPage.tsx`.
- **README:** every "Full configuration surface" example + the §15c table; remove the C19 diff table introduced today (no longer applicable once the names match).
- **Breaking changes called out in CHANGELOG:** 4 renames, 1 sentinel flip.
- **Estimated effort:** 1 focused day.

#### Stage B3 — `StatusCodeRetryConfig` shape unification ✅ Closed (2026-04-29, option β / "Option A")

Implementation: narrowed `StatusCodeRetryConfig` to the 3 fields the C++
engine's `StatusCodeRetryPolicy` actually consumes (`retry` / `backoffMs` /
`maxRetries`) on every binding. Surfaced a silent bug — the wide RN/Flutter
shape declared 6+ fields whose JSON keys the C++ JSON parser silently dropped
(or mapped to nothing because the key name didn't match — e.g. Flutter emitted
`backoffDelay` per-status while the engine looked for `backoffMs`). Now the
type system rejects those fields at compile time so the misconfiguration
surfaces immediately. The parent `RetryConfig` (HTTP-lane + transport-lane
cache-wide policy) is untouched — only the per-status override was narrowed.

Files actually touched (vs the half-day estimate):

- `media-cache-react-native/src/types.ts` — interface narrowed.
- `flutter_media_cache/lib/src/types.dart` — class narrowed; `toJson()` now
  emits the engine's canonical keys (`retry` / `backoffMs` / `maxRetries`)
  instead of `enabled` / `backoffDelay` / etc.
- `flutter_media_cache/test/media_cache_channel_test.dart` — fixture +
  assertion switched to the 3-field shape.
- `README.md` — RN §Retry "expanded mirror" paragraph removed; RN + Flutter
  retry examples switched to the 3-field shape; inline comments at the
  full-config-surface examples (lines 821-826 RN, 1003 Flutter) updated.
- `PRE_RELEASE_AUDIT.md` (this file).

No core-engine, Capacitor, Swift, Kotlin, or web changes — those bindings
already used the canonical 3-field shape. RN's `serializeConfig` is a
`JSON.stringify(config.retry)` pass-through, so narrowing the input type was
sufficient to fix RN wire output. Verification: 1335/1335 web Vitest pass,
58/58 RN Vitest pass, 64/64 Flutter `flutter test` pass; RN `tsc --noEmit` and
Flutter `dart analyze` clean (modulo unrelated pre-existing warnings).

#### Stage B4 — `SignedUrlResolver` signature unification ✅ Closed (2026-04-29, option β)

Implementation: every binding now accepts `SignedUrlResult` either
synchronously or asynchronously (no plain-string overload). Swift's
synchronous closure became `@Sendable (String) async throws ->
SignedUrlResult` — the runtime model now matches every other binding (JS /
Dart / Capacitor all `await` the resolver before invoking native).

Files actually touched:

- `packages/media-cache/src/types.ts` — `SignedUrlResolver` narrowed to
  `Promise<SignedUrlResult> | SignedUrlResult`.
- `packages/media-cache/src/signed-url.ts` — `normalizeResolverResult` lost
  its bare-string branch; now exclusively fills in `expiresAt` from the
  signed-URL query string when the resolver omitted it.
- `packages/media-cache/src/__tests__/signed-url.test.ts` — "wraps string
  result" test removed; AWS auto-parse-from-string test rewritten as
  auto-parse-from-`{url}`.
- `packages/media-cache/src/__tests__/media-cache.test.ts` — 403-re-resolve
  fixture switched from bare strings to `{url}` objects.
- `media-cache-react-native/src/types.ts` — same narrow.
- `media-cache-react-native/src/MediaCache.ts` — inline `normalize()` helper
  (the only consumer of the bare-string branch in RN) deleted; resolver
  results read directly via `result.url`.
- `MediaCacheKit/Sources/MediaCacheKit/MediaCache.swift` — typealias became
  `@Sendable (String) async throws -> SignedUrlResult`; new internal
  `bridgeAsyncResolver(...)` bridges the async closure to the synchronous
  `MCSignedUrlResolverBlock` shape via `DispatchSemaphore` (the C++ download
  thread blocks until the user's async resolver completes — same threading
  model the JS/Dart bindings have always used). Both call sites
  (cache-construction + per-request `get`) updated to use the helper.
- `README.md` — three full-config-surface inline comments updated (web 484,
  RN 847, Swift 1841).
- `PRE_RELEASE_AUDIT.md` (this file).

**Out of scope intentionally:** Kotlin's `fun interface SignedUrlResolver`
stays synchronous. The JNI bridge invokes it directly from the C++ download
thread, which is the existing contract; Kotlin coroutine consumers can wrap
with `runBlocking { … }` inside their resolver if they need to call
`suspend` code. Flutter `Future<SignedUrlResult> Function(String)` and
Capacitor `SignedUrlResult | Promise<SignedUrlResult>` were already
canonical and untouched.

Verification: 1334/1334 web Vitest pass (was 1335 — one bare-string test
removed), 58/58 RN Vitest pass, 106/106 Capacitor Vitest pass, 124/124
Swift `swift test` pass, 64/64 Flutter `flutter test` pass, Kotlin JVM
`:mediacache-android:test` BUILD SUCCESSFUL; `tsc --noEmit` clean across
all three TS packages.

#### Stage B5 — `GetOptions` field-set parity

The biggest cross-cutting change. Two sub-decisions:

1. **Which web-only fields graduate to native bindings?**
   - `body` / `method` — only useful for non-GET requests; native cache pipelines only support GET (cf. retry section limitation). **Stay web-only.**
   - `signal: AbortSignal` — already wired in JS core; native bindings could expose a `cancellationToken` equivalent. RN already supports cancellation via `DownloadHandle.cancel()` returned by the JS-level `MediaCache.get()`; the lower-level TurboModule doesn't take a signal. **Recommend: keep as-is — different abstraction (handle vs token), not a parity gap.**
   - `onProgress` / `onCancel` — JS callbacks, not transferable across native bridges. **Stay web-only.**
   - `filename` / `naming` / `version` — used by web's optional rename-on-store path; native cache key derivation handles these via `cacheKey`. **Stay web-only.**
   - `priority` — exposed in C++ `GetOptions::priority`, surfaced on RN/web/Cap, **dropped on Swift / Kotlin / Flutter**. **Recommend: add to all native bindings.** ~2 fields × 3 bindings.
2. **Which native-only quirks get cleaned up?**
   - **Flutter `GetOptions` missing `pinned`** — already in C++ + every other binding. **Add to Flutter.**
3. **Field-name canonicalisation already covered by B1.**

- **Recommendation:** add `priority` to Swift + Kotlin + Flutter `GetOptions`; add `pinned` to Flutter `GetOptions`. Web-only fields stay web-only — they're inherently web-shaped (callbacks / signals / blob bodies). Document the line between "shared" and "web-only" in a §K-style appendix.
- **Files touched:** `MediaCacheKit/.../MediaCache.swift` (`GetOptions`), `mediacache-android/.../MediaCache.kt`, `flutter_media_cache/lib/src/types.dart`, JSON serialisation in each, tests, README §Per-request options for those three SDKs.
- **Estimated effort:** half day.

> **Closed 2026-04-29.** Two cross-cutting gaps closed in one commit:
>
> 1. **`priority`** added to Swift, Kotlin, Flutter, **and Capacitor**
>    `GetOptions` (the original audit missed Capacitor — it had `priority`
>    on `enqueueDownload` but not on per-request `cache.get()`, same as
>    Swift / Kotlin / Flutter). Required extending the C-API
>    `mc_get_options_t` struct (added a new `int priority` field at the end
>    of the struct, sentinel: any value outside `0..3` falls through to the
>    C++ default `Normal`) plus its propagation in `optsFromC` via the
>    existing `intToPriority(int)` helper.
> 2. **`pinned`** added to Flutter `GetOptions` (Dart had the `McGetOptions`
>    FFI struct field already but was hard-coded `optsPtr.ref.pinned = 0`
>    in `_getNative`; now reads from `opts.pinned`).
>
> Files touched:
>
> - **C-API (canonical + sync target):** `libmediacache/include/mediacache/mediacache.h`,
>   `libmediacache/src/mediacache_capi.cpp`. Synced via `make sync-cpp` to
>   `MediaCacheKit/libmediacache/`.
> - **Swift:** `MediaCacheKit/Sources/CMediaCache/include/MCNativeCache.h`
>   (`MCGetOptions.priority` ObjC property),
>   `MediaCacheKit/Sources/CMediaCache/MCNativeCache.mm` (init default `1`
>   = Normal, propagation in `get:options:`),
>   `MediaCacheKit/Sources/MediaCacheKit/MediaCache.swift`
>   (`GetOptions.priority: DownloadPriority = .normal`, init param,
>   `mcOpts.priority = Int32(options.priority.rawValue)`).
> - **Kotlin:** `mediacache-android/src/main/java/com/mediacache/NativeBridge.kt`
>   (added `priority: Int` to `external fun get`),
>   `mediacache-android/src/main/cpp/jni_bridge.cpp` (added `jint priority`
>   to JNI signature + propagation),
>   `mediacache-android/src/main/java/com/mediacache/MediaCache.kt`
>   (`GetOptions.priority: DownloadPriority = DownloadPriority.NORMAL`,
>   pass-through in both `get` and `getBlocking`).
> - **Flutter:** `flutter_media_cache/lib/src/types.dart`
>   (`GetOptions.priority` + `GetOptions.pinned`),
>   `flutter_media_cache/lib/src/bindings.dart`
>   (`McGetOptions.priority` FFI field at end of struct for ABI-additive
>   ordering),
>   `flutter_media_cache/lib/src/media_cache_io.dart` (set
>   `optsPtr.ref.priority = opts.priority.value` and
>   `optsPtr.ref.pinned = opts.pinned ? 1 : 0` — was previously hard-coded `0`).
> - **Capacitor:** `capacitor-media-cache/src/definitions.ts`
>   (`GetOptions.priority?: DownloadPriority`),
>   `capacitor-media-cache/src/web.ts` (forward to inner web-shim
>   `cache.get()`),
>   `capacitor-media-cache/ios/Plugin/MediaCachePlugin.swift` (read
>   `opts["priority"]`, `mapPriority(...)`, pass to Swift `GetOptions`),
>   `capacitor-media-cache/android/.../MediaCachePlugin.kt` (read
>   `opts.optString("priority", "normal")`, pass to Kotlin `GetOptions`).
> - **README:** Swift / Kotlin / Flutter §"Per-request options" examples
>   updated to include `priority`. Flutter example also adds `pinned`. New
>   parity-table rows for `priority` and `pinned` confirming Yes across
>   every binding (with "added 2026-04" markers on the four bindings that
>   gained the field).
>
> **Sentinel semantics for `mc_get_options_t.priority`:** values `0..3`
> (matching the existing `DownloadPriority` enum) are passed through;
> anything else (including `-1`, `INT_MIN`, accidental `calloc`-zero) is
> ignored and the C++ engine's default (`Normal`) wins. This keeps the
> field ABI-additive — old hosts that don't recompile against the new
> struct continue to work as long as the new tail bytes are zero (which
> Capacitor's TypeScript serialisation, Swift's `MCGetOptions.init`, and
> Flutter's `calloc<McGetOptions>()` all guarantee).
>
> Verification:
>
> - libmediacache C++: 566/566 tests pass (`mediacache_tests`).
> - Swift: 124/124 tests pass (`swift test`).
> - Kotlin JVM: BUILD SUCCESSFUL (`./gradlew :mediacache-android:test`).
> - Flutter: 64/64 tests pass (`flutter test`).
> - Web: 1334/1334 tests pass (`packages/media-cache && vitest run`).
> - RN: 58/58 tests pass (`media-cache-react-native && vitest run`).
> - Capacitor: 106/106 tests pass + `tsc --noEmit` clean.

#### Stage B6 — `CachedMedia.json()` return-type unification

The TS bindings already have `Promise<T>` with a generic for typed JSON.
Native bindings have ergonomic-but-divergent return types
(`JSONObject`/`JSONArray` on Kotlin, `Map`/`List` on Dart, `Any`/`Decodable`
on Swift). Two ways to converge:

- **Option α — generic-typed JSON everywhere.** Add a generic to Kotlin (`fun <T> json(): T` parsing into a passed-in serializer or `Codable`-equivalent) and Flutter (`Future<T> json<T>(T Function(Map) fromJson)`). Aligns with `<T = unknown>()` on the TS side. Cons: Kotlin has no typed-JSON-decode primitive without bringing in Moshi/Kotlinx-Serialization (which would be a new public dep).
- **Option β — keep platform-idiomatic shapes, document the split.** Each binding returns the most idiomatic type for the language. Pros: zero new deps, matches what users expect. Cons: cross-platform docs need to call out the difference (already done by the C19 README sweep).
- **Recommendation:** **β.** This isn't drift, it's idiomatic API design. Align *naming* (every binding has `data() / text() / json() / jsonArray()|jsonList()`) — already done in C19. Don't try to force a generic JSON return on bindings whose host language doesn't have a free typed-decode primitive.
- **Estimated effort:** zero — already aligned by name; just lock the inventory in a §15c-style table.

> **Closed 2026-04-29.** Inventory locked in `README.md` §"Reading cached
> data directly" (subsection "Body-method return types across bindings").
> Full surface confirmed:
>
> | Binding | `data()` | `text()` | `json()` | Array helper |
> |---|---|---|---|---|
> | Web `media-cache` | `Promise<ArrayBuffer>` | `Promise<string>` | `Promise<T>` (generic) | (folds into `json<T extends unknown[]>()`) |
> | RN `media-cache-react-native` | `Promise<ArrayBuffer>` | `Promise<string>` | `Promise<T>` (generic) | (same) |
> | Capacitor `capacitor-media-cache` | `Promise<ArrayBuffer>` | `Promise<string>` | `Promise<T>` (generic) | (same) |
> | Swift `MediaCacheKit` | `Data` | `String` | `Any` (untyped) **+** `T: Decodable` overload | (use `Decodable` with `[T]`) |
> | Kotlin `mediacache-android` | `ByteArray` | `String` | `org.json.JSONObject` | `org.json.JSONArray` |
> | Flutter `flutter_media_cache` | `Uint8List` | `String` | `Map<String, dynamic>` | `List<dynamic>` |
>
> Source-of-truth call-sites verified against:
>
> - `packages/media-cache/src/types.ts:419-420`
> - `media-cache-react-native/src/types.ts:186-187`
> - `capacitor-media-cache/src/definitions.ts:459-460`
> - `MediaCacheKit/Sources/MediaCacheKit/MediaCache.swift:354-360` (two
>   `json` overloads — untyped `Any` via `JSONSerialization.jsonObject` and
>   typed `Decodable` via `JSONDecoder`).
> - `mediacache-android/src/main/java/com/mediacache/MediaCache.kt:298-301`
>   (`json()` and `jsonArray()`).
> - `flutter_media_cache/lib/src/media_cache_io.dart:908,915` and
>   `media_cache_stub.dart:132-133` (`json()` and `jsonList()`).
>
> No code changes, no test changes — names are already aligned (C19); the
> README table now locks the return-type split so future contributors
> can't "fix" the divergence by mistake.

#### Stage B7 — RN `StoreEntry.uri` → `src` rename

> **Closed 2026-04-29.** Drop-in rename inside the JS core: `StoreEntry.uri →
> StoreEntry.src` so the lower-level snapshot row matches the higher-level
> `useCachedMedia(...).src`, the `CachedMedia.src` returned by `cache.get()` /
> `backend.get()`, the Capacitor watcher, and the Flutter
> `MediaCache.watch()` Stream. Sites updated:
>
> - `packages/media-cache/src/state-store.ts` — interface field + 4 internal
>   mutations (initial snapshot, refresh merge, resolve cache-hit guard,
>   resolve completion).
> - `packages/media-cache/src/react-native/backend-store.ts` — 6 sites
>   (`backendEntryToStoreEntry`, resolve cache-hit guard, post-resolve write,
>   post-resolve fallback write, 403-retry write, `createPlaceholderEntry`).
> - `packages/media-cache/src/react-native/use-cache-state.ts` —
>   `EMPTY_ENTRY`, both `entry.uri` reads in `useCachedEntry`, `useEffect`
>   dep array, JSDoc.
> - `packages/media-cache/src/react-native/use-cached-media.ts` — every
>   `entry.uri` read in `deriveVersion`, `useCachedMedia`, `deriveStatus`,
>   `toCachedMedia`, plus inline JSDoc references.
> - `packages/media-cache/src/react-native/hooks.ts` — bonus rename of
>   `UseCachedVideoResult.uri → src` (legacy hook exposing the same concept).
> - Tests: `state-store.test.ts`, `react-native/__tests__/use-cached-entry.test.tsx`,
>   `use-cached-media.test.tsx`, `backend-store.test.ts`, `rn-hooks.test.tsx`.
> - `test-app-rn/src/screens/TestRunnerScreen.tsx` — `snapshotDerived` +
>   `waitForResolveCached` + comment that previously called out the
>   `entry.uri ↔ result.src` rename split (now collapsed since both are `src`).
> - README §RN hooks `useCachedEntry` example + StoreEntry-fields table.
>
> **Out of scope (intentionally):** the JS-side `BackendCachedMedia` wire
> format already uses `src`; the C++ struct field `r.uri` consumed by
> `media-cache-react-native/ios/MediaCacheModule.mm` and
> `capacitor-media-cache/src/web.ts:255` is the *native bridge* surface and
> retains its existing alias-fallback (defensive `.src ?? .uri`) for
> forward/backward compat — that's a separate (Bucket C-level) C++/native
> rename and not part of B7's JS-only mass-rename. Verified: all unit tests
> pass (Web 1334 pass, RN 58 pass), `tsc --noEmit` is clean for both
> `packages/media-cache` and `media-cache-react-native` (modulo pre-existing
> `@types/react` and `CachedVideo` lints which are tracked separately).

#### Stage B5 + B-pinned — cross-platform E2E coverage for `priority` / `pinned`

> **Added 2026-04-29.** Once §B5 closed the `GetOptions` field-set parity
> on Swift / Kotlin / Flutter / Capacitor (added `priority` everywhere;
> added `pinned` to Flutter), four of the six bindings still had no
> end-to-end test that *exercised* those fields against a real native
> engine. Web had `queue.test.ts` "processes high priority before low
> priority" for `priority` (a length-only check that would pass even if
> priority were ignored entirely), and `pin-unpin.test.ts` for the
> metadata flag plus `eviction-policy.test.ts` "Pinned entries" at the
> `MetadataStore` layer (no e2e through `cache.get(url, { pinned: true })`).
> Swift/Kotlin had `pinned` covered via `testPinnedEntrySurvivesEviction` /
> `EvictionInstrumentedTest.pinnedEntrySurvivesEviction`. Everything else
> was untested. Ten new E2E cases land here (8 native + 2 web/JS Playwright):
>
> **Priority queue ordering** — same shape on every binding: configure
> a cache with `maxConcurrentDownloads = 1`, park slot 0 with a slow
> blocker (server-side `__delay_ms=1500` for JS bindings, `setBodyDelay`
> on `MockWebServer` for Kotlin, `enqueue(_, delay:)` on the SwiftPM
> `TestHTTPServer` for Swift), then enqueue three siblings at low /
> normal / high in inverse priority order and assert completion order
> = `[high, normal, low]`. This proves the C++ `DownloadManager`'s
> `priority_queue<QueueEntry>::top()` ordering is wired through every
> binding's `mc_get_options_t.priority` mapping.
>
> | Binding | Test |
> |---|---|
> | Swift  | `MediaCacheKitTests/MediaCacheTests.swift::MediaCacheGetOptionsTests.testPriorityOrderingDrivesQueueOrder` |
> | Kotlin | `mediacache-android/src/androidTest/java/com/mediacache/MediaCacheInstrumentedTest.kt::priorityOrderingDrivesQueueOrder` |
> | RN     | `test-app-rn/src/screens/TestRunnerScreen.tsx::getoptions-priority-ordering` op + `test-app-rn/e2e/cache-integration.test.ts` "GetOptions.priority: high → normal → low …" |
> | Capacitor | `test-app-ionic/src/pages/TestRunnerPage.tsx::getoptions-priority-ordering` op + `.maestro/58-getoptions-priority-ordering.yaml` flow |
> | Flutter | `test-app-flutter/integration_test/get_options_test.dart` "GetOptions(priority): high → normal → low …" |
> | Web (Playwright) | `packages/media-cache/e2e/priority-pinned.spec.ts` "high → normal → low completion order under maxConcurrentDownloads=1" — uses a new `?delay=N` query param on the Vite `/cdn/bench/*` route to build a real slow blocker, so the JS `DownloadQueue.insertByPriority` is asserted on real-browser timing rather than vitest fake-fetch length checks |
>
> **Pinned eviction-resistance via `GetOptions.pinned: true`** — same
> shape on RN / Capacitor / Flutter (Swift + Kotlin already had
> equivalent cases): cache sized so the pinned 20 KB asset + one
> 30 KB sibling fits but the 4th `get()` forces eviction. Pin asset A
> at fetch time via `GetOptions.pinned: true`, fetch B/C/D unpinned,
> assert `has(pinned/a) === true` + `getEntry(pinned/a).pinned === true`
> + at least one `free/*` entry was evicted. This is the canonical
> regression guard for the pre-B5 Flutter bug where `mc_get_options_t.pinned`
> was hardcoded to `0` at the C ↔ Dart FFI boundary.
>
> | Binding | Test |
> |---|---|
> | RN     | `test-app-rn/src/screens/TestRunnerScreen.tsx::getoptions-pinned-survives-eviction` op + matching e2e assertion |
> | Capacitor | `test-app-ionic/src/pages/TestRunnerPage.tsx::getoptions-pinned-survives-eviction` op + `.maestro/57-getoptions-pinned-survives-eviction.yaml` flow |
> | Flutter | `test-app-flutter/integration_test/get_options_test.dart` "GetOptions(pinned: true): fetch-time pinned entry survives forced eviction" |
> | Web (Playwright) | `packages/media-cache/e2e/priority-pinned.spec.ts` "fetch-time pinned entry survives forced eviction" — overflows `maxSizeBytes: 8000` with 6 unpinned `/cdn/bench/*` entries (~2 KB each), asserts pinned URL still resolves via `cache.has` + `getMetadataSync().pinned === true` AND at least one unpinned entry was actually evicted (the second assertion makes the test non-vacuous if pinning ever silently becomes a no-op) |
>
> Verified: Swift `testPriorityOrderingDrivesQueueOrder` passes in
> 1.08 s (priority queue reorders 3 pending requests behind 1 s blocker
> as expected); `swift build` clean; Kotlin `compileDebugAndroidTestKotlin`
> clean; `dart analyze test-app-flutter/integration_test/` clean (only
> a pre-existing unused-variable warning in `media_cache_test.dart`
> survives); test-app-rn `tsc --noEmit` clean (only pre-existing
> `body-cache-hit-bytes-match` null-check noise survives); test-app-ionic
> `tsc --noEmit` clean against the freshly-rebuilt
> `capacitor-media-cache-1.0.0.tgz` (B5's `priority?: DownloadPriority`
> on `GetOptions` is now visible to consumers via `make install-test-app-ionic`);
> full `make test-js-e2e` Playwright suite passes 206/206 in ~30 s
> including both new web/JS specs (priority ordering: 1.6 s,
> pinned-survives-eviction: 81 ms); full `make e2e-android` and
> `make e2e-ios` suites green across native, RN, Flutter, and Capacitor
> (the `e2e-rn-android` priority test surfaced and we fixed three
> missed B5 bridge sites — see commit `2e4cd24` — the JS `nativeOpts`
> was silently dropping `priority`, the RN `MediaCacheModule.{kt,mm}`
> bridge wasn't reading it, and `FlutterMediaCachePlugin.kt::handleGet`
> was calling `NativeBridge.get(...)` without the new trailing
> `priority` arg, breaking `compileDebugKotlin`).
> See TEST_MATRIX.md rows **get() with pinned option** and **Download queue / priority**
> for the full per-binding inventory.

### L2. Total cost & sequencing

| Stage | Effort | Breaking | Pre-req |
|---|---|---|---|
| B1 | 1 day | yes (web) | — |
| B2 | (folds into B1) | yes (Swift/Kotlin) | B1 |
| B3 | half day | yes (RN/Flutter) | — |
| B4 | half day | yes (web/RN) | — |
| B5 | half day | yes (Swift/Kotlin/Flutter) | — |
| B6 | zero | — | — |
| B7 | 1 hour | yes (RN web/RN-native users of `useCachedEntry`) | — |

**Total ≈ 2.5 days** focused work, all in the pre-release window. Each stage
ships as one commit with regenerated codegen, full test runs across
`pnpm test` + Vitest + tester-app E2E (`make e2e-ios e2e-android`), and a
CHANGELOG entry under "Breaking changes — pre-release".

---

## M. `MediaCache.put(url|null, data, options)` — cross-SDK rollout (2026-05-01)

**Context.** The JS `media-cache` engine had a `put()` for some time but no
other binding exposed it; native users of MediaCache (RN, Flutter, Capacitor,
Swift, Kotlin) had no way to insert pre-fetched bytes without smuggling them
through a fake `fetch` resolver. This section closed that gap and, in the
process, formalised the "request defaults persist on the entry" invariant that
the strategy engine had been carrying implicitly.

### M0. Surface

```
cache.put(url: string | null, data: ArrayBuffer | Uint8Array, options?: CacheRequestOptions)
   → Promise<string>   // returns the resolved cache key
```

- `url: null` is allowed and signals a **key-only entry**: `options.cacheKey`
  is mandatory in that case (every binding throws `ArgumentError` /
  `IllegalArgumentException` / `PUT_INVALID` synchronously). Key-only entries
  are evicted on TTL expiry and **never refetched** — there's nothing to fetch.
- `options` is the same `CacheRequestOptions` shape `get()` accepts. The
  persistable subset (strategy / priority / headers / credentials / naming /
  ignoreServerHeaders / includeQueryString / retry) is written onto
  `entry.requestDefaults` and replayed on every later refetch via the 3-tier
  resolver: **call > entry.requestDefaults > cache config**.
- `resolveSignedUrl` is intentionally **not** persisted — it's a JS function
  and stays a per-call / cache-config concern only.
- Last-write-wins: every successful `put()` *or* `get()` updates
  `entry.requestDefaults`, deep-merged at field-level so callers don't have
  to re-specify everything on every call.

### M1. What landed

| Layer | What changed | Test anchor |
|---|---|---|
| **JS core** | `media-cache.ts::put()` accepts `(url \| null, data, opts)` and writes `requestDefaults`; `metadata-store.ts` round-trips the new fields; `strategies.ts::resolveFetchContext` implements the 3-tier merge replacing the old 2-tier path. | `packages/media-cache/src/__tests__/put*.test.ts` (~12 cases) + `resolve-fetch-context.test.ts` |
| **C++ core** | `MediaCache::put` mirrors the JS contract; `CacheEntry` extended with `requestDefaults`-equivalent fields (persisted + loaded by `CacheIndex`); `strategy_engine.cpp::resolveFetchContext` matches the JS merge. | `libmediacache/tests/put_test.cpp` (5 cases) |
| **C-API** | `mc_put`, `mc_put_options_t`; `mc_get_options_t` extended with the persistable fields + `strategySet` / `prioritySet` flags; `mc_entry_t` carries the persisted defaults. Retry crosses as JSON to keep the C surface stable. | `libmediacache/tests/c_api_test.cpp` |
| **Android (mediacache-android)** | `NativeBridge.put` JNI; Kotlin `MediaCache.put` / `putBlocking` + `PutOptions`; entry parsing surfaces `requestDefaults`. | JVM `PutOptionsParsingTest` + instrumented `MediaCachePutInstrumentedTest` |
| **iOS (MediaCacheKit)** | ObjC++ `MCNativeCache.put`; Swift `MediaCache.put(_:data:options:)` + `PutOptions` + `RequestDefaults`. | `MediaCachePutTests.swift` (5 cases) |
| **React Native bridge** | `MediaCacheModule.{kt,mm}::put` (base64 wire); JS `MediaCache.put` + `MediaCacheBackend.put` for both JS + native backends. | Detox 5 ops in `TestRunnerScreen.tsx` |
| **Flutter** | `FlutterMediaCachePlugin.{kt,mm}::handlePut`; Dart FFI `mc_put` binding; `MediaCache.put` facade with the cross-SDK guard; `RequestDefaults.fromMap` + `_requestDefaultsFromStruct`. | `media_cache_channel_test.dart put()` (5 cases) + `integration_test/put_test.dart` (5 device cases) |
| **Capacitor** | `definitions.ts` adds `PutOptions` + `RequestDefaults`; web shim delegates to JS engine; iOS/Android plugin handlers; JS proxy serialises `Uint8Array \| ArrayBuffer` to base64 before crossing the bridge. | `index-proxy.test put` (5) + `web-integration.test put` (5) + `.maestro/59-61-put-*.yaml` (3 device flows) |
| **Docs** | New § "Inserting Entries Manually — `put()`" in README between Cache Strategies and Eviction; TEST_MATRIX.md flips the `put` rows green and adds a `put (url=null, cacheKey-only)` row; this PRE_RELEASE_AUDIT entry. | — |

### M2. Behavioural notes / edge cases pinned by tests

- **C++ eviction divergence** — the `UrlFullExpired_RefetchesUsingStoredHeaders`
  case originally written for the C++ suite tripped over the C++ engine's more
  aggressive `checkAndEvict` (it removes hard-expired entries before the
  fetch leader fires, so `requestDefaults` never get a chance to be replayed).
  Replaced with `UrlFullSwrEntry_PreservesRequestDefaultsAcrossRevalidate`
  which exercises the same property under SWR (where stale entries stick
  around). The JS engine, which doesn't pre-evict that aggressively, continues
  to cover the hard-expiry refetch path directly.
- **Tristate booleans on the wire** — `ignoreServerHeaders` and
  `includeQueryString` cross the C-API as `int -1 / 0 / 1` so the resolver
  can distinguish "JS did not set this" from "JS set it false". Same trick on
  every binding that mirrors the C struct (Dart FFI, JNI, ObjC++).
- **`strategySet` / `prioritySet` sentinels** — added to `mc_get_options_t` so
  the resolver can tell apart "JS explicitly chose `cache-first`" from "JS
  didn't set anything, fall through to the cache config". Old `get()` paths
  that don't set the flags still work (they default to "set" for backwards
  compat).
- **No bridge-crossing for the data on web** — Capacitor's web shim just
  hands the `Uint8Array` straight to the JS engine; the base64 round-trip is
  reserved for the native bridges where the JSON codec can't carry typed
  arrays.

## N. RN binary `put` — JSI write fast path (zero-copy `__mc_writeBytes`) (2026-05-03)

**Context.** § M shipped `put(url|null, data, opts)` cross-SDK with a single
wire format on React Native: bytes were always base64-encoded in JS,
JSON-marshalled, shipped over the async bridge, decoded on native, then
written into the cache. That path is correct on every RN runtime (old arch +
JSC, new arch + Hermes, bridgeless), but it pays a ~33 % transit cost (base64
expansion) plus two synchronous JS-thread CPU passes (encode in JS, decode in
ObjC++/Kotlin). Multi-MB puts (offline-first asset pre-warming, signed-payload
boot caches, downloader hand-off) compounded the overhead noticeably. The
read side already had a JSI fast path (`globalThis.__mc_readBytes`, see § C18)
delivering zero-copy `ArrayBuffer`s on every RN configuration; the write side
was the missing symmetric mirror.

**Design.** Mirror the read fast path exactly. A new synchronous JSI host fn
`globalThis.__mc_writeBytes(instanceId, urlOrNull, ArrayBuffer, options) ->
string` reads the JS-heap `ArrayBuffer` via `jsi::ArrayBuffer::data(rt)`
(zero-copy, valid for the duration of the host fn), walks the options
object field-by-field via JSI (no JSON intermediary, no `nlohmann_json`
dependency on the consumer side), looks the cache instance up via a
process-wide `mediacache::rn::InstanceRegistry`, and calls
`cache->put(url, bytes, size, opts)` directly. The C++ `put` does its own
memcpy into the `RangeStore` and returns the resolved cache key. Whole
round-trip is one synchronous call on the JS thread — no JSON, no base64, no
bridge hop.

The bridge `put` is preserved as a fallback. The JS dispatcher in
`MediaCache.put()` checks `typeof globalThis.__mc_writeBytes === 'function'`
on every call (re-checked, never cached, so a late install lands
automatically), and falls back to `nm.put(instanceId, url, base64, options)`
when JSI isn't installed. The fallback path is unchanged from § M and exists
purely as a safety net for the microsecond window between TurboModule
construction and the eager `CallInvoker` JSI install on bridgeless new arch
(where `RCTBridge` is nil, so the synchronous `installJSI()` returns false
and the eager install runs from `getTurboModule:`), plus test environments
that mock the native module without JSI.

**Lifecycle.** `MediaCache` instances are registered with the C++
`InstanceRegistry` from `create()` (RN module's TurboModule method) right
after the C++ pointer is allocated, and unregistered from `destroy()`
*before* the C++ pointer is freed. The registry holds its own mutex (the
JSI host fn's `lookup` blocks just long enough to copy the pointer), so
racing JSI puts on the JS thread can never resolve a freed pointer. The
registry is process-wide (single static map) — multi-instance support comes
for free since instance IDs are integer-keyed.

**Cross-platform header lookup.** `JSIWriteBytesInstaller.cpp` and
`MediaCacheInstanceRegistry.cpp` need `mediacache/media_cache.h` +
`mediacache/strategy_engine.h` + `mediacache/retry_policy_json.h`, but the
include path differs by platform: iOS exposes them as a CocoaPods framework
(`<CMediaCache/mediacache/...>`), Android via the prefab (`<mediacache/...>`).
Single source of truth via `__has_include`:

```cpp
#if __has_include(<CMediaCache/mediacache/media_cache.h>)
#include <CMediaCache/mediacache/media_cache.h>
#else
#include <mediacache/media_cache.h>
#endif
```

Avoids per-platform `#ifdef __APPLE__` / `#ifdef __ANDROID__` and a
podspec/CMake-conditional source list.

**Per-package landing.**

| Surface | Implementation | Tests |
|---|---|---|
| **C++ shared installer** | `media-cache-react-native/cpp/JSIWriteBytesInstaller.{h,cpp}` (~243 LOC: host fn + per-field options walker mirroring iOS `optsFromDict` and Android `putOptionsFromMap`) + `MediaCacheInstanceRegistry.{h,cpp}` (~46 LOC: thread-safe `int → MediaCache*` map). One source compiled twice — once into the iOS `MediaCacheKit` consumer pod via `s.source_files` glob `cpp/**/*.{h,cpp}`, once into the Android prefab consumer's `react_codegen_mediacache.so` via the `LIB_SHARED_CPP_SRCS` glob in `android/src/main/jni/CMakeLists.txt`. | Vitest `put-dispatch.test.ts` (13 cases — see TEST_MATRIX entry) |
| **iOS install** | `ios/MediaCacheModule.mm` — `installWriteBytesBinding(runtime)` called from both the synchronous `installJSI()` (paper / bridge-ful new arch) AND the eager install scheduled from `getTurboModule:` via the `CallInvoker` (bridgeless new arch). Registers `MediaCache*` from `create:` / unregisters from `destroyInstance:`. | XCTest coverage transitive — `MediaCachePutTests` exercises `cache->put` end-to-end |
| **Android install** | `android/src/main/jni/mediacache_jsi.cpp` (~65 LOC) — JNI shim for `nativeInstallJSI` / `nativeRegisterInstance` / `nativeUnregisterInstance`. Kotlin `MediaCacheModule.kt` calls register from `create()` (after C++ pointer alloc) + unregister from `destroy()` (before `cache.destroy()` frees the pointer). Best-effort guards (`if (jniLoaded) try { ... } catch (_) {}`) so a stripped JNI build still works for everything except the JSI fast path. | Instrumented `MediaCachePutInstrumentedTest` exercises `cache.put` transitively |
| **Android Gradle** | `prefab true` in `android/build.gradle` `buildFeatures` block (consumes `mediacache-android` AAR's published prefab metadata). `find_package(mediacache-android REQUIRED CONFIG)` + `target_link_libraries(... mediacache-android::mediacache_jni)` in `android/src/main/jni/CMakeLists.txt` — same pattern the tester apps already used for `tester_plugins`. | Verified: `:app:externalNativeBuildDebug` BUILD SUCCESSFUL |
| **iOS pod** | `media-cache-react-native.podspec` already had `s.source_files = "ios/**/*.{h,m,mm}", "cpp/**/*.{h,cpp}"` — picks up the new `cpp/` files automatically. `MediaCacheKit` framework dep already in place; `__has_include` in the C++ files resolves to `<CMediaCache/mediacache/...>`. | Verified: `xcodebuild -workspace ... -scheme media-cache-react-native` BUILD SUCCEEDED |
| **JS dispatch** | `media-cache-react-native/src/MediaCache.ts` — `put()` calls `tryInstallJSI(this._nm)` (primes the install if first call), then checks `globalThis.__mc_writeBytes`. JSI path: handles `ArrayBuffer` (forwarded as-is), `Uint8Array` with non-zero `byteOffset` (`.slice()` to a tightly-packed buffer), base64 `string` (decoded in JS once via `base64ToArrayBuffer`). Bridge fallback path unchanged from § M. | Vitest `put-dispatch.test.ts` |
| **Spec doc** | `media-cache-react-native/src/NativeMediaCache.ts` — `put` doc-comment now describes the bridge as the **fallback** path; `installJSI()` doc-comment lists both bound globals. `media-cache-react-native/src/jsi-bridge.ts` — extended `WriteBytesJSI` type + `globalThis.__mc_writeBytes` declaration; `isJSIWriteBindingInstalled()` helper. Full two-tier dispatch chain documented in the file-level JSDoc. | — |
| **Detox e2e** | `test-app-rn/src/screens/TestRunnerScreen.tsx` — new op `put-binary-jsi-fast-path` instantiates `MediaCache.create()` directly (so the returned entries from `.get()` carry the body-method decorators), puts a 4 KB pattern fixture, snapshots `typeof globalThis.__mc_writeBytes === 'function'` AFTER the first put (gives the eager bridgeless install a JS-thread tick to land), and round-trips the bytes through `data()` (which itself prefers the read fast path). Asserts byte-exact equality on a 4 KB buffer + JSI install confirmed. | `test-app-rn/e2e/cache-integration.test.ts` — `put binary: JSI fast path installed, bytes round-trip exactly` (run on Android emulator + iOS simulator: 75/75 pass) |

**Verification.**

- Vitest: 83/83 pass (13 new dispatch cases) — `cd media-cache-react-native && npx vitest run`.
- Android: `:app:externalNativeBuildDebug` + `:app:assembleDebug` BUILD SUCCESSFUL — new C++ files compile, prefab linkage to `mediacache-android::mediacache_jni` resolves cleanly.
- iOS: `xcodebuild -workspace MediaCacheDemo.xcworkspace -scheme media-cache-react-native -configuration Debug -sdk iphonesimulator` BUILD SUCCEEDED — `__has_include` correctly resolves the `<CMediaCache/mediacache/...>` framework prefix.
- Detox: 75/75 pass on Android emulator (Pixel_9_Pro) + iOS simulator after the JS-side fix to use `MediaCache.get()` (decorated with `.data()`) instead of the raw `NativeBackend.get()` wire shape.

**Tradeoffs / things to know.**

- **Synchronous JSI on the JS thread.** `__mc_writeBytes` blocks the JS
  thread for the duration of the C++ `put` (memcpy into `RangeStore` + index
  update). This is strictly faster than the bridge fallback (which also
  blocks the JS thread on the base64 encode before yielding to the bridge),
  but multi-MB puts are still synchronous CPU work on the JS thread. Same
  tradeoff as `__mc_readBytes`. If callers want non-blocking puts they
  should chunk on the JS side or call `put` from a microtask wrapper.
- **`InstanceRegistry` is process-wide static.** A second `MediaCacheModule`
  instance (e.g. an embedded RN surface in a native app) would share the
  registry. Instance IDs are still per-module (each module increments its
  own `nextInstanceId`), but if two modules collide on an ID the registry
  would resolve the first registered. In practice RN apps have a single
  TurboModule instance per JS runtime so this isn't an observable issue;
  flagged here only for the `react-native-brownfield` use case.
- **`__has_include` covers iOS / Android.** A future binding (e.g. a
  desktop-class RN shim) that exposes the C++ core under a third include
  shape would need to extend the `#if __has_include(...)` chain. Cheap to
  add when it shows up.

## O. Unified storage layout & cache-level `defaultNaming` (2026-05-03)

**Context.** Pre-this-section, the on-disk shape of every cached entry
diverged across bindings: the JS Node `FilesystemStorageAdapter` mirrored
the URL hierarchy as folders (`<dir>/cdn.com/team/img.png`),
libmediacache C++ used opaque `<dir>/<fnv1a64-hex(key)>/data.bin` per-key
folders, OPFS used a base64-url single-filename scheme (`<root>/<base64>`),
and the Cache API encoded the entire key as one URL-encoded path segment.
Filename overrides (`naming: 'original' | 'uuid' | 'custom'`) were a
*per-request* concept only — there was no cache-level default so every
caller had to repeat the choice on every `get()` / `put()`. The user
called this out as "excessive" — every cached file landing in its own
opaque folder, no way to opt into a structured layout matching the URL
hierarchy, and no cache-wide naming policy.

**Outcome.** Two new orthogonal config knobs land on every binding's
cache config:

- `layout: 'mirror' | 'flat' | 'hashed'` — decides how each entry is
  laid out *under* the resolved cache root. **Default: `'mirror'`** —
  cacheKey path segments preserved as folders. The legacy hashed shape
  is opt-in via `'hashed'`. `'flat'` is the simplest single-folder
  variant with deterministic `-<8-hex(key)>` collision suffixes.
- `defaultNaming: 'original' | 'uuid' | 'custom'` — decides what the
  *file* is called when no per-request `naming` override is set.
  **Default: `'original'`** (URL basename).

The two layers are explicitly orthogonal: `name` / `location` /
`basePath` decide *where the cache root lives*; `layout` decides *how
each entry is laid out below it*; `naming` / `defaultNaming` decide what
each entry's file is called. Per-request overrides always win.

**Wire-up details by binding.**

| Layer | Where | Notes |
| ----- | ----- | ----- |
| Shared types | `packages/media-cache/src/types.ts` — `StorageLayout` union + `MediaCacheConfig.layout` + `MediaCacheConfig.defaultNaming`. | Single source of truth for every JS / TS surface. |
| Shared helpers | `packages/media-cache/src/cache-key.ts` — `mirrorPath` / `flatPath` / `flatPathSafe` / `hashedPath` / `resolvePhysicalPath`; UTF-8-byte-hashed `fnv1a64Hex` matching libmediacache exactly. | Every adapter funnels through these so the Node adapter and libmediacache agree byte-for-byte on the `(layout, key, filename)` → physical path mapping. |
| C++ engine | `libmediacache/include/mediacache/range_store.h` — `enum class StorageLayout`; `libmediacache/src/range_store.cpp` — layout-aware `keyDir` / `dataPath` / `indexPath` / `setFilename` / `deleteAll`; `libmediacache/include/mediacache/media_cache.h` — `MediaCacheConfig.layout` + `defaultNaming`; `libmediacache/src/media_cache.cpp` + `strategy_engine.cpp` — `resolveFilenameForPut` / `ensureDownloadFilename`. Index files for `Mirror` and `Flat` layouts live at `<base>/.index/<hashKey>.json` so `loadIndex` can find them without already knowing the filename (chicken-and-egg). | `Hashed` keeps the legacy `<base>/<hex>/index.json` shape for back-compat. |
| C API | `libmediacache/include/mediacache/mediacache.h` — `mc_config_t.layout` + `default_naming`; `MC_LAYOUT_MIRROR / FLAT / HASHED` constants; `libmediacache/src/mediacache_capi.cpp` — `configFromC` translation. | ABI-stable; the int values match `StorageLayout`'s underlying enum exactly. |
| Node FS adapter | `packages/media-cache/src/node/filesystem-storage.ts` — `FilesystemStorageOptions.layout`; `relPath` / `resolveSafe` (flat collision-resolver). | Replaces the legacy `sanitizeKey` helper. Old caches written under the previous shape become orphans on next sweep — see "Migrations" below. |
| OPFS adapter | `packages/media-cache/src/web/storage/opfs-storage.ts` — `OPFSStorageConfig.layout`; new `pathSegments` / `resolveHandle` walking `getDirectoryHandle({ create: true })` chains. | Mirror layout uses *real* nested OPFS folders inspectable in Chrome DevTools. The legacy base64-url filename scheme is dropped — old OPFS entries become orphans. |
| Cache API adapter | `packages/media-cache/src/web/storage/cache-api-storage.ts` + `packages/media-cache/src/sw/key-to-url.ts` — `CacheApiStorageConfig.layout`; `keyToUrl(key, layout)` synthesises URL with real path segments for mirror. | DevTools' Cache view groups entries by URL path. The same `keyToUrl` is imported by the SW fetch handler for round-trip lookup. |
| IDB adapter | `packages/media-cache/src/web/storage/indexeddb-storage.ts` — `IndexedDBStorageConfig.layout`; `storageKey` transform. | Layout reshapes the IDB primary key string. Mirror enables `IDBKeyRange.bound(prefix, prefix + "\uffff")` prefix queries naturally. |
| RN | `media-cache-react-native/src/types.ts` (`MediaCacheConfig.layout` + `defaultNaming`); `MediaCache.ts` (config translation); `ios/MediaCacheModule.mm` (`cfg.layout` + `cfg.defaultNaming`); `android/.../MediaCacheModule.kt` (passes through to mediacache-android `CacheConfig`). | Pass-through wiring only — actual on-disk shape comes from libmediacache. |
| Android Kotlin | `mediacache-android/src/main/java/com/mediacache/MediaCache.kt` — `CacheConfig.layout` + `defaultNaming`; `NativeBridge.kt` declares the new int + string params; `cpp/jni_bridge.cpp` translates to `mediacache::StorageLayout`. | Layout is sent over JNI as an int (matching the C `MC_LAYOUT_*` constants) to keep the ABI tight. |
| Swift / MediaCacheKit | `MediaCacheKit/Sources/MediaCacheKit/MediaCache.swift` — `CacheConfig.layout` + `defaultNaming`; `Sources/CMediaCache/include/MCNativeCache.h` + `MCNativeCache.mm` — extended `init(...)` that sets `cfg.layout` + `cfg.defaultNaming`. | Pass-through; on-disk shape decided by libmediacache. |
| Flutter | `flutter_media_cache/lib/src/types.dart` — `MediaCacheConfig.layout` + `defaultNaming`; `lib/src/bindings.dart` — `McConfig.layout` (Int32) + `defaultNaming` (Pointer<Utf8>); `lib/src/media_cache_io.dart` — FFI translation; `lib/src/media_cache_channel.dart` — channel forwarding; iOS / Android plugins pass channel args through to `cfg.layout`. | FFI uses int for layout; channel uses string. Both translate at the native boundary. |
| Capacitor | `capacitor-media-cache/src/definitions.ts` — `MediaCacheConfig.layout` + `defaultNaming`; `ios/Plugin/MediaCachePlugin.swift` + `android/.../MediaCachePlugin.kt` — read from `config["layout"]` / `config.optString("layout", "mirror")` and forward to MediaCacheKit / mediacache-android. | Pass-through. |

**Tests.**

- **Vitest:** new `packages/media-cache/src/__tests__/storage-layout.test.ts` (29 cases — `mirrorPath` / `flatPath` / `flatPathSafe` / `hashedPath` / dispatcher invariants + the full 3 × 3 layout × naming end-to-end matrix); new `packages/media-cache/src/node/__tests__/filesystem-storage-layout.test.ts` (7 on-disk integration cases per layout); `opfs-storage.test.ts` updated with a richer mock that supports nested directory handles, plus a special-chars test that asserts the new sanitised key shape; `sw-handler.test.ts` updated for the new `keyToUrl` URL-segment-preserving shape. Total: **1421 / 1421** vitest pass.
- **C++:** new `libmediacache/tests/test_storage_layout.cpp` (10 cases). Total: **602 / 602** ctest pass when run sequentially. Existing failures (e.g. `RangeStoreFallbackToDataBin`) updated to reflect the new mirror-layout default and given a `Hashed`-explicit variant for the legacy expectation.
- **Detox / per-binding e2e:** unchanged op set — every existing `put()` / `get()` / `clear()` path now flows through the new config fields, so the matrix already exercises them transitively. Adding a layout-asserting Detox op was deferred — the on-disk shape is exhaustively pinned by `test_storage_layout.cpp` and the Node FS integration suite.

**Tradeoffs / things to know.**

- **Default flip on native + OPFS.** Libmediacache, OPFS, and the iOS /
  Android / Flutter / Capacitor / RN bindings that hand off to them all
  flip from `Hashed` (or base64-url for OPFS) to `Mirror` by default.
  The Node FS adapter already used a mirror-shaped path so its default
  is unchanged in spirit, but the `flatPath` collision suffix is new
  for callers that opt into `'flat'`.
- **Mirror layout's filename rule.** When a per-request `filename`
  *differs* from the URL basename, the basename is REPLACED in the
  path rather than turned into a folder
  (`cdn.com/team/img.png` + `filename: hero.png` → `cdn.com/team/hero.png`).
  This avoids the file-vs-folder collision a later `setFilename` rename
  would otherwise create.
- **Index file location decoupled from data file.** For `Mirror` and
  `Flat`, the index lives at `<base>/.index/<hashKey>.json` so
  `loadIndex` is reachable without first knowing the filename
  (chicken-and-egg). `Hashed` preserves the legacy
  `<base>/<hash>/index.json`. This is invisible to callers but
  essential for crash-recovery semantics.
- **`fnv1a64Hex` operates on UTF-8 bytes.** The JS helper now uses
  `TextEncoder` so non-ASCII keys hash byte-for-byte identically to
  libmediacache's `RangeStore::hashKey`. Pre-flip, the JS side hashed
  UTF-16 code units and silently diverged.
- **Custom `layout` function deferred.** The plan reviewed with the
  user described a future API where `layout` could be a function
  (`(key, filename) => string`) for arbitrary path transforms. Not
  shipped in this round — the three string layouts cover the
  high-confidence use cases. Adding a function form later is purely
  additive and won't disturb the pinned defaults.

## P. Unified Handle surface — `cache.get()` ↔ `cache.getLive()` (2026-05-05)

### Why this section exists

The `cache.get(...)` return shape is now unified across **JS core / React
Native / Capacitor / iOS Swift / Android Kotlin** to return a **Handle**
that is both *awaitable* (resolves to `CachedMedia`) and *observable*
(per-item events, live state, cancel, setPriority, throttling).
**Flutter** is the deliberate exception: `cache.get(...)` keeps its
`Future<CachedMedia?>` shape and the Handle is exposed via
`cache.getLive(...)` (alias `cache.getHandle(...)`).

### The Flutter divergence — rationale

Dart's `await` is not extensible (no `PromiseLike`-equivalent for
arbitrary classes). Making `cache.get(...)` return a Handle would force
every existing `await cache.get(url)` caller to migrate to
`(await cache.get(url).asFuture)` — a real, library-wide break with no
compensating ergonomic win, because Dart users already have `Stream`s,
`Completer`s, and `Future` for the same patterns. Keeping
`cache.get(...)` as a `Future` and adding `cache.getLive(...)` for the
Handle preserves the ergonomic baseline ("just await it") on the
single platform where doing otherwise would actively regress callers.

Every other binding's `Handle` already implements that language's
"awaitable" interface (`PromiseLike` in JS / TS, `await handle.value`
on Swift, `await handle.await()` on Kotlin), so `await cache.get(url)`
keeps producing a `CachedMedia` exactly as it did before — additive,
not breaking.

### What landed in this round

- **JS core** (`packages/media-cache`): `cache.get(...)` returns
  `DownloadHandle` (extends `Promise<CachedMedia>`), with `.on` /
  `.once` / `.onChange` / `.cancel` / `.setPriority` / `.state` /
  `.status` / `.loading` / `.error` / `.entry` / `.src`. Per-key event
  index in `EventEmitter` for O(1) dispatch.
- **React Native** (`media-cache-react-native`): same Handle class
  (`Handle.ts`, 438 LOC), exported alongside `MediaCache`. Bridge
  methods `setPriority` and `resolveCacheKey` added on iOS + Android
  TurboModule. Native event payloads carry `bytesReceived` / `totalBytes`.
- **Capacitor / Ionic** (`capacitor-media-cache`): JS-side `Handle`
  class (`Handle.ts`, 423 LOC). `MediaCache.get(...)` keeps the
  `Promise<CachedMedia | null>` shape (idiomatic Capacitor); the
  Handle is exposed via `MediaCache.getLive(...)`. `setPriority` /
  `resolveCacheKey` plumbed through iOS Swift plugin + Android Kotlin
  plugin + web adapter (which now tracks in-flight `DownloadHandle`s
  by key so `cancelDownload` / `setPriority` reach the JS core
  correctly — they were no-ops before).
- **iOS Swift** (`MediaCacheKit`): `Handle.swift` is a `final class`
  exposing `.value` / `.entry` / `.src` (async props), `.state` /
  `.status` / `.loading` / `.error` / `.statePublisher` (Combine sync
  access), `.cancel()` / `.setPriority(...)` / `.on(...)` /
  `.once(...)` / `.onChange(...)` / `.hasListeners`. `cache.get(...)`
  on every overload returns `Handle`; the blocking native call is
  spawned via `Task.detached`. Migrated 145 existing test cases via
  Python helper in `scripts/migrate_swift_get_to_handle.py`.
- **Android Kotlin** (`mediacache-android`): `Handle.kt` mirrors
  Swift — `await()` / `src()` / `entry()`, `state: StateFlow<HandleState>`,
  `cancel()` / `setPriority()` / `on(...)` / `once(...)` /
  `onChange(...)` / `hasListeners`. `cache.get(...)` returns Handle on
  every overload. `KeyedEventCallback` carries `bytesReceived` /
  `totalBytes`.
- **Flutter** (`flutter_media_cache`): `DownloadHandle` rewritten in
  `media_cache_io.dart` — `asFuture`, `srcAsync()`, `entryAsync()`,
  `state`/`status`/`loading`/`error`/`src`/`entry` getters,
  `changes: Stream<HandleState>`, `onChange(cb)`, `cancel()` /
  `setPriority(...)` / `on(...)` / `once()`. `cache.get(...)`
  unchanged; `cache.getLive(url)` and `cache.getHandle(url)` alias to
  the new Handle factory. `setPriority` plumbed through the iOS +
  Android `MethodChannel`s; desktop FFI path is a documented no-op
  pending ABI work.

### Test additions in this round

| Binding | Where | Coverage |
|---|---|---|
| **JS core** | `packages/media-cache/e2e/handle-events.spec.ts` (new, 12 Playwright cases) | Live state surface (`status` transitions, `onChange` snapshots), per-key `handle.on(...)` event routing, `downloadCompleted` payload, `unsubscribe`, throttling (`every: ms` coalescing, terminal-event bypass), `handle.once(...)` resolves + rejects on timeout, `cancel()` aborts + surfaces error and prevents `downloadCompleted` leak, `setPriority(p)` mid-flight, `bind(target, attribute)`. |
| RN | `test-app-rn/src/screens/TestRunnerScreen.tsx` (ops) + `test-app-rn/e2e/cache-integration.test.ts` | `handle-await`, `handle-on-progress`, `handle-once-completed`, `handle-cancel-flips-state`, `handle-set-priority`, `handle-throttle-every`, `handle-onchange-fires` (run on iOS / Android / web via Detox + Playwright) |
| Flutter | `test-app-flutter/integration_test/handle_test.dart` (new) | `getLive returns awaitable`, `on(downloadProgress) per-key`, `cancel flips state to cancelled`, `setPriority no-throw`, `onChange stream emits`, `once resolves on completion`, `every:200 caps the rate of progress deliveries` (run on iOS + Android via integration_test) |
| Ionic | `test-app-ionic/src/pages/TestRunnerPage.tsx` (ops) + `test-app-ionic/e2e/web-runtime.spec.ts` | Same op set as RN, executed on web (Playwright). Native iOS / Android coverage via the existing Maestro runner once the new ops table lands. |
| **iOS Swift (NEW)** | `MediaCacheKit/Tests/.../MediaCacheTests.swift` — `HandleSurfaceTests.testProgressThrottle_*` (4 cases) | `everyMs` caps progress delivery rate, `deltaPercent` filters small jumps, `deltaBytes` filters small jumps, `downloadCompleted` always fires through an absurd throttle. Driven by a new `enqueueChunked()` helper on `TestHTTPServer` that paces the body in N-byte slices with configurable inter-chunk delay → deterministic per-chunk `urlSession` callbacks → real `DOWNLOAD_PROGRESS` ticks (not synthetic `cacheStored` puts). Sibling to `testEveryMsThrottle_coalescesRapidEvents` / `testTerminalEventsBypassThrottle` which keep the synthetic-event coverage. |
| **Android Kotlin (NEW)** | `mediacache-android/src/androidTest/java/com/mediacache/HandleThrottleInstrumentedTest.kt` (new, 5 cases) | `handleOnThrottle_everyMs_capsProgressRate`, `handleOnThrottle_deltaPercent_lets50PctJumpsThrough`, `handleOnThrottle_deltaBytes_lets64KbJumpsThrough`, `handleOnThrottle_terminalDownloadEventsBypassEveryMs`, `handleOnThrottle_cacheStoredIsThrottleable` (regression guard for the terminal-bypass list — see "SubscribeOptions harmonisation" below). All 5 drive `MockWebServer.throttleBody()` so the throttler runs on real `DOWNLOAD_PROGRESS` events from the C++ `DownloadManager`. Lives in `mediacache-android/src/androidTest` (not `test-app-android`) so it runs out of `make e2e-native-android` against the SDK directly. |

### `SubscribeOptions` field harmonisation (Kotlin, 2026-05-05)

The Kotlin `SubscribeOptions` (`mediacache-android/.../Handle.kt`) was
the last binding still using `intervalMs` / `percentDelta` / no
byte-delta / no leading|trailing flags. Renamed to match Swift /
JS — public surface is now identical:

| Field | Old (Kotlin) | New (Kotlin) | Swift | JS |
|---|---|---|---|---|
| Time gate | `intervalMs: Long?` | `everyMs: Long = 0L` | `everyMs: Int = 0` | `every: number` |
| Percent gate | `percentDelta: Double?` | `deltaPercent: Double = 0.0` | `deltaPercent: Double = 0` | `deltaPercent: number` |
| Byte gate | (none) | `deltaBytes: Long = 0L` | `deltaBytes: Int64 = 0` | `deltaBytes: number` |
| Leading edge | (implicit) | `leading: Boolean = true` | `leading: Bool = true` | `leading: boolean` |
| Terminal bypass | (always-on) | `trailing: Boolean = true` | `trailing: Bool = true` | `trailing: boolean` |

Two semantic fixes shipped with the rename:

1. **AND → OR rate-gate combination**. Old Kotlin: a non-terminal
   event passed only when *both* `intervalMs` and `percentDelta` had
   elapsed (the `&& intervalGate && percentGate` pair) — meaning a
   subscriber that wanted "every 100 ms OR every 5%" got "every
   100 ms AND every 5%", strictly more aggressive throttling than
   advertised. Now matches Swift's `ThrottleState`: any one rule
   passing lets the event through.

2. **Terminal-bypass list**. Old Kotlin counted `CACHE_HIT` and
   `CACHE_STORED` as terminal events, so they bypassed throttling
   unconditionally — a subscriber to `cacheStored` could not throttle
   it at all. Now only the three real-terminal download events
   (`DOWNLOAD_COMPLETED` / `_FAILED` / `_CANCELLED`) bypass. Pinned by
   `handleOnThrottle_cacheStoredIsThrottleable` so a future regression
   to the old list flips this test red.

No external Kotlin caller used the old field names (verified via
`rg intervalMs|percentDelta` in all binding source trees and tests),
so this is a clean rename with no deprecation aliases. The C++
`EventEmitter` does not implement throttling — every binding wraps
its listeners with its own throttle gate before forwarding to the
producer-side `hasListenersFor` check, so harmonising the binding-
side field names did not require a C++ change.

#### JS-engine semantics surfaced by the Playwright suite

The new spec also pinned down a couple of **JS-engine-specific
contracts** that are intentionally narrower than the cross-platform
type union — codified in test comments so we don't regress them by
accident:

- **`onChange` is a transition listener**, not a snapshot delivery —
  registration does NOT re-deliver the current state. Consumers read
  it via the synchronous `handle.status` / `handle.entry` getters
  before subscribing if they need the initial value.
- **`AbortError` from `handle.cancel()` resets to `status: "idle"`,
  `error: null`, `entry: null`** — abort is treated as a clean "no
  result" rather than a failure. The rejection on the awaited promise
  IS the canonical signal. Native engines (Swift Combine / Kotlin
  StateFlow) may surface a `cancelled` status; the test accepts the
  cross-platform set `["idle", "cancelled", "error"]`.
- **`downloadCancelled` cache event is not emitted by the JS engine**
  even though the type lives in the cross-platform `CacheEventType`
  union. Native engines emit it; JS observes cancellation via the
  rejected await + live state. (No production caller relies on the
  event firing on JS today; if/when that changes we'll wire emission
  through `state-store` and update this section.)

### Open follow-ups

- **Flutter desktop FFI `setPriority`**: documented no-op until the
  native ABI is extended to expose `mediacache::DownloadPriority`
  reordering. Mobile (channel) is fully wired.
- **README ToC link** added; the "Handle — `cache.get(...)`
  cross-platform surface" section between "Quick Start — Electron"
  and "Quick Start — iOS (Native)" is the canonical caller-facing
  description.

---

## Q. State-store cleanup — Tier 1 + Tier 2 (2026-05-08)

### What landed

Two related cleanups, scoped to the JavaScript state-store layer
(`packages/media-cache/src/state-store.ts` +
`packages/media-cache/src/react-native/backend-store.ts`), motivated by
overlap between the per-request `DownloadHandle` and the keyed
`StoreEntry` rows produced by `CacheStore`.

**Tier 1 — incremental snapshot updates.** The JS-core `CacheStore`
previously rebuilt its `entries` record from a full async
`cache.list()` on every mutation event. It now matches the
`BackendCacheStore` pattern: each event hits
`cache.getEntrySync(key)` (an O(1) `Map` lookup against
`MetadataStore`) and patches just that row. `cacheCleared` is the only
event that touches the whole record; `cacheEvicted` deletes a single
key. Initial hydration is one `cache.list()` at startup; every
subsequent change is incremental.

**Tier 2a — `StoreEntry` slimmed to durable + sticky fields only.**
Dropped `resolveStatus` and `progress` from `StoreEntry` (they
duplicated transient state already carried by the per-request
`DownloadHandle` and by `CacheSnapshot.downloads[key]`). Kept `src`
(stable per-entry on-disk path) and `error` (sticky last-known error,
useful for "show error banner across renders" UX). `StoreEntry` is now
exactly `CacheEntry` + `{ src, error }`.

**Tier 2b — `store.resolve()` is a thin wrapper around
`cache.get()` / `backend.get()`.** The previous implementation
duplicated signed-URL pre-resolution and 403-retry on the JS side. It
now forwards every option (including `resolveSignedUrl`) to the
underlying cache and observes the resulting events. Signed-URL refresh
+ retry now live exclusively in the cache engine, which already had
them. `store.resolve()` returns the underlying `DownloadHandle` (was
`void`) so callers who want to `await` it or `cancel()` it can; legacy
fire-and-forget callers ignore the return value.

**RN hooks adjusted.** `useCachedEntry(store, key, options)` now
returns `StoreEntry | null` (no more "EMPTY_ENTRY" sentinel; auto-fetch
gate uses `entry.complete && entry.src` plus
`store.getDownload(key)?.status` instead of the deprecated
`resolveStatus`). `useCachedMedia(store, url, options)` derives
`status` / `loading` from `(entry, snapshot.downloads[key])` — same
return shape as before, no change for hook consumers.

### Test impact

All changes verified against the JS suite — **1451 / 1451 passing**.
Tests touched:

- `state-store.test.ts` — assertion swaps from `resolveStatus` →
  `complete` + `src`; signed-URL test asserts the resolver gets
  forwarded to `cache.get` rather than pre-resolved on the store side.
- `backend-store.test.ts` — same swaps; new test pins the
  `resolveSignedUrl` forwarding contract; mock backends gain a `put`
  stub (pre-existing gap surfaced when `MediaCacheBackend` widened).
- `factory-integration.test.ts` — assertion swap.
- `use-cached-entry.test.tsx` — rewritten against the new
  `StoreEntry | null` return shape and `getDownload(key)`-based
  auto-fetch gate.
- `use-cached-media.test.tsx` — rewritten against the new
  `(entry, downloads[key])`-derived status path.

### README update

The "Smart Resolve & Signed URLs" section in `README.md` was rewritten
to:

- Name `cache.get()` as the unified cross-platform primitive (returns
  `Handle`).
- Demote `store.resolve()` to a JS-only convenience that internally
  calls `cache.get()`.
- Add an architecture diagram showing `MetadataStore` as the single
  source of truth, with `Handle` (per-request) and `CacheStore`
  (optional, JS-only reactive projection) as siblings sitting on top.
- Add a "Where each piece of state lives" table mapping each field
  (durable metadata, local file path, loading / status, errors,
  in-flight progress) onto the right surface.
- Correct the description of `cache.get()`'s first argument (cache
  key, not necessarily a URL).

### Tier 3 (LANDED 2026-06-01) — JSI zero-copy index access on RN

> **Done.** Shipped as `globalThis.__mc_index` (plain JSI object with six
> host-function properties — `get` / `keys` / `size` / `entries` / `stats` /
> `metrics` — resolving the live `MediaCache*` via the C++
> `InstanceRegistry`). The store reads entries **and** aggregated
> stats/metrics synchronously when installed (the per-event metrics refresh
> makes zero bridge round-trips), and falls back to the bridge otherwise —
> resolved **lazily per read** to handle Android's lazy JSI install.
> Verified by Detox `tier3 jsi index` (Android + iOS 83/83; asserts entry +
> stats + metrics parity) + vitest (`jsi-index`, `backend-store`, 63). See
> `rn-jsi-index-sharing-plan.md` for the full write-up. Historical
> deferral notes retained below.

Currently the RN `BackendCacheStore` mirrors the C++ `MetadataStore`
across the bridge (initial `list()` + per-event `getEntry(key)`
serialization), so two copies of the index live in memory: the C++
`Map` and a JS `Record<key, StoreEntry>`. At typical scales
(50–500 entries) this is fine — under 100 KB of duplication, and the
serialization cost is bounded by event frequency rather than index
size. We've explicitly accepted the duplication for v1.

The path to eliminate it (when warranted):

- Add a `jsi::HostObject` subclass — call it `MetadataStoreHostObject`
  — that holds `std::shared_ptr<mediacache::MetadataStore>` and
  exposes index reads (`get(key)`, `entries`, `keys`, `size`) lazily
  via `get(rt, propName)`. JSI HostObjects are pure C++; they can sit
  next to (not on top of) the Kotlin / Swift SDK wrappers and reuse
  the same underlying `MetadataStore` instance — there is no separate
  Kotlin/Swift "index object" to consider, since both wrappers carry a
  bare pointer (`Long nativeHandle` / `mc_cache_t`) into the same C++
  object.
- Install it from each platform's RN module
  (`MediaCacheModule.installJSI`) under a stable global key
  (`global.__mediacache_index_v1` or similar).
- Add a JS adapter in `media-cache-react-native` that prefers the JSI
  HostObject when present and falls back to the bridge-mirrored
  `BackendCacheStore` otherwise.
- Skip `BackendCacheStore`'s `list()` rehydration entirely on the
  fast path — every read goes to the HostObject, which forwards to
  the C++ `Map` directly.
- Keep events on the bridge (events are inherently push-based and
  small; the cost is per-listener-call, not per-entry-byte).

Tradeoffs:

- **Pro**: ~50 % memory reduction for index-heavy apps; eliminates
  per-mutation serialization on the hot path.
- **Pro**: Same code path for "give me one entry by key" reads as
  C++ has internally — no JS-side `Map` to keep coherent.
- **Con**: JSI HostObjects are platform-specific (RN-iOS / RN-Android
  only) and Hermes-friendly but not zero-config — adds setup cost
  to every RN consumer.
- **Con**: Crosses the "JS reads C++ memory directly" Rubicon — needs
  careful thread-affinity discipline (HostObject getters run on the
  JS thread, but `MetadataStore`'s internal mutex must allow it).
- **Con**: Doesn't help non-RN platforms (web JS, Flutter, native
  Swift / Kotlin) — they don't have the duplication problem in the
  first place.

Conclusion: defer until a real-world consumer reports memory pressure
or per-event latency from the bridge mirror. The Tier 1 / Tier 2 work
already eliminates the worst inefficiencies (no more full-`list()`
rebuild on every event); Tier 3 is a tail-latency optimization rather
than a correctness fix. Re-evaluate post-v1 if telemetry surfaces it.

### Per-key listener fan-out — additive optimisation (landed 2026-05-08)

Before this change, every `useCachedEntry` / `useCachedMedia`
instance subscribed through `store.subscribe(...)`, which is *global*:
on each cache event every subscriber's listener ran and invoked its
`getSnapshot()`. React would short-circuit the actual re-render via
`Object.is` on the returned slice, but the listener-call fan-out was
still O(visible-hooks) per event — measurable in image-grid /
infinite-scroll scenarios with hundreds of visible cached items.

Now `CacheStore` exposes a second subscription primitive that
dispatches per-key:

```ts
interface CacheStore {
  subscribe(listener: () => void): () => void;            // every event
  subscribeKey(
    key: string,
    listener: () => void,
  ): () => void;                                          // events for `key`
}
```

#### How dispatch works

Both `createCacheStore` (JS-core) and `createBackendCacheStore` (RN)
maintain two listener registries:

- `listeners: Set<() => void>` — global subscribers (whole-snapshot
  consumers: `useCacheState`, Redux / Zustand / MobX projections).
- `keyedListeners: Map<string, Set<() => void>>` — per-key buckets,
  populated lazily on first `subscribeKey(key, …)`.

For each cache event:

- *Globals always fire.* The snapshot's `metrics`, `queue`,
  `lastEvent` slices may have shifted, so whole-snapshot consumers
  must always re-check.
- *Keyed events* (everything except `cacheCleared` /
  `cacheSyncCompleted` / global `error`) walk only the bucket for
  `event.key`. Listeners on other keys are not woken and never call
  `getSnapshot()`.
- *`cacheCleared`* walks every bucket — every key's row is gone, so
  every keyed listener must re-check.
- *Keyless events* (e.g. `cacheSyncCompleted`) wake globals only.

Mutations performed by `store.resolve()` outside the event stream
(clearing stale errors, patching `entries[key].src` after the cache
promise resolves, recording resolve-side errors) call a dedicated
`notifyForKey(key)` helper that hits globals + the matching bucket.
When the cache promotes a request under a different stable key (e.g.
signed-URL resolution), listeners on the *original* key are woken
too — they're tracking the URL the caller asked for, not the
canonical key.

#### Hook migration

The four hooks that read a single keyed slice were switched to
`subscribeKey`:

- `react-native/use-cache-state.ts` → `useCacheDownload`,
  `useCachedEntry` (and `useCachedMedia` transitively, since it
  composes the other two).
- `react/use-cache-state.ts` → `useCacheDownload`.
- `preact/use-cache-state.ts` → `useCacheDownload`.

`useCacheState` (snapshot-wide) intentionally stays on
`store.subscribe` — it returns the full snapshot and must wake on
every event. Same for the Redux / Vuex / Pinia / MobX adapters.

#### Initial-hydration edge case

The first `cache.list()` on store creation populates entries
asynchronously. If a hook subscribes to a key before hydration
finishes, it should wake when its row appears — but if hydration
returns *no* rows (fresh empty cache) we'd wake every keyed
listener for nothing. The implementation only fires `notifyAll()`
on hydration when `list()` actually produced rows; otherwise it
fires globals only (or nothing, on the JS core).

#### Performance characteristics

- Per-event dispatch cost dropped from O(total hooks) to O(hooks
  bound to this key) — typically 1.
- Memory overhead is one `Set` per *distinct subscribed key*. Empty
  buckets are deleted on last unsubscribe.
- No change to the public API surface beyond the additive
  `subscribeKey` method on `CacheStore`. Existing consumers that
  call `store.subscribe(...)` keep working unchanged.

Tests covering the dispatch matrix live in
`packages/media-cache/src/__tests__/state-store.test.ts` and
`packages/media-cache/src/react-native/__tests__/backend-store.test.ts`
under the `Per-key subscriptions` heading: unrelated-key event
doesn't fire, `cacheCleared` fires every bucket, multiple listeners
on the same key all fire, unsubscribe drops further notifications,
globals fire alongside keyed listeners.

### Open follow-ups (Q)

- None for v1. Tier 1 + 2 + per-key fan-out are landed and tested.
  Tier 3 (JSI zero-copy index access) landed 2026-06-01 — see the Tier 3
  section above.

---

## R. Post-Q workstreams (2026-05 → 2026-07) — landed summary

Compact ledger of everything shipped after §Q so this document stays a
faithful release tracker. Full design docs are referenced per row; TEST_MATRIX
§7/§9/§11/§17 carry the per-layer coverage detail.

| Workstream | What landed | Status / tests |
|---|---|---|
| **Unified web streaming (`cache.stream()`)** | Single entry point over `RangeStore`-over-`StorageAdapter`; auto-selects MSE feed vs SW serve-and-fill; `createMsePlayer` removed; `StreamHandle` transport controls + events; custom cache keys + signed URLs; retry/signal parity with `get()`; WebM + fMP4 passthrough. | ✅ Done — `video/__tests__/stream*.test.ts`, `sw-video-stream.spec` (11), `sw-signed-stream.spec`. See `video-streaming-release-plan.md` Stages 1–3. |
| **Composite entries + byte-range `get()`** | One parent entry per video with members; `get({ range })`, seconds-window `get({ fromSec, toSec })`, `warmVideoSection` (native variant selection), Layer-1 composite chunk API on RN/Capacitor/Swift/Kotlin; composite-aware eviction + budget. | ✅ Done — C++ `test_composite_*`, `test_get_range`, `test_warm_video_section`; JS `composite*.test`, `get-range.test`; Playwright `composite-video.spec`; iOS `CompositeAndVideoMemberTests`. |
| **Native HLS/DASH (`VideoMemberStore`)** | ExoPlayer `VideoMemberDataSource` (HLS+DASH), iOS HLS local proxy through `MCKitCache` (RN + Flutter iOS converged on MediaCacheKit); `SignedUrlSession` shared across platforms; `mc_video_member_*` C-API. | ✅ Done — `test_video_member_store/_capi`, `test_signed_url_session`, `HlsProxyStoreTests`. Playback e2e pending (Stage 5). |
| **Native streaming parity** | Auto-prefetch on session create (`prefetchBytes`/`prefetchSeconds`), cache-level `videoPrefetch` defaults, `fetchAheadSeconds` rename, detached `cache.prefetchStream()`, segmented storage, full `StreamingSessionOptions` (ttl/tags/headers/priority/retry/pinned/evictionGranularity) on imperative + declarative paths across RN/Flutter/Capacitor. | ✅ Done — `test_prefetch_stream`, `test_auto_prefetch`, `test_segmented_storage`; all-framework e2e suites green. |
| **Hybrid-web adaptive auto-wiring (2026-07-02)** | Shared `createAdaptiveStream`/`detectAdaptiveFormat` in `media-cache/video`; RN-web `<StreamingVideo>` + Capacitor web player auto-route HLS/DASH through hls.js/dash.js; explicit `format: "hls" \| "dash"` hint honoured on web and RN native (Android + iOS views). | ✅ Code done; component-level e2e pending — `video-e2e-test-plan.md`. |
| **Storage-index separation** | Pluggable `IStorageAdapter`/`IIndexAdapter` compiled into the app binary (zero bridge crossing); filesystem promoted to always-on `FilesystemStorageAdapter` (dual code path collapsed, zero-copy mmap preserved via capability check); capability-tiered index adapters (Tier 0/1/2 with `granularChunks` shadow-diff); §9.7 reconciliation hardening (lazy self-heal + precise orphan GC); SQLite **unbundled** — fetched-amalgamation example in tester apps with e2e in all 5. | ✅ Done — `test_adapters`, `test_config_json`; SQLite e2e on native Android/iOS, RN, Flutter, Ionic. See `storage-index-separation-design.md`. Cross-realm shared index: nice-to-have, deferred (`cross-realm-shared-index-design.md`). |
| **Storage layout + `put()`** | `mirror`/`flat`/`hashed` layouts + cache-level `defaultNaming`; `put(url\|null, data, opts)` incl. zero-copy from-path (`rename(2)`/EXDEV fallback); RN JSI binary write fast path (`__mc_writeBytes`). | ✅ Done — `test_storage_layout`, `test_put`, `StorageLayoutE2ETest(s)`, put e2e on every SDK. See §M/§N/§O above (those sections cover the earlier landings; layouts closed after). |
| **Cache ownership / shared config parser (2026-07-01)** | `parseMediaCacheConfigJson` in libmediacache is the single `MediaCacheConfig` author; RN iOS (`MCKitCache initWithConfigJSON`), Flutter iOS, Android JNI (`createCacheFromJson`), Kotlin SDK + Flutter Android all construct through it — SDKs own the cache instance, bindings no longer duplicate ~230-line config mapping each. Flutter deliberately kept on direct C++ (bridging through Kotlin/Swift SDKs adds marshalling for no benefit). | ✅ Done — `test_config_json.cpp`; all-framework e2e re-run green post-refactor. See `cache-ownership-refactor-design.md`. |
| **Unified Handle surface + state-store tiers** | (§P/§Q above, incl. Tier 3 JSI zero-copy index sharing, landed 2026-06-01.) | ✅ Done. |

### Open items on the release track (R)

1. **Stage-5 video e2e sweep** — the single biggest open validation item.
   Progressive + adaptive playback through the real players on every
   platform, format matrix, prefetch/fetch-ahead behaviour, offline replay.
   **Plan: `video-e2e-test-plan.md`** (created 2026-07-02).
2. **TEST_MATRIX re-measure** — Test Count Summary counts predate the May–June
   workstreams; the new-files list to fold in is annotated in place.
3. **Stage 6 extras** (audio handling, codec breadth, more containers) —
   explicitly post-v1, unchanged.

---
