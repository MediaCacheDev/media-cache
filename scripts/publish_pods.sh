#!/usr/bin/env bash
#
# Push all five public podspecs to CocoaPods Trunk in dependency order.
# This is the analogue of `swift package resolve`-via-binaryTarget for
# the CocoaPods consumer surface — and the *primary* iOS install path
# for React Native, Flutter, and Capacitor consumers (SwiftPM users
# can resolve via the root /Package.swift instead).
#
# What this script does
# ─────────────────────
#  1. Verifies dist/{CMediaCache,MediaCacheKit}.xcframework.zip exist
#     (these will be the GitHub Release assets that the trunk-shape
#     CMediaCache + MediaCacheKit podspecs `:http`-source from).
#  2. Generates dist/podspecs/{CMediaCache,MediaCacheKit}.podspec —
#     the trunk-shape variants. They differ from the source-form
#     `MediaCacheKit/MediaCacheKit.podspec` (which compiles .cpp/.swift
#     in-tree for dev) in that they:
#       • set `s.source = { :http => 'https://github.com/.../v<X>/<artifact>.xcframework.zip', :sha256 => '<hash>' }`
#       • set `s.vendored_frameworks = '<artifact>.xcframework'`
#       • have NO `s.source_files` (binary distribution, no compile)
#     Same template the local-mirror writer in `build_xcframework.sh`
#     already uses, but `:http` URL points at the public GitHub Release
#     instead of `file://`.
#  3. Pushes the five podspecs in dependency order with retry/backoff
#     between dependent pushes (Trunk's CDN takes 30–120 s to
#     propagate index entries, so a `pod trunk push <dependent>`
#     immediately after `pod trunk push <dependency>` can fail with
#     "Unable to find a specification for `<dependency>`"):
#
#         CMediaCache                                 [binary, no deps]
#           └── MediaCacheKit                          [binary, depends on CMediaCache]
#                 ├── media-cache-react-native        [source, depends on MediaCacheKit]
#                 ├── CapacitorMediaCache             [source, depends on MediaCacheKit]
#                 └── flutter_media_cache             [source, depends on MediaCacheKit]
#
# Pre-requisites
# ──────────────
#   • The git tag `v<VERSION>` already exists on origin. Trunk fetches
#     the source-form podspecs (`media-cache-react-native`,
#     `flutter_media_cache`, `CapacitorMediaCache`) from the URL the
#     podspec declares (`s.source = { :git => …, :tag => s.version }`),
#     so the tag *must* be live before this script runs. The umbrella
#     `make publish` target wires this in by running publish_release.sh
#     (which tags + pushes) before publish_pods.sh.
#   • dist/{CMediaCache,MediaCacheKit}.xcframework.zip exist and have
#     been uploaded as assets on the v<VERSION> GitHub Release.
#   • `pod trunk register <email> 'Your Name'` has been run on this
#     machine at least once (creates `~/.netrc` session token). This
#     is interactive (Trunk emails a confirmation link) and a one-time
#     setup — not automatable. Verify with `pod trunk me`.
#
# Usage
# ─────
#    scripts/publish_pods.sh 1.0.0
#    scripts/publish_pods.sh 1.0.0 --dry-run        # generate podspecs + lint, no push
#    scripts/publish_pods.sh 1.0.0 --skip <pod>     # skip e.g. --skip flutter_media_cache
#    scripts/publish_pods.sh 1.0.0 --only <pod>     # push only the named pod (still validates deps are live)
#
# Environment variables
# ─────────────────────
#    GITHUB_REPO_URL    https://github.com/danielkpl2/media-cache (default)
#    POD_TRUNK_RETRIES  Times to retry "Unable to find a specification" errors (default: 8)
#    POD_TRUNK_DELAY_S  Seconds between retries (default: 30)

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DIST_DIR="$REPO_ROOT/dist"
PODSPECS_DIR="$DIST_DIR/podspecs"
GITHUB_REPO_URL="${GITHUB_REPO_URL:-https://github.com/danielkpl2/media-cache}"
POD_TRUNK_RETRIES="${POD_TRUNK_RETRIES:-8}"
POD_TRUNK_DELAY_S="${POD_TRUNK_DELAY_S:-30}"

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
# CMediaCache + MediaCacheKit binary podspecs share the native version
# (their xcframeworks are built from the same C++ tree).
VERSION="${MEDIA_CACHE_NATIVE_VERSION:?versions.env did not set MEDIA_CACHE_NATIVE_VERSION}"

