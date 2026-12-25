# MediaCache - Feature & Test Matrix

Comprehensive map of every feature across every layer, with current test coverage status and gaps.

> **Refresh - 2026-12-25.** Closing a video member store or a player's data source factory while ExoPlayer is still loading through it (media_cache_video_player#1): C++ `test_handle_registry`, two C API cases in `test_video_member_capi`, Android `PlayerReleaseInstrumentedTest`, and in the player repo `VideoPlayerDisposeTest` plus an integration test that disposes HLS players mid-load. See §9.

> **Refresh - 2026-12-05.** The Flutter video player (`media_cache_video_player` and its two players) moved to its own repository, MediaCacheDev/media_cache_video_player, with its unit tests and its player-specific e2e (player selection, `chewie`, plain uncached controllers, concurrent controllers, a failed download). The Flutter tester here installs the player from the local unpub and keeps the cache playback cases in `integration_test/video_playback_test.dart` (V1.x, V2.1, V3.x, V4.x, V5.6, V7.7), so a change here is tested against the player. The cases that need no player moved to `integration_test/streaming_test.dart`: V5.1, V5.2, V5.3 and the shared-reader stop.

> **Refresh - 2026-07-02.** This document had not been updated since the Handle-surface workstream (2026-05-05). Everything below this banner predates the following landed workstreams; the affected sections (§7 Video Streaming, §9 HLS & DASH, §11 Storage Adapters, §17 Index) have been updated in place, but per-layer cell counts elsewhere may still undercount. Landed since the last refresh:
>
> - **Unified `cache.stream()` (web).** Single streaming entry point over `RangeStore`-over-`StorageAdapter`; auto-selects the **MSE feed** or **SW serve-and-fill**; `createMsePlayer` removed. `StreamHandle` carries transport controls (`play`/`pause`/`seek`), event surface, `cacheProgress`, custom cache keys + signed URLs. Tests: `video/__tests__/stream.test.ts` (9), `stream-signed.test.ts` (10), `streaming-retry.test.ts` (4), `fragmented-mp4.test.ts` (6) + Playwright `sw-signed-stream.spec.ts`.
> - **Composite entries + members + byte-range `get()`** (JS + C++ core + C-API + all SDK bindings): one parent entry per video, members under it, `get({ range })` + seconds-window `get({ fromSeconds, toSeconds })`, `warmVideoSection`, Layer-1 composite chunk API on RN/Capacitor/Swift/Kotlin. Tests: C++ `test_composite_store` / `test_composite_capi` / `test_composite_eviction_budget` / `test_get_range` / `test_warm_video_section`; JS `composite.test` / `composite-cache-eviction.test` / `get-range.test` / `sw-composite-range.test` / `adapter-warm-interop.test`; Playwright `composite-video.spec.ts`; iOS `CompositeAndVideoMemberTests.swift`.
> - **Native HLS/DASH via `VideoMemberStore`** (ExoPlayer `VideoMemberDataSource`; iOS HLS proxy through `MCKitCache`), native variant selection for `warmVideoSection`, `SignedUrlSession` (C++ `test_signed_url_session`, `test_video_member_store`, `test_video_member_capi`; iOS `HlsProxyStoreTests`).
> - **Web HLS/DASH auto-routing in hybrid components (2026-07-02).** RN-web `<StreamingVideo>` + Capacitor web player lazily load hls.js / dash.js via the shared `createAdaptiveStream` helper (`media-cache/video`); explicit `format: "hls" | "dash"` hint honoured on web **and** RN native (Android `CachedVideoView` + iOS `CachedVideoView.mm`). Component-level e2e pending.
> - **Native streaming parity:** auto-prefetch on session create (`prefetchBytes`/`prefetchSeconds`), cache-level `videoPrefetch` defaults, `fetchAheadSeconds` rename, detached `cache.prefetchStream()`, segmented storage, full `StreamingSessionOptions` parity on imperative + declarative paths across RN/Flutter/Capacitor (C++ `test_prefetch_stream`, `test_auto_prefetch`, `test_segmented_storage`).
> - **Framework video two-tier realignment:** `<CachedVideo>` (download-then-play) vs `<StreamingVideo>` (stream-while-cache) on every framework, incl. native-player download-then-play for Capacitor + Flutter; cross-platform cache-progress push events + `<CacheBufferBar>` parity.
> - **Pluggable storage & index backends (§11/§17):** `IStorageAdapter` / `IIndexAdapter` with the filesystem now a first-class always-on `FilesystemStorageAdapter`; capability-tiered index adapters (Tier 0–2) with coalesced persistence + tier-2 `granularChunks` shadow-diff; §9.7 reconciliation hardening (lazy self-heal + precise orphan GC); SQLite unbundled to a fetched tester-app example with e2e in **all 5 tester apps** (C++ `test_adapters`; `examples/android` `SqliteAdapterE2ETest.kt`, iOS `SqliteAdapterE2ETests`, RN Detox sqlite ops, Flutter `sqlite_adapter_test.dart`, Maestro `64-67-sqlite-*.yaml`).
> - **Storage layout (`mirror`/`flat`/`hashed`) + `defaultNaming`** e2e across C++/Android/iOS/JS/Flutter (`test_storage_layout.cpp`, `StorageLayoutE2ETest.kt`, `StorageLayoutE2ETests.swift`, `storage-layout.test.ts`, `storage_layout_test.dart`).
> - **Shared C++ config parser (2026-07-01).** `parseMediaCacheConfigJson` in libmediacache owns `MediaCacheConfig` creation; RN iOS / Flutter iOS / Android JNI / Flutter Android bindings all construct caches through it (SDKs own the cache - no more per-binding config mapping). Tests: `test_config_json.cpp`.
> - **RN transport:** JSI zero-copy index/stats/metrics sharing; bridge-free native direct-to-disk downloads (blob-util / RNFS / expo) with on-device e2e.
>
> **Pre-release audit - 2026-04-10 (refreshed 2026-04-23).** The headline items touching this document:
> - **All 5 tester apps green on iOS + Android (2026-04-23).** `make e2e-ios` and `make e2e-android` run native + RN + Flutter + Capacitor/Ionic back-to-back and report green end-to-end. The plugin row (§Cache Creation, Configuration & Lifecycle below) now has full coverage for every layer.
> - **Publishable-artifact pipeline live (2026-04-23).** SDKs now ship as Android AAR + iOS XCFrameworks (`CMediaCache` + `MediaCacheKit`) and are consumed by every tester app from `mavenLocal()` + a local CocoaPods spec repo. No symlinked source in consumers, no bundled binaries in npm. See README §Packaging & Distribution.
> - **A1 / §prefetchVideo**: `cache.prefetchVideo()` was an early design sketch and was **never implemented**. It is superseded by per-session `VideoSessionConfig.prefetchSeconds` / `prefetchBytes` / `downloadMode` on JS (already shipped) and cache-level `videoPrefetch.*` defaults + per-session `downloadMode` / `mc_session_prefetch_seconds()` on native (already shipped). Wherever `prefetchVideo` appears below (§Next Steps #17, §SW Video Streaming design doc), treat as historical design intent - not a pending API.
> - **Native rename `PrefetchStrategy` → `DownloadMode` (2026-04-10)**: the native C++ enum `mediacache::PrefetchStrategy` and all bridge usages (`prefetchStrategy:`/`prefetch_strategy`/`VideoPrefetchStrategy`/`MC_PREFETCH_PROGRESSIVE|FULL|DEFAULT`) are now renamed to `DownloadMode` / `downloadMode` / `VideoDownloadMode` / `MC_DOWNLOAD_MODE_*` across C API, MediaCacheKit (Swift), media-cache-android (Kotlin), `media-cache-react-native`, `media_cache`, `media_cache_video_player_android`, `media_cache_video_player_avfoundation`, and Capacitor. JS field name was already `downloadMode`; wire keys (`"prefetchStrategy"` in JSON payloads on the RN/Capacitor/Flutter bridges) are renamed to `"downloadMode"` in lockstep. **Breaking change** - no aliasing, pre-release cleanup.
> - **A2 / Capacitor iOS `getEntry`**: ✅ Fixed - registered in `MediaCachePlugin.swift:pluginMethods` (the legacy Obj-C `.m` file had it; the modern `CAPBridgedPlugin` array didn't, so the `@objc func getEntry` was unreachable from JS).
> - **A6 / Capacitor web `invalidateByTag` count**: ✅ Fixed - JS core `invalidateByTag` now returns `Promise<number>` (the number of entries invalidated); the Capacitor web wrapper surfaces it instead of hardcoded `0`.
> - **Test-count drift**: the §Test Count Summary table below is now re-measured against disk (previous numbers referenced several files that had been consolidated or deleted during the RN mock-test cleanup). See the table for the accurate per-layer counts.

**Legend:**
- ✅ Tested (unit/integration/e2e)
- ⚠️ Partially tested (some paths covered)
- ❌ Not tested
- ➖ Not applicable to this layer
- 🔲 Not implemented

> **Hybrid framework columns (RN, Flutter, Capacitor):** Each cell shows the best available coverage combining bridge-level mock tests (fast CI, no device needed) and on-device E2E tests (Detox / Flutter integration_test / Maestro). Device E2E is noted where available since it exercises the full stack (JS/Dart → bridge → native SDK → C++ core → disk/network).

---

## Layer Map

```
Layer 0  libmediacache (C++17)                                         - core engine
Layer 1  media-cache-android (Kotlin/JNI) / MediaCacheKit (Swift/ObjC)  - native SDKs
Layer 2  media-cache (npm) - JS core                                   - web engine
Layer 3  Hybrid frameworks (dual-engine: JS on web, C++ on native):
           • React Native (bridge mocks + Detox E2E)
           • Capacitor / Ionic (web plugin mocks + Maestro E2E)
Layer 3b Native frameworks (C++ core only, no web target):
           • Flutter (MethodChannel mocks + integration_test E2E on Android/iOS,
             `dart:ffi` on macOS/Linux/Windows). Flutter Web is intentionally
             not shipped - see §"Flutter Web not supported" below.
Layer 4  Framework bindings: React, Vue, Angular, Svelte, Solid, Preact hooks/stores
```

### Flutter Web not supported

`media_cache` does **not** ship to Flutter Web.

What that means for this matrix:

- Any row that used to list coverage in a "Flutter web" column is N/A.
- The "Layer 3 Hybrid" block above covers **React Native** and **Capacitor
  only**. Flutter is a native framework in MediaCache's taxonomy - it runs
  the C++17 core on every platform it ships to (Android, iOS, macOS, Linux,
  Windows), just delivered through MethodChannel on mobile and `dart:ffi`
  on desktop.
- At runtime on web, every `MediaCache.*` call throws a descriptive
  `UnsupportedError` from `media_cache_stub.dart`. A Flutter-Web-hosted app
  that needs media caching can target the `media-cache` npm package from
  its JS/TS entry points directly - the surface area there is a superset
  of what the Flutter facade exposes.

---

## 0. Cache Creation, Configuration & Lifecycle

| Feature | L0 C++ | L1 Android | L1 iOS | L2 JS | RN | Flutter | Capacitor | L4 Frameworks |
|---------|--------|------------|--------|-------|-----|---------|-----------|---------------|
| **Basic creation (config → instance)** | ⚠️ fixture only | ✅ JVM (CacheConfig defaults, enum values, CacheLocationTest: nullable basePath resolves to cacheDir/mediacache, location+name choose the dir, explicit basePath wins, withResolvedBasePath preserves the rest, constructor without a path throws and names MediaCache.create) + instrumented (NativeBridge createCacheWithHttp, MediaCache CacheConfig ctor, Context ctor, multiple create/destroy cycles) | ✅ XCTest (implicit in all 34 tests; testCacheReleasedViaARC verifies ARC lifecycle; testCreateBuildsTheSameCacheAsTheInitializer covers the MediaCache.create spelling) | ✅ media-cache.test (11 config validation cases: minimal config, _storage/_fetcher exposed, custom name, maxSizeBytes, all strategy types, double-destroy, default fetcher, defaultTTL, debug, ignoreServerHeaders, credentials, eviction policy shorthands, concurrency, isServiceWorkerControlled, includeQueryString, custom headers, per-request header merge) | ❌ | ❌ | ✅ index-proxy.test (create takes a flat config and nests it for the wire, defaults to `{}`, supplies the handle on every later call, two caches get their own handles, `resolveSignedUrl` stripped before the bridge, module exposes nothing but `create`) | ➖ |
| **destroy / cleanup** | ❌ | ✅ instrumented (destroyedCacheThrowsOnUse, doubleDestroyIsSafe, NativeBridge destroyCache) | ✅ XCTest (testCacheReleasedViaARC - ARC-based dealloc; testDestroyIsIdempotent; testDestroyFlushesTheIndexWithoutWaitingForRelease - index debounced 10 min, so the file can only come from the explicit flush; testEntriesSurviveDestroyAndReopen) | ✅ media-cache.test (1 case) | ❌ | ❌ | ✅ index-proxy.test (`cache.destroy()` forwards this cache's handle and takes its resolver down with it), logging.test (log subscription removed) | ➖ |
| **defaultStrategy config** | ✅ test_strategy | ❌ | ❌ | ✅ media-cache.test (2 cases) | ❌ | ❌ | ❌ | ➖ |
| **maxSizeBytes config** | ✅ test_eviction | ❌ | ❌ | ✅ eviction-policy.test | ❌ | ❌ | ❌ | ➖ |
| **Multi-instance (same storage, different names)** | ✅ BasePathIsolation (1 case) | ❌ | ❌ | ✅ multi-instance.test (9 cases: has/list/stats/delete/clear/pin/sync/events isolation) + MetadataStore (3 cases) + SW multi-instance routing: unit (27 cases) + handler integration (10 cases) | ❌ | ❌ | ❌ | ➖ |
| **Namespace isolation (index keys)** | ❌ | ❌ | ❌ | ✅ eviction-policy.test (3 cases: separate keys, default key, migration) | ❌ | ❌ | ❌ | ➖ |
| **Legacy → named migration** | ➖ | ➖ | ➖ | ✅ eviction-policy.test (1 case) | ➖ | ➖ | ➖ | ➖ |
| **Plugins (JS 6-hook surface: requestWillStart / cacheKeyWillResolve / cacheWillRead / cacheWillWrite / cacheWillEvict / handlerDidError)** | ✅ test_cache_plugins.cpp (13 cases: hook firing, cacheKeyWillResolve rewrite, cacheWillRead/Write file transform, cacheWillEvict veto, handlerDidError recovery, factory registry lookup/create, hook ordering) | ✅ JVM CachePluginTest (NativeCustomCachePlugin properties, defaults, CacheConfig integration) + instrumented NativeBridgeInstrumentedTest (hasCachePluginFactory/createCachePluginFromFactory[+config]/destroyCachePluginHandle/createCacheWithUnknownPluginHandlesIsTolerant) | ✅ MediaCacheKit CachePluginTests.swift (8 cases: factory registration, NSValue handle creation, scalar config passing, key rewriting, unregistered-plugin tolerance, end-to-end via PluginTestHTTPServer) | ✅ media-cache.test (5 cases: cacheKeyWillResolve, cacheWillRead, cacheWillWrite, requestWillStart, handlerDidError) | ✅ MediaCache.test (serializeConfig plugins: string shorthand / object form / non-scalar filtered / default empty) | ✅ media_cache_channel_test.dart (2 cases: CachePluginConfig + string shorthand serialisation, default empty plugins) | ✅ index-proxy.test + iOS/Android plugin parse paths (bridge-safe: only string name + scalar config cross) | ➖ |
| **Custom C++ CachePlugin e2e (user-authored factory compiled into app binary, exercised end-to-end - proves zero-bridge-crossing policy for plugin data)** | ✅ `tester-plugins/demo_plugins.cpp` - 4 reusable factories (`xor-encrypt`, `hook-counter`, `key-prefix`, `evict-veto`) + C counter API (`mc_demo_*`) symlinked into every tester app | ✅ examples/android `PluginE2ETest.kt` (4 instrumented: library loaded + factories registered, XOR round-trip, key-prefix rewrite, eviction veto) - AGP CMake prefab build of `libtester_plugins.so` | ✅ examples/ios `DemoPluginsE2ETests.swift` (4 XCTest: library loaded + factories registered, XOR ciphertext-on-disk → decrypt-on-hit, key-prefix `cacheKeyWillResolve`, eviction veto w/ `protectedPrefix`) - SwiftPM `DemoPlugins` target | ➖ | ✅ examples/rn `cache-integration.test.ts` (4 Detox: mirrors XCTest matrix via `DemoPluginCounters` RN module on both Android + iOS) - `DemoPlugins.podspec` (iOS) + `libtester_plugins.so` via prefab (Android) | ✅ examples/flutter `plugins_test.dart` (4 integration_test: mirrors XCTest matrix via `DemoPluginCounters` MethodChannel) - local `demo_plugins` Flutter plugin, SwiftPM (iOS) + CMake prefab (Android) | ✅ examples/ionic `.maestro/45-48-plugins-*.yaml` (4 flows: loaded, XOR round-trip, key-prefix, evict-veto) via `DemoPluginCounters` Capacitor plugin + 4 `TestRunnerPage` deep-link ops - SwiftPM `DemoPlugins` package (iOS) + CMake prefab (Android) | ➖ |
| **Custom C++ IEvictionPolicy e2e (user-authored factory compiled into app binary, exercised end-to-end - proves zero-bridge-crossing for eviction decisions)** | ✅ `tester-plugins/demo_eviction_policies.cpp` - 3 reusable factories (`fifo`, `priority-prefix`, `evict-none`) + C counter API (`mc_demo_policy_*`) symlinked into every tester app | ✅ examples/android `EvictionPolicyE2ETest.kt` (3 instrumented: library loaded + all three factories registered, priority-prefix protects pinned/, evict-none preserves all entries past budget) - AGP CMake prefab build of `libtester_plugins.so` | ✅ examples/ios `DemoEvictionPoliciesE2ETests.swift` (3 XCTest: mirrors Android matrix via `NativeCustomEvictionPolicy` + `mc_demo_policy_*` C API) - SwiftPM `DemoPlugins` target | ➖ | ✅ examples/rn `cache-integration.test.ts` (3 Detox: `policy-loaded`, `policy-priority-prefix`, `policy-evict-none` via `DemoPluginCounters` RN module) - `DemoPlugins.podspec` (iOS) + `libtester_plugins.so` via prefab (Android) | ✅ examples/flutter `eviction_policy_test.dart` (3 integration_test: mirrors Android matrix via `DemoPluginCounters` MethodChannel + `EvictionPolicyWithConfig`) - local `demo_plugins` Flutter plugin, SwiftPM (iOS) + CMake prefab (Android) | ✅ examples/ionic `.maestro/49-51-policy-*.yaml` (3 flows: loaded, priority-prefix, evict-none) via `DemoPluginCounters` Capacitor plugin + 3 `TestRunnerPage` deep-link ops - SwiftPM `DemoPlugins` package (iOS) + CMake prefab (Android) | ➖ |
| **Sync API (getMetadataSync, getEntrySync)** | ➖ | ➖ | ➖ | ✅ media-cache.test (4 cases) | ➖ | ➖ | ➖ | ➖ |
| **put (direct store without fetch - bytes / base64)** | ✅ libmediacache `put_test.cpp` (UrlBytes / KeyOnlyBytes / RequiresCacheKeyForUrlless / OptionsPersistedAsRequestDefaults / UrlFullSwrEntry_PreservesRequestDefaultsAcrossRevalidate) | ✅ JVM `PutOptionsParsingTest` + instrumented `MediaCachePutInstrumentedTest` (url-bound / key-only / persists requestDefaults / get-cache-only round-trip / cacheKey-required guard) | ✅ XCTest `MediaCachePutTests` (5 cases: url-bound / key-only / cacheKey-required / persists requestDefaults / put-then-get cache-only) | ✅ media-cache.test `put*.test.ts` (~12 cases) | ✅ Detox `TestRunnerScreen` 5 ops (`put-with-url`, `put-without-url`, `put-missing-cache-key-rejects`, `put-persists-defaults`, `put-then-get-cache-only`) | ✅ Flutter `media_cache_channel_test.dart put()` (5 cases: url+bytes, url=null+cacheKey, persisted defaults, retry JSON, null-result throws) + `integration_test/put_test.dart` (5 device cases) | ✅ Capacitor `index-proxy.test put` (5 cases: Uint8Array→base64, ArrayBuffer→base64, pre-encoded passthrough, url-null+cacheKey, missing-cacheKey throws) + `web-integration.test put` (5 cases: stores entry, key-only entry, missing-cacheKey throws, persists requestDefaults, put+cache-only get) + `.maestro/59-61-put-*.yaml` (3 device flows) | ➖ |
| **put from file path (zero-copy `rename(2)` / `copyFile` adoption - `data: { path, move? }`)** | ✅ libmediacache `test_put.cpp PutFromPathTest` (8 cases: copy-leaves-source / move-unlinks-source / filename-override-beats-basename / missing-source-empty-key / url-less-requires-cacheKey / url-less+cacheKey-stores-and-serves / source-inside-cache-tree-rejected / replace-previous-payload). C++ core uses `std::filesystem::rename` with `EXDEV` fallback to `copy_file` + `unlink`. C-API `mc_put_from_path` round-tripped via `mediacache_capi.cpp` | ✅ Instrumented `MediaCachePutInstrumentedTest` (6 cases: `putFile_copyMode_storesAndLeavesSourceInPlace` / `putFile_moveMode_unlinksSource` / `putFile_filenameOverride_winsOverBasename` / `putFile_missingSource_throws` / `putFile_urlLessRequiresCacheKey` / `putFile_urlLessWithCacheKey_servesFromCache`) - exercises Kotlin `MediaCache.putFile` → JNI `Java_..._NativeBridge_putFromPath` → C++ core | ✅ XCTest `MediaCachePutTests` (6 cases: `testPutFromPathCopyModeStoresAndLeavesSourceInPlace` / `…MoveModeUnlinksSource` / `…FilenameOverrideWinsOverBasename` / `…MissingSourceThrows` / `…UrlLessRequiresCacheKey` / `…UrlLessWithCacheKeyServesFromCache`) - Swift `cache.put(_:filePath:move:options:)` → ObjC++ `MCNativeCache.putFromPath` → C++ core | ✅ JS-core `put-from-path.test.ts` (14 cases: `isPutFilePath` guard ×2, `FilesystemStorageAdapter writeFromPath` zero-copy ×7 incl. source-inside-cache rejection + URL-less requires cacheKey, `MemoryStorageAdapter` `fs.readFile` fallback ×2, `file://` URI prefix stripping ×2, base64 string put ×1) | ✅ Detox `TestRunnerScreen` 3 ops (`put-from-file-copy`, `put-from-file-move`, `put-from-file-then-cache-only-get`) - uses `expo-file-system` to materialise a temp file, then asserts source persistence/deletion + `cache-only` get round-trip on iOS + Android | ✅ Flutter channel `media_cache_channel_test.dart` (4 cases: `putFromPath sends srcPath + move + persistable defaults` / `copy-mode (move=false) preserves wire shape` / `sends url=null for keyless puts` / `throws StateError when native returns null`) - bytes never cross the channel; FFI path covered via Dart `bindings.dart` `McPutFromPath{Native,Dart}` | ✅ Capacitor `web-integration.test putFromPath throws on web` (1 case - explicit `UnsupportedError` on browser shim) + `.maestro/62-put-from-file-copy.yaml` + `63-put-from-file-move.yaml` (2 device flows on iOS + Android, source created via `@capacitor/filesystem`) | ➖ (no FS in browsers - JS core throws a clear "no Node fs available" error; Capacitor web shim throws `UnsupportedError`) |
| **Storage layout (`mirror` / `flat` / `hashed`) + cache-level `defaultNaming` (`original` / `uuid` / `custom`)** | ✅ libmediacache `test_storage_layout.cpp` (12 cases: `Mirror_PreservesUrlHierarchyAsFolders` / `Mirror_NoSetFilename_UsesUrlBasename` / `Mirror_SetFilenameDifferentFromUrl_ReplacesBasename` / `Mirror_SiblingKeysClusterUnderSharedFolder` / `Mirror_CustomCacheKey_SlashesBecomeFolders` / `Mirror_CustomCacheKey_FilenameOverrideReplacesLeaf` / `Flat_AllEntriesShareTheRootDirectory` / `Flat_NoSetFilename_UsesPerKeyHashFallback` / `Hashed_WritesIntoOpaquePerKeyDir` / `Hashed_TwoKeysProduceTwoDirs` / `Mirror_IndexLivesInDedicatedDotIndexFolder` / `Mirror_DeleteAllOnlyRemovesOwnFiles`) - exercises `RangeStore::dataPath` / `keyDir` / `indexPath` / `setFilename` / `deleteAll` for every layout. `MediaCache::put` + `StrategyEngine` honour `config.defaultNaming` (`media_cache.cpp::resolveFilenameForPut`, `strategy_engine.cpp::ensureDownloadFilename`). | ✅ Instrumented `StorageLayoutE2ETest` (5 cases: `mirrorLayout_customCacheKeyWithSlashes_createsRealFolders` / `mirrorLayout_filenameOverride_replacesLeafSegment` / `mirrorLayout_siblingKeysClusterUnderSharedFolder` / `flatLayout_allEntriesShareTheRootDirectory` / `hashedLayout_writesIntoOpaquePerKeyDirectories` / `defaultNamingUuid_picksUuidShapedFilenameInFlatLayout`) - drives `CacheConfig(layout=…, defaultNaming=…)` end-to-end through Kotlin `MediaCache.put()` → JNI `createCacheWithHttp` → libmediacache, then walks the on-disk tree under `<basePath>/data/` to assert the exact path-shape contract. | ✅ XCTest `StorageLayoutE2ETests` (5 cases: `testMirrorLayout_customCacheKeyWithSlashes_createsRealFolders` / `testMirrorLayout_filenameOverride_replacesLeafSegment` / `testMirrorLayout_siblingKeysClusterUnderSharedFolder` / `testFlatLayout_allEntriesShareTheRootDirectory` / `testHashedLayout_writesIntoOpaquePerKeyDirectories` / `testDefaultNamingUuid_picksUuidShapedFilenameInFlatLayout`) - drives Swift `CacheConfig(layout:, defaultNaming:)` through `MCNativeCache` → libmediacache, then walks the on-disk tree under `<basePath>/data/` with `FileManager` to pin the same path-shape contract. | ✅ Vitest `storage-layout.test.ts` (29 cases: `mirrorPath` invariants ×5, `flatPath` / `flatPathSafe` ×4, `hashedPath` byte-identical-to-C++ ×3, `resolvePhysicalPath` dispatcher ×4, `sanitizeKeySegment` ×3, **3×3 layout × naming matrix end-to-end ×9**, defaults-to-mirror fallback ×1) **+** `filesystem-storage-layout.test.ts` (8 on-disk integration cases: mirror nested folders / sibling clustering / custom slash keys / round-trip; flat single-dir / round-trip; hashed opaque-dir / two-keys-isolated) **+** `opfs-storage.test.ts` updated for nested-dir mirror layout (special-chars normalisation now asserts the new sanitised key shape) **+** `sw-handler.test.ts` `keyToUrl/urlToKey` updated for mirror's URL-segment-preserving synthetic URL. | ➖ (RN forwards `layout` + `defaultNaming` to media-cache-android / MediaCacheKit unchanged; on-disk shape pinned by the native instrumented + XCTest suites above) | ✅ Flutter `integration_test/storage_layout_test.dart` (5 device cases: mirror slash-keys / mirror filename-override-replaces-leaf / flat single-dir / hashed opaque-dirs / `defaultNaming=uuid`) - drives `CacheConfig(layout:, defaultNaming:)` over the FFI bridge and walks `<basePath>/data/` with `dart:io` to assert the same path-shape contract on iOS + Android. | ➖ (Capacitor forwards `layout` + `defaultNaming` to media-cache-android / MediaCacheKit unchanged; on-disk shape pinned by the native suites above) | ➖ |
| **RN binary `put` JSI fast path (zero-copy `__mc_writeBytes` host fn - bypasses base64 + JSON bridge on writes)** | ➖ (RN transport-layer optimisation; C++ core unchanged - `MediaCache::put(url, bytes, size, opts)` already covered by `put_test.cpp` above) | ➖ (Kotlin entry-point unchanged; JNI-side `nativeRegisterInstance` / `nativeUnregisterInstance` / `nativeInstallJSI` exercised transitively by every put op below - `__mc_writeBytes` is unreachable without a successful JSI install + registry insert) | ➖ (Swift entry-point unchanged; ObjC++-side `installWriteBytesBinding` + `InstanceRegistry::registerCache` / `unregisterCache` from `create:` / `destroyInstance:` exercised transitively by every put op below - `__mc_writeBytes` is unreachable without a successful JSI install + registry insert) | ➖ (web has no JSI - bytes are passed straight to the storage adapter) | ✅ Vitest `put-dispatch.test.ts` (13 cases): JSI path - `Uint8Array` zero-copy ×1, `ArrayBuffer` forwarded as-is ×1, base64 string decoded in JS once before host fn ×1, `Uint8Array` non-zero `byteOffset` (`subarray()`) tightly repacked before crossing JSI ×1, options object forwarded verbatim ×1, host-fn throws propagate as promise rejections ×1; bridge fallback - `Uint8Array` base64-encoded ×1, base64 string passthrough ×1, `ArrayBuffer` normalised → base64 ×1, options forwarded verbatim ×1; pre-validation guards - URL-less + missing cacheKey throws synchronously ×2 + URL-less + cacheKey reaches dispatch ×1. **Plus** Detox e2e `put binary: JSI fast path installed, bytes round-trip exactly` on iOS + Android (asserts `typeof globalThis.__mc_writeBytes === 'function'` after first put + 4 KB binary fixture round-trips byte-exact via cache → read fast path) | ➖ (Flutter uses platform channels + FFI for binary writes; no JSI dependency) | ➖ (Capacitor uses base64 over the bridge - no JSI binding) | ➖ |
| **Signed URL re-resolution (403 → re-resolve)** | ✅ test_signed_url | ✅ instrumented (3 cases) | ✅ XCTest (3 cases) | ✅ media-cache.test (1 case) + Playwright (7 e2e cases) | ✅ Detox (3 cases) | ✅ integration_test (3 cases) | ✅ Maestro (3 flows) | ➖ |
| **Tags (store with tags, query by tag)** | ✅ test_cache_index | ❌ | ❌ | ✅ media-cache.test (invalidateByTag) | ❌ | ❌ | ❌ | ➖ |
| **Error handling (network failure → error state)** | ✅ test_strategy | ❌ | ❌ | ✅ media-cache.test, use-cached-media.test | ❌ | ❌ | ❌ | ➖ |
| **Concurrency / request dedup** | ✅ test_download_dedup (6 cases) | ❌ | ❌ | ✅ strategies-e2e (concurrency section) | ❌ | ❌ | ❌ | ➖ |
| **Download queue / priority** | ➖ (`DownloadManager` priority queue ordering proven by per-binding e2e tests below) | ✅ instrumented `MediaCacheInstrumentedTest.priorityOrderingDrivesQueueOrder` (B5 anchor - `maxConcurrentDownloads = 1`, blocker stalls slot 0, low/normal/high enqueued in inverse priority, asserts completion order = high → normal → low) | ✅ XCTest `MediaCacheGetOptionsTests.testPriorityOrderingDrivesQueueOrder` (B5 anchor - same shape as Kotlin) | ✅ queue.test (5 cases - high-before-low, fairness, cancellation, etc.) **+ Playwright `priority-pinned.spec.ts` "high → normal → low completion order under maxConcurrentDownloads=1" (B5 anchor - same blocker pattern as the native suites, runs in real Chromium against the Vite `/cdn/bench/*?delay=N` origin so `DownloadQueue.insertByPriority` is asserted on a real worker queue, not just a length check)** | ✅ Detox `getoptions-priority-ordering` (B5 anchor - same blocker + priority-inverse-enqueue pattern, asserts completion order via per-promise `.then(() => order.push())`) | ✅ integration_test `get_options_test.dart` "GetOptions(priority): high → normal → low under maxConcurrentDownloads = 1" (B5 anchor - closes the pre-B5 `GetOptions.priority` parity gap on Dart) | ✅ Maestro `58-getoptions-priority-ordering.yaml` driving `getoptions-priority-ordering` op | ➖ |
| **Prefetch** | ✅ test_strategy | ❌ | ❌ | ✅ strategies-e2e | ❌ | ❌ | ❌ | ➖ |
| **setOnline / connectivity** | ✅ test_retry | ✅ instrumented (ConnectivityBridge start/stop/cycles, ConnectivityObserver JNI round-trip, seedsInitialOnlineState) | ✅ XCTest (testConnectivityBridgeStartStop - NWPathConnectivityBridge with real NWPathMonitor) | ➖ (browser online/offline) | ❌ | ❌ | ❌ | ➖ |

### Key gaps in this section

- ~~**No dedicated creation/config tests**~~ - ✅ FIXED: `media-cache.test.ts` now has 11 dedicated config validation tests verifying minimal config, all strategy types, eviction policy shorthands, concurrency, credentials, includeQueryString, custom headers merge, and more
- ~~**Multi-instance at MediaCache level not tested**~~ - ✅ FIXED: `multi-instance.test.ts` (9 cases) tests two full `MediaCache({ name })` verifying `has`/`list`/`stats`/`delete`/`clear`/`pin`/`sync`/`events` isolation. Plus SW routing: unit (27) + handler (10) + e2e (8).
- ~~**C++ has no multi-instance or basePath isolation tests**~~ - ✅ FIXED: `BasePathIsolation.TwoInstancesWithDifferentBasePaths` in `test_media_cache.cpp`
- **SDK tests comprehensive** - Android has 78 JVM unit tests + 99 instrumented tests (177 total, including 13 eviction-specific, +4 TTL/Cache-Control, +3 ETag, +3 strategy) covering JNI bridge round-trips, full MediaCache lifecycle, strategies (SWR, cacheKey, per-request), TTL (max-age, no-store, immutable, ttl=0), ETag/revalidation, pin/unpin, custom headers, ConnectivityBridge, and eviction. iOS has 87 XCTests (21 HLS rewriter + 34 lifecycle + 13 eviction + 10 streaming pipeline + 9 resource loader) covering full MediaCache facade, strategies (SWR, cacheKey, per-request, defaultStrategy), TTL/Cache-Control, ETag, pin/unpin, connectivity bridge, and size-based/policy-based eviction.
- **Framework integration tests added** - Replaced mock-assert-mock tests with real integration tests:
  - **RN JsBackend**: 22 real integration tests (MemoryStorageAdapter + spy fetcher, no mocks) covering lifecycle, get/has/invalidate/clear, strategies, stats, metrics, events, list/getEntry, pin/unpin, eviction, onProgress
  - **RN Factory + CacheStore**: 12 real integration tests - backend resolution, end-to-end operations through factory, CacheStore snapshots, download tracking, resolve(), event subscriptions
  - **Capacitor Web**: 20 real integration tests (MediaCacheWeb plugin + MemoryStorageAdapter, no mocks) covering lifecycle, get/has, invalidate/clear, strategies, stats/metrics, listAll/sync, pin/unpin, events, eviction, streaming sessions
  - **RN Detox (device)**: 20 E2E tests via TestRunner screen (get miss/hit, has, invalidate, clear, stats, metrics, events, list, strategies, getEntry, eviction, ttl-expire, network-first, cache-only, invalidateByTag, sync, pin/unpin, SWR) - requires device/emulator
  - **Flutter integration_test (device)**: 25 on-device tests (Dart → MethodChannel → Kotlin/Swift → C++) covering lifecycle, get/has, invalidate/clear, pin/unpin, invalidateByTag, strategies (network-first, cache-only, SWR), stats, metrics, listAll/sync, events, streaming, eviction, ttl=0 re-fetch
  - **Capacitor Maestro (device)**: 21-step YAML flow covering all core operations through the native bridge (get miss/hit, has, invalidate, clear, stats, metrics, list, events, strategies, streaming, eviction, ttl-expire, network-first, cache-only, invalidateByTag, sync, pin/unpin, SWR)
  - Deleted 5 pointless mock-assert-mock test files (native-backend.test.ts, js-backend.test.ts, storage-adapters.test.ts, player-adapter.test.ts, web.test.ts). Kept serializeConfig (pure function), context.test.tsx (real React), memory-pressure.test.ts (real logic), media-cache-player.test.ts (real DOM), factory.test.ts (real platform detection)

---

## 1. Core Cache Operations

| Feature | L0 C++ | L1 Android | L1 iOS | L2 JS | RN | Flutter | Capacitor | L4 React | L4 Vue/Ang/Svelte/Solid/Preact | L5 Browser E2E |
|---------|--------|------------|--------|-------|-----|---------|-----------|----------|-------------------------------|----------------|
| **get (fetch + cache)** | ✅ test_media_cache, test_strategy | ✅ JVM (CachedMedia parsing) + instrumented (getBlocking fetch+cache, cache-hit on 2nd call, suspend get, strategies) | ✅ XCTest (testGetFetchesAndCaches, testGetServesFromCacheOnSecondCall) | ✅ media-cache.test | ✅ Detox (get miss/hit) | ✅ integration_test (get miss/hit) | ✅ Maestro (GET MISS/HIT) | ✅ use-cached-media.test | ⚠️ binding-only tests | ✅ sw-strategy-roundtrip |
| **has** | ✅ test_media_cache | ✅ instrumented (hasReturnsFalse + verified after get/invalidate/clear) | ✅ XCTest (testHasReturnsFalseForUncachedKey) | ✅ media-cache.test | ✅ Detox (has true/false) | ✅ integration_test (has true/false) | ✅ Maestro (HAS TRUE/FALSE) | ➖ | ➖ | ➖ |
| **invalidate (by key)** | ✅ test_media_cache | ✅ instrumented (invalidateRemovesEntry, NativeBridge invalidate smoke) | ✅ XCTest (testInvalidateRemovesEntry) | ✅ media-cache.test | ✅ Detox | ✅ integration_test | ✅ Maestro | ➖ | ➖ | ➖ |
| **invalidate (batch of keys)** | ✅ test_media_cache (removes every known key, counts only the ones that were there, soft keeps the bytes) | ✅ instrumented (invalidateManyRemovesEveryKeyItIsGiven, invalidateManyCountsOnlyKeysThatWereThere, NativeBridge empty/absent smoke) | ✅ XCTest (testInvalidateManyRemovesEveryKeyItIsGiven, testInvalidateManyCountsOnlyTheKeysThatWereThere) | ✅ media-cache.test (batch, count, deleteMany alias) | ✅ invalidate-many-dispatch.test (one bridge call, empty list skipped) | ✅ channel test (keys forwarded + count, empty list never reaches native) | ✅ index-proxy (count unwrapped, empty list skipped) | ➖ | ➖ | ➖ |
| **invalidate (by tag)** | ✅ test_media_cache | ✅ instrumented (invalidateByTagRemovesTaggedEntries - 2 tagged + 1 untagged) | ✅ XCTest (testInvalidateByTagRemovesTaggedEntries) | ✅ media-cache.test | ✅ Detox (invalidateByTag) | ⚠️ integration_test (invalidateByTag) | ✅ Maestro (INVALIDATEBYTAG) | ➖ | ➖ | ➖ |
| **clear** | ✅ test_media_cache | ✅ instrumented (clearRemovesAllEntries, NativeBridge deleteAll smoke) | ✅ XCTest (testClearRemovesAllEntries) | ✅ media-cache.test | ✅ Detox | ✅ integration_test | ✅ Maestro | ➖ | ➖ | ➖ |
| **listAll / getEntry** | ✅ test_media_cache, test_cache_index | ✅ JVM (parsing) + instrumented (listAll 2 entries, getEntry metadata, getEntry null for missing) | ✅ XCTest (testEntriesReturnsAllEntries) | ✅ media-cache.test | ✅ Detox (list, getEntry) | ✅ integration_test (listAll) | ✅ Maestro (`09-list.yaml` + `32-get-entry.yaml` - both flows exist and assert `RESULT OK` against the `get-entry` op which calls `cache.getEntry(key)` and the `null`-for-missing path) | ➖ | ➖ | ➖ |
| **sync (index ↔ files)** | ✅ test_media_cache, test_cache_sync_events | ✅ JVM (parsing) + instrumented (sync on clean cache, NativeBridge syncCache smoke) | ✅ XCTest (testSyncOnCleanCacheReturnsZeroes) | ✅ media-cache.test | ✅ Detox (sync) | ⚠️ integration_test (sync) | ✅ Maestro (SYNC) | ➖ | ➖ | ➖ |
| **put (direct store)** | ✅ libmediacache `put_test.cpp` (5 cases) | ✅ JVM `PutOptionsParsingTest` + instrumented `MediaCachePutInstrumentedTest` (5 cases) | ✅ XCTest `MediaCachePutTests` (5 cases) | ✅ media-cache.test `put*.test.ts` (~12 cases) | ✅ Detox 5 ops (`put-with-url`, `put-without-url`, `put-missing-cache-key-rejects`, `put-persists-defaults`, `put-then-get-cache-only`) | ✅ channel test (5 cases) + integration_test (5 device cases) | ✅ index-proxy + web-integration (5 + 5 cases) + `.maestro/59-61-put-*.yaml` | ➖ | ➖ | ➖ |
| **put (url=null, cacheKey-only entry)** | ✅ libmediacache `put_test.cpp KeyOnlyBytes` + `RequiresCacheKeyForUrlless` | ✅ instrumented `MediaCachePutInstrumentedTest.urlNullEntryIsNonRefetchable` + JVM throws-on-missing-cacheKey | ✅ XCTest `testKeyOnlyEntry_HasNonRefetchableDefault` + cacheKey-required guard | ✅ media-cache.test `put*.test.ts` (`url=null requires cacheKey`, `keyless entry refetchable=false`) | ✅ Detox `put-without-url` + `put-missing-cache-key-rejects` | ✅ channel test (`put with url=null forwards cacheKey and key-only entry`) + integration_test (`put with url=null + cacheKey`) | ✅ index-proxy `put with url=null + cacheKey` + web-integration `put with url=null + cacheKey` + `.maestro/60-put-without-url.yaml` | ➖ | ➖ | ➖ |
| **mapFile / mappedData (zero-copy mmap)** | ✅ test_media_cache (MapFileReturnsValidMapping, MapFileReturnsNulloptForUnknownKey, MapFileMoveSemantics) | ✅ instrumented (mapFileReturnsDirectByteBuffer, mapFileReturnsNullForUnknownKey) | ✅ XCTest (testMappedDataReturnsCorrectBytes, testMappedDataReturnsNilForUnknownKey) | ➖ (browser uses page cache) | ❌ | ❌ | ❌ | ➖ | ➖ | ➖ |

---

## 2. Cache Strategies

| Strategy | L0 C++ | L1 Android | L1 iOS | L2 JS | RN | Flutter | Capacitor | L5 Browser E2E |
|----------|--------|------------|--------|-------|-----|---------|-----------|----------------|
| **cache-first** | ✅ test_strategy + test_strategy_lifecycle (4) | ✅ instrumented (getBlockingFetchesAndCaches, getBlockingServesFromCacheOnSecondCall) | ✅ XCTest (testGetFetchesAndCaches, testGetServesFromCacheOnSecondCall) | ✅ strategies-e2e + strategy-lifecycle (5) | ✅ Detox (get miss/hit implicit) | ✅ integration_test (get miss/hit implicit) | ✅ Maestro (GET MISS/HIT implicit) | ✅ sw-strategy-roundtrip |
| **network-first** | ✅ test_strategy + test_strategy_lifecycle (4) | ✅ instrumented (networkFirstAlwaysHitsNetwork - 2 requests) | ✅ XCTest (testNetworkFirstAlwaysHitsNetwork) | ✅ strategies-e2e + strategy-lifecycle (5) | ✅ Detox (network-first) | ✅ integration_test (network-first) | ✅ Maestro (NETWORK-FIRST) | ✅ sw-strategy-roundtrip |
| **cache-only** | ✅ test_strategy + test_strategy_lifecycle (3) | ✅ instrumented (cacheOnlyReturnsNullOnMiss) | ✅ XCTest (testCacheOnlyReturnsNilOnMiss) | ✅ strategies-e2e + strategy-lifecycle (4) | ✅ Detox (cache-only) | ✅ integration_test (cache-only returns null for uncached) | ✅ Maestro (CACHE-ONLY) | ✅ sw-strategy-roundtrip |
| **network-only** | ✅ FIXED - test_strategy_lifecycle (8: no write, no pollution, no fallback, events) | ✅ instrumented (networkOnlyDoesNotCache - verifies !fromCache && !has) | ✅ XCTest (testNetworkOnlyDoesNotCache) | ✅ FIXED - strategy-lifecycle (7) + strategies-e2e (corrected) | ✅ Detox (network-only bypasses cache) | ✅ integration_test (network-only bypasses cache) | ✅ Maestro (network-only bypasses cache) | ⚠️ sw-strategy-roundtrip (SW e2e not yet updated) |
| **stale-while-revalidate** | ✅ test_strategy + test_strategy_lifecycle (2) + test_etag_revalidation (SWR 304 refreshes TTL + subsequent cache hit, SWR 200 updates cached data + ETag) + **test_media_cache.GetDoesNotReapExpiredEntriesFromUnrelatedKeys** (façade-level regression: an unrelated `get()` must not wipe an expired entry needed by a later SWR request) | ✅ instrumented (swrReturnsStaleAndRevalidates, swrRevalidation304RefreshesTTL, swrRevalidation200UpdatesCachedData) | ✅ XCTest (testSwrReturnsStaleAndRevalidates, testSwrRevalidation304RefreshesTTL, testSwrRevalidation200UpdatesCachedData) | ✅ strategies-e2e + strategy-lifecycle (2) | ✅ Detox (SWR returns stale, SWR revalidation updates cache) | ✅ integration_test (SWR returns stale, SWR revalidation updates cache) | ✅ Maestro (SWR, SWR revalidation updates cache) | ✅ sw-strategy-roundtrip |
| **Custom cacheKey** | ✅ test_strategy, test_cache_key | ✅ instrumented (customCacheKeyStoresUnderDifferentKey) | ✅ XCTest (testCustomCacheKeyStoresUnderDifferentKey) | ✅ cache-key.test (24 cases: explicit key, includeQueryString default/override/per-request, param order stability, signed URL stripping, integration roundtrips) | ✅ Detox (cacheKey groups URLs, has by key, not by URL) | ✅ integration_test (custom cacheKey groups distinct URLs) | ✅ Maestro (CACHEKEY: CUSTOM KEY GROUPS URLS) | ➖ |
| **defaultStrategy config** | ✅ test_strategy | ⚠️ MediaCacheParsingTest (CacheStrategy enum values verified) | ✅ XCTest (testDefaultStrategyNetworkFirst) | ✅ media-cache.test | ✅ Detox (default-strategy: network-first applies to bare gets) | ✅ integration_test (defaultStrategy networkFirst bare gets) | ✅ Maestro (DEFAULTSTRATEGY CONFIG AT CREATE) | ✅ sw-strategy-roundtrip |
| **per-request strategy** | ✅ test_strategy | ✅ instrumented (perRequestStrategyOverridesDefault) | ✅ XCTest (testPerRequestStrategyOverridesDefault) | ✅ strategies-e2e | ✅ Detox (network-only, network-first, cache-only, SWR overrides) | ✅ integration_test (network-only, network-first, cache-only, SWR overrides) | ✅ Maestro (STRATEGY: NETWORK-ONLY, NETWORK-FIRST, CACHE-ONLY, SWR) | ✅ sw-strategy-roundtrip |

### 2a. ~~BUG~~ FIXED: `network-only` no longer writes to cache

**Status:** ✅ FIXED in both JS and C++ - commit `0f11b8a`

**Severity:** Was High - violated semantics; broke use-case of "fetch without storing"

**Workbox standard (correct semantics):**

| Strategy | Reads cache? | Writes cache? | Fallback? |
|----------|-------------|---------------|-----------|
| **cache-first** | Yes (primary) | Yes (on miss) | Network on miss |
| **network-first** | Yes (fallback) | Yes (always) | Cache on network fail |
| **stale-while-revalidate** | Yes (return immediately) | Yes (background) | Network in background |
| **cache-only** | Yes (only) | No | None - throws on miss |
| **network-only** | **No** | **No** | **None - throws on network fail** |

**Previous broken behavior (both C++ and JS):**

```
// JS: strategies.ts - was calling fetchAndStore which writes to cache
// C++: strategy_engine.cpp - was calling fetchAndStore which writes to store_ and index_
```

**Fix applied:**
1. ✅ **JS `strategies.ts`** - `networkOnly()` now calls `fetch()` directly via `ctx.fetcher`, skips `storage.write()` and `metadata.set()`. Returns `fromCache: false` with no side effects.
2. ✅ **C++ `strategy_engine.cpp`** - `executeNetworkOnly()` now calls `downloads_.http().execute()` directly, returns result without writing to `store_` or `index_`.
3. ✅ **Events** - emits `DownloadStarted`/`DownloadCompleted` but NOT `CacheStored` or `CacheHit`.
4. ✅ **Old tests corrected** - `test_strategy_events.cpp` and `strategies-e2e.test.ts` updated to assert correct (no-write) behavior.

### 2a-bis. ~~BUG~~ FIXED: C++ `MediaCache::get()` reaped expired entries inline, breaking SWR

**Status:** ✅ FIXED in C++ core (JS was already correct).

**Severity:** Was High - broke `stale-while-revalidate` semantics on every native SDK (iOS, Android, RN, Flutter, Capacitor). Web/JS was unaffected because `media-cache.ts` already calls `eviction.enforceSizeLimit()` (size-only) after each `get()`, never `eviction.removeExpired()` on the hot path.

**How it broke:** commit `ba96636` ("inline eviction after get()") added `eviction_->evict()` at the end of `MediaCache::get()` / `getAsync()`. `EvictionManager::evict()` runs two phases: `evictExpired()` then `evictByPolicy()`. The first phase deletes any entry whose `expiresAt < now` and that has no revalidation tokens (etag / last-modified). That means a subsequent SWR request on a `ttl=0` (or otherwise-expired) entry found nothing in the index and fell through to a fresh fetch, returning `fromCache=false` instead of serving stale.

**Why none of the existing tests caught it until the tarball/e2e migration:**

| Layer | Tests that ran | Why they passed |
|---|---|---|
| JS core | `eviction-policy.test` + `media-cache.test` + `strategies-e2e` | JS never had the bug - `media-cache.ts` calls `enforceSizeLimit` directly |
| C++ GTest | `test_strategy_lifecycle.cpp` (21 SWR/etc. cases) | Drives `StrategyEngine` directly - **bypasses the `MediaCache` façade** entirely, so the buggy post-`get()` `evict()` call is never executed |
| C++ GTest | `test_media_cache.cpp` (facade) | Had tests for `GetAndCache`, `Invalidate`, `Stats`, `Pin` etc. - **no SWR + ttl=0 scenario** |
| C++ GTest | `test_eviction.cpp` | Tested `EvictionManager::evict` / `evictExpired` in isolation - correctly deleted expired entries, which is what the unit under test was supposed to do |
| Android / iOS / RN / Flutter / Capacitor device tests | `swrReturnsStaleAndRevalidates` added in commit `6b8a00b`, after the bug in `ba96636` | **These would have caught it**, but only started running reliably end-to-end after the packed-tarball migration forced a full native rebuild against the current C++ core |

**Fix applied:**
1. ✅ **C++ `EvictionManager::enforceSizeLimit()`** - new method mirroring the JS `enforceSizeLimit`. Runs `evictByPolicy(maxSizeBytes)` only when over budget; deliberately does **not** call `evictExpired`.
2. ✅ **C++ `MediaCache::get()` + `getAsync()`** - now call `eviction_->enforceSizeLimit()` instead of `eviction_->evict()`. Expired entries stay in the index for SWR to serve stale.
3. ✅ **Non-SWR reads still reap expired entries** - `StrategyEngine::get()` already calls `eviction_.checkAndEvict(key)` at the top for every strategy except SWR (lines 144-148 of `strategy_engine.cpp`). So cache-first / network-first / cache-only still refetch expired entries on next access.
4. ✅ **Background sweep untouched** - `runIdleSweep` / `runProactiveSweep` still call `evictExpired()` on their timer, so truly-dead expired entries without revalidation tokens are eventually reaped.

**New regression tests (to prevent this pattern recurring):**

| Test | Layer | What it catches |
|---|---|---|
| `EvictionManagerTest.EnforceSizeLimitPreservesExpiredEntries` | C++ unit | `enforceSizeLimit` must not delete expired entries, regardless of revalidation tokens |
| `EvictionManagerTest.EnforceSizeLimitEvictsWhenOverBudget` | C++ unit | `enforceSizeLimit` still runs policy-based eviction when the cache is over its size budget |
| `MediaCacheTest.GetDoesNotReapExpiredEntriesFromUnrelatedKeys` | C++ façade | Façade-level regression: an unrelated `get()` must not wipe an expired entry needed by a later SWR request. Runs ~1.1s (needs wall-clock gap to make `expiresAt < now`); verified to fail with the old `eviction_->evict()` call and pass with `enforceSizeLimit()` |
| `MediaCacheTest.CacheFirstOnExpiredEntryWithoutTokensStillRefetches` | C++ façade | Guards against the fix over-correcting: cache-first on an expired entry without etag/last-modified must still refetch (via `checkAndEvict`), not serve stale indefinitely |

**Coverage-gap lesson:** all future SWR and expiry-related tests should exercise the `MediaCache` façade (`test_media_cache.cpp`), not just `StrategyEngine` (`test_strategy_lifecycle.cpp`), so the full get-path including post-fetch eviction is covered. Tests that rely on `ttl=0` expiring in-process need a wall-clock gap (e.g. `sleep(1100ms)` after `ttl=1`) because `CacheIndex::getExpired` uses strict `<` and synchronous in-process mocks can produce `expiresAt == now` in the same millisecond.

### 2b. Strategy behavior test matrix - ✅ IMPLEMENTED

Full lifecycle tests now exist for all 5 strategies in both JS (`strategy-lifecycle.test.ts`, 23 tests) and C++ (`test_strategy_lifecycle.cpp`, 21 tests). Each test checks all three dimensions:

| Dimension | What to assert |
|-----------|---------------|
| **Network** | Was `fetcher` called? How many times? With what headers? |
| **Cache read** | Was `storage.read()` called? Was `metadata.get()` checked? |
| **Cache write** | After the call, is `cache.has(key)` true or false? Is data in storage? Is metadata present? |

**Tests per strategy (JS Vitest) - ✅ DONE (`strategy-lifecycle.test.ts`):**

| Test | cache-first | network-first | SWR | cache-only | network-only |
|------|------------|---------------|-----|------------|-------------|
| **Cold fetch → hits network** | ✅ | ✅ | ✅ | ❌ throws | ✅ |
| **Cold fetch → writes to cache** | ✅ `has()=true` | ✅ `has()=true` | ✅ `has()=true` | ❌ N/A | **❌ `has()=false`** |
| **Warm fetch → reads from cache** | ✅ no network | ❌ hits network | ✅ returns stale | ✅ from cache | ❌ hits network |
| **Warm fetch → network called?** | ❌ not called | ✅ called | ✅ called (background) | ❌ not called | ✅ called |
| **Warm fetch → cache updated?** | ❌ (already cached) | ✅ overwritten | ✅ (background) | ❌ no | **❌ still no write** |
| **Network failure → returns cached** | ❌ throws | ✅ falls back | ❌ (already returned stale) | ✅ if cached | ❌ throws |
| **Network failure → no cache exists** | ❌ throws | ❌ throws | ❌ throws | ❌ throws | ❌ throws |
| **`fromCache` flag correct** | true/false | true/false | true | true | always false |
| **`result.source`** | 'cached'/'network' | 'network'/'cached' | 'cached' | 'cached' | 'network' |
| **Events emitted correctly** | hit or download | download or hit+fallback | hit + background-download | hit or miss | download only |
| **ETag/If-None-Match sent?** | ✅ if expired | ✅ if expired | ✅ if expired | ❌ no network | **❌ never** |
| **Metadata entry created?** | ✅ | ✅ | ✅ | ❌ read-only | **❌ no metadata** |

**Tests per strategy (C++ GTest) - ✅ DONE (`test_strategy_lifecycle.cpp`):**

Same matrix as above, adapted for C++ API:
- ✅ Check `store->getCachedBytes(key)` returns data or 0
- ✅ Check `index->has(key)` and `index->get(key)` for entry presence
- ✅ Check `mockHttp->getRequestCount(url)` for network calls
- ✅ Check `emittedEvents` vector for correct event types

**Planned tests (Playwright e2e) - still TODO:**

| Test | Description |
|------|-------------|
| **network-only does not appear in cache** | `cache.get(url, {strategy:'network-only'})` → `cache.has(url)` returns `false` |
| **network-first writes to cache** | `cache.get(url, {strategy:'network-first'})` → `cache.has(url)` returns `true` |
| **cache-first serves from SW cache on second request** | Two `cache.get()` calls → request log shows only 1 origin hit |
| **SWR returns stale then updates** | Verify stale data returned immediately, second call gets fresh data |
| **network-only + SW: bypass header still sent** | Verify SW passes through without caching |

---

## 3. TTL & HTTP Header Parsing

| Feature | L0 C++ | L1 Android | L1 iOS | L2 JS | RN | Flutter | Capacitor | L5 Browser E2E |
|---------|--------|------------|--------|-------|-----|---------|-----------|----------------|
| **max-age → TTL** | ✅ test_ttl (30+ cases) | ✅ instrumented (maxAgeCacheFirstRespectsIt) | ✅ XCTest (testMaxAgeCacheFirstRespectsIt) | ✅ media-cache.test | ✅ Detox (ttl-max-age via test-server) | ✅ integration_test (max-age caches correctly) | ✅ Maestro (TTL: MAX-AGE CACHES) | ✅ sw-http-headers-ttl (31 tests) |
| **no-store → ignored (cached)** | ✅ test_ttl | ⚠️ instrumented (noStoreSkipsCache - stale name/assert, aligns to skip; update) | ✅ XCTest (testNoStoreIsIgnoredAndCached, testDefaultStillIgnoresNoStore) | ✅ media-cache.test | ✅ Detox (no-store is ignored - content still cached) | ⚠️ integration_test (no-store prevents caching - stale; update) | ⚠️ Maestro (TTL: NO-STORE SKIPS CACHE - stale; update) | ✅ sw-http-headers-ttl |
| **immutable → cache forever** | ✅ test_ttl | ✅ instrumented (immutableCachesForever) | ✅ XCTest (testImmutableCachesForever) | ✅ | ✅ Detox (ttl-immutable via test-server) | ✅ integration_test (immutable caches forever) | ✅ Maestro (TTL: IMMUTABLE CACHES FOREVER) | ✅ sw-http-headers-ttl |
| **explicit ttl override** | ✅ test_ttl | ✅ instrumented (explicitTtlZeroOverridesServerMaxAge) | ✅ XCTest (testExplicitTtlZeroOverridesServerMaxAge) | ✅ media-cache.test | ✅ Detox (ttl-override via test-server) | ✅ integration_test (ttl=0 overrides max-age) | ✅ Maestro (TTL: TTL=0 OVERRIDES MAX-AGE) | ✅ sw-http-headers-ttl |
| **defaultTTL** | ✅ test_ttl | ❌ | ❌ | ✅ media-cache.test | ❌ | ❌ | ❌ | ✅ sw-http-headers-ttl |
| **ignoreServerHeaders** | ✅ test_ttl (`ResolveTtl.*` + `IgnoreServerHeadersThreading.*`) | ✅ `MediaCacheParsingTest` (CacheConfig + GetOptions) | ✅ `MediaCacheTests` (4 XCTests: cache-level, per-request, past-max-age, default-false) | ✅ `ttl-resolution.test` (30 cases, incl. user-TTL-wins-over-server-max-age) | ❌ | ✅ `media_cache_channel_test` (2 cases) | ✅ `web-integration.test` (3 cases) | ✅ sw-http-headers-ttl |
| **ttl=0 means expire immediately** | ✅ test_ttl | ✅ instrumented (explicitTtlZeroOverridesServerMaxAge) | ✅ XCTest (testExplicitTtlZeroOverridesServerMaxAge) | ✅ media-cache.test | ✅ Detox (ttl-expire) | ✅ integration_test (ttl=0 forces re-fetch) | ✅ Maestro (TTL=0 EXPIRES) | ✅ |
| **Case-insensitive header parsing** | ✅ test_ttl | ❌ | ❌ | ✅ | ❌ | ❌ | ❌ | ✅ sw-http-headers-ttl |

---

## 4. ETag / Conditional Revalidation

| Feature | L0 C++ | L1 Android | L1 iOS | L2 JS | RN | Flutter | Capacitor | L5 Browser E2E |
|---------|--------|------------|--------|-------|-----|---------|-----------|----------------|
| **Store ETag from response** | ✅ test_etag_revalidation | ✅ instrumented (etagStoredFromServerResponse) | ✅ XCTest (testEtagStoredFromServerResponse) | ✅ eviction-policy.test | ✅ Detox (etag-stored via test-server) | ✅ integration_test (ETag stored from response) | ✅ Maestro (ETAG: STORED FROM RESPONSE) | ✅ sw-etag-revalidation |
| **Store Last-Modified** | ✅ test_etag_revalidation | ❌ | ❌ | ✅ eviction-policy.test | ❌ | ❌ | ❌ | ➖ |
| **If-None-Match → 304** | ✅ test_etag_revalidation | ❌ | ❌ | ✅ eviction-policy.test | ✅ Detox (etag-304 via test-server: SWR→304→TTL refresh) | ✅ integration_test (SWR 304 refreshes TTL) | ✅ Maestro (ETAG: SWR 304 REFRESHES TTL) | ✅ sw-etag-revalidation |
| **If-Modified-Since → 304** | ✅ test_etag_revalidation | ❌ | ❌ | ⚠️ eviction preserves, no strategy test | ❌ | ❌ | ❌ | ➖ |
| **304 refreshes TTL** | ✅ test_etag_revalidation (sync + SWR background) | ✅ instrumented (swrRevalidation304RefreshesTTL - 304 refreshes, subsequent cache-first hits) | ✅ XCTest (testSwrRevalidation304RefreshesTTL) | ⚠️ | ✅ Detox (etag-304 verifies cache-first hit after 304) | ✅ integration_test (304 doesn't change data size) | ✅ Maestro (ETAG: SWR 304 REFRESHES TTL) | ✅ sw-etag-revalidation |
| **ETag mismatch → full re-download** | ✅ test_etag_revalidation | ✅ instrumented (expiredEtagEntryRefetches) | ✅ XCTest (testExpiredEtagEntryRefetches) | ❌ | ✅ Detox (etag-update: SWR 200 updates data size) | ✅ integration_test (SWR 200 updates cached data) | ✅ Maestro (ETAG: SWR 200 UPDATES DATA) | ✅ sw-etag-revalidation |
| **SWR + conditional revalidation** | ✅ test_etag_revalidation (SWR sends If-None-Match, SWR 304 refreshes TTL, SWR 200 updates data + ETag) | ✅ instrumented (swrRevalidation304RefreshesTTL, swrRevalidation200UpdatesCachedData) | ✅ XCTest (testSwrRevalidation304RefreshesTTL, testSwrRevalidation200UpdatesCachedData) | ❌ | ✅ Detox (etag-304 + etag-update via test-server) | ✅ integration_test (304 + 200 revalidation) | ✅ Maestro (304 + 200 revalidation via test-server) | ✅ sw-etag-revalidation |
| **Reactive SWR (entryRevalidated event)** | ✅ C++ emits EntryRevalidated (type 16) on 304 and 200 | ✅ EventType.ENTRY_REVALIDATED + onEntryRevalidated() | ✅ EventType.entryRevalidated + onEntryRevalidated() | ✅ etag-revalidation.test (SWR handle: onChange fires revalidating/revalidated on 200, stays cached on 304) + handle.test (5 reactive SWR tests) | ✅ entryRevalidated in EVENT_TYPE_MAP | ✅ entryRevalidated(16) in EventType enum | ✅ entryRevalidated in definitions + native mappers | ✅ hooks subscribe to onChange (zero code needed) |
| **Reactive SWR stream (getFlow/getStream)** | ➖ | ✅ getFlow() returns Flow\<CachedMedia\> (emits stale then fresh) | ✅ getStream() returns AsyncStream\<CachedMedia\> (emits stale then fresh) | ➖ (JS uses Handle.onChange) | ➖ | ➖ | ➖ | ➖ |
| **bind() (view auto-update)** | ➖ | ✅ bind(ImageView, url) - loads + auto-updates on SWR revalidation | ✅ bind(UIImageView, url:) - loads + auto-updates on SWR revalidation | ✅ handle.test (6 tests: default src, custom attribute, SWR auto-update, unbind, arbitrary object property) | ✅ Detox `bind() parity: SWR → entryRevalidated → cache-only` (op `bind-equivalence-via-events`, 2026-04-26 - event-bus recipe, no `bind()` API) | ➖ (recipe applicable; explicit test pending) | ➖ (recipe applicable; explicit test pending) | ➖ (hooks provide reactivity) |
| **ETag persistence across save/load** | ✅ test_etag_revalidation | ✅ instrumented (etagWithLongMaxAgeCachesNormally) | ✅ XCTest (testEtagWithLongMaxAgeCachesNormally) | ⚠️ (via metadata) | ❌ | ❌ | ❌ | ➖ |
| **TTL eviction preserves ETag entries** | ✅ test_etag_revalidation | ❌ | ❌ | ✅ eviction-policy.test | ❌ | ❌ | ❌ | ➖ |
| **Size eviction ignores ETag protection** | ✅ test_etag_revalidation | ❌ | ❌ | ✅ eviction-policy.test | ❌ | ❌ | ❌ | ➖ |

---

## 5. Eviction & Storage Management

| Feature | L0 C++ | L1 Android | L1 iOS | L2 JS | RN | Flutter | Capacitor | L5 Browser E2E |
|---------|--------|------------|--------|-------|-----|---------|-----------|----------------|
| **LRU policy** | ✅ test_eviction (52 cases) | ✅ EvictionPolicyTest (4 cases: type, nativeType, eviction order, onAccess) | ❌ | ✅ eviction-policy.test (54 cases) | ❌ | ❌ | ❌ | ➖ |
| **LFU policy** | ✅ test_eviction | ✅ EvictionPolicyTest (4 cases: type, nativeType, eviction order, onAccess) | ❌ | ✅ eviction-policy.test | ❌ | ❌ | ❌ | ➖ |
| **Decay policy** | ✅ test_eviction | ✅ EvictionPolicyTest (6 cases: type, nativeType, onAccess, sizeWeight, ageWeight, custom halflife) | ❌ | ✅ eviction-policy.test | ❌ | ❌ | ❌ | ➖ |
| **Custom policy** (factory + e2e) | ✅ test_eviction (registry, registration round-trip) + tester-plugin `demo_eviction_policies.cpp` (3 factories: fifo, priority-prefix, evict-none - see §0 Phase G′) | ✅ EvictionPolicyTest (2: NativeCustomEvictionPolicy stores type/config, no-op methods) + examples/android `EvictionPolicyE2ETest.kt` (3 instrumented via prefab `libtester_plugins.so`) | ✅ examples/ios `DemoEvictionPoliciesE2ETests.swift` (3 XCTest via SwiftPM `DemoPlugins`) | ✅ eviction-policy.test | ✅ examples/rn Detox `policy-loaded` + `policy-priority-prefix` + `policy-evict-none` (3 cases via `DemoPluginCounters` + prefab/`DemoPlugins.podspec`) | ✅ examples/flutter `eviction_policy_test.dart` (3 integration_test via `DemoPluginCounters` MethodChannel) | ✅ examples/ionic `.maestro/49-51-policy-*.yaml` (3 flows via `DemoPluginCounters` Capacitor plugin) | ➖ |
| **TTL expiry** | ✅ test_eviction | ✅ instrumented (ttlZeroExpiresImmediately) | ✅ XCTest (testTtlZeroExpiresImmediately) | ✅ eviction-policy.test | ❌ | ❌ | ❌ | ➖ |
| **Size-based eviction (maxSizeBytes)** | ✅ test_eviction | ✅ instrumented (proactiveSweepReducesCacheSize, evictionReducesTotalSizeBelowTarget, entryCountDecreasesAfterEviction) | ✅ XCTest (testProactiveSweepReducesCacheSize, testEvictionReducesTotalSizeBelowTarget, testEntryCountDecreasesAfterEviction) | ✅ eviction-policy.test | ❌ | ❌ | ❌ | ➖ |
| **Inline eviction on `get()` (size-only, preserves expired)** | ✅ test_media_cache (EvictionIntegration.GetEvictsWhenOverBudget + **GetDoesNotReapExpiredEntriesFromUnrelatedKeys** + **CacheFirstOnExpiredEntryWithoutTokensStillRefetches**) + test_eviction (**EnforceSizeLimitPreservesExpiredEntries**, **EnforceSizeLimitEvictsWhenOverBudget**) | ✅ instrumented (evictionEnforcesSizeLimitAfterGet - 3×30KB into 50KB cache; swrReturnsStaleAndRevalidates - stale entry survives subsequent `get()`) | ✅ XCTest (testGetEvictsWhenOverBudget - 3×30KB into 50KB cache; testSwrReturnsStaleAndRevalidates) | ✅ (JS calls `eviction.enforceSizeLimit` synchronously - never `removeExpired` on the hot path) | ✅ Detox (eviction) | ✅ integration_test (eviction) | ✅ Maestro (EVICTION) | ➖ |
| **Proactive sweep (evicts when over target %)** | ✅ test_eviction (3 cases) | ✅ instrumented (3: proactiveSweepReducesCacheSize, proactiveSweepReturnsEvictedCount, backgroundSweepEvicts) | ✅ XCTest (testProactiveSweepReducesCacheSize, testBackgroundSweepEvicts) | ✅ eviction-policy.test (3 cases) | ❌ | ❌ | ❌ | ➖ |
| **Idle cache decay** | ✅ test_eviction (7 cases) | ✅ instrumented (idleSweepEvictsWhenIdle, idleSweepOnEmptyCacheReturnsZero) | ✅ XCTest (testIdleSweepEvictsWhenIdle) | ✅ eviction-policy.test (7 cases) - see §5b | ❌ | ❌ | ❌ | ➖ |
| **Background sweep (proactive + idle combined)** | ✅ test_eviction | ✅ instrumented (backgroundSweepEvicts) | ✅ XCTest (testBackgroundSweepEvicts) | ✅ eviction-policy.test | ❌ | ❌ | ❌ | ➖ |
| **Eviction policy config/factory** | ✅ test_eviction_factory | ✅ EvictionPolicyTest (4 cases: count limit, over-count, empty list, DecayEvictionConfig defaults) | ❌ | ✅ eviction-policy-config.test | ❌ | ❌ | ❌ | ➖ |

### 5a. Pinned Entries

| Feature | L0 C++ | L1 Android | L1 iOS | L2 JS | RN | Flutter | Capacitor |
|---------|--------|------------|--------|-------|-----|---------|-----------|
| **Pin survives size eviction** | ✅ test_eviction | ✅ instrumented (pinnedEntrySurvivesEviction, multiplePinnedEntriesSurviveEviction) | ✅ XCTest (testPinnedEntrySurvivesEviction, testMultiplePinnedEntriesSurvive) | ✅ eviction-policy.test | ❌ | ❌ | ❌ |
| **Pin survives proactive sweep** | ✅ test_eviction | ✅ instrumented (pinnedEntrySurvivesEviction) | ✅ XCTest (testPinnedEntrySurvivesEviction) | ✅ eviction-policy.test | ❌ | ❌ | ❌ |
| **Pin survives idle sweep** | ✅ test_eviction | ❌ | ❌ | ✅ eviction-policy.test | ❌ | ❌ | ❌ |
| **Pinned still removed by TTL** | ✅ test_eviction | ❌ | ❌ | ✅ eviction-policy.test | ❌ | ❌ | ❌ |
| **Unpin allows eviction** | ✅ test_eviction | ✅ instrumented (unpinnedEntryBecomesEvictable) | ✅ XCTest (testUnpinnedEntryBecomesEvictable) | ✅ eviction-policy.test | ❌ | ❌ | ❌ |
| **Pinned persisted + loaded** | ✅ test_eviction | ❌ | ❌ | ✅ eviction-policy.test | ❌ | ❌ | ❌ |
| **All-pinned prevents further eviction** | ✅ test_eviction | ❌ | ❌ | ✅ eviction-policy.test | ❌ | ❌ | ❌ |
| **pin/unpin API at MediaCache level** | ✅ test_media_cache (PinUnpinBasic, PinSurvivesSubsequentGet) | ✅ instrumented (pinAndUnpinRoundTrip, getPinnedOptionPinsEntry, NativeBridge pin/unpin smoke) | ✅ XCTest (testPinAndUnpinRoundTrip, testGetWithPinnedOption, testPinSurvivesSubsequentGet) | ✅ pin-unpin.test (7 cases: pin, unpin, no-op on missing, get with pinned option, persistence, round-trip) | ✅ Detox (pin/unpin) | ✅ integration_test (pin and unpin) | ✅ Maestro (PIN/UNPIN) |
| **get() with pinned option** | ✅ C++ GetOptions.pinned wired in fetchAndStore | ✅ instrumented (getPinnedOptionPinsEntry + EvictionInstrumentedTest.pinnedEntrySurvivesEviction / multiplePinnedEntriesSurvive / unpinnedEntryBecomesEvictable) | ✅ XCTest (testGetWithPinnedOption + MediaCacheEvictionTests.testPinnedEntrySurvivesEviction / testMultiplePinnedEntriesSurvive / testUnpinnedEntryBecomesEvictable) | ✅ pin-unpin.test + eviction-policy.test §"Pinned entries" (4 cases: size-eviction survival, proactive-sweep survival, TTL-still-evicts, all-pinned-prevents-eviction) **+ Playwright `priority-pinned.spec.ts` "fetch-time pinned entry survives forced eviction" (B5 anchor - overflows `maxSizeBytes: 8000` with 6×~2 KB unpinned `/cdn/bench` fetches, asserts pinned URL still resolves via `cache.has` + `getMetadataSync().pinned === true` AND at least one unpinned entry was actually evicted, so the test cannot pass vacuously if pinning becomes a no-op)** | ✅ Detox `getoptions-pinned-survives-eviction` (B5 anchor - fetch with `pinned: true`, force eviction, assert pinned/a survives + getEntry().pinned round-trips) | ✅ integration_test `get_options_test.dart` "GetOptions(pinned: true): fetch-time pinned entry survives forced eviction" (B5 anchor - closes the pre-B5 `pinned = 0` hardcoded gap at the Dart FFI layer) | ✅ Maestro `57-getoptions-pinned-survives-eviction.yaml` driving `getoptions-pinned-survives-eviction` op |
| **pinned preserved across put() / background ops** | ✅ CacheIndex::put preserves pinned flag | ❌ | ✅ XCTest (testPinSurvivesSubsequentGet) | ❌ | ✅ Detox (exercises put-preserves-pin path) | ❌ | ❌ |

### 5b. Idle Cache Decay

| Feature | L0 C++ | L1 Android | L1 iOS | L2 JS | RN | Flutter | Capacitor |
|---------|--------|------------|--------|-------|-----|---------|-----------|
| **computeIdleBudget: full when just active** | ✅ test_eviction | ❌ | ❌ | ✅ eviction-policy.test | ❌ | ❌ | ❌ |
| **computeIdleBudget: halves after halfLifeDays** | ✅ test_eviction | ❌ | ❌ | ✅ eviction-policy.test | ❌ | ❌ | ❌ |
| **computeIdleBudget: respects minBudgetBytes** | ✅ test_eviction | ❌ | ❌ | ✅ eviction-policy.test | ❌ | ❌ | ❌ |
| **computeIdleBudget: Infinity when disabled** | ✅ test_eviction (IdleBudgetEqualsMaxWhenDisabled) | ❌ | ❌ | ✅ eviction-policy.test | ❌ | ❌ | ❌ |
| **markActive resets idle budget** | ✅ test_eviction | ❌ | ❌ | ✅ eviction-policy.test | ❌ | ❌ | ❌ |
| **Idle sweep evicts over budget** | ✅ test_eviction | ✅ instrumented (idleSweepEvictsWhenIdle) | ✅ XCTest (testIdleSweepEvictsWhenIdle) | ✅ eviction-policy.test | ❌ | ❌ | ❌ |
| **Idle sweep no-op when disabled** | ✅ test_eviction | ✅ instrumented (idleSweepOnEmptyCacheReturnsZero) | ❌ | ✅ eviction-policy.test | ❌ | ❌ | ❌ |
| **lastActiveAt persisted + loaded** | ✅ test_eviction | ❌ | ❌ | ❌ not tested | ❌ | ❌ | ❌ |
| **Background sweep runs both (proactive + idle)** | ✅ test_eviction | ❌ | ❌ | ✅ eviction-policy.test | ❌ | ❌ | ❌ |
| **markActive API at MediaCache level** | ❌ not tested at facade | ❌ | ❌ | ✅ media-cache.test (3 cases: public method exposed, lazy-safe before init, idempotent) | ❌ | ❌ | ✅ definitions.ts markActive({cacheId}) |
| **Android CacheSweepWorker / iOS BGTask** | ➖ | ✅ CacheSweepWorkerConfigTest (9 cases: key uniqueness, LRU/Decay/Custom config round-trip, null handling, config defaults) **+ CacheSweepWorkerSchedulingTest (8 cases via Robolectric + WorkManagerTestInitHelper: no-op when both sweeps disabled, enqueue when proactive enabled, enqueue when idle enabled, min interval picked, 15-min floor honoured, cancel removes work, distinct basePaths produce independent work, UPDATE policy replaces existing)** | ❌ | ➖ | ❌ | ❌ | ❌ |

### 5c. Chunk-Level Video Eviction

| Feature | L0 C++ | L1 Android | L1 iOS | L2 JS | RN | Flutter | Capacitor |
|---------|--------|------------|--------|-------|-----|---------|-----------|
| **Chunk fields persist (parentKey, chunkIndex, start/end)** | ✅ test_eviction | ❌ | ❌ | ✅ eviction-policy.test | ❌ | ❌ | ❌ |
| **getAllTopLevel excludes chunk entries** | ✅ test_eviction | ❌ | ❌ | ✅ eviction-policy.test | ❌ | ❌ | ❌ |
| **getChunks returns sorted by index** | ✅ test_eviction | ❌ | ❌ | ✅ eviction-policy.test | ❌ | ❌ | ❌ |
| **Chunk-level eviction removes low-value chunks** | ✅ test_eviction | ❌ | ❌ | ✅ eviction-policy.test | ❌ | ❌ | ❌ |
| **Video-level eviction removes all chunks** | ✅ test_eviction | ❌ | ❌ | ✅ eviction-policy.test | ❌ | ❌ | ❌ |
| **Pinned parent protects chunks** | ✅ test_eviction | ❌ | ❌ | ✅ eviction-policy.test | ❌ | ❌ | ❌ |
| **Aggregate parent computes from chunks** | ✅ test_eviction | ❌ | ❌ | ✅ eviction-policy.test | ❌ | ❌ | ❌ |
| **Touch chunk updates parent lastAccessed** | ✅ test_eviction | ❌ | ❌ | ✅ eviction-policy.test | ❌ | ❌ | ❌ |
| **removeChunks deletes all chunks** | ✅ test_eviction | ❌ | ❌ | ✅ eviction-policy.test | ❌ | ❌ | ❌ |
| **setEvictionGranularity API at MediaCache level** | ❌ not tested at facade | ❌ | ❌ | ✅ media-cache.test (3 cases: writes+persists, no-op on missing key, flip chunk↔video) | ❌ | ❌ | ❌ |
| **listChunks API at MediaCache level** | ❌ not tested at facade | ❌ | ❌ | ✅ media-cache.test (3 cases: sorted by chunkIndex via _registerVideoChunk, empty for top-level, empty for missing key) | ❌ | ❌ | ❌ |
| **Chunk eviction during real video caching flow** | ❌ | ❌ | ❌ | ❌ no integration test | ❌ | ❌ | ❌ |

---

## 6. Range Store & Byte-Range I/O

| Feature | L0 C++ | L1 Android | L1 iOS | L2 JS | L5 Browser E2E |
|---------|--------|------------|--------|-------|----------------|
| **Write + read roundtrip** | ✅ test_range_store (35 cases) | ❌ | ❌ | ✅ range-store.test, streaming-e2e | ➖ |
| **Partial reads** | ✅ test_range_store | ❌ | ❌ | ✅ range-store.test | ➖ |
| **Gap detection (getMissing)** | ✅ test_range_store | ❌ | ❌ | ✅ range-store.test | ➖ |
| **Assemble complete file** | ✅ test_range_store | ❌ | ❌ | ✅ range-store.test | ➖ |
| **Persist + load index** | ✅ test_range_store | ❌ | ❌ | ✅ range-store.test | ➖ |
| **RangeMap merge/split** | ✅ test_range_map (50+ cases) | ➖ | ➖ | ✅ range-map.test (17 cases) | ➖ |
| **BlockingReader** | ✅ test_range_store | ➖ | ➖ | ➖ (not applicable) | ➖ |
| **MappedFile (mmap + move semantics)** | ✅ test_media_cache (MapFileReturnsValidMapping, MapFileMoveSemantics) | ✅ instrumented (mapFileReturnsDirectByteBuffer via JNI NewDirectByteBuffer) | ✅ XCTest (testMappedDataReturnsCorrectBytes via NSData bytesNoCopy) | ➖ (browser uses page cache) | ➖ |

---

## 7. Video Streaming

> **Updated 2026-07-02.** The web streaming surface was rebuilt around a single `cache.stream()` entry point (MSE feed ⟷ SW serve-and-fill auto-select) and the native side gained full streaming-session option parity, auto-prefetch, `prefetchStream`, segmented storage, and the two-tier `<CachedVideo>` / `<StreamingVideo>` component split on every framework. Rows below reflect the current shape. Cells marked `⚠️ plan` have unit/integration coverage but no full playback e2e yet.

| Feature | L0 C++ | L1 Android (Exo) | L1 iOS (AVPlayer) | L2 JS | RN | Flutter | Capacitor | L5 Browser E2E |
|---------|--------|-------------------|-------------------|-------------|-----|---------|-----------|----------------|
| **`cache.stream()` unified handle (web)** | ➖ | ➖ | ➖ | ✅ stream.test (9) + stream-signed.test (10: custom keys + signed URLs, `__mck`) + streaming-retry.test (4: 5xx retry, no-retry 4xx, abort) | ⚠️ RN-web `<StreamingVideo>` uses it - no component e2e | ➖ (no Flutter web) | ⚠️ Cap-web `createPlayer` uses it - no component e2e | ✅ sw-signed-stream.spec + sw-video-stream.spec (11) |
| **Streaming session (range-based, native)** | ✅ test_media_cache + test_prefetch_stream + test_auto_prefetch | ✅ MediaCacheDataSourceInstrumentedTest (17) | ✅ StreamingSessionTests (19: create, requestRange+read, byte-for-byte, progressive subrange, full prefetch, chunked reads, cacheFirst, cacheOnly nil, multi-session, timeout) | ✅ streaming-e2e (26 cases) | ✅ Detox streaming ops | ✅ integration_test (create/destroy session, requestRange) | ✅ Maestro (STREAMING SESSION) | ➖ |
| **Streaming-session option parity (full `GetOptions` set: ttl/tags/headers/priority/retry/pinned/evictionGranularity on streamed entries)** | ✅ StreamingConfig widened | ✅ `StreamingSessionOptions.fromJsonString` | ✅ optionsJSON on `makePlayerItemForURL` | ✅ `StreamOptions extends CacheRequestOptions` + `_registerStream` | ✅ `serializeStreamOptions` → `streamOptionsJson` through `<StreamingVideo>` (native + web) | ✅ forked player `setCacheConfig` | ✅ `createPlayer` options | ➖ |
| **MSE session (push-based)** | ➖ | ➖ | ➖ | ✅ mse-session.test (6) + fragmented-mp4.test (6: fMP4 passthrough) + mid-file-seek.test (9) | ⚠️ via stream() on web | ➖ | ⚠️ via stream() on web | ⚠️ plan - format matrix pending |
| **SW video streaming (serve-and-fill, no MSE)** | ➖ | ➖ | ➖ | ✅ implemented (`handleVideoRequest`, flat OPFS + `.meta` ranges) | ⚠️ plan (C9 - via RN-web component) | ➖ | ⚠️ plan | ✅ sw-video-stream.spec (11) + sw-range.spec (11) |
| **TeeBuffer (zero-copy)** | ✅ test_tee_buffer (35+) | ➖ | ✅ resizeTee covered | ✅ tee-buffer.test (45) | ➖ | ➖ | ➖ | ➖ |
| **Video prefetch (`prefetchBytes`/`prefetchSeconds`/`downloadMode` + cache-level `videoPrefetch` defaults)** | ✅ test_prefetch_seconds (9) + test_auto_prefetch (auto-warm on session create) | ⚠️ threaded through `VideoMemberStoreConfig`/session opts - no dedicated instrumented case | ⚠️ same | ✅ video-prefetch.test (15) + prefetch-seconds.test (16) | ⚠️ plan | ⚠️ plan | ⚠️ plan | ⚠️ plan |
| **`fetchAheadSeconds` / buffer-ahead window** | ✅ (renamed from bufferAheadMs-era; threaded) | ⚠️ window math JVM-tested (MediaCacheDataSourceWindowTest 15) - behavioural e2e pending | ⚠️ plan | ✅ wired into MSE feed loop | ⚠️ plan | ⚠️ plan | ⚠️ plan | ⚠️ plan |
| **`cache.prefetchStream()` (detached head-warm)** | ✅ test_prefetch_stream | ✅ bridged | ✅ bridged | ✅ (stream() prefetch-only contract) | ✅ bridged | ✅ bridged | ✅ bridged | ⚠️ plan |
| **Mid-file seek** | ➖ (SDK level) | ✅ seek offset (instrumented) | ✅ progressive subrange | ✅ mid-file-seek.test (9) | ⚠️ plan | ⚠️ plan | ⚠️ plan | ⚠️ plan |
| **Streaming adapter (player bridge)** | ➖ | ➖ | ➖ | ✅ streaming-adapter.test (12) | ➖ | ➖ | ➖ | ➖ |
| **DataSource (pull-based, Exo)** | ➖ | ✅ MediaCacheDataSourceWindowTest (15 JVM) + MediaCacheDataSourceInstrumentedTest (17) | ➖ | ➖ | ⚠️ `CachedVideoView` drives it - no playback e2e | ⚠️ CachedVideoPlayer drives it - no playback e2e | ⚠️ same | ➖ |
| **ResourceLoaderDelegate (pull-based, AV)** | ➖ | ➖ | ✅ CacheResourceLoaderDelegateTests (9) | ➖ | ⚠️ `CachedVideoView.mm` via MCKitCache - no playback e2e | ⚠️ same | ⚠️ same | ➖ |
| **Two-tier components (`<CachedVideo>` download-then-play / `<StreamingVideo>` stream-while-cache)** | ➖ | ➖ | ➖ | ✅ react-hooks-extended.test (component render) | ⚠️ plan - components ship both tiers, native + web | ⚠️ plan (CachedVideoPlayer two-tier) | ⚠️ plan (`<media-cache-player>`) | ⚠️ plan |
| **Cache-progress push events + `<CacheBufferBar>`** | ➖ | ✅ emitted from view | ✅ emitted from view | ✅ `cacheProgress` on StreamHandle | ⚠️ plan (onCacheProgress wired) | ⚠️ plan | ⚠️ plan | ⚠️ plan |
| **Chunk-level eviction (`evictionGranularity: chunk` / segmented storage)** | ✅ test_video_chunk_eviction (8) + test_segmented_storage | ✅ eviction instrumented | ✅ eviction XCTests | ✅ video-chunk-eviction.test (13) | ⚠️ plan | ⚠️ plan | ⚠️ plan | ⚠️ plan |

### 7b. Video Storage Architecture - How Chunks Appear in Cache

There are **three different "chunk" concepts** that are currently disconnected from each other. This is a significant architectural gap:

```
┌─────────────────────────────────────────────────────────────────────┐
│ Layer 1: RangeStore (actual storage on disk/IndexedDB/OPFS)        │
│                                                                     │
│  video.mp4:range:0-32768        ← separate storage keys            │
│  video.mp4:range:32768-65536    ← one per downloaded byte range    │
│  video.mp4:range:65536-131072                                       │
│  video.mp4:rangemap             ← JSON index of which ranges exist │
│                                                                     │
│  Written by: streaming-cache.ts → rangeStore.writeRange()          │
│  Used by:    MSE session (readRange for SourceBuffer feed)         │
│  SW:         ❌ CANNOT read these - SW expects flat file            │
│  Eviction:   ❌ NOT tracked as MetadataStore chunk entries          │
├─────────────────────────────────────────────────────────────────────┤
│ Layer 2: MetadataStore chunk entries (index metadata)              │
│                                                                     │
│  { key: "video.mp4:chunk:0", parentKey: "video.mp4",               │
│    chunkIndex: 0, chunkStart: 0, chunkEnd: 32768, size: 32768 }   │
│  { key: "video.mp4:chunk:1", parentKey: "video.mp4",               │
│    chunkIndex: 1, chunkStart: 32768, chunkEnd: 65536, ... }       │
│                                                                     │
│  Written by: ❌ NOTHING - no code creates these for video          │
│  Used by:    eviction.ts (getChunks, removeChunks, aggregateParent)│
│  Tested:     ✅ eviction-policy.test - but with manually created   │
│              entries, never from a real video download flow         │
├─────────────────────────────────────────────────────────────────────┤
│ Layer 3: SW OPFS flat file (Service Worker serving)                │
│                                                                     │
│  OPFS: /media-cache/<hash-of-key>       ← single flat file        │
│  OPFS: /media-cache/<hash-of-key>.meta  ← { totalSize, type }     │
│                                                                     │
│  Written by: ❌ SW is read-only - main thread writes via cache.get │
│              But cache.get uses StorageAdapter.write(key, data)    │
│              for NON-video (complete files). Video uses RangeStore. │
│  Used by:    SW handleRangeRequest() → File.slice() → 206 response│
│  Problem:    RangeStore writes to "key:range:0-N" storage keys,    │
│              but SW looks for "key" as a flat file.                │
│              These are DIFFERENT files → SW can never find video!   │
└─────────────────────────────────────────────────────────────────────┘
```

| Issue | Impact | Status |
|-------|--------|--------|
| **RangeStore chunks ≠ MetadataStore chunks** | Video byte-range fragments written via `RangeStore` now create chunk entries in `MetadataStore`/`CacheIndex` via `_registerVideoChunk` (JS) and `DataWrittenCallback` (C++). Chunk metadata keys align with storage keys. Eviction properly cleans up rangemap via `deleteRange`. | ✅ FIXED - JS: `video-chunk-eviction.test.ts` (13 tests), C++: `test_video_chunk_eviction.cpp` (8 tests) |
| **SW cannot serve RangeStore video** | ✅ FIXED - SW stream-while-cache (`handleVideoRequest`) serves cached ranges as 206 and tees network fetches into a flat OPFS file with a `.meta` ranges sidecar; `cache.stream()` auto-selects the SW path when a SW controls the page. | ✅ 11 Playwright tests (`sw-video-stream.spec.ts`) |
| **No code path writes video to OPFS as flat file** | ✅ FIXED - the SW serve-and-fill path writes flat OPFS files (sparse `seek()` + `keepExistingData`), with merged-range tracking in `.meta`. | ✅ Covered by the same suite |
| **Chunk-level eviction never tested with real video flow** | Now fully integrated: `createVideoSession` (JS) wires `onRangeWritten` callback that calls `_registerVideoChunk`; C++ `DataWrittenCallback` creates chunk entries automatically when `videoChunking.enabled` (now defaults to `true`). Integration tests verify full lifecycle: write chunks, verify metadata, evict, verify rangemap cleanup. | ✅ FIXED - JS: 13 tests, C++: 8 tests |
| **`onMetadataUpdate` only registers top-level entry** | `onMetadataUpdate` still only registers the parent entry, but this is now supplemented by `onRangeWritten` → `_registerVideoChunk` (JS) and `DataWrittenCallback` (C++) which register individual chunk entries on every range write. | ✅ Mitigated by chunk registration |

**What needs to happen to make it all work:**

1. ~~**Bridge RangeStore → MetadataStore**~~ ✅ **DONE**: JS `_registerVideoChunk` + `onRangeWritten` callback + `onChunkEvict` → `deleteRange`; C++ `DataWrittenCallback` + `VideoChunkingConfig` (now enabled by default). Both sides have integration tests.

2. ~~**Bridge RangeStore → SW serving**~~ ✅ **DONE** (approach b): SW stream-while-cache writes flat OPFS files + `.meta` range sidecar; `cache.stream()` auto-selects SW serve-and-fill when a SW controls the page. 11 Playwright tests (`sw-video-stream.spec.ts`).

3. ~~**Chunk-level eviction integration test**~~ ✅ **DONE**: `video-chunk-eviction.test.ts` (13 JS) + `test_video_chunk_eviction.cpp` (8 C++) cover write → chunk registration → eviction → rangemap cleanup; composite-aware eviction budget in `test_composite_eviction_budget.cpp`.

### 7c. Video Prefetch - Terminology & Coverage Gaps

The codebase has **four overlapping prefetch concepts** with inconsistent naming. See README "Video Prefetch - Current State" for the full breakdown.

| Current Name | Layer | What it does | Tested? | Proposed Rename |
|---|---|---|---|---|
| `cache.prefetch(urls)` | JS `MediaCache`, C++ `MediaCache::prefetch` | Full-file download at low priority (not video-aware) | ✅ media-cache.test §prefetch (7 cases - single URL, array, allSettled-on-failure with mixed 200/500, default `priority: "low"` + caller override, no-refetch on warm cache, tag forwarding for invalidateByTag, empty-array no-op) | Keep - not video-specific |
| `prefetchBytes` / `prefetchSeconds` | JS `VideoSessionConfig`, `VideoPrefetchConfig` (cache default); C++ `VideoPrefetchDefaults` + `resolvePrefetchSecondsToBytes()`; C API `mc_config_t` + `mc_session_prefetch_seconds()` | Fetch `[0, N)` bytes (or N seconds → bytes via moov duration), then pause until `onPlay()` | ✅ video-prefetch.test (15) + prefetch-seconds.test (16) + test_prefetch_seconds.cpp (9) = 40 cases | - (current naming) |
| ~~`AdaptivePrefetchConfig`~~ | ~~C++ `adaptive_prefetch.h/.cpp`~~ | ~~Same idea as `prefetchBytes` + sliding window~~ | ✅ Removed from repo (2026-04-10) - superseded by `StreamingSession` + `resolvePrefetchSecondsToBytes` + `mc_session_prefetch_seconds` | Done |
| `prefetchWindowMs` | JS `StreamingCacheConfig`, C++ `StreamingConfig` | Forward window from playhead during playback | ⚠️ works in `StreamingAdapter`; NOT wired through `VideoSessionConfig` → MSE path | → `bufferAheadMs` |
| `BUFFER_AHEAD_SEC = 15` | JS `mse-session.ts` (hardcoded) | MSE feed loop: how far ahead of playhead to feed SourceBuffer | ⚠️ not configurable | → use `bufferAheadMs` from config |
| `WINDOW_DURATION_MS = 30_000` | Android `MediaCacheDataSource.kt` | Kotlin progressive window sizing | ⚠️ hardcoded, inconsistent with C++ 10s default | → align with `bufferAheadMs` |
| `DownloadMode::Progressive/Full` (C++) / `downloadMode: "progressive" \| "full"` (JS) | C++ `StreamingConfig`, C API, JS `VideoSessionConfig` | Progressive: cancel on idle. Full: keep downloading. | ✅ C++ `test_streaming_session`, JS `video-prefetch.test` | ✅ Unified (was native-only `PrefetchStrategy`, renamed 2026-04-10) |
| `pauseOnPause` | JS `VideoSessionConfig` | Stop cache loop on pause | ✅ video-prefetch.test | Keep - orthogonal |

**Key gaps:**

| Gap | Impact |
|---|---|
| ~~**No "prefetch first N seconds" API**~~ | ✅ FIXED (JS + native): JS - `prefetchSeconds` added to `VideoSessionConfig` + `VideoPrefetchConfig`, resolves via first-track `duration/timescale` after an initial probe chunk, falls back to probe-only when moov is unavailable. Native - `VideoPrefetchDefaults.prefetchSeconds` on C++, `prefetch_seconds` on `mc_config_t`, `mc_session_prefetch_seconds()` for explicit seconds-based requestRange, `mediacache::resolvePrefetchSecondsToBytes()` helper for platform adapters. |
| **`prefetchWindowMs` not forwarded to MSE path** | `VideoSessionConfig` doesn't pass it to `createStreamingSession`. MSE uses hardcoded `BUFFER_AHEAD_SEC = 15`. |
| ~~**C++ `AdaptivePrefetchStrategy` orphaned**~~ | ✅ FIXED: removed from `libmediacache` + `MediaCacheKit` + RN vendor headers; removed from both `CMakeLists.txt` file lists (2026-04-10). |
| ~~**No cache-level default for video prefetch**~~ | ✅ FIXED: `VideoPrefetchConfig` on `MediaCacheConfig.videoPrefetch` covers `prefetchBytes`, `prefetchSeconds`, `bufferAheadMs`, `downloadMode`. |
| ~~**JS has no `downloadMode` / progressive vs full**~~ | ✅ FIXED: JS `VideoSessionConfig.downloadMode: "progressive" \| "full"` + cache-level `MediaCacheConfig.videoPrefetch.downloadMode`. Native enum (was `PrefetchStrategy`) renamed to `DownloadMode` for naming parity (2026-04-10). |
| **Buffer ahead inconsistent** | C++ default 10s, JS MSE hardcoded 15s, Android hardcoded 30s. |

---

## 8. MP4 / Container Parsing

| Feature | L0 C++ | L2 JS |
|---------|--------|-------|
| **Detect ftyp/moov/mdat layout** | ✅ test_mp4_parser | ✅ mp4-parser.test |
| **Fast-start detection** | ✅ test_mp4_parser | ✅ mp4-parser.test |
| **Moov parse (tracks, samples)** | ✅ test_mp4_parser | ✅ mp4-parser.test |
| **Keyframe seek** | ✅ test_mp4_parser | ✅ mp4-parser.test |
| **Buffer timeline** | ➖ | ✅ buffer-timeline.test (17 cases) |

---

## 9. HLS & DASH

> **Updated 2026-07-02.** Adaptive streaming moved to the **one-entry-per-video `VideoMemberStore` model** on both web adapters and native players (composite parent keyed by the master-manifest URL; manifest/playlists/keys/segments as members). Native: ExoPlayer `VideoMemberDataSource` (HLS + DASH), iOS HLS proxy via `MCKitCache` (no DASH on AVPlayer). Web: hybrid components (RN-web `<StreamingVideo>`, Capacitor web player) now **auto-route** HLS/DASH through the cache via the shared `createAdaptiveStream` helper, with an explicit `format` hint for extensionless URLs (also honoured on RN native).

| Feature | L0 C++ | L1 Android (Exo) | L1 iOS (HLS proxy) | L2 JS | RN / Flutter / Capacitor | L5 Browser E2E |
|---------|--------|------------------|---------------------|-------|--------------------------|----------------|
| **HLS manifest parse** | ✅ test_hls_manager (11 cases) | ➖ | ➖ | ✅ hls-parser.test (17 cases) | ➖ | ✅ hls-dash-integration.spec (parseHlsManifest over origin, createHlsSession master auto-select, media playlist parse) |
| **HLS cache loader (hls.js)** | ➖ | ➖ | ➖ | ✅ hls-cache-loader.test (8 cases) | ⚠️ auto-wired via `createAdaptiveStream` in RN-web + Cap-web components - no component e2e | ✅ hls-dash-integration.spec (manifest/segment/key round-trip, 2nd-load cache hit via request log, abort silences callbacks) |
| **HLS playlist rewrite** | ➖ | ➖ | ✅ HlsPlaylistRewriterTests.swift (21) | ➖ | ➖ | ➖ (covered by L1 iOS) |
| **DASH MPD parse** | ✅ (dash_manager exists) | ➖ | ➖ | ✅ dash-parser.test (11 cases) | ➖ | ✅ hls-dash-integration.spec (parseDashMpd over origin, createDashSession reps sorted by bandwidth) |
| **DASH cache interceptor (dash.js)** | ➖ | ➖ | ➖ | ✅ dash-cache-interceptor.test (15 cases) | ⚠️ auto-wired (same as HLS row) | ✅ hls-dash-integration.spec (response→storage.write, request→blob URL rewrite, detach revokes blobs + removes interceptors) |
| **Shaka filter** | ➖ | ➖ | ➖ | ✅ shaka-cache-filter.test (15 cases) | ➖ (not auto-wired - manual) | ❌ |
| **`VideoMemberStore` (one entry per video)** | ✅ test_video_member_store + test_video_member_capi (C-ABI) | ✅ `VideoMemberDataSource` - driven by `CachedVideoView` HLS/DASH path | ✅ HlsProxyStoreTests (proxy → member store) + CompositeAndVideoMemberTests | ✅ video-member-store shared by hls/dash/shaka adapters | ✅ bindings on all three (composite()/VMS + Cap web JS-core delegation) | ✅ composite-video.spec.ts |
| **Closing a member store or player data source mid-load** (handles safe to close from any thread; calls after close fail cleanly) | ✅ test_handle_registry (5) + test_video_member_capi destroy-during-fetch / verbs-after-destroy (ASan-verified) | ✅ PlayerReleaseInstrumentedTest (7): close mid-fetch, many players released while loading, closed store/factory, progressive `close()` vs `destroyBackgroundSession()` | ➖ Swift `VideoMemberStore` is ARC-owned; the RN and Flutter iOS hosts use shared ownership (compile-checked, no dedicated test) | ➖ | ⚠️ Flutter player: `VideoPlayerDisposeTest` (release order) + integration test disposing 36 HLS players mid-load (media_cache_video_player repo); RN/Capacitor no dedicated e2e | ➖ |
| **Signed-URL session (resolve-once / reuse-until-expiry / re-resolve on 401/403)** | ✅ test_signed_url_session | ✅ shared via C core | ✅ shared | ✅ (hls.js re-resolve+retry; dash/Shaka re-sign on player retry) | ⚠️ plan | ✅ sw-signed-stream.spec |
| **`warmVideoSection` (seconds-window warm, native variant selection)** | ✅ test_warm_video_section + test_get_range | ✅ bridged | ✅ bridged | ✅ get-range.test + adapter-warm-interop.test | ✅ control-plane bridged on RN/Flutter/Capacitor | ⚠️ plan (warm ↔ play interop e2e) |
| **`createAdaptiveStream` / `detectAdaptiveFormat` (web helper)** | ➖ | ➖ | ➖ | ⚠️ new (2026-07-02) - no unit tests yet | ⚠️ used by RN-web `<StreamingVideo>` + Cap-web `createPlayer`; `format` hint also on RN native views | ⚠️ plan |
| **Native HLS/DASH playback through components** | ➖ | ⚠️ `CachedVideoView` routes m3u8/mpd (or explicit `format`) through VMS - no playback e2e | ⚠️ HLS proxy path via MCKitCache - no playback e2e | ➖ | ⚠️ plan (all three frameworks) | ➖ |

---

## 10. Service Worker

| Feature | L2 JS (handler) | L5 Browser E2E |
|---------|-----------------|----------------|
| **Fetch interception + strategy** | ❌ no unit test | ✅ sw-strategy-roundtrip (7 tests) |
| **Cache API storage serving** | ❌ | ✅ cache-api-sw.spec (23 tests) |
| **Generic SWStorageAdapter (IDB)** | ❌ | ✅ sw-generic-storage.spec (6 tests) |
| **OPFS range serving (206)** | ❌ | ✅ sw-range.spec (11 tests) |
| **ETag revalidation** | ❌ | ✅ sw-etag-revalidation.spec (7 tests) |
| **HTTP header → TTL** | ❌ | ✅ sw-http-headers-ttl.spec (31 tests) |
| **SW video streaming (stream-while-cache)** | 🔲 not implemented - see design section | 🔲 |
| **Multi-instance routing (`__mc` QS)** | ✅ sw-handler.test (17 parseInstanceTag + 7 appendInstanceTag) + sw-multi-instance.test (10 handler integration) | ✅ sw-multi-instance.spec (8 tests: tagging, routing, no crosstalk, `<img>` load, network fallback strip, roundtrip) |
| **SW registration + controlling** | ❌ | ⚠️ implicit in all SW specs |

---

## 11. Storage Adapters

### 11a. Web / JS storage adapters

| Adapter | Unit Test | E2E Test |
|---------|-----------|----------|
| **MemoryStorage** | ✅ memory-storage.test (8) | ➖ |
| **IndexedDB** | ✅ indexeddb-storage.test (11) | ➖ |
| **Cache API** | ❌ | ✅ cache-api-sw.spec (23) |
| **OPFS** | ✅ opfs-storage.test (15) | ✅ opfs-storage.spec (11) |
| **Node FS** | ✅ filesystem-storage.test (10) | ➖ |
| **RN BlobUtil** | ✅ storage-adapters.test (12: read/write roundtrip, chunked write, missing key, delete, exists, getSize, listKeys URI decode, getTotalSize, ensureDir once, location docs, subdir) | ✅ Detox on-device native-download e2e (blob-util/RNFS/expo, real 200/403 paths) |
| **RN RNFS** | ✅ storage-adapters.test (10: read/write roundtrip, missing key, delete, exists, getSize, listKeys, getTotalSize, sanitizeKey, mkdir, location docs) | ✅ same Detox suite |
| **RN Expo FS** | ✅ storage-adapters.test (8: read/write roundtrip, missing key, delete, idempotent delete, exists, getSize, null cacheDir throws, intermediate dirs) | ✅ same Detox suite |

### 11b. Native pluggable storage & index backends (added 2026-06)

The C++ core now routes **all** storage through `IStorageAdapter` (the filesystem is a first-class, always-on `FilesystemStorageAdapter` - no inline-filesystem special case) and all index persistence through `IIndexAdapter` (capability-tiered: Tier 0 blob, Tier 1 per-record, Tier 2 `granularChunks` per-chunk rows with shadow-diff to avoid O(N²) write amplification). Adapters are user-authored, compiled into the app binary (zero bridge crossing), and registered via factories - same model as cache plugins / eviction policies. Reconciliation hardening (§9.7 of the design doc): lazy self-heal on access + precise orphan GC.

| Feature | L0 C++ | Native Android | Native iOS | RN | Flutter | Capacitor |
|---------|--------|----------------|------------|-----|---------|-----------|
| **`FilesystemStorageAdapter` (default, always-on)** | ✅ test_adapters + full suite runs through it | ✅ transitively (all instrumented) | ✅ transitively (all XCTests) | ✅ transitively | ✅ transitively | ✅ transitively |
| **Custom adapter registration (factories)** | ✅ test_adapters | ✅ SqliteAdapterE2ETest.kt | ✅ SqliteAdapterE2ETests (XCTest) | ✅ Detox sqlite ops | ✅ sqlite_adapter_test.dart | ✅ Maestro 64-67-sqlite-*.yaml |
| **SQLite example (index + storage, fetched amalgamation)** | ✅ example compiled in tester-plugins | ✅ e2e (index-only, storage-only, both) | ✅ e2e | ✅ e2e | ✅ e2e | ✅ e2e |
| **Tier-2 `granularChunks` (per-chunk rows, shadow-diff)** | ✅ test_adapters (tiered persistence) | ⚠️ exercised via SQLite example e2e | ⚠️ same | ⚠️ same | ⚠️ same | ⚠️ same |
| **Reconciliation hardening (lazy self-heal, precise orphan GC)** | ✅ covered in adapter/sync tests | ⚠️ transitively | ⚠️ transitively | ➖ | ➖ | ➖ |
| **Shared config parser (`parseMediaCacheConfigJson` - SDK owns the cache)** | ✅ test_config_json.cpp | ✅ `createCacheFromJson` JNI (all instrumented run through it) | ✅ `MCNativeCache initWithConfigJSON` (all XCTests run through it) | ✅ e2e suites green post-refactor (2026-07-01) | ✅ same | ✅ same |

---

## 12. Events & Metrics

| Feature | L0 C++ | L1 Android | L1 iOS | L2 JS | RN | Flutter | Capacitor |
|---------|--------|------------|--------|-------|-----|---------|-----------|
| **EventEmitter (16 types)** | ✅ test_event_emitter (14 cases) | ❌ | ❌ | ✅ event-emitter.test (7 cases) | ✅ Detox (event-types: 5 types fire across miss/hit/clear) | ✅ integration_test (events full bridge: cacheMiss/downloadCompleted/cacheHit/cacheCleared) | ✅ Maestro (EMITTER: MULTI TYPES COVERED - 5 types via addListener+on) |
| **Promise/async `once()` API** | ➖ | ✅ instrumented (onceResolvesOnDownloadCompleted, onceTimesOutWhenNoEventFires) - passing on device | ✅ XCTest (testOnceResolvesOnDownloadCompleted, testOnceTimesOutWhenNoEventFires, testOnceCancelsOnTaskCancellation) - passing on device | ✅ event-emitter.test (+6 cases: resolve, timeout, abort signal, auto-unsub, pre-aborted, manual on/off parity) + media-cache.test (+3 cases: resolve, timeout, abort) | ✅ Detox `events` test uses `backend.once('downloadCompleted', { timeoutMs })` - passing on Android + iOS (fixed native-subscription race in MediaCache.ts) | ➖ (Dart `Stream` already awaitable via `stream.firstWhere` / `stream.first.timeout`) | ➖ (Capacitor `addListener` already returns Promise-based handle) |
| **Strategy events (hit/miss/etc.)** | ✅ test_strategy_events (13) + test_strategy_lifecycle (events) | ❌ | ❌ | ✅ media-cache.test + strategy-lifecycle (events) | ✅ Detox (event-types asserts cacheMiss + cacheHit + downloadStarted/Completed on strategy paths) | ✅ integration_test (events full bridge asserts strategy events) | ✅ Maestro (EMITTER: MULTI TYPES COVERED asserts strategy events) |
| **Cache sync events** | ✅ test_cache_sync_events (6 cases) | ❌ | ❌ | ✅ cache-sync-events.test (10 cases: clean, orphaned entry, multiple orphans, mixed, empty, orphaned files, removeOrphanedFiles flag, metadata cleanup, internal key skip, timestamp) | ✅ Detox (sync-events: cacheSyncCompleted fires on sync() via MediaCache.on) | ✅ integration_test (cacheSyncCompleted fires on sync) | ✅ Maestro (RECONCILE: CACHESYNCCOMPLETED FIRES) |
| **MetricsCollector** | ✅ test_metrics_collector (21 cases) | ✅ JVM (parsing) + instrumented (stats reflect data, metrics track requests, resetMetrics clears, NativeBridge stats/metrics/reset smoke) | ✅ XCTest (testStatsReflectCachedData, testMetricsTrackRequests, testResetMetricsClearsCounters) | ✅ media-cache.test (stats) | ✅ Detox (stats, metrics) | ✅ integration_test (stats, metrics, resetMetrics) | ✅ Maestro (STATS, METRICS) |
| **Adapter events (video)** | ➖ | ❌ | ❌ | ✅ adapter-events.test (11) | ❌ | ❌ | ❌ |

---

## 13. Retry & Connectivity

> **Unified `RetryConfig` shipped (2026-04).** One shape at cache-level (`CacheConfig.retry`) and per-request (`GetOptions.retry`), shallow-merged on the native side. Two independent lanes: **HTTP** (default `maxRetries: 0` - explicit opt-in) and **transport** (default `retryOnReconnect: true`, `maxReconnectRetries: 3`, unbounded `reconnectWaitMs`). `retryOnReconnect` toggles wait-for-online; `maxReconnectRetries` bounds total transport retries. Complex configs cross the C ABI as a JSON string via `mediacache::parseRetryPolicyJson`; scalar legacy fields removed. See README §Retry.

| Feature | L0 C++ | L1 Android | L1 iOS | L2 JS | RN | Flutter | Capacitor |
|---------|--------|------------|--------|-------|-----|---------|-----------|
| **Fixed/exponential/linear backoff** | ✅ test_retry | ✅ `MediaCacheParsingTest` (RetryConfig round-trip) + `RetryInstrumentedTest` (e2e) | ✅ `RetryConfigJsonTests` + `RetryHttpLaneTests` (Swift → C API → C++ E2E) | ✅ retry.test (26 cases) + Playwright `retry.spec.ts` (6) | ✅ MediaCache.test (JSON roundtrip) + Detox e2e (4 retry cases) | ✅ media_cache_channel_test + integration_test (4 retry cases) | ✅ index-proxy.test (forward RetryConfig) + Maestro (4 retry flows) |
| **Backoff jitter + maxBackoffDelay clamp** | ✅ test_retry (ComputeBackoff) | ➖ (inherits core) | ➖ (inherits core) | ✅ retry.test (computeDelay cases) | ➖ | ➖ | ➖ |
| **HTTP-lane `perStatusCode` overrides** | ✅ test_retry (PerStatus + PerRequest override) | ✅ Parsing test + `RetryInstrumentedTest.perStatusCodeOverrideOpensRetryLaneForSpecificCode` | ✅ Obj-C++ helper + `RetryHttpLaneTests.testPerStatusCodeOverrideOpensRetryLaneForSpecificCode` | ✅ retry.test + Playwright `retry.spec.ts` | ✅ JSON roundtrip | ✅ channel payload test | ✅ full shape forwarded |
| **Cache-level vs item-level shallow merge** | ✅ test_retry (PerRequestRetryOverride_WinsOverCacheDefault) | ✅ via `jni_bridge` + `RetryInstrumentedTest.perRequestRetryOverridesCacheLevel` + `perRequestEnabledFalseDisablesRetries` | ✅ `MCNativeCache.mm` + `RetryHttpLaneTests.testPerRequestRetryOverridesCacheLevel` + `testPerRequestEnabledFalseDisablesRetries` | ✅ retry.test (applyOverlay) + Playwright | ✅ Detox `retry-per-request-override` (cache-level retries=0 + per-request=2 recovers) | ✅ integration_test `per-request retry overrides cache-level (shallow merge)` | ✅ Maestro `54-retry-per-request-override` |
| **Cache-level `maxRetries` recovers after 503×N** | ✅ test_retry | ✅ `RetryInstrumentedTest.cacheLevelMaxRetriesRecoversAfter503` | ✅ `RetryHttpLaneTests.testRetrySucceedsOnThirdAttempt` | ✅ Playwright `retry.spec.ts` | ✅ Detox `retry-http-recovers` | ✅ integration_test `cache-level maxRetries=2 recovers after 503×2` | ✅ Maestro `52-retry-http-recovers` |
| **Default policy (`maxRetries: 0`) does NOT retry** | ✅ test_retry (DefaultHttpLane_NoRetriesOn500) | ✅ `RetryInstrumentedTest.defaultPolicyDoesNotRetryOn503` | ✅ `RetryHttpLaneTests.testDefaultMaxRetriesZeroNoRetry` | ✅ Playwright `retry.spec.ts` | ✅ Detox `retry-default-no-retry` | ✅ integration_test `default policy (maxRetries=0) does NOT retry on 503` | ✅ Maestro `53-retry-default-no-retry` |
| **Exhausted retries (always-503)** | ✅ test_retry | ✅ `RetryInstrumentedTest.exhaustedRetriesOnAlwaysFail` | ✅ `RetryHttpLaneTests.testExhaustedRetriesAfterMaxRetries` | ✅ Playwright `retry.spec.ts` | ✅ Detox `retry-exhausted` | ✅ integration_test `maxRetries=1 exhausted on /retry/always-fail` | ✅ Maestro `55-retry-exhausted` |
| **Transport-lane `retryOnReconnect` (unbounded wait)** | ✅ test_retry (WaitForOnline_Unbounded, TransportLane_ReconnectWaitsAndResumes) | ⚠️ ConnectivityBridgeTest (4 cases) - JVM only | ❌ | ✅ retry.test + Playwright `retry-reconnect.spec.ts` (waits while offline, resumes on online) | ➖ | ➖ | ➖ (browser online/offline) |
| **Transport-lane `reconnectWaitMs` timeout** | ✅ test_retry (TransportLane_ReconnectTimeout) | ➖ | ➖ | ✅ retry.test + Playwright `retry-reconnect.spec.ts` (bounded wait timeout) | ➖ | ➖ | ➖ |
| **Cancellation interrupts backoff sleep** | ✅ test_retry (CancelDuringBackoff_StopsFurtherAttempts) | ➖ | ➖ | ✅ retry.test (AbortSignal mid-backoff) + Playwright `retry-reconnect.spec.ts` (AbortSignal cancels pending reconnect wait - surfaced + fixed `onCallerAbort` → `queueHandle.cancel()` bug) | ➖ | ➖ | ➖ |
| **Retry events (scheduled/reconnect*/exhausted)** | ✅ test_retry (RetryEvents_EmitScheduledAndExhausted) | ➖ | ➖ | ✅ retry.test (full lifecycle) + Playwright `retry.spec.ts` (`downloadFailed` event sequence on exhausted retries) | ➖ | ➖ | ➖ |
| **ConnectivityObserver** | ✅ test_retry | ⚠️ ConnectivityBridgeTest (4 cases) - JVM only | ✅ XCTest (testConnectivityBridgeStartStop, NWPathMonitor) | ➖ (browser online/offline) | ➖ | ➖ | ➖ |
| **OkHttp execution** | ➖ | ✅ OkHttpExecutorTest (14 cases) | ➖ | ➖ | ➖ | ➖ | ➖ |
| **Resumable downloads** | ➖ | ❌ | ❌ | ✅ resumable-downloads.test (6) | ➖ | ➖ | ➖ |

### Retry test coverage - what's done vs planned

Unit / parsing coverage is comprehensive at the contract surface; end-to-end
coverage through the tester apps is still missing. The current plan:

**Shipped (2026-04)**

- **C++** (`libmediacache/tests/test_retry.cpp`) - ComputeBackoff (jitter /
  clamp), PerStatus + PerRequest override, two-lane split, cancel during
  backoff, `WaitForOnline_Unbounded`, reconnect wait + timeout, retry-event
  emission. Build & run via `ctest -R Retry`.
- **JS core** (`js/core/src/__tests__/retry.test.ts`) - 26 cases
  covering `resolveRetryOptions` overlay semantics, event lifecycle,
  `AbortSignal` merging, transport lane, `perStatusCode`.
- **Kotlin** (`media-cache-android/.../MediaCacheParsingTest.kt`) -
  `RetryConfig.fromJsonString` round-trip, null / blank / malformed input,
  unknown-field ignore.
- **Capacitor TS** (`media-cache-capacitor/src/__tests__/index-proxy.test.ts`) -
  full two-lane `RetryConfig` + `perStatusCode` forwards unchanged through
  `create()` and per-request through `get()`.
- **RN TS** (`js/react-native/src/__tests__/MediaCache.test.ts`) -
  `serializeConfig` emits `retryConfigJson` with the correct shape.
- **Flutter channel test** - `retryConfigJson` generated for `init()` + `get()`
  payloads (existing `media_cache_channel_test.dart`).

**E2E passes - status**

1. ✅ **Playwright (web, HTTP lane)** - `js/core/e2e/retry.spec.ts`
   (6 tests). Uses the stateful `/cdn/flaky/:key?failUntil=N&status=S` endpoint
   (`test-server/cdn-routes.js`). Covers: retry-success-on-3rd,
   default `maxRetries: 0` no-retry, `perStatusCode` unlocks 429, per-request
   override, exhausted retries (final `downloadFailed` sequence), fast-fail
   `enabled: false`.
2. ✅ **Playwright (web, transport lane - reconnect)** -
   `js/core/e2e/retry-reconnect.spec.ts` (4 tests). Uses
   `context.setOffline()` to flip connectivity. Covers: waits-while-offline /
   resume-on-online, `reconnectWaitMs` bounded timeout, `retryOnReconnect:
   false` fast-fail, **AbortSignal-interrupts-pending-reconnect-wait** (this
   one surfaced a real propagation bug in `media-cache.ts`'s `onCallerAbort`
   that also needed to `queueHandle.cancel()` - now fixed; unit suite green).
3. ✅ **iOS XCTest** - `MediaCacheKit/Tests/.../RetryTests.swift` (10 tests).
   Two classes: `RetryConfigJsonTests` (3 - `toJsonString` shape: nil-field
   omission, every-field serialisation, empty-config → nil) and
   `RetryHttpLaneTests` (7 - retry-success-on-3rd, default-no-retry,
   exhausted-retries, `perStatusCode` opens 429, per-request override, per-
   request `enabled:false`, non-retriable 4xx). All go through the real Swift
   → `retry_config_json` → C-API → C++ `StrategyEngine` stack with a
   `NWListener`-based embedded HTTP server.
4. ✅ **Android instrumented** - `media-cache-android/src/androidTest/.../
   RetryInstrumentedTest.kt` (7 tests). Mirror of iOS `RetryHttpLaneTests`
   through `MediaCache.getBlocking` against `MockWebServer`. Compiles clean
   (also fixed two pre-existing `NativeBridgeInstrumentedTest` call-sites
   that still used the old 6-scalar retry arity on `createCacheWithHttp`;
   now `null, 0L` for `retryConfigJson, connectivityPtr`). Runs next time
   a device/emulator is attached.

5. ✅ **Detox (RN tester app)** - `examples/rn/e2e/cache-integration.test.ts`
   adds 4 HTTP-lane cases (`Retry: cache-level maxRetries=2 recovers after
   503×2`, `Retry: default policy does NOT retry on 503`, `Retry: per-request
   retry overrides cache-level`, `Retry: maxRetries=1 exhausted on
   /retry/always-fail`). Drives the real `MediaCache.create` /
   `MediaCache.get` path through `media-cache-react-native` →
   `media-cache-android` / `MediaCacheKit` → C++ libmediacache. Hits the
   deterministic `/retry/flaky?fail=N&id=…` and `/retry/always-fail`
   endpoints (`test-server/index.js`). Both iOS (`make e2e-rn-ios`) and
   Android (`npx detox test -c android.emu.debug` after `adb reverse
   tcp:8081`) green - full 58-test suite passes.
6. ✅ **Flutter integration_test (Flutter tester app)** -
   `examples/flutter/integration_test/media_cache_test.dart` has a `Retry
   (HTTP lane)` group with the same 4 cases. Driven via real
   `MediaCache.create` / `MediaCache.get` through `media_cache` →
   native plugins → C++ libmediacache. Each test resets the deterministic
   counter via `POST /retry/reset?id=…` then exercises the flaky/always-fail
   endpoints. Runs green via `make e2e-flutter-android` (66 tests pass total).
7. ✅ **Maestro (Ionic tester app)** -
   `examples/ionic/.maestro/52-retry-http-recovers.yaml` through `55-retry-
   exhausted.yaml` mirror the same 4 ops (registered in
   `examples/ionic/src/pages/TestRunnerPage.tsx`) through the Capacitor
   plugin → native MediaCacheKit / media-cache-android → C++ libmediacache.
   All 4 flows green on both iOS and Android emulators. The transport lane
   (status==0 + `retryOnReconnect`) is covered by Swift / Kotlin
   instrumented suites that can drive `ConnectivityObserver` state directly,
   so it doesn't repeat at the Maestro layer.

**Still open**

8. **Connectivity reconnect e2e - native side.** C++ test + iOS
   `NWPathConnectivityBridge` XCTest already cover the observer start/stop,
   and Playwright covers the behaviour end-to-end on the web lane. What's
   still missing is the through-the-native-stack test that stalls a real
   download while offline and asserts it resumes when `NWPathMonitor` /
   `ConnectivityManager` flips back to online.

Rationale for shipping unit-first: the JSON schema is the contract boundary;
every native layer round-trips through `mediacache::parseRetryPolicyJson` /
`RetryConfig.fromJsonString` / `parseRetryConfig` / `RetryConfig.fromJson`.
If the unit tests agree on the schema and the C++ tests agree on the
behaviour, the remaining failure modes are plumbing - exactly what the e2e
passes above are designed to catch.

---

## 14. Signed URLs

> **Integrity / SRI removed (2026-04).** Built-in content-verification was removed from all layers after the pre-release audit exposed partial implementations and cross-platform inconsistencies. Users who need content verification should implement it via the plugin system (`cacheWillWrite` / `cacheWillRead`) or check hashes in app code after `get()`. ETag + `stale-while-revalidate` remain fully supported for "has the server's copy changed?" use cases - see §Caching strategy matrix.

| Feature | L0 C++ | L1 Android | L1 iOS | L2 JS | RN | Flutter | Capacitor | L5 Browser E2E |
|---------|--------|------------|--------|-------|-----|---------|-----------|----------------|
| **Signed URL expiry parse** | ✅ test_signed_url | ❌ | ❌ | ✅ signed-url.test (17 cases) | ❌ | ❌ | ❌ | ❌ |
| **resolveSignedUrl per-request** | ✅ test_signed_url (GetOptions) | ✅ instrumented (3 cases: resolve+fetch, cache hit by key, 403 re-resolve) | ✅ XCTest (3 cases: resolve+fetch, cache hit by key, 403 re-resolve) | ✅ media-cache.test (403 re-resolve) + state-store.test (signed URL pre-resolution) | ✅ Detox (3 cases: resolve+fetch, cache hit, 403 retry) | ✅ integration_test (3 cases: resolve+fetch, cache hit, 403 retry) | ✅ Maestro (3 flows: resolve, cache hit, 403 retry) | ✅ Playwright (3 cases: resolve+fetch, cache hit, 403 re-resolve) |
| **resolveSignedUrl config-level** | ❌ (wired in MediaCacheConfig, no test) | ❌ (wired via JNI, no test) | ❌ (wired via MCNativeCache, no test) | ✅ Playwright (3 cases: config applies to all, per-request overrides config, config-level 403 re-resolve) | ✅ Detox (3 cases: config applies, per-request overrides, config 403 retry) | ✅ integration_test (3 cases: config applies, per-request overrides, config 403 retry) | ✅ Maestro (40/41/42: config applies, per-request overrides, config 403 retry) | ✅ Playwright (3 cases) |
| **Signed URL e2e (full roundtrip)** | ➖ | ✅ instrumented (3 cases) | ✅ XCTest (3 cases) | ✅ Playwright (7 cases) | ✅ Detox (3 cases) | ✅ integration_test (3 cases) | ✅ Maestro (3 flows) | ✅ Playwright (7 cases) |

### Signed URL gaps

- **Config-level resolver untested on native SDKs** - wired across all native layers (C++, Android, iOS, RN, Flutter, Capacitor) but no dedicated tests exercise config-level resolution on native (JS Playwright covers it)
- **RN/Flutter/Capacitor resolution is JS/Dart-orchestrated** - the resolver runs in JS/Dart, resolves the signed URL, then passes the concrete URL + cacheKey to native `get()`. This is by design (avoids crossing the bridge with function callbacks on every request) and consistent with how `store.resolve()` works in the JS core.

---

## 15. Download Dedup & Queue

| Feature | L0 C++ | L2 JS |
|---------|--------|-------|
| **Dedup concurrent requests** | ✅ test_download_dedup (6 cases) | ✅ strategies-e2e (concurrency) |
| **Download queue / priority** | ➖ (DownloadManager) | ✅ queue.test (5 cases) |
| **Handle (thenable)** | ➖ | ✅ handle.test (18 cases) |

### 15c. Unified Handle surface - cross-platform parity (2026-05-05)

`cache.get(...)` returns a Handle (awaitable + observable) on every
binding except Flutter, where `cache.get(...)` keeps the
`Future<CachedMedia?>` shape and `cache.getLive(...)` returns the
Handle. The split is deliberate: Dart's `await` is not extensible, so a
Handle-returning `cache.get` would force every existing
`await cache.get(url)` caller to migrate to
`(await cache.get(url).asFuture)`. See README §"Handle -
`cache.get(...)` cross-platform surface" for the full migration table.

| Surface | JS core | RN | Capacitor / Ionic | iOS Swift | Android Kotlin | Flutter |
|---|---|---|---|---|---|---|
| `cache.get` returns Handle | ✅ extends `Promise<CachedMedia>` | ✅ PromiseLike | ✅ PromiseLike | ✅ class (`.value`) | ✅ class (`.await()`) | ➖ returns `Future<CachedMedia?>` |
| `cache.getLive` returns Handle | ➖ (`get` already does) | ➖ | ➖ | ➖ | ➖ | ✅ `Handle` (also `getHandle()` alias) |
| `handle.on(eventType, opts)` (per-key) | ✅ handle.test + `e2e/handle-events.spec.ts` (Playwright, 12 cases) | ✅ Handle.test (RN unit) + this round's E2E | ✅ this round's E2E (web) | ✅ HandleTests.swift | ✅ HandleE2ETest.kt | ✅ this round's integration_test |
| `handle.once(eventType, opts)` | ✅ | ✅ | ✅ | ✅ AsyncStream-based | ✅ suspend | ➖ (use `.on` + `Completer`) |
| `handle.onChange(state)` | ✅ | ✅ | ✅ | ✅ Combine `statePublisher` | ✅ `StateFlow<HandleState>` | ✅ `Stream<HandleState>` |
| `handle.cancel()` | ✅ | ✅ | ✅ (web: tracks in-flight handle) | ✅ | ✅ | ✅ |
| `handle.setPriority(p)` | ✅ | ✅ (RN bridge) | ✅ (web: forwards to `Handle.setPriority`) | ✅ (`MCNativeCache::setPriority`) | ✅ (JNI `setPriority`) | ✅ (channel; FFI desktop is documented no-op) |
| Throttling (`everyMs`/`deltaPercent`/`deltaBytes`) | ✅ handle.test + `e2e/handle-events.spec.ts` (`every:200`, terminal-bypass) | ✅ Detox `handle.on throttle: every:200 ms is respected` | ✅ Playwright `handle.on throttle: every:200 ms is respected` | ✅ HandleSurfaceTests `testProgressThrottle_*` (real `downloadProgress`, all 3 gates + terminal-bypass) + `testEveryMsThrottle_coalescesRapidEvents` (synthetic) | ✅ HandleThrottleInstrumentedTest (real `downloadProgress`, all 3 gates + terminal-bypass + `cacheStored` regression) | ✅ integration `handle.on throttling group` (`every:200 caps the rate`) |
| Terminal-event auto-teardown | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| `bytesReceived` / `totalBytes` on `CacheEvent` | ✅ | ✅ wire | ✅ wire (iOS, Android, web) | ✅ | ✅ (`KeyedEventCallback`) | ✅ |

> **Kotlin `SubscribeOptions` field names (2026-05-05)** - harmonised
> with Swift / JS in this round. Old: `intervalMs` / `percentDelta`
> only. New: `everyMs` / `deltaPercent` / `deltaBytes` / `leading` /
> `trailing` (matches Swift `SubscribeOptions` and JS
> `HandleSubscribeOptions`). The terminal-bypass list also dropped
> `CACHE_HIT` / `CACHE_STORED` so cache-lifecycle events are
> throttle-able like any other event - guarded by
> `HandleThrottleInstrumentedTest.handleOnThrottle_cacheStoredIsThrottleable`.

---

## 15b. Authentication, Cookies & Custom Headers

### How headers flow through the system

```
User code                                    Library internals
─────────                                    ──────────────────
MediaCache.create({                          strategies.ts:
  headers: { Authorization: '...' }  ──────►  mergeHeaders(config.headers, options.headers)
})                                              ↓
                                             fetcher(url, { headers, ... })
cache.get(url, {                                ↓
  headers: { Cookie: '...' }  ──────────►  ┌─── SW controlled? ───┐
})                                          │ YES: add X-MediaCache │
                                            │ -Bypass, fetch w/     │
                                            │ cache: "no-store"     │
                                            │                       │
                                            │ NO: plain fetch       │
                                            └───────────────────────┘

Video (MSE/streaming):
  createVideoSession({ cache, fetcher })
    → fetcher used for ALL range requests
    → ❌ config.headers NOT forwarded to video fetcher
    → ❌ range-fetch.ts only adds Range + X-MediaCache-MSE headers
```

| Feature | L0 C++ | L2 JS | L5 E2E | Notes |
|---------|--------|-------|--------|-------|
| **Custom headers on `get()`** | ✅ `GetOptions.headers` | ✅ `CacheRequestOptions.headers` merged in `strategies.ts` | ❌ no auth e2e test | Works - both config-level and per-request |
| **`Authorization` header** | ✅ generic `headers` map | ✅ passes through to fetcher | ❌ | No dedicated test; `fetcher-adapters.test` has a Bearer example |
| **Cookie header** | ✅ generic `headers` map | ⚠️ Browser `fetch` blocks script-set `Cookie` - need `credentials: 'include'` | ❌ | Library never sets `RequestInit.credentials` |
| **`credentials` (fetch mode)** | ➖ | ❌ not wired | ❌ | Only `DashRequest` has a `credentials` field (unused). `MediaCache` / `strategies.ts` never set `credentials` on `RequestInit` |
| **`includeQueryString` in cache key** | ✅ `GetOptions.includeQueryString` (per-request + config default) | ✅ `includeQueryString` unit tests (10 cases: default true, per-request false, global false, per-request override, param order stability, signed URL stripping) + integration tests (4 cases: separate entries by default, same QS cached, global false shares entries, per-request override) in `cache-key.test` | ❌ | Defaults to `true`; set `false` for signed URLs passed directly as `url` |
| **Headers on video/range fetches** | ✅ | ❌ `config.headers` not forwarded to streaming fetcher | ❌ | Must wrap fetcher manually to add auth to range requests |
| **SW forwards client headers** | ➖ | ⚠️ bypass path yes; other paths use `fetch(event.request)` | ❌ | Browser handles cookies automatically via same-origin |
| **Response headers stored in metadata** | ✅ | ✅ `CacheEntry.headers` + `contentType` | ❌ | Stored after download for revalidation (ETag, Cache-Control) |

**Major gaps:**
1. **No `credentials` option** - users can't set `credentials: 'include'` for cookie-based auth APIs
2. **Video auth broken** - `config.headers` (Authorization, etc.) are NOT forwarded to the video streaming fetcher; users must wrap the fetcher
3. **No auth e2e test** - the test simulator has no auth endpoints; no test verifies Bearer/Cookie flows through `cache.get()` → SW → origin
4. **Auth-aware cache keys** - `includeHeaders` has been removed; if two users share a cache, use explicit `cacheKey` or scope by user. `includeQueryString` (default `true`) ensures query-string-based assets are cached separately.

---

## 15c. Generic Data Caching (JSON, API responses)

`cache.get()` works for **any URL** - there's no media-type check. Everything is stored as `ArrayBuffer`. Content-Type is preserved in metadata. The returned `CachedMedia` exposes `.data()`, `.text()`, and `.json()` body methods (mirroring the `fetch()` Response API) for lazy, zero-copy access to the cached body.

| Feature | Status | Notes |
|---------|--------|-------|
| **`cache.get()` for JSON APIs** | ✅ works | Stores as `ArrayBuffer`; use `.json()` / `.text()` / `.data()` to read the body |
| **Content-Type preserved** | ✅ FIXED | Saved in `CacheEntry.contentType`; passed through `StorageWriteOptions` to Cache API adapter and OPFS `.meta` sidecar. SW `serveFromGenericStorage` reads `readContentType()`. |
| **`result.json()`** | ✅ | Lazily reads + JSON-parses the cached body. Vitest (8 cases) + Playwright e2e (6 cases, with/without SW) |
| **`result.text()`** | ✅ | Lazily reads cached body as UTF-8 string. Vitest + Playwright e2e |
| **`result.data()`** | ✅ | Lazily reads cached body as raw `ArrayBuffer`. Vitest + Playwright e2e |
| **Body methods lazy (zero-copy)** | ✅ | Pre-seeded with in-memory data for fresh downloads and cache hits - no storage round-trip. Tests verify zero extra `storage.read()` calls on `.data()` / `.text()` / `.json()` for both fresh downloads and cache hits (`content-type.test` + `generic-data-caching.test`). 304 revalidation path falls back to lazy storage read. |
| **Body methods (RN native backend)** | ✅ | Three-tier dispatch chain: (1) JSI fast path (`globalThis.__mc_readBytes`) for zero-copy `ArrayBuffer` reads - installed synchronously via `RCTBridge.runtime` / `javaScriptContextHolder` on old arch + new arch with legacy bridge, and eagerly via `params.jsInvoker->invokeAsync` from `getTurboModule:` on **new arch bridgeless**; (2) native bridge `readBytes` returning base64 as a correctness-equivalent safety net; (3) `fetch(src)` last-resort for non-RN environments. Vitest: 27 cases in `js/react-native/src/__tests__/MediaCache.test.ts` + 11 in `jsi-bridge.test.ts` (covers all three tiers, JSI priority, base64 round-trip, race conditions). Detox e2e: 7 cases on iOS + Android - `body.data()`, `body.text()`, `body.json<T>()`, byte-identical miss-vs-hit, JSI host fn installed, native bridge fallback path proves correctness, and a strict `actually dispatch through JSI (not fetch fallback)` case that spies on `globalThis.__mc_readBytes` and makes `fetch` throw. Verified green in `make e2e-rn-android` + `make e2e-rn-ios` (2026-04-28), which build new arch bridgeless on Hermes. Old arch and JSC are claimed but not yet verified; `RN_ARCH=old` and `RN_JS_ENGINE=jsc` on either target run the same suite on them, and `tier3-jsi-index` fails unless the app reports the runtime asked for. |
| **Body methods on `network-only`** | ✅ | Reads from `response.arrayBuffer()` directly (no storage). Vitest + Playwright e2e |
| **`network-only` strategy** | ✅ FIXED | Always fetches from network - no longer writes to cache (fixed in commit `0f11b8a`). True passthrough mode. |
| **`cache-first` strategy** | ✅ | Standard cache-first with network fallback |
| **`stale-while-revalidate`** | ✅ | Return stale, revalidate in background |
| **`cache-only` strategy** | ✅ | Offline mode - never hits network |
| **`cache.put()` for manual writes** | ✅ | Write arbitrary `ArrayBuffer` with key/TTL/tags |
| **SW interception for non-media** | ⚠️ | Works if URL matches `urlPatterns` (or patterns omitted = intercept all GETs). Serves from cache or falls through to network. |
| **SW `excludePatterns` deny list** | ✅ FIXED | `SWHandlerConfig.excludePatterns` - evaluated after `urlPatterns`. If a URL matches both, it is **not** intercepted. Tested in `sw-handler.test` (type contract + behavior). |
| **Per-request strategy override** | ✅ | `cache.get(url, { strategy: 'network-only' })` |
| **POST/PUT/DELETE caching** | ❌ | `strategies.ts` passes `method` to fetcher but SW only handles GET. Non-GET responses not cacheable. |

**Test coverage for body methods:**
- `content-type.test.ts` - 6 Vitest unit tests: `.data()`, `.text()`, `.json()`, lazy read, promise caching, cache-hit
- `generic-data-caching.test.ts` - 8 Vitest integration tests: `.json()` parse, `.text()` UTF-8, `.data()` ArrayBuffer, cache-hit `.json()`, lazy read, repeated `.text()` single storage read, `network-only` `.json()`, complex nested JSON, HTML `.text()`
- `body-methods.spec.ts` - 10 Playwright browser e2e tests: 6 without SW + 4 with SW (JSON parse, text read, ArrayBuffer, cache-hit, repeated calls, network-only)

**Gaps / improvements needed:**
1. ~~**No "network-only-no-store" strategy**~~ - ✅ FIXED: `network-only` no longer writes to cache. It is now a true passthrough. No additional "no-store" strategy needed.
2. ~~**Content-Type lost in Cache API / SW serving**~~ - ✅ FIXED: `StorageWriteOptions.contentType` passed through all storage adapters. SW `serveFromGenericStorage` uses `readContentType()` with `application/octet-stream` fallback.
3. ~~**No deny-list for SW**~~ - ✅ FIXED: `SWHandlerConfig.excludePatterns` added (string or RegExp array).
4. ~~**No direct response body API**~~ - ✅ FIXED: `CachedMedia` now exposes `.data()`, `.text()`, `.json()` - lazy, zero-copy, mirroring `fetch()` Response API. Works with and without SW.
5. ~~**No tests for generic data caching**~~ - ✅ FIXED: `generic-data-caching.test.ts` (26 cases), `content-type.test.ts` (15 cases), `body-methods.spec.ts` (10 Playwright e2e cases).

---

## 15d. Performance Testing & Benchmarks

| Feature | Status | Notes |
|---------|--------|-------|
| **Unit-level benchmarks (JS)** | ❌ | No Vitest bench, no `performance.now()` assertions |
| **Unit-level benchmarks (C++)** | ❌ | No Google Benchmark, no throughput tests |
| **Storage backend comparison** | ❌ | No automated test: Cache API vs OPFS vs IndexedDB read/write latency |
| **SW overhead measurement** | ❌ | No automated test: SW-intercepted fetch vs direct fetch timing |
| **Blob URL overhead measurement** | ❌ | No automated test: blob URL creation + revocation cost |
| **`metrics()` latency tracking (JS)** | ❌ stubbed | Types exist (`avgCacheLatencyMs`, `avgNetworkLatencyMs`); JS implementation always emits `latencyMs: 0` and never populates byte totals |
| **`metrics()` latency tracking (C++)** | ✅ | `MetricsCollector` aggregates real `latencyMs` from events |
| **Test origin with latency** | ✅ | `test-server` takes `?__delay_ms` and `?__throttle_kbps` per request. (Was credited to `js/server-simulator`, which was deleted unused - its 29 tests never ran, since it had no `vitest.config.ts` for the root project glob to pick up.) |
| **Playwright perf traces** | ❌ | No performance-focused e2e tests |

### Proposed performance test plan

Two main delivery modes to compare - they have fundamentally different overhead profiles:

```
SW mode (no blob URL):                    No-SW mode (blob URL):
  cache.get(url)                            cache.get(url)
    → returns original URL immediately        → storage.read(key) → ArrayBuffer
    → SW intercepts <img>/<video> request     → new Blob([data], {type}) → URL
    → caches.match(key) → Response            → URL.createObjectURL(blob)
    → zero-copy, no blob overhead             → consumer loads blob URL
                                              → URL.revokeObjectURL() on cleanup
```

```
                            ┌──────────────────────┐
                            │   Test Server         │
                            │   (test-server)       │
                            │   latency: 50ms       │
                            └──────────┬───────────┘
                                       │
     ┌─────────────────┬───────────────┼───────────────┬─────────────────┐
     │                 │               │               │                 │
┌────┴────┐    ┌───────┴───────┐ ┌────┴────────┐ ┌────┴────────┐ ┌─────┴──────┐
│ Control  │    │ SW + Cache   │ │ No SW +     │ │ No SW +     │ │ No SW +    │
│ (plain   │    │ API          │ │ Cache API   │ │ OPFS        │ │ IndexedDB  │
│  fetch)  │    │ (no blob)    │ │ (+ blob)    │ │ (+ blob)    │ │ (+ blob)   │
└────┬────┘    └───────┬───────┘ └────┬────────┘ └────┬────────┘ └─────┬──────┘
     │                 │              │               │                │
 Measure:          Measure:       Measure:        Measure:         Measure:
 - Cold (ms)       - Cold (ms)    - Cold (ms)     - Cold (ms)      - Cold (ms)
 - Warm (ms)       - Cache hit    - Cache hit     - Cache hit      - Cache hit
 - Bytes xfer      - SW overhead  - Read + blob   - Read + blob    - Read + blob
                   - No blob!       creation        creation         creation
```

**Key comparisons to automate:**

| Comparison | Expected Result | What it measures |
|-----------|-----------------|------------------|
| **SW + Cache API** vs **No SW + Cache API** | SW has no blob overhead; No-SW adds blob create/revoke (~1-2ms) | Blob URL cost in isolation (same storage backend) |
| **SW + Cache API** vs **plain fetch** (browser-cached) | SW should add < 5ms interception overhead | SW interception cost |
| **No SW + Cache API** vs **No SW + OPFS** vs **No SW + IDB** | IDB slowest (10-50ms for large blobs); Cache API and OPFS comparable | Storage backend read latency (all include blob overhead) |
| **SW + OPFS range** vs **SW + Cache API** | OPFS comparable or faster for large files; Cache API faster for small | OPFS vs Cache API under SW serving |
| **Cold fetch** (any config) vs **plain fetch** | Similar - both hit network. Cache adds metadata write overhead. | Write-path overhead |
| **Warm hit** (any config) vs **cold fetch** | Cache hit should be dramatically faster (no network) | Core value proposition of caching |
| **Blob URL create + revoke cycle** (micro-benchmark) | ~1-2ms for typical media sizes | Isolated blob overhead without storage read |

**JS `metrics()` needs real instrumentation:** The types exist but `strategies.ts` emits `latencyMs: 0` on hits and never populates `totalBytesDownloaded`, `totalBytesServedFromCache`, `avgCacheLatencyMs`, or `avgNetworkLatencyMs`. Need to add `performance.now()` around storage reads and network fetches.

---

## 16. State Management & Framework Bindings (summary)

| Framework | Hook/Store Tests | Component Tests | State Adapter Tests |
|-----------|-----------------|-----------------|---------------------|
| **React** | ✅ use-cached-media.test (8) + react-hooks-extended.test (18: useCachedUri, useCachedMedia extended, useCachedVideo error/cancel) | ✅ react-hooks-extended.test covers `CachedImage` (fallback + img render), `CachedVideo` (fallback + video render), `CacheBufferBar` (empty / negative duration / segments / playhead / custom colors) | ➖ |
| **React (video)** | ✅ react-hooks-extended.test - useCachedVideo (error, cancel, undefined URL) | ✅ CachedVideo component covered above | ➖ |
| **Vue** | ⚠️ vue-bindings.test (5) | ❌ | ⚠️ vuex-pinia.test (8) |
| **Angular** | ⚠️ angular-binding.test (12) | ➖ | ➖ |
| **Svelte** | ⚠️ svelte-bindings.test (4) | ❌ | ➖ |
| **Preact** | ⚠️ preact-bindings.test (5) | ❌ | ➖ |
| **Solid** | ✅ solid-bindings.test (11: context throws without provider, exports, createCacheState snapshot, createCacheDownload null key, createCachedMedia/Uri/Video throw without context, full export surface) | ✅ Playwright e2e: solid-e2e.spec (12: createCachedMedia idle/cached/reactivity/reset/cache-hit, createCachedUri null/resolve, createCachedVideo null/resolve, createCacheState initial/update, CachedImage fallback+render) | ➖ |
| **React Native** | ✅ backend-store.test (41), use-cached-entry.test (7), rn-hooks.test (14: useCachedVideo / useBackendEvents / usePlayerAdapter), context.test (5), js-backend-integration.test (22), factory.test (9), factory-integration.test (12) | ⚠️ `CachedVideoView` / `CachedImageView` component-level RN tests not yet written (rendered indirectly via Detox `cache-integration.test`) | ✅ rn-state-adapters.test (15) - Redux/Zustand/MobX bindings + `mediaCacheReducer` |
| **State adapters (Redux/Zustand/MobX)** | ✅ state-adapters.test (17) + rn-state-adapters.test (15) on RN side + Detox `state-sync-redux` / `state-sync-zustand` / `state-sync-mobx` / `state-sync-entries` for the full native→JS→adapter round-trip | ➖ | ➖ |
| **StateStore** | ✅ state-store.test (25) | ➖ | ➖ |

See §18 for expanded RN state sync coverage and §17 for index tests.

---

## 17. Cache Index / Metadata Store

The index is the source of truth for what's cached. On web it's a JS `MetadataStore`; on native it's the C++ `CacheIndex`. On React Native, the C++ index is authoritative and JS gets a read-only projection via events.

### 17a. Index Operations

| Feature | L0 C++ (CacheIndex) | L2 JS (MetadataStore) |
|---------|---------------------|----------------------|
| **Put + Get roundtrip** | ✅ test_cache_index | ✅ eviction-policy.test (implicit in all tests) |
| **Overwrite existing** | ✅ test_cache_index | ✅ |
| **Get non-existent → null** | ✅ test_cache_index | ✅ |
| **Remove** | ✅ test_cache_index | ✅ |
| **Has** | ✅ test_cache_index | ✅ |
| **Touch (update lastAccessed)** | ✅ test_cache_index | ✅ |
| **GetAll** | ✅ test_cache_index | ✅ |
| **GetByTag** | ✅ test_cache_index | ✅ |
| **GetExpired** | ✅ test_cache_index | ✅ |
| **GetLRUKeys (sorted)** | ✅ test_cache_index | ✅ |
| **TotalCachedSize** | ✅ test_cache_index | ✅ |
| **EntryCount** | ✅ test_cache_index | ✅ |
| **Empty index behavior** | ✅ test_cache_index | ✅ |
| **Thread-safe concurrent access** | ✅ test_cache_index | ➖ (single-threaded JS) |

### 17b. Index Persistence & Storage

| Feature | L0 C++ | L2 JS | Notes |
|---------|--------|-------|-------|
| **Persist + load roundtrip (same-backend)** | ✅ test_cache_index | ✅ eviction-policy.test (namespace tests) | C++ uses JSON file; JS uses `StorageAdapter.write` |
| **Load non-existent → empty** | ✅ test_cache_index | ❌ not tested | |
| **Persist creates parent dirs** | ✅ test_cache_index | ➖ (handled by storage adapter) | |
| **indexStorage option (separate backend)** | ➖ | ✅ index-storage-config.test (5 cases: MemoryIndexStorage wiring, metadata round-trip, two separate indexes, StorageBackedIndexStorage delegation, default implicit) | JS supports `IndexStorageAdapter` (MMKV, AsyncStorage, localStorage) |
| **StorageBackedIndexStorage** | ➖ | ✅ index-storage-config.test + metadata-store.test | Default adapter wrapping binary `StorageAdapter` for index |
| **MemoryIndexStorage** | ➖ | ✅ metadata-store.test (4 cases) + index-storage-config.test | In-memory adapter |
| **Index on MMKV (RN)** | ➖ | ➖ | Documented use case - no test at any layer |
| **Index on AsyncStorage (RN)** | ➖ | ➖ | Documented use case - no test at any layer |
| **Index on localStorage (web)** | ➖ | ❌ | Documented use case - no test |
| **`IIndexAdapter` (native pluggable index, Tier 0/1/2)** | ✅ test_adapters - tiered persistence, coalesced writes, tier-2 `granularChunks` shadow-diff (added 2026-06) | ➖ (JS keeps `IndexStorageAdapter`) | Native counterpart to `indexStorage`; SQLite example e2e in all 5 tester apps - see §11b |
| **Reconciliation hardening (lazy self-heal on access, precise orphan GC)** | ✅ adapter/sync suites (added 2026-06, §9.7 of storage-index design) | ➖ | Complements `sync()` - heals stale index rows lazily instead of full resync |

### 17c. RN State Sync (native C++ index → JS state)

On React Native, the cache index lives in C++ and JS gets a **projection** via native events. This is fundamentally different from web where JS owns the index directly.

```
┌─────────────────────────────────────────────────────────────┐
│                       C++ (libmediacache)                    │
│  CacheIndex (source of truth)                                │
│    ↓ on mutation (put/remove/touch/evict)                    │
│  EventEmitter → CacheEvent { type, key, sizeBytes, ... }    │
└──────────────┬──────────────────────────────────────────────┘
               │
       ┌───────┴───────┐
       │   JNI / ObjC  │  Android: DeviceEventEmitter
       │   bridge       │  iOS: RCTEventEmitter
       │               │  Maps C++ event enum → JSON
       └───────┬───────┘
               │
┌──────────────┴──────────────────────────────────────────────┐
│                    JS (React Native)                          │
│                                                              │
│  NativeEventEmitter                                          │
│    ↓                                                         │
│  MediaCacheBackend.on(eventType, cb)                         │
│    ↓                                                         │
│  createBackendCacheStore(backend)                            │
│    ↓ subscribe()                                             │
│  BackendCacheStore snapshot { entries, downloads, metrics }  │
│    ↓                                                         │
│  ┌────────────────┐ ┌────────────────┐ ┌──────────────────┐│
│  │ useCachedEntry  │ │ useCachedVideo │ │ useBackendEvents ││
│  └────────────────┘ └────────────────┘ └──────────────────┘│
│    ↓                  ↓                  ↓                   │
│  React component re-renders                                  │
│    ↓                                                         │
│  ┌─────────────────────────────┐  (NOT YET IMPLEMENTED)     │
│  │ Redux dispatch / Zustand set │                            │
│  └─────────────────────────────┘                            │
└─────────────────────────────────────────────────────────────┘
```

| Feature | RN (media-cache-react-native) | Test Status |
|---------|----------------------------------|-------------|
| **Native → JS event bridge (NativeEventEmitter)** | Implemented (Android `DeviceEventEmitter`, iOS `RCTEventEmitter`) | ✅ exercised end-to-end by every Detox case in `examples/rn/e2e/cache-integration.test.ts` (58 tests) - every `cacheHit` / `downloadCompleted` / `downloadProgress` / `cacheMiss` assertion routes through the bridge. Tightest direct coverage: `event-stress-consistency` (120 mixed ops, exact per-key counts) + `state-sync-redux/zustand/mobx/entries` (4 cases). Also covered at JNI level by `NativeBridgeInstrumentedTest.kt` (32 cases) and Swift `RetryTests`/`MediaCacheTests` (event subscription paths). |
| **createBackendCacheStore (JS-side store from native events)** | Implemented | ✅ backend-store.test (20 cases) - but uses mock backend, not real native |
| **Download lifecycle events (started/progress/completed/failed)** | Implemented | ✅ backend-store.test |
| **Cache hit/miss events** | Implemented | ✅ backend-store.test |
| **Eviction events** | Implemented | ⚠️ partial (event type exists, limited test) |
| **Metrics pull after events** | Implemented | ✅ backend-store.test (pulls `metrics()` + `stats()` from backend) |
| **Entries pull (getEntry on completion)** | Implemented | ✅ backend-store.test |
| **Store snapshot → Redux dispatch** | ✅ `createReduxBinding` re-exported from `media-cache/react-native` (works with `createBackendCacheStore`) | ✅ rn-state-adapters.test (6 cases: granular action mapping, hit/miss/evicted/cleared, custom action type, unsubscribe, payload sourced from native metrics) |
| **Store snapshot → Zustand** | ✅ `createZustandSlice` re-exported from `media-cache/react-native` | ✅ rn-state-adapters.test (3 cases: initial slice shape, progress-only patches, lastEvent patches) |
| **Store snapshot → MobX** | ✅ `createMobxBinding` re-exported from `media-cache/react-native` | ✅ rn-state-adapters.test (3 cases: observable update, targeted downloads update, unsubscribe) + Detox `state-sync-mobx` (full native→MobX round-trip: runInAction fires, target refs for state/entries/downloads all change, entryCount/totalRequests populated from native getEntry+metrics, lastEvent is cacheHit or downloadCompleted) |
| **mediaCacheReducer (granular reduction of native action stream)** | ✅ re-exported from `media-cache/react-native` | ✅ rn-state-adapters.test (3 cases: applies DOWNLOAD_COMPLETED payload, PROGRESS preserves metrics identity, ignores non-MEDIA_CACHE actions) |
| **Full native→JS→Redux/Zustand/MobX round-trip (Detox)** | ✅ | ✅ cache-integration.test (4 cases): `state-sync-redux` (native `get()` → DOWNLOAD_COMPLETED + CACHE_HIT dispatched, reducer-built snapshot has entries + totalRequests≥2), `state-sync-zustand` (native events → downloads/entries/lastEvent patches), `state-sync-mobx` (native events → runInAction + target.cacheState/cacheEntries/cacheDownloads refs change, entryCount+totalRequests populated), `state-sync-entries` (snapshot populated from native `getEntry`) |
| **useCachedEntry (RN hook)** | Implemented | ✅ use-cached-entry.test (7 cases) |
| **useCachedVideo (RN hook)** | Implemented (`hooks.ts`) | ✅ rn-hooks.test (7 cases: loading, resolve, null/undefined URL, error, cancel, URL change) |
| **useBackendEvents (RN hook)** | Implemented (`hooks.ts`) | ✅ rn-hooks.test (4 cases: matching event, non-matching, unmount unsub, latest ref) |
| **usePlayerAdapter (RN hook)** | Implemented (`hooks.ts`) | ✅ rn-hooks.test (3 cases: null/undefined backend, unmount cleanup) |
| **Full round-trip: native cache.get → C++ index update → native event → JS store update → hook re-render** | Implemented | ✅ Detox `state-sync-redux` / `state-sync-zustand` / `state-sync-mobx` / `state-sync-entries` exercise this on real native (Android + iOS). |
| **Event type integer mapping parity (C++ enum ↔ Android ↔ iOS)** | Implemented | ⚠️ no dedicated unit test, but every Detox event assertion (58 cases) implicitly checks the mapping end-to-end. Off-by-one regressions would trip `event-stress-consistency` (exact per-key counts) on the next run. Consider a TEST_F asserting parity between C++ enum values and the JS `EventType` const map. |
| **Index consistency: JS snapshot matches C++ index after burst of events** | ✅ Detox `event-stress-consistency` | Mixed burst: 30 distinct downloads + 90 cache hits (120 ops). Asserts: no key dropped from any event stream (`downloadStarted`/`downloadCompleted`/`cacheHit`), **exact** counts per type (not `>=`) - regressions in the native-bridge refcounting (§P1.5f) trip here immediately - monotonic ordering per key (`started` < `completed` < `cacheHit`), `BackendCacheStore` entries ≡ `backend.listAll()`, `snapshot.metrics.totalRequests` ≡ `backend.metrics().totalRequests`. |
| **Cold start: JS store hydrates from native index on app launch** | Uses `backend.listAll()` + `backend.metrics()` | ⚠️ tested via mock, not real native |

**Key architectural note:** The Redux/Zustand/MobX adapters from `state-adapters.ts` operate on the generic `CacheStore` interface. `createBackendCacheStore(backend)` returns exactly that interface, so the same adapters work unchanged with a native-backed store. They are now re-exported from `media-cache/react-native` for RN-first discoverability, with dedicated RN-side coverage (`rn-state-adapters.test`, 15 cases) that drives them from a mock `MediaCacheBackend` emitting native-shaped events. End-to-end Detox tests (`state-sync-redux`, `state-sync-zustand`, `state-sync-mobx`, `state-sync-entries`) exercise the full pipeline for all three adapters: real native `backend.get()` → C++ index → event bridge → `BackendCacheStore` → Redux/Zustand/MobX.

**Remaining gaps for RN state sync:**
1. **Event ordering/loss** - ✅ FIXED by `event-stress-consistency` Detox test. Bursts 120 mixed ops (30 downloads + 90 hits) and asserts per-key membership in every event stream plus snapshot≡native-index. Writing the test uncovered a separate native-bridge fan-out bug (§P1.5f) - now also fixed via refcounted shared callbacks on **all four native bridges (RN Android + RN iOS + Capacitor Android + Capacitor iOS)** - so the stress test asserts exact event counts, catching both drops and duplicate-emit regressions. Parity guards exist for Capacitor (Maestro `44-event-cold-fanin.yaml` + `43-event-stress-consistency.yaml`) and JS-core (`event-stress-consistency.test.ts`).
2. **Hook tests cover all four hooks** - `useCachedEntry` (7), `useCachedVideo` (7), `useBackendEvents` (4), `usePlayerAdapter` (3); via `rn-hooks.test` + `use-cached-entry.test`. ✅ no remaining gap.
3. **No test for multi-instance RN** - two `NativeBackend` instances pointing to different C++ caches should have independent event streams. **Still open** - neither Detox nor the bridge mocks instantiate two `NativeBackend`s with distinct C++ cache handles. Add a Detox case that creates two caches with different `name`s, dispatches a `get()` on one, and asserts the other's store snapshot is unchanged.
4. **Cold-start race between initial `list()` and incoming events** - `createBackendCacheStore` installs event listeners synchronously but schedules the `list() + metrics() + stats()` hydration in a microtask. Events that fire between construction and the hydration resolving will update `entriesMap` incrementally, but then the `list()` response overwrites those entries with the pre-event snapshot. In practice the window is <10ms and unlikely to matter for cold start (no native operations in flight yet), but there's no test pinning this down. A tighter implementation would queue events while hydration is pending and replay them after, or merge rather than overwrite on hydration completion.
5. **Metrics lag one microtask behind `lastEvent`** - `notify()` emits with the latest `lastEvent` and updated `downloads`/`entries` synchronously, but `metrics` is refreshed via `scheduleMetricsRefresh()` which runs in a later microtask. Redux selectors that read both simultaneously may see a tick where `lastEvent.type === 'downloadCompleted'` but `metrics.completedDownloads` is still stale. Usually fine for UI; could matter for metric-sensitive analytics.

---

## 18. State Management & Framework Bindings (expanded from §16)

### 18a. Web State Management

| Feature | Tests | Notes |
|---------|-------|-------|
| **createCacheStore (core observable store)** | ✅ state-store.test (21 cases) | Snapshots, subscribers, downloads, metrics, entries, resolve, destroy |
| **createReduxBinding** | ✅ state-adapters.test (5 cases) | Granular actions, custom action types, unsub, snapshot payload |
| **mediaCacheReducer** | ✅ state-adapters.test (3 cases) | Initial state, ignore non-cache, progress updates |
| **createZustandSlice** | ✅ state-adapters.test (2 cases) | Initial state, shallow merge |
| **createMobxBinding** | ✅ state-adapters.test (4 cases) | Sync, granular props, unsub, stop after unsub |
| **Structural sharing** | ✅ state-adapters.test (2 cases) | Event type tracking, reference identity |
| **Vue Pinia/Vuex** | ⚠️ vuex-pinia.test (8 cases) | |
| **React useCacheState** | ❌ | Not tested |
| **React useCacheDownload** | ❌ | Not tested |
| **Jotai / Valtio / Recoil / Effector / XState / nano-stores** | ➖ Not shipped | Not implemented. The generic `CacheStore` interface (`subscribe()` + `getSnapshot()`) makes adding any of these trivial (~20–40 lines, same pattern as Redux/Zustand/MobX). Noted here so we remember they're intentionally deferred - open an issue/PR if a user asks. |

### 18b. React Native State Management

| Feature | Tests | Notes |
|---------|-------|-------|
| **createBackendCacheStore** | ✅ backend-store.test (41 cases) | Mock backend |
| **useCachedEntry** | ✅ use-cached-entry.test (7 cases) | |
| **useCachedVideo (RN hook)** | ✅ rn-hooks.test | |
| **useBackendEvents (RN hook)** | ✅ rn-hooks.test | |
| **usePlayerAdapter (RN hook)** | ✅ rn-hooks.test | |
| **NativeBackend → BackendCacheStore pipeline** | ✅ Detox `state-sync-redux`/`state-sync-zustand`/`state-sync-mobx`/`state-sync-entries` | Full round-trip: native `backend.get()` → C++ index → event bridge → BackendCacheStore → Redux/Zustand/MobX |
| **createReduxBinding for RN** | ✅ rn-state-adapters.test (6 cases) + Detox `state-sync-redux` | Re-exported from `media-cache/react-native`; tested against `createBackendCacheStore` |
| **createZustandSlice for RN** | ✅ rn-state-adapters.test (3 cases) + Detox `state-sync-zustand` | Re-exported from `media-cache/react-native` |
| **createMobxBinding for RN** | ✅ rn-state-adapters.test (3 cases) + Detox `state-sync-mobx` | Re-exported from `media-cache/react-native`; drives a plain observable target through a supplied `runInAction` (library-agnostic - no MobX runtime required for the tests) |
| **mediaCacheReducer with native action stream** | ✅ rn-state-adapters.test (3 cases) | Verifies PROGRESS ticks preserve metrics identity, DOWNLOAD_COMPLETED applies payload |
| **Jotai / Valtio / Recoil / Effector / XState / nano-stores (RN)** | ➖ Not shipped | Same note as §18a - `createBackendCacheStore(backend)` returns the generic `CacheStore`, so any of these would work via the same `subscribe()` + `getSnapshot()` pattern as Redux/Zustand/MobX. Not wired up or tested; tracked here intentionally. |

---

## 19. Platform Config & Misc

| Feature | L2 JS |
|---------|-------|
| **Platform detection** | ✅ platform-config.test (12) + **RN platform-storage.test (12)** + **RN factory.test (9: createReactNativeCache platform→backend resolution)** |
| **Logger** | ✅ logger.test (18) |
| **Testing utilities** | ✅ testing-utilities.test (12) |
| **Segment tee** | ✅ segment-tee.test (17) |
| **Fetcher adapters (Axios, ky, got)** | ✅ fetcher-adapters.test (6) |

### Android 16 KB page alignment (Google Play, Android 15+)

`scripts/check_16kb_alignment.sh` fails if any arm64-v8a or x86_64 `.so` has a LOAD segment aligned below 16 KB and, for APKs, if an uncompressed library doesn't start on a 16 KB boundary in the zip.

| Artifact | Checked by | Covers |
| --- | --- | --- |
| media-cache-android AAR | `make build-aar` (every build), `make check-16kb` | `libmediacache_jni.so`, `libc++_shared.so` |
| Native Android APK | `make build-test-app-android` | ours, `libtester_plugins.so`, alpha-video, range-source |
| Ionic / Capacitor APK | `make build-test-app-ionic-android` | ours, `libtester_plugins.so` |
| Flutter APK | `make build-test-app-flutter-android` | ours, `libtester_plugins.so`, Flutter engine, `libdartjni.so` |
| React Native APK | `make build-test-app-rn-android` (`RN_ARCH`, `RN_JS_ENGINE`) | ours incl. the JSI library, `libtester_plugins.so`, React Native, Expo, alpha-video |
| Stock Capacitor app APK | `make verify-capacitor-consumer-android` | ours |

### Capacitor versions

The plugin supports Capacitor 6, 7 and 8. `scripts/verify_capacitor_consumer.sh` builds an app made from Capacitor's own template for one major, after type-checking a use of the plugin against that major's `@capacitor/core`.

| Capacitor | Android | iOS |
| --- | --- | --- |
| 6 | ✅ stock app builds (6.2.4, JDK 17; its AGP 8.2.1 leaves the APK zip unaligned) | CocoaPods only; not covered |
| 7 | ✅ stock app builds (7.6.11); Ionic tester app, 124/124 Maestro flows | ✅ stock SPM app builds (7.6.11, Xcode 16.2); Ionic tester app (SPM), 124/124 Maestro flows |
| 8 | ✅ stock app builds (8.6.3) | ✅ stock SPM app builds (8.6.3, Xcode 26.6, `capacitor-consumer.yml` on GitHub's macos-26) |

Stock Capacitor 6 and 7 apps need the two steps the README gives (iOS 15 deployment target, `minSdkVersion` 24); the script applies them. All runs 2 Dec 2026.

### iOS CocoaPods setup (spec repo `source` line)

The React Native and Capacitor packages add the spec repo to an app's Podfile through `bin/podfile-sources.js`, used by the `setup-ios` command and the RN package's Expo config plugin. Capacitor's copy is generated (`make check-ios-setup`).

| Layer | Covered by | Gap |
| --- | --- | --- |
| Podfile transform | ✅ RN `podfile-sources.test.ts` (5: no sources, existing sources, idempotent, quoting variants, commented lines) | |
| `setup-ios` command | ✅ RN `setup-ios-cli.test.ts` (7: runs `bin/cli.js` in temp RN and Capacitor layouts, an explicit path, rerun is a no-op, SPM app, missing Podfile, usage); the SPM no-op also in `verify-capacitor-consumer-ios` | |
| Expo config plugin | ✅ RN `expo-config-plugin.test.ts` (2: `app.plugin.js` through Expo's `compileModsAsync`, rerun unchanged) | |
| Tester apps | Their Podfiles list the local spec repo by hand | They don't go through `setup-ios` or the plugin; the consumer check below does |
| Stock Expo app | ✅ `make verify-rn-expo-consumer`: Expo's template, packages from Verdaccio, `expo prebuild` twice (spec repo written once, `setup-ios` agrees), `pod install` resolves MediaCacheKit through it (local spec repo swapped in until release). Expo 58.1.1 / RN 0.88.1, 2 Dec 2026 | No simulator build by default (`BUILD=1`) |

---

## 20. Server Simulator (test infra)

| Feature | Tests |
|---------|-------|
| **Latency, headers, range, signed URLs** | ✅ simulator.test (29 cases) |

---

## 21. Hybrid Web Targets (RN Web + Capacitor / Ionic Web)

> **Scope.** The two hybrid SDKs that ship a JS-only "web" platform - `media-cache-react-native` (via `react-native-web` + Expo Web) and `media-cache-capacitor` (via the Capacitor `web` platform with `vite`). Flutter Web is **not** in scope (see §Layer Map "Flutter Web not supported"). Both targets resolve to the underlying `media-cache` npm package on the web runtime, but each adds platform-detection + SW registration glue that needs its own test coverage.

### 21a. What's currently shipping

| Layer | Implementation | Where |
|-------|----------------|-------|
| **RN Web platform detection** | `detectPlatform()` returns `"web"` when `window`+`document` globals exist | `js/core/src/react-native/platform-storage.ts` |
| **RN Web backend resolution** | `createReactNativeCache({ backends: { web: ... } })` falls through to a JS backend on web | `js/core/src/react-native/factory.ts` |
| **RN Web SW glue** | `setupWebServiceWorker({ scriptUrl })` + `isWebServiceWorkerActive()` lazy-import `media-cache/sw-register` (tree-shaken on native) | `js/react-native/src/web-helpers.ts` |
| **RN Web platform storage** | `resolvePlatformStorage({ web })` → web-side `StorageAdapter` (typically OPFS / Cache API) | `js/core/src/react-native/platform-storage.ts` |
| **Capacitor Web platform** | `MediaCacheWeb` extends `WebPlugin`, maps every `MediaCachePlugin` method to a JS `MediaCache` instance | `media-cache-capacitor/src/web.ts` |
| **Capacitor Web config merge** | `WebPlatformConfig` carries web-only `storage` / `serviceWorker` / `webEvictionPolicy` and merges over `CacheConfigBase` | `media-cache-capacitor/src/definitions.ts` + `web.ts` |
| **Capacitor Web auto-routing** | At runtime, `Capacitor.getPlatform() === 'web'` resolves the JS plugin proxy; `'ios'` / `'android'` resolve the native plugin | `media-cache-capacitor/src/index.ts` (Proxy wrapper) |

### 21b. Test coverage today (what already exists)

| Feature | RN Web | Capacitor Web | Notes |
|---------|--------|---------------|-------|
| **Platform detection (`web` branch)** | ✅ platform-storage.test (3 cases: `web` when globals exist, `web` even with partial globals + document, `unknown` without document) | ➖ N/A - uses `Capacitor.getPlatform()` | Vitest+jsdom - no real-browser run |
| **Factory backend resolution (`web` → JS backend)** | ✅ factory.test (4 cases: `web` backend when platform is web, prefer `web` over `default`, fall through to `default`, never use native backends on web) | ➖ N/A | jsdom only |
| **Platform storage resolution (`web` → web adapter)** | ✅ platform-storage.test (5 cases: returns web adapter, prefers web over default, falls back to default, throws when neither, ignores native adapters on web) | ➖ N/A | jsdom only |
| **Web plugin methods (lifecycle, get/has, strategies, stats, eviction, streaming, ignoreServerHeaders)** | ➖ - RN Web doesn't have a parallel facade; it goes straight to `MediaCache` | ✅ web-integration.test (23 cases) | Vitest+jsdom against a live `MediaCacheWeb` + `MemoryStorageAdapter` |
| **Web plugin proxy routing (Capacitor.getPlatform() === 'web')** | ➖ N/A | ✅ index-proxy.test (25 cases) | Mocked `@capacitor/core.registerPlugin` - covers Proxy pass-through, signed-URL resolver orchestration, 403 retry |
| **Web custom-element player (`MediaCachePlayerElement`)** | ➖ - no parallel - RN renders `CachedVideoView` directly | ✅ media-cache-player.test (19 cases) | jsdom - custom-element lifecycle, play/pause/seek, event dispatch |

### 21c. Gaps - what RN Web + Ionic Web are missing

| Gap | Impact | Recommended action |
|-----|--------|-------------------|
| ~~**No served-browser e2e for RN Web**~~ | ✅ **CLOSED (2026-04-30)** - `examples/rn/playwright.config.ts` + `examples/rn/e2e/web-runtime.spec.ts` build via `expo export -p web`, serve via `npx serve`, and drive the **same op-id table** that Detox drives on iOS / Android (exposed on `window.__mctest` from `App.tsx` whenever `Platform.OS === 'web'`). Wired into `make e2e-rn-web`. **14 cases, 14 / 14 passing:** 9 basic ops (get-miss / get-hit / has-true / has-false / invalidate / clear / stats / metrics / list / events) + 2 GetOptions (pinned-survives-eviction, priority high → normal → low under maxConcurrentDownloads=1 - both built on a `Platform.OS`-aware `createTestCache(...)` helper inside `TestRunnerScreen.tsx` that uses `MediaCache.create()` on native and `createJSBackend({ storage: new MemoryStorageAdapter() })` on web, so the same priority-queue / pinned-eviction contracts run through the JS engine on web) + 3 registry sanity (op-list non-empty, unknown op surfaces a descriptive error, factory-backend-resolution proves the `web:` factory ran by reaching the wired registry - the native bridge is **not** bundled, independently verified by `grep -c "not available on web"` returning 2 in the exported `_expo/static/js/web/index-*.js`). | - |
| ~~**No served-browser e2e for Capacitor / Ionic Web**~~ | ✅ **CLOSED (2026-04-30)** - `examples/ionic/playwright.config.ts` + `examples/ionic/e2e/web-runtime.spec.ts` drive 13 ops via `window.__mctest.runAndWait(id)` against `vite preview`, wired via `make e2e-ionic-web`. Reuses the same `testRegistry` ops Maestro drives on iOS / Android - same fixtures, same assertions, three readers (Maestro on iOS WebView, Maestro on Android WebView, Playwright on Chromium). All 13 passing on first run. | - |
| **`setupWebServiceWorker` / `isWebServiceWorkerActive` have zero direct tests** | Bridge file is tree-shaken on native, never exercised at unit level. Lazy `import('media-cache/sw-register')` could break silently on bundler-config drift. | **C7.** Add a Vitest unit suite for `js/react-native/src/__tests__/web-helpers.test.ts` (~4 cases): module loads, registration succeeds with mocked `navigator.serviceWorker`, registration failure logs and returns false, `isWebServiceWorkerActive()` reflects controller state. |
| **Capacitor Web `serviceWorker` config wiring untested** | `WebPlatformConfig.serviceWorker` is parsed and merged but no test asserts it actually triggers SW registration with the right `scriptUrl` / `scope`. | **C8.** Extend `web-integration.test.ts` (or add a sibling) with 3-4 cases covering `serviceWorker: { register: true, scriptUrl, scope }` → `navigator.serviceWorker.register` called with the right args; `serviceWorker: { register: false }` → no-op; failure path swallowed gracefully. |
| **RN Web SW + `<CachedVideo>` range serving never exercised** | The "register SW → request video → SW serves from OPFS" path is fully tested for the JS package directly (`sw-video-stream.spec.ts`, 11 Playwright cases) but not through the RN-Web `<CachedVideo>` component, which uses the `usePlayerAdapter` hook and may emit different request shapes (e.g. blob URL fallback when SW not controlling). | **C9.** Add 2-3 Playwright cases under §C5 above asserting that with SW registered, `<CachedVideo>` requests are intercepted and served from OPFS - i.e. the same end-to-end guarantee `sw-video-stream.spec.ts` proves for direct `<video>` works for the RN-Web component too. |
| **Eviction + multi-instance on RN Web / Capacitor Web** | Both targets share the JS-core eviction code paths (covered by `eviction-policy.test`), but the wiring through the hybrid wrapper's config merge has no test. | **C10.** Add 2 cases per target asserting `maxSizeBytes` enforcement under the hybrid config shape (`backends.web: createJSBackend(...)` for RN; `web: { storage, evictionPolicy }` for Capacitor). |
| **Web SW build artefacts in tester apps** | `examples/ionic/src/media-cache-sw.ts` exists but `examples/rn` has no equivalent - RN Web users today must wire a SW manually via `setupWebServiceWorker({ scriptUrl })`. Documented but untested. | **C11.** Either (a) add a tiny `examples/rn/web/media-cache-sw.ts` + Expo Web `public/` serving step + cover via §C5, or (b) document that RN Web users provide their own SW and surface that in the README quickstart. Decide before ship. |

### 21d. Why this matters for v1.0.0

- **RN Web is a documented, claimed-supported target.** README quick-start for React Native lists `react-native-web` as the web entry; `js/react-native/src/web-helpers.ts` exposes a public API; `createReactNativeCache` exposes a `web` backend slot. We must not ship a v1.0.0 where the web target is "code only, never proven end-to-end".
- **Ionic / Capacitor Web is the default dev surface.** Most Ionic apps run `vite dev` for daily development and only sync to Android/iOS for testing. Shipping with mobile-only e2e leaves the most-frequently-used dev path uncovered.
- **The fix is small and self-contained.** Both gaps are addressed by adding two Playwright specs (one per target) plus one Vitest suite for `web-helpers.ts`. No SDK code changes anticipated unless C5/C6 surface real bugs.

### 21e. Suggested ordering

**C5 and C6 are closed (2026-04-30).** The remaining items below are all soft / low-priority - the JS core covers SW lifecycle directly and the cross-platform op suites prove the hybrid wrappers round-trip events end-to-end.

1. ✅ **C5 - RN Web Playwright (closed 2026-04-30).** `examples/rn/e2e/web-runtime.spec.ts`, wired via `make e2e-rn-web`. Reuses the Detox op-id table; exposes `window.__mctest.runAndWait(id)` from `App.tsx`. **14 cases, 14 / 14 passing.**
2. ✅ **C6 - Capacitor Web Playwright (closed 2026-04-30).** `examples/ionic/e2e/web-runtime.spec.ts`, wired via `make e2e-ionic-web`. Reuses the Maestro op-id table; exposes the same `__mctest` harness. 13 cases, all passing on first run.
3. **C7 + C8** (1-2 hours): Vitest unit coverage for `web-helpers.ts` and `WebPlatformConfig.serviceWorker` wiring. Still open but low priority - the JS core covers SW registration directly via `sw-register.test.ts` and `sw.spec.ts`, and the C5 / C6 suites round-trip events end-to-end through every layer.
4. **C9 - RN Web `<CachedVideo>` SW range serving** (deferred to v1.1). The SW + `<video>` range path is fully tested for the JS core directly via `sw-video-stream.spec.ts` (11 Playwright cases). Adding the same coverage through the RN-Web `<CachedVideo>` component requires test fixtures with HLS / fMP4 manifests and is best tackled as a separate effort post-v1.0.0.
5. **C10** (1 hour): formal eviction tests under the hybrid config shape. Largely covered indirectly by the C5 / C6 pinned-eviction cases; a focused `maxSizeBytes` size-cap case stays open.
6. **C11** (decision): include a tester `media-cache-sw.ts` for RN Web or document the BYO-SW pattern. README update either way.

### 21f. Bonus: RN multi-backend init API simplified (closed 2026-04-30)

While closing C5, the multi-backend init API was reshaped so RN apps can declare per-platform backends in a **single non-conditional config** - no `Platform.OS === 'web'` branching at the call site. Three changes:

- **`BackendSpec`** in `js/core/src/react-native/factory.ts` was widened from `MediaCacheBackend` to `MediaCacheBackend | (() => MediaCacheBackend | Promise<MediaCacheBackend>)`. Factories are only invoked for the platform that matches the current runtime, so platform-specific imports inside the factory body never run on the wrong platform.
- **`createReactNativeCache`** is now `async` (backend factories may legitimately be async - `createNativeBackend()` opens the native cache before resolving).
- **`js/react-native/src/index.web.ts`** is a new web-entry stub (picked up by webpack/vite via the package's new `"browser"` field; Metro continues to honour platform-extension resolution for the same effect under Expo Web). On web, `createNativeBackend` / `NativeBackend` / `MediaCache` are throwing stubs with an actionable migration message; `createJSBackend` is re-exported from `media-cache/react-native` for one-import symmetry. **Tests:** 12 new vitest cases in `js/react-native/src/__tests__/index-web.test.ts` (imports succeed, calls throw with actionable migration text, `createJSBackend` re-export works), plus 7 new factory-function cases in `js/core/src/react-native/__tests__/factory.test.ts` (only-matching-platform invoked, async factories, falsy return rejected, errors propagated, mixed instance + factory). 70 vitest tests pass in `media-cache-react-native` (was 58); 1,343 pass in the JS core; the examples/rn `App.tsx` has been collapsed from a 40-line `Platform.OS` conditional to a 25-line declarative config.
- **GetOptions ops on web** - the two GetOptions ops in `TestRunnerScreen.tsx` (`getoptions-pinned-survives-eviction`, `getoptions-priority-ordering`) originally constructed an isolated mini-cache via `MediaCache.create({...})`, which on web throws because `MediaCache` is part of the native-bridge bundle. They were rewritten to call a `Platform.OS`-aware `createTestCache(config)` helper that uses `MediaCache.create()` on native and `createJSBackend({ storage: new MemoryStorageAdapter(), ... })` on web - so on web the same priority-queue / pinned-eviction contracts run through the JS engine and pass without ever touching the native stub. This proves cross-engine parity for `GetOptions.priority` + `GetOptions.pinned` end-to-end.
- **README RN quickstart updated** to reflect the new factory pattern: shows `await createReactNativeCache({ ios, android, web })` with `CacheApiStorageAdapter` (browser Cache API) on web, both lazy-`require()` and static-import variants documented, and call-out boxes explaining why `media-cache/web` is loaded inside the `web:` factory body (Metro / Expo Web tree-shaking + bundle isolation).

---

## Critical Gaps - Prioritized

### P0 - Bugs

| Bug | Impact | Fix |
|-----|--------|-----|
| ~~**`network-only` writes to cache (JS + C++)**~~ | ✅ **FIXED** (commit `0f11b8a`). `network-only` is now a true passthrough on both JS and C++: `strategies.ts::networkOnly()` calls `ctx.fetcher` directly and returns `{ fromCache: false }` with no `storage.write` / `metadata.set`; C++ `executeNetworkOnly()` calls `http_.execute()` directly and skips `store_.write` / `index_.set`. See §2a, §15c. | Verified by 21 C++ GTests + 23 JS Vitest strategy-lifecycle tests that assert network-call + cache-read + cache-write expectations for every strategy. |
| ~~**Strategy tests don't verify storage side-effects**~~ | ✅ **FIXED** (commit `0f11b8a`): all strategy tests now assert cache-write / no-cache-write side effects, not just network call shape. This was the hole that let the `network-only` bug ship undetected. See §2b. | 21 C++ GTests in `test_strategies.cpp` + 23 JS Vitest cases in `strategies.test.ts` - each strategy × each cache-state combination asserts `storage.write` calls (or absence thereof). |

### P0.1 - No tests at any layer for shipped features

| Gap | Impact | Recommended Action |
|-----|--------|-------------------|
| ~~**Android SDK (media-cache-android)** has zero tests~~ | ✅ DONE: 11 test files, 165 tests (78 JVM + 87 instrumented). Full lifecycle, strategies, pin/unpin, connectivity, **eviction (13 instrumented: proactive/idle/background sweep, LRU ordering, pinned survival, size reduction, inline eviction via get), MediaCacheDataSource (17 instrumented), CacheSweepWorker scheduling (8 Robolectric - closed 2026-04-26)**. | Remaining: ProgressiveBufferController integration |
| ~~**iOS SDK (MediaCacheKit)** has 1 test file (HLS rewriter only)~~ | ✅ DONE: 3 test files, 74 XCTests (21 HLS rewriter + 21 lifecycle + 13 eviction incl. inline get→evict + 10 streaming session + 9 resource loader delegate). Full MediaCache facade, strategies, pin/unpin, connectivity, eviction (LRU/LFU/Decay, proactive/idle/background sweep, pinned survival, **inline eviction on get()**). | Remaining: AVPlayer integration with real media, HLS proxy integration |
| ~~**MediaCacheDataSource (Android Exo)** partially tested~~ | ✅ DONE: JVM (15) + Instrumented (17) = 32 tests. MediaCacheDataSourceInstrumentedTest covers open/read/close with real JNI for both FULL and PROGRESSIVE prefetch, seek simulation, factory background session lifecycle, cache-hit verification, byte-for-byte match, large-file progressive window extension, TransferListener callbacks, eviction enforcement. | Remaining: ProgressiveBufferController integration with real ExoPlayer |
| ~~**CacheResourceLoaderDelegate (iOS AVPlayer)** not tested~~ | ✅ DONE: 19 XCTests (10 StreamingSessionPipeline + 9 CacheResourceLoaderDelegate). StreamingSession: full native C++ round-trip (createSession→requestRange→readBlocking), progressive/full strategies, caching, multi-session, timeout. Delegate: scheme URL, attachment, content-length, prefetch properties, resizeTee, deallocation. | Remaining: AVPlayer integration test with real media loading |
| ~~**Capacitor plugin** has zero tests~~ | ✅ DONE: **70 Vitest tests in 4 files.** `web-integration.test.ts` (23): MediaCacheWeb real integration - lifecycle, core API, streaming, eviction. `media-cache-player.test.ts` (19): MediaCachePlayerElement custom element lifecycle, create/play/pause/seek/setFullscreen, destroy, event dispatch, connectedCallback/disconnectedCallback, plugin-unavailable. **`index-proxy.test.ts` (25):** TS wrapper against a mocked `@capacitor/core.registerPlugin` - module init + plugin-ref wiring, `create` strips `resolveSignedUrl` before the bridge, `destroy` drops stored resolvers, `get` no-resolver pass-through + native empty-placeholder → null + error rethrow, per-request + config-level resolver URL swap with cacheKey forwarding, per-request overrides config-level, 403 retry (null + thrown) with fresh URL, no-retry for `cache-only` or when refreshed URL equals original, non-403 errors rethrown, Proxy pass-through of `has`/`invalidate`/`clear`/`stats`. **`plugin-ref.test.ts` (3):** singleton get/set + null default + overwrite semantics. | Remaining (**deferred, tracked as cross-SDK infra** - see §P0.1 closing note below): direct JUnit tests for `MediaCachePlugin.kt` and XCTest for `MediaCachePlugin.swift`. Scope surveyed on 2026-04-20: **Android** plugin has no `src/test/` source set yet and `media-cache-capacitor/android/build.gradle` has no `testImplementation` block (template exists in `media-cache-android/` - JUnit 4.13.2 + MockK 1.13.8 + Robolectric 4.11.1 + `org.json` 20231013); every `@PluginMethod` handler constructs `dev.mediacache.MediaCache` (JNI) directly, so useful end-to-end coverage requires a `MediaCache` factory DI refactor or `mockkConstructor(MediaCache::class)` to isolate JNI. Pure-helper coverage (`resolveAndroidConfig`, `copyAllKeys`, `mapStrategy`, event-type mapping, retry-backoff mapping, `SharedEventSub` refcount bookkeeping) is reachable without the DI refactor. **iOS** plugin ships via CocoaPods only (`MediaCacheCapacitor.podspec`) with no SPM `Package.swift` / `testTarget`; covering it needs either an SPM package alongside the podspec (dual source-file management with `MediaCacheKit`) or a `s.test_spec 'Tests'` block requiring a pod test host, plus Swift-side DI of the `MediaCache` backend. **Same gap exists at RN** (`MediaCacheModule.{kt,mm}` - see row below), so this is a hybrid-wide infra follow-up, not a Capacitor-specific hole. The `index-proxy.test.ts` layer already mirrors RN's `MediaCache.test.ts` shape (Proxy + resolver orchestration + bridge-call contract) and Maestro device E2E (§9 Test Count Summary, Capacitor row: 26 steps × Android + iOS) covers the full `@PluginMethod` surface end-to-end on real devices. |
| ~~**Flutter plugin** has zero tests~~ | ✅ DONE: 43 Dart MethodChannel tests (`media_cache_channel_test.dart`): lifecycle (init, error, dispose, idempotent), core API (get, null, has, invalidate, invalidateByTag, clear, pin/unpin, stats, metrics, resetMetrics, listAll, sync, markActive, cancelAllDownloads, 3× runSweep, listChunks, setEvictionGranularity), streaming (createSession, readBlocking, empty range, getTotalSize, bufferedRanges, destroySession), retry-config JSON serialisation, type serialization (eviction string, EvictionPolicyWithConfig, sweep/decay flags, videoChunking, disposed throws). **Plus 66 `integration_test` device tests on Android + iOS** across 3 files (`media_cache_test.dart` 59, `plugins_test.dart` 4, `eviction_policy_test.dart` 3) covering the full native channel round-trip including retry, custom plugins, and custom eviction policies (see Test Count Summary, Flutter row). Flutter Web is **not supported** - the `MediaCacheWeb` / `dart:js_interop` shim was removed; see the "Flutter Web not supported" note in §Layer Map. | Remaining: widget tests for `CachedVideoPlayer`. |
| ~~**React Native module** has zero tests~~ | ✅ DONE: Bridge wrapper unit tests (9 in `js/react-native/src/__tests__/MediaCache.test.ts` - `serializeConfig` round-trips incl. retry config, plugin shorthand, basic wrapper sanity) + 153 RN-JS-layer Vitest tests under `js/core/src/react-native/__tests__/` (backend-store 41, factory 9, factory-integration 12, js-backend-integration 22, platform-storage 12, memory-pressure 8, use-cached-entry 7, context 5, rn-hooks 14, rn-state-adapters 15, react-hooks-extended 18 - counted in §L2 JS core row, not the §RN row, since they live in the JS package). **Plus 58 Detox device tests on Android + iOS** covering the full native-bridge round-trip incl. 4 retry cases, 4 plugin cases, 3 custom-policy cases, 4 state-sync cases (see Test Count Summary, RN row). | Remaining (**deferred, tracked as cross-SDK infra** - see §P0.1 closing note below): direct JUnit tests for `MediaCacheModule.kt` and XCTest for `MediaCacheModule.mm`. The `@ReactMethod` / `RCT_EXTERN_METHOD` handler bodies are today covered **only** by Detox device E2E - symmetric shape to the Capacitor plugin gap in the row above. Requires the same flavour of work: factory DI so the `MediaCache` JNI constructor can be mocked, JUnit/MockK scaffolding on Android (infra template exists in `media-cache-android/`), XCTest scaffolding on iOS. Tracked alongside Capacitor as one cross-SDK infra follow-up. |

> **§P0.1 closing note - hybrid-SDK direct native-plugin unit tests (deferred).** The "Remaining" columns on the Capacitor and React Native rows above both call out the same missing layer: direct JUnit tests for `MediaCachePlugin.kt` / `MediaCacheModule.kt` and XCTest for `MediaCachePlugin.swift` / `MediaCacheModule.mm`. After a 2026-04-20 scope pass we **explicitly deferred** this work. The rationale:
>
> - **The handler bodies instantiate the JNI-backed `MediaCache` directly** in every `@PluginMethod` / `@ReactMethod`, so meaningful coverage requires either a factory-DI refactor on both SDKs (invasive, touches production code) or `mockkConstructor(MediaCache::class)` and Swift-equivalent trickery (fragile, high-maintenance). No hybrid SDK has built this yet, including RN - so this is **a cross-SDK infra project, not a Capacitor-specific gap**.
> - **Android** needs a new `src/test/` source set + `testImplementation` block on `media-cache-capacitor/android/build.gradle` (template: `media-cache-android/build.gradle` - JUnit 4.13.2 + MockK 1.13.8 + Robolectric 4.11.1 + `org.json`). The RN equivalent (`media-cache-react-native/android/`) is in the same position.
> - **iOS** for Capacitor ships via CocoaPods only and has no SPM `Package.swift` / `testTarget`; adding one means either dual-build coexistence with the podspec or a `s.test_spec 'Tests'` block that needs a pod test host. RN iOS is analogous.
> - **The device-level coverage already exists** and is green today: Detox drives 58 RN tests on Android + iOS; Maestro drives 55 Capacitor flows on Android + iOS (§Test Count Summary rows). Every `@PluginMethod` / `@ReactMethod` handler is therefore exercised end-to-end through the real Capacitor `PluginCall` / RCT bridge, against the real JNI / `MediaCacheKit` backend, against real native C++ core, on real simulators/emulators. JUnit/XCTest at the plugin layer would add isolation value (faster iteration, argument-parsing fuzz) but not new production-surface coverage.
> - **The highest-leverage unit-testable surface at the hybrid layer has already landed:** TS/Dart wrappers against mocked native bridges - RN's `MediaCache.test.ts` (9), Capacitor's `index-proxy.test.ts` (25) + `plugin-ref.test.ts` (3), Flutter's `media_cache_channel_test.dart` (43). Argument serialisation, resolver orchestration, null-placeholder handling, 403 retry, and bridge-contract shape are all covered there without needing the JNI-mock infra.
>
> **Revisit trigger.** Pick this back up when (a) a bug is landing at the plugin-handler layer that slips past both hybrid-wrapper unit tests and device E2E, or (b) a CI budget is established for per-SDK JVM/XCTest on every PR. Until one of those is true, the ROI is lower than continuing to expand device-E2E scenarios or tightening existing wrapper coverage.

### P0.5a - Video Storage Architecture (three disconnected chunk systems)

| Gap | Impact | Recommended Action |
|-----|--------|-------------------|
| ~~**RangeStore ↔ MetadataStore not connected**~~ | ✅ FIXED: JS `_registerVideoChunk` + `onRangeWritten` + `onChunkEvict` → `deleteRange` | 13 tests in `video-chunk-eviction.test.ts`, 8 C++ tests in `test_video_chunk_eviction.cpp` |
| ~~**SW cannot serve RangeStore video**~~ | ✅ FIXED: SW stream-while-cache writes flat OPFS files + `.meta` sidecar with range tracking | 11 Playwright tests in `sw-video-stream.spec.ts` |
| ~~**Chunk-level eviction never tested end-to-end with real video**~~ | ✅ FIXED: integration tests cover range write → chunk registration → eviction | JS + C++ tests |
| ~~**Video entry appears as 0-byte in cache list**~~ | ✅ FIXED: `aggregateParent` connected to RangeStore byte counts | Tested in `video-chunk-eviction.test.ts` |

### P0.5b - Index & State Sync (untested critical infrastructure)

| Gap | Impact | Recommended Action |
|-----|--------|-------------------|
| ~~**IndexStorageAdapter implementations untested**~~ | ✅ FIXED: tested in `metadata-store.test.ts` | `MemoryIndexStorage` + `StorageBackedIndexStorage` roundtrips |
| ~~**`indexStorage` config option untested**~~ | ✅ FIXED: `index-storage-config.test.ts` (5 cases) | `MemoryIndexStorage` wiring, metadata round-trip, separate indexes, `StorageBackedIndexStorage` delegation, default implicit |
| ~~**No dedicated JS MetadataStore test file**~~ | ✅ FIXED: 69 tests in `metadata-store.test.ts` | CRUD, persist/load, namespace isolation, legacy migration, corrupt JSON, chunk helpers, eviction candidates |
| ~~**RN state sync pipeline untested end-to-end**~~ | ✅ DONE: Detox `state-sync-redux`, `state-sync-zustand`, `state-sync-mobx`, `state-sync-entries` exercise the full C++ → JNI/ObjC → NativeEventEmitter → `createBackendCacheStore` → Redux/Zustand/MobX round-trip using a real `NativeBackend`. | - |
| ~~**RN Redux/Zustand adapter missing**~~ | ✅ DONE: `createReduxBinding` / `createZustandSlice` / `createMobxBinding` / `mediaCacheReducer` / `REDUX_ACTION_TYPES` re-exported from `media-cache/react-native`. Covered by 15 new cases in `rn-state-adapters.test` driving `createBackendCacheStore(backend)` with native-shaped events plus 3 Detox flows on real native. | - |
| ~~**Event ordering / loss under load (RN)**~~ | ✅ FIXED: Detox `event-stress-consistency` bursts 120 mixed ops (30 downloads + 90 hits) and proves: no key dropped from `downloadStarted`/`downloadCompleted`/`cacheHit` streams, uniform per-key counts (asymmetric ⇒ drop), `started < completed < firstHit` per key, `BackendCacheStore` snapshot ≡ `backend.listAll()`, `snapshot.metrics.totalRequests` ≡ `backend.metrics().totalRequests`. Uncovered a separate native-bridge fan-out multiplier (see §P1.5f) which the test is deliberately robust to. | - |
| ~~**RN hook coverage**~~ | ✅ FIXED: 14 tests in `rn-hooks.test.ts` | `useCachedVideo`, `useBackendEvents`, `usePlayerAdapter` with mock backend |

### P1 - Partial coverage / important missing paths

| Gap | Impact | Recommended Action |
|-----|--------|-------------------|
| ~~**Multi-instance MediaCache isolation not tested**~~ | ✅ FIXED: `multi-instance.test.ts` (9 cases) tests two `MediaCache({ name })` verifying `has`/`list`/`stats`/`delete`/`clear`/`pin`/`sync`/`events` isolation. SW routing: 27 unit + 10 integration + 8 e2e. | All layers covered |
| ~~**C++ multi-instance / basePath isolation not tested**~~ | ✅ FIXED: `BasePathIsolation.TwoInstancesWithDifferentBasePaths` in `test_media_cache.cpp` | Two `MediaCache` with different `basePath` → data isolated, `clear()` independent |
| ~~**No dedicated creation/config validation tests**~~ | ✅ FIXED: 11 config validation tests in `media-cache.test.ts` - minimal config, all strategy types, eviction shorthands, concurrency, credentials, includeQueryString, custom headers, per-request header merge, debug, defaultTTL, ignoreServerHeaders, isServiceWorkerControlled, double-destroy | |
| ~~**SW handler has no unit tests**~~ | ✅ FIXED: 41 tests in `sw-handler.test.ts` + 10 in `sw-multi-instance.test.ts` | `parseRangeHeader`, `buildRangeResponse`, `keyToUrl`/`urlToKey`, `keyToFilename`/`filenameToKey`, `parseInstanceTag` (10), `appendInstanceTag` (7), multi-instance handler routing (10) |
| ~~**SW video streaming (no-MSE path) not implemented**~~ | ✅ FIXED: stream-while-cache in SW handler, 11 Playwright tests | `handleVideoRequest` serves cached ranges as 206, tees network fetches to OPFS |
| ~~**React useCachedVideo / useVideoStream not tested**~~ | ✅ FIXED: tested in `react-hooks-extended.test.tsx` | `useCachedVideo` error/cancel, `CachedVideo` component render |
| ~~**React CachedImage / CachedVideo components not tested**~~ | ✅ FIXED: tested in `react-hooks-extended.test.tsx` | `CachedImage` fallback+render, `CachedVideo` fallback+render, `CacheBufferBar` |
| ~~**Solid bindings not tested**~~ | ✅ FIXED: `solid-bindings.test.ts` (11 unit tests) + `solid-e2e.spec.ts` (12 Playwright e2e - real browser: createCachedMedia, createCachedUri, createCachedVideo, createCacheState, CachedImage component, reactivity, cache hit) | Full coverage: unit + browser e2e |
| ~~**RN storage adapters (BlobUtil, RNFS, Expo) not tested**~~ | ✅ DONE: 30 tests in `storage-adapters.test.ts` - BlobUtil (12), RNFS (10), Expo (8). All StorageAdapter contract methods with mocked native modules. | Remaining: integration tests on real devices |
| ~~**ETag revalidation in JS strategies.ts** not directly tested~~ | ✅ FIXED: 19 tests in `etag-revalidation.test.ts` + 10 Playwright e2e in `sw-etag-revalidation.spec.ts` | Conditional headers, 304 handling, TTL refresh, SWR background revalidation |
| ~~**JS cache sync events**~~ not tested | ✅ FIXED: `cache-sync-events.test.ts` (10 cases) mirrors C++ coverage | Clean, orphaned entry/files, mixed, empty, removeOrphanedFiles, metadata cleanup, internal key skip, timestamp |
| ~~**HLS/DASH e2e** not tested~~ | ✅ **FIXED**: 13 Playwright tests in `hls-dash-integration.spec.ts` (7 HLS + 6 DASH) against a mock HLS/DASH CDN baked into the e2e Vite plugin. Exercises `parseHlsManifest` + `createHlsSession` + `createHlsCacheLoader` (manifest/segment/key round-trip, 2nd-load cache hit, abort contract) and `parseDashMpd` + `createDashSession` + `attachDashCacheInterceptor` (response-side cache write, request-side blob-URL rewrite, detach revokes blobs). | - |

### P1.5a - Authentication, Cookies & Headers (see §15b)

| Gap | Impact | Recommended Action |
|-----|--------|-------------------|
| ~~**No `credentials` option on `MediaCache` or `CacheRequestOptions`**~~ | ✅ FIXED: `credentials?: RequestCredentials` on `MediaCacheConfig` + `CacheRequestOptions` + `VideoSessionConfig` + `StreamingCacheConfig` | Wired through `strategies.ts`, `range-fetch.ts`, `streaming-cache.ts`, `mse-session.ts`; 11 tests in `credentials-headers.test.ts` |
| ~~**`config.headers` not forwarded to video streaming fetcher**~~ | ✅ FIXED: `config.headers` forwarded into range-fetch and streaming-cache | All fetch paths include configured headers |
| ~~**No auth e2e tests**~~ | ✅ FIXED: 10 Playwright tests in `sw-auth.spec.ts` | Bearer + Cookie scenarios, per-request overrides, network-only with auth |
| ~~**`includeHeaders` not tested with `Authorization`**~~ | ✅ FIXED: 3 integration tests in `cache-key.test` - different tokens → separate entries, same token → cache hit, no `includeHeaders` → shared entry | |
| **No deny-list for SW URL patterns** | Can't say "cache everything except /api/auth/*" - only allow-list | Add `excludePatterns` to `SWHandlerConfig` |

### P1.5b - Generic Data Caching gaps (see §15c)

| Gap | Impact | Recommended Action |
|-----|--------|-------------------|
| ~~**`network-only` still writes to cache**~~ | ✅ FIXED - `network-only` is now a true passthrough with no cache writes | Fixed in commit `0f11b8a` |
| ~~**Content-Type lost in Cache API adapter + SW generic serving**~~ | ✅ FIXED - `StorageWriteOptions.contentType` threaded through all adapters; SW `serveFromGenericStorage` reads `readContentType()` and falls back to `application/octet-stream`. See §15c. | 15 unit tests in `content-type.test.ts` |
| ~~**No direct response body API**~~ | ✅ FIXED - `CachedMedia` exposes `.data()`, `.text()`, `.json()` (lazy, zero-copy; pre-seeded on fresh download + cache hit). No blob-URL round-trip needed. See §15c. | `types.ts:328-333`; 6 unit + 10 Playwright e2e tests (`content-type.test`, `body-methods.spec`) |
| ~~**No generic data caching tests**~~ | ✅ FIXED: 17 tests in `generic-data-caching.test.ts` | JSON/text round-trip, `put()` for ArrayBuffer, strategy overrides, tags + TTL |

### P1.5c - Performance Testing (see §15d)

| Gap | Impact | Recommended Action |
|-----|--------|-------------------|
| ~~**No performance benchmarks at any layer**~~ | ✅ FIXED: Vitest bench (7 benchmarks) + Playwright perf comparison (17 tests) | `perf.bench.ts` + `perf-comparison.spec.ts` |
| ~~**JS `metrics()` never populates latency/byte fields**~~ | ✅ FIXED: `performance.now()` instrumentation in `strategies.ts` | `totalBytesDownloaded`, `totalBytesServedFromCache`, `avgCacheLatencyMs`, `avgNetworkLatencyMs`; 12 tests in `metrics.test.ts` |
| ~~**No storage backend comparison**~~ | ✅ FIXED: Playwright perf tests compare Cache API, OPFS, IndexedDB at 4KB/64KB/512KB | SW + Cache API ≈ native fetch; IDB competitive; OPFS slightly slower |
| ~~**No SW overhead measurement**~~ | ✅ FIXED: Playwright perf test measures SW interception overhead | ~0.3-0.5ms blob overhead for no-SW paths |
| ~~**No blob URL overhead measurement**~~ | ✅ FIXED: isolated blob URL overhead test in `perf-comparison.spec.ts` | Measures create + revoke cycle |

### P1.5d - Video Prefetch terminology & wiring (see §7c)

| Gap | Impact | Recommended Action |
|-----|--------|-------------------|
| ~~**No "prefetch N seconds" API**~~ | ✅ FIXED (JS + native): JS `prefetchSeconds` added to `VideoSessionConfig` + `VideoPrefetchConfig` (cache-level default), resolves to bytes via first track's `duration/timescale` after an initial probe chunk; exported `resolveSecondsToBytes()` for reuse - 16 cases in `prefetch-seconds.test.ts`. Native parity: C++ `VideoPrefetchDefaults.prefetchSeconds` + `mediacache::resolvePrefetchSecondsToBytes()` helper, C API `mc_config_t.prefetch_seconds` + `mc_session_prefetch_seconds()`, Flutter FFI `McConfig.prefetchSeconds`; 9 GTest cases in `test_prefetch_seconds.cpp`. |
| ~~**`prefetchWindowMs` not forwarded to MSE**~~ | ✅ FIXED: `bufferAheadMs` wired from `MediaCacheConfig.videoPrefetch` through MSE session + RN adapter | Progressive mode uses `bufferAheadMs` to calculate download window; `getWindowBytes()` converts ms → bytes via track metadata |
| ~~**C++ `AdaptivePrefetchStrategy` is dead code**~~ | ✅ REMOVED (2026-04-10): deleted `adaptive_prefetch.h/.cpp` from `libmediacache`, `MediaCacheKit`, and `media-cache-react-native/ios/vendor`; removed from both `CMakeLists.txt` file lists. Shipped behavior uses `StreamingSession` + `resolvePrefetchSecondsToBytes` + `mc_session_prefetch_seconds` - the adaptive class duplicated those ideas but had zero runtime instantiations. | Done |
| ~~**No cache-level video prefetch default**~~ | ✅ FIXED: `videoPrefetch?: VideoPrefetchConfig` on `MediaCacheConfig` (JS) + `VideoPrefetchDefaults` on `MediaCacheConfig` (C++) | `prefetchBytes`, `bufferAheadMs`, `downloadMode` with cache→session resolution chain on both sides |
| ~~**JS has no `downloadMode` (progressive vs full)**~~ | ✅ FIXED: `downloadMode: "progressive" \| "full"` on `VideoSessionConfig` | `progressive` = bandwidth-minimizing windowed fetch around playhead; `full` = sequential background download, both allow immediate streaming |
| ~~**Buffer-ahead values inconsistent across layers**~~ | ✅ FIXED: `bufferAheadMs` wired from `MediaCacheConfig.videoPrefetch` through MSE session + RN adapter | Default remains 10s; configurable at cache level |

### P1.5f - Native bridge event fan-out multiplier (RN + Capacitor, Android + iOS)

| Gap | Impact | Recommended Action |
|-----|--------|--------------------|
| ~~**`backend.on(event, cb)` fires `cb` once per JS subscriber to the same event type**~~ | ✅ FIXED on **all four native bridges** (RN Android + RN iOS + Capacitor Android + Capacitor iOS) by reference-counting a single C++-level subscription per `(instanceId, eventType)` (RN) / `(cacheId, eventType)` (Capacitor) pair. First JS `on()` call for a pair installs one `cache->on(...)` / `NativeBridge.onEvent(...)` callback; subsequent `on()` calls for the same pair just bump the refcount and share it. `removeListener` decrements and tears down the C++ callback only when the last JS subscriber for that pair unsubscribes. **RN Android**: `sharedSubs: Map<instanceId, Map<eventType, SharedEventSub{nativeId, refCount}>>` + `listenerTypeMap: Map<instanceId, Map<listenerId, eventType>>` in `MediaCacheModule.kt`, with a narrow race path that drops a losing-thread's fresh native sub if another thread raced to install first. **RN iOS**: equivalent `g_sharedSubs: unordered_map<int, unordered_map<int, SharedEventSub>>` + `g_listenerToSub: unordered_map<int, pair<int,int>>` in `MediaCacheModule.mm`, with unsubs invoked outside the lock to avoid holding it across C++ teardown. **Capacitor Android**: mirrors RN Android in `media-cache-capacitor/android/.../MediaCachePlugin.kt` (keys are `String` cacheIds/listenerIds); crucial because Capacitor's `notifyListeners("MediaCacheEvent", ...)` broadcasts to every JS handler registered via `addListener('MediaCacheEvent', ...)`, so a K-subscriber fan-out would also compound by every global addListener handler. **Capacitor iOS**: mirrors RN iOS in `MediaCachePlugin.swift` (`sharedSubs: [String: [EventType: SharedEventSub]]` + `listenerTypeMap: [String: (cacheId, eventType)]`, `NSLock`-guarded, `cancel()` invoked outside the lock). Verified by: Detox `event-stress-consistency` (RN, 120-op mixed burst, 18 active subscribers, asserts **exact** counts), Maestro `43-event-stress-consistency.yaml` (Ionic, 60-op mixed burst with `M=3` duplicate `plugin.on()` subs per event type - without the fix event counts would be 3× expected), and JS-core `event-stress-consistency.test.ts` (parity guard - exact per-subscriber counts across M parallel subscribers on mixed burst). | - |

### P1.5g - Event vs. work deduplication semantics (JS ↔ native parity)

**Target semantics:** Deduplicate **work** (HTTP fetch, disk I/O), do **not** deduplicate **observability** (events, metrics). K concurrent `get(url)` calls for the same key must produce K `mediaRequested` + K `cacheHit`/`cacheMiss` (per-caller observability) but only 1 `downloadStarted` + 1 `downloadCompleted` + 1 `cacheStored` (per-work observability) and only 1 actual network + disk operation. Rationale: if a consumer's app accidentally triggers the same `get()` 3× because of an upstream bug, the cache must not hide that by collapsing the event stream. The cache's job is to optimise the work, not to rewrite the caller's history. See README §"Request Deduplication - and why events are not deduplicated".

**Status:** ✅ **fully verified end-to-end** as of Apr 2026 - JS core, native C++, and all hybrid framework bridges (RN, Flutter, Ionic) pass `§P1.5g: K parallel gets on SAME cold URL` on the latest `make e2e-android` and `make e2e-ios` runs (8/8 suites green: native-android, rn-android, flutter-android, ionic-android, native-ios, rn-ios, flutter-ios, ionic-ios). Getting all 8 suites to actually exercise the contract required threading fixes in most hybrid bridges - the refcounted shared subscriptions fix from §P1.5f was necessary but not sufficient; parallel `get()` calls were being silently serialised at the platform→C++ hop.
- **Native C++** - `StrategyEngine::fetchAndStore` now runs a `std::shared_future`-backed leader gate per key (`strategy_engine.cpp`). The leader performs the single HTTP fetch, single storage write, and emits `DownloadStarted` / `DownloadCompleted` / `CacheStored` once. Subscribers block on the shared future and return the same `GetResult`. Per-caller events (`MediaRequested`, `CacheHit`, `CacheMiss`) are emitted in the per-caller `get()` / `executeCacheFirst()` frame outside the gate. Covered by `libmediacache/tests/test_concurrent_gets.cpp` (cold-key K callers → 1 fetch + K `MediaRequested`/`CacheMiss`; warm-key K callers → K `MediaRequested`/`CacheHit`, no extra work).
- **JS core** - `MediaCache.get` emits `mediaRequested` synchronously before entering the strategy path (`media-cache.ts`). `resolveWithStrategy` runs per-caller for the cache-read / hit-miss decision. Only `fetchAndStore` - the fetch+store body - is routed through `DownloadQueue.enqueue` for coalescing (`strategies.ts`). K concurrent gets on a warm key emit K `cacheHit`. K concurrent gets on a cold key emit K `cacheMiss` + 1 `downloadStarted` / `downloadCompleted` / `cacheStored` (one fetcher call). Covered by `js/core/src/__tests__/event-stress-consistency.test.ts` - the dedicated "§P1.5g: K cold parallel gets" test gates the fetcher with a promise to prove fan-in, and the main stress test's Phase 2 now re-gets in parallel (previously serialised as a workaround, now reverted).
- **Framework bridges** - event fan-out is already 1:1 from §P1.5f, **but** the platform→C++ dispatch model of each bridge had to be audited (and fixed in most cases) for followers to actually reach the leader gate concurrently. See "Hybrid-bridge concurrency fixes" below.

**Historical - asymmetric before the alignment (retained for context):**

| Event / side-effect | K concurrent `get()` - JS (current) | K concurrent `get()` - native C++ (current) | Target | Correct? |
|---|---|---|---|---|
| `mediaRequested` | 1 (queue coalesces `execute`) | K (emitted at top of `StrategyEngine::get`) | K | native ✓, JS ✗ |
| `cacheHit` | 1 | K (emitted in `executeCacheFirst` etc) | K | native ✓, JS ✗ |
| `cacheMiss` | 1 | K | K | native ✓, JS ✗ |
| Storage read (cache-hit) | 1 (queue dedup) | K (per-caller) | 1 | JS ✓, native ✗ (wasteful, but correct event count) |
| HTTP fetch (cache-miss) | 1 (queue dedup) | 1 (`DownloadManager` in-flight dedup in `download_manager.cpp:353–368`) | 1 | both ✓ |
| `downloadStarted` | 1 | K (emitted in per-caller `fetchAndStore` stack frame at `strategy_engine.cpp:490`) | 1 | both ✗ (JS coincidentally gets the right count via different mechanism; native is misleading - says 3 fetches when only 1 occurred) |
| `downloadCompleted` | 1 | K (line 588) | 1 | both ✗ (same shape as above) |
| `downloadFailed` | 1 | K (line 546) | 1 | both ✗ |
| `cacheStored` | 1 (single `execute` writes once) | K callers each `store_.writeRange` same bytes (idempotent but wasteful); K events emitted at `strategy_engine.cpp:648` | 1 | JS ✓ (single write), native ✗ (K redundant writes) |
| Derived metrics (`totalRequests`, `cacheHits`, `cacheMisses`) | 1 (driven by events, inherits queue dedup) | K (driven by events, `metrics_collector.cpp:17–29`) | K | native ✓, JS ✗ |
| `bytesDownloaded` metric | 1 download's worth | K downloads' worth (aggregated per-caller `DownloadCompleted`) | 1 download's worth | JS ✓, native ✗ (inflated) |

**Implementation summary (landed):**

| Layer | Change | Code |
|-------|--------|------|
| Native C++ | `StrategyEngine::fetchAndStore` split into a shared-future leader gate + `fetchAndStoreLeader` body. One HTTP fetch + one `store_.writeRange` + one `DownloadStarted`/`Completed`/`CacheStored` emission per key; subscribers block on the shared future. | `libmediacache/include/mediacache/strategy_engine.h`, `libmediacache/src/strategy_engine.cpp`, mirrored into `MediaCacheKit/…` and `media-cache-react-native/ios/vendor/…` via `scripts/sync_libmediacache.sh`. |
| Native C++ tests | `test_concurrent_gets.cpp` added: `ColdKey_KCallersShareOneFetchAndStore` (K=8 blocked fetchers → 1 HTTP + K `MediaRequested`/`CacheMiss` + 1 `DownloadStarted`/`Completed`/`CacheStored`); `WarmKey_KCallersAllHitCacheNoExtraWork` (K=8 → K `MediaRequested`/`CacheHit`, zero additional fetches). Uses a custom `BlockingHttp` gate to fan subscribers in deterministically. | `libmediacache/tests/test_concurrent_gets.cpp`, `libmediacache/CMakeLists.txt`. |
| JS core | `MediaCache.get` now emits `mediaRequested` synchronously before entering the strategy. The `queue.enqueue` call was pulled down into `strategies.ts::fetchAndStore`: only the fetch-and-store body is coalesced; `resolveWithStrategy`, cache reads, and `cacheHit`/`cacheMiss` emission run per-caller. Queue handle is surfaced back via `StrategyContext.onQueueHandle` so the outer `Handle.cancel` / `setPriority` still forward to the queue's subscriber-aware cancel. | `js/core/src/media-cache.ts`, `js/core/src/strategies.ts`. |
| JS core tests | `event-stress-consistency.test.ts` Phase 2 reverted to parallel `Promise.all(…)` (no more serialised workaround) and asserts `N*(K-1)` `cacheHit` events for N=30 keys × K-1=3 parallel re-gets. New `§P1.5g: K cold parallel gets` test gates the fetcher with a manual promise to force K-in-flight fan-in, asserts K `mediaRequested` + K `cacheMiss` + exactly 1 `downloadStarted` / `downloadCompleted` / `cacheStored` + 1 fetcher call. `queue.test.ts::reports active and queued counts` now awaits a 20 ms flush because queue enqueuing is deferred behind the per-caller strategy microtask (pre-existing assertion preserved). | `js/core/src/__tests__/event-stress-consistency.test.ts`, `js/core/src/__tests__/queue.test.ts`. |
| Hybrid-bridge concurrency fixes | The e2e `event-cold-fanin` flow exposed that every hybrid bridge except Ionic/Capacitor was accidentally serialising the platform→C++ hop, so followers observed `cacheHit` after the leader populated the cache (`cacheMiss=1, cacheHit=4` instead of `cacheMiss=5, cacheHit=0`). Four parallel fixes landed; all now produce the canonical `K mediaRequested / K cacheMiss / 1 downloadStarted / 1 downloadCompleted / 1 cacheStored / 1 HTTP` shape. **(a) Flutter Android** - `FlutterMediaCachePlugin.handleGet` now dispatches the blocking `NativeBridge.get` onto a background `ExecutorService` and posts results back via `Handler(mainLooper)`. Flutter `MethodChannel` delivers `onMethodCall` sequentially on the platform thread, which was serialising K "parallel" Dart calls. **(b) Flutter iOS** - same root cause (MethodChannel delivers on `dispatch_get_main_queue`); `handleGet:` now dispatches to a concurrent `dispatch_queue_t workQueue` created lazily in `init` and posts back to main for `FlutterResult`. **(c) RN iOS** - added a dedicated concurrent `MCGetQueue` (`DISPATCH_QUEUE_CONCURRENT`) used exclusively by `get:`; the existing `MCBackgroundQueue` stays serial for create/destroy/listener registration because that path has ordering requirements. `on:` now registers the C++ callback synchronously on the RN per-module method queue (no `dispatch_async`) so followers can't race past a not-yet-live native listener - this fixes a secondary race introduced by the split. **(d) RN Android** - mirror fix for `MediaCacheModule.on()`: removed the `executor.execute { … }` wrapper so `NativeBridge.onEvent` registration runs synchronously on the RN modules queue thread before any subsequent concurrent `get()` (which still runs on the same `executor`) can emit `mediaRequested` / `cacheMiss`. Capacitor iOS (`DispatchQueue.global(qos: .userInitiated).async`) and Capacitor Android already ran each method on a fresh background thread and needed no changes. | `media_cache/android/src/main/kotlin/dev/mediacache/flutter/FlutterMediaCachePlugin.kt`, `media_cache/ios/media_cache/Sources/media_cache/FlutterMediaCachePlugin.mm`, `media-cache-react-native/ios/MediaCacheModule.mm`, `media-cache-react-native/android/src/main/java/dev/mediacache/reactnative/MediaCacheModule.kt`. |
| Ionic e2e fetch → CapacitorHttp | The Ionic `event-cold-fanin` flow's `/_counts/reset` + `/_counts?url=…` calls were failing with `"failed to fetch"` on Android. Capacitor runs the WebView on `https://localhost` (via `androidScheme: 'https'`) so `fetch()` to the test server (`http://10.0.2.2:4567`) was blocked by Mixed Content policy, and the `POST` was additionally blocked by CORS preflight since the test server only allows `GET, OPTIONS`. Switched both calls to `CapacitorHttp.request({ url, method })` which performs the request natively and bypasses both restrictions. The same code runs unmodified on Ionic iOS (ATS exception for the test server is already configured). | `examples/ionic/src/pages/TestRunnerPage.tsx`. |
| Framework e2e - cold fan-in | New `event-cold-fanin` op/test added to each framework + native SDK. Fires K=5 parallel `get(url)` calls on the same cold URL and asserts K `mediaRequested` + K `cacheMiss` + 1 `downloadStarted`/`downloadCompleted`/`cacheStored` + exactly 1 HTTP request at the consumer side. The test server exposes `GET /_counts?url=<u>` + `POST /_counts/reset` for fetch-count verification and honours a `__delay_ms=N` query param to park the leader's HTTP response long enough for the K-1 followers to subscribe to the shared in-flight promise. MediaCacheKit / media-cache-android use their in-process test servers (TestHTTPServer per-response delay / MockWebServer `setBodyDelay`) to achieve the same fan-in determinism without the shared Node server. | `test-server/index.js`, `examples/rn/src/screens/TestRunnerScreen.tsx` + `examples/rn/e2e/cache-integration.test.ts`, `examples/ionic/src/pages/TestRunnerPage.tsx` + `examples/ionic/.maestro/44-event-cold-fanin.yaml`, `examples/flutter/integration_test/media_cache_test.dart`, `MediaCacheKit/Tests/MediaCacheKitTests/MediaCacheTests.swift`, `media-cache-android/src/androidTest/java/dev/mediacache/MediaCacheInstrumentedTest.kt`. |
| RN bridge `BackendEventType` | Extended to include `mediaRequested` and `cacheStored` (was `downloadStarted`/`downloadCompleted`/`cacheHit`/`cacheMiss`/… only) so the §P1.5g cold-fan-in test can assert on per-work vs per-caller events at the JS bridge surface. Native event emission was already complete - this is purely surfacing. | `js/core/src/react-native/backend.ts`, `.../js-backend.ts`, `.../backend-store.ts`, `js/react-native/src/native-backend.ts`. |
| E2E build-log noise | `make e2e-android` / `make e2e-ios` used to emit thousands of lines of Gradle / CocoaPods / xcodebuild output inline, making test failures hard to find. Introduced `scripts/quiet-build.sh`: wraps a command, redirects all output to `.build-logs/<label>.log`, prints a compact `→ <label> (log: …)` / `✓ <label> (<secs>s)` status on stdout, and dumps the last 200 lines only on failure. Wired into every e2e Makefile target (`native-android-gradle`, `rn-android-build`, `rn-ios-pod-install`, `rn-ios-build`, `ionic-android-assemble`, `ionic-android-install`, `ionic-ios-build`, `native-ios-swift-resolve`). `.gitignore` updated to exclude `.build-logs/`. Test execution output (Detox, Jest, Flutter integration_test, Maestro, swift test) stays live so test-level failures remain visible. | `Makefile`, `scripts/quiet-build.sh`, `.gitignore`. |

### P1.5e - Mobile e2e harness reliability (Detox / Maestro)

**Status:** ✅ **done** (commit `23ce27d`). Both RN Detox and Ionic Maestro now dispatch ops via per-app deep-link URL schemes - `mctestrn://run/<op-id>` (RN, handled by `Linking` in `App.tsx` → `testRegistry.run`) and `mctest://run/<op-id>` (Capacitor, handled by `App.appUrlOpen` in `App.tsx` → `testRegistry.run`). Distinct schemes avoid Android's intent-chooser when both test apps are installed on the same emulator. Maestro: `- openLink: "mctest://run/<id>"` + `extendedWaitUntil: visible: "RESULT OK"`; Detox: single `tapAndWaitForResult(opId)` helper issues `device.openURL({ url })` and polls `testID="result"` for the JSON payload. The button grid is intentionally retained for manual debugging - automation no longer touches it.

**Outcome:** eliminated scroll timeouts on narrow screens (row-wrap), label-substring collisions (`SIGNED URL:` vs `SIGNEDURL:`), and WebView / RN tap-didn't-land races. Every Maestro YAML is now ~3 lines; every Detox test is one helper call. Flutter `integration_test` keeps direct plugin-method invocation (already fast + reliable, no harness change needed).

| Gap | Impact | Action taken |
|-----|--------|--------------|
| ~~**RN + Ionic e2e drive ops via UI button taps**~~ | ✅ FIXED: Flutter `integration_test` calls plugin methods directly. RN Detox + Ionic Maestro previously scrolled a button grid + matched labels by substring + tapped - surfaced recurrent flakes orthogonal to the cache (`scrollUntilVisible` timeouts, label-substring collisions, tap-didn't-land races, 30–40s dead-time per timeout). Example historical flake: `34-signed-url-cache-hit` passed on Ionic-Android (5s) but flaked on Ionic-iOS in one 42-flow parallel shard (40s); now runs deterministically via deep-link. | Registered `mctestrn://` (RN `Info.plist` + `AndroidManifest.xml`) and `mctest://` (Capacitor `capacitor.config.ts`) schemes. `App.tsx` `Linking` / `App.appUrlOpen` handlers route `run/<op-id>` to the existing `ops`/`testRegistry` table (single source of truth - buttons and deep-links share it) and write `{ ok, data?, error?, _opId }` to the existing `testID="result"` / `data-testid="result"` element. `tapAndWaitForResult` helper rewritten around deep-link dispatch. 42 Maestro YAMLs regenerated from template. See `examples/rn/e2e/cache-integration.test.ts`, `examples/ionic/.maestro/*.yaml`, `examples/ionic/src/App.tsx`, `examples/rn/src/App.tsx`. |

### P2 - SDK feature parity issues

| Issue | Details |
|-------|---------|
| ~~**Capacitor iOS `cancelAllDownloads`** calls `cache.clear()` instead of cancel~~ | ✅ FIXED: Now calls `native.cancelAllDownloads()` via new ObjC bridge method |
| ~~**Capacitor iOS `sessionPlayerIdle`** is a no-op~~ | ✅ FIXED: Now calls `session.playerIdle()` via new Swift `StreamingSession.playerIdle()` wrapper |
| ~~**Capacitor iOS `destroy`** doesn't tear down native cache~~ | ✅ FIXED: Now cleans up orphaned sessions in `sessionCaches`/`sessions` for the destroyed `cacheId` |
| ~~**Flutter Dart API** missing: `markActive`, sweeps, `cancelAllDownloads`~~ | ✅ FIXED (commit `696b5b3`): `markActive`, `cancelAllDownloads`, `runProactiveSweep`, `runIdleSweep`, `runBackgroundSweep` now exposed on public `MediaCache` facade (io + stub), wired through MethodChannel (mobile) + FFI (desktop). Unit tests in `media_cache_channel_test.dart` (5 cases: markActive, cancelAllDownloads, 3× runSweep, noop-after-dispose) + integration_test cases in `examples/flutter/integration_test/media_cache_test.dart` (5 cases exercising them against native). |
| ~~**Flutter Dart API** still missing on public facade: `listChunks`, `setEvictionGranularity`~~ | ✅ FIXED (commit `e2eaffd`): Both methods now exposed on public `MediaCache` facade (io + stub), wired through MethodChannel (mobile) + FFI (desktop) with lazy lookup so older embedded libmediacache binaries surface a clear `StateError`. Also extended the Dart `McEntry` struct to mirror the full C `mc_entry_t` layout (chunkIndex, chunkCount, cachedChunkCount, evictionGranularity, filename) - previously ~24 bytes short, which was latent UB during `mc_list_all`. **+3 unit tests** in `media_cache_channel_test.dart` (listChunks parse, listChunks empty, setEvictionGranularity args) and **+2 integration_test** cases. |
| **Flutter Web** | ❌ **NOT SUPPORTED.** `media_cache` is native-only: Android/iOS via MethodChannel, macOS/Linux/Windows via `dart:ffi`. On web every `MediaCache.*` call throws a descriptive `UnsupportedError` from the stub. Users needing web caching from a Flutter-Web-hosted app should call the `media-cache` npm package directly from JS. |
| ~~**Flutter `eventStream`** polls metrics instead of using native EventEmitter~~ | ✅ FIXED: mobile (Android + iOS) now subscribe to the `media_cache/events` EventChannel and eagerly register one native listener per `EventType` at init; desktop FFI keeps the existing metric-delta polling fallback. Unblocks full-bridge tests (`downloadCompleted`, `cacheCleared`, `cacheSyncCompleted`). |
| ~~**RN `defaultTTL`** serializes as `0` when unset (should be `-1`)~~ | ✅ NOT A BUG: Verified RN correctly uses `-1` (unset) when `undefined`, matching C++ convention |
| ~~**Swift `SyncResult`** missing `repairedEntries` field~~ | ✅ FIXED: Added to `MCSyncResult` (ObjC bridge) + Swift `SyncResult` struct |
| ~~**Swift `CacheMetrics`** missing `totalRetries`~~ | ✅ FIXED: Added to Swift `CacheMetrics` struct, mapped from `MCCacheMetrics` |
| ~~**Capacitor JS `get()` options** only passes `strategy`, `ttl`, `pinned` to native~~ | ✅ FIXED: Both iOS (Swift) and Android (Kotlin) now map all `GetOptions` fields: `cacheKey`, `tags`, `headers`, `ignoreServerHeaders`. (Integrity field later removed - see §Integrity callout at top of §14.) |
| ~~**Capacitor iOS `getEntry`** implemented but unregistered (pluginMethods missing)~~ | ✅ FIXED (pre-release audit A2): added `CAPPluginMethod(name: "getEntry", …)` to `CAPBridgedPlugin.pluginMethods` in `MediaCachePlugin.swift`. The legacy Obj-C `MediaCachePlugin.m` already registered it via `CAP_PLUGIN_METHOD`; the modern Swift list didn't, making `@objc func getEntry` unreachable from the JS bridge. |
| ~~**Capacitor web `invalidateByTag`** always returned `{ count: 0 }`~~ | ✅ FIXED (pre-release audit A6): JS core `invalidateByTag` now returns `Promise<number>` (count of entries invalidated); `media-cache-capacitor/src/web.ts` forwards it. Matches iOS + Android native behaviour. +1 JS test (`media-cache.test.ts`) asserts non-zero count; +1 assertion that no-match returns `0`. |

---

## Test Count Summary

> **⚠️ Counts below predate the May–June 2026 workstreams** (unified Handle surface, composite/VMS video, storage layout, put-from-path, pluggable adapters + SQLite, reconciliation, config-parser refactor). New test files landed since the 2026-04-25 measurement and are **not** in the rows below - fold these in at the next re-measure:
>
> - **C++:** `test_adapters`, `test_auto_prefetch`, `test_composite_capi`, `test_composite_eviction_budget`, `test_composite_store`, `test_config_json`, `test_download_progress`, `test_download_status_gate`, `test_get_range`, `test_prefetch_stream`, `test_put`, `test_segmented_storage`, `test_signed_url_session`, `test_storage_layout`, `test_video_member_capi`, `test_video_member_store`, `test_warm_video_section` (25 → 41+ files).
> - **JS core:** `composite.test`, `composite-cache-eviction.test`, `get-range.test`, `sw-composite-range.test`, `adapter-warm-interop.test`, `storage-layout.test`, `filesystem-storage-layout.test`, `put-from-path.test`, `video/stream.test`, `video/stream-signed.test`, `video/streaming-retry.test`, `video/fragmented-mp4.test`, handle-surface suites; Playwright `composite-video.spec`, `handle-events.spec`.
> - **Android instrumented:** `HandleThrottleInstrumentedTest`, `MediaCachePutInstrumentedTest`; examples/android `StorageLayoutE2ETest`, `SqliteAdapterE2ETest`, `HandleE2ETest`.
> - **iOS XCTest:** `CompositeAndVideoMemberTests`, `HandleTests`, `HlsProxyStoreTests`, `MediaCachePutTests`; examples/ios storage-layout / sqlite / handle e2e suites.
> - **RN Detox / Flutter integration_test / Maestro:** put ops, handle ops, sqlite ops (`64-67-*.yaml`), storage-layout (`storage_layout_test.dart`), `get_options_test.dart`, `put_test.dart`, `handle_test.dart`.

> **Re-measured against disk on 2026-04-25** as part of the post-retry audit. Historical counts in this section had drifted again after the retry workstream landed (4 new RN Detox cases, 4 new Maestro flows, 4 new Flutter integration cases, +13 iOS XCTest in `RetryTests.swift`, +10 Android instrumented in `RetryInstrumentedTest.kt`, +33 C++ in `test_retry.cpp`, +13 JS in `retry.test.ts`, +29 in `simulator.test.ts`). The previous re-measurement (2026-04-10) is preserved in git history. Counts below are from `vitest run --reporter=dot`, `find … -name "*.test.*"`, and `@Test` / `func test` / `TEST*(` greps over the tree at HEAD.
>
> **2026-04-26 deltas (post-retry audit pass 2):**
> - **Concurrency cleanup (commit `49d0672`):** +4 JS Vitest cases for the unlimited-`maxConcurrent` semantics in `queue.test.ts` (covering `undefined` / `null` / `0` / `-1` → safety-ceiling routing).
> - **Prefetch coverage:** +7 JS Vitest cases for `cache.prefetch([urls])` in `media-cache.test.ts` (single URL, array, allSettled-on-failure with mixed 200/500, default `priority: "low"` + override, no-refetch on warm cache, tag forwarding for `invalidateByTag`, empty-array no-op).
> - **Event-type integer-mapping parity (C4 - closed):** 4 sibling test files lock the `EventType` integer values down across the four SDKs that route events as integers, against the canonical C++ enum at `libmediacache/include/mediacache/event_emitter.h`. Adding a new event without updating one of the four sides now breaks unit CI on that side instead of silently delivering a wrong type at runtime.
>   - Android JVM (`media-cache-android/src/test/java/dev/mediacache/EventTypeMappingTest.kt`) - 2 tests: full 17-pair name+value parity, dense+contiguous from 0.
>   - iOS XCTest (`MediaCacheKit/Tests/MediaCacheKitTests/EventTypeParityTests.swift`) - 2 tests: same parity surface against the Swift `EventType: Int32` raw values.
>   - JS/TS (`js/react-native/src/__tests__/event-type-parity.test.ts`) - 20 tests via `it.each`, also asserts `EVENT_TYPE_MAP` keyset equality and uniqueness/density of the actual values.
>   - Flutter (`media_cache/test/event_type_parity_test.dart`) - 3 tests against `EventType.values`.
>   - Capacitor inherits parity from MediaCacheKit (Capacitor's TS uses string event names; the integer mapping happens in the iOS/Android plugin which delegates to the SDK enums above), so no separate Capacitor parity test is needed - verified by reading `js/capacitor/ios/Sources/MediaCachePlugin/MediaCachePlugin.swift` and the Android plugin equivalent.
>
> The L2 JS core total moves from 1,270 → ~1,281, and the per-SDK rows pick up +2 (Android JVM), +2 (iOS XCTest), +20 (RN bridge wrapper), +3 (Flutter unit) parity tests - all green on their respective runners (`./gradlew :media-cache-android:testDebugUnitTest --tests "dev.mediacache.EventTypeMappingTest"`, `swift test --filter EventTypeParityTests`, `npx vitest run src/__tests__/event-type-parity.test.ts`, `flutter test test/event_type_parity_test.dart`).
>
> - **Multi-instance RN Detox case (C3 - closed pending device run):** New op `multi-instance-isolation` in `examples/rn/src/screens/TestRunnerScreen.tsx` + Detox case in `cache-integration.test.ts`. Spawns two fresh `createNativeBackend` instances and asserts (1) distinct `cacheInstanceId` (the JNI / RCT-bridge handle), (2) storage isolation (`has` + `list` show A's entry only on A, never on B), (3) event-stream isolation (A's `downloadCompleted` does NOT leak to B's listener and vice-versa), (4) destroy isolation (destroying A leaves B usable). Run via `make e2e-rn-android` + `make e2e-rn-ios`. RN Detox row will move from 58 → 59 device E2E once green on device.
>
> - **`CacheSweepWorker` Robolectric scheduling test (C12 - closed):** New `media-cache-android/src/test/java/dev/mediacache/CacheSweepWorkerSchedulingTest.kt` (8 cases). Drives `schedule()` / `cancel()` against `WorkManagerTestInitHelper` (no emulator). Validates the no-op-when-disabled path, the proactive-only and idle-only enqueue paths, that the repeat interval picks the *min* of the two enabled sweep intervals, that the WorkManager 15-minute floor is honoured (no `IllegalArgumentException` thrown), that `cancel()` clears per-`basePath` unique work, that two `basePath`s coexist independently, and that `ExistingPeriodicWorkPolicy.UPDATE` replaces (not stacks) on re-`schedule()`. L1 Android SDK row moves from 13 / 211 → 14 / 219.
>
> - **`bind()` parity for hybrid SDKs - RN closed (C13 - closed for RN, pending for Flutter/Capacitor):** New Detox case `bind() parity: SWR get → entryRevalidated → cache-only get returns fresh bytes` in `examples/rn/e2e/cache-integration.test.ts`, backed by op `bind-equivalence-via-events` in `examples/rn/src/screens/TestRunnerScreen.tsx`. Uses the lower-level `MediaCache` wrapper (full event spectrum) - `NativeBackend.on()` deliberately exposes only the 8 store-driving events. Drives the compose-it-yourself recipe end-to-end through the real RN → native bridge: SWR cold get warms cache (`/swr/changed` returns v1+ETag), SWR stale get returns cached + triggers revalidation, listener captures the `entryRevalidated` dispatch, follow-up `cache-only` get returns the v2 bytes (size differs from v1). Asserts both event count >= 1 *and* the cached payload actually changed. RN Detox row will move from 59 → 60 device E2E once green. Flutter integration_test + Capacitor Maestro analogues remain a future pass: their SWR 304/200 e2e cases + `entryRevalidated` parity tests already validate the underlying primitives, only the explicit recipe-level test is missing.

| Layer | Test Files | Test Cases | Notes |
|-------|-----------|------------|-------|
| **L0 C++ (libmediacache)** | 25 | 566 | GTest at `libmediacache/tests/*.cpp`. Latest add: `test_retry.cpp` (33: HTTP/transport lanes, backoff strategies, jitter bounds, retryable-status set, JSON parse round-trip, reconnect-wait semantics). Prior coverage unchanged: strategy lifecycle (24), eviction (55), cache plugins (13), TTL (60), media cache (26), prefetch seconds (9), ETag revalidation (18), strategy events (13), metrics collector (22), tee buffer (37), event emitter (14), cache sync events (6), download dedup (6), range store (35), signed URL (16), cache key (17), HLS manager (11), MP4 parser (16), cache index (19), range map (59), strategy (12), eviction factory (35), concurrent gets (2), video chunk eviction (8), strategy lifecycle (24). **BUG FIX:** CacheIndex::put() preserves pinned flag during entry updates. |
| **L1 Android SDK** | 14 | 219 | JVM unit (8 files / 97): OkHttpExecutor (14), EvictionPolicy (20), MediaCache parsing (22), MediaCacheDataSource window (15), CacheSweepWorker config (9), **CacheSweepWorker scheduling (8 - Robolectric + WorkManagerTestInitHelper, added 2026-04-26)**, ConnectivityBridge (4), CachePlugin (5). **Instrumented (6 files / 122):** NativeBridge JNI smoke (32), MediaCache round-trip (45), MediaCacheDataSource (17), Eviction (13), RetryInstrumentedTest (10), ConnectivityBridge (5). Latest adds: `CacheSweepWorkerSchedulingTest.kt` (8) + `RetryInstrumentedTest.kt` (10) + `CachePluginTest.kt` (5); MediaCacheParsingTest grew from 16 → 22 with retry-config parsing. |
| **L1 iOS SDK** | 5 | 122 | XCTest via SwiftPM. `MediaCacheTests.swift` (61, lifecycle + eviction + streaming + resource-loader merged) + `HlsPlaylistRewriterTests.swift` (21) + `StreamingSessionTests.swift` (19) + `RetryTests.swift` (13: HTTP lane recovery, transport lane recovery, default no-retry, exhaustion, JSON round-trip) + `CachePluginTests.swift` (8). |
| **L2 JS core (media-cache)** | 73 | 1,270 | Vitest; comprehensive coverage including RN JS-layer tests that live under `js/core/src/react-native/__tests__/` (11 files, 153 tests: rn-state-adapters 15, backend-store 41, factory 9, js-backend-integration 22, platform-storage 12, memory-pressure 8, use-cached-entry 7, context 5, rn-hooks 14, factory-integration 12, react-hooks-extended 18, use-cached-media 8). |
| **L2 JS bench (Vitest bench)** | 1 | 7 benchmarks | MemoryStorage write/read, strategy overhead, metadata ops. |
| **L2 JS e2e (Playwright)** | 17 | 194 | SW + browser storage focus. Spec files include body-methods, cache-api-sw, hls-dash-integration (13), opfs-storage (17), perf-comparison, solid-e2e (12), sw-auth (10), sw-etag-revalidation, sw-generic-storage, sw-http-headers-ttl (31), sw-multi-instance, sw-range (11), sw-signed-url, sw-strategy-roundtrip, sw-video-stream (11). |
| **RN** (native bridge wrapper + Detox device E2E) | 2 files / 67 tests | 9 unit + 58 device E2E | **Bridge mocks (9):** `js/react-native/src/__tests__/MediaCache.test.ts` - `serializeConfig` round-trips (incl. retry config JSON), basic wrapper sanity, plugin shorthand serialisation. **Device E2E (58):** Detox `examples/rn/e2e/cache-integration.test.ts` - full surface via deep-link dispatch incl. 4 retry cases (cache-level recovers, default no-retry, per-request override, exhaustion), 4 plugin cases, 3 custom-policy cases, 4 state-sync cases (Redux/Zustand/MobX/entries), event-stress consistency, signed-URL re-resolution, full strategy matrix, ETag/SWR. |
| **Flutter** (MethodChannel mocks + integration_test device E2E) | 1 unit + 3 device | 43 unit + 66 device E2E | **Bridge mocks (43):** `media_cache/test/media_cache_channel_test.dart` - lifecycle, core API, streaming, types, listChunks, setEvictionGranularity, sweeps, retry-config JSON serialisation. **Device E2E (66 across 3 files):** `media_cache_test.dart` (59) + `plugins_test.dart` (4) + `eviction_policy_test.dart` (3). Covers full native channel round-trip on Android + iOS incl. retry, custom plugins, custom eviction policies. |
| **Capacitor** (web plugin mocks + Maestro device E2E) | 4 unit + 55 Maestro flows | 70 unit + 55 Maestro flows | **Bridge mocks (70):** `index-proxy.test.ts` (25), `web-integration.test.ts` (23), `media-cache-player.test.ts` (19), `plugin-ref.test.ts` (3). **Device E2E (55 numbered flows):** `01-39` core + `43-44` event stress/cold fan-in + `45-48` plugin (4) + `49-51` custom policy (3) + `52-55` retry (4). `flows/setup.yaml` + `flows/confirm-open.yaml` are reusable subroutines (not flows themselves). Note: vitest may also pick up `dist/esm/__tests__/` duplicates without exclusions - already excluded in `vitest.config.ts`. |
| **L4 Framework bindings** | 11 files | 116 | Hooks/stores binding-level tests at `js/core/src/{react,vue,angular,svelte,solid,preact}/__tests__/`. React (26: react-hooks-extended 18, use-cached-media 8) + Vue (13: vue-bindings 5, vuex-pinia 8) + Angular (12) + Svelte (4) + Solid (11) + Preact (5). Plus 12 Solid Playwright e2e tests included in §L2 JS e2e row above. |
| **Total (measured 2026-04-25)** | **~148 files** | **~2,828** | Sum of the rows above (excluding Maestro YAML flow-counts and Vitest bench). All Android + iOS + RN + Flutter + Capacitor E2E suites passing on device on the last full run. Exact reproduction: `make test-all`. Down 1 file / 29 tests from the figure quoted before `js/server-simulator` was deleted - that row was never real: no `vitest.config.ts` meant the root project glob never collected it, so `make test-all` never ran those 29. |

---

## Next Steps - Implementation Order

1. ~~**Fix `network-only` strategy (JS + C++)**~~ - ✅ DONE (commit `0f11b8a`)
2. ~~**Add full strategy lifecycle tests (JS + C++)**~~ - ✅ DONE (21 C++ GTests + 23 JS Vitest, commit `0f11b8a`)
3. ~~**Bridge RangeStore ↔ MetadataStore for video**~~ - ✅ DONE: JS `_registerVideoChunk` + `onRangeWritten` + `onChunkEvict` → `deleteRange`; C++ `DataWrittenCallback` + `VideoChunkingConfig` enabled by default. JS: 13 tests (`video-chunk-eviction.test.ts`), C++: 8 tests (`test_video_chunk_eviction.cpp`).
4. ~~**Bridge RangeStore → SW serving**~~ - ✅ DONE: SW handler now supports `enableStreamCache` on `SWRangeStorageConfig`. On range cache miss, the SW fetches from network, serves the response to the browser, AND writes the bytes to OPFS at the correct offset (`keepExistingData: true` + `seek()`). The `.meta` sidecar is updated with `totalSize`, `contentType`, and a `ranges` array tracking cached byte ranges. `mergeRanges()` merges overlapping/adjacent ranges. `isRangeFullyCached()` checks meta ranges for cache hits. 11 Playwright e2e tests in `sw-video-stream.spec.ts`.
5. ~~**Unify video prefetch terminology & wiring**~~ - ✅ DONE: Added `VideoPrefetchConfig` (`prefetchBytes`, `prefetchSeconds`, `bufferAheadMs`, `downloadMode`) to `MediaCacheConfig`; added `prefetchBytes` + `prefetchSeconds` + `downloadMode` to `VideoSessionConfig`; resolution chain: session `prefetchBytes` → session `prefetchSeconds` → cache `videoPrefetch.prefetchBytes` → cache `videoPrefetch.prefetchSeconds`; `bufferAheadMs` wired through to `StreamingCacheConfig.prefetchWindowMs` in MSE session and RN player-adapter; all 7 framework bindings updated to forward new config. **Legacy `initialChunkSize` removed** - pre-release cleanup, no deprecation alias. **Download mode semantics fixed:** `progressive` = fetch chunks within `bufferAheadMs` window of playhead, idle when buffer sufficient, resume when playhead advances (bandwidth minimization); `full` = download entire file sequentially in background while streaming begins immediately (non-blocking). Removed broken `doFullDownload()` that blocked playback. Added `getPlayheadBytes()`/`getWindowBytes()` helpers matching C++ `advanceStreamingWindow()`. 26 tests total (10 config wiring + 4 progressive/full behavior + 16 `prefetch-seconds.test.ts`). **C++ parity:** Added `VideoPrefetchDefaults` (`prefetchBytes`, `prefetchSeconds`, `bufferAheadMs`, `downloadMode`) to `MediaCacheConfig`; `prefetch_bytes` / `prefetch_seconds` / `buffer_ahead_ms` / `default_prefetch_strategy` on `mc_config_t`; exported `mediacache::resolvePrefetchSecondsToBytes()` helper and `mc_session_prefetch_seconds()` C-API entry so platform adapters can apply identical seconds→bytes semantics to JS; Flutter FFI `McConfig.prefetchSeconds` added. Synced all header copies (MediaCacheKit, RN vendor, CMediaCache). C++ tests: 9 GTest cases in `test_prefetch_seconds.cpp` covering zero-duration, zero-size, cap-at-total-size, first-track-only, and non-integer ratio rounding.
6. ~~**Wire `credentials` and `config.headers` to all fetch paths**~~ - ✅ DONE: Added `credentials?: RequestCredentials` to `MediaCacheConfig` + `CacheRequestOptions` + `VideoSessionConfig` + `StreamingCacheConfig`; forwarded through `strategies.ts` (both `fetchAndStore` and `networkOnly`), `range-fetch.ts` (`probeRangeSupport`, `fetchRange`, `fetchRanges`), `streaming-cache.ts` (all 6 fetch sites), `mse-session.ts` (threads cache config into streaming session). 11 tests (`credentials-headers.test.ts`).
7. ~~**Add `network-only-no-store` strategy**~~ - ✅ No longer needed: `network-only` is now a true passthrough (no cache writes). See §15c.
8. ~~**Instrument JS `metrics()`**~~ - ✅ DONE: Added `performance.now()` timing around cache reads (all 4 strategy cache-hit paths) and network fetches (both `fetchAndStore` and `networkOnly`). Populates `totalBytesDownloaded`, `totalBytesServedFromCache`, `bandwidthSaved`, `avgCacheLatencyMs`, `avgNetworkLatencyMs` via running averages. Added `CacheDownloadCompletedEvent` type with `size` + `latencyMs`. 12 tests in `metrics.test.ts`.
9. ~~**Add auth endpoints to test simulator**~~ - ✅ DONE: Added `/cdn/auth/*` (Bearer token `test-token-abc123` → 401 on miss) and `/cdn/cookie/*` (session cookie `sid=e2e-session-xyz` → 403 on miss) routes to e2e Vite plugin. 10 Playwright e2e tests in `sw-auth.spec.ts` covering: valid Bearer succeeds + caches, missing Bearer → 401, per-request header override, Authorization in request log, cached auth entry skips re-fetch, valid cookie succeeds, missing cookie → 403, cookie-authed cached, network-only with auth, SWR with auth.
10. ~~**Fix Capacitor iOS bugs** (P2 parity issues above)~~ - ✅ DONE: Fixed `cancelAllDownloads` (was calling `cache.clear()`), `sessionPlayerIdle` (was no-op), `destroy` (wasn't cleaning up sessions), `get()` options (missing cacheKey/tags/headers on both iOS + Android - `integrity` was also added here but later removed with the feature). Also fixed Swift `SyncResult` (missing `repairedEntries`) and `CacheMetrics` (missing `totalRetries`). RN `defaultTTL` verified correct (`-1` convention).
11. ~~**JS index & metadata tests**~~ - ✅ DONE: 69 tests in `metadata-store.test.ts` covering CRUD, persist/load roundtrip, namespace isolation, legacy migration, corrupt JSON, createEntry defaults, markStale/getExpired, getByTag, updateLastAccess, upsertStreamingEntry, chunk helpers, aggregateParent, getEvictionCandidates, MemoryIndexStorage, StorageBackedIndexStorage.
12. ~~**Android SDK tests** (JUnit + instrumented)~~ - ✅ DONE: **177 tests in 11 files.** JVM unit (78): OkHttpExecutor (14), EvictionPolicy (20), MediaCache parsing (16), MediaCacheDataSource window (15), CacheSweepWorker config (9), ConnectivityBridge (4). **Instrumented (99):** NativeBridgeInstrumentedTest (27), MediaCacheInstrumentedTest (37: +2 mapFile zero-copy mmap, +4 TTL/Cache-Control, +3 ETag, +3 strategies: SWR/cacheKey/perRequest), ConnectivityBridgeInstrumentedTest (5), EvictionInstrumentedTest (13: proactive/idle/background sweep, LRU ordering, pinned survival, inline eviction via get), **MediaCacheDataSourceInstrumentedTest (17: open/read/close FULL+PROGRESSIVE with real JNI readBlocking, EOF detection, getUri, close→read safety, seek offset, explicit length, sequential cycles, factory bg session, cache-hit, byte-match, progressive large file, TransferListener, progressive no bg session, eviction enforced).** **Remaining:** WorkManager CacheSweepWorker scheduling, ProgressiveBufferController integration.
13. ~~**iOS SDK tests** (XCTest)~~ - ✅ DONE: **87 tests in 5 files.** HlsPlaylistRewriterTests (21), MediaCacheLifecycleTests (34: +2 mappedData zero-copy mmap, +4 TTL/Cache-Control, +3 ETag, +4 strategies: SWR/cacheKey/perRequest/defaultStrategy), MediaCacheEvictionTests (13: proactive/idle/background sweep, LRU/LFU/Decay, pinned survival, **inline eviction via get**), **StreamingSessionPipelineTests (10: session create, requestRange+read byte-for-byte, progressive subrange, full prefetch, chunked reads, cacheFirst from cache, cacheOnly nil for uncached, multi-session same key, unrequested range timeout).** **CacheResourceLoaderDelegateTests (9: mediacache:// scheme URL, delegate attached, known contentLength, HEAD resolution, full/progressive properties, resizeTee, deallocation, asset retention).** **Remaining:** AVPlayer integration test with real media, HLS proxy integration.
14. ~~**RN state sync**~~ - ✅ DONE: RN hooks tested: `useCachedVideo` (7 tests: loading, resolve, null/undefined URL, error, cancel, URL change), `useBackendEvents` (4 tests: matching event, non-matching, unmount unsub, latest ref), `usePlayerAdapter` (3 tests: null/undefined, unmount cleanup). `createBackendCacheStore` has 41 tests. **RN state adapters:** `createReduxBinding` / `createZustandSlice` / `createMobxBinding` / `mediaCacheReducer` re-exported from `media-cache/react-native` and covered by `rn-state-adapters.test` (15 cases) + Detox `state-sync-redux` / `state-sync-zustand` / `state-sync-mobx` / `state-sync-entries` for the full native→JS→Redux/Zustand/MobX round-trip.
15. ~~**SW handler unit tests**~~ - ✅ DONE: 24 tests in `sw-handler.test.ts` covering `parseRangeHeader` (12 cases: both bounds, open-ended, suffix, clamp, malformed, edge), `buildRangeResponse` (status/headers/body), `keyToUrl`/`urlToKey` roundtrip (unicode, special chars), `keyToFilename`/`filenameToKey` roundtrip (OPFS-safe, slashes, unicode, empty).
16. ~~**JS ETag strategy tests**~~ - ✅ DONE: 19 tests in `etag-revalidation.test.ts` mirroring C++ `test_etag_revalidation.cpp`. Covers ETag/LM storage, conditional headers (INM, IMS, both, none), 304 handling (revalidated status, TTL refresh, stale clear), ETag mismatch re-download, network-only skip, SWR background revalidation, LM-only path, persist/load roundtrip.
17. ~~**Implement SW video streaming (no-MSE path)**~~ - ✅ DONE: Core stream-while-cache implemented in SW handler. SW intercepts video range requests → checks OPFS cache → serves cached ranges as 206 Partial Content → fetches uncached ranges from network → writes to OPFS with sparse offset support → updates `.meta` sidecar with merged ranges. Test SW (`test-sw-video-stream.ts`), range-aware server route (`/cdn/video/*`), 11 Playwright tests. **Remaining:** partial-cache stitching (Case B), progress/offline coordination. **Historical "main-thread prefetchVideo API" item - superseded:** `cache.prefetchVideo()` was never built; the equivalent is achieved today by creating a `VideoSessionConfig` with `prefetchSeconds` / `prefetchBytes` (per-session, JS + native), or by calling `cache.prefetch([url])` for a raw full-file download.
18. ~~**Performance benchmarks**~~ - ✅ DONE: **Vitest bench** (`perf.bench.ts`, 7 benchmarks): write/read latency (1KB/64KB/1MB), strategy overhead, metadata ops, multi-instance isolation. **Playwright perf** (`perf-comparison.spec.ts`, 17 tests): full comparison at 4KB/64KB/512KB across control `fetch()`, SW + Cache API, no-SW + Cache API (blob URL), no-SW + OPFS (blob URL), no-SW + IndexedDB (blob URL), plus isolated blob URL overhead and SW interception overhead tests. Results confirm SW + Cache API ≈ native fetch, no-SW paths add ~0.3-0.5ms blob overhead, IDB competitive with Cache API, OPFS slightly slower.
19. ~~**Generic data caching tests**~~ - ✅ DONE: 17 tests in `generic-data-caching.test.ts` covering JSON round-trip (store, cache hit, Content-Type preservation), text/plain + text/html, `put()` for arbitrary ArrayBuffer (size, list, contentType null), strategy per-request overrides (network-only, cache-first, cache-only, override default), per-request headers forwarding, tags + TTL on generic data, `list()` returns top-level entries.
20. ~~**React video hook tests**~~ - ✅ DONE: 18 tests in `react-hooks-extended.test.tsx` covering `useCachedUri` (resolve, null, undefined), `useCachedMedia` extended (undefined URL, result metadata, URL change re-fetch), `useCachedVideo` extended (error, cancel), `CachedImage` component (fallback, img render), `CachedVideo` component (fallback, video render), `CacheBufferBar` component (empty, negative duration, segments, playhead, custom colors/className/style).
21. ~~**SW multi-instance routing**~~ - ✅ DONE: `appendInstanceTag()` in `media-cache.ts` tags `immediateUri` with `?__mc={name}` when `config.name` is set + SW controlled. `parseInstanceTag()` in `sw/handler.ts` strips `__mc` and routes to per-instance config (`SWInstanceConfig` type with `cacheName`, `storage`, `resolveKey`, `rangeStorage`). `instances` map on `SWHandlerConfig`. Zero overhead for single/unnamed instances. 27 unit tests (`sw-handler.test.ts`: parseInstanceTag + appendInstanceTag), 10 handler integration tests (`sw-multi-instance.test.ts`: routing, crosstalk, fallback, resolveKey inheritance, urlPatterns interaction, clean URL fallback), 8 Playwright e2e tests (`sw-multi-instance.spec.ts`: immediateUri tagging, separate buckets, no crosstalk, direct fetch, `__mc` strip, `<img>` load, full roundtrip).
22. ~~**RN / Flutter / Capacitor bridge tests**~~ - ✅ DONE (Phase 1 + Phase 2 + Phase 3): **Phase 3 (26 new Capacitor):** `media-cache-capacitor/src/__tests__/index-proxy.test.ts` (23) mirrors RN's `MediaCache.test.ts` shape - mocks `@capacitor/core.registerPlugin` and exercises the `src/index.ts` Proxy wrapper: module init + `plugin-ref` wiring, `create` strips `resolveSignedUrl` before the bridge, `destroy` drops resolvers, `get` no-resolver pass-through + native empty-placeholder → null + error rethrow, per-request + config-level resolver URL swap with cacheKey forwarding, per-request overrides config-level, 403 retry (null + thrown) with fresh URL, no-retry for `cache-only` or same-URL refresh, Proxy pass-through of `has`/`invalidate`/`clear`/`stats`. `plugin-ref.test.ts` (3) covers the singleton get/set/overwrite contract used by `media-cache-player`. Remaining gap at this layer: direct JUnit tests for `MediaCachePlugin.kt` and XCTest for `MediaCachePlugin.swift` with mocked Capacitor `PluginCall`/`Bridge` - not yet built at any hybrid SDK (RN's `MediaCacheModule.{kt,mm}` is also only covered via Detox device E2E), so this is an infra-level follow-up across all hybrid SDKs, not a Capacitor-specific gap. **Phase 1 (99 tests):** RN storage-adapters (30), platform-storage (12), player-adapter (8). Flutter MethodChannel (27). Capacitor web plugin (22). **Phase 2 (109 new tests):** **RN JS layer (41 new in 4 files):** `js-backend.test.ts` (19: JsBackend wraps MediaCache, maps BackendCachedMedia/Stats/Metrics/Entry, cancel propagation, onProgress forwarding, event subscription/unsubscribe, createVideoSource, destroy), `factory.test.ts` (9: createReactNativeCache platform resolution web/unknown/default, preference rules, error throwing, createStore option), `context.test.tsx` (5: CacheProvider, useCacheBackend throw/update, CacheBackendContext export), `memory-pressure.test.ts` (8: trigger, AppState subscription, destroy cleanup). **RN Native Bridge (49 new in 2 files):** `MediaCache.test.ts` (31: serializeConfig all fields/strategies/backoff/sweep/decay/chunking, MediaCache.create, full API surface through mocked TurboModule, get with all options, destroy idempotent, methods-throw-after-destroy), `native-backend.test.ts` (18: NativeBackend wraps MediaCache, maps all Backend* types, cacheInstanceId, event subscription, cancel/cancelAll, streaming, createNativeBackend factory). **Capacitor Player (19 new):** `media-cache-player.test.ts` (19: MediaCachePlayerElement custom element lifecycle, create/play/pause/seek/setFullscreen, destroy+cleanup, videoPlaybackEvent→CustomEvent dispatch, error handling, connectedCallback/disconnectedCallback, plugin-unavailable). **Remaining gaps:** Flutter `MediaCacheWeb` (Dart, needs `dart:js_interop` browser env - cannot unit test without Chrome), native Kotlin/Swift plugin code (requires device/emulator), Detox/Maestro for RN end-to-end
23. ~~**HLS/DASH e2e**~~ - ✅ DONE: **13 Playwright tests** (`hls-dash-integration.spec.ts`) against the real ffmpeg HLS + DASH fixtures (`make fixtures`), served by test-server. HLS (7): `parseHlsManifest` over the wire, `createHlsSession` master→first-variant auto-select + VOD segment exposure, `prefetchSegments` cold/warm cache-hit assertion via request log, `createHlsCacheLoader` .load(manifest/segment/key) text + ArrayBuffer round-trip with subsequent load cached, `abort()` silences onSuccess/onError. DASH (6): `parseDashMpd` over the wire, `createDashSession.getVideoRepresentations` sorted by bandwidth, `prefetchSegments` cold/warm assertion, `attachDashCacheInterceptor` response interceptor writes to `cache._storage`, request interceptor rewrites cached URL to `blob:` URL, `detach()` revokes blob URLs + removes both interceptors. Served from `/cdn/media/hls/*` and `/cdn/media/dash/*` and log-trackable via `/__test-request-log?ns=hlsdash`. The manifests are a packager's output, not ours, so the parsers face `SegmentTimeline`, `$Number%03d$` and numbered representations; segment byte counts are read from the fixture `manifest.json` because ffmpeg builds disagree on them.
24. ~~**Mobile e2e (Detox / Maestro)**~~ - ✅ DONE (re-measured 2026-04-25): **RN Detox** (58 tests in `examples/rn/e2e/cache-integration.test.ts`: full strategy matrix + signed URL re-resolution + ETag/SWR + 4 retry + 4 plugin + 3 custom-policy + 4 state-sync + event-stress consistency). **Flutter integration_test** (66 tests across 3 files: `media_cache_test.dart` 59, `plugins_test.dart` 4, `eviction_policy_test.dart` 3 - full native channel round-trip including retry, custom plugins, custom eviction policies). **Capacitor Maestro** (55 numbered flows in `examples/ionic/.maestro/`: 01-39 core + 43-44 event stress/cold fan-in + 45-48 plugin + 49-51 custom policy + 52-55 retry). All runnable via `make e2e-all` / `make e2e-android` / `make e2e-ios`. **Root Makefile** also includes `make test-js`, `make test-js-e2e` (Playwright), `make test-cpp` (GTest), `make test-unit`, `make test-all`.
25. ~~**Mobile e2e harness → deep-link invocation**~~ - ✅ DONE (commit `23ce27d`): RN Detox + Ionic Maestro dispatch ops via `mctestrn://run/<op-id>` (RN) / `mctest://run/<op-id>` (Capacitor) deep links handled by `App.tsx` (`Linking` + `App.appUrlOpen`) → existing `testRegistry.run` → `testID="result"` JSON. Button grid retained for manual debugging but no longer touched by automation. Flutter stays on direct plugin invocation. See §P1.5e.

---

## SW Video Streaming - Design

### The Two Web Video Approaches

MediaCache provides **two independent paths** for web video caching:

| | MSE Approach (existing) | SW Approach (new) |
|--|------------------------|-------------------|
| **Mechanism** | JS pushes bytes into `MediaSource`/`SourceBuffer` via `createVideoSession` | SW intercepts native `<video>` range requests, serves from cache |
| **Developer effort** | Moderate - need to create session, manage lifecycle, handle events | Minimal - just `<video src={url}>` with SW registered |
| **Seeking** | JS-driven: `onSeek()` → recalculate byte offset → fetch range → push | Browser-native: `<video>` sends new Range request → SW handles |
| **Streaming** | Push-based: TeeBuffer → SourceBuffer feed loop | Pull-based: browser requests ranges as needed |
| **Offline** | Works (reads from cache) | Works (SW serves from OPFS) |
| **Format support** | Requires fMP4 / transmuxing for MSE compatibility | Any format the browser supports natively |
| **DX** | More control (progress events, prefetch phases, pause/resume) | Simpler - "just works" like a regular video element |
| **Use case** | Complex players, custom UI, analytics, adaptive streaming | Simple playback, offline-first apps, quick integration |

### Current State

The SW already has **OPFS range serving** (`handleRangeRequest`) which:
- ✅ Serves cached byte ranges with 206 Partial Content
- ✅ Handles `bytes=X-Y`, `bytes=X-`, `bytes=-Y` range forms
- ✅ Uses `.meta` sidecar for `totalSize` / `contentType`
- ✅ Falls through to network on cache miss
- ❌ **Does NOT cache network responses** - fallback `fetch()` result is discarded
- ❌ **Does NOT stream-while-caching** - can't serve a range that's partially cached + partially on network
- ❌ **No main-thread coordination** - no way to trigger background prefetch or track progress

### What Needs to Be Built

#### 1. SW Stream-While-Cache (`handleVideoRequest`)

When a range request hits and the requested bytes aren't fully cached:

```
Browser: GET /video.mp4  Range: bytes=1000000-2000000
                   ↓
SW: Check OPFS for bytes 1000000-2000000
                   ↓
┌─────────────────────────────────────────────┐
│ Case A: Fully cached                         │
│   → Serve from OPFS (existing behavior)      │
├─────────────────────────────────────────────┤
│ Case B: Partially cached (e.g. 1M-1.5M)     │
│   → Serve cached portion immediately         │
│   → Fetch 1.5M-2M from network               │
│   → Write fetched bytes to OPFS              │
│   → Stitch into single 206 response          │
├─────────────────────────────────────────────┤
│ Case C: Not cached at all                    │
│   → Fetch from network with same Range       │
│   → Tee the response: one stream → browser,  │
│     one stream → OPFS write                  │
│   → Update .meta with totalSize from headers │
└─────────────────────────────────────────────┘
```

**Key implementation detail:** Use `ReadableStream` + `tee()` or `TransformStream` to simultaneously serve to the browser and write to OPFS. The SW must not buffer the entire range in memory.

#### 2. OPFS Sparse File Tracking

The SW needs to know which byte ranges are cached to handle Case B. Options:

- **Option A: RangeMap in `.meta` sidecar** - extend the existing `.meta` JSON to include a `ranges` array (e.g. `[[0, 500000], [1000000, 1500000]]`). SW reads this to determine cache hits/misses.
- **Option B: Contiguous-only with file size** - simpler: treat the OPFS file as contiguous from byte 0 to `file.size`. If `range.start < file.size`, serve from file; otherwise fetch. No gap tracking. **Limitation:** seeks backward into a gap can't be served.
- **Option C: Main-thread coordination** - SW posts message to main thread asking "do you have bytes X-Y?", main thread checks its RangeStore. **Limitation:** async message passing adds latency.

**Recommendation:** Option A (RangeMap in `.meta`) for the general case. Option B as a fast-path optimization for sequential playback (most common case). The `.meta` file already exists; extending it with `ranges` is straightforward.

#### 3. Main-Thread API

> **Design-intent note (2026-04-10 audit).** The `cache.prefetchVideo(url)` method shown below was an **early sketch** that was never implemented - it predates the unification of video prefetch under `VideoSessionConfig`. The equivalent behaviours today:
>
> - **Download the full file for offline** → `cache.prefetch([url])` (background, low-priority, via strategy engine).
> - **Download the first N seconds of a video** → create a session with `VideoSessionConfig.prefetchSeconds: N` (JS; on native the C API exposes `mc_session_prefetch_seconds()` as an explicit post-create call).
> - **Continue downloading after playback starts** → `VideoSessionConfig.downloadMode: "full"` (session-level) or `MediaCacheConfig.videoPrefetch.downloadMode: "full"` (cache-level default).
> - **Track progress** → subscribe to `downloadProgress` / `downloadCompleted` events on the cache.
>
> The block below is preserved for historical context only - consider it a design doc describing *what we originally imagined*, not the shipped API.

```typescript
// Developer usage - SW video streaming
import { MediaCache } from "media-cache"
import { OPFSStorageAdapter } from "media-cache/web"
import { registerMediaCacheSW } from "media-cache/sw-register"

const cache = MediaCache.create({
  storage: new OPFSStorageAdapter(),
  maxSizeBytes: 2 * 1024 * 1024 * 1024,
})

await registerMediaCacheSW("/sw.js")

// Optionally prefetch for offline
cache.prefetchVideo("https://cdn.example.com/video.mp4")  // ← never shipped; use cache.prefetch([url]) today

// In component - just use a normal <video> element
<video src="https://cdn.example.com/video.mp4" controls />
// SW handles everything: cache hits served from OPFS, misses
// fetched from network + cached for next time
```

#### 4. SW Handler Config Extension

```typescript
interface SWVideoStreamConfig extends SWRangeStorageConfig {
  /** Enable stream-while-cache: network fetches are written to OPFS as they're served. Default: true */
  streamWhileCache?: boolean;
  /** Max concurrent video cache-writes in the SW. Default: 2 */
  maxConcurrentWrites?: number;
}

interface SWHandlerConfig {
  // ... existing fields ...
  /** Video streaming config. When set, matching requests get stream-while-cache behavior. */
  videoStorage?: SWVideoStreamConfig;
}
```

### Test Plan for SW Video Streaming

| Test | Type | Description |
|------|------|-------------|
| **Fully cached video serves 206** | Playwright | Prefetch full video → `<video>` plays → all requests served from cache (no network) |
| **Uncached video streams + caches** | Playwright | No prefetch → `<video>` plays → SW fetches from network → bytes appear in OPFS after playback |
| **Partial cache + sequential play** | Playwright | Prefetch first 50% → play → first half from cache, second half from network + cached |
| **Seek to uncached position** | Playwright | Prefetch first 30% → seek to 80% → SW fetches from network + caches → seek back to 0% → served from cache |
| **Offline playback after full cache** | Playwright | Prefetch full → go offline → play → works |
| **Offline seek within cached range** | Playwright | Prefetch first 50% → go offline → play → works up to 50%, fails at 51% |
| **Content-Range headers correct** | Playwright | Verify 206 response headers match expected byte ranges |
| **Multiple videos don't interfere** | Playwright | Two videos prefetching simultaneously → both cached correctly |
| **Eviction respects video entries** | Vitest | Video cached via SW → cache over budget → video evicted per policy |
| **Meta sidecar updated on partial** | Vitest | After stream-while-cache, `.meta` has correct `totalSize` and `ranges` |
| **SW tee doesn't leak memory** | Playwright | Stream large video → monitor SW memory → no unbounded growth |
| **No MSE header bypass needed** | Playwright | Video plays without `X-MediaCache-MSE` header (unlike MSE path) |

### Interaction with Existing Features

| Feature | Interaction |
|---------|-------------|
| **Eviction** | SW-cached video entries are normal cache entries - subject to LRU/LFU/decay/TTL eviction. No special treatment. |
| **ETag revalidation** | Main thread's `cache.prefetch([url])` / per-session prefetch uses standard strategy engine → ETags stored → conditional revalidation works |
| **Pinned entries** | `cache.pin(videoKey)` protects from eviction - works same as any other entry |
| **Metrics** | SW can `postMessage` cache hit/miss events to main thread → MetricsCollector picks them up |
| **MSE coexistence** | Both approaches can coexist. `X-MediaCache-MSE` header marks MSE requests → SW ignores them. SW video uses `videoStorage.urlPatterns` → different URL patterns. |
| **Strategies** | SW video is implicitly "cache-first with network fallback + write-through". A main-thread `cache.prefetch([url])` (or per-session prefetch) can use any strategy for the initial download. |
