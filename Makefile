# ──────────────────────────────────────────────────────────────
# Test targets for media-cache
#
# Unit tests:
#   make test-js              # JS/TS unit tests (vitest)
#   make test-js-e2e          # JS/TS browser e2e tests (Playwright)
#   make test-cpp             # C++ unit tests (GTest)
#   make test-kotlin          # Kotlin unit tests (Robolectric, no emulator)
#   make test-dart            # Dart unit tests (flutter test)
#   make test-unit            # all unit tests (JS + C++ + Kotlin + Dart)
#
# C++ core distribution (source, consumed via CMake):
#   make build-desktop-example # build the in-repo reference C++ consumer
#   make check-core-headers    # assert the public headers stay nlohmann-free
#   make verify-cpp-consumer   # install + build a throwaway out-of-tree consumer
#
# Capacitor consumers (a stock app from Capacitor's template; CAPACITOR=7 for another major):
#   make verify-capacitor-consumer-android  # Capacitor 8 app → APK, with the local AAR
#   make verify-capacitor-consumer-ios      # Capacitor 8 SPM app → simulator build (Xcode 26+)
#
# Expo consumer (a stock app from Expo's template; EXPO_SDK=53 for another SDK):
#   make verify-rn-expo-consumer   # expo prebuild through the config plugin → pod install
#
# React Native packaging:
#   make gen-rn-shared             # copy what both RN packages need
#   make check-rn-shared           # fail if a generated copy drifted
#   make gen-ios-setup             # copy the setup-ios command into the Capacitor package
#   make check-ios-setup           # fail if that copy drifted
#   make check-entry-parity        # fail if a facade drops an entry/metrics field
#   make verify-rn-standalone      # typecheck the binding from an app without media-cache
#   make check-entry-graphs        # assert media-cache/react-native/hooks stays engine-free
#   make gen-rn-oldarch-spec       # regenerate the old-arch Android base class
#   make check-rn-oldarch-spec     # fail if it drifted from the TurboModule spec
#   make gen-subpath-stubs         # regenerate the exports-less resolver shims
#   make check-subpath-stubs       # fail if a subpath export has no shim
#
# Coverage:
#   make coverage-js          # JS/TS coverage (vitest + v8)
#   make coverage-cpp         # C++ coverage (gcov + lcov)
#   make coverage-swift       # Swift/C++ SDK coverage (llvm-cov)
#   make coverage             # all three + merged HTML report
#
# E2E / integration tests:
#   make e2e-android          # all Android e2e (native + RN + Flutter + Ionic)
#   make e2e-ios              # all iOS e2e (native + RN + Flutter + Ionic)
#   make e2e-web              # all Web e2e (Capacitor Web + RN Web via Playwright)
#   make e2e-all              # all e2e (Android + iOS + Web)
#   make e2e-rn-android       # just React Native on Android
#   make e2e-rn-web           # just RN-Web (expo export → Playwright)
#   make e2e-ionic-web        # just Capacitor Web (vite preview → Playwright)
#   make e2e-flutter-video-android ANDROID_ABIS=arm64-v8a  # just the Flutter video tests (also -ios)
#   make e2e-native-ios       # just native iOS: MediaCacheKit's tests and examples/ios's plugin tests
#   make e2e-ios-demo-plugins # just examples/ios's plugin tests, on the simulator
#
# Everything:
#   make test-all             # unit + e2e (all platforms)
#
# Maintenance:
#   make sync-cpp             # copy libmediacache C++ sources to all SDK targets
#   make verify-tester-plugins # sanity-check tester-plugins symlinks in every test app
#   make check-16kb           # 64-bit .so files 16 KB-aligned (Play, Android 15+); ARGS=<apk|aar|dir>
#   make fetch-sqlite         # pinned SQLite amalgamation the example adapters compile
#                             # (implied by every tester-app build; no need to run by hand)
#   make pack-core            # build + npm pack media-cache              → js/core/*.tgz
#   make pack-rn              # npm pack media-cache-react-native         → js/react-native/*.tgz
#   make pack-capacitor       # build + npm pack media-cache-capacitor    → js/capacitor/*.tgz
#   make pack-all             # all three of the above
#   make install-test-app-rn      # pack-core + pack-rn + npm install <tgz> in examples/rn
#   make install-test-app-ionic   # pack-core + pack-capacitor + npm install <tgz> in examples/ionic
#   make install-test-apps    # both of the above
#   make install-test-app-flutter-ios  # + the local SwiftPM mirror for examples/flutter/ios
#   make publish-local-video-player    # the Flutter video player, from its own checkout (VIDEO_PLAYER_REPO)
#   make install-test-app-ionic-ios    # + the local SwiftPM mirror for examples/ionic/ios
#   make reset-rn-metro       # clear Metro / watchman / haste-map caches (fixes TreeFS errors)
#   make clean                # wipe all build caches (iOS, Android, C++, Flutter)
#
# Documentation site:
#   make gen-api              # API reference for all 5 toolchains → website/
#   make gen-api-list         # show which generators are available on this machine
#   make check-api            # fail if a published subpath has no documented entry
#   make check-web-versions   # fail if the site's version map drifted from versions.env
#   make docs                 # sync-docs + gen-api + docusaurus build
#   make docs-smoke           # Playwright over the built site (tabs, gating, playground)
#
# Launch demo apps (interactive dev - installs modules, starts the test server,
# boots the device, then builds/installs/launches the app in the foreground):
#   make launch-test-app-android          # native Android (Compose)
#   make build-test-app-android           # its APK, no emulator, then check-16kb on it
#   make launch-test-app-ios              # native iOS (SwiftUI)
#   make launch-test-app-rn-android       # React Native on Android (Expo + Metro)
#   make build-test-app-rn-android        # its APK, no emulator, then check-16kb on it
#   make launch-test-app-rn-ios           # React Native on iOS (Expo + Metro)
#   make launch-test-app-rn-web           # React Native on Web (Expo + CORS proxy)
#   make launch-test-app-ionic-android    # Ionic/Capacitor on Android
#   make build-test-app-ionic-android     # its APK, no emulator, then check-16kb on it
#   make launch-test-app-ionic-ios        # Ionic/Capacitor on iOS
#   make launch-test-app-ionic-web        # Ionic/Capacitor on Web (Vite dev)
#   make launch-test-app-flutter-android  # Flutter on Android
#   make build-test-app-flutter-android   # its APK, no emulator, then check-16kb on it
#   make launch-test-app-flutter-ios      # Flutter on iOS
#
# NOTE: The test apps install our packages by name and version from the local
# registries (Verdaccio for npm, unpub for pub, mavenLocal, the local CocoaPods
# spec repo), never through `file:` links or symlinks. This matches what real users
# see, and keeps the source workspace's devDependencies (e.g. @types/react@19) out
# of consumer type resolution.
#
# Log output:
#   Each noisy build phase (gradle, pod install, cap sync, vite build, etc.) is
#   wrapped by scripts/quiet-build.sh → its full output goes to
#     .build-logs/<step>.log
#   and stdout only shows a compact ✓/✗ summary. On failure, the tail of the log
#   is dumped inline so you can see the real error without scrolling. Actual test
#   runs (jest, maestro, flutter test, swift test) keep their normal live output.
#   To watch a build live while it's running:   tail -f .build-logs/<step>.log
#   Under CI ($CI set) it captures too, printing a heartbeat line every minute,
#   and the e2e workflows upload .build-logs/ when a job fails, times out or is
#   cancelled. QUIET_BUILD_VERBOSE=1 streams instead.
#
# Prerequisites:
#   - none for RN: `make e2e-rn-*` starts Metro itself (`make stop-metro` ends
#     it). CI builds the release config instead, which has no Metro at all.
#   - lcov + genhtml for coverage reports (brew install lcov)
#
# The emulator/simulator will be auto-launched if not already running.
#
# Android emulator UX (override at the make command line):
#   HEADLESS=1            no window + software GPU + no audio + no boot anim
#                         (CI-style; faster boot, no Dock icon)
#   VERBOSE_EMULATOR=1    tee `emulator.log` to stdout while waiting for boot
#                         (so a launch crash is visible inline instead of
#                          buried in the log file)
# Defaults: windowed, log → file. Already-running emulators are left alone.
# ──────────────────────────────────────────────────────────────

SHELL := /bin/bash

# The Android SDK under either of its variable names, else Android Studio's default.
ANDROID_HOME := $(or $(ANDROID_HOME),$(ANDROID_SDK_ROOT),$(HOME)/Library/Android/sdk)
export ANDROID_HOME
# Pixel_9_Pro unless set; when it isn't installed, the first AVD that is. Lazy, so
# only targets that start an emulator pay for the lookup.
ifeq ($(origin AVD_NAME),undefined)
AVD_NAME = $(or $(shell avds="$$("$(ANDROID_HOME)/emulator/emulator" -list-avds 2>/dev/null | grep -E '^[A-Za-z0-9._-]+$$')"; \
	{ echo "$$avds" | grep -qx Pixel_9_Pro && echo Pixel_9_Pro; } || echo "$$avds" | head -1),Pixel_9_Pro)
endif
IOS_SIMULATOR ?= iPhone 16 Pro
LCOV_IGNORE_ALL := mismatch,inconsistent,unsupported,format,corrupt,unused,empty,negative,category

# Which Detox configuration the rn suites build and run.
#
# Debug locally: it is the build you already have cached, and Metro gives you a
# readable stack when something throws. CI overrides the Android one to
# `android.emu.release`, because a release APK carries its JS inside it - no
# second server to keep alive beside an emulator on a runner that has already
# run out of memory once.
#
# A release build has its bundle baked in, so Metro is only a prerequisite of
# the debug ones; these decide whether `start-metro` is pulled in below.
RN_DETOX_ANDROID ?= android.emu.debug
RN_DETOX_IOS ?= ios.sim.debug
RN_METRO_ANDROID := $(if $(findstring release,$(RN_DETOX_ANDROID)),,start-metro)
RN_METRO_IOS := $(if $(findstring release,$(RN_DETOX_IOS)),,start-metro)

# The rn suites run new arch on Hermes unless told otherwise. `RN_ARCH=old`
# and `RN_JS_ENGINE=jsc`, alone or together, build the tester as old arch and
# on JavaScriptCore instead - e.g. `make e2e-rn-ios RN_ARCH=old RN_JS_ENGINE=jsc`
# - and `tier3-jsi-index` fails unless the app is on the runtime asked for.
# The builds read them from the environment make passes its command line into:
# `.detoxrc.js` on Android, the Podfile on iOS. `start-metro` reads
# RN_JS_ENGINE too, because Metro picks the bundle's syntax.

# ── Emulator UX knobs ─────────────────────────────────────────
#
# HEADLESS=1            launch the Android emulator with no window + software
#                       GPU + no audio + no boot animation (a la CI runners).
#                       Faster boot, no Dock icon, but you can't watch the
#                       UI. Default is windowed so you can debug visually.
# VERBOSE_EMULATOR=1    tee `emulator.log` to stdout while we wait for boot,
#                       so a launch-time crash (kernel panic, missing AVD,
#                       Vulkan init failure, etc.) shows up in the make
#                       output instead of getting buried in the log file.
#                       Pair with HEADLESS=0 to see *both* the window and
#                       the log lines.
#
# Examples:
#   make e2e-rn-android                          # windowed, log → file (default)
#   HEADLESS=1 make e2e-rn-android               # CI-style, no window
#   VERBOSE_EMULATOR=1 make e2e-rn-android       # see crash output inline
#   HEADLESS=1 VERBOSE_EMULATOR=1 make e2e-rn-android  # both
#
# Note: these only affect emulators *we* start in `ensure-android-emulator`.
# An already-running emulator (e.g. one you booted from Android Studio's
# AVD Manager) is detected via `adb devices` and left alone - its window
# state was decided at its own launch.
#
# HEADLESS=1 additionally skips `open -a Simulator` in `ensure-ios-simulator`.
# The simulator itself boots either way - the app window is purely for a human
# watching, and asking a CI runner with no display to open it just prints an
# error into the log.
HEADLESS         ?= 0
VERBOSE_EMULATOR ?= 0

ifeq ($(HEADLESS),1)
EMULATOR_FLAGS := -no-snapshot-load -no-window -gpu swiftshader_indirect -no-audio -no-boot-anim
else
EMULATOR_FLAGS := -no-snapshot-load
endif

# Per-target helper: run a noisy build step quietly.
# On success, only a short "→ label (log: …) / ✓ label (Xs)" banner is
# emitted along with tool summary one-liners (BUILD SUCCESSFUL, etc). On
# failure the tail of the log is dumped so the user can see what broke
# without scrolling through MB of Gradle/CMake/Pod chatter.
#
# Full logs persist under .build-logs/<label>.log for each e2e run, so
# `tail -f .build-logs/rn-android-build.log` in another terminal still
# lets you watch a build live while the stdout stays clean.
QUIET := scripts/quiet-build.sh

.PHONY: test-js test-js-e2e test-cpp test-kotlin test-dart test-dart-ffi test-unit test-all \
        build-desktop-example check-core-headers verify-cpp-consumer \
        verify-capacitor-consumer-android verify-capacitor-consumer-ios verify-rn-expo-consumer \
        coverage-js coverage-cpp coverage-swift coverage \
        e2e-all e2e-android e2e-ios e2e-web \
        e2e-native-android e2e-native-ios e2e-android-playback e2e-ios-playback \
        e2e-android-alpha e2e-ios-alpha e2e-ios-demo-plugins \
        e2e-rn-android e2e-rn-ios e2e-rn-web \
        e2e-flutter-android e2e-flutter-ios e2e-flutter-video-android e2e-flutter-video-ios \
        e2e-ionic-android e2e-ionic-ios e2e-ionic-web \
        ensure-android-emulator ensure-ios-simulator \
        start-test-server stop-test-server start-metro stop-metro fixtures \
        sync-cpp verify-tester-plugins fetch-sqlite \
        gen-log-vocabulary check-log-vocabulary check-log-sinks \
        check-default-cache-name \
        gen-rn-shared check-rn-shared check-entry-parity \
        gen-ios-setup check-ios-setup \
        verify-rn-standalone check-entry-graphs \
        gen-rn-oldarch-spec check-rn-oldarch-spec \
        gen-subpath-stubs check-subpath-stubs \
        gen-api gen-api-list check-api docs \
        gen-web-versions check-web-versions \
        build-aar check-16kb build-test-app-android build-test-app-ionic-android \
        build-test-app-flutter-android build-test-app-rn-android \
        build-xcframework build-sdks \
        build-bridges build-bridges-android build-bridges-ios build-bridges-web \
        build-bridge-rn-android build-bridge-capacitor-android build-bridge-flutter-android \
        build-bridge-rn-ios build-bridge-capacitor-ios build-bridge-flutter-ios \
        publish publish-spm publish-pods publish-maven publish-npm publish-pub publish-website website-infra bump-versions \
        publish-local publish-local-npm publish-local-pub publish-local-video-player \
        publish-local-maven publish-local-pods publish-local-spm \
        verdaccio-start verdaccio-stop verdaccio-status verdaccio-restart verdaccio-logs \
        verdaccio-token verdaccio-remint \
        unpub-start unpub-stop unpub-status unpub-restart unpub-logs \
        mongo-status \
        clean-local-registries \
        pack-core pack-rn pack-capacitor pack-all \
        install-test-app-rn install-test-app-ionic install-test-app-flutter install-test-app-flutter-ios install-test-app-ionic-ios install-test-apps \
        launch-test-app-android launch-test-app-ios \
        launch-test-app-rn-android launch-test-app-rn-ios launch-test-app-rn-web \
        launch-test-app-ionic-android launch-test-app-ionic-ios launch-test-app-ionic-web \
        launch-test-app-flutter-android launch-test-app-flutter-ios \
        reset-rn-metro clean clean-all clean-actions-runner

