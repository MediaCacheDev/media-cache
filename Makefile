# ──────────────────────────────────────────────────────────────
# Test targets for media-cache
#
# Unit tests:
#   make test-js              # JS/TS unit tests (vitest)
#   make test-js-e2e          # JS/TS browser e2e tests (Playwright)
#   make test-cpp             # C++ unit tests (GTest)
#   make test-unit            # all unit tests (JS + C++)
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
#   make e2e-all              # all e2e (Android + iOS)
#   make e2e-rn-android       # just React Native on Android
#   make e2e-native-ios       # just the native Swift/C++ SDK tests
#
# Everything:
#   make test-all             # unit + e2e (all platforms)
#
# Maintenance:
#   make sync-cpp             # copy libmediacache C++ sources to all SDK targets
#   make pack-core            # build + npm pack media-cache              → packages/media-cache/*.tgz
#   make pack-rn              # npm pack media-cache-react-native         → media-cache-react-native/*.tgz
#   make pack-capacitor       # build + npm pack capacitor-media-cache    → capacitor-media-cache/*.tgz
#   make pack-all             # all three of the above
#   make install-test-app-rn      # pack-core + pack-rn + npm install <tgz> in test-app-rn
#   make install-test-app-ionic   # pack-core + pack-capacitor + npm install <tgz> in test-app-ionic
#   make install-test-apps    # both of the above
#   make reset-rn-metro       # clear Metro / watchman / haste-map caches (fixes TreeFS errors)
#   make clean                # wipe all build caches (iOS, Android, C++, Flutter)
#
# NOTE: All test apps install media-cache / capacitor-media-cache / media-cache-react-native
# from npm-pack tarballs (NOT `file:directory` links). This matches what real users see
# from `npm install media-cache` and prevents the source workspace's devDependencies
# (e.g. @types/react@19) from leaking through symlinks into consumer type resolution.
#
# Prerequisites:
#   - Metro bundler running for RN tests (cd test-app-rn && npm start)
#   - lcov + genhtml for coverage reports (brew install lcov)
#
# The emulator/simulator will be auto-launched if not already running.
# ──────────────────────────────────────────────────────────────

SHELL := /bin/bash

AVD_NAME := Pixel_9_Pro
IOS_SIMULATOR := iPhone 16 Pro
LCOV_IGNORE_ALL := mismatch,inconsistent,unsupported,format,corrupt,unused,empty,negative,category

.PHONY: test-js test-js-e2e test-cpp test-unit test-all \
        coverage-js coverage-cpp coverage-swift coverage \
        e2e-all e2e-android e2e-ios \
        e2e-native-android e2e-native-ios \
        e2e-rn-android e2e-rn-ios \
        e2e-flutter-android e2e-flutter-ios \
        e2e-ionic-android e2e-ionic-ios \
        ensure-android-emulator ensure-ios-simulator \
        start-test-server stop-test-server \
        sync-cpp pack-core pack-rn pack-capacitor pack-all \
        install-test-app-rn install-test-app-ionic install-test-apps \
        reset-rn-metro clean

# Tarball locations — derived from each package's "version" field. Bump these
# (or query them dynamically) if you cut a new version of any of these packages.
MEDIA_CACHE_VERSION := 0.1.0
RN_SDK_VERSION      := 1.0.0
CAPACITOR_VERSION   := 1.0.0
MEDIA_CACHE_TGZ := packages/media-cache/media-cache-$(MEDIA_CACHE_VERSION).tgz
RN_SDK_TGZ      := media-cache-react-native/media-cache-react-native-$(RN_SDK_VERSION).tgz
CAPACITOR_TGZ   := capacitor-media-cache/capacitor-media-cache-$(CAPACITOR_VERSION).tgz

# ── JS unit tests (vitest) ────────────────────────────────────

test-js:
	pnpm test

# ── JS browser e2e tests (Playwright) ────────────────────────

test-js-e2e:
	cd packages/media-cache && pnpm exec playwright test

# ── C++ unit tests (GTest) ───────────────────────────────────

test-cpp:
	@mkdir -p libmediacache/build
	cd libmediacache/build && cmake .. -DCMAKE_BUILD_TYPE=Debug && cmake --build . -j$$(sysctl -n hw.ncpu) && ctest --output-on-failure

# ── All unit tests ───────────────────────────────────────────