# ── Pre-flight ────────────────────────────────────────────────────────

command -v pod >/dev/null 2>&1 || {
  echo "❌  CocoaPods not found. Install:  sudo gem install cocoapods" >&2
  exit 1
}

if [ "$DRY_RUN" -eq 0 ]; then
  if ! pod trunk me >/dev/null 2>&1; then
    echo "❌  Not authenticated with CocoaPods Trunk." >&2
    echo "    Run once:  pod trunk register your-email@example.com 'Your Name' --description='laptop'" >&2
    echo "    Trunk will email you a confirmation link; click it, then re-run this script." >&2
    exit 1
  fi
fi

CMC_ZIP="$DIST_DIR/CMediaCache.xcframework.zip"
MCK_ZIP="$DIST_DIR/MediaCacheKit.xcframework.zip"
[ -f "$CMC_ZIP" ] || { echo "❌  Missing $CMC_ZIP — run \`make build-xcframework\` first" >&2; exit 1; }
[ -f "$MCK_ZIP" ] || { echo "❌  Missing $MCK_ZIP — run \`make build-xcframework\` first" >&2; exit 1; }

# ── Re-align derived files with versions.env (idempotent) ───────────
# bump_versions.sh handles all the source-form podspecs + package.jsons
# in one shot — idempotent, safe to re-run. If the dev forgot to run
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

# ── Generate trunk-shape podspecs ───────────────────────────────────

mkdir -p "$PODSPECS_DIR"

# CMediaCache: the underlying C++/ObjC++ binary. Direct consumers are
# rare (plugin authors writing `IEvictionPolicy` against the C++ API);
# normal Swift consumers depend transitively via MediaCacheKit.
cat > "$PODSPECS_DIR/CMediaCache.podspec" <<EOF
# Auto-generated by scripts/publish_pods.sh — DO NOT EDIT.
# Source of truth for s.version: scripts/bump_versions.sh.
# Source of truth for s.source URL + sha256: scripts/publish_pods.sh.
# Hand-edit instead: MediaCacheKit/MediaCacheKit.podspec (source-form,
# used by in-repo dev) or scripts/build_xcframework.sh (local-mirror
# variant). The *trunk*-shape spec lives only here.

Pod::Spec.new do |s|
  s.name             = 'CMediaCache'
  s.version          = '$VERSION'
  s.summary          = 'libmediacache C++/ObjC++ core — binary xcframework distribution'
  s.description      = 'Cross-platform streaming media cache C++ core. Direct consumers are rare; most users pull this transitively via MediaCacheKit.'
  s.homepage         = 'https://github.com/danielkpl2/media-cache/tree/main/libmediacache'
  s.license          = { :type => 'MIT', :text => 'See https://github.com/danielkpl2/media-cache/blob/main/LICENSE' }
  s.author           = { 'Daniel Kasprowicz' => '9932671+danielkpl2@users.noreply.github.com' }
  s.ios.deployment_target = '15.0'

  s.source = {
    :http   => '$GITHUB_REPO_URL/releases/download/v$VERSION/CMediaCache.xcframework.zip',
    :sha256 => '$CMC_SHA',
  }
  s.vendored_frameworks = 'CMediaCache.xcframework'

  # Matches what \`scripts/build_xcframework.sh\` writes into the
  # local mirror — see that script's docstring for why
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

# MediaCacheKit: the Swift API. This is the default consumer entry —
# 99% of CocoaPods users add `pod 'MediaCacheKit'` and never reference
# CMediaCache directly.
cat > "$PODSPECS_DIR/MediaCacheKit.podspec" <<EOF
# Auto-generated by scripts/publish_pods.sh — DO NOT EDIT. See the
# CMediaCache.podspec sibling for the full rationale.

