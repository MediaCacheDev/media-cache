#!/usr/bin/env bash
#
# Build CMediaCache.xcframework + MediaCacheKit.xcframework and publish
# them to both:
#   (a) dist/ at the repo root - consumed by SwiftPM .binaryTarget
#       (examples/ios) and as the physical location of the xcframework
#       zips that CocoaPods downloads from.
#   (b) ~/.cocoapods/repos/media-cache-local/ - a private CocoaPods
#       spec repo that acts as the iOS equivalent of Gradle's
#       mavenLocal(). Consumers (React Native / Flutter / Capacitor
#       hybrid SDKs) declare `s.dependency 'MediaCacheKit'` in their
#       podspec; CocoaPods resolves it through this repo without the
#       consumer Podfile needing any explicit `pod 'MediaCacheKit'`
#       line.
#
# This script is invoked automatically by every `e2e-*-ios` Makefile
# target (see `make build-xcframework`).
#
# Why two xcframeworks, not one?
# ------------------------------
# The SwiftPM layout already has two modules: CMediaCache (ObjC++/C++
# core) and MediaCacheKit (Swift on top). Shipping each as its own
# xcframework mirrors that layout one-for-one - the Swift files keep
# `import CMediaCache` exactly as written, and C++ plugin authors write
# `#include <CMediaCache/mediacache/cache_plugin.h>` which resolves via
# the framework's Headers/ via the Xcode -F search path. Consumers add
# one dependency entry (pod 'MediaCacheKit' or a single SwiftPM
# .package); the hosting podspec / Package.swift declares CMediaCache
# as a transitive dependency, so both xcframeworks ship together and
# the two-ness is invisible at the public API surface.
#
# What this script does
# ---------------------
#   1. xcodegen scripts/xcframework.project.yml → build/xcframework/
#        MediaCacheKitBuilder.xcodeproj with CMediaCache + MediaCacheKit
#        framework targets.
#   2. For each (scheme, destination) pair: xcodebuild archive with
#        BUILD_LIBRARY_FOR_DISTRIBUTION=YES SKIP_INSTALL=NO.
#   3. xcodebuild -create-xcframework to merge iOS device + iOS
#      simulator slices into a single .xcframework.
#   4. Flat header copy at dist/mediacache-headers/CMediaCache/* for SPM
#      DemoPlugins targets (binaryTarget doesn't propagate framework
#      Headers/ as a plain -I search path to dependent Clang targets).
#   5. Zip each xcframework + compute sha256, generate a podspec with
#      `s.source = { :http => file://…, :sha256 => … }`, and commit
#      into the local spec repo so CocoaPods can resolve these pods
#      by name for any test app that adds `source 'file://…'` at the
#      top of its Podfile.
#
# Output
# ------
#   dist/CMediaCache.xcframework/
#   dist/MediaCacheKit.xcframework/
#   dist/CMediaCache.xcframework.zip
#   dist/MediaCacheKit.xcframework.zip
#   dist/mediacache-headers/CMediaCache/CMediaCache.h
#   dist/mediacache-headers/CMediaCache/MCNativeCache.h
#   dist/mediacache-headers/CMediaCache/MCPaths.h
#   dist/mediacache-headers/CMediaCache/MCRangeSourceBridge.h
#   dist/mediacache-headers/CMediaCache/mediacache/*.h
#   ~/.cocoapods/repos/media-cache-local/
#     CMediaCache/<version>/CMediaCache.podspec
#     MediaCacheKit/<version>/MediaCacheKit.podspec
#
# Usage
# -----
#   scripts/build_xcframework.sh             # full build, both xcframeworks
#   scripts/build_xcframework.sh --clean     # wipe build/ + dist/ first
#
# Environment variables
# ---------------------
#   COCOAPODS_LOCAL_REPO    Override the spec repo location (default:
#                           ~/.cocoapods/repos/media-cache-local)
#   MEDIA_CACHE_SDK_VERSION Override the podspec version (default: versions.env's
#                           MEDIA_CACHE_NATIVE_VERSION)

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SCRIPT_DIR="$REPO_ROOT/scripts"
BUILD_DIR="$REPO_ROOT/build/xcframework"
DIST_DIR="$REPO_ROOT/dist"
PROJECT_YML="$SCRIPT_DIR/xcframework.project.yml"
PROJECT_DIR="$BUILD_DIR"
PROJECT_PATH="$PROJECT_DIR/MediaCacheKitBuilder.xcodeproj"

