#!/usr/bin/env bash
# verify_rn_expo_consumer.sh - `expo prebuild` a stock Expo app that uses the RN binding.
#
# The RN tester app keeps its ios/ folder in git with the spec repo written into
# the Podfile by hand, so the Expo config plugin never runs there. This script
# stands in for a user's managed Expo app: it creates one from Expo's template
# in a temp directory, installs media-cache and media-cache-react-native from
# Verdaccio as a user would from npm, enables the plugin in app.json, runs
# `expo prebuild`, and checks the generated Podfile has the spec repo. Then it
# runs `pod install`, which must resolve MediaCacheKit through that Podfile.
#
# Until release day the spec repo has nothing in it, so the install swaps its
# URL for the local spec repo (~/.cocoapods/repos/media-cache-local), the
# stand-in the tester apps use. BUILD=1 also builds the app for the simulator.
#
# Usage: scripts/verify_rn_expo_consumer.sh [expo-sdk]   (default: the latest)
#   KEEP=1 keeps the temp directory for inspection.
set -euo pipefail

SDK="${1:-}"
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck disable=SC1091
source "$REPO_ROOT/versions.env"
REGISTRY="${NPM_REGISTRY:-http://localhost:4873}"
LOCAL_SPECS="${COCOAPODS_LOCAL_REPO:-$HOME/.cocoapods/repos/media-cache-local}"
SPECS_REPO_URL="$(node -p "require('$REPO_ROOT/js/react-native/bin/podfile-sources').SPECS_REPO_URL")"

WORK="$(mktemp -d)"
if [ "${KEEP:-}" = "1" ]; then
  echo "Keeping $WORK"
else
  trap 'rm -rf "$WORK"' EXIT
fi
APP="$WORK/app"

fail() { echo "❌ $*" >&2; exit 1; }
# Runs a command quietly, showing its output only if it fails.
quiet() {
  local out
  out="$("$@" 2>&1)" || { echo "$out" >&2; fail "$*"; }
}

curl -sf -o /dev/null "$REGISTRY/-/ping" || fail "no npm registry at $REGISTRY - run \`make verdaccio-start\`"
[ -d "$LOCAL_SPECS/MediaCacheKit" ] || fail "no MediaCacheKit in $LOCAL_SPECS - run \`make build-xcframework\`"

# A private npm cache: a same-version republish to Verdaccio keeps its version
# number, and a shared cache would hand back the previous bytes.
export npm_config_cache="$WORK/npm-cache"
export npm_config_registry="$REGISTRY"
export CI=1 EXPO_NO_TELEMETRY=1

echo "── Expo app${SDK:+ (SDK $SDK)} in $APP"
quiet npx --yes create-expo-app@latest "$APP" --template "blank-typescript${SDK:+@sdk-$SDK}" --no-install
cd "$APP"
quiet npm install --no-audit --no-fund \
  "media-cache@$MEDIA_CACHE_JS_VERSION" "media-cache-react-native@$MEDIA_CACHE_RN_VERSION"
expo_version="$(node -p 'require("expo/package.json").version')"
rn_version="$(node -p 'require("react-native/package.json").version')"
[ -z "$SDK" ] || [ "${expo_version%%.*}" = "$SDK" ] || fail "asked for SDK $SDK, got expo $expo_version"
echo "✅ expo $expo_version, react-native $rn_version"

node -e '
  const fs = require("fs");
  const app = JSON.parse(fs.readFileSync("app.json", "utf8"));
  app.expo.plugins = [...(app.expo.plugins || []), "media-cache-react-native"];
  app.expo.ios = { ...app.expo.ios, bundleIdentifier: "dev.mediacache.expoconsumer" };
  app.expo.android = { ...app.expo.android, package: "dev.mediacache.expoconsumer" };
  fs.writeFileSync("app.json", JSON.stringify(app, null, 2));
'

echo "── expo prebuild"
quiet npx expo prebuild --no-install
grep -qF "source '$SPECS_REPO_URL'" ios/Podfile || fail "prebuild's Podfile has no spec repo source line"
grep -qF "source 'https://cdn.cocoapods.org/'" ios/Podfile || fail "prebuild's Podfile lost the CocoaPods CDN"
quiet npx expo prebuild --no-install
[ "$(grep -cF "$SPECS_REPO_URL" ios/Podfile)" = 1 ] || fail "a second prebuild added the spec repo again"
echo "✅ ios/Podfile has the spec repo, once"

out="$(npx media-cache-react-native setup-ios)"
case "$out" in *"already has the media-cache spec repo"*) ;; *) echo "$out"; fail "setup-ios should find the plugin's line" ;; esac

echo "── pod install (spec repo → $LOCAL_SPECS)"
perl -pi -e "s{\Q$SPECS_REPO_URL\E}{$LOCAL_SPECS}" ios/Podfile
(cd ios && LANG=en_US.UTF-8 LC_ALL=en_US.UTF-8 quiet pod install)
grep -q "media-cache-react-native" ios/Podfile.lock || fail "autolinking didn't add media-cache-react-native"
# Resolved pods sit at two spaces under PODS:, requirements at four.
resolved="$(grep -oE '^  - MediaCacheKit \([^)]+\)' ios/Podfile.lock | head -1 | sed 's/^  - //')"
[ -n "$resolved" ] || fail "pod install didn't resolve MediaCacheKit"
echo "✅ $resolved resolved through the plugin's Podfile"

if [ "${BUILD:-}" = "1" ]; then
  workspace="$(ls -d ios/*.xcworkspace | head -1)"
  scheme="$(basename "$workspace" .xcworkspace)"
  echo "── $(xcodebuild -version | head -1): $scheme"
  xcodebuild -quiet -workspace "$workspace" -scheme "$scheme" \
    -sdk iphonesimulator -destination 'generic/platform=iOS Simulator' -configuration Debug \
    -derivedDataPath "$WORK/DerivedData" CODE_SIGNING_ALLOWED=NO build
  echo "✅ builds for the simulator"
fi

echo "✅ Expo $expo_version app prebuilds and installs media-cache-react-native $MEDIA_CACHE_RN_VERSION"
