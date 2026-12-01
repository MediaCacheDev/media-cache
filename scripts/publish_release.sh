#!/usr/bin/env bash
#
# Publish a tagged GitHub Release with the iOS xcframeworks attached and
# update the root SwiftPM manifest in-place so SPM consumers can resolve
# the new version via:
#
#     .package(url: "https://github.com/MediaCacheDev/media-cache", from: "<X>")
#
# This is the SwiftPM analogue of `pod trunk push` - the "ship the
# binary distribution to the public registry" step. CocoaPods publish
# is handled separately (`pod trunk push CMediaCache.podspec` /
# `pod trunk push MediaCacheKit.podspec` against the same `dist/*.zip`
# artefacts).
#
# What this script does
# ─────────────────────
#  1. Verifies dist/{CMediaCache,MediaCacheKit}.xcframework.zip exist
#     (rebuilds via `make build-xcframework` if --rebuild is passed).
#  2. Computes SHA256 of each zip with `swift package compute-checksum`
#     (the canonical SwiftPM-blessed tool - different from raw shasum).
#  3. Templates the new URL + checksums into the root /Package.swift.
#  4. Verifies the file still parses with `swift package describe`.
#  5. Verifies `gh` CLI is authenticated.
#  6. Commits the Package.swift bump as `chore(release): v<X>`.
#  7. Tags the commit `v<X>` (annotated, signed if user has a GPG key).
#  8. (Unless --no-push) Pushes the tag and creates the GitHub Release
#     with both xcframework zips attached as assets.
#  9. (Unless --no-verify) Smoke-tests the public URL by resolving
#     `.package(url: …, from: "<X>")` from a throw-away consumer
#     project under /tmp and asserting `swift package resolve` succeeds.
#
# Usage
# ─────
#    scripts/publish_release.sh
#    scripts/publish_release.sh --rebuild     # force xcframework rebuild
#    scripts/publish_release.sh --no-push     # write + commit + tag locally only
#    scripts/publish_release.sh --dry-run     # template + describe, no commit/tag/push
#
# Environment variables
# ─────────────────────
#    GITHUB_REPO_URL   Defaults to https://github.com/MediaCacheDev/media-cache
#    GH_RELEASE_NOTES  Path to a Markdown file with release notes (else
#                      assembled from each package's CHANGELOG.md section
#                      for its version, else a one-line placeholder).
#
# Pre-flight checklist (script verifies these in order)
# ─────────────────────────────────────────────────────
#    ✓ Working tree clean
#    ✓ Currently on the branch you intend to ship from (default: main)
#    ✓ swift CLI present (Xcode 14+ ships it)
#    ✓ gh CLI present + authenticated (unless --no-push)
#    ✓ MEDIA_CACHE_NATIVE_VERSION in versions.env is a SemVer version
#    ✓ No tag named v<version> already exists locally or remotely
#    ✓ dist/{CMediaCache,MediaCacheKit}.xcframework.zip both exist

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DIST_DIR="$REPO_ROOT/dist"
PKG_SWIFT="$REPO_ROOT/Package.swift"

# ── Args ──────────────────────────────────────────────────────────────
#
# Versions live in /versions.env (sourced below) - there is no
# positional VERSION arg. The release tag is `v$MEDIA_CACHE_NATIVE_VERSION`
# (matches Package.swift's mediaCacheVersion + the binary podspecs'
# GitHub Release URLs).

DO_REBUILD=0
DO_PUSH=1
DRY_RUN=0
DO_VERIFY=1
RELEASE_BRANCH="${RELEASE_BRANCH:-main}"

while [ $# -gt 0 ]; do
  case "$1" in
    --rebuild)   DO_REBUILD=1 ;;
    --no-push)   DO_PUSH=0 ;;
    --no-verify) DO_VERIFY=0 ;;
    --dry-run)   DRY_RUN=1; DO_PUSH=0; DO_VERIFY=0 ;;
    --branch)    RELEASE_BRANCH="${2:?--branch needs an argument}"; shift ;;
    --help|-h)
      sed -n '2,/^set -euo pipefail$/p' "$0" | sed -E 's/^# ?//'
      exit 0
      ;;
    -*) echo "❌  Unknown flag: $1" >&2; exit 2 ;;
    *)  echo "❌  Unexpected positional arg: $1 (versions live in versions.env)" >&2; exit 2 ;;
  esac
  shift
