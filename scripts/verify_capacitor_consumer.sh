#!/usr/bin/env bash
# verify_capacitor_consumer.sh - build a stock Capacitor app that uses the plugin.
#
# The Ionic tester app pins one Capacitor version, and it carries tester-only
# native code. This script stands in for a user's app on any Capacitor major:
# it creates an empty app in a temp directory, installs media-cache and
# media-cache-capacitor from Verdaccio as a user would from npm, adds the
# platform with Capacitor's own template (Swift Package Manager on iOS from
# Capacitor 8), then type-checks a use of the plugin and builds the native app.
#
# The native SDKs come from the local stand-ins the tester apps use: the AAR
# from mavenLocal, and the root Swift package from dist/spm through a mirror.
# `make verify-capacitor-consumer-{android,ios}` publishes them first.
#
# Usage: scripts/verify_capacitor_consumer.sh <android|ios> [capacitor-major]
#   KEEP=1 keeps the temp directory for inspection.
set -euo pipefail

PLATFORM="${1:-}"
CAP="${2:-8}"
case "$PLATFORM" in
  android|ios) ;;
  *) echo "usage: $0 <android|ios> [capacitor-major]" >&2; exit 2 ;;
esac
if [ "$PLATFORM" = "ios" ] && [ "$CAP" -lt 7 ]; then
  echo "The iOS check builds a Swift Package Manager app, which Capacitor offers from 7." >&2
  exit 2
fi

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck disable=SC1091
source "$REPO_ROOT/versions.env"
REGISTRY="${NPM_REGISTRY:-http://localhost:4873}"

WORK="$(mktemp -d)"
if [ "${KEEP:-}" = "1" ]; then
  echo "Keeping $WORK"
else
  trap 'rm -rf "$WORK"' EXIT
fi
APP="$WORK/app"
mkdir -p "$APP/www"

fail() { echo "❌ $*" >&2; exit 1; }
# Runs a command quietly, showing its output only if it fails.
quiet() {
  local out
  out="$("$@" 2>&1)" || { echo "$out" >&2; fail "$*"; }
}

curl -sf -o /dev/null "$REGISTRY/-/ping" || fail "no npm registry at $REGISTRY - run \`make verdaccio-start\`"

echo "── Capacitor $CAP app ($PLATFORM) in $APP"
cd "$APP"
cat > package.json <<'EOF'
{ "name": "capacitor-consumer-check", "version": "0.0.0", "private": true, "type": "module" }
EOF
echo '<!doctype html><title>media-cache consumer check</title>' > www/index.html

# A private npm cache: a same-version republish to Verdaccio keeps its version
# number, and a shared cache would hand back the previous bytes.
export npm_config_cache="$WORK/npm-cache"
npm install --registry "$REGISTRY" --no-audit --no-fund --loglevel=error \
  "@capacitor/core@^$CAP" "@capacitor/cli@^$CAP" "@capacitor/$PLATFORM@^$CAP" \
  "media-cache@$MEDIA_CACHE_JS_VERSION" "media-cache-capacitor@$MEDIA_CACHE_CAPACITOR_VERSION" \
  typescript@5

installed="$(node -p 'require("@capacitor/core/package.json").version')"
[ "${installed%%.*}" = "$CAP" ] || fail "asked for Capacitor $CAP, npm installed $installed"
echo "✅ @capacitor/core $installed"

echo "── Type-check against @capacitor/core $installed"
cat > check.ts <<'EOF'
import { MediaCache, NativeMediaCache, JsMediaCache } from 'media-cache-capacitor';

export async function open() {
  const options = { name: 'consumer-check' };
  const cache = await MediaCache.create({
    ios: () => NativeMediaCache.create(options),
    android: () => NativeMediaCache.create(options),
    web: () => JsMediaCache.create(options),
  });
  const item = await cache.get('https://example.com/a.jpg');
  return item?.src;
}
EOF
npx tsc --noEmit --strict --skipLibCheck --target es2022 --module esnext \
  --moduleResolution bundler --lib es2022,dom check.ts
echo "✅ check.ts compiles"

quiet npx cap init "Consumer Check" dev.mediacache.consumercheck --web-dir www
if [ "$PLATFORM" = "ios" ] && [ "$CAP" -lt 8 ]; then
  # SPM is the default from 8; 7 offers it as an option. Capacitor 7's `cap add`
  # picks the package manager before it creates CapApp-SPM, so its own update
  # step runs `pod install` and fails. The sync below takes the SPM path.
  npx cap add ios --packagemanager SPM >/dev/null 2>&1 || true
  [ -d ios/App/CapApp-SPM ] || fail "cap add ios --packagemanager SPM didn't create CapApp-SPM"
