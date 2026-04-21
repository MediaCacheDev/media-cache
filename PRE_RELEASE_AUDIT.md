# Pre-release Audit — Findings

Date: 2026-04-10

Scope: release-readiness review of media-cache, cross-checking `README.md` + `TEST_MATRIX.md` claims against actual code and tests. Organized by severity. Every item has a file:line citation so it's actionable.

## Progress tracker (live)

| ID | Item | Status |
|---|---|---|
| A1 | `cache.prefetchVideo()` references → remove from matrix + mark as superseded | ✅ Done |
| A2 | Capacitor iOS `getEntry` registration | ✅ Done — added to `pluginMethods` in `MediaCachePlugin.swift` |
| A3 | JS integrity silent-bypass | ✅ Resolved via removal — integrity feature deleted from all layers (2026-04). See §D. |
| A4 | Kotlin/Swift bridges drop integrity `error` field | ✅ Resolved via removal — feature no longer exists. See §D. |
| A5 | `MediaCacheConfig.videoChunking` JS dead wiring | ✅ Documented as JS-ignored / native-honoured in TSDoc. Re-classified as a future JS-parity enhancement, not a release blocker. |
| A6 | Capacitor web `invalidateByTag` returns count | ✅ Done — JS core now returns `Promise<number>`; web wrapper surfaces it; +2 tests. |
| A7 | Retry `perStatusCode` / `retryOnReconnect` parity | ✅ Documented in TSDoc (JS-only / reserved). Cross-platform parity tracked as enhancement. |
| A8 | iOS `MCNativeCache` forwards `ignoreServerHeaders` | ✅ Done — added `ignoreServerHeaders:(BOOL)` parameter to `MCNativeCache` init (`MCNativeCache.h` + `MCNativeCache.mm`), set `cfg.ignoreServerHeaders = ignoreServerHeaders` before constructing `mediacache::MediaCache`, added `CacheConfig.ignoreServerHeaders` to Swift `MediaCache.swift` so the cache-level flag actually exists on iOS. Android already forwarded it (`MediaCache.kt:802`). Capacitor iOS/Android/web and Flutter iOS/Dart bridges were also audited and fixed to thread the cache-level `ignoreServerHeaders` from config JSON through to native. |
| Q4 | E2E tests for `ignoreServerHeaders` (cache-level + per-request) | ✅ Done — JS: existing `packages/media-cache/src/__tests__/ttl-resolution.test.ts` (27 tests, including no-store + per-request override). C++: 4 new GTests in `libmediacache/tests/test_media_cache.cpp` (`IgnoreServerHeadersThreading.*`) verifying `MediaCache → StrategyEngine` threading. Swift: 4 new XCTest cases in `MediaCacheKitTests/MediaCacheTests.swift` covering `CacheConfig.ignoreServerHeaders` + `GetOptions.ignoreServerHeaders` with a live HTTP fixture. Kotlin: 2 new unit tests in `MediaCacheParsingTest.kt` for `CacheConfig` + `GetOptions`. Capacitor: 3 new integration tests in `capacitor-media-cache/src/__tests__/web-integration.test.ts` covering cache-level true / default false / per-request override. Flutter: 2 new tests in `flutter_media_cache/test/media_cache_channel_test.dart` verifying the `configIgnoreServerHeaders` wire payload. |
| —  | Rename native `PrefetchStrategy` → `DownloadMode` for JS/native naming parity | ✅ Done — C++ enum (`mediacache::PrefetchStrategy` → `DownloadMode`), C API (`prefetch_strategy` → `download_mode`, `MC_PREFETCH_*` → `MC_DOWNLOAD_MODE_*`, `default_prefetch_strategy` → `default_download_mode`), Swift (`VideoPrefetchStrategy` → `VideoDownloadMode`), Kotlin (`VideoPrefetchStrategy` → `VideoDownloadMode`), Dart (`VideoPrefetchStrategy` → `VideoDownloadMode`), RN TS (`PrefetchStrategy` → `DownloadMode`), plus every bridge field/param/wire key (`prefetchStrategy` → `downloadMode`) and JSON payload key (`"prefetchStrategy"` → `"downloadMode"`) across MediaCacheKit, mediacache-android, media-cache-react-native, flutter_media_cache, cached_video_player_{android,avfoundation}, and capacitor-media-cache. Breaking change — no aliasing, pre-release cleanup. |
| B  | README video prefetch section rewrite | ✅ Done — section now describes current unified state (prefetchSeconds / downloadMode / bufferAheadMs) instead of proposing it. |
| C1 | README integrity scope claim | ✅ Done — initially downgraded to honest "Partial" wording, then superseded 2026-04 by removing the integrity feature entirely (see §D). |
| C2 | TEST_MATRIX drift (counts, ghost files, prefetchVideo) | ✅ Done — re-measured counts, annotated stale claims, superseded prefetchVideo references. |
| E  | Dead/unwired config fields (`maxConcurrentPerHost`, `maxBandwidth`, JS `retryOnReconnect`) | ✅ Documented honestly in TSDoc (marked "Reserved" / "no runtime effect today"). No removal — would break forward-compatibility of hybrid SDKs that forward configs to native. `verifyIntegrity` removed entirely along with the rest of the integrity surface (§D). |
| —  | SW `precacheOnInstall` | ⏳ Open — keep as documented escape hatch or drop |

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

