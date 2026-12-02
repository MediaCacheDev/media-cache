#!/usr/bin/env bash
#
# Keeps the five language surfaces agreeing on one default cache name.
#
# The failure mode is silent and only shows up on a user's device. The Swift
# SDK defaulted to `MediaCache` while its own React Native and Capacitor
# bridges defaulted to `mediacache`, so the same app reached two directories
# depending on the binding it went through, and whether those are even
# distinct depends on the volume's case-sensitivity - which is not the same on
# a device as on the host a simulator runs on. Nothing failed; the cache was
# just empty.
#
# It drifted because the word was written out at each of thirteen call sites
# rather than declared once. So this checks two things: that the declarations
# agree, and that no call site has started spelling its own again.
set -uo pipefail

cd "$(dirname "$0")/.."

fail=0

# The declarations, each the single source for its bundle. TypeScript has two:
# the Capacitor plugin's native entry point cannot import the JS core without
# pulling the web engine into a native app's bundle, so it carries its own copy
# and this script is what keeps the two in step.
declare -a DECLARATIONS=(
  "apple/MediaCacheKit/Sources/CMediaCache/MCPaths.mm|NSString * const MCDefaultCacheName = @\"mediacache\";"
  "android/media-cache/src/main/java/dev/mediacache/MediaCache.kt|const val DEFAULT_NAME = \"mediacache\""
  "dart/media_cache/lib/src/types.dart|const String defaultCacheName = 'mediacache';"
  "js/core/src/namespaced-storage.ts|export const DEFAULT_CACHE_NAME = \"mediacache\";"
  "js/capacitor/src/default-cache-name.ts|export const DEFAULT_CACHE_NAME = 'mediacache';"
)

for entry in "${DECLARATIONS[@]}"; do
  file="${entry%%|*}"
  line="${entry#*|}"
  if ! grep -qF "$line" "$file" 2>/dev/null; then
    echo "❌ $file no longer declares the default as \`mediacache\`"
    echo "   expected: $line"
    fail=1
  fi
done

# Every other source file that names a default is re-declaring one. Tests are
# exempt: asserting the literal is the point of them. So are the declarations
# above, `mediacache::`-prefixed storage keys (namespaced data rather than a
# default being chosen), and the custom URL scheme the AVPlayer resource
# loader registers and the range data source name, which are the same word for
# an unrelated reason.
hits="$(grep -rnE "[\"']mediacache[\"']" \
  android/media-cache/src/main \
  apple/MediaCacheKit/Sources \
  dart/media_cache/lib \
  dart/media_cache/android/src/main \
  dart/media_cache/ios \
  js/core/src \
  js/react-native/src \
  js/react-native/ios \
  js/react-native/android/src/main \
  js/capacitor/src \
  js/capacitor/ios/Sources \
  js/capacitor/android/src/main \
  --include="*.kt" --include="*.swift" --include="*.mm" \
  --include="*.dart" --include="*.ts" 2>/dev/null \
  | grep -vE '/(__tests__|Tests)/' \
  | grep -vE '/(MCPaths\.mm|namespaced-storage\.ts|default-cache-name\.ts):' \
  | grep -vE '^android/media-cache/src/main/java/dev/mediacache/MediaCache\.kt:[0-9]+: *const val DEFAULT_NAME' \
  | grep -vE '^dart/media_cache/lib/src/types\.dart:[0-9]+: *const String defaultCacheName' \
  | grep -vE 'scheme = ' \
  | grep -vE '(RANGE_DATA_SOURCE_NAME|rangeDataSourceName) = ' \
  | grep -vE ':[0-9]+: *(//|\*|/\*|#|///)' \
  || true)"

if [ -n "$hits" ]; then
  echo "❌ a call site is spelling the default name itself instead of using"
  echo "   MCDefaultCacheName / CacheLocation.DEFAULT_NAME / defaultCacheName /"
  echo "   DEFAULT_CACHE_NAME:"
  echo "$hits"
  fail=1
fi

if [ $fail -eq 0 ]; then
  echo "✅ default cache name consistent across Swift, Kotlin, Dart and TypeScript"
fi
exit $fail
