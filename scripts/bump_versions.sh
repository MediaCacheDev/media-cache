#!/usr/bin/env bash
#
# Propagate the package versions declared in /versions.env to every
# derived file in the monorepo (Package.swift, podspecs, build.gradle,
# pubspec.yaml, package.json, Makefile constants).
#
# Why this exists
# ───────────────
# A media-cache release pushes to five public registries (SwiftPM,
# CocoaPods, Maven Central, npm, pub.dev) each of which reads its
# version from a different file. /versions.env is the single source of
# truth; this script is the authoritative writer of the derived files.
#
# Workflow
# ────────
#   1. Edit /versions.env in your editor - bump whichever packages.
#   2. Run `make bump-versions` (this script) to propagate.
#   3. Review with `git diff`, commit.
#
# Files written (NEVER hand-edit these - they are derived state)
# ──────────────────────────────────────────────────────────────
#   Package.swift                                                  ← MEDIA_CACHE_NATIVE_VERSION
#   apple/MediaCacheKit/MediaCacheKit.podspec                            ← MEDIA_CACHE_NATIVE_VERSION
#   js/react-native/media-cache-react-native.podspec      ← MEDIA_CACHE_RN_VERSION
#   dart/media_cache/ios/media_cache.podspec            ← MEDIA_CACHE_FLUTTER_VERSION
#   dart/media_cache/pubspec.yaml                               ← MEDIA_CACHE_FLUTTER_VERSION
#   dart/media_cache_video_player/pubspec.yaml                       ← MEDIA_CACHE_VIDEO_PLAYER_VERSION
#   dart/media_cache_video_player_android/pubspec.yaml                       ← MEDIA_CACHE_VIDEO_PLAYER_ANDROID_VERSION
#   dart/media_cache_video_player_avfoundation/pubspec.yaml                  ← MEDIA_CACHE_VIDEO_PLAYER_AVFOUNDATION_VERSION
#   android/media-cache/build.gradle                                ← MEDIA_CACHE_NATIVE_VERSION
#   cpp/libmediacache/CMakeLists.txt                             ← MEDIA_CACHE_NATIVE_VERSION
#   js/core/package.json                              ← MEDIA_CACHE_JS_VERSION
#   js/react-native/package.json                          ← MEDIA_CACHE_RN_VERSION
#   js/capacitor/package.json                             ← MEDIA_CACHE_CAPACITOR_VERSION
#                                                                    (also drives MediaCacheCapacitor.podspec
#                                                                     which reads version from package.json)
#   Makefile                                                       ← MEDIA_CACHE_JS_VERSION + RN + CAPACITOR
#
# Files NOT written (by design)
# ─────────────────────────────
#   • test-app-*/DemoPlugins.podspec   - tester-app-only, never published
#   • scripts/build_xcframework.sh     - accepts MEDIA_CACHE_SDK_VERSION env override (set by Makefile)
#   • README.md / docs                 - no version pins inside Markdown
#
# Usage
# ─────
#   scripts/bump_versions.sh            # propagate versions.env → derived files
#   scripts/bump_versions.sh --check    # CI guard: exit non-zero if any derived file drifted
#   scripts/bump_versions.sh --dry-run  # show diffs without writing
#
# Idempotent - re-running with no edits to versions.env is a no-op.
# Re-running after a manual edit to a derived file re-aligns it with
# versions.env (and `--check` will have caught the drift first).

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
VERSIONS_ENV="$REPO_ROOT/versions.env"
cd "$REPO_ROOT"

CHECK_ONLY=0
DRY_RUN=0
while [ $# -gt 0 ]; do
  case "$1" in
    --check)   CHECK_ONLY=1 ;;
    --dry-run) DRY_RUN=1 ;;
    --help|-h)
      sed -n '2,/^set -euo pipefail$/p' "$0" | sed -E 's/^# ?//'
      exit 0
      ;;
    -*) echo "❌  Unknown flag: $1" >&2; exit 2 ;;
    *)  echo "❌  Unexpected positional arg: $1 (versions live in versions.env now - no positional arg accepted)" >&2; exit 2 ;;
  esac
  shift