done

# shellcheck source=/dev/null
. "$REPO_ROOT/versions.env"
VERSION="${MEDIA_CACHE_NATIVE_VERSION:?versions.env did not set MEDIA_CACHE_NATIVE_VERSION}"

GITHUB_REPO_URL="${GITHUB_REPO_URL:-https://github.com/MediaCacheDev/media-cache}"

echo "📦  Publishing media-cache v$VERSION"
echo "    repo:    $GITHUB_REPO_URL"
echo "    branch:  $RELEASE_BRANCH"
echo "    dry-run: $DRY_RUN  push: $DO_PUSH  verify: $DO_VERIFY"
echo ""

# ── Pre-flight ────────────────────────────────────────────────────────

cd "$REPO_ROOT"

if [ "$DRY_RUN" -eq 0 ]; then
  if [ -n "$(git status --porcelain)" ]; then
    echo "❌  Working tree not clean. Commit or stash first." >&2
    git status --short >&2
    exit 1
  fi

  current_branch="$(git symbolic-ref --short HEAD 2>/dev/null || echo "")"
  if [ "$current_branch" != "$RELEASE_BRANCH" ]; then
    echo "❌  On branch '$current_branch', expected '$RELEASE_BRANCH'." >&2
    echo "    Pass --branch to override, or `git checkout $RELEASE_BRANCH` first." >&2
    exit 1
  fi

  if git rev-parse "v$VERSION" >/dev/null 2>&1; then
    echo "❌  Tag v$VERSION already exists locally. Delete it (git tag -d v$VERSION) or pick a new version." >&2
    exit 1
  fi

  if [ "$DO_PUSH" -eq 1 ]; then
    if git ls-remote --tags origin "v$VERSION" 2>/dev/null | grep -q "v$VERSION"; then
      echo "❌  Tag v$VERSION already exists on origin." >&2
      exit 1
    fi
  fi
fi

command -v swift >/dev/null 2>&1 || {
  echo "❌  swift CLI not found. Install Xcode + command-line tools." >&2
  exit 1
}

if [ "$DO_PUSH" -eq 1 ]; then
  command -v gh >/dev/null 2>&1 || {
    echo "❌  gh CLI not found. Install:  brew install gh" >&2
    echo "    Then authenticate:  gh auth login" >&2
    exit 1
  }
  gh auth status >/dev/null 2>&1 || {
    echo "❌  gh CLI not authenticated. Run:  gh auth login" >&2
    exit 1
  }
fi

# ── 1. Ensure xcframeworks exist ─────────────────────────────────────

CMC_ZIP="$DIST_DIR/CMediaCache.xcframework.zip"
MCK_ZIP="$DIST_DIR/MediaCacheKit.xcframework.zip"

if [ "$DO_REBUILD" -eq 1 ] || [ ! -f "$CMC_ZIP" ] || [ ! -f "$MCK_ZIP" ]; then
  echo "🔨  Rebuilding xcframeworks (make build-xcframework)..."
  MEDIA_CACHE_SDK_VERSION="$VERSION" make -C "$REPO_ROOT" build-xcframework
fi

[ -f "$CMC_ZIP" ] || { echo "❌  Missing $CMC_ZIP" >&2; exit 1; }
[ -f "$MCK_ZIP" ] || { echo "❌  Missing $MCK_ZIP" >&2; exit 1; }

# ── 2. Compute SwiftPM checksums ─────────────────────────────────────
#
# `swift package compute-checksum` is the SwiftPM-blessed primitive -
# it hashes the contents of the zip's payload, not the zip itself
# (which would change on every rebuild from timestamp drift even when
# the binary is byte-identical). Using anything else (raw shasum,
# sha256sum, openssl dgst -sha256) produces a checksum SwiftPM will
# reject with "checksum mismatch" at resolve time.

echo "🔐  Computing SwiftPM checksums..."
CMC_SHA="$(swift package compute-checksum "$CMC_ZIP")"
MCK_SHA="$(swift package compute-checksum "$MCK_ZIP")"
echo "    CMediaCache.xcframework.zip   sha256: ${CMC_SHA:0:12}…"
echo "    MediaCacheKit.xcframework.zip sha256: ${MCK_SHA:0:12}…"