test-unit:
	@failed=""; \
	for suite in test-js test-js-e2e test-cpp; do \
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
	@mkdir -p coverage/cpp libmediacache/build-cov
	cd libmediacache/build-cov && \
		cmake .. -DCMAKE_BUILD_TYPE=Debug -DMC_COVERAGE=ON && \
		cmake --build . -j$$(sysctl -n hw.ncpu 2>/dev/null || nproc) && \
		(ctest --output-on-failure || echo "⚠️  Some tests failed — collecting coverage anyway")
	lcov --capture --directory libmediacache/build-cov \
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
	@cd MediaCacheKit && \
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

start-test-server:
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

# ── Sync C++ sources to all SDK targets ──────────────────────

sync-cpp:
	@if ./scripts/sync_libmediacache.sh 2>&1 | tee /dev/stderr | grep -q 'updated'; then \
		echo "🔄 C++ sources changed — clearing Xcode DerivedData to force recompile..."; \
		rm -rf ~/Library/Developer/Xcode/DerivedData/MediaCacheDemo-* \
		       ~/Library/Developer/Xcode/DerivedData/Runner-* \
		       ~/Library/Developer/Xcode/DerivedData/App-* \
		       ~/Library/Developer/Xcode/DerivedData/Pods-*; \
	fi

# ── Pack JS packages as tarballs ──────────────────────────────
#
# All test apps install media-cache / media-cache-react-native / capacitor-media-cache
# from these tarballs (see install-test-app-* below). This guarantees every consumer
# install path matches a real `npm install` from a registry — devDeps stripped, only
# files in `package.json:"files"` shipped, no leaks from the source workspace's
# node_modules (notably @types/react@19, which clobbers the test-app-rn's React 18).

pack-core:
	@echo "📦 Building media-cache (tsup)..."
	@cd packages/media-cache && pnpm run build >/dev/null
	@echo "📦 Packing media-cache → $(MEDIA_CACHE_TGZ)..."
	@cd packages/media-cache && npm pack --pack-destination . >/dev/null 2>&1
	@echo "✅ $(MEDIA_CACHE_TGZ)"

pack-rn: sync-cpp
	@echo "📦 Packing media-cache-react-native → $(RN_SDK_TGZ)..."
	@cd media-cache-react-native && npm pack --pack-destination . >/dev/null 2>&1
	@echo "✅ $(RN_SDK_TGZ)"

pack-capacitor:
	@echo "📦 Building capacitor-media-cache..."
	@cd capacitor-media-cache && npm run build >/dev/null
	@echo "📦 Packing capacitor-media-cache → $(CAPACITOR_TGZ)..."
	@cd capacitor-media-cache && npm pack --pack-destination . >/dev/null 2>&1
	@echo "✅ $(CAPACITOR_TGZ)"

pack-all: pack-core pack-rn pack-capacitor

# ── Install test apps from packed tarballs ────────────────────
#
# Always invokes `npm install <explicit-tgz-path>` rather than bare `npm install`.
# Bare `npm install` would re-resolve from package-lock.json and could fall back
# to file:directory links if the lockfile points there. The explicit path forces
# npm to use the freshly built tarball every time, overriding anything in the
# lockfile.

install-test-app-rn: pack-core pack-rn
	@echo "📥 Installing tarballs into test-app-rn..."
	@cd test-app-rn && npm install \
		../$(MEDIA_CACHE_TGZ) \
		../$(RN_SDK_TGZ) \
		--no-audit --no-fund >/dev/null
	@$(MAKE) --no-print-directory reset-rn-metro
	@echo "✅ test-app-rn installed:"
	@echo "   • media-cache              ← ../$(MEDIA_CACHE_TGZ)"
	@echo "   • media-cache-react-native ← ../$(RN_SDK_TGZ)"

# Clears Metro / watchman / metro-file-map caches AND kills any running Metro
# process on :8081 so the next launch rebundles from source.
#
# Why kill: Metro keeps the resolved module graph + bytecode in memory.
# Clearing disk caches alone doesn't invalidate that — a long-running
# `npm start` will happily keep serving the old bundle (including stale
# scheme strings, stale imports, stale deep-link handlers) even after you
# edit the files. That cost us a full debug cycle hunting phantom bugs
# during the deep-link migration; don't repeat it.
#
# Re-installing media-cache as a real directory on top of a prior symlink
# also leaves a stale entry in Metro's Haste file map ("node_modules/
# media-cache already exists in the file map as a file") which crashes
# `expo start` on the next run. `install-test-app-rn` invokes this
# automatically; run manually if you see the TreeFS error or suspect
# stale JS is being served.
reset-rn-metro:
	@echo "🧹 Resetting Metro / watchman / metro-file-map caches..."
	@rm -rf test-app-rn/node_modules/.cache
	@rm -rf /tmp/metro-* /tmp/haste-map-* 2>/dev/null || true
	@command -v watchman >/dev/null 2>&1 && watchman watch-del-all >/dev/null 2>&1 || true
	@pids=$$(lsof -tiTCP:8081 -sTCP:LISTEN 2>/dev/null); \
	if [ -n "$$pids" ]; then \
	  echo "🔪 Killing running Metro on :8081 (pids: $$pids) to force fresh bundle..."; \
	  kill $$pids 2>/dev/null || true; \
	  sleep 1; \
	  pids2=$$(lsof -tiTCP:8081 -sTCP:LISTEN 2>/dev/null); \
	  [ -n "$$pids2" ] && kill -9 $$pids2 2>/dev/null || true; \
	  echo "   Restart Metro with \`cd test-app-rn && npm start\` before running e2e tests."; \
	else \
	  echo "✅ Metro caches cleared. Next \`npm start\` will rebuild the file map."; \
	fi