done

# ── Source versions.env ───────────────────────────────────────────────

[ -f "$VERSIONS_ENV" ] || {
  echo "❌  Missing $VERSIONS_ENV - this is the source of truth for all package versions." >&2
  exit 1
}

# shellcheck source=/dev/null
. "$VERSIONS_ENV"

# Validate every required variable is set + a well-formed SemVer.
required_vars=(
  MEDIA_CACHE_JS_VERSION
  MEDIA_CACHE_RN_VERSION
  MEDIA_CACHE_CAPACITOR_VERSION
  MEDIA_CACHE_NATIVE_VERSION
  MEDIA_CACHE_FLUTTER_VERSION
  MEDIA_CACHE_VIDEO_PLAYER_VERSION
  MEDIA_CACHE_VIDEO_PLAYER_ANDROID_VERSION
  MEDIA_CACHE_VIDEO_PLAYER_AVFOUNDATION_VERSION
)

semver_re='^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$'
for var in "${required_vars[@]}"; do
  val="${!var:-}"
  if [ -z "$val" ]; then
    echo "❌  $VERSIONS_ENV does not define $var" >&2
    exit 1
  fi
  if ! [[ "$val" =~ $semver_re ]]; then
    echo "❌  $var=\"$val\" is not a valid SemVer" >&2
    exit 1
  fi
done

if [ "$CHECK_ONLY" -eq 1 ]; then
  echo "🔍  Verifying derived files match versions.env..."
elif [ "$DRY_RUN" -eq 1 ]; then
  echo "📋  --dry-run: showing diffs only"
else
  echo "✏️   Propagating versions.env to derived files:"
  echo "    media-cache (JS core)               → $MEDIA_CACHE_JS_VERSION"
  echo "    media-cache-react-native            → $MEDIA_CACHE_RN_VERSION"
  echo "    media-cache-capacitor               → $MEDIA_CACHE_CAPACITOR_VERSION"
  echo "    Native (CMediaCache + Kit + AAR)    → $MEDIA_CACHE_NATIVE_VERSION"
  echo "    media_cache                 → $MEDIA_CACHE_FLUTTER_VERSION"
  echo "    media_cache_video_player         → $MEDIA_CACHE_VIDEO_PLAYER_VERSION"
  echo "    media_cache_video_player_android         → $MEDIA_CACHE_VIDEO_PLAYER_ANDROID_VERSION"
  echo "    media_cache_video_player_avfoundation    → $MEDIA_CACHE_VIDEO_PLAYER_AVFOUNDATION_VERSION"
  echo ""
fi

# ── Helper ────────────────────────────────────────────────────────────

MISMATCHES=0

# write_inplace <file> <desc> <pattern_check> <sed_script>
#  - CHECK_ONLY: greps for pattern_check; ✓/✗ each file
#  - DRY_RUN:    runs sed-script through a tmpfile and prints diff
#  - default:    rewrites the file through a tmpfile and re-checks pattern_check
write_inplace() {
  local file="$1" desc="$2" pattern_check="$3" sed_script="$4"

  [ -f "$file" ] || { echo "❌  Missing file: $file" >&2; return 1; }

  if [ "$CHECK_ONLY" -eq 1 ]; then
    if grep -qE "$pattern_check" "$file"; then
      printf "  ✓ %s - %s\n" "$file" "$desc"
    else
      printf "  ✗ %s - %s\n" "$file" "$desc" >&2
      MISMATCHES=$((${MISMATCHES:-0} + 1)) || true
    fi
    return 0
  fi

  if [ "$DRY_RUN" -eq 1 ]; then
    local tmp; tmp="$(mktemp)"
    sed -E "$sed_script" "$file" > "$tmp"
    if ! diff -u "$file" "$tmp" >/dev/null; then
      printf "── %s (%s)\n" "$file" "$desc"
      diff -u "$file" "$tmp" | sed 's/^/    /' || true
    fi
    rm -f "$tmp"
    return 0
  fi

  # Not `sed -i`: the two flavours disagree about it. BSD/macOS wants the backup
  # suffix as its own argument, GNU wants it glued on and reads a lone `''` as
  # the *script*, which pushes the real script into filename position - so on
  # Linux this failed with `sed: can't read s|^private let mediaCacheVersion...`
  # and took every publish path with it. Rewriting through a tmpfile asks no
  # questions about which sed is installed, and `cat`-ing the result back rather
  # than moving it keeps the original file's mode and inode.
  local tmp; tmp="$(mktemp)"
  sed -E "$sed_script" "$file" > "$tmp"
  cat "$tmp" > "$file"
  rm -f "$tmp"

  grep -qE "$pattern_check" "$file" || {
    echo "❌  Failed to update $file ($desc)" >&2
    return 1
  }
  printf "  ✓ %s - %s\n" "$file" "$desc"
}

