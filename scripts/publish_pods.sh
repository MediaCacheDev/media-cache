#!/usr/bin/env bash
#
# Push the two binary podspecs, CMediaCache and MediaCacheKit, to our own
# CocoaPods spec repo (MediaCacheDev/podspecs) in dependency order. CocoaPods
# Trunk stopped accepting new pods on 2 December 2026, so this repo is
# where CocoaPods users get them:
#
#   source 'https://cdn.cocoapods.org/'
#   source 'https://github.com/MediaCacheDev/podspecs.git'
#   pod 'MediaCacheKit', '~> 1.0'
#
# SwiftPM users resolve the root /Package.swift instead.
#
# What this script does
# ─────────────────────
#  1. Verifies dist/{CMediaCache,MediaCacheKit}.xcframework.zip exist
#     (the GitHub Release assets the podspecs download).
#  2. Generates dist/podspecs/{CMediaCache,MediaCacheKit}.podspec. They differ
#     from the source-form `apple/MediaCacheKit/MediaCacheKit.podspec` (which
#     compiles .cpp/.swift in-tree for dev) in that they:
#       • set `s.source = { :http => 'https://github.com/.../v<X>/<artifact>.xcframework.zip', :sha256 => '<hash>' }`
#       • set `s.vendored_frameworks = '<artifact>.xcframework'`
#       • have NO `s.source_files` (binary distribution, no compile)
#     Same template the local-mirror writer in `build_xcframework.sh`
#     uses, but the `:http` URL points at the public GitHub Release
#     instead of `file://`.
#  3. `pod repo push`es CMediaCache, then MediaCacheKit (which depends on
#     it). Each push validates the spec, downloading the zip, then commits
#     and pushes to the spec repo.
#
# The bindings' podspecs are not pushed. They ship inside their own packages
# and depend on MediaCacheKit from the spec repo: React Native autolinking and
# Capacitor read `media-cache-react-native.podspec` and
# `MediaCacheCapacitor.podspec` from node_modules, and Flutter reads
# `media_cache.podspec` from the pub package. Apps add the two `source`
# lines above (the React Native package's Expo config plugin and its
# `setup-ios` command write them).
#
# Pre-requisites
# ──────────────
#   • The v<VERSION> GitHub Release exists and is public: the podspecs
#     download their zips from it. The umbrella `make publish` target runs
#     publish_release.sh (which tags, pushes and creates the release)
#     before publish_pods.sh.
#   • The spec repo exists on GitHub, is public, and has at least one
#     commit (CocoaPods can't add an empty repo). You can push to it.
#     The script runs `pod repo add` the first time.
#
# Usage
# ─────
#    scripts/publish_pods.sh
#    scripts/publish_pods.sh --dry-run        # generate podspecs + lint, no push
#    scripts/publish_pods.sh --skip <pod>     # skip e.g. --skip CMediaCache
#    scripts/publish_pods.sh --only <pod>     # push only the named pod
#
# Environment variables
# ─────────────────────
#    GITHUB_REPO_URL    https://github.com/MediaCacheDev/media-cache (default)
#    SPECS_REPO_URL     https://github.com/MediaCacheDev/podspecs.git (default)
#    SPECS_REPO_NAME    Local name for the spec repo (default: mediacache)

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DIST_DIR="$REPO_ROOT/dist"
PODSPECS_DIR="$DIST_DIR/podspecs"
GITHUB_REPO_URL="${GITHUB_REPO_URL:-https://github.com/MediaCacheDev/media-cache}"
SPECS_REPO_URL="${SPECS_REPO_URL:-https://github.com/MediaCacheDev/podspecs.git}"
SPECS_REPO_NAME="${SPECS_REPO_NAME:-mediacache}"
CP_REPOS_DIR="${CP_REPOS_DIR:-$HOME/.cocoapods/repos}"

# ── Args ──────────────────────────────────────────────────────────────

DRY_RUN=0
SKIP_LIST=""
ONLY=""

while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run) DRY_RUN=1 ;;
    --skip)    SKIP_LIST="${SKIP_LIST}${SKIP_LIST:+ }${2:?--skip needs an arg}"; shift ;;
    --only)    ONLY="${2:?--only needs an arg}"; shift ;;
    --help|-h)
      sed -n '2,/^set -euo pipefail$/p' "$0" | sed -E 's/^# ?//'
      exit 0
      ;;
    -*) echo "❌  Unknown flag: $1" >&2; exit 2 ;;
    *)  echo "❌  Unexpected positional arg: $1 (versions live in versions.env)" >&2; exit 2 ;;
  esac
  shift
done

cd "$REPO_ROOT"

# shellcheck source=/dev/null
. "$REPO_ROOT/versions.env"

# shellcheck source=lib/dev_machine_only.sh
. "$REPO_ROOT/scripts/lib/dev_machine_only.sh"
dev_machine_only "The podspecs repo"
# CMediaCache + MediaCacheKit binary podspecs share the native version
# (their xcframeworks are built from the same C++ tree).
VERSION="${MEDIA_CACHE_NATIVE_VERSION:?versions.env did not set MEDIA_CACHE_NATIVE_VERSION}"

