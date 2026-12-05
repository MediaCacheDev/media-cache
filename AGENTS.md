# media-cache: instructions for agents

media-cache is one caching library with two engines and a set of platform bindings built on them:

- **JS/TS core**: `js/core`, published to npm as `media-cache`. The web engine, with framework bindings (`/react`, `/vue`, `/angular`, `/svelte`, `/solid`, `/preact`) and platform entry points (`/web`, `/node`, `/react-native`, `/sw`, …).
- **C++17 core**: `cpp/libmediacache`. The native engine, with a C API (`mediacache.h`, `mediacache_ext.h`) for FFI hosts.
- **Native SDKs over the C++ core**: `apple/MediaCacheKit` (Swift, with `CMediaCache`) and `android/media-cache` (Kotlin, JNI).
- **Wrappers over those**: `js/react-native`, `js/capacitor` and `dart/media_cache`. The Flutter video player, `media_cache_video_player`, lives in its own repository (MediaCacheDev/media_cache_video_player) and consumes `media_cache` from the registry like any app. The Flutter tester app here plays videos through it, installed from the local unpub: `make publish-local-video-player` publishes it from a checkout beside this repo (`VIDEO_PLAYER_REPO`), and `make install-test-app-flutter` does that for you.

## General rules:

### 1. Functionality lives in the cores; wrappers are thin

Behaviour belongs in the JS core or the C++ core. A wrapper translates types, crosses its bridge (JNI, JSI, method channels, FFI, Capacitor), and adapts to its platform's idioms. That is all.

- If you are about to write the same logic in two wrappers, it belongs in a core. For example, cache configuration is parsed once in C++ (`parseMediaCacheConfigJson`), and every binding passes the config through rather than mapping it field by field.
- Logic above the core needs a real reason: integrating a player (AVPlayer, ExoPlayer), a framework's reactivity model, a UI component. Say so in a comment when you do it.

### 2. Pluggable features are C++; platform features come from the host

- **Pluggable behaviour** on the native side is written in C++ and registered by name with `mediacache::register*Factory`. That covers storage adapters, index adapters, eviction policies, cache plugins and strategies. Every host selects it by name (`storageAdapterType`, `indexAdapterType`, …), so one implementation serves Swift, Kotlin, RN and Flutter. Don't add behaviour extension points in a host language. (The JS core's own adapters and policies are TypeScript, because it is the other engine.)
- **Platform services** are supplied by the host to the core through interfaces: the HTTP client (`PlatformHttp`: NSURLSession, OkHttp, libcurl), the URL signer, the free-space probe, the log sink and connectivity. The core never calls platform APIs directly.

### 3. Feature parity

Every feature exists in both cores and is exposed to every consumer: JS frameworks, React Native, Capacitor, Swift, Kotlin, Flutter and the C API. Names and semantics match across languages, allowing for each language's idiom.

- `conformance/*.json` holds shared test vectors that both cores run. A case one core fails is a behaviour difference to fix, never a test to skip.
- A deliberate difference (for example, Flutter has no web support, and MSE exists only in browsers) needs a reason, documented in the README where users will see it.
- Renames and breaking changes land in lockstep across every layer, wire keys included, with no aliases left behind.

### 4. Every feature is tested at every level

1. **Unit tests in the core**, or both cores.
2. **Unit tests in each binding** that exposes the feature.
3. **Integration tests where layers meet**: the C API, JNI, JSI, the platform bridges.
4. **End-to-end tests in every tester app** that exposes the feature (below).
5. **Playwright** for anything that runs in a browser.

A feature isn't done while a tester app lacks an e2e test for it. Update `TEST_MATRIX.md` when coverage changes.

### 5. The README is the single source of truth for documentation