install-test-app-ionic: pack-core pack-capacitor
	@echo "📥 Installing tarballs into test-app-ionic..."
	@cd test-app-ionic && npm install \
		../$(MEDIA_CACHE_TGZ) \
		../$(CAPACITOR_TGZ) \
		--no-audit --no-fund >/dev/null
	@echo "✅ test-app-ionic installed:"
	@echo "   • media-cache           ← ../$(MEDIA_CACHE_TGZ)"
	@echo "   • capacitor-media-cache ← ../$(CAPACITOR_TGZ)"

install-test-apps: install-test-app-rn install-test-app-ionic

# ── Clean all build caches ────────────────────────────────────

clean:
	@echo "🧹 Cleaning build caches..."
	@# C++ / CMake
	-rm -rf libmediacache/build libmediacache/build-cov
	@# SwiftPM
	-rm -rf MediaCacheKit/.build
	@# iOS Pods & build artifacts
	-rm -rf test-app-rn/ios/Pods test-app-rn/ios/build
	-rm -rf test-app-flutter/ios/Pods
	-rm -rf test-app-ionic/ios/App/Pods test-app-ionic/ios/build
	@# Android build / gradle / cxx caches
	-rm -rf test-app-rn/android/.gradle test-app-rn/android/app/build test-app-rn/android/build test-app-rn/android/app/.cxx
	-rm -rf test-app-android/.gradle test-app-android/app/build test-app-android/build
	-rm -rf test-app-ionic/android/.gradle test-app-ionic/android/app/build test-app-ionic/android/capacitor-cordova-android-plugins/build
	-rm -rf mediacache-android/build mediacache-android/.cxx
	-rm -rf capacitor-media-cache/android/build
	@# Flutter
	-rm -rf test-app-flutter/.dart_tool test-app-flutter/build
	@# Metro / RN cache
	-rm -rf /tmp/metro-* /tmp/haste-map-*
	-rm -rf test-app-rn/node_modules/.cache
	@# RN native module SDK build artifacts
	-rm -rf media-cache-react-native/android/build
	@# Generated tarballs from `make pack-*`
	-rm -f $(MEDIA_CACHE_TGZ) $(RN_SDK_TGZ) $(CAPACITOR_TGZ)
	@# Xcode DerivedData (all test app iOS builds)
	-rm -rf ~/Library/Developer/Xcode/DerivedData/MediaCacheDemo-*
	-rm -rf ~/Library/Developer/Xcode/DerivedData/Runner-*
	-rm -rf ~/Library/Developer/Xcode/DerivedData/App-*
	-rm -rf ~/Library/Developer/Xcode/DerivedData/Pods-*
	@echo "✅ All build caches cleared."

# ── Emulator/Simulator helpers ────────────────────────────────

ensure-android-emulator:
	@if ! adb devices 2>/dev/null | grep -E 'emulator-[0-9]+\s+device' >/dev/null; then \
		echo "📱 Starting Android emulator ($(AVD_NAME))..."; \
		$$ANDROID_HOME/emulator/emulator -avd $(AVD_NAME) -no-snapshot-load >emulator.log 2>&1 & \
		echo "   Waiting for emulator to boot (log: emulator.log)..."; \
		adb wait-for-device; \
		while [ "$$(adb shell getprop sys.boot_completed 2>/dev/null)" != "1" ]; do sleep 2; done; \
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
		open -a Simulator; \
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

e2e-native-android: ensure-android-emulator start-test-server
	cd test-app-android && ./gradlew :mediacache-android:clean :mediacache-android:connectedDebugAndroidTest
	$(call android-test-summary,mediacache-android/build/outputs/androidTest-results/connected/debug)