# Tarball locations - derived from each package's "version" field. Bump these
# (or query them dynamically) if you cut a new version of any of these packages.
MEDIA_CACHE_VERSION := 1.0.0
RN_SDK_VERSION      := 1.0.1
CAPACITOR_VERSION   := 1.0.1
# CMediaCache + MediaCacheKit + the AAR, which always share one version.
NATIVE_VERSION      := 1.0.1
MEDIA_CACHE_TGZ := js/core/media-cache-$(MEDIA_CACHE_VERSION).tgz
RN_SDK_TGZ      := js/react-native/media-cache-react-native-$(RN_SDK_VERSION).tgz
CAPACITOR_TGZ   := js/capacitor/media-cache-capacitor-$(CAPACITOR_VERSION).tgz

# ── JS unit tests (vitest) ────────────────────────────────────
#
# The suite reads js/core/dist: subpath-stubs asserts every published stub
# resolves to a real file, and js/react-native imports `media-cache/react-native`
# through the exports map, which points into dist. turbo.json declares
# `test dependsOn build`, but the root `test` script runs vitest directly, so
# turbo never applies it - on a fresh clone `pnpm test` fails with 20 missing
# stubs and an unresolvable package.
#
# A file target rather than a phony one: rebuilding tsup before every run would
# add ~25s to the local loop for no gain when dist is already there.
JS_CORE_DIST := js/core/dist/index.cjs

$(JS_CORE_DIST):
	@echo "→ building js/core (dist missing)"
	@cd js/core && pnpm run build

# The root vitest run includes website/vitest.config.ts. Those tests import no
# Docusaurus at all, but vite always resolves the nearest tsconfig for its
# esbuild transform, and website/tsconfig.json extends "@docusaurus/tsconfig" -
# unresolvable until website/node_modules exists. The website sits outside the
# pnpm workspace (js/* only), so a root `pnpm install` never creates it.
#
# Keyed on npm's own marker rather than the directory, which survives as an
# empty husk, and on the lockfile so a dependency bump reinstalls.
WEBSITE_DEPS := website/node_modules/.package-lock.json

$(WEBSITE_DEPS): website/package-lock.json
	@echo "→ installing website deps (vitest covers the site's routing logic)"
	@cd website && npm ci

test-js: $(JS_CORE_DIST) $(WEBSITE_DEPS)
	pnpm test

# ── JS browser e2e tests (Playwright) ────────────────────────

# Depends on `fixtures` so a missing ffmpeg fails once, up front, with the
# install hint - rather than four times inside Playwright's collection phase,
# where each video spec generates them on demand and reports the same failure
# as an error in an unrelated-looking line of test code.
test-js-e2e: fixtures
	cd js/core && pnpm exec playwright test

# ── C++ unit tests (GTest) ───────────────────────────────────

test-cpp:
	@mkdir -p cpp/libmediacache/build
	cd cpp/libmediacache/build && cmake .. -DCMAKE_BUILD_TYPE=Debug && cmake --build . -j$$(sysctl -n hw.ncpu 2>/dev/null || nproc) && ctest --output-on-failure

# ── Kotlin unit tests (JUnit + Robolectric) ──────────────────
# Robolectric stubs the Android framework in-process, so this needs a JDK and
# nothing else - no emulator, no connected device. Distinct from
# `e2e-native-android`, which is the instrumented suite.

test-kotlin:
	./gradlew :media-cache:testDebugUnitTest

# ── Dart unit tests ──────────────────────────────────────────
# `flutter test`, not `dart test`: media_cache is a Flutter plugin and its test
# tree imports the Flutter SDK. Pure `dart` resolves neither.

test-dart:
	cd dart/media_cache && flutter pub get && flutter test

# The desktop FFI tests - worker isolates, Dart extensions - drive a shared
# build of the core, which plain `flutter test` has no copy of, so it skips them.
DART_FFI_CORE := cpp/libmediacache/build-shared
DART_FFI_LIB := $(CURDIR)/$(DART_FFI_CORE)/libmediacache$(if $(filter Darwin,$(shell uname -s)),.dylib,.so)

test-dart-ffi:
	cmake -S cpp/libmediacache -B $(DART_FFI_CORE) -DCMAKE_BUILD_TYPE=Release \
		-DMC_BUILD_SHARED=ON -DMC_BUILD_TESTS=OFF -DMC_INSTALL=OFF
	cmake --build $(DART_FFI_CORE) --target mediacache -j$$(sysctl -n hw.ncpu 2>/dev/null || nproc)
	cd dart/media_cache && flutter pub get && MEDIACACHE_LIBRARY_PATH=$(DART_FFI_LIB) flutter test test/ffi

# ── C++ core distribution (source, via CMake) ────────────────
# The core is also consumable by pure-C++ projects through FetchContent / CPM /
# find_package. Nothing else in this repo exercises that path - every SDK
# compiles the sources directly - so these three targets are what keep it alive.

# The in-repo reference consumer: links MediaCache::curl_http the same way an
# external add_subdirectory consumer would.
build-desktop-example:
	cmake -S cpp/desktop_example -B cpp/desktop_example/build -DCMAKE_BUILD_TYPE=Release
	cmake --build cpp/desktop_example/build -j$$(sysctl -n hw.ncpu 2>/dev/null || nproc)

# The public headers must stay free of nlohmann: it's a PRIVATE, build-time-only
# dependency, and external consumers of the installed library get neither its
# headers nor its linkage. A stray include here would break every one of them.
#
# The rg probe is not ceremony: without it a missing rg exits 127, the `if`
# below reads false, and the check reports success having inspected nothing.
# A silent pass is worse than no check, and rg is absent from some CI images.
check-core-headers:
	@command -v rg >/dev/null 2>&1 || { echo "❌ check-core-headers needs ripgrep (rg) on PATH"; exit 1; }
	@if rg -n '#include[[:space:]]*[<"]nlohmann|nlohmann::' cpp/libmediacache/include >/dev/null 2>&1; then \
		echo "❌ nlohmann leaked into a public header:"; \
		rg -n '#include[[:space:]]*[<"]nlohmann|nlohmann::' cpp/libmediacache/include; \
		exit 1; \
	fi
	@echo "✅ public headers are nlohmann-free."

# Full out-of-tree check: install to a temp prefix and build a throwaway
# consumer against both find_package and FetchContent.
verify-cpp-consumer: check-core-headers
	./scripts/verify_cpp_consumer.sh

# The Ionic tester app pins one Capacitor major and carries tester-only native
# code; this builds an app straight from Capacitor's template instead, on the
# newest major unless CAPACITOR says otherwise.
CAPACITOR ?= 8
verify-capacitor-consumer-android: build-aar publish-local-npm
	$(CAPACITOR_JAVA) ./scripts/verify_capacitor_consumer.sh android $(CAPACITOR)

verify-capacitor-consumer-ios: publish-local-spm publish-local-npm
	./scripts/verify_capacitor_consumer.sh ios $(CAPACITOR)

# The RN tester app keeps ios/ in git, so the Expo config plugin never runs
# there. This prebuilds an app from Expo's template on the latest SDK (EXPO_SDK
# picks another) and pod-installs through the Podfile the plugin wrote.
# BUILD=1 also builds it for the simulator.
EXPO_SDK ?=
verify-rn-expo-consumer: build-xcframework publish-local-npm
	./scripts/verify_rn_expo_consumer.sh $(EXPO_SDK)

# ── All unit tests ───────────────────────────────────────────

test-unit:
	@failed=""; \
	for suite in test-js test-js-e2e test-cpp test-kotlin test-dart test-dart-ffi; do \
		echo ""; echo "━━━ $$suite ━━━"; echo ""; \
		if $(MAKE) $$suite; then \
			echo "✅ $$suite passed"; \
		else \
			echo "❌ $$suite FAILED"; \
			failed="$$failed $$suite"; \
		fi; \
	done; \
	echo ""; echo "━━━ Summary ━━━"; \
	if [ -z "$$failed" ]; then \
		echo "All unit test suites passed."; \
	else \
		echo "FAILED:$$failed"; exit 1; \
	fi

# ── Coverage: JS/TS (vitest + v8) ───────────────────────────

coverage-js:
	@mkdir -p coverage/js
	pnpm run test:coverage

# ── Coverage: C++ (gcov + lcov) ─────────────────────────────

coverage-cpp:
	@mkdir -p coverage/cpp cpp/libmediacache/build-cov
	cd cpp/libmediacache/build-cov && \
		cmake .. -DCMAKE_BUILD_TYPE=Debug -DMC_COVERAGE=ON && \
		cmake --build . -j$$(sysctl -n hw.ncpu 2>/dev/null || nproc) && \
		(ctest --output-on-failure || echo "⚠️  Some tests failed - collecting coverage anyway")
	lcov --capture --directory cpp/libmediacache/build-cov \
		--output-file coverage/cpp/raw.info \
		--ignore-errors $(LCOV_IGNORE_ALL)
	lcov --remove coverage/cpp/raw.info \
		'*/googletest/*' '*/nlohmann/*' '*/tests/*' '/usr/*' \
		--output-file coverage/cpp/lcov.info \
		--ignore-errors $(LCOV_IGNORE_ALL)
	@rm -f coverage/cpp/raw.info
	@echo ""; lcov --summary coverage/cpp/lcov.info --ignore-errors $(LCOV_IGNORE_ALL) 2>&1 | tail -4

# ── Coverage: Swift/C++ SDK (llvm-cov) ──────────────────────

coverage-swift: sync-cpp
	@mkdir -p coverage/swift
	@cd apple/MediaCacheKit && \
	swift test --enable-code-coverage 2>&1 | tail -5 && \
	profdata=$$(find .build -name 'default.profdata' 2>/dev/null | head -1) && \
	builddir=$$(echo "$$profdata" | sed 's|/codecov/default.profdata$$||') && \
	testbin=$$(find "$$builddir" -name 'MediaCacheKitPackageTests' -type f -perm +111 ! -path '*/DWARF/*' 2>/dev/null | head -1) && \
	if [ -z "$$profdata" ] || [ -z "$$testbin" ]; then \
		echo "❌ Could not find profdata ($$profdata) or test binary ($$testbin)"; exit 1; \
	fi && \
	echo "📊 profdata: $$profdata" && \
	echo "📊 testbin:  $$testbin" && \
	xcrun llvm-cov export -format=lcov \
		-instr-profile="$$profdata" "$$testbin" \
		> ../coverage/swift/lcov.info && \
	echo "" && xcrun llvm-cov report \
		-instr-profile="$$profdata" "$$testbin" 2>&1 | tail -10

# ── Coverage: umbrella (merge + HTML) ───────────────────────

coverage:
	@rm -rf coverage
	@$(MAKE) coverage-js coverage-cpp coverage-swift
	@mkdir -p coverage/html
	@lcov_args=""; \
	for f in coverage/js/lcov.info coverage/cpp/lcov.info coverage/swift/lcov.info; do \
		if [ -f "$$f" ]; then lcov_args="$$lcov_args --add-tracefile $$f"; fi; \
	done; \
	if [ -z "$$lcov_args" ]; then \
		echo "❌ No coverage files found"; exit 1; \
	fi; \
	lcov $$lcov_args -o coverage/merged.info --ignore-errors $(LCOV_IGNORE_ALL) && \
	genhtml coverage/merged.info -o coverage/html --ignore-errors $(LCOV_IGNORE_ALL) 2>&1 | tail -5
	@echo ""
	@echo "══════════════════════════════════════════════"
	@echo "  Coverage report: coverage/html/index.html"
	@echo "══════════════════════════════════════════════"

# ── Everything (unit + e2e) ──────────────────────────────────

test-all:
	@failed=""; \
	for suite in test-js test-js-e2e test-cpp $(SUITES_ANDROID) $(SUITES_IOS); do \
		echo ""; echo "━━━ $$suite ━━━"; echo ""; \
		if $(MAKE) $$suite; then \
			echo "✅ $$suite passed"; \
		else \
			echo "❌ $$suite FAILED"; \
			failed="$$failed $$suite"; \
		fi; \
	done; \
	echo ""; echo "━━━ Summary ━━━"; \
	if [ -z "$$failed" ]; then \
		echo "All suites passed."; \
	else \
		echo "FAILED:$$failed"; exit 1; \
	fi

# ── Test server (TTL & ETag fixture endpoints) ───────────────

# Real video fixtures for the video e2e sweep.
# Output (test-server/media/, ~14 MB) is gitignored; the script no-ops when
# its own hash matches the last run's stamp, so this is cheap to depend on.
fixtures:
	@./scripts/generate_test_media.sh

# Metro - the dev server a *debug* React Native build fetches its JS bundle from
# at launch. It was a manual prerequisite ("have `npm start` running in another
# terminal"), which is fine until you forget: the app installs, launches, and
# every Detox test fails on a connection error that says nothing about Metro.
#
# Started the way start-test-server is, and left running afterwards for the same
# reason - the next run reuses it. `make stop-metro` when you want it gone.
# Metro, not the app, decides which engine a debug bundle is transformed for
# (see examples/rn/app.config.js), so a Metro started for Hermes serves a JSC
# build a bundle it cannot parse. The engine it was started for is kept in
# `metro.engine`, and a mismatch restarts it. No file means Hermes: a Metro
# started by hand with `npm start` is a default one.
RN_METRO_ENGINE := $(or $(RN_JS_ENGINE),hermes)
RN_METRO_ENGINE_FILE := examples/rn/metro.engine