# regex_escape <string> - for splicing a version into an ERE. The `+` in a
# build suffix (2.11.1+1) would otherwise be a quantifier.
regex_escape() {
  printf '%s' "$1" | sed -E 's/[][\.*^$+?(){}|/]/\\&/g'
}

# bump_pubspec <file> <ver> <desc>
# Pubspec versions live on a top-level `version: X.Y.Z` line.
bump_pubspec() {
  local file="$1" ver="$2" desc="$3"
  write_inplace "$file" "$desc → $ver" \
    "^version: $(regex_escape "$ver")$" \
    "s|^version: .*\$|version: $ver|"
}

# bump_pkg_json <file> <ver> <desc>
# Top-level `"version": "X.Y.Z",` - line-anchored on 2-space indent.
bump_pkg_json() {
  local file="$1" ver="$2" desc="$3"
  write_inplace "$file" "$desc → $ver" \
    "^  \"version\": \"$ver\",?$" \
    "s|^  \"version\": \"[^\"]*\",?\$|  \"version\": \"$ver\",|"
}

# ── 1. SwiftPM root manifest ──────────────────────────────────────────

write_inplace "Package.swift" \
  "mediaCacheVersion → $MEDIA_CACHE_NATIVE_VERSION" \
  "^private let mediaCacheVersion = \"$MEDIA_CACHE_NATIVE_VERSION\"$" \
  "s|^private let mediaCacheVersion = \".*\"\$|private let mediaCacheVersion = \"$MEDIA_CACHE_NATIVE_VERSION\"|"

# ── 2. Source-form CocoaPods podspecs ─────────────────────────────────
#
# The bindings' podspecs ship inside their packages. MediaCacheCapacitor.podspec
# reads version from package.json - bumped in step 5 below, no direct write here.

write_inplace "apple/MediaCacheKit/MediaCacheKit.podspec" \
  "MediaCacheKit s.version → $MEDIA_CACHE_NATIVE_VERSION" \
  "^  s\.version          = '$MEDIA_CACHE_NATIVE_VERSION'$" \
  "s|^  s\.version          = '.*'\$|  s.version          = '$MEDIA_CACHE_NATIVE_VERSION'|"

write_inplace "js/react-native/media-cache-react-native.podspec" \
  "media-cache-react-native s.version → $MEDIA_CACHE_RN_VERSION" \
  "^  s\.version      = \"$MEDIA_CACHE_RN_VERSION\"$" \
  "s|^  s\.version      = \".*\"\$|  s.version      = \"$MEDIA_CACHE_RN_VERSION\"|"

write_inplace "dart/media_cache/ios/media_cache.podspec" \
  "media_cache s.version → $MEDIA_CACHE_FLUTTER_VERSION" \
  "^  s\.version          = '$MEDIA_CACHE_FLUTTER_VERSION'$" \
  "s|^  s\.version          = '.*'\$|  s.version          = '$MEDIA_CACHE_FLUTTER_VERSION'|"

write_inplace "dart/media_cache_video_player_avfoundation/darwin/media_cache_video_player_avfoundation.podspec" \
  "media_cache_video_player_avfoundation s.version → $MEDIA_CACHE_VIDEO_PLAYER_AVFOUNDATION_VERSION" \
  "^  s\.version          = '$(regex_escape "$MEDIA_CACHE_VIDEO_PLAYER_AVFOUNDATION_VERSION")'$" \
  "s|^  s\.version          = '.*'\$|  s.version          = '$MEDIA_CACHE_VIDEO_PLAYER_AVFOUNDATION_VERSION'|"