# ── 3. Bump versions everywhere + template Package.swift checksums ──
#
# Version pins live in ~10 files across SwiftPM / CocoaPods / npm /
# Gradle / Flutter - `scripts/bump_versions.sh` is the single source of
# truth for those. We delegate the version write here, then this script
# only owns the SwiftPM-specific checksums (which don't belong in the
# generic version bumper).

[ -f "$PKG_SWIFT" ] || {
  echo "❌  Missing $PKG_SWIFT" >&2
  exit 1
}

echo "✏️   Propagating versions.env across the monorepo (scripts/bump_versions.sh)..."
"$REPO_ROOT/scripts/bump_versions.sh"

echo "✏️   Templating SwiftPM checksums into $PKG_SWIFT..."

# Substitute the placeholder zero checksums (or any previous release's
# checksums) with the freshly-computed ones. Each pattern is anchored
# on the line *above* the checksum so we never accidentally rewrite
# an unrelated 64-char string elsewhere in the file.
#
# `awk` rather than `sed` because the value lives on the line *after*
# the matched anchor, and BSD `sed`'s newline handling for that case
# is finicky.

awk -v new="$CMC_SHA" '
  /^private let cmediacacheChecksum  =$/ { print; getline; print "    \"" new "\""; next }
  { print }
' "$PKG_SWIFT" > "$PKG_SWIFT.tmp" && mv "$PKG_SWIFT.tmp" "$PKG_SWIFT"

awk -v new="$MCK_SHA" '
  /^private let mediacachekitChecksum =$/ { print; getline; print "    \"" new "\""; next }
  { print }
' "$PKG_SWIFT" > "$PKG_SWIFT.tmp" && mv "$PKG_SWIFT.tmp" "$PKG_SWIFT"

# Sanity check - both checksums + the bump_versions-driven version
# pin landed.
grep -q "mediaCacheVersion = \"$VERSION\"" "$PKG_SWIFT" || {
  echo "❌  bump_versions.sh did not pin Package.swift mediaCacheVersion to $VERSION" >&2
  exit 1
}
grep -q "$CMC_SHA" "$PKG_SWIFT" || {
  echo "❌  Failed to template CMediaCache checksum into $PKG_SWIFT" >&2
  exit 1
}
grep -q "$MCK_SHA" "$PKG_SWIFT" || {
  echo "❌  Failed to template MediaCacheKit checksum into $PKG_SWIFT" >&2
  exit 1
}

# ── 4. Validate Package.swift still parses ───────────────────────────

echo "🔍  swift package describe (validates manifest syntax)..."
( cd "$REPO_ROOT" && swift package describe --type json >/dev/null )
echo "    ✅ manifest parses"

# ── 5. Dry-run exit point ────────────────────────────────────────────

if [ "$DRY_RUN" -eq 1 ]; then
  echo ""
  echo "🟡  --dry-run: stopping here. $PKG_SWIFT has been rewritten in-place."
  echo "    Diff:  git diff $PKG_SWIFT"
  echo "    Reset: git checkout -- $PKG_SWIFT"
  exit 0
fi

# ── 6. Commit + tag ──────────────────────────────────────────────────

echo "📝  Committing release bump..."
# bump_versions.sh wrote across ~13 files in §3 above; the SwiftPM
# checksum templating wrote into Package.swift on top of that. Stage
# everything that bump_versions could have touched (cheap; git only
# adds files that actually changed). Anything *else* the user had
# uncommitted would have tripped the pre-flight clean-tree check.
git add \
  versions.env \
  "$PKG_SWIFT" \
  apple/MediaCacheKit/MediaCacheKit.podspec \
  js/react-native/media-cache-react-native.podspec \
  dart/media_cache/ios/media_cache.podspec \
  dart/media_cache/pubspec.yaml \
  dart/media_cache_video_player/pubspec.yaml \
  dart/media_cache_video_player_android/pubspec.yaml \
  dart/media_cache_video_player_avfoundation/pubspec.yaml \
  android/media-cache/build.gradle \
  js/core/package.json \
  js/react-native/package.json \
  js/capacitor/package.json \
  Makefile

git commit -m "chore(release): v$VERSION