- `README.md` is canonical. The Docusaurus site (`website/`) is generated from it by `website/scripts/sync-docs.mjs`. `website/docs-map.json` maps README sections to pages, and invisible `<!-- docs:… -->` markers drive platform tabs and gating.
- **Never edit generated pages** under `website/docs` (they carry a generated banner); edit the README and re-sync with `cd website && npm run sync`, then `npm run sync:check`.
- The API reference is generated from code comments by `make gen-api` (git-ignored output). Document public API in the source.
- A user-visible change updates the README, in every platform's section, and the `CHANGELOG.md` of each package touched.

#### How to document a feature

1. **A general description first**: what the feature does, its options and defaults, and how the cache-level and item-level settings interact. Write it once, without platform specifics.
2. **Then an example for each platform, in tabs.** Wrap a run of H3s in `<!-- docs:tabs -->` … `<!-- docs:/tabs -->`, one H3 per platform. The suffix in parentheses picks the tab (`### Prefetching (React Native)`) and must be a key in `tabValueMap` in `website/docs-map.json`: `Vanilla JS / TypeScript`, `React`, `Vue`, `React Native`, `Flutter`, `Ionic / Capacitor`, `iOS / Swift`, `Android / Kotlin`, `C++`, …. Use `<!-- docs:tabs fences -->` for a run of bare code blocks.
3. **Content that applies to only some platforms** (the JS core only, the C++ core only, the web only) goes inside `<!-- docs:platforms js -->` … `<!-- docs:/platforms -->`, listing one or more platform IDs (`js`, `web`, `cpp`, `ios`, `android`, `react-native`, `flutter`, `ionic`). The site shows it only when the platform picker matches. A whole page for one platform gets a `gate` in `docs-map.json` instead.
4. **Versions work the same way, but outside the README.** The README always documents the latest release and carries no version tags. When a release changes documented behaviour, add an overlay to `website/version-overlays/` (see its README), and the site shows the old text to readers who select an older version. Plain doc improvements need no overlay.

````markdown
## Prefetching

Prefetching downloads an item before it's requested. … (options, defaults, cache vs item level)

<!-- docs:tabs -->

### Prefetching (Vanilla JS / TypeScript)

```ts
await cache.prefetch(url);
```

### Prefetching (iOS / Swift)

…

<!-- docs:/tabs -->

<!-- docs:platforms web -->
On the web, prefetches made from a Service Worker …
<!-- docs:/platforms -->
````

The markers are HTML comments, so GitHub doesn't show them. `npm run sync:check` fails when markers are unbalanced or a tab heading doesn't match a platform.

### 6. Options are set for the whole cache and overridable per item, with sensible defaults