start-metro:
	@running_engine=$$(cat $(RN_METRO_ENGINE_FILE) 2>/dev/null || echo hermes); \
	if curl -sf http://localhost:8081/status 2>/dev/null | grep -q 'packager-status:running' && \
		[ "$$running_engine" = "$(RN_METRO_ENGINE)" ]; then \
		echo "📦 Metro already running on port 8081 ($(RN_METRO_ENGINE))."; \
	else \
		if lsof -i :8081 -sTCP:LISTEN >/dev/null 2>&1; then \
			if curl -sf http://localhost:8081/status 2>/dev/null | grep -q 'packager-status:running'; then \
				echo "📦 Metro is serving $$running_engine bundles; restarting it for $(RN_METRO_ENGINE)..."; \
			else \
				echo "📦 Port 8081 held by something that isn't Metro – stopping it..."; \
			fi; \
			kill $$(lsof -t -i :8081) 2>/dev/null || true; \
			sleep 1; \
		fi; \
		echo "📦 Starting Metro for $(RN_METRO_ENGINE) (log: examples/rn/metro.log)..."; \
		echo "$(RN_METRO_ENGINE)" > $(RN_METRO_ENGINE_FILE); \
		( cd examples/rn && RN_JS_ENGINE=$(RN_METRO_ENGINE) exec npm start >metro.log 2>&1 ) & \
		for _ in $$(seq 1 60); do \
			if curl -sf http://localhost:8081/status 2>/dev/null | grep -q 'packager-status:running'; then \
				echo "   Metro ready."; exit 0; \
			fi; \
			sleep 2; \
		done; \
		echo "   ❌ Metro did not come up within 120s. Last 20 lines of examples/rn/metro.log:"; \
		tail -20 examples/rn/metro.log; \
		exit 1; \
	fi

stop-metro:
	@rm -f $(RN_METRO_ENGINE_FILE)
	@if lsof -i :8081 -sTCP:LISTEN >/dev/null 2>&1; then \
		kill $$(lsof -t -i :8081) 2>/dev/null || true; \
		echo "📦 Metro stopped."; \
	else \
		echo "📦 Metro is not running."; \
	fi

start-test-server: fixtures
	@if lsof -i :4567 -sTCP:LISTEN >/dev/null 2>&1; then \
		echo "🌐 Restarting test server on port 4567..."; \
		kill $$(lsof -t -i :4567) 2>/dev/null || true; \
		sleep 1; \
	else \
		echo "🌐 Starting test server on port 4567..."; \
	fi; \
	node test-server/index.js >test-server/server.log 2>&1 & \
	sleep 1; \
	if lsof -i :4567 -sTCP:LISTEN >/dev/null 2>&1; then \
		echo "   Test server ready (pid $$(lsof -t -i :4567))."; \
	else \
		echo "   ❌ Test server failed to start. Log:"; \
		cat test-server/server.log; \
		exit 1; \
	fi

stop-test-server:
	@if lsof -i :4567 -sTCP:LISTEN >/dev/null 2>&1; then \
		kill $$(lsof -t -i :4567) 2>/dev/null || true; \
		echo "🌐 Test server stopped."; \
	fi

# ── Generate the logging vocabulary for all five languages ───
#
# `logging/vocabulary.json` is the single source of truth for log levels, event
# names, context field names and error codes. The generator emits matching
# constants for TypeScript, C/C++, Kotlin, Swift and Dart so a field renamed in
# one place cannot silently diverge in the other four. `check-log-vocabulary`
# fails if a generated file was hand-edited or the registry was changed without
# regenerating - wire it into CI alongside `sync-docs --check`.

gen-log-vocabulary:
	@node scripts/gen-log-vocabulary.mjs
	@$(MAKE) --no-print-directory sync-cpp

check-log-vocabulary:
	@node scripts/gen-log-vocabulary.mjs --check

# Keeps the SDKs and the bridges off the platform loggers - see the script for
# what it covers and the two ways out of it.
check-log-sinks:
	@./scripts/check-log-sinks.sh

# Keeps the five surfaces agreeing on one default cache name, and keeps call
# sites from re-spelling it. They already drifted once: Swift said `MediaCache`
# where its own bridges said `mediacache`, pointing one app at two directories.
check-default-cache-name:
	@./scripts/check-default-cache-name.sh

# ── Generate the API reference for every publishable module ──
#
# Five toolchains - TypeDoc, Doxygen+Moxygen, DocC, Dokka, dartdoc - writing
# into the Docusaurus site. TypeScript and C become site pages (Markdown under
# website/api/); Swift, Kotlin and Dart ship as their generators' own HTML under
# website/static/api/. See scripts/gen-api.mjs for why the split exists.
#
# Every generator is optional: a machine without Doxygen still regenerates the
# rest. `gen-api-list` says what is available and what is missing.
#
# Output is gitignored - it is ~30 MB of derived files, regenerated in CI ahead
# of the docs build. `make docs` is the one command that does the whole thing.
#
# Regenerating one package is much faster than all seven, and the selector is
# the package's own name:
#
#   make gen-api                              # everything available
#   make gen-api ARGS="--only media-cache"    # just the JS core
#   make gen-api ARGS="--only swift,libmediacache"
#
# Aliases are accepted and case-insensitive - `swift`, `ios` and `MediaCacheKit`
# all name the same generator. `make gen-api-list` prints them.

gen-api:
	@node scripts/gen-api.mjs $(ARGS)

gen-api-list:
	@node scripts/gen-api.mjs --list

# The cheap half of "is the reference current?" - catches a subpath added to
# package.json that nobody added an entry point for. Wire into CI next to
# `sync-docs --check`; it needs no toolchains and runs in milliseconds.
check-api:
	@node scripts/gen-api.mjs --check

# Depends on the core build because the site imports it: the playground page is
# a real `MediaCache` against a simulated origin, wired up through
# `media-cache/react`, and npm resolves that to js/core/dist - which is
# gitignored, so on a clean checkout it has to be built before Docusaurus can
# bundle the page.
# GEN_API_ARGS=--all makes a missing generator an error (publish-website).
docs: $(JS_CORE_DIST)
	@cd website && npm run sync
	@$(MAKE) --no-print-directory gen-api ARGS="$(GEN_API_ARGS)"
	@cd website && npm run build

# ── Docs smoke test (Playwright over a served build) ──────────
#
# Covers what unit tests cannot: platform-tab gating, sidebar filtering, the
# ?platform= round trip, and the playground actually playing a video and moving
# the cache counters.
#
# Runs against a production build rather than the dev server, and not only
# because it matches what readers get: the dev server compiles routes lazily,
# so first paint on a cold route is slower than the whole build.
#
# Served with python3 rather than `docusaurus serve`, which can hang before it
# ever binds when its update notifier cannot write to ~/.config - a static
# directory needs no framework anyway. `--directory` rather than `cd && ...`:
# backgrounding a compound makes $! the subshell, so the trap killed the wrapper
# and orphaned the server, leaving the port held for the next run.
#
# No `pkill -f "http.server …"` as a fallback: on Linux that pattern matches
# this recipe's own shell, and dash re-entered the trap until it segfaulted.
#
# Assumes a build is present and does NOT make one: the build needs `gen-api`
# and its toolchains, and quietly rebuilding here would hide which step failed.
# Run `make docs docs-smoke` on a clean checkout, or in CI.
DOCS_SMOKE_PORT ?= 3777

docs-smoke: $(WEBSITE_DEPS)
	@test -f website/build/index.html \
	  || { echo "✗ no build to test - run 'make docs' first (or 'make docs docs-smoke')"; exit 1; }
	@cd website && npx playwright install chromium >/dev/null 2>&1 || true
	@python3 -m http.server $(DOCS_SMOKE_PORT) --directory website/build >/dev/null 2>&1 & \
	  server_pid=$$!; \
	  trap 'trap - EXIT INT TERM; kill $$server_pid 2>/dev/null; true' EXIT INT TERM; \
	  for i in $$(seq 1 30); do \
	    curl -sf -o /dev/null http://localhost:$(DOCS_SMOKE_PORT)/ && break; \
	    sleep 1; \
	  done; \
	  curl -sf -o /dev/null http://localhost:$(DOCS_SMOKE_PORT)/ \
	    || { echo "✗ static server never bound port $(DOCS_SMOKE_PORT)"; exit 1; }; \
	  cd website && DOCS_SMOKE_PORT=$(DOCS_SMOKE_PORT) node scripts/docs-smoke.mjs

# ── Copy what both React Native packages need ────────────────
#
# The two RN packages are one engine each and neither may import the other, so
# the few things both need - the backend contract, the buffer bar, the byte→
# timeline mapping - are copied between them. Generated, so they cannot drift.

gen-rn-shared:
	@node scripts/gen-rn-shared.mjs

check-rn-shared:
	@node scripts/gen-rn-shared.mjs --check

# Apps on CocoaPods resolve MediaCacheKit from our spec repo. The RN package's
# `setup-ios` command adds its source line to the Podfile; Capacitor ships the
# same command, copied, because neither package depends on the other.

gen-ios-setup:
	@node scripts/gen-ios-setup.mjs

check-ios-setup:
	@node scripts/gen-ios-setup.mjs --check

check-entry-parity:
	@node scripts/check-entry-field-parity.mjs

# New arch gets its abstract base from codegen; old arch gets nothing, so the
# same surface is generated from the same TurboModule spec. Hand-mirroring it
# drifted silently - our example app is new-arch, so only a consuming app on
# `newArchEnabled=false` ever saw the "overrides nothing" compile error.

gen-rn-oldarch-spec:
	@node scripts/gen-rn-oldarch-spec.mjs

check-rn-oldarch-spec:
	@node scripts/gen-rn-oldarch-spec.mjs --check

# Every `media-cache/…` subpath needs a directory to resolve through for
# bundlers that don't read `exports` - Metro's default up to RN 0.78 / Expo 52.
# Committed, not built, because turbo only caches dist/.

gen-subpath-stubs:
	@node scripts/gen-subpath-stubs.mjs

check-subpath-stubs:
	@node scripts/gen-subpath-stubs.mjs --check

# Packs the binding and typechecks it from a scratch app that has react,
# react-native and deliberately no media-cache - the only way to catch a type
# import of the core, which resolves fine inside the monorepo.
verify-rn-standalone:
	@./scripts/verify_rn_standalone.sh

# Walks the built chunk graph and asserts what each subpath entry may reach.
# `media-cache/react-native/hooks` is engine-free only as long as nothing it
# imports leads back to MediaCache, and Metro would bundle the engine
# without complaining. Needs `make build-js` first - it reads dist/.
check-entry-graphs:
	@node scripts/check_entry_graphs.mjs

# ── Sync C++ sources to all SDK targets ──────────────────────

sync-cpp:
	@# Run the sync to completion and capture its output, THEN test it. Piping
	@# straight into `grep -q` used to SIGPIPE the script the moment the first
	@# 'updated' line matched (grep exits early → closed pipe kills `tee` and the
	@# script), so header syncing - which runs after src/ - got cut off and the
	@# MediaCacheKit headers went stale. Buffering avoids the early close.
	@out="$$(./scripts/sync_libmediacache.sh 2>&1)"; status=$$?; \
	printf '%s\n' "$$out"; \
	if [ $$status -ne 0 ]; then exit $$status; fi; \
	if printf '%s\n' "$$out" | grep -q 'updated'; then \
		echo "🔄 C++ sources changed - clearing Xcode DerivedData to force recompile..."; \
		./scripts/clean_derived_data.sh; \
	fi

# ── Verify tester-plugins symlinks ────────────────────────────
#
# Every tester app pulls the shared demo_plugins.{cpp,h} via a relative
# symlink into `tester-plugins/`. If a dev accidentally commits a copy
# instead of the symlink (e.g. after an editor "refactor" or a git
# checkout on a filesystem that doesn't preserve symlinks), the plugin
# e2e tests silently drift. This target fails loudly when that happens.
#
# Symmetric with `sync-cpp`, but the tester plugins never need copying -
# they already live in a single canonical location and every test app
# just points at it.
PLUGIN_LINKS := \
	examples/ios/DemoPlugins/demo_plugins.cpp \
	examples/ios/DemoPlugins/demo_plugins.h \
	examples/ios/DemoPlugins/demo_eviction_policies.cpp \
	examples/ios/DemoPlugins/demo_eviction_policies.h \
	examples/android/app/src/main/cpp/demo_plugins.cpp \
	examples/android/app/src/main/cpp/demo_plugins.h \
	examples/android/app/src/main/cpp/demo_eviction_policies.cpp \
	examples/android/app/src/main/cpp/demo_eviction_policies.h \
	examples/rn/ios/DemoPlugins/demo_plugins.cpp \
	examples/rn/ios/DemoPlugins/demo_plugins.h \
	examples/rn/ios/DemoPlugins/demo_eviction_policies.cpp \
	examples/rn/ios/DemoPlugins/demo_eviction_policies.h \
	examples/rn/android/app/src/main/cpp/demo_plugins.cpp \
	examples/rn/android/app/src/main/cpp/demo_plugins.h \
	examples/rn/android/app/src/main/cpp/demo_eviction_policies.cpp \
	examples/rn/android/app/src/main/cpp/demo_eviction_policies.h \
	examples/flutter/demo_plugins/ios/demo_plugins/Sources/demo_plugins/demo_plugins.cpp \
	examples/flutter/demo_plugins/ios/demo_plugins/Sources/demo_plugins/demo_plugins.h \
	examples/flutter/demo_plugins/ios/demo_plugins/Sources/demo_plugins/demo_eviction_policies.cpp \
	examples/flutter/demo_plugins/ios/demo_plugins/Sources/demo_plugins/demo_eviction_policies.h \
	examples/flutter/android/app/src/main/cpp/demo_plugins.cpp \
	examples/flutter/android/app/src/main/cpp/demo_plugins.h \
	examples/flutter/android/app/src/main/cpp/demo_eviction_policies.cpp \
	examples/flutter/android/app/src/main/cpp/demo_eviction_policies.h \
	examples/ionic/ios/DemoPlugins/Sources/DemoPluginsNative/demo_plugins.cpp \
	examples/ionic/ios/DemoPlugins/Sources/DemoPluginsNative/demo_plugins.h \
	examples/ionic/ios/DemoPlugins/Sources/DemoPluginsNative/demo_eviction_policies.cpp \
	examples/ionic/ios/DemoPlugins/Sources/DemoPluginsNative/demo_eviction_policies.h \
	examples/ionic/android/app/src/main/cpp/demo_plugins.cpp \
	examples/ionic/android/app/src/main/cpp/demo_plugins.h \
	examples/ionic/android/app/src/main/cpp/demo_eviction_policies.cpp \
	examples/ionic/android/app/src/main/cpp/demo_eviction_policies.h \
	examples/ios/DemoPlugins/sqlite_adapters_example.cpp \
	examples/ios/DemoPlugins/sqlite_adapters_example.h \
	examples/android/app/src/main/cpp/sqlite_adapters_example.cpp \
	examples/android/app/src/main/cpp/sqlite_adapters_example.h \
	examples/rn/ios/DemoPlugins/sqlite_adapters_example.cpp \
	examples/rn/ios/DemoPlugins/sqlite_adapters_example.h \
	examples/rn/android/app/src/main/cpp/sqlite_adapters_example.cpp \
	examples/rn/android/app/src/main/cpp/sqlite_adapters_example.h \
	examples/flutter/demo_plugins/ios/demo_plugins/Sources/demo_plugins/sqlite_adapters_example.cpp \
	examples/flutter/demo_plugins/ios/demo_plugins/Sources/demo_plugins/sqlite_adapters_example.h \
	examples/flutter/android/app/src/main/cpp/sqlite_adapters_example.cpp \
	examples/flutter/android/app/src/main/cpp/sqlite_adapters_example.h \
	examples/ionic/ios/DemoPlugins/Sources/DemoPluginsNative/sqlite_adapters_example.cpp \
	examples/ionic/ios/DemoPlugins/Sources/DemoPluginsNative/sqlite_adapters_example.h \
	examples/ionic/android/app/src/main/cpp/sqlite_adapters_example.cpp \
	examples/ionic/android/app/src/main/cpp/sqlite_adapters_example.h