- **C++:** `libmediacache/src/integrity.cpp`, `include/mediacache/integrity.h`, `tests/test_integrity.cpp` deleted (13 GTests gone). `GetOptions::integrity`, `CacheEntry::integrity`, `StreamingConfig::integrity`, `mc_get_options_t.integrity` removed. Call-site in `strategy_engine.cpp:708` removed. CMake updated.
- **JS:** `verifyIntegritySRI` removed from `strategies.ts`; `IntegrityMismatchError` removed from `errors.ts` + `index.ts`; `CacheEntryMetadata.integrity`, `MediaCacheConfig.verifyIntegrity`, `CacheRequestOptions.integrity` / `verifyIntegrity` removed from `types.ts`. 1270/1270 tests still pass.
- **Native bindings:** `integrity` field stripped from all Swift/Kotlin/Dart/TypeScript option types, JNI signature, C API header (`CMediaCache.h`), FFI struct (`McGetOptions`), method-channel payloads, and all RN / Capacitor / Flutter plugin bridges.
- **Vendored mirrors:** `MediaCacheKit/libmediacache/`, `media-cache-react-native/ios/vendor/` synced via `scripts/sync_libmediacache.sh`. Dead header copies deleted.

Users who need content verification now implement it via the **plugin system** (`cacheWillWrite` / `cacheWillRead` hooks — Phase C-F of the 2026-04 native plugin port) or via an app-side hash check after `get()`. For "has the server's copy changed?", ETag + `stale-while-revalidate` remains fully supported.

### A5. `MediaCacheConfig.videoChunking` is JS dead code ✅ RESOLVED (via documentation)

JS-side non-wiring is now clearly called out in the public type's TSDoc (`packages/media-cache/src/types.ts`). The field is kept in the JS `MediaCacheConfig` because Flutter/Capacitor/RN forward it to native, so removing it would break hybrid SDK configs. Re-classified as a future JS-parity enhancement (wire into `EvictionManager`), not a release blocker.

### A6. `invalidateByTag` on Capacitor web always reports `count: 0` ✅ RESOLVED

**Resolution:** JS core `invalidateByTag` now returns `Promise<number>` (the count of entries invalidated) instead of `Promise<void>`. `capacitor-media-cache/src/web.ts` now forwards that count to JS callers. iOS + Android native already returned real counts, so all platforms are now consistent. Test coverage added: +2 assertions in `packages/media-cache/src/__tests__/media-cache.test.ts` (non-zero count on match, zero count on no-match).

### A7. Retry config: three shapes, zero parity ✅ DOCUMENTED (partial)

**JS-side resolution:** `RetryConfig.retryOnReconnect` and `RetryConfig.perStatusCode` now have TSDoc annotations describing current wiring — `perStatusCode` is JS-only, `retryOnReconnect` is reserved on JS (honoured by native). Cross-platform unification (add `perStatusCode` to C API, or wire `retryOnReconnect` on JS) remains tracked as a post-release enhancement; not blocking.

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

| Location | Claim | Reality |
|---|---|---|
| 1115 vs 1199/1217/1264/1268 | `prefetchVideo` remaining vs documented as existing | Internal contradiction. API doesn't exist. |
| 539 | "L2 JS integrity ✅ (via strategies-e2e)" | ✅ Moot — integrity feature removed 2026-04 (§D). TEST_MATRIX row deleted accordingly. |
| §P0.1 claims `native-backend.test.ts` (18) | File referenced as if it exists | **Doesn't exist on disk**. Code comment in `MediaCache.test.ts` says mock bridge tests were removed. |
| §P0.1 claims `backend-store (20)` | — | Actual: 41 tests. Summary line 1088 (41) and §P0.1 (20) contradict each other. |
| §P0.1 claims `MediaCache.test.ts` (31) | — | Actual: 7 tests (just `serializeConfig`). |
| §P0.1 claims `js-backend.test.ts` / `storage-adapters.test.ts` / `player-adapter.test.ts` as separate files | — | **Files don't exist as named**. Consolidated into `js-backend-integration.test.ts`, `factory-integration.test.ts`. |
| §Test Count Summary Capacitor "22" for web-integration | — | Actual: 20. Total for Capacitor: 65 bridge-mock tests, not 67. |
| §Test Count Summary Flutter row | 27 bridge mock + 29 integration | Actual: 36 + 55. |
| §Test Count Summary Android row | 11 files, 184 | Actual: 11 files, 185 (107 instrumented, not 106). |
| §Test Count Summary iOS row | 3 files, 96 | Actual: 3 files, 97. |
| §Test Count Summary L0 C++ | 23 files, 521 | Actual: 25 files (`libmediacache/tests/`, not `/test/`), ~546 cases. |
| Line 1083 grand total | 138+ files, ~2,515+ | Inflated by overlap between RN Vitest row and L2 JS core row (same files counted twice). |
| Line 1112 | "177 tests in 11 files" for Android | Contradicts summary line 1075's 184. Internal inconsistency. |
| Maestro "26 steps" | — | 44 `.yaml` flow files under `test-app-ionic/.maestro/`. "Steps" vs "files" never disambiguated. |
| Silent drift | — | `packages/server-simulator/src/__tests__/simulator.test.ts` (29 tests) exists but isn't in the matrix at all. |