Most features can be configured at the cache level (the cache's configuration) and at the item level (the options on a call such as `cache.get(...)`). The most specific value wins:

1. the value given for this item;
2. otherwise the value configured for the cache;
3. otherwise the built-in default.

- Every option has a sensible default, so a cache works with no configuration at all. Defining an option means defining its default.
- Defaults live in the cores and match between them. A wrapper passes an omitted option through as omitted; it doesn't fill in a default of its own.
- Structured options merge field by field rather than replacing the whole object. For example, an item-level `retry` or `negativeCache` overrides only the fields it sets on the cache-level policy.
- A new feature gets both levels unless one makes no sense (say so in the README), and its tests cover the default, the cache-level value and the item-level override.

### 7. React and React Native support every architecture, engine and component style

Users run React Native in many configurations, and each must get the same features. Never drop one or let it fall behind.

- **Architectures:** the new architecture bridgeless (the default from RN 0.76), the new architecture in bridge mode, and the old architecture (Paper plus the bridge, through `NativeModules`).
- **JS engines:** Hermes and JavaScriptCore. Android's JavaScriptCore lacks `BigInt` and `atob`/`btoa`, and JavaScriptCore on both platforms lacks `TextEncoder`/`TextDecoder` (Expo polyfills only the decoder), so the core must not use them directly: `base64.ts` and `utf8.ts` fall back to pure JS (`engine-portability.test.ts` enforces this).
- **Transports:** the JSI fast path (`__mc_writeBytes`, `__mc_readBytes`, the shared index) and the async bridge fallback that ships bytes as base64. Anything that crosses JSI also works through the fallback, with the same results.
- **Component styles:** hooks for function components, and a matching `with*` HOC for class components, for every hook. This applies to the React, Preact and React Native entry points.

Detox covers the variants: `make e2e-rn-ios RN_ARCH=old RN_JS_ENGINE=jsc` (either variable alone works; the default is new architecture on Hermes). A change to the RN binding is tested on the old architecture and on JavaScriptCore, not only the default.

## Tester apps and e2e

| App | Location | E2E framework |
| :-- | :-- | :-- |
| Native Android (Compose) | `examples/android` | AndroidJUnit, instrumented |
| Native iOS (SwiftUI) | `examples/ios` | XCTest + XCUITest |
| React Native (Expo) | `examples/rn` | Detox; Playwright for RN Web |
| Flutter | `examples/flutter` | `integration_test` |
| Ionic / Capacitor | `examples/ionic` | Maestro flows (native), Playwright (web) |

Also:

- `js/core/e2e` is the JS core's Playwright suite (`make test-js-e2e`).
- `make docs-smoke` checks the built website.
- `test-server/` is the local origin the tests fetch from. `make fixtures` generates the test media (needs ffmpeg).
- `cpp/tester-plugins` holds example C++ extensions, the SQLite adapters among them. They are compiled into every tester app to prove registration by name works on every host. They are examples to copy, not part of the core.

## Packages reach tester apps through local registries

Tester apps consume our packages exactly as a user would: by name and version, from a registry. Never point one at source with `file:`, `path:` or a symlink. (The website's `file:../js/core` link is the one exception.)

| Ecosystem | Local registry | Publish |
| :-- | :-- | :-- |
| npm | Verdaccio, `localhost:4873` | `make publish-local-npm` |
| pub | unpub, `localhost:4000` (needs MongoDB) | `make publish-local-pub` |
| Maven | `~/.m2` (mavenLocal) | `make build-aar` |
| CocoaPods | `~/.cocoapods/repos/media-cache-local` | `make build-xcframework` |
| SwiftPM | in-repo `dist/` | `make build-xcframework` |

- `make publish-local` publishes everything. `make install-test-apps` and the `install-test-app-*` targets install into the apps, and the e2e targets depend on them.
- **Republishing the same version replaces it.** Don't bump a version to get new code into a tester app. The install targets also clear lockfile entries and package caches, because a package manager otherwise keeps serving the old bytes for an unchanged version.
- Registry daemons: `make verdaccio-start` / `-status` / `-stop`, and the same for `unpub-*`.
- Versions live only in `versions.env`. Change them there, then run `make bump-versions`. Never hand-edit a version in a manifest.

## The Makefile is the interface

The header of the `Makefile` lists every target. Use them rather than raw `gradle`, `xcodebuild`, `pod`, `flutter` or `npm` invocations: they encode ordering, caching and environment that are easy to get wrong.

| Need | Target |
| :-- | :-- |
| Unit tests | `make test-unit`, or `test-js`, `test-cpp`, `test-kotlin`, `test-dart` |
| Browser e2e | `make test-js-e2e`, `make e2e-web` |
| Device e2e | `make e2e-android`, `make e2e-ios`, or per app: `e2e-rn-ios`, `e2e-flutter-android`, … |
| Everything | `make test-all` |
| Run a tester app | `make launch-test-app-*` (e.g. `launch-test-app-ios`, `launch-test-app-rn-android`) |
| Build an Android tester APK without an emulator, then check it for 16 KB pages | `make build-test-app-android`, or `build-test-app-{ionic,flutter,rn}-android`; `make check-16kb ARGS=<apk|aar>` for any other |
| Docs | `make docs`, `make gen-api ARGS="--only <package>"` |

- If you need a command repeatedly and there's no target for it, add one, with a comment saying why it exists.
- Noisy builds write their full output to `.build-logs/<step>.log`. Look there when a build fails.

## CI: GitHub Actions, triggered manually

The workflows in `.github/workflows` run the same `make` targets in CI. Every one is `workflow_dispatch` only: nothing runs on push or on pull requests. Dispatch one from the Actions tab or with `gh workflow run <file> -f <input>=<value>`, and keep any new workflow manual too.

| Workflow | Runs | Choose with |
| :-- | :-- | :-- |
| `guards.yml` | drift checks (`check-*`, versions), lint and typecheck, docs build and smoke, consumer builds | `only`: `all`, `drift`, `lint`, `docs`, `consumers` |
| `unit.yml` | unit tests | `suite`: `all`, `js`, `cpp`, `kotlin`, `dart`, `browser` |
| `e2e-web.yml` | Playwright for Capacitor Web and RN Web | `suite`: `all`, `ionic`, `rn` |
| `e2e-android.yml` | emulator e2e | `suite`: `all`, `native`, `playback`, `rn`, `flutter`, `ionic`; `api-level`; `rn-arch`: `new`, `old`; `rn-js-engine`: `hermes`, `jsc` |
| `e2e-ios.yml` | simulator e2e | `suite`: `native`, `rn`, `flutter`, `ionic`, `all`; `simulator`; `runner`; `rn-arch`; `rn-js-engine` |

- `e2e-ios.yml` runs on a self-hosted Mac (label `mc-mac`) by default. `runner: github` uses GitHub's macOS runners, which bill at 10× while the repo is private, so dispatch one suite rather than `all`. Manual dispatch is also what keeps the self-hosted runner safe: a workflow triggered by pull requests would run anyone's code on that machine.
## Generated and synced files: edit the source, then regenerate

| Edit this | Then run | Never hand-edit |
| :-- | :-- | :-- |
| `cpp/libmediacache` | `make sync-cpp` | `apple/MediaCacheKit/libmediacache` |
| `versions.env` | `make bump-versions` | versions in podspecs, pubspecs, package.json, gradle, Package.swift |
| `logging/vocabulary.json` | `make gen-log-vocabulary` | the generated log-event and error-code files (`log_events.h`, …) |
| RN shared sources | `make gen-rn-shared` | the copies |
| the TurboModule spec | `make gen-rn-oldarch-spec` | the old-arch base class |
| `js/core` package exports | `make gen-subpath-stubs` | the subpath shims |
| `README.md` | `cd website && npm run sync` | `website/docs` generated pages |

Each generator has a `check-*` twin, which the `guards.yml` workflow runs. Run the relevant checks before you finish, plus `pnpm lint` and `pnpm typecheck` for JS changes.

## Before calling a feature done

- [ ] Implemented in the core, in both cores if it applies to both, and in the C API for the FFI hosts.
- [ ] Exposed in every binding, with the same name and semantics.
- [ ] Configurable for the whole cache and per item where that makes sense, with a default for each.
- [ ] On React / React Native: works on every architecture, both JS engines, JSI and the bridge fallback, with a hook and a `with*` HOC.
- [ ] Tested: core unit, binding unit, integration where layers meet, e2e in every tester app, Playwright if it touches the web.
- [ ] README updated in every platform section; `npm run sync:check` passes; CHANGELOGs updated.
- [ ] Generated files regenerated; relevant `check-*` targets and unit tests pass.
- [ ] `TEST_MATRIX.md` updated if coverage changed.

## Also worth knowing

- **Error codes and log events are one shared vocabulary.** Both live in `logging/vocabulary.json` (documented in `logging/EVENTS.md`) and are generated into every language. Add a code or event there rather than inventing a per-platform one.
- **Disk.** Full Android, iOS and Flutter builds are large. Prefer the narrowest target that proves the change, and `make clean` when space runs short.
- **Reproduce before fixing.** Add a test that fails first. A regression gets a test at the lowest layer that can show it, and in the tester apps if users would have seen it.