# The SQLite amalgamation the example adapters compile against. Not vendored (see
# scripts/fetch_sqlite.sh) and git-ignored, so it is absent on any fresh checkout
# - which is every CI run. Left as a manual step it took the whole Flutter suite
# down: all seven specs failed to load, each one a `CMake Error: SQLite
# amalgamation missing`. A file target fetches it once and costs nothing after.
SQLITE_AMALGAMATION := cpp/tester-plugins/third_party/sqlite3/sqlite3.c

$(SQLITE_AMALGAMATION):
	@./scripts/fetch_sqlite.sh

fetch-sqlite: $(SQLITE_AMALGAMATION)

# The keystore every examples/rn Android build signs with - debug *and* release,
# since `signingConfigs.release` points at the debug one (a demo app, never
# shipped). `app/build.gradle` names the file, the alias and the passwords, so
# these values are not a choice; they are the canonical Android debug key, known
# to everyone and worth nothing.
#
# Git-ignored alongside `build/` and `local.properties`, i.e. treated as local
# junk - which it is, except that without it Gradle stops at
# `validateSigningRelease: Keystore file ... not found`. That is every fresh
# clone as well as every CI run, so generate it rather than documenting it.
RN_DEBUG_KEYSTORE := examples/rn/android/app/debug.keystore

$(RN_DEBUG_KEYSTORE):
	@echo "🔑 Generating the examples/rn debug keystore..."
	@keytool -genkeypair -v -storetype PKCS12 -keystore $@ \
		-alias androiddebugkey -storepass android -keypass android \
		-keyalg RSA -keysize 2048 -validity 10000 \
		-dname "CN=Android Debug,O=Android,C=US" >/dev/null

# Hung off verify-tester-plugins because that target already gates every build
# that compiles a tester app's native code, so there is one place to keep in sync
# rather than seventeen prerequisite lists. The symlinks under
# tester-plugins/third_party/ are still not checked in the body below: they point
# into the fetched directory, and the fetch is now the prerequisite that makes
# them resolvable at all.
verify-tester-plugins: $(SQLITE_AMALGAMATION)
	@failed=""; \
	for link in $(PLUGIN_LINKS); do \
		if [ ! -L "$$link" ]; then \
			echo "❌ missing symlink: $$link"; \
			failed="yes"; \
		elif [ ! -e "$$link" ]; then \
			echo "❌ dangling symlink: $$link → $$(readlink $$link)"; \
			failed="yes"; \
		fi; \
	done; \
	if [ -n "$$failed" ]; then \
		echo ""; \
		echo "Fix with: cd <test-app>/<dir> && ln -sf <relpath-to-tester-plugins>/demo_{plugins,eviction_policies}.{cpp,h} ."; \
		exit 1; \
	fi; \
	echo "✅ $$(echo $(PLUGIN_LINKS) | wc -w | tr -d ' ') tester-plugin symlinks valid"

# ── Build native SDKs as publishable artifacts ────────────────
#
# `build-aar` publishes media-cache-android as `dev.mediacache:media-cache:$(NATIVE_VERSION)`
# to the user's local Maven repo (~/.m2). The resulting AAR bundles
# libmediacache_jni.so, libc++_shared.so, and the prefab module with the
# full public `mediacache/*.h` C++ plugin header tree - same install path
# downstream Android consumers (Gradle / Kotlin / RN / Flutter / Ionic)
# will go through after the SDK is released. Pre-building the AAR also
# eliminates the prefab CLI 2.1.0 task-ordering race we hit when 4 hybrid
# test apps tried to build `:media-cache-android` from source in parallel.
#
# Incremental: re-publishes only if any libmediacache source, the Kotlin
# SDK sources, or the SDK build script itself is newer than the AAR in
# ~/.m2. Bumping the dependency coordinate / toolchain requires an
# explicit rebuild (the user deletes ~/.m2/.../media-cache-android).
AAR_PATH := $(HOME)/.m2/repository/dev/mediacache/media-cache/$(NATIVE_VERSION)/media-cache-$(NATIVE_VERSION).aar

# Everything we publish to mavenLocal, and nothing anyone else did: ~/.m2 is
# shared with every Maven and Gradle project on the machine, but `dev.mediacache`
# is our group id alone. `clean` removes this so the stamp above cannot outlive
# it and skip the rebuild.
MAVEN_LOCAL_GROUP_DIR := $(HOME)/.m2/repository/dev/mediacache

# Comma-separated ABIs to build the AAR, the SDK's instrumented tests and the
# tester apps' native code for, e.g. ANDROID_ABIS=x86_64 for an emulator; empty
# builds all four. It reaches Gradle as a project property through the
# environment, because `flutter test` has no way to pass one. The AAR records
# what it was built for, so a partial one is rebuilt rather than reused.
ANDROID_ABIS ?=
ifneq ($(ANDROID_ABIS),)
export ORG_GRADLE_PROJECT_mediacacheAbis := $(ANDROID_ABIS)
endif

build-aar:
	@if [ -f "$(AAR_PATH)" ] && [ "$$(cat $(AAR_PATH).abis 2>/dev/null)" = "$(ANDROID_ABIS)" ] && \
	   [ -z "$$(find cpp/libmediacache/src cpp/libmediacache/include android/media-cache/src android/media-cache/build.gradle android/media-cache/CMakeLists.txt build.gradle settings.gradle -newer $(AAR_PATH) 2>/dev/null | head -1)" ]; then \
		echo "✅ media-cache-android AAR up-to-date → $(AAR_PATH)"; \
	else \
		echo "📦 Building & publishing media-cache-android AAR → mavenLocal (dev.mediacache:media-cache:$(NATIVE_VERSION))..."; \
		GRADLE_USER_HOME=$${GRADLE_USER_HOME:-$$HOME/.gradle} ./gradlew :media-cache:publishToMavenLocal -q && \
		echo "$(ANDROID_ABIS)" > $(AAR_PATH).abis && \
		echo "✅ $(AAR_PATH)"; \
	fi
	@./scripts/check_16kb_alignment.sh $(AAR_PATH)

# Google Play rejects apps targeting Android 15+ whose 64-bit native libraries
# aren't aligned for 16 KB pages. Checks the AAR by default; ARGS takes any
# AARs, APKs or directories instead, e.g. a tester app's release APK.
check-16kb:
	./scripts/check_16kb_alignment.sh $(if $(ARGS),$(ARGS),$(AAR_PATH))

# `build-xcframework` produces CMediaCache.xcframework + MediaCacheKit.xcframework
# under dist/ AND publishes them as podspecs to a private CocoaPods spec repo at
# ~/.cocoapods/repos/media-cache-local/ - the iOS analog of `./gradlew
# publishToMavenLocal`. Every e2e-*-ios target depends on this so iOS consumers
# link against the same binary artifact (at a real ABI boundary) that downstream
# users will install via our CocoaPods spec repo or SwiftPM .binaryTarget. Each test app
# Podfile adds `source 'file://~/.cocoapods/repos/media-cache-local'` and declares
# NO explicit MediaCacheKit / CMediaCache pod lines - the hybrid SDK podspecs
# (media-cache-react-native etc.) pull them transitively, exactly as they would
# from the public spec repo (MediaCacheDev/podspecs). See scripts/build_xcframework.sh.
#
# Incremental: re-runs only if any libmediacache or MediaCacheKit source file
# (or the builder itself) is newer than the published CMediaCache.podspec.
# Using the spec repo's podspec as the stamp means "did publish happen?"
# rather than just "did archive happen?". Force a rebuild with
# `./scripts/build_xcframework.sh --clean` or delete the dist/ directory.
COCOAPODS_LOCAL_REPO ?= $(HOME)/.cocoapods/repos/media-cache-local
XCFRAMEWORK_STAMP    := $(COCOAPODS_LOCAL_REPO)/CMediaCache/$(NATIVE_VERSION)/CMediaCache.podspec

# Depends on sync-cpp because the Apple package compiles the canonical sources
# against its *own copy* of the headers. A core header change that isn't synced
# fails the archive with "no member named …" in a file that plainly has it.
build-xcframework: sync-cpp
	@if [ -f "$(XCFRAMEWORK_STAMP)" ] && \
	   [ -f "$(COCOAPODS_LOCAL_REPO)/MediaCacheKit/$(NATIVE_VERSION)/MediaCacheKit.podspec" ] && \
	   [ -f "dist/CMediaCache.xcframework/Info.plist" ] && \
	   [ -f "dist/MediaCacheKit.xcframework/Info.plist" ] && \
	   [ -z "$$(find cpp/libmediacache/src cpp/libmediacache/include \
	                  apple/MediaCacheKit/Sources apple/MediaCacheKit/Package.swift \
	                  scripts/build_xcframework.sh scripts/xcframework.project.yml \
	                  -newer $(XCFRAMEWORK_STAMP) 2>/dev/null | head -1)" ]; then \
		echo "✅ iOS xcframeworks up-to-date → dist/ + $(COCOAPODS_LOCAL_REPO)"; \
	else \
		echo "📦 Building CMediaCache + MediaCacheKit xcframeworks → dist/ + local spec repo ..."; \
		./scripts/build_xcframework.sh; \
	fi
	@# Always invalidate CocoaPods' auto-mirror of our local spec repo +
	@# its Release cache for CMediaCache / MediaCacheKit - the up-to-date
	@# fast-path above skips build_xcframework.sh entirely, and without
	@# this step a stale cached zip from a prior build causes `pod install`
	@# to hit "Verification checksum was incorrect" during e2e. The script
	@# is idempotent + cheap; see its docstring for the full rationale.
	@COCOAPODS_LOCAL_REPO=$(COCOAPODS_LOCAL_REPO) ./scripts/invalidate_cocoapods_caches.sh

# `build-sdks` is the umbrella target: Android AAR + iOS XCFrameworks.
build-sdks: build-aar build-xcframework

# ── Bridge modules (RN / Capacitor / Flutter native layers) ───
#
# The thin native layers between each framework and the SDK are the one part of
# this repo with no compiler of its own. `build-aar` builds the Android SDK
# module and `build-xcframework` builds the Apple one; neither touches the
# bridges, whose only compiler is a demo app. So a bridge can stay broken for
# as long as nobody builds one - which is how three out-of-scope references
# survived a full Kotlin verification pass in the Flutter Android plugin.
#
# These targets compile the bridges and nothing else: no app, no emulator, no
# test run. They build the packed copy each demo app installs, which is what a
# downstream consumer compiles, so the install step is part of the target.
#
#   make build-bridges           # everything below
#   make build-bridges-android   # Kotlin:      RN + Capacitor + Flutter
#   make build-bridges-ios       # ObjC++/Swift: same three
#   make build-bridges-web       # TypeScript:  RN + Capacitor
#
# The Dart half of the Flutter bridge needs no target here - every `flutter
# test` / `flutter build` compiles it.

build-bridges: build-bridges-web build-bridges-android build-bridges-ios
	@echo "✅ All bridge modules compile."

build-bridges-android: build-bridge-rn-android build-bridge-capacitor-android build-bridge-flutter-android
	@echo "✅ Android bridges compile (RN, Capacitor, Flutter)."

build-bridges-ios: build-bridge-rn-ios build-bridge-capacitor-ios build-bridge-flutter-ios
	@echo "✅ iOS bridges compile (RN, Capacitor, Flutter)."

# Each module resolves `dev.mediacache:media-cache:1.0.0` from mavenLocal, hence
# the build-aar prerequisite; the install target puts the freshly packed bridge
# where the demo app's Gradle root expects it.
build-bridge-rn-android: build-aar install-test-app-rn
	@echo "🔨 Compiling the React Native Android bridge (:media-cache-react-native)..."
	@$(QUIET) rn-android-bridge -- \
		bash -c "cd examples/rn/android && ./gradlew :media-cache-react-native:assembleDebug"

build-bridge-capacitor-android: build-aar install-test-app-ionic
	@echo "🔨 Compiling the Capacitor Android bridge (:media-cache-capacitor)..."
	@$(QUIET) capacitor-android-bridge -- \
		bash -c "cd examples/ionic/android && $(CAPACITOR_JAVA) ./gradlew :media-cache-capacitor:assembleDebug"

build-bridge-flutter-android: build-aar install-test-app-flutter
	@echo "🔨 Compiling the Flutter Android bridge (:media_cache)..."
	@$(QUIET) flutter-android-bridge -- \
		bash -c "cd examples/flutter/android && ./gradlew :media_cache:assembleDebug"

# On Apple the RN and Capacitor bridges are pods, so the compiler is the demo
# app's Pods project. `pod install` runs first because a bridge that gained or
# lost a source file leaves the generated pbxproj stale, and a stale target
# compiles the old file list - which would defeat the point of the check.
# Flutter builds its plugins as Swift packages, which only resolve inside an
# app (`../FlutterFramework` is a path Flutter generates), so its bridge check
# is a simulator build of the demo app.
build-bridge-rn-ios: build-xcframework install-test-app-rn
	@echo "🔨 Compiling the React Native iOS bridge (pod media-cache-react-native)..."
	@$(QUIET) rn-ios-bridge -- bash -c "\
		cd examples/rn/ios && LANG=en_US.UTF-8 LC_ALL=en_US.UTF-8 pod install && \
		xcodebuild -project Pods/Pods.xcodeproj -target media-cache-react-native \
			-configuration Debug -sdk iphonesimulator build"

build-bridge-capacitor-ios: install-test-app-ionic-ios
	@echo "🔨 Compiling the Capacitor iOS bridge (Swift package MediaCacheCapacitor)..."
	@$(QUIET) capacitor-ios-bridge -- bash -c "\
		cd examples/ionic && npm run build && npx cap sync ios && \
		xcodebuild -project ios/App/App.xcodeproj -scheme App -sdk iphonesimulator \
			-configuration Debug -derivedDataPath ios/build build"

build-bridge-flutter-ios: install-test-app-flutter-ios
	@echo "🔨 Compiling the Flutter iOS bridge (Swift package media_cache)..."
	@$(QUIET) flutter-ios-bridge -- bash -c "\
		cd examples/flutter && flutter build ios --simulator --debug"

# The web halves are plain TypeScript, so the compiler is tsc. Capacitor has a
# real build (tsc + rollup); RN ships source and is only ever typechecked.
build-bridges-web:
	@echo "🔨 Typechecking the React Native + Capacitor web bridges..."
	pnpm --filter media-cache-react-native exec tsc --noEmit
	pnpm --filter media-cache-capacitor run build