# ── 3. Flutter pubspecs (4 packages: core + 3 video-player) ──────────

bump_pubspec "dart/media_cache/pubspec.yaml" \
  "$MEDIA_CACHE_FLUTTER_VERSION" \
  "media_cache pubspec"

bump_pubspec "dart/media_cache_video_player/pubspec.yaml" \
  "$MEDIA_CACHE_VIDEO_PLAYER_VERSION" \
  "media_cache_video_player pubspec"

bump_pubspec "dart/media_cache_video_player_android/pubspec.yaml" \
  "$MEDIA_CACHE_VIDEO_PLAYER_ANDROID_VERSION" \
  "media_cache_video_player_android pubspec"

bump_pubspec "dart/media_cache_video_player_avfoundation/pubspec.yaml" \
  "$MEDIA_CACHE_VIDEO_PLAYER_AVFOUNDATION_VERSION" \
  "media_cache_video_player_avfoundation pubspec"

# ── 4. Android Gradle module ─────────────────────────────────────────

write_inplace "android/media-cache/build.gradle" \
  "Gradle version → $MEDIA_CACHE_NATIVE_VERSION" \
  "^version = '$MEDIA_CACHE_NATIVE_VERSION'$" \
  "s|^version = '.*'\$|version = '$MEDIA_CACHE_NATIVE_VERSION'|"

# ── 4a. The bindings' dependency on the native SDK ───────────────────
#
# React Native, Capacitor and both Flutter plugins pull in the AAR and
# MediaCacheKit. The AAR reference is the exact native version (Gradle
# resolves upward on conflict); the podspecs and the Flutter plugins' Swift
# packages take any release of the same major from it on, so an app can add
# a newer MediaCacheKit itself.

NATIVE_NEXT_MAJOR="$(( ${MEDIA_CACHE_NATIVE_VERSION%%.*} + 1 )).0"

# bump_aar_ref <file>
bump_aar_ref() {
  local file="$1" v="$MEDIA_CACHE_NATIVE_VERSION"
  write_inplace "$file" "dev.mediacache:media-cache → $v" \
    "dev\.mediacache:media-cache:$(regex_escape "$v")['\"]" \
    "s|dev\.mediacache:media-cache:[0-9][0-9A-Za-z.+-]*|dev.mediacache:media-cache:$v|g"
}

# bump_kit_dep <file> <quote>
bump_kit_dep() {
  local file="$1" q="$2" v="$MEDIA_CACHE_NATIVE_VERSION"
  local line="  s.dependency ${q}MediaCacheKit${q}, ${q}>= $v${q}, ${q}< $NATIVE_NEXT_MAJOR${q}"
  write_inplace "$file" "MediaCacheKit dependency → >= $v, < $NATIVE_NEXT_MAJOR" \
    "^$(regex_escape "$line")\$" \
    "s|^  s\.dependency ['\"]MediaCacheKit['\"].*\$|$line|"
}

# bump_spm_dep <file>
bump_spm_dep() {
  local file="$1" v="$MEDIA_CACHE_NATIVE_VERSION"
  local range="\"$v\"..<\"$NATIVE_NEXT_MAJOR.0\""
  write_inplace "$file" "media-cache Swift package → $v..<$NATIVE_NEXT_MAJOR.0" \
    "\.package\(url: \"https://github\.com/MediaCacheDev/media-cache\", $(regex_escape "$range")\)" \
    "s|(\.package\(url: \"https://github\.com/MediaCacheDev/media-cache\", ).*\)|\1$range)|"
}

bump_aar_ref "js/react-native/android/build.gradle"
bump_aar_ref "js/capacitor/android/build.gradle"
bump_aar_ref "dart/media_cache/android/build.gradle"
bump_aar_ref "dart/media_cache_video_player_android/android/build.gradle.kts"
bump_aar_ref "examples/android/app/build.gradle.kts"
bump_aar_ref "examples/flutter/android/app/build.gradle.kts"