# ── Pre-flight ────────────────────────────────────────────────────────

command -v pod >/dev/null 2>&1 || {
  echo "❌  CocoaPods not found. Install:  sudo gem install cocoapods" >&2
  exit 1
}

if [ "$DRY_RUN" -eq 0 ]; then
  if [ ! -d "$CP_REPOS_DIR/$SPECS_REPO_NAME" ]; then
    echo "➕  Adding spec repo $SPECS_REPO_NAME → $SPECS_REPO_URL"
    pod repo add "$SPECS_REPO_NAME" "$SPECS_REPO_URL" || {
      echo "❌  pod repo add failed. Does $SPECS_REPO_URL exist, with at least one commit?" >&2
      exit 1
    }
  fi
  pod repo update "$SPECS_REPO_NAME" >/dev/null
fi

CMC_ZIP="$DIST_DIR/CMediaCache.xcframework.zip"
MCK_ZIP="$DIST_DIR/MediaCacheKit.xcframework.zip"
[ -f "$CMC_ZIP" ] || { echo "❌  Missing $CMC_ZIP - run \`make build-xcframework\` first" >&2; exit 1; }
[ -f "$MCK_ZIP" ] || { echo "❌  Missing $MCK_ZIP - run \`make build-xcframework\` first" >&2; exit 1; }

# ── Re-align derived files with versions.env (idempotent) ───────────
# bump_versions.sh handles all the source-form podspecs + package.jsons
# in one shot - idempotent, safe to re-run. If the dev forgot to run
# `make bump-versions` after editing versions.env, this catches it.
echo "✏️   Re-aligning derived files with versions.env..."
"$REPO_ROOT/scripts/bump_versions.sh"

# ── Compute checksums ────────────────────────────────────────────────
# `swift package compute-checksum` here is consistent with what we use
# for SwiftPM (see scripts/publish_release.sh); for CocoaPods the
# canonical way is `shasum -a 256` of the entire zip envelope, which
# IS what `pod` does at install time. We use shasum here to match
# what CocoaPods will compute downstream.

echo "🔐  Computing CocoaPods checksums (sha256 of the zip envelope)..."
CMC_SHA="$(shasum -a 256 "$CMC_ZIP" | awk '{print $1}')"
MCK_SHA="$(shasum -a 256 "$MCK_ZIP" | awk '{print $1}')"
echo "    CMediaCache.xcframework.zip   sha256: ${CMC_SHA:0:12}…"
echo "    MediaCacheKit.xcframework.zip sha256: ${MCK_SHA:0:12}…"

# ── Generate the binary podspecs ────────────────────────────────────

mkdir -p "$PODSPECS_DIR"

# CMediaCache: the underlying C++/ObjC++ binary. Direct consumers are
# rare (plugin authors writing `IEvictionPolicy` against the C++ API);
# normal Swift consumers depend transitively via MediaCacheKit.
cat > "$PODSPECS_DIR/CMediaCache.podspec" <<EOF
# Auto-generated by scripts/publish_pods.sh - DO NOT EDIT.
# Source of truth for s.version: scripts/bump_versions.sh.
# Source of truth for s.source URL + sha256: scripts/publish_pods.sh.
# Hand-edit instead: apple/MediaCacheKit/MediaCacheKit.podspec (source-form,
# used by in-repo dev) or scripts/build_xcframework.sh (local-mirror
# variant). The published binary spec lives only here.

Pod::Spec.new do |s|
  s.name             = 'CMediaCache'
  s.version          = '$VERSION'
  s.summary          = 'libmediacache C++/ObjC++ core - binary xcframework distribution'
  s.description      = 'Cross-platform streaming media cache C++ core. Direct consumers are rare; most users pull this transitively via MediaCacheKit.'
  s.homepage         = 'https://mediacache.dev'
  s.license          = { :type => 'MIT', :text => 'See https://github.com/MediaCacheDev/media-cache/blob/main/LICENSE' }
  s.author           = { 'Daniel Kasprowicz' => '9932671+danielkpl2@users.noreply.github.com' }
  s.ios.deployment_target = '15.0'

  s.source = {
    :http   => '$GITHUB_REPO_URL/releases/download/v$VERSION/CMediaCache.xcframework.zip',
    :sha256 => '$CMC_SHA',
  }
  s.vendored_frameworks = 'CMediaCache.xcframework'

  # Matches what \`scripts/build_xcframework.sh\` writes into the
  # local mirror - see that script's docstring for why
  # \`static_framework = true\` is required for the
  # \`use_frameworks!\` host case.
  s.static_framework = true

  s.frameworks = 'Foundation', 'AVFoundation', 'Network'
  s.library    = 'c++'
  s.pod_target_xcconfig = {
    'CLANG_CXX_LANGUAGE_STANDARD' => 'c++17',
  }
end
EOF