e2e-native-ios: sync-cpp ensure-ios-simulator start-test-server
	@# nlohmann/json is symlinked from libmediacache/build/_deps; ensure CMake has fetched it
	@mkdir -p libmediacache/build && cd libmediacache/build && cmake .. -DCMAKE_BUILD_TYPE=Debug >/dev/null 2>&1
	cd MediaCacheKit && swift package resolve
	cd MediaCacheKit && set -o pipefail && swift test 2>&1 | tee /dev/stderr | tail -5

# ── React Native (Detox) ─────────────────────────────────────
# install-test-app-rn implies pack-core + pack-rn (which itself implies sync-cpp).

e2e-rn-android: install-test-app-rn ensure-android-emulator start-test-server
	cd test-app-rn && npm run e2e:build:android && npm run e2e:test:android

e2e-rn-ios: install-test-app-rn ensure-ios-simulator start-test-server
	cd test-app-rn/ios && LANG=en_US.UTF-8 LC_ALL=en_US.UTF-8 pod install
	cd test-app-rn && npm run e2e:build:ios && npm run e2e:test:ios

# ── Flutter (integration_test) ────────────────────────────────

e2e-flutter-android: ensure-android-emulator start-test-server
	@device_id=$$(adb devices | grep -E 'emulator-[0-9]+\s+device' | head -1 | cut -f1) && \
	if [ -z "$$device_id" ] || [ "$$(adb -s $$device_id shell getprop sys.boot_completed 2>/dev/null)" != "1" ]; then \
		echo "📱 Emulator unhealthy – restarting..."; \
		adb -s $$device_id emu kill 2>/dev/null || true; sleep 2; \
		$$ANDROID_HOME/emulator/emulator -avd $(AVD_NAME) -no-snapshot-load >emulator.log 2>&1 & \
		adb wait-for-device; \
		while [ "$$(adb shell getprop sys.boot_completed 2>/dev/null)" != "1" ]; do sleep 2; done; \
		device_id=$$(adb devices | grep -E 'emulator-[0-9]+\s+device' | head -1 | cut -f1); \
		echo "   Emulator restarted ($$device_id)."; \
	fi && \
	echo "📱 Using device: $$device_id" && \
	cd test-app-flutter && flutter test integration_test/media_cache_test.dart -d "$$device_id"

e2e-flutter-ios: sync-cpp ensure-ios-simulator start-test-server
	cd test-app-flutter && flutter test integration_test/media_cache_test.dart -d "$(IOS_SIMULATOR)"

# ── Capacitor / Ionic (Maestro) ───────────────────────────────
# install-test-app-ionic implies pack-core + pack-capacitor.

e2e-ionic-android: install-test-app-ionic ensure-android-emulator start-test-server
	@# Clean stale mediacache-android build output (avoids duplicate-class errors
	@# when the previous suite in the same make run built mediacache-android via
	@# a different gradle project with different artifact layout).
	@rm -rf mediacache-android/build
	cd test-app-ionic && npm run e2e:assemble:android
	@# Emulator may have died during the long gradle build – ensure it is healthy
	@device_id=$$(adb devices 2>/dev/null | grep -E 'emulator-[0-9]+\s+device' | head -1 | cut -f1); \
	if [ -z "$$device_id" ] || [ "$$(adb -s $$device_id shell getprop sys.boot_completed 2>/dev/null)" != "1" ]; then \
		echo "📱 Emulator unhealthy – restarting..."; \
		adb -s $$device_id emu kill 2>/dev/null || true; sleep 2; \
		$$ANDROID_HOME/emulator/emulator -avd $(AVD_NAME) -no-snapshot-load >emulator.log 2>&1 & \
		adb wait-for-device; \
		while [ "$$(adb shell getprop sys.boot_completed 2>/dev/null)" != "1" ]; do sleep 2; done; \
		echo "   Emulator restarted."; \
	fi
	adb install -r test-app-ionic/android/app/build/outputs/apk/debug/app-debug.apk
	cd test-app-ionic && npm run e2e:test:android

e2e-ionic-ios: install-test-app-ionic sync-cpp ensure-ios-simulator start-test-server
	cd test-app-ionic && npm run e2e:build:ios && npm run e2e:test:ios

# ── Platform aggregates (continue on failure, report at end) ──

SUITES_ANDROID := e2e-native-android e2e-rn-android e2e-flutter-android e2e-ionic-android
SUITES_IOS     := e2e-native-ios e2e-rn-ios e2e-flutter-ios e2e-ionic-ios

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
	for suite in $(SUITES_ANDROID) $(SUITES_IOS); do \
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