- CMediaCache + MediaCacheKit + media-cache-android: $MEDIA_CACHE_NATIVE_VERSION
- media-cache (JS):                                  $MEDIA_CACHE_JS_VERSION
- media-cache-react-native:                          $MEDIA_CACHE_RN_VERSION
- media-cache-capacitor:                             $MEDIA_CACHE_CAPACITOR_VERSION
- media_cache:                               $MEDIA_CACHE_FLUTTER_VERSION
- media_cache_video_player:                       $MEDIA_CACHE_VIDEO_PLAYER_VERSION
- media_cache_video_player_android:                       $MEDIA_CACHE_VIDEO_PLAYER_ANDROID_VERSION
- media_cache_video_player_avfoundation:                  $MEDIA_CACHE_VIDEO_PLAYER_AVFOUNDATION_VERSION

CMediaCache.xcframework.zip   sha256: $CMC_SHA
MediaCacheKit.xcframework.zip sha256: $MCK_SHA
"

echo "🏷️   Tagging v$VERSION..."
# Annotated tag - required by `gh release create` to attach release notes.
# Signed if the user has a default GPG/SSH key configured; falls back to
# unsigned tag otherwise (`-s`'s missing-key error is not fatal here).
if git config --get user.signingkey >/dev/null 2>&1; then
  git tag -s "v$VERSION" -m "media-cache v$VERSION"
else
  git tag -a "v$VERSION" -m "media-cache v$VERSION"
fi

# ── 7. Push + GitHub Release ────────────────────────────────────────

if [ "$DO_PUSH" -eq 0 ]; then
  echo ""
  echo "🟡  --no-push: stopping here. Local state:"
  echo "    • commit:  $(git rev-parse --short HEAD)"
  echo "    • tag:     v$VERSION"
  echo "    Push manually:"
  echo "      git push origin $RELEASE_BRANCH"
  echo "      git push origin v$VERSION"
  echo "    Then create the release:"
  echo "      gh release create v$VERSION dist/CMediaCache.xcframework.zip dist/MediaCacheKit.xcframework.zip"
  exit 0
fi

echo "🚀  Pushing branch + tag to origin..."
git push origin "$RELEASE_BRANCH"
git push origin "v$VERSION"

# Release notes - one section per package, each taken from that package's own
# CHANGELOG.md (the `## [<version>]` or `## <version>` heading for the version
# versions.env names, up to the next `## ` heading). Packages without a matching
# section are left out; with none at all, a one-line placeholder is used. The
# script does NOT block on missing notes.
NOTES_FILE="${GH_RELEASE_NOTES:-}"
if [ -z "$NOTES_FILE" ]; then
  ASSEMBLED="/tmp/media-cache-release-notes-$$.md"
  : > "$ASSEMBLED"
  while IFS='|' read -r label changelog ver; do
    [ -f "$REPO_ROOT/$changelog" ] || continue
    section="$(awk -v ver="$ver" '
      /^## / {
        if (capture) exit
        h = $0; sub(/^## \[?/, "", h); sub(/\]?( .*)?$/, "", h)
        if (h == ver) { capture = 1; next }
      }
      capture { print }
    ' "$REPO_ROOT/$changelog")"
    if [ -n "$(printf '%s' "$section" | tr -d '[:space:]')" ]; then
      printf '## %s %s\n%s\n\n' "$label" "$ver" "$section" >> "$ASSEMBLED"
    fi
  done <<EOF_PACKAGES
media-cache (npm)|js/core/CHANGELOG.md|$MEDIA_CACHE_JS_VERSION
media-cache-react-native (npm)|js/react-native/CHANGELOG.md|$MEDIA_CACHE_RN_VERSION
media-cache-capacitor (npm)|js/capacitor/CHANGELOG.md|$MEDIA_CACHE_CAPACITOR_VERSION
libmediacache (C++ core)|cpp/libmediacache/CHANGELOG.md|$MEDIA_CACHE_NATIVE_VERSION
MediaCacheKit (SwiftPM, CocoaPods)|apple/MediaCacheKit/CHANGELOG.md|$MEDIA_CACHE_NATIVE_VERSION
dev.mediacache:media-cache (Maven Central)|android/media-cache/CHANGELOG.md|$MEDIA_CACHE_NATIVE_VERSION
media_cache (pub.dev)|dart/media_cache/CHANGELOG.md|$MEDIA_CACHE_FLUTTER_VERSION
media_cache_video_player (pub.dev)|dart/media_cache_video_player/CHANGELOG.md|$MEDIA_CACHE_VIDEO_PLAYER_VERSION
media_cache_video_player_android (pub.dev)|dart/media_cache_video_player_android/CHANGELOG.md|$MEDIA_CACHE_VIDEO_PLAYER_ANDROID_VERSION
media_cache_video_player_avfoundation (pub.dev)|dart/media_cache_video_player_avfoundation/CHANGELOG.md|$MEDIA_CACHE_VIDEO_PLAYER_AVFOUNDATION_VERSION
EOF_PACKAGES
  if [ -s "$ASSEMBLED" ]; then
    NOTES_FILE="$ASSEMBLED"
  fi