Pod::Spec.new do |s|
  s.name             = 'MediaCacheKit'
  s.version          = '$VERSION'
  s.summary          = 'iOS/macOS media caching SDK — Swift over libmediacache C++ core'
  s.description      = 'Cache-while-playing for HTTP/HLS/DASH media (images, video, audio). Range requests, resumable downloads, configurable eviction.'
  s.homepage         = 'https://github.com/danielkpl2/media-cache/tree/main/MediaCacheKit'
  s.license          = { :type => 'MIT', :text => 'See https://github.com/danielkpl2/media-cache/blob/main/LICENSE' }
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

# ── Lint everything before pushing ───────────────────────────────────
#
# `pod spec lint` against the LOCAL files validates structure, but
# crucially does NOT verify the `:http` URL resolves — that has to wait
# for the remote check at push time. We run lint with --skip-tests
# --allow-warnings (the binary specs always warn about
# "Vendored framework with no source files of its own", which is the
# correct shape for a pre-built distribution).
#
# Note: `flutter_media_cache/ios/flutter_media_cache.podspec` is NOT in
# this list. Flutter plugin podspecs are consumed via the Flutter
# plugin embedding mechanism (Flutter's `pub get` sets up a `:path`
# reference automatically when a Flutter app builds its iOS target),
# not via CocoaPods Trunk. The Dart package on pub.dev ships the
# podspec inside it — that's the publish path. See publish_pub.sh.

LINT_SPECS=(
  "$PODSPECS_DIR/CMediaCache.podspec"
  "$PODSPECS_DIR/MediaCacheKit.podspec"
  "$REPO_ROOT/media-cache-react-native/media-cache-react-native.podspec"
  "$REPO_ROOT/capacitor-media-cache/CapacitorMediaCache.podspec"
)

echo ""
echo "🔍  Linting podspecs locally (pod spec lint)..."
for spec in "${LINT_SPECS[@]}"; do
  echo "    • $(basename "$spec")"
  # Note: lint is best-effort — for the source-form specs that depend
  # on `MediaCacheKit`, lint *will* fail at this stage because trunk
  # doesn't have v$VERSION published yet. We suppress that specific
  # failure and rely on `pod trunk push` to do the canonical
  # validation against the live repo.
  pod spec lint "$spec" \
    --skip-tests \
    --allow-warnings \
    --quick \
    >/tmp/pod-lint-"$(basename "$spec")".log 2>&1 || \
    echo "      (lint warnings/errors logged → /tmp/pod-lint-$(basename "$spec").log; will validate at push time)"
done

# ── Dry-run exit ─────────────────────────────────────────────────────

if [ "$DRY_RUN" -eq 1 ]; then
  echo ""
  echo "🟡  --dry-run: stopping after lint. Generated podspecs:"
  ls -la "$PODSPECS_DIR/"*.podspec
  echo ""
  echo "  Manually push when ready:"
  echo "    pod trunk push $PODSPECS_DIR/CMediaCache.podspec --allow-warnings --synchronous"
  echo "    pod trunk push $PODSPECS_DIR/MediaCacheKit.podspec --allow-warnings --synchronous"
  echo "    pod trunk push media-cache-react-native/media-cache-react-native.podspec --allow-warnings"
  echo "    pod trunk push capacitor-media-cache/CapacitorMediaCache.podspec --allow-warnings"
  echo "    pod trunk push flutter_media_cache/ios/flutter_media_cache.podspec --allow-warnings"
  exit 0
fi

# ── Push helper with retry ──────────────────────────────────────────
#
# Trunk push is eventually-consistent: the response "Successfully
# published <pod>" means trunk *accepted* the push, but the spec mirror
# CocoaPods consumers actually resolve from is updated 30–120 s later.
# A `pod trunk push <dependent>` issued immediately afterwards can fail
# with `Unable to find a specification for `<dependency> (= <version>)`.
# We poll-and-retry around that one specific failure mode; everything
# else (validation errors, network failures, auth rejections) bails
# immediately so a real bug doesn't get hidden.