SDK_VERSION="${MEDIA_CACHE_SDK_VERSION:-$(sed -n 's/^MEDIA_CACHE_NATIVE_VERSION=//p' "$REPO_ROOT/versions.env")}"
SPEC_REPO_DIR="${COCOAPODS_LOCAL_REPO:-$HOME/.cocoapods/repos/media-cache-local}"

if [ "${1:-}" = "--clean" ]; then
  echo "🧹  Removing $BUILD_DIR and dist/*.xcframework*"
  rm -rf "$BUILD_DIR" \
         "$DIST_DIR/CMediaCache.xcframework" \
         "$DIST_DIR/MediaCacheKit.xcframework" \
         "$DIST_DIR/CMediaCache.xcframework.zip" \
         "$DIST_DIR/MediaCacheKit.xcframework.zip" \
         "$DIST_DIR/mediacache-headers"
fi

command -v xcodegen >/dev/null 2>&1 || {
  echo "❌  xcodegen not found. Install with:  brew install xcodegen"
  exit 1
}

mkdir -p "$BUILD_DIR" "$DIST_DIR"

# ─── 1. Generate the throw-away Xcode project ─────────────────────────

echo "📐  Generating Xcode project → $PROJECT_PATH"
(
  cd "$PROJECT_DIR"
  xcodegen generate --spec "$PROJECT_YML" --project "$PROJECT_DIR" --quiet
)

# ─── 2. Archive both schemes for both destinations ────────────────────

archive_scheme() {
  local scheme="$1"
  local destination="$2"
  local archive_name="$3"
  local archive_path="$BUILD_DIR/archives/$archive_name.xcarchive"

  echo "🔨  Archiving $scheme ($destination) → $archive_name.xcarchive"
  # We rely on xcpretty if available, otherwise raw xcodebuild.
  local pretty=""
  if command -v xcpretty >/dev/null 2>&1; then
    pretty="| xcpretty --no-color --simple"
  fi
  set +e
  eval xcodebuild archive \
    -project "\"$PROJECT_PATH\"" \
    -scheme "\"$scheme\"" \
    -destination "\"$destination\"" \
    -archivePath "\"$archive_path\"" \
    -derivedDataPath "\"$BUILD_DIR/derived-$archive_name\"" \
    -configuration Release \
    -quiet \
    SKIP_INSTALL=NO \
    BUILD_LIBRARY_FOR_DISTRIBUTION=YES \
    $pretty
  local rc=$?
  set -e
  if [ $rc -ne 0 ]; then
    echo "❌  xcodebuild archive failed for $scheme ($destination)"
    exit $rc
  fi
}

rm -rf "$BUILD_DIR/archives"
archive_scheme CMediaCache    "generic/platform=iOS"            "CMediaCache-iphoneos"
archive_scheme CMediaCache    "generic/platform=iOS Simulator"  "CMediaCache-iphonesimulator"
archive_scheme MediaCacheKit  "generic/platform=iOS"            "MediaCacheKit-iphoneos"
archive_scheme MediaCacheKit  "generic/platform=iOS Simulator"  "MediaCacheKit-iphonesimulator"

# ─── 3. Inject C++ plugin-author headers into each CMediaCache slice ──
#
# xcodegen's public-headers copy phase flattens subdirectories into the
# framework's Headers/ dir, which would collapse
# libmediacache/include/mediacache/*.h onto Headers/ and break the
# idiomatic `#include <CMediaCache/mediacache/cache_plugin.h>`
# framework-qualified path. We inject those headers here, preserving
# the mediacache/ subdirectory, before -create-xcframework packages
# each .framework into the final .xcframework.