---

## D. Integrity — resolved via removal (2026-04)

**Decision: removed.** The integrity surface was audited against the original session design docs (`media-cache-design.md`, `media-cache-session3-web.md`, `…-session4-native-design.md`, `…-session5-improvements.md`) and found to be (a) partially implemented across layers, (b) an awkward fit for a media cache (application-level concern), and (c) redundant with what the cache already offers for the "has the server's copy changed?" question (ETag + stale-while-revalidate).

### What was removed

| Layer | Before | After |
|---|---|---|
| C++ core | `integrity.{h,cpp}`, `test_integrity.cpp` (13 GTests), SRI sha256, `GetOptions.integrity`, `CacheEntry.integrity`, `StreamingConfig.integrity`, call-site in `strategy_engine.cpp` | All deleted; CMake updated; 540 C++ tests (was 553) still pass |
| C API | `mc_get_options_t.integrity`, `MC_DOWNLOAD_MODE_*` unchanged | `integrity` field dropped from `CMediaCache.h` + `mediacache.h` |
| JS | `verifyIntegritySRI` (`strategies.ts`), `IntegrityMismatchError`, `CacheEntryMetadata.integrity`, `MediaCacheConfig.verifyIntegrity`, `CacheRequestOptions.integrity` / `verifyIntegrity`, every test mock carrying `integrity: null` | All removed; 1270/1270 Vitest tests still pass |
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
| `ConcurrencyConfig.maxConcurrentPerHost` / `maxBandwidth` | `types.ts:269–273` | ✅ TSDoc-annotated as "Reserved — no runtime effect today". |
| `MediaCacheConfig.videoChunking` | `types.ts:247–253` | ✅ TSDoc-annotated (honoured by native, ignored by JS). |
| `RetryConfig.retryOnReconnect` (JS) | `types.ts:289` | ✅ TSDoc-annotated as reserved on JS. |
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
   - A7: Retry parity — decide which of (i) add `perStatusCode` to native, (ii) remove from JS, (iii) ship as JS-only (current stance is the latter, documented via TSDoc)

4. **Ship decision required (not code-level):**
   - SW `precacheOnInstall`: keep as documented escape hatch or drop.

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

- JS unit test for `cache.prefetch([urls])` (there is none).
- Capacitor iOS Maestro step covering `getEntry` specifically (would have caught A2).
- ~~Plugin-system tests once Phase C-F lands~~ ✅ **Landed 2026-04** (all six phases A-F complete):
  - **Phase A (integrity removal):** see §D.
  - **Phase B (JS hook surface):** trimmed to 6 sync/blocking hooks — `requestWillStart`, `cacheKeyWillResolve`, `cacheWillRead`, `cacheWillWrite`, `cacheWillEvict`, `handlerDidError`. Dropped 6 observational hooks (use the event system for those).
  - **Phase C (C++ core):** abstract `CachePlugin` interface + thread-safe factory registry + `CachePluginRegistry` dispatcher wired into `StrategyEngine` and `EvictionManager`. 13 new GTests in `test_cache_plugins.cpp`. Hooks operate on file paths so mmap / on-disk transforms stay zero-copy.
  - **Phase D (Swift + Kotlin):** `NativeCustomCachePlugin` in both `MediaCacheKit` and `mediacache-android` that resolves a C++ factory by string name with a scalar config map. 8 new Swift tests (including `CMediaCacheTestSupport` for registering test plugins into the C++ registry) + JVM + JNI-instrumented tests.
  - **Phase E (hybrid SDKs):** RN (TS + iOS/Android native modules), Capacitor (TS + iOS/Android plugin), Flutter (Dart + iOS/Android channel handler) thread a `plugins: [{ type, ...scalarConfig } | string]` array from the host language through to C++ **without ever crossing the bridge with data** — only factory names + scalar config cross, and only once, at cache-creation time. Data-heavy plugin logic stays in user-authored C++ (same pattern as Custom C++ Eviction Policies). RN + Flutter + Capacitor all have serialisation tests covering both string-shorthand and object-form, default empty behaviour, and the no-large-data guarantee.
  - **Phase F (docs):** README "Cache Plugins" section (the 6 hooks, JS plugin example, full C++ factory + cross-language wiring walkthrough). TEST_MATRIX plugin row now lists all concrete test counts per layer.