else
  quiet npx cap add "$PLATFORM"
fi
# The step the README asks of Capacitor 6 and 7 apps, whose templates start
# below the plugin's iOS 15 and API 24. On iOS the CLI copies the deployment
# target into CapApp-SPM.
if [ "$PLATFORM" = "ios" ]; then
  perl -pi -e 's/IPHONEOS_DEPLOYMENT_TARGET = 1[34]\.0;/IPHONEOS_DEPLOYMENT_TARGET = 15.0;/' \
    ios/App/App.xcodeproj/project.pbxproj
else
  perl -pi -e 's/minSdkVersion = 2[23]\b/minSdkVersion = 24/' android/variables.gradle
fi
quiet npx cap sync "$PLATFORM"

if [ "$PLATFORM" = "android" ]; then
  grep -q "media-cache-capacitor" android/capacitor.settings.gradle \
    || fail "cap sync didn't add media-cache-capacitor to the Gradle settings"

  # A user's app gets the AAR from Maven Central; this one from mavenLocal.
  perl -0pi -e 's/(allprojects \{\s*repositories \{\s*google\(\)\s*mavenCentral\(\))/$1\n        mavenLocal()/' \
    android/build.gradle
  grep -q "mavenLocal()" android/build.gradle || fail "couldn't add mavenLocal() to android/build.gradle"

  if [ -z "${ANDROID_HOME:-}" ] && [ -d "$HOME/Library/Android/sdk" ]; then
    export ANDROID_HOME="$HOME/Library/Android/sdk"
  fi
  echo "── Gradle on $(java -version 2>&1 | head -1)"
  (cd android && ./gradlew --quiet :app:assembleDebug)
  APK="android/app/build/outputs/apk/debug/app-debug.apk"
  contents="$(unzip -l "$APK")"
  case "$contents" in *libmediacache_jni.so*) ;; *) fail "$APK has no libmediacache_jni.so" ;; esac
  if [ "$CAP" -ge 7 ]; then
    "$REPO_ROOT/scripts/check_16kb_alignment.sh" "$APK"
  else
    # Placing libraries on 16 KB boundaries in the APK is the app's Android
    # Gradle Plugin's job, and Capacitor 6's template has 8.2.1, below the
    # 8.5.1 that does it. The libraries' own alignment is ours.
    unzip -q "$APK" 'lib/*' -d "$WORK/apk-libs"
    "$REPO_ROOT/scripts/check_16kb_alignment.sh" "$WORK/apk-libs"
    echo "ℹ️  APK zip alignment not checked: Capacitor $CAP's template predates AGP 8.5.1 (see README)"
  fi
else
  [ ! -e ios/App/Podfile ] || fail "Capacitor $CAP created a CocoaPods app; this check is for SPM"
  grep -q "MediaCacheCapacitor" ios/App/CapApp-SPM/Package.swift \
    || fail "cap sync didn't add MediaCacheCapacitor to CapApp-SPM"

  out="$(npx media-cache-capacitor setup-ios)"
  echo "$out"
  case "$out" in *"Nothing to set up"*) ;; *) fail "setup-ios should be a no-op on an SPM app" ;; esac

  # The mirror lives in the project's embedded workspace, which the template
  # doesn't always include.
  ws="ios/App/App.xcodeproj/project.xcworkspace"
  if [ ! -f "$ws/contents.xcworkspacedata" ]; then
    mkdir -p "$ws"
    cat > "$ws/contents.xcworkspacedata" <<'EOF'
<?xml version="1.0" encoding="UTF-8"?>
<Workspace version = "1.0">
   <FileRef location = "self:">
   </FileRef>
</Workspace>
EOF
  fi
  "$REPO_ROOT/scripts/build_spm_local.sh" --mirror ios/App

  echo "── $(xcodebuild -version | head -1)"
  xcodebuild -quiet -project ios/App/App.xcodeproj -scheme App \
    -sdk iphonesimulator -destination 'generic/platform=iOS Simulator' -configuration Debug \
    -derivedDataPath "$WORK/DerivedData" CODE_SIGNING_ALLOWED=NO build
fi

echo "✅ Capacitor $installed app builds for $PLATFORM with media-cache-capacitor $MEDIA_CACHE_CAPACITOR_VERSION"