# ── Publish to public registries ──────────────────────────────
#
# Every release is built and published from a maintainer's machine, never from
# CI: the scripts refuse to run when CI or GITHUB_ACTIONS is set.
#
# The full release publishes to five registries in order. Each registry can
# also be driven on its own if a single channel needs to be republished:
#
#   make publish          # all five (recommended path)
#   make publish-spm      # tags, pushes, GitHub Release, Package.swift checksums
#   make publish-pods     # our CocoaPods spec repo - CMediaCache, then MediaCacheKit
#   make publish-maven    # Maven Central via the Vanniktech plugin
#   make publish-npm      # npm - 3 packages in dep order
#   make publish-pub      # pub.dev - 4 packages in dep order
#   make publish-website  # mediacache.dev: docs + API reference → S3 + CloudFront (dev machine only)
#   make website-infra    # the AWS stacks behind it (infra/*.yaml)
#
# Versions come from versions.env; each script runs `scripts/bump_versions.sh`
# to apply them. Re-running any sub-target is idempotent: existing-version
# conflicts are treated as success, so partial-failure recovery is just "fix
# the error, re-run the same `make publish-*` target".
#
# Pass extra script flags via ARGS:
#   make publish-spm   ARGS=--dry-run
#   make publish-pods  ARGS="--skip CMediaCache"
#   make publish-maven ARGS=--no-wait
#   make publish-npm   ARGS="--tag next"
#
# The full `make publish` target sequences these because:
#   1. SwiftPM has to go FIRST - it tags the commit + pushes it +
#      creates the GitHub Release. Both publish_pods.sh and
#      publish_maven.sh assume the tag already exists on origin
#      (the binary podspecs download their zips from the GitHub Release,
#      and Maven Central's "scm" POM links resolve to the tag).
#   2. CocoaPods + Maven are next, in either order - they're independent.
#   3. npm is last because the Capacitor / RN packages reference the
#      native pods + AAR via runtime install hooks; if a user `npm
#      install`s before the natives are live, `pod install` will
#      404. Sequencing npm after natives keeps a clean install path
#      from the moment npm is updated.
# ── PUBLIC release umbrella ───────────────────────────────────
#
# Five registries (SwiftPM + CocoaPods + Maven Central + npm + pub.dev)
# in a fixed sequence. Versions come from /versions.env - no positional
# VERSION arg here. Edit versions.env first, run `make bump-versions`
# to propagate, commit the diff, then `make publish`.
publish:
	@grep -q '^MEDIA_CACHE_NATIVE_VERSION=' versions.env || { \
		echo "❌  versions.env not found or missing MEDIA_CACHE_NATIVE_VERSION" >&2; exit 2; }
	@echo "📦  Full media-cache release → SwiftPM + CocoaPods + Maven Central + npm + pub.dev"
	@echo "    Versions read from versions.env:"
	@grep -E '^MEDIA_CACHE_[A-Z_]+_VERSION=' versions.env | sed 's/^/      /'
	@echo "    This will tag, push, and publish to all five public registries."
	@echo "    Press Ctrl-C in 5s to abort, or wait to continue..."
	@sleep 5
	./scripts/publish_release.sh $(ARGS)
	./scripts/publish_pods.sh    $(ARGS)
	./scripts/publish_maven.sh   $(ARGS)
	./scripts/publish_npm.sh     $(ARGS)
	./scripts/publish_pub.sh     $(ARGS)
	@echo ""
	@echo "🎉  Release live on SwiftPM, the CocoaPods spec repo, Maven Central, npm, and pub.dev."

publish-spm:
	./scripts/publish_release.sh $(ARGS)

publish-pods:
	./scripts/publish_pods.sh $(ARGS)

publish-maven:
	./scripts/publish_maven.sh $(ARGS)

publish-npm:
	./scripts/publish_npm.sh $(ARGS)

publish-pub:
	./scripts/publish_pub.sh $(ARGS)

# The site and its API reference, to S3 + CloudFront. Separate from `publish`:
# on release day it goes up after the packages it documents.
publish-website:
	./scripts/publish_website.sh $(ARGS)

# The bucket, CloudFront, certificate and Route 53 zone publish-website uses
# (infra/*.yaml). Once, and again whenever a template changes. ARGS=--no-site
# stops before the site, which serves nothing until publish-website.
website-infra:
	./scripts/website_infra.sh $(ARGS)

# ── LOCAL publish umbrella (mirrors `publish`) ────────────────
#
# Pushes every package to its local-registry equivalent. Use this in
# the dev loop - test apps install by name from these registries (see
# examples/rn/.npmrc, examples/ionic/.npmrc, and the unpub instructions
# in examples/flutter/pubspec.yaml). Local mirrors per ecosystem:
#
#   SwiftPM      ← dist/spm/media-cache, a local stand-in for the root
#                  package that tester apps reach through a mirror (publish-local-spm)
#   CocoaPods    ← ~/.cocoapods/repos/media-cache-local/  (build-xcframework)
#   Maven        ← ~/.m2/repository/                       (build-aar)
#   npm          ← Verdaccio @ http://localhost:4873        (publish-local-npm)
#   pub.dev      ← unpub @ http://localhost:4000            (publish-local-pub)
publish-local: build-aar publish-local-spm publish-local-npm publish-local-pub
	@echo ""
	@echo "🎉  All packages published locally:"
	@echo "    npm     → http://localhost:4873  (Verdaccio)"
	@echo "    pub.dev → http://localhost:4000  (unpub)"
	@echo "    Maven   → ~/.m2/repository/"
	@echo "    Pods    → ~/.cocoapods/repos/media-cache-local/"
	@echo "    SwiftPM → dist/spm/media-cache (mirrors https://github.com/MediaCacheDev/media-cache)"

publish-local-npm:
	./scripts/publish_local_npm.sh $(ARGS)

publish-local-pub:
	./scripts/publish_local_pub.sh $(ARGS)

# The Flutter video player lives in its own repo, but the Flutter tester app
# plays videos through it, so a change here is tested against the player before
# release. It publishes into the same unpub, after media_cache, which it needs.
VIDEO_PLAYER_REPO ?= $(CURDIR)/../media_cache_video_player

publish-local-video-player: publish-local-pub
	@test -x "$(VIDEO_PLAYER_REPO)/scripts/publish_local.sh" || { \
		echo "❌ No media_cache_video_player checkout at $(VIDEO_PLAYER_REPO)."; \
		echo "   Clone MediaCacheDev/media_cache_video_player there, or set VIDEO_PLAYER_REPO."; \
		exit 1; }
	UNPUB_STORAGE="$(CURDIR)/.local-registries/unpub" "$(VIDEO_PLAYER_REPO)/scripts/publish_local.sh"

# Maven + CocoaPods don't have separate local-publish scripts because
# their existing build targets ALREADY push to the local mirror as a
# side effect:
publish-local-maven: build-aar      ## alias - `build-aar` writes to ~/.m2/repository
publish-local-pods:  build-xcframework  ## alias - `build-xcframework` writes to ~/.cocoapods/repos/media-cache-local
# The Flutter plugins depend on https://github.com/MediaCacheDev/media-cache by
# URL, whose release zips don't exist until we publish. This builds a local git
# repo serving the same package from dist/, which a SwiftPM mirror substitutes
# for the URL (see install-test-app-flutter-ios).
publish-local-spm: build-xcframework
	@./scripts/build_spm_local.sh

# ── Local registry daemon controls ────────────────────────────

verdaccio-start:
	./scripts/verdaccio_daemon.sh start

verdaccio-stop:
	./scripts/verdaccio_daemon.sh stop

verdaccio-status:
	@./scripts/verdaccio_daemon.sh status

verdaccio-restart:
	./scripts/verdaccio_daemon.sh restart

verdaccio-logs:
	./scripts/verdaccio_daemon.sh logs

# Mint an auth token if the registry no longer accepts the saved one. The publish
# flow already does this for itself; this is for publishing to the local registry
# by hand, or from another repo, after an `E401 Unable to authenticate`.
verdaccio-token:
	@./scripts/verdaccio_daemon.sh token

# Same, unconditionally.
verdaccio-remint:
	@./scripts/verdaccio_daemon.sh remint

unpub-start:
	./scripts/unpub_daemon.sh start

unpub-stop:
	./scripts/unpub_daemon.sh stop

unpub-status:
	@./scripts/unpub_daemon.sh status

unpub-restart:
	./scripts/unpub_daemon.sh restart

unpub-logs:
	./scripts/unpub_daemon.sh logs

# Verify MongoDB (unpub's metadata store) is reachable.
# unpub stores tarballs on the filesystem but metadata in MongoDB.
# One-time setup: brew install mongodb-community && brew services start mongodb-community.
mongo-status:
	@./scripts/unpub_daemon.sh check-mongo

# Removes THIS REPO's packages from both local registries and leaves
# everything else alone: the proxied npm cache, the registry accounts
# and token secret, and any unrelated package you host locally. Useful
# when a test app's `npm install` / `flutter pub get` resolved a stale
# version of ours and you want a clean slate for our packages.
#
# For most "republish at the same version" cases you do NOT need this
# - `make publish-local-{npm,pub}` defaults to force mode, which
# unpublishes just the version it is about to replace. Reach for
# clean-local-registries when force mode failed mid-run, or before a
# clean reproduction of an install bug.
#
# Pass ARGS=--dry-run to see what it would remove first. The package
# names are read from the manifests; see the script's header for what
# it protects and why.
clean-local-registries:
	./scripts/clean_local_registries.sh $(ARGS)

# ── Versioning ────────────────────────────────────────────────
#
# versions.env (committed, repo root) is the source of truth. Edit it,
# then run `make bump-versions` to propagate to Package.swift, the 4
# podspecs, android/media-cache/build.gradle, the 4 pubspec.yamls, and
# the 3 package.jsons. CI guard: `make bump-versions ARGS=--check`.
bump-versions:
	./scripts/bump_versions.sh $(ARGS)
	@$(MAKE) --no-print-directory gen-web-versions

# The docs site's Version dropdown is one more derived consumer of
# versions.env, but a TS module rather than a manifest, so it gets its own
# generator instead of a sed rule in bump_versions.sh. It matters more than it
# looks: the dropdown selects which API reference route a reader lands on, so a
# stale version here is a 404, not a wrong label.
gen-web-versions:
	@node scripts/gen-web-versions.mjs

check-web-versions:
	@node scripts/gen-web-versions.mjs --check

# ── Pack JS packages as tarballs ──────────────────────────────
#
# All test apps install media-cache / media-cache-react-native / media-cache-capacitor
# from these tarballs (see install-test-app-* below). This guarantees every consumer
# install path matches a real `npm install` from a registry - devDeps stripped, only
# files in `package.json:"files"` shipped, no leaks from the source workspace's
# node_modules (notably @types/react@19, which clobbers the examples/rn's React 18).

pack-core:
	@echo "📦 Building media-cache (tsup)..."
	@cd js/core && pnpm run build >/dev/null
	@echo "📦 Packing media-cache → $(MEDIA_CACHE_TGZ)..."
	@cd js/core && npm pack --pack-destination . >/dev/null 2>&1
	@echo "✅ $(MEDIA_CACHE_TGZ)"

pack-rn: sync-cpp
	@echo "📦 Packing media-cache-react-native → $(RN_SDK_TGZ)..."
	@cd js/react-native && npm pack --pack-destination . >/dev/null 2>&1
	@echo "✅ $(RN_SDK_TGZ)"

pack-capacitor:
	@echo "📦 Building media-cache-capacitor..."
	@cd js/capacitor && pnpm run build >/dev/null
	@echo "📦 Packing media-cache-capacitor → $(CAPACITOR_TGZ)..."
	@cd js/capacitor && npm pack --pack-destination . >/dev/null 2>&1
	@echo "✅ $(CAPACITOR_TGZ)"

pack-all: pack-core pack-rn pack-capacitor

# ── Install test apps from packed tarballs ────────────────────
#
# Always invokes `npm install <explicit-tgz-path>` rather than bare `npm install`.
# Bare `npm install` would re-resolve from package-lock.json and could fall back
# to file:directory links if the lockfile points there. The explicit path forces
# npm to use the freshly built tarball every time, overriding anything in the
# lockfile.

install-test-app-rn: publish-local-npm
	@echo "📥 Installing media-cache + media-cache-react-native into examples/rn from Verdaccio..."
	@# `npm install` inside examples/rn reads examples/rn/.npmrc, which
	@# points at the local Verdaccio registry. No tarball paths here -
	@# packages resolve by name + version range, just like a public
	@# consumer would write.
	@#
	@# ── Why we ALWAYS scrub our packages from the lockfile ────────
	@#
	@# Local-dev workflow republishes the SAME version (1.0.0) over
	@# and over with new content. npm validates `node_modules` against
	@# `package-lock.json`'s pinned `integrity:` hash; if both still
	@# match the previous publish, npm short-circuits and never
	@# re-downloads from Verdaccio - the new code never reaches the
	@# Metro bundle, the simulator runs the OLD JS, and the bug looks
	@# like "my fix didn't work" when it just wasn't installed. The
	@# legacy `file:` check below ALSO catches the older path-tarball
	@# workflow for cleanups, but the unconditional scrub is the load-
	@# bearing line for the by-name registry workflow. Cost: ~3 s of
	@# extra `npm install` work per run (Verdaccio is local, no
	@# network), which is worth it for "republish == reinstall"
	@# semantics that actually work.
	@if [ -f examples/rn/package-lock.json ]; then \
		if grep -q '"resolved":[[:space:]]*"file:.*\(media-cache\|media-cache-react-native\)' \
			examples/rn/package-lock.json 2>/dev/null; then \
			echo "🧹 Legacy file: refs in examples/rn/package-lock.json - wiping lockfile + node_modules..."; \
			rm -f examples/rn/package-lock.json; \
			rm -rf examples/rn/node_modules/media-cache examples/rn/node_modules/media-cache-react-native; \
		else \
			echo "🧹 Invalidating Verdaccio-resolved entries (force re-fetch of republished tarballs)..."; \
			rm -f examples/rn/package-lock.json; \
			rm -rf examples/rn/node_modules/media-cache examples/rn/node_modules/media-cache-react-native; \
		fi; \
	fi
	@# Drop npm's content-addressed cache for our two packages so it
	@# can't serve a stale tarball that matches the old integrity hash
	@# even when the lockfile is gone. `npm cache clean <pkg>` does not do
	@# this - it wants cacache keys, not names - so the script finds ours.
	@./scripts/npm_cache_drop.sh media-cache media-cache-react-native || true
	@cd examples/rn && npm install --no-audit --no-fund >/dev/null
	@# Metro caches transformer output keyed by `(absolute path, mtime,
	@# transform options)`. When npm replaces node_modules/<pkg>/, mtime
	@# updates so the cache is *usually* invalidated - but the
	@# persistent metro-file-map and watchman state can lag. Cheaper to
	@# just blow them away than to debug "old JS in fresh IPA" again.
	@$(MAKE) -s reset-rn-metro
	@echo "✅ examples/rn installed (Verdaccio @ http://localhost:4873):"
	@echo "   • media-cache              → $$(node -e "console.log(require('./examples/rn/node_modules/media-cache/package.json').version)")"
	@echo "   • media-cache-react-native → $$(node -e "console.log(require('./examples/rn/node_modules/media-cache-react-native/package.json').version)")"