# MediaCacheKit: the Swift API. This is the default consumer entry -
# 99% of CocoaPods users add `pod 'MediaCacheKit'` and never reference
# CMediaCache directly.
cat > "$PODSPECS_DIR/MediaCacheKit.podspec" <<EOF
# Auto-generated by scripts/publish_pods.sh - DO NOT EDIT. See the
# CMediaCache.podspec sibling for the full rationale.

Pod::Spec.new do |s|
  s.name             = 'MediaCacheKit'
  s.version          = '$VERSION'
  s.summary          = 'iOS media caching SDK - Swift over libmediacache C++ core'
  s.description      = 'Cache-while-playing for HTTP/HLS/DASH media (images, video, audio). Range requests, resumable downloads, configurable eviction.'
  s.homepage         = 'https://mediacache.dev'
  s.license          = { :type => 'MIT', :text => 'See https://github.com/MediaCacheDev/media-cache/blob/main/LICENSE' }
  s.author           = { 'Daniel Kasprowicz' => '9932671+danielkpl2@users.noreply.github.com' }
  s.ios.deployment_target = '15.0'
  s.swift_version    = '5.9'

  s.source = {
    :http   => '$GITHUB_REPO_URL/releases/download/v$VERSION/MediaCacheKit.xcframework.zip',
    :sha256 => '$MCK_SHA',
  }
  s.vendored_frameworks = 'MediaCacheKit.xcframework'

  s.static_framework = true
  s.dependency 'CMediaCache', '$VERSION'

  s.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES',
  }
end
EOF

echo "📝  Wrote $PODSPECS_DIR/{CMediaCache,MediaCacheKit}.podspec"

# ── Lint before pushing ──────────────────────────────────────────────
#
# `pod spec lint --quick` checks structure only; it doesn't download the
# `:http` zip. `pod repo push` does the full validation below. The binary
# specs always warn about a vendored framework with no source files of its
# own, which is the right shape for a prebuilt distribution.

echo ""
echo "🔍  Linting podspecs locally (pod spec lint --quick)..."
for spec in "$PODSPECS_DIR/CMediaCache.podspec" "$PODSPECS_DIR/MediaCacheKit.podspec"; do
  echo "    • $(basename "$spec")"
  pod spec lint "$spec" --quick --allow-warnings \
    >/tmp/pod-lint-"$(basename "$spec")".log 2>&1 || {
    echo "❌  Lint failed - see /tmp/pod-lint-$(basename "$spec").log" >&2
    exit 1
  }
done

# ── Dry-run exit ─────────────────────────────────────────────────────

if [ "$DRY_RUN" -eq 1 ]; then
  echo ""
  echo "🟡  --dry-run: stopping after lint. Generated podspecs:"
  ls -la "$PODSPECS_DIR/"*.podspec
  exit 0
fi

# ── Push ─────────────────────────────────────────────────────────────
#
# Validation resolves MediaCacheKit's dependency on CMediaCache from the
# spec repo itself, which already holds it after the first push.

push_pod() {
  local spec="$1"
  local pod_name; pod_name="$(basename "$spec" .podspec)"
  if [ -d "$CP_REPOS_DIR/$SPECS_REPO_NAME/$pod_name/$VERSION" ]; then
    echo "↪️  $pod_name@$VERSION is already in $SPECS_REPO_NAME - skipping."
    return 0
  fi
  echo "🚀  pod repo push $SPECS_REPO_NAME $pod_name@$VERSION..."
  pod repo push "$SPECS_REPO_NAME" "$spec" \
    --sources="$SPECS_REPO_NAME,https://cdn.cocoapods.org/" \
    --allow-warnings --skip-tests
  echo "    ✅ $pod_name@$VERSION pushed"
}

skip() {
  local name="$1"
  if [ -n "$ONLY" ] && [ "$ONLY" != "$name" ]; then return 0; fi
  for s in $SKIP_LIST; do
    [ "$s" = "$name" ] && return 0
  done
  return 1
}

echo ""
if skip CMediaCache; then echo "↪️  skip CMediaCache"
else push_pod "$PODSPECS_DIR/CMediaCache.podspec"
fi

if skip MediaCacheKit; then echo "↪️  skip MediaCacheKit"
else push_pod "$PODSPECS_DIR/MediaCacheKit.podspec"
fi

# ── Summary ─────────────────────────────────────────────────────────

echo ""
echo "══════════════════════════════════════════════════════════════"
echo "  Pods pushed to $SPECS_REPO_URL (native v$VERSION)"
echo "──────────────────────────────────────────────────────────────"
echo "  Consumer Podfile:"
echo "    source 'https://cdn.cocoapods.org/'"
echo "    source '$SPECS_REPO_URL'"
echo "    pod 'MediaCacheKit', '~> $VERSION'   # pulls CMediaCache transitively"
echo ""
echo "  The React Native, Capacitor and Flutter podspecs ship inside their"
echo "  npm and pub packages (make publish-npm, make publish-pub)."
echo "══════════════════════════════════════════════════════════════"