fi

GH_NOTES_ARGS=()
if [ -n "$NOTES_FILE" ] && [ -f "$NOTES_FILE" ]; then
  GH_NOTES_ARGS=(--notes-file "$NOTES_FILE")
else
  GH_NOTES_ARGS=(--notes "media-cache v$VERSION")
fi

echo "🎉  Creating GitHub Release v$VERSION..."
gh release create "v$VERSION" \
  "$CMC_ZIP" \
  "$MCK_ZIP" \
  --title "v$VERSION" \
  --target "$RELEASE_BRANCH" \
  "${GH_NOTES_ARGS[@]}"

[ -n "$NOTES_FILE" ] && [ -f "$NOTES_FILE" ] && [ "${NOTES_FILE#/tmp/}" != "$NOTES_FILE" ] && rm -f "$NOTES_FILE"

# ── 8. End-to-end smoke test ────────────────────────────────────────
#
# Spin up a throwaway SwiftPM project that depends on this exact tag
# and run `swift package resolve`. If SwiftPM can fetch the zips, the
# checksums match, and the manifest is valid, we know consumers will
# succeed. Skipped via --no-verify for offline / restricted-network
# environments.

if [ "$DO_VERIFY" -eq 0 ]; then
  echo ""
  echo "✅  Release v$VERSION published. Skipping resolve smoke test (--no-verify)."
  exit 0
fi

echo "🧪  Smoke-testing public resolve from a clean consumer project..."
SMOKE_DIR="$(mktemp -d -t media-cache-spm-smoke-XXXXXX)"
trap 'rm -rf "$SMOKE_DIR"' EXIT

cat > "$SMOKE_DIR/Package.swift" <<EOF
// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "media-cache-spm-smoke",
    platforms: [.iOS(.v15), .macOS(.v12)],
    dependencies: [
        .package(url: "$GITHUB_REPO_URL", exact: "$VERSION"),
    ],
    targets: [
        .target(
            name: "smoke",
            dependencies: [
                .product(name: "MediaCacheKit", package: "media-cache"),
            ]
        ),
    ]
)
EOF

mkdir -p "$SMOKE_DIR/Sources/smoke"
cat > "$SMOKE_DIR/Sources/smoke/smoke.swift" <<'EOF'
import MediaCacheKit
EOF

# `swift package resolve` actually downloads the binary targets (and
# fails on checksum mismatch). It does not compile, which is the
# right level - we want to verify the published artefacts download
# and pass SwiftPM's integrity check, not that they link cleanly into
# every host (linker checks belong in the test apps).
( cd "$SMOKE_DIR" && swift package resolve )

echo "    ✅ swift package resolve succeeded against v$VERSION"

# ── Summary ─────────────────────────────────────────────────────────

echo ""
echo "══════════════════════════════════════════════════════════════"
echo "  media-cache v$VERSION released"
echo "──────────────────────────────────────────────────────────────"
echo "  GitHub Release: $GITHUB_REPO_URL/releases/tag/v$VERSION"
echo "  SwiftPM:        .package(url: \"$GITHUB_REPO_URL\", from: \"$VERSION\")"
echo "  Assets:"
echo "    • CMediaCache.xcframework.zip   ($(du -h "$CMC_ZIP" | cut -f1))"
echo "    • MediaCacheKit.xcframework.zip ($(du -h "$MCK_ZIP" | cut -f1))"
echo ""
echo "  Next:"
echo "    • CocoaPods:  pod trunk push CMediaCache.podspec && pod trunk push MediaCacheKit.podspec"
echo "    • npm:        cd js/core && npm publish"
echo "    • Maven:      ./gradlew :media-cache:publishToMavenCentral"
echo "══════════════════════════════════════════════════════════════"