# Clears Metro / watchman / metro-file-map disk caches.
#
# **Must be run manually** - NOT invoked from `install-test-app-rn` or
# `e2e-rn-android`, because killing a user-started Metro leaves the e2e run
# with nothing to bundle against. Previously we also `kill`ed the Metro
# process on :8081 to force a fresh in-memory graph, but that was racy
# with a running test: Metro would die mid-`e2e-rn-android`, the Detox
# build step would bundle fine, then the test launch would fail to hit
# the bundler. Now we only touch disk caches; restart your own Metro
# after running this if you want a fresh module graph.
#
# Re-installing media-cache as a real directory on top of a prior symlink
# can still leave a stale entry in Metro's Haste file map ("node_modules/
# media-cache already exists in the file map as a file") which crashes
# `expo start` on the next run. If you see the TreeFS error or suspect
# stale JS, run this target, then restart `npm start` yourself.
reset-rn-metro:
	@echo "🧹 Resetting this app's Metro / watchman / metro-file-map disk caches..."
	@rm -rf examples/rn/node_modules/.cache
	@# examples/rn/metro.config.js points both Metro caches here. They used to
	@# live in $$TMPDIR, one directory shared by every React Native project on
	@# the machine, so clearing ours meant clearing theirs. (The old glob was
	@# `/tmp/metro-*`, which on macOS matched nothing at all - os.tmpdir() is
	@# /var/folders/…/T - so this target was quietly doing nothing here.)
	@rm -rf examples/rn/.metro-cache
	@# `watch-del <dir>`, not `watch-del-all`: the latter drops every watch on
	@# the machine, including other projects' running watchers. The `sh -c`
	@# wrapper keeps a watchman that aborts - it does when its service is not
	@# running - from printing a signal line the caller can do nothing with.
	@command -v watchman >/dev/null 2>&1 && \
		sh -c 'watchman watch-del "$(CURDIR)/examples/rn" >/dev/null 2>&1' 2>/dev/null || true
	@echo "✅ Disk caches cleared. If Metro is currently running, stop it and"
	@echo "   restart \`cd examples/rn && npm start\` to rebuild the file map."

install-test-app-ionic: publish-local-npm
	@echo "📥 Installing media-cache + media-cache-capacitor into examples/ionic from Verdaccio..."
	@# See install-test-app-rn for the full rationale on why we always
	@# scrub the lockfile + node_modules + npm content cache for our
	@# packages: same-version republish doesn't update the integrity
	@# hash, so npm short-circuits and never re-fetches.
	@if [ -f examples/ionic/package-lock.json ]; then \
		echo "🧹 Invalidating Verdaccio-resolved entries (force re-fetch of republished tarballs)..."; \
		rm -f examples/ionic/package-lock.json; \
		rm -rf examples/ionic/node_modules/media-cache examples/ionic/node_modules/media-cache-capacitor; \
	fi
	@./scripts/npm_cache_drop.sh media-cache media-cache-capacitor || true
	@cd examples/ionic && npm install --no-audit --no-fund >/dev/null
	@echo "✅ examples/ionic installed (Verdaccio @ http://localhost:4873):"
	@echo "   • media-cache           → $$(node -e "console.log(require('./examples/ionic/node_modules/media-cache/package.json').version)")"
	@echo "   • media-cache-capacitor → $$(node -e "console.log(require('./examples/ionic/node_modules/media-cache-capacitor/package.json').version)")"

# Flutter test app: same model as RN/Ionic but with unpub instead of npm.
# `flutter pub get` with PUB_HOSTED_URL set redirects every `hosted:`
# resolution to localhost:4000 (which proxies pub.dev for upstream
# packages it doesn't have). The pubspec is identical to a public
# consumer's - by-name with version ranges.
install-test-app-flutter: publish-local-pub publish-local-video-player
	@echo "📥 Installing media_cache + media_cache_video_player into examples/flutter from unpub..."
	@# Flutter's `pubspec.lock` pins each dep's `source` (hosted/path/
	@# sdk) AND a content hash. Same problem as npm: republishing the
	@# same version with new content doesn't change the version pin,
	@# so `flutter pub get` reuses the cached `.pub-cache/hosted/...`
	@# tarball and never asks unpub for the new bytes. We unconditionally
	@# wipe the lockfile + dart_tool resolution to force a fresh
	@# resolve. The legacy `path:` refs check below stays for cleanups
	@# of the older path-based workflow.
	@if [ -f examples/flutter/pubspec.lock ]; then \
		if grep -E '^[[:space:]]*path:[[:space:]]*"\.\.\/(media_cache|media_cache_video_player|cached_video_player_(android|avfoundation))"' \
			examples/flutter/pubspec.lock >/dev/null 2>&1; then \
			echo "🧹 Legacy path: refs in examples/flutter/pubspec.lock - wiping lockfile..."; \
		else \
			echo "🧹 Invalidating unpub-resolved entries (force re-fetch of republished tarballs)..."; \
		fi; \
		rm -f examples/flutter/pubspec.lock; \
		rm -rf examples/flutter/.dart_tool/package_config.json; \
	fi
	@# Drop pub's cached tarballs for our packages so it can't
	@# serve stale bytes. pub stores each hosted registry under a
	@# percent-encoded host dir - but the exact encoding is pub-version
	@# specific (older: `localhost%3A4000`, newer: `localhost%584000`),
	@# so we glob `localhost*` instead of hardcoding one. We ALSO purge
	@# the sibling `hosted-hashes/<host>/<pkg>-<ver>.sha256` cache; if it
	@# survives, pub trusts the extracted dir by hash and skips the
	@# re-download even after we wipe the tarball. (A stale glob here is
	@# exactly why the Flutter e2e silently built against old bytes.)
	@for pkg in media_cache media_cache_video_player media_cache_video_player_android media_cache_video_player_avfoundation; do \
		rm -rf "$${PUB_CACHE:-$$HOME/.pub-cache}/hosted/"localhost*"/$${pkg}"-* 2>/dev/null || true; \
		rm -f "$${PUB_CACHE:-$$HOME/.pub-cache}/hosted-hashes/"localhost*"/$${pkg}"-*.sha256 2>/dev/null || true; \
	done
	@cd examples/flutter && PUB_HOSTED_URL=http://localhost:4000 flutter pub get
	@echo "✅ examples/flutter installed (unpub @ http://localhost:4000):"
	@echo "   • media_cache         (see pubspec.lock for pinned version)"
	@echo "   • media_cache_video_player and its players (from $(VIDEO_PLAYER_REPO))"

# Flutter builds the iOS plugins as Swift packages (the default from 3.44).
# They depend on the root package by URL, so the app's workspaces get a mirror
# to the local stand-in. Republishing moves the version tag, so the pins Xcode
# made against the old commit are dropped too.
FLUTTER_IOS := examples/flutter/ios
install-test-app-flutter-ios: publish-local-spm install-test-app-flutter
	@./scripts/build_spm_local.sh --mirror $(FLUTTER_IOS)
	@rm -f $(FLUTTER_IOS)/Runner.xcworkspace/xcshareddata/swiftpm/Package.resolved \
		$(FLUTTER_IOS)/Runner.xcodeproj/project.xcworkspace/xcshareddata/swiftpm/Package.resolved
	@# `flutter build`/`flutter test` keep SwiftPM's clones here, Xcode in DerivedData.
	@rm -rf $(FLUTTER_IOS)/../build/ios/SourcePackages
	@for d in $$HOME/Library/Developer/Xcode/DerivedData/Runner-*; do \
		[ -f "$$d/info.plist" ] || continue; \
		case "$$(/usr/libexec/PlistBuddy -c 'Print :WorkspacePath' "$$d/info.plist" 2>/dev/null)" in \
			"$(CURDIR)/$(FLUTTER_IOS)/"*) rm -rf "$$d/SourcePackages" ;; \
		esac; \
	done

# Capacitor 7+ compiles its Android library for Java 21, so Capacitor apps'
# Gradle runs on JDK 21 while the rest of the repo stays on 17. The macOS
# registry first, then Homebrew's keg-only openjdk@21; when neither has one
# (CI's setup-java), JAVA_HOME is left as it is.
JDK21_HOME = $(shell /usr/libexec/java_home -v 21 2>/dev/null || \
	{ p=$$(brew --prefix openjdk@21 2>/dev/null)/libexec/openjdk.jdk/Contents/Home; [ -d "$$p" ] && echo "$$p"; })
CAPACITOR_JAVA = $(if $(JDK21_HOME),JAVA_HOME=$(JDK21_HOME))

# The Ionic app uses Capacitor's Swift Package Manager template: the plugin's
# Package.swift depends on the root package by URL, so it gets the same mirror.
# The make targets build into ios/build, which holds SwiftPM's clones.
IONIC_IOS := examples/ionic/ios/App
install-test-app-ionic-ios: publish-local-spm install-test-app-ionic
	@./scripts/build_spm_local.sh --mirror $(IONIC_IOS)
	@rm -f $(IONIC_IOS)/App.xcodeproj/project.xcworkspace/xcshareddata/swiftpm/Package.resolved
	@rm -rf $(IONIC_IOS)/../build/SourcePackages

install-test-apps: install-test-app-rn install-test-app-ionic install-test-app-flutter

# ── Launch demo apps (interactive dev loop) ───────────────────
#
# One target per app × platform. Each mirrors the corresponding e2e-* prereq
# chain (build the native SDK artifact → install the JS/Dart modules from the
# local registry → boot the emulator/simulator → start the Node test-server on
# :4567) and then builds, installs, and launches the demo app in the FOREGROUND.
#
# The final process is intentionally foreground and long-lived: expo's Metro
# bundler (RN), `flutter run` (Flutter hot reload), or the Vite dev server (web)
# take over the terminal so you can iterate. Ctrl-C to stop; the test server it
# started stays up (stop it with `make stop-test-server`).
#
# The video-tab showcase reads its fixtures from the same test-server the e2e
# suite uses (localhost:4567 on iOS-sim/web/native-iOS, 10.0.2.2:4567 on the
# Android emulator), so `start-test-server` is a prerequisite of every target.
#
# Native apps consume the SDK directly (Android → mavenLocal AAR via build-aar;
# iOS → dist/*.xcframework via build-xcframework) and have no JS/Dart modules to
# install. The hybrid apps additionally run install-test-app-* to (re)publish +
# install media-cache / the framework binding from the local registry.

# ── Native Android (Jetpack Compose) ──
# Builds the APK without an emulator, then checks what Google Play checks: every
# 64-bit native library in it, ours, the app's and its dependencies', aligned
# for 16 KB pages.
build-test-app-android: build-aar verify-tester-plugins
	@$(QUIET) native-android-assemble -- \
		bash -c "cd examples/android && GRADLE_USER_HOME=$${GRADLE_USER_HOME:-$$HOME/.gradle} ./gradlew :app:assembleDebug"
	@./scripts/check_16kb_alignment.sh examples/android/app/build/outputs/apk/debug/app-debug.apk

launch-test-app-android: build-aar verify-tester-plugins ensure-android-emulator start-test-server
	@$(QUIET) native-android-launch-build -- \
		bash -c "cd examples/android && GRADLE_USER_HOME=$${GRADLE_USER_HOME:-$$HOME/.gradle} ./gradlew :app:installDebug"
	@echo "🚀 Launching dev.mediacache.demo.android on the emulator..."
	@adb shell monkey -p dev.mediacache.demo.android -c android.intent.category.LAUNCHER 1 >/dev/null
	@echo "✅ examples/android launched. Test server on :4567 (stop with 'make stop-test-server')."

# ── Native iOS (SwiftUI) ──
launch-test-app-ios: build-xcframework verify-tester-plugins ensure-ios-simulator start-test-server
	@$(QUIET) native-ios-launch-xcodegen -- bash -c "cd examples/ios && xcodegen generate"
	@$(QUIET) native-ios-launch-build -- \
		bash -c "cd examples/ios && xcodebuild -project MediaCacheDemo.xcodeproj -scheme MediaCacheDemo -sdk iphonesimulator -configuration Debug -derivedDataPath build -quiet build"
	@echo "🚀 Installing + launching dev.mediacache.demo.ios on the simulator..."
	@xcrun simctl install booted examples/ios/build/Build/Products/Debug-iphonesimulator/MediaCacheDemo.app
	@xcrun simctl launch booted dev.mediacache.demo.ios
	@echo "✅ examples/ios launched. Test server on :4567 (stop with 'make stop-test-server')."

# ── React Native (Expo run - builds, installs, launches, starts Metro) ──
# expo run:* boots the app AND runs the Metro dev server in the foreground.
# As build-test-app-android: the APK without an emulator, then check-16kb on it.
# Honours RN_ARCH / RN_JS_ENGINE like the e2e builds. Only the 64-bit ABIs,
# which are all the check covers, to halve the native build.
build-test-app-rn-android: build-aar install-test-app-rn verify-tester-plugins $(RN_DEBUG_KEYSTORE)
	@$(QUIET) rn-android-assemble -- \
		bash -c "cd examples/rn/android && GRADLE_USER_HOME=$${GRADLE_USER_HOME:-$$HOME/.gradle} ./gradlew :app:assembleDebug -PreactNativeArchitectures=arm64-v8a,x86_64$(if $(RN_ARCH), -PnewArchEnabled=$(if $(filter old,$(RN_ARCH)),false,true))$(if $(RN_JS_ENGINE), -PhermesEnabled=$(if $(filter jsc,$(RN_JS_ENGINE)),false,true))"
	@./scripts/check_16kb_alignment.sh examples/rn/android/app/build/outputs/apk/debug/app-debug.apk

launch-test-app-rn-android: build-aar install-test-app-rn verify-tester-plugins $(RN_DEBUG_KEYSTORE) ensure-android-emulator start-test-server
	@echo "🚀 Building + launching examples/rn on Android (Metro runs in the foreground; Ctrl-C to stop)..."
	cd examples/rn && npx expo run:android

launch-test-app-rn-ios: build-xcframework install-test-app-rn verify-tester-plugins ensure-ios-simulator start-test-server
	@$(QUIET) rn-ios-launch-pods -- \
		bash -c "cd examples/rn/ios && LANG=en_US.UTF-8 LC_ALL=en_US.UTF-8 pod install"
	@echo "🚀 Building + launching examples/rn on iOS (Metro runs in the foreground; Ctrl-C to stop)..."
	cd examples/rn && npx expo run:ios