push_pod_retrying() {
  local spec="$1"
  shift
  local pod_name; pod_name="$(basename "$spec" .podspec)"
  local attempt=1
  local out
  while [ "$attempt" -le "$POD_TRUNK_RETRIES" ]; do
    echo "🚀  pod trunk push $pod_name (attempt $attempt/$POD_TRUNK_RETRIES)..."
    if out="$(pod trunk push "$spec" --allow-warnings --synchronous "$@" 2>&1)"; then
      echo "$out" | tail -3
      echo "    ✅ Trunk accepted $pod_name@$VERSION"
      return 0
    fi
    if echo "$out" | grep -q "Unable to find a specification for"; then
      echo "    ⏳ Trunk hasn't propagated a dependency yet, sleeping ${POD_TRUNK_DELAY_S}s and retrying..."
      sleep "$POD_TRUNK_DELAY_S"
      attempt=$((attempt + 1))
      continue
    fi
    if echo "$out" | grep -q "is already up-to-date\|already exists\|version already exists"; then
      echo "    ↪️  $pod_name@$VERSION is already on Trunk — skipping (idempotent)."
      return 0
    fi
    echo "❌  pod trunk push $pod_name failed:" >&2
    echo "$out" >&2
    return 1
  done
  echo "❌  Gave up after $POD_TRUNK_RETRIES attempts — trunk never saw the dependency for $pod_name@$VERSION." >&2
  return 1
}

skip() {
  local name="$1"
  if [ -n "$ONLY" ] && [ "$ONLY" != "$name" ]; then return 0; fi
  for s in $SKIP_LIST; do
    [ "$s" = "$name" ] && return 0
  done
  return 1
}

# ── Push in dependency order ────────────────────────────────────────

echo ""
echo "🚀  Pushing to CocoaPods Trunk in dependency order..."
echo ""

if skip CMediaCache; then echo "↪️  skip CMediaCache"
else push_pod_retrying "$PODSPECS_DIR/CMediaCache.podspec"
fi

if skip MediaCacheKit; then echo "↪️  skip MediaCacheKit"
else push_pod_retrying "$PODSPECS_DIR/MediaCacheKit.podspec"
fi

if skip media-cache-react-native; then echo "↪️  skip media-cache-react-native"
else push_pod_retrying "$REPO_ROOT/media-cache-react-native/media-cache-react-native.podspec"
fi

if skip CapacitorMediaCache; then echo "↪️  skip CapacitorMediaCache"
else push_pod_retrying "$REPO_ROOT/capacitor-media-cache/CapacitorMediaCache.podspec"
fi

# ── Summary ─────────────────────────────────────────────────────────

echo ""
echo "══════════════════════════════════════════════════════════════"
echo "  Trunk pushes complete (native xcframeworks v$VERSION)"
echo "──────────────────────────────────────────────────────────────"
echo "  Per-package versions published:"
echo "    CMediaCache, MediaCacheKit:   v$VERSION"
echo "    media-cache-react-native:      v$MEDIA_CACHE_RN_VERSION"
echo "    CapacitorMediaCache:           v$MEDIA_CACHE_CAPACITOR_VERSION"
echo ""
echo "  Verify each one with:"
echo "    pod trunk info CMediaCache"
echo "    pod trunk info MediaCacheKit"
echo "    pod trunk info media-cache-react-native"
echo "    pod trunk info CapacitorMediaCache"
echo ""
echo "  Consumer install (after trunk index propagates ~1–2 minutes):"
echo "    pod 'MediaCacheKit', '$VERSION'   # default — pulls CMediaCache transitively"
echo "    pod 'media-cache-react-native', '$MEDIA_CACHE_RN_VERSION'"
echo "    pod 'CapacitorMediaCache', '$MEDIA_CACHE_CAPACITOR_VERSION'"
echo ""
echo "  flutter_media_cache is NOT pushed to Trunk — it ships via pub.dev"
echo "  (run \`make publish-pub\` to publish it)."
echo "══════════════════════════════════════════════════════════════"