inject_mediacache_headers() {
  local archive_name="$1"
  local fw="$BUILD_DIR/archives/$archive_name.xcarchive/Products/Library/Frameworks/CMediaCache.framework"
  local dest="$fw/Headers/mediacache"

  if [ ! -d "$fw" ]; then
    echo "❌  Missing CMediaCache.framework at $fw"
    exit 1
  fi

  mkdir -p "$dest"
  cp "$REPO_ROOT"/cpp/libmediacache/include/mediacache/*.h "$dest/"

  # URLSessionPlatformHttp.h is kept at project-visibility in the xcodegen
  # spec (so it doesn't get promoted into the Swift-visible Clang module
  # - its std::shared_ptr body would break `import CMediaCache`). Hybrid
  # SDK .mm bridges still need to #include <CMediaCache/URLSessionPlatformHttp.h>
  # so they can hand a URLSession-backed PlatformHttp to the raw C++
  # MediaCache config. Copy it into the top-level Headers/ dir after the
  # archive completes so the framework-qualified include resolves.
  cp "$REPO_ROOT/apple/MediaCacheKit/Sources/CMediaCache/platform/URLSessionPlatformHttp.h" \
     "$fw/Headers/URLSessionPlatformHttp.h"

  local n
  n=$(find "$dest" -name '*.h' | wc -l | tr -d ' ')
  echo "📁  Injected $n C++ headers → $archive_name.xcarchive .../Headers/mediacache/"
  echo "📁  Injected URLSessionPlatformHttp.h → $archive_name.xcarchive .../Headers/"
}

inject_mediacache_headers "CMediaCache-iphoneos"
inject_mediacache_headers "CMediaCache-iphonesimulator"

# ─── 4. Assemble each xcframework ─────────────────────────────────────

make_xcframework() {
  local name="$1"
  local out="$DIST_DIR/$name.xcframework"
  local device_fw="$BUILD_DIR/archives/$name-iphoneos.xcarchive/Products/Library/Frameworks/$name.framework"
  local sim_fw="$BUILD_DIR/archives/$name-iphonesimulator.xcarchive/Products/Library/Frameworks/$name.framework"

  if [ ! -d "$device_fw" ] || [ ! -d "$sim_fw" ]; then
    echo "❌  Missing .framework in one of the archives:"
    echo "     device:    $device_fw"
    echo "     simulator: $sim_fw"
    exit 1
  fi

  rm -rf "$out"
  echo "📦  Creating $name.xcframework"
  xcodebuild -create-xcframework \
    -framework "$device_fw" \
    -framework "$sim_fw" \
    -output "$out" \
    >/dev/null
  echo "    ✅ $out"
}

make_xcframework CMediaCache
make_xcframework MediaCacheKit

# ─── 5. Flat-header copy for SPM DemoPlugins `-I` consumption ─────────
#
# SPM's .binaryTarget doesn't expose a framework's Headers/ as a plain
# header search path to dependent C++ targets - it's only surfaced via
# the -F (framework search) path for Swift/Clang module imports.
# The DemoPlugins target in examples/ios writes
# `#include <CMediaCache/mediacache/cache_plugin.h>` in plain-C++ land,
# so we also drop a flat copy of the public headers at
# dist/mediacache-headers/CMediaCache/... and point the target's
# cxxSettings.headerSearchPath there in Package.swift / project.yml.

HEADERS_OUT="$DIST_DIR/mediacache-headers/CMediaCache"
rm -rf "$DIST_DIR/mediacache-headers"
mkdir -p "$HEADERS_OUT/mediacache"

# Public C API headers
cp "$REPO_ROOT/apple/MediaCacheKit/Sources/CMediaCache/include/CMediaCache.h"   "$HEADERS_OUT/"
cp "$REPO_ROOT/apple/MediaCacheKit/Sources/CMediaCache/include/MCNativeCache.h" "$HEADERS_OUT/"
cp "$REPO_ROOT/apple/MediaCacheKit/Sources/CMediaCache/include/MCPaths.h"       "$HEADERS_OUT/"
cp "$REPO_ROOT/apple/MediaCacheKit/Sources/CMediaCache/include/MCRangeSourceBridge.h" "$HEADERS_OUT/"

# Public C++ plugin-author headers
cp "$REPO_ROOT"/cpp/libmediacache/include/mediacache/*.h "$HEADERS_OUT/mediacache/"

header_count=$(find "$HEADERS_OUT" -name '*.h' | wc -l | tr -d ' ')
echo "📄  Flat header copy → $HEADERS_OUT ($header_count headers)"

# ─── 6. Publish to local CocoaPods spec repo (mavenLocal for iOS) ─────
#
# This is the linchpin of the "transitive install" UX. The hybrid SDK
# podspecs (media-cache-react-native, media_cache,
# MediaCacheCapacitor) declare `s.dependency 'MediaCacheKit'`, which users
# resolve from our public spec repo (MediaCacheDev/podspecs). For local dev we
# mirror it with a private spec repo at
# ~/.cocoapods/repos/media-cache-local/ (a git-backed directory, like any
# spec repo). Each podspec in that repo has:
#
#   s.source = { :http => 'file:///…/CMediaCache.xcframework.zip',
#                :sha256 => '<zip hash>' }
#
# so CocoaPods "downloads" (really: copies + unzips) the locally-built
# xcframework into its own cache and links it into the consumer app
# through the hybrid SDK's transitive dependency. The sha256 is recomputed
# on every build, so any change to the xcframework binary invalidates
# the CocoaPods External cache and forces a fresh link.
#
# Consumer Podfile needs one line at the top:
#   source 'file://<SPEC_REPO_DIR>'
#   source 'https://cdn.cocoapods.org/'  # for Expo / React / Flutter / Capacitor
# …and then NO direct `pod 'MediaCacheKit'` / `pod 'CMediaCache'` lines -
# exactly what a downstream user does with the public spec repo.

zip_xcframework() {
  local name="$1"
  local src="$DIST_DIR/$name.xcframework"
  local zip="$DIST_DIR/$name.xcframework.zip"

  if [ ! -d "$src" ]; then
    echo "❌  Cannot zip: $src not found"
    exit 1
  fi

  rm -f "$zip"
  # -X strips extended attrs; -r recursive; -q quiet.
  ( cd "$DIST_DIR" && zip -qr -X "$name.xcframework.zip" "$name.xcframework" )
  local size_mb
  size_mb=$(du -m "$zip" | cut -f1)
  echo "🗜   Zipped $name.xcframework → $(basename "$zip") (${size_mb}MB)"
}

zip_xcframework CMediaCache
zip_xcframework MediaCacheKit

CMC_ZIP="$DIST_DIR/CMediaCache.xcframework.zip"
MCK_ZIP="$DIST_DIR/MediaCacheKit.xcframework.zip"
CMC_SHA=$(shasum -a 256 "$CMC_ZIP" | awk '{print $1}')
MCK_SHA=$(shasum -a 256 "$MCK_ZIP" | awk '{print $1}')

mkdir -p "$SPEC_REPO_DIR"
if [ ! -d "$SPEC_REPO_DIR/.git" ]; then
  echo "🏠  Initializing local CocoaPods spec repo at $SPEC_REPO_DIR"
  (
    cd "$SPEC_REPO_DIR"
    git init -q
    git config user.email "build-xcframework@media-cache.local" 2>/dev/null || true
    git config user.name  "build-xcframework" 2>/dev/null || true
    git commit --allow-empty -q -m 'init' >/dev/null
  )
fi

CMC_SPEC_DIR="$SPEC_REPO_DIR/CMediaCache/$SDK_VERSION"
MCK_SPEC_DIR="$SPEC_REPO_DIR/MediaCacheKit/$SDK_VERSION"
mkdir -p "$CMC_SPEC_DIR" "$MCK_SPEC_DIR"

cat > "$CMC_SPEC_DIR/CMediaCache.podspec" <<EOF
Pod::Spec.new do |s|
  s.name             = 'CMediaCache'
  s.version          = '$SDK_VERSION'
  s.summary          = 'libmediacache C++/ObjC++ core - binary xcframework'
  s.homepage         = 'https://mediacache.dev'
  s.license          = { :type => 'MIT' }
  s.author           = { 'Daniel Kasprowicz' => '9932671+danielkpl2@users.noreply.github.com' }
  s.ios.deployment_target = '15.0'

  s.source = {
    :http   => 'file://$CMC_ZIP',
    :sha256 => '$CMC_SHA',
  }
  s.vendored_frameworks = 'CMediaCache.xcframework'

  # Our xcframework archive was produced by \`xcodebuild archive\` without
  # an explicit MACH_O_TYPE, which yields a static library inside the
  # framework bundle. Marking the pod as a static_framework lets it
  # coexist with host apps that use \`use_frameworks!\` (Capacitor,
  # Flutter, or Swift-heavy RN apps) - CocoaPods stops complaining
  # about "transitive dependencies that include statically linked
  # binaries" and links it statically into each consuming framework.
  s.static_framework = true

  s.frameworks = 'Foundation', 'AVFoundation', 'Network'
  s.library    = 'c++'
  s.pod_target_xcconfig = {
    'CLANG_CXX_LANGUAGE_STANDARD' => 'c++17',
  }
end
EOF

cat > "$MCK_SPEC_DIR/MediaCacheKit.podspec" <<EOF
Pod::Spec.new do |s|
  s.name             = 'MediaCacheKit'
  s.version          = '$SDK_VERSION'
  s.summary          = 'iOS media caching SDK - Swift over libmediacache C++ core'
  s.homepage         = 'https://mediacache.dev'
  s.license          = { :type => 'MIT' }
  s.author           = { 'Daniel Kasprowicz' => '9932671+danielkpl2@users.noreply.github.com' }
  s.ios.deployment_target = '15.0'
  s.swift_version    = '5.9'

  s.source = {
    :http   => 'file://$MCK_ZIP',
    :sha256 => '$MCK_SHA',
  }
  s.vendored_frameworks = 'MediaCacheKit.xcframework'

  # See CMediaCache.podspec for why this is set. Same rationale -
  # static framework inside a \`use_frameworks!\` host.
  s.static_framework = true

  s.dependency 'CMediaCache', '$SDK_VERSION'
  s.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES',
  }
end
EOF

(
  cd "$SPEC_REPO_DIR"
  if ! git diff --quiet HEAD -- 2>/dev/null || [ -n "$(git status --porcelain)" ]; then
    git add -A
    git commit -q -m "Publish CMediaCache $SDK_VERSION + MediaCacheKit $SDK_VERSION @ $(date +'%Y-%m-%d %H:%M:%S')"
  fi
) >/dev/null

# ─── 6b. Invalidate CocoaPods auto-mirror + download caches ───────────
# See scripts/invalidate_cocoapods_caches.sh for the full rationale. The
# Makefile target ALSO invokes this script unconditionally on every
# `build-xcframework` call so the up-to-date fast-path still wipes stale
# caches between sessions - duplicating the call here is harmless because
# the script is idempotent.
COCOAPODS_LOCAL_REPO="$SPEC_REPO_DIR" \
  "$SCRIPT_DIR/invalidate_cocoapods_caches.sh"

echo "🏠  Published → $SPEC_REPO_DIR"
echo "    • CMediaCache   $SDK_VERSION  sha256: ${CMC_SHA:0:12}…"
echo "    • MediaCacheKit $SDK_VERSION  sha256: ${MCK_SHA:0:12}…"

# ─── Summary ──────────────────────────────────────────────────────────

echo ""
echo "══════════════════════════════════════════════════════════════"
echo "  XCFramework build complete"
echo "──────────────────────────────────────────────────────────────"
echo "  • $DIST_DIR/CMediaCache.xcframework"
echo "  • $DIST_DIR/MediaCacheKit.xcframework"
echo "  • $CMC_ZIP"
echo "  • $MCK_ZIP"
echo "  • $HEADERS_OUT/  ($header_count public headers)"
echo "  • $SPEC_REPO_DIR (CocoaPods spec repo)"
echo "══════════════════════════════════════════════════════════════"