# RN-Web: `npm run web` starts the CORS proxy + `expo start --web` (foreground).
launch-test-app-rn-web: install-test-app-rn start-test-server
	@echo "🚀 Launching examples/rn on Web (Expo dev server + CORS proxy in the foreground; Ctrl-C to stop)..."
	cd examples/rn && npm run web

# ── Ionic / Capacitor ──
# As build-test-app-android: the APK without an emulator, then check-16kb on it.
build-test-app-ionic-android: build-aar install-test-app-ionic verify-tester-plugins
	@$(QUIET) ionic-android-assemble -- \
		bash -c "cd examples/ionic && npm run build && npx cap sync android && cd android && GRADLE_USER_HOME=$${GRADLE_USER_HOME:-$$HOME/.gradle} $(CAPACITOR_JAVA) ./gradlew :app:assembleDebug"
	@./scripts/check_16kb_alignment.sh examples/ionic/android/app/build/outputs/apk/debug/app-debug.apk

launch-test-app-ionic-android: build-aar install-test-app-ionic verify-tester-plugins ensure-android-emulator start-test-server
	@$(QUIET) ionic-android-launch-build -- \
		bash -c "cd examples/ionic && npm run build && npx cap sync android && cd android && GRADLE_USER_HOME=$${GRADLE_USER_HOME:-$$HOME/.gradle} $(CAPACITOR_JAVA) ./gradlew installDebug"
	@echo "🚀 Launching dev.mediacache.demo.ionic.android on the emulator..."
	@adb shell monkey -p dev.mediacache.demo.ionic.android -c android.intent.category.LAUNCHER 1 >/dev/null
	@echo "✅ examples/ionic launched. Test server on :4567 (stop with 'make stop-test-server')."

launch-test-app-ionic-ios: install-test-app-ionic-ios verify-tester-plugins ensure-ios-simulator start-test-server
	@$(QUIET) ionic-ios-launch-build -- \
		bash -c "cd examples/ionic && npm run build && npx cap sync ios && xcodebuild -project ios/App/App.xcodeproj -scheme App -sdk iphonesimulator -configuration Debug -derivedDataPath ios/build -quiet build"
	@echo "🚀 Installing + launching dev.mediacache.demo.ionic.ios on the simulator..."
	@xcrun simctl install booted examples/ionic/ios/build/Build/Products/Debug-iphonesimulator/App.app
	@xcrun simctl launch booted dev.mediacache.demo.ionic.ios
	@echo "✅ examples/ionic launched. Test server on :4567 (stop with 'make stop-test-server')."

# Ionic-Web: Vite dev server (foreground).
launch-test-app-ionic-web: install-test-app-ionic start-test-server
	@echo "🚀 Launching examples/ionic on Web (Vite dev server in the foreground; Ctrl-C to stop)..."
	cd examples/ionic && npm run dev

# ── Flutter (flutter run - builds, installs, launches, hot reload) ──
# As build-test-app-android: the APK without an emulator, then check-16kb on it.
build-test-app-flutter-android: build-aar install-test-app-flutter verify-tester-plugins
	@$(QUIET) flutter-android-assemble -- \
		bash -c "cd examples/flutter && PUB_HOSTED_URL=http://localhost:4000 flutter build apk --debug"
	@./scripts/check_16kb_alignment.sh examples/flutter/build/app/outputs/flutter-apk/app-debug.apk

launch-test-app-flutter-android: build-aar install-test-app-flutter verify-tester-plugins ensure-android-emulator start-test-server
	@device_id=$$(adb devices | grep -E 'emulator-[0-9]+\s+device' | head -1 | cut -f1); \
	echo "🚀 Building + launching examples/flutter on Android ($$device_id; hot reload in the foreground; Ctrl-C to stop)..."; \
	cd examples/flutter && PUB_HOSTED_URL=http://localhost:4000 flutter run -d "$$device_id"

launch-test-app-flutter-ios: install-test-app-flutter-ios verify-tester-plugins ensure-ios-simulator start-test-server
	@echo "🚀 Building + launching examples/flutter on iOS ($(IOS_SIMULATOR); hot reload in the foreground; Ctrl-C to stop)..."
	cd examples/flutter && PUB_HOSTED_URL=http://localhost:4000 flutter run -d "$(IOS_SIMULATOR)"

# ── Clean build caches ────────────────────────────────────────
#
# `clean` is this repo: its build directories, its Pods, its Gradle state, its
# Metro cache, and the Xcode DerivedData belonging to its own workspaces.
# Another project on the machine notices nothing.
#
# `clean-all` is the wider sweep for when you suspect a shared cache rather than
# this repo - it adds the machine-wide counterpart of each of those, which means
# deleting build state that belongs to other projects and costs their owner a
# rebuild or a re-download. It asks first; `YES=1 make clean-all` skips the
# prompt.
#
# `clean-actions-runner` is neither: it clears what the self-hosted CI runner
# leaves in its own directory, which no build on this machine reads.

clean:
	@echo "🧹 Cleaning this repo's build caches..."
	@# C++ / CMake: build, build-cov, build-release, the Dart FFI's build-shared
	-rm -rf cpp/libmediacache/build cpp/libmediacache/build-*
	-rm -rf cpp/desktop_example/build
	@# Dart package
	-rm -rf dart/media_cache/.dart_tool dart/media_cache/build
	@# SwiftPM
	-rm -rf apple/MediaCacheKit/.build
	@# iOS Pods & build artifacts
	-rm -rf examples/rn/ios/Pods examples/rn/ios/build
	-rm -rf examples/flutter/ios/Pods
	-rm -rf examples/ionic/ios/App/Pods examples/ionic/ios/build
	-rm -rf examples/ios/build examples/ios/.build examples/ios/MediaCacheDemo.xcodeproj
	@# Android build / gradle / cxx caches
	-rm -rf examples/rn/android/.gradle examples/rn/android/app/build examples/rn/android/build examples/rn/android/app/.cxx
	-rm -rf examples/android/.gradle examples/android/app/build examples/android/build
	-rm -rf examples/ionic/android/.gradle examples/ionic/android/app/build examples/ionic/android/capacitor-cordova-android-plugins/build
	-rm -rf android/media-cache/build android/media-cache/.cxx
	-rm -rf js/capacitor/android/build
	@# Flutter
	-rm -rf examples/flutter/.dart_tool examples/flutter/build
	@# Metro / RN cache. Only this app's - see reset-rn-metro.
	-rm -rf examples/rn/.metro-cache
	-rm -rf examples/rn/node_modules/.cache
	@# RN native module SDK build artifacts
	-rm -rf js/react-native/android/build
	@# Generated tarballs from `make pack-*`
	-rm -f $(MEDIA_CACHE_TGZ) $(RN_SDK_TGZ) $(CAPACITOR_TGZ)
	@# iOS distribution artifacts (xcframeworks, zips, flat headers)
	-rm -rf dist/CMediaCache.xcframework dist/MediaCacheKit.xcframework
	-rm -f  dist/CMediaCache.xcframework.zip dist/MediaCacheKit.xcframework.zip
	-rm -rf dist/mediacache-headers
	-rm -rf build/xcframework
	@# Local CocoaPods spec repo (iOS mavenLocal). Also flush the
	@# global External Pods cache so next `pod install` forces a fresh
	@# copy from the regenerated xcframework zips.
	-rm -rf $(COCOAPODS_LOCAL_REPO)
	-rm -rf ~/Library/Caches/CocoaPods/Pods/External/CMediaCache
	-rm -rf ~/Library/Caches/CocoaPods/Pods/External/MediaCacheKit
	@# Our AAR in the shared local Maven repo (Android mavenLocal). Only our own
	@# group id, so another project's ~/.m2 is untouched.
	-rm -rf $(MAVEN_LOCAL_GROUP_DIR)
	@# Xcode DerivedData for this repo's tester apps only. `Runner-*` and
	@# `App-*` are what Flutter and Capacitor call every app they generate,
	@# so the script matches on the workspace each build came from instead.
	-./scripts/clean_derived_data.sh
	@echo "✅ This repo's build caches cleared. 'make clean-all' also clears the shared ones."

# Everything `clean` does, plus the caches this repo's builds share with every
# other project: all Xcode DerivedData, Metro's caches in $TMPDIR, every
# watchman watch, the whole CocoaPods cache, Gradle's and Cargo's shared caches. Those are
# where "it must be stale, but I cannot see how" usually turns out to be true,
# and the only way to clear ours is to clear the lot.
#
# It asks first, before deleting anything at all - the script's header explains
# what each line costs the other projects on the machine. `YES=1 make clean-all`
# skips the prompt; `ARGS=--dry-run` prints the sweep without running it.
clean-all:
	@MAKE="$(MAKE)" ./scripts/clean_shared_caches.sh $(if $(YES),--yes,) $(ARGS)

# The self-hosted GitHub Actions runner, which neither of the above reaches: it
# keeps a job workspace and a hosted-tool cache per repo and prunes neither, so
# a few e2e runs are worth ten gigabytes. Nothing it clears is unique - the
# workspace comes back with actions/checkout, the tool cache with the setup-*
# actions - but the tool cache is a slow re-download, so that one is opt-in.
#
# Registration and the runner binaries are never touched, and neither are the
# caches the runner shares with local builds; `clean-all` owns those.
#
#   make clean-actions-runner                    # workspaces, logs, installer
#   make clean-actions-runner ARGS=--tools       # ...and the tool cache
#   make clean-actions-runner ARGS=--dry-run     # print the sweep
#
# Defaults to ~/code/actions-runner; MC_ACTIONS_RUNNER or ARGS="--runner PATH"
# points it elsewhere. It asks first; YES=1 skips the prompt.
clean-actions-runner:
	@./scripts/clean_actions_runner.sh $(if $(YES),--yes,) $(ARGS)

# ── Emulator/Simulator helpers ────────────────────────────────

ensure-android-emulator:
	@if ! adb devices 2>/dev/null | grep -E 'emulator-[0-9]+\s+device' >/dev/null; then \
		mode="windowed"; \
		if [ "$(HEADLESS)" = "1" ]; then mode="headless"; fi; \
		echo "📱 Starting Android emulator ($(AVD_NAME), $$mode)..."; \
		echo "   Flags: $(EMULATOR_FLAGS)"; \
		$$ANDROID_HOME/emulator/emulator -avd $(AVD_NAME) $(EMULATOR_FLAGS) >emulator.log 2>&1 & \
		emu_pid=$$!; \
		if [ "$(VERBOSE_EMULATOR)" = "1" ]; then \
			echo "   Waiting for emulator to boot (streaming emulator.log)..."; \
			tail -F emulator.log 2>/dev/null & tail_pid=$$!; \
			trap "kill $$tail_pid 2>/dev/null || true" EXIT; \
		else \
			echo "   Waiting for emulator to boot (log: emulator.log)..."; \
		fi; \
		while [ "$$(adb shell getprop sys.boot_completed 2>/dev/null)" != "1" ]; do \
			if ! kill -0 $$emu_pid 2>/dev/null; then \
				echo "   ❌ Emulator process ($$emu_pid) died before boot completed."; \
				echo "   ── Last 30 lines of emulator.log ───────────────────"; \
				tail -30 emulator.log 2>/dev/null || echo "   (emulator.log empty or missing)"; \
				echo "   ─────────────────────────────────────────────────────"; \
				exit 1; \
			fi; \
			sleep 2; \
		done; \
		if [ "$(VERBOSE_EMULATOR)" = "1" ]; then kill $$tail_pid 2>/dev/null || true; fi; \
		echo "   Emulator ready."; \
	else \
		echo "📱 Android emulator already running."; \
	fi

ensure-ios-simulator:
	@if ! xcrun simctl list devices booted 2>/dev/null | grep -q "$(IOS_SIMULATOR)"; then \
		echo "📱 Booting iOS simulator ($(IOS_SIMULATOR))..."; \
		if ! xcrun simctl boot "$(IOS_SIMULATOR)"; then \
			echo "   ⚠️  simctl boot returned non-zero (may already be booted)"; \
		fi; \
		if [ "$(HEADLESS)" != "1" ]; then \
			open -a Simulator; \
		fi; \
		sleep 5; \
		echo "   Simulator ready."; \
	else \
		echo "📱 iOS simulator already running."; \
	fi

# Helper: print Android instrumented test summary from JUnit XML reports
define android-test-summary
	@echo "" && \
	xml=$$(find $(1) -name 'TEST-*.xml' 2>/dev/null | head -1) && \
	if [ -n "$$xml" ]; then \
		total=$$(grep -o 'tests="[0-9]*"' "$$xml" | head -1 | sed 's/[^0-9]//g') && \
		failed=$$(grep -o 'failures="[0-9]*"' "$$xml" | head -1 | sed 's/[^0-9]//g') && \
		errors=$$(grep -o 'errors="[0-9]*"' "$$xml" | head -1 | sed 's/[^0-9]//g') && \
		passed=$$((total - failed - errors)) && \
		echo "══════════════════════════════════════════════" && \
		echo "  Android instrumented tests: $$total total, $$passed passed, $$failed failed, $$errors errors" && \
		echo "══════════════════════════════════════════════"; \
	else \
		echo "  (no JUnit XML found)"; \
	fi
endef

# ── Native SDK tests ──────────────────────────────────────────
# clean first: avoids AGP stale intermediates where the same .class appears under
# runtime_library_classes_dir/debug/ and .../bundleLibRuntimeToDirDebug/ (D8 duplicate type error).

e2e-native-android: build-aar verify-tester-plugins ensure-android-emulator start-test-server
	@# SDK's own instrumented test suite runs out of the repo-root Gradle build
	@# (settings.gradle includes only `:media-cache-android`). Test apps do NOT
	@# include media-cache-android as a subproject anymore - they consume the
	@# AAR from mavenLocal just like downstream users will.
	@$(QUIET) native-android-gradle -- \
		bash -c "GRADLE_USER_HOME=$${GRADLE_USER_HOME:-$$HOME/.gradle} ./gradlew :media-cache:connectedDebugAndroidTest"
	$(call android-test-summary,android/media-cache/build/outputs/androidTest-results/connected/debug)

# ── Native ExoPlayer video playback E2E (examples/android) ───
# Real-decode playback suite against the
# Node test-server fixtures via 10.0.2.2:4567. Lives in the demo app because it
# needs an APK with media3 HLS/DASH on the classpath.

e2e-android-playback: build-aar verify-tester-plugins ensure-android-emulator start-test-server
	@$(QUIET) android-playback-gradle -- \
		bash -c "cd examples/android && GRADLE_USER_HOME=$${GRADLE_USER_HOME:-$$HOME/.gradle} ./gradlew :app:connectedDebugAndroidTest \
			-Pandroid.testInstrumentationRunnerArguments.class=dev.mediacache.demo.android.VideoPlaybackE2ETest,dev.mediacache.demo.android.SqliteVideoE2ETest"
	$(call android-test-summary,examples/android/app/build/outputs/androidTest-results/connected/debug)