bump_kit_dep "js/react-native/media-cache-react-native.podspec" '"'
bump_kit_dep "js/capacitor/MediaCacheCapacitor.podspec" "'"
bump_kit_dep "dart/media_cache/ios/media_cache.podspec" "'"
bump_kit_dep "dart/media_cache_video_player_avfoundation/darwin/media_cache_video_player_avfoundation.podspec" "'"

bump_spm_dep "js/capacitor/Package.swift"
bump_spm_dep "dart/media_cache/ios/media_cache/Package.swift"
bump_spm_dep "dart/media_cache_video_player_avfoundation/darwin/media_cache_video_player_avfoundation/Package.swift"
bump_spm_dep "examples/flutter/demo_plugins/ios/demo_plugins/Package.swift"

# ── 4b. C++ core CMake project version ───────────────────────────────
#
# Drives MediaCacheConfigVersion.cmake, so a `find_package(MediaCache 1.2)`
# from an out-of-tree C++ consumer resolves against the real release.

write_inplace "cpp/libmediacache/CMakeLists.txt" \
  "CMake project VERSION → $MEDIA_CACHE_NATIVE_VERSION" \
  "^project\(libmediacache VERSION $MEDIA_CACHE_NATIVE_VERSION LANGUAGES CXX\)$" \
  "s|^project\(libmediacache VERSION .* LANGUAGES CXX\)\$|project(libmediacache VERSION $MEDIA_CACHE_NATIVE_VERSION LANGUAGES CXX)|"

# ── 5. JS package.json files ─────────────────────────────────────────

bump_pkg_json "js/core/package.json"     "$MEDIA_CACHE_JS_VERSION"        "media-cache (JS core)"
bump_pkg_json "js/react-native/package.json" "$MEDIA_CACHE_RN_VERSION"        "media-cache-react-native"
bump_pkg_json "js/capacitor/package.json"    "$MEDIA_CACHE_CAPACITOR_VERSION" "media-cache-capacitor"

# ── 6. Makefile constants ────────────────────────────────────────────

write_inplace "Makefile" \
  "Makefile MEDIA_CACHE_VERSION → $MEDIA_CACHE_JS_VERSION" \
  "^MEDIA_CACHE_VERSION := $MEDIA_CACHE_JS_VERSION$" \
  "s|^MEDIA_CACHE_VERSION := .*\$|MEDIA_CACHE_VERSION := $MEDIA_CACHE_JS_VERSION|"

write_inplace "Makefile" \
  "Makefile RN_SDK_VERSION → $MEDIA_CACHE_RN_VERSION" \
  "^RN_SDK_VERSION      := $MEDIA_CACHE_RN_VERSION$" \
  "s|^RN_SDK_VERSION      := .*\$|RN_SDK_VERSION      := $MEDIA_CACHE_RN_VERSION|"

write_inplace "Makefile" \
  "Makefile CAPACITOR_VERSION → $MEDIA_CACHE_CAPACITOR_VERSION" \
  "^CAPACITOR_VERSION   := $MEDIA_CACHE_CAPACITOR_VERSION$" \
  "s|^CAPACITOR_VERSION   := .*\$|CAPACITOR_VERSION   := $MEDIA_CACHE_CAPACITOR_VERSION|"

# ── Result ────────────────────────────────────────────────────────────

if [ "$CHECK_ONLY" -eq 1 ]; then
  if [ "$MISMATCHES" -gt 0 ]; then
    echo ""
    echo "❌  $MISMATCHES file(s) drifted from versions.env." >&2
    echo "    Run \`make bump-versions\` to re-align." >&2
    exit 1
  fi
  echo ""
  echo "✅  All derived files match versions.env."
  exit 0
fi

if [ "$DRY_RUN" -eq 1 ]; then
  echo ""
  echo "📋  --dry-run complete; no files written."
  exit 0
fi

echo ""
echo "✅  versions.env propagated. Review with:  git diff"
