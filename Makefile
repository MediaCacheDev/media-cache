# ──────────────────────────────────────────────────────────────
# E2E test targets for media-cache
#
# Usage:
#   make e2e-android          # all Android e2e (native + RN + Flutter + Ionic)
#   make e2e-ios              # all iOS e2e (native + RN + Flutter + Ionic)
#   make e2e-all              # everything
#   make e2e-rn-android       # just React Native on Android
#   make e2e-native-ios       # just the native Swift/C++ SDK tests
#
# Prerequisites:
#   - Android emulator running (avdName: Pixel_9_Pro)
#   - iOS simulator booted (iPhone 16 Pro)
#   - Metro bundler running for RN tests (cd test-app-rn && npm start)
# ──────────────────────────────────────────────────────────────

.PHONY: e2e-all e2e-android e2e-ios \
        e2e-native-android e2e-native-ios \
        e2e-rn-android e2e-rn-ios \
        e2e-flutter-android e2e-flutter-ios \
        e2e-ionic-android e2e-ionic-ios

# ── Native SDK tests ──────────────────────────────────────────

e2e-native-android:
	cd test-app-android && ./gradlew :mediacache-android:connectedDebugAndroidTest

e2e-native-ios:
	cd MediaCacheKit && swift test

# ── React Native (Detox) ─────────────────────────────────────

e2e-rn-android:
	cd test-app-rn && npm run e2e:build:android && npm run e2e:test:android

e2e-rn-ios:
	cd test-app-rn && npm run e2e:build:ios && npm run e2e:test:ios

# ── Flutter (integration_test) ────────────────────────────────

e2e-flutter-android:
	cd test-app-flutter && flutter test integration_test/media_cache_test.dart -d emulator

e2e-flutter-ios:
	cd test-app-flutter && flutter test integration_test/media_cache_test.dart -d "iPhone 16 Pro"

# ── Capacitor / Ionic (Maestro) ───────────────────────────────

e2e-ionic-android:
	cd test-app-ionic && npm run e2e:build:android && npm run e2e:test:android

e2e-ionic-ios:
	cd test-app-ionic && npm run e2e:build:ios && npm run e2e:test:ios

# ── Platform aggregates ───────────────────────────────────────

e2e-android: e2e-native-android e2e-rn-android e2e-flutter-android e2e-ionic-android

e2e-ios: e2e-native-ios e2e-rn-ios e2e-flutter-ios e2e-ionic-ios

e2e-all: e2e-android e2e-ios