# alpha-video and alpha-video-gpu playing through the cache's range data source, on screen.
e2e-android-alpha: build-aar fixtures ensure-android-emulator start-test-server
	@$(QUIET) android-alpha-gradle -- \
		bash -c "cd examples/android && GRADLE_USER_HOME=$${GRADLE_USER_HOME:-$$HOME/.gradle} ./gradlew :app:connectedDebugAndroidTest \
			-Pandroid.testInstrumentationRunnerArguments.class=dev.mediacache.demo.android.AlphaVideoE2ETest"
	$(call android-test-summary,examples/android/app/build/outputs/androidTest-results/connected/debug)

# The same on iOS: the demo app's Alpha tab, driven by an XCUITest.
e2e-ios-alpha: build-xcframework fixtures ensure-ios-simulator start-test-server
	cd examples/ios && xcodegen generate --quiet && LANG=en_US.UTF-8 xcodebuild test \
		-project MediaCacheDemo.xcodeproj -scheme MediaCacheDemo \
		-destination 'platform=iOS Simulator,name=$(IOS_SIMULATOR)' -derivedDataPath build \
		-only-testing:MediaCacheDemoUITests/AlphaVideoUITests

# ── Native AVPlayer video playback E2E (MediaCacheKit) ───────
# Real-decode playback suite against the
# Node test-server fixtures via localhost:4567. Runs on the macOS host like
# the rest of MediaCacheKit's tests (same AVFoundation stack as the sim).

e2e-ios-playback: sync-cpp start-test-server
	@$(QUIET) native-ios-swift-resolve -- bash -c "cd apple/MediaCacheKit && swift package resolve"
	cd apple/MediaCacheKit && set -o pipefail && \
		swift test --filter VideoPlaybackE2ETests 2>&1 | tee /dev/stderr | tail -5

e2e-native-ios: sync-cpp verify-tester-plugins ensure-ios-simulator start-test-server
	@# nlohmann/json is symlinked from cpp/libmediacache/build/_deps; ensure CMake has fetched it
	@mkdir -p cpp/libmediacache/build && cd cpp/libmediacache/build && cmake .. -DCMAKE_BUILD_TYPE=Debug >/dev/null 2>&1
	@$(QUIET) native-ios-swift-resolve -- bash -c "cd apple/MediaCacheKit && swift package resolve"
	cd apple/MediaCacheKit && set -o pipefail && swift test 2>&1 | tee /dev/stderr | tail -5
	@$(MAKE) --no-print-directory e2e-ios-demo-plugins
	@# Not e2e-ios-alpha yet: alpha-video needs Swift tools 6.1 (Xcode 16.3+),
	@# and the self-hosted runner has Xcode 16.2.

# examples/ios's package tests: the tester C++ plugins and adapters registered by
# name, linked against the xcframeworks the way an app links them. On the
# simulator, because the xcframeworks have no macOS slice for `swift test`.
e2e-ios-demo-plugins: build-xcframework ensure-ios-simulator start-test-server
	@# xcodebuild prefers a generated MediaCacheDemo.xcodeproj over Package.swift
	@# when both sit in the directory, and then has no package scheme.
	@rm -rf examples/ios/MediaCacheDemo.xcodeproj
	@$(QUIET) native-ios-demo-plugins -- \
		bash -c "cd examples/ios && xcodebuild test -scheme MediaCacheDemo-Package \
			-destination 'platform=iOS Simulator,name=$(IOS_SIMULATOR)' -derivedDataPath build/package"

# ── React Native (Detox) ─────────────────────────────────────
# install-test-app-rn implies pack-core + pack-rn (which itself implies sync-cpp).

e2e-rn-android: build-aar install-test-app-rn verify-tester-plugins $(RN_DEBUG_KEYSTORE) ensure-android-emulator start-test-server $(RN_METRO_ANDROID)
	@$(QUIET) rn-android-build -- \
		bash -c "cd examples/rn && npx detox build -c $(RN_DETOX_ANDROID)"
	@# Clear leftover `adb reverse` bindings from previous runs. Detox picks
	@# a random host port for the Metro bundler and binds it via `adb reverse`;
	@# if a prior (cancelled) detox session left the port bound, every test in
	@# the current run fails with `cannot bind listener: Address already in use`.
	@adb reverse --remove-all 2>/dev/null || true
	cd examples/rn && AVD_NAME="$(AVD_NAME)" npx detox test -c $(RN_DETOX_ANDROID)

e2e-rn-ios: build-xcframework install-test-app-rn verify-tester-plugins ensure-ios-simulator start-test-server $(RN_METRO_IOS)
	@$(QUIET) rn-ios-pod-install -- \
		bash -c "cd examples/rn/ios && LANG=en_US.UTF-8 LC_ALL=en_US.UTF-8 pod install"
	@$(QUIET) rn-ios-build -- \
		bash -c "cd examples/rn && npx detox build -c $(RN_DETOX_IOS)"
	cd examples/rn && npx detox test -c $(RN_DETOX_IOS)

# ── Flutter (integration_test) ────────────────────────────────

# The integration tests both Flutter e2e targets run; override to run some, e.g.
# FLUTTER_E2E_TESTS="$(FLUTTER_VIDEO_TESTS)" for the video tests alone.
FLUTTER_VIDEO_TESTS := integration_test/video_playback_test.dart integration_test/streaming_test.dart
FLUTTER_E2E_TESTS ?= \
	integration_test/media_cache_test.dart \
	integration_test/plugins_test.dart \
	integration_test/eviction_policy_test.dart \
	integration_test/sqlite_adapter_test.dart \
	integration_test/blocking_lane_test.dart \
	$(FLUTTER_VIDEO_TESTS) \
	integration_test/auth_cookie_test.dart \
	integration_test/handle_test.dart \
	integration_test/negative_cache_test.dart \
	integration_test/custom_strategy_test.dart \
	integration_test/get_options_test.dart \
	integration_test/put_test.dart \
	integration_test/storage_layout_test.dart \
	integration_test/xor_fs_adapter_test.dart

# The video tests alone: the cache's playback through media_cache_video_player.
e2e-flutter-video-android: FLUTTER_E2E_TESTS = $(FLUTTER_VIDEO_TESTS)
e2e-flutter-video-android: e2e-flutter-android
e2e-flutter-video-ios: FLUTTER_E2E_TESTS = $(FLUTTER_VIDEO_TESTS)
e2e-flutter-video-ios: e2e-flutter-ios

e2e-flutter-android: build-aar install-test-app-flutter verify-tester-plugins ensure-android-emulator start-test-server
	@device_id=$$(adb devices | grep -E 'emulator-[0-9]+\s+device' | head -1 | cut -f1) && \
	if [ -z "$$device_id" ] || [ "$$(adb -s $$device_id shell getprop sys.boot_completed 2>/dev/null)" != "1" ]; then \
		echo "📱 Emulator unhealthy – restarting..."; \
		adb -s $$device_id emu kill 2>/dev/null || true; sleep 2; \
		$$ANDROID_HOME/emulator/emulator -avd $(AVD_NAME) $(EMULATOR_FLAGS) >emulator.log 2>&1 & \
		emu_pid=$$!; \
		while [ "$$(adb shell getprop sys.boot_completed 2>/dev/null)" != "1" ]; do \
			kill -0 $$emu_pid 2>/dev/null || { echo "   ❌ Emulator died; see emulator.log"; tail -30 emulator.log; exit 1; }; \
			sleep 2; \
		done; \
		device_id=$$(adb devices | grep -E 'emulator-[0-9]+\s+device' | head -1 | cut -f1); \
		echo "   Emulator restarted ($$device_id)."; \
	fi && \
	echo "📱 Using device: $$device_id" && \
	cd examples/flutter && flutter test \
		$(FLUTTER_E2E_TESTS) \
		-d "$$device_id"

e2e-flutter-ios: install-test-app-flutter-ios verify-tester-plugins ensure-ios-simulator start-test-server
	cd examples/flutter && flutter test \
		$(FLUTTER_E2E_TESTS) \
		-d "$(IOS_SIMULATOR)"

# ── Capacitor / Ionic (Maestro) ───────────────────────────────
# install-test-app-ionic implies pack-core + pack-capacitor.

e2e-ionic-android: build-aar install-test-app-ionic verify-tester-plugins ensure-android-emulator start-test-server
	@# No more `rm -rf android/media-cache/build` - with AAR consumption
	@# every test app resolves the SDK through mavenLocal, so there's no
	@# shared mutable `:media-cache-android` build dir to collide on.
	@$(QUIET) ionic-android-assemble -- \
		bash -c "cd examples/ionic && $(CAPACITOR_JAVA) npm run e2e:assemble:android"
	@# Emulator may have died during the long gradle build – ensure it is healthy
	@device_id=$$(adb devices 2>/dev/null | grep -E 'emulator-[0-9]+\s+device' | head -1 | cut -f1); \
	if [ -z "$$device_id" ] || [ "$$(adb -s $$device_id shell getprop sys.boot_completed 2>/dev/null)" != "1" ]; then \
		echo "📱 Emulator unhealthy – restarting..."; \
		adb -s $$device_id emu kill 2>/dev/null || true; sleep 2; \
		$$ANDROID_HOME/emulator/emulator -avd $(AVD_NAME) $(EMULATOR_FLAGS) >emulator.log 2>&1 & \
		emu_pid=$$!; \
		while [ "$$(adb shell getprop sys.boot_completed 2>/dev/null)" != "1" ]; do \
			kill -0 $$emu_pid 2>/dev/null || { echo "   ❌ Emulator died; see emulator.log"; tail -30 emulator.log; exit 1; }; \
			sleep 2; \
		done; \
		echo "   Emulator restarted."; \
	fi
	@$(QUIET) ionic-android-install -- \
		adb install -r examples/ionic/android/app/build/outputs/apk/debug/app-debug.apk
	cd examples/ionic && npm run e2e:test:android

e2e-ionic-ios: install-test-app-ionic-ios verify-tester-plugins ensure-ios-simulator start-test-server
	@$(QUIET) ionic-ios-build -- \
		bash -c "cd examples/ionic && npm run e2e:build:ios"
	cd examples/ionic && npm run e2e:test:ios

# ── Web e2e (Playwright) ──────────────────────────────────────
#
# Runs the Capacitor Web and RN Web tester apps in real Chromium. Both
# specs drive the same op-id table that Maestro / Detox drive on
# native, so the same fixtures and assertions exercise iOS / Android
# WebViews **and** the pure-web runtime.
#
#   make e2e-ionic-web - Capacitor MediaCacheWeb plugin (vite preview)
#   make e2e-rn-web    - RN-Web (`react-native-web`) + media-cache-react-native
#                        web stub + JsMediaCache (expo export → npx serve)
#   make e2e-web       - both, continue-on-fail aggregator
#
# Each target rebuilds the static bundle from the just-packed tarballs
# (so the JS core / RN SDK pinned in the tester app always matches HEAD)
# and lets Playwright's `webServer` config bring up the test server and
# static server itself - no manual orchestration.
#
# `fixtures` for the same reason as test-js-e2e: the video ops stream from
# test-server/media/, which is gitignored. The browser install comes after the
# app install because that is what decides the Playwright version - the install
# drops the lockfile, so it can move to a newer 1.x than the one last used, and
# that Playwright looks for a Chromium build of its own. A no-op when present.

e2e-ionic-web: install-test-app-ionic fixtures
	@cd examples/ionic && npx playwright install chromium
	@echo "🌐 Building Capacitor web bundle..."
	@cd examples/ionic && npx vite build >/dev/null
	@# Free the ports Playwright's webServer will bind so a stale dev
	@# server from a previous run doesn't make `reuseExistingServer`
	@# attach to the wrong process.
	@lsof -ti:4173,4567 2>/dev/null | xargs kill -9 2>/dev/null || true
	@echo "🎭 Running Playwright (Capacitor Web) ..."
	cd examples/ionic && npx playwright test --reporter=list

e2e-rn-web: install-test-app-rn fixtures
	@cd examples/rn && npx playwright install chromium
	@echo "🌐 Building RN-Web bundle (expo export -p web)..."
	@cd examples/rn && rm -rf dist && npx expo export --platform web --output-dir dist >/dev/null
	@lsof -ti:4174,4567 2>/dev/null | xargs kill -9 2>/dev/null || true
	@echo "🎭 Running Playwright (RN Web) ..."
	cd examples/rn && npx playwright test --reporter=list

e2e-web:
	@failed=""; \
	for suite in e2e-ionic-web e2e-rn-web; do \
		echo ""; echo "━━━ $$suite ━━━"; echo ""; \
		if $(MAKE) $$suite; then \
			echo "✅ $$suite passed"; \
		else \
			echo "❌ $$suite FAILED"; \
			failed="$$failed $$suite"; \
		fi; \
	done; \
	echo ""; echo "━━━ Summary ━━━"; \
	if [ -z "$$failed" ]; then \
		echo "All Web suites passed."; \
	else \
		echo "FAILED:$$failed"; exit 1; \
	fi

# ── Platform aggregates (continue on failure, report at end) ──

SUITES_ANDROID := e2e-native-android e2e-rn-android e2e-flutter-android e2e-ionic-android
SUITES_IOS     := e2e-native-ios e2e-rn-ios e2e-flutter-ios e2e-ionic-ios
SUITES_WEB     := e2e-ionic-web e2e-rn-web

e2e-android:
	@failed=""; \
	for suite in $(SUITES_ANDROID); do \
		echo ""; echo "━━━ $$suite ━━━"; echo ""; \
		if $(MAKE) $$suite; then \
			echo "✅ $$suite passed"; \
		else \
			echo "❌ $$suite FAILED"; \
			failed="$$failed $$suite"; \
		fi; \
	done; \
	echo ""; echo "━━━ Summary ━━━"; \
	if [ -z "$$failed" ]; then \
		echo "All Android suites passed."; \
	else \
		echo "FAILED:$$failed"; exit 1; \
	fi

e2e-ios:
	@failed=""; \
	for suite in $(SUITES_IOS); do \
		echo ""; echo "━━━ $$suite ━━━"; echo ""; \
		if $(MAKE) $$suite; then \
			echo "✅ $$suite passed"; \
		else \
			echo "❌ $$suite FAILED"; \
			failed="$$failed $$suite"; \
		fi; \
	done; \
	echo ""; echo "━━━ Summary ━━━"; \
	if [ -z "$$failed" ]; then \
		echo "All iOS suites passed."; \
	else \
		echo "FAILED:$$failed"; exit 1; \
	fi

e2e-all:
	@failed=""; \
	for suite in $(SUITES_ANDROID) $(SUITES_IOS) $(SUITES_WEB); do \
		echo ""; echo "━━━ $$suite ━━━"; echo ""; \
		if $(MAKE) $$suite; then \
			echo "✅ $$suite passed"; \
		else \
			echo "❌ $$suite FAILED"; \
			failed="$$failed $$suite"; \
		fi; \
	done; \
	echo ""; echo "━━━ Summary ━━━"; \
	if [ -z "$$failed" ]; then \
		echo "All suites passed."; \
	else \
		echo "FAILED:$$failed"; exit 1; \
	fi
