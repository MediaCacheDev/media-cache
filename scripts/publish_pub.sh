#!/usr/bin/env bash
#
# Publish all four Dart/Flutter packages to pub.dev (or a custom
# registry via PUB_HOSTED_URL - used by publish_local_pub.sh to point
# at the local unpub instance).
#
# What this publishes
# ───────────────────
#  1. media_cache              ← MEDIA_CACHE_FLUTTER_VERSION
#  2. media_cache_video_player_android      ← MEDIA_CACHE_VIDEO_PLAYER_ANDROID_VERSION
#  3. media_cache_video_player_avfoundation ← MEDIA_CACHE_VIDEO_PLAYER_AVFOUNDATION_VERSION
#  4. media_cache_video_player      ← MEDIA_CACHE_VIDEO_PLAYER_VERSION
#
# Dependency graph (drives the publish order):
#
#     media_cache              [no deps]
#       └── media_cache_video_player  [deps: media_cache]
#             ├── media_cache_video_player_android        [implements: media_cache_video_player]
#             └── media_cache_video_player_avfoundation   [implements: media_cache_video_player]
#
# We publish: media_cache → media_cache_video_player_{android,avfoundation}
#             → media_cache_video_player
#
# (Federated plugin order is bottom-up: implementations need to exist
# before the app-facing `media_cache_video_player` resolves them.)
#
# Pre-requisites - one-time setup (NOT scripted)
# ──────────────────────────────────────────────
#
# Public publish path (PUB_HOSTED_URL unset):
#
#  1. Google account with publishing rights to each package on pub.dev.
#     Visit `https://pub.dev/packages/<name>` → Admin → add yourself.
#     For first publish of a brand-new package, the first publisher
#     becomes the owner.
#
#  2. `dart pub login` - opens a browser, signs in via Google OAuth,
#     writes a refresh token to `~/Library/Application Support/dart/pub-credentials.json`
#     (macOS) or equivalent. Persistent across publishes.
#
#  3. (Optional) Verified publisher domain. pub.dev recommends but
#     doesn't require this; can be added later via Admin → Verified
#     Publisher.
#
# Local publish path (PUB_HOSTED_URL=http://localhost:4000):
#
#     dart pub global activate unpub
#     scripts/unpub_daemon.sh start
#
# unpub allows anonymous publishes - no auth setup required.
#
# Usage
# ─────
#    scripts/publish_pub.sh                         # public pub.dev publish
#    scripts/publish_pub.sh --dry-run               # validate without publishing
#    scripts/publish_pub.sh --skip media_cache_video_player_android
#    scripts/publish_pub.sh --only media_cache      # publish just one
#    scripts/publish_pub.sh --hosted-url http://localhost:4000   # → unpub
#
# Environment variables
# ─────────────────────
#    PUB_HOSTED_URL          Override the default pub.dev registry.
#                            Set by publish_local_pub.sh to redirect
#                            to the local unpub instance.

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$REPO_ROOT"

DRY_RUN=0
SKIP_LIST=""
ONLY=""
HOSTED_URL_OVERRIDE=""

while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run)        DRY_RUN=1 ;;
    --skip)           SKIP_LIST="${SKIP_LIST}${SKIP_LIST:+ }${2:?--skip needs an arg}"; shift ;;
    --only)           ONLY="${2:?--only needs an arg}"; shift ;;
    --hosted-url)     HOSTED_URL_OVERRIDE="${2:?--hosted-url needs an arg}"; shift ;;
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

# Resolve the registry URL. CLI flag wins; else env var; else pub.dev default.
PUB_HOSTED_URL="${HOSTED_URL_OVERRIDE:-${PUB_HOSTED_URL:-https://pub.dev}}"

# shellcheck source=lib/dev_machine_only.sh
. "$REPO_ROOT/scripts/lib/dev_machine_only.sh"
[ "$PUB_HOSTED_URL" = "https://pub.dev" ] && dev_machine_only "pub.dev"
export PUB_HOSTED_URL

# ── Pre-flight ────────────────────────────────────────────────────────

command -v dart >/dev/null 2>&1 || {
  echo "❌  dart CLI not found. Install Flutter (which ships dart)." >&2
  exit 1
}

# Ensure derived files match versions.env (idempotent re-bump).
echo "✏️   Re-aligning derived files with versions.env..."
"$REPO_ROOT/scripts/bump_versions.sh"

# ── Helpers ─────────────────────────────────────────────────────────

skip_pkg() {
  local name="$1"
  if [ -n "$ONLY" ] && [ "$ONLY" != "$name" ]; then return 0; fi
  for s in $SKIP_LIST; do
    [ "$s" = "$name" ] && return 0
  done
  return 1
}

# Publish one Dart/Flutter package. `dart pub publish` does its own
# version-already-published check and exits non-zero in that case; we
# treat that one specific failure as success for re-run safety.
publish_one() {
  local pkg_dir="$1"
  local pkg_name="$2"
  local expected_version="$3"

  if skip_pkg "$pkg_name"; then
    echo "↪️  skip $pkg_name"
    return 0
  fi

  # Verify pubspec.yaml version matches what versions.env declared.
  local pubspec_version
  pubspec_version="$(awk -F': ' '/^version:/ {print $2; exit}' "$pkg_dir/pubspec.yaml" | tr -d '[:space:]')"
  if [ "$pubspec_version" != "$expected_version" ]; then
    echo "❌  $pkg_dir/pubspec.yaml has version $pubspec_version, expected $expected_version (from versions.env)" >&2
    echo "    Run \`make bump-versions\` to re-align." >&2
    return 1
  fi

  echo ""
  echo "🚀  dart pub publish $pkg_name@$pubspec_version (registry=$PUB_HOSTED_URL)..."

  local args=(pub publish --force)
  [ "$DRY_RUN" -eq 1 ] && args=(pub publish --dry-run)

  # `dart pub publish` runs the full validation suite (analyzer, format,
  # license check, pubspec lint) before uploading. The output is verbose;
  # capture it to log on failure but pass through on success.
  local out
  if out="$( cd "$pkg_dir" && dart "${args[@]}" 2>&1 )"; then
    echo "$out" | tail -3
    echo "    ✅ $pkg_name@$pubspec_version published"
    return 0
  fi

  # `dart pub publish` exits non-zero on already-published version.
  # Detect that case by message and treat as success.
  if echo "$out" | grep -qiE "version already exists|cannot upload .* exact same version|already published"; then
    echo "    ↪️  $pkg_name@$pubspec_version already exists - treating as success (idempotent)."
    return 0
  fi

  echo "$out" >&2
  echo "❌  dart pub publish $pkg_name@$pubspec_version failed" >&2
  return 1
}

# Wait for an uploaded version to appear in the registry's package
# listing. Used between dependent publishes so the next package's
# `pub publish` validation step can resolve its just-published dep.
wait_for_pub_index() {
  local pkg="$1"
  local ver="$2"

  echo "⏳  Polling registry for $pkg@$ver to be visible..."
  local attempt=1
  local max_attempts=30
  while [ "$attempt" -le "$max_attempts" ]; do
    # `dart pub deps` against a clean dir would do it but is heavyweight;
    # the JSON API is direct and fast. Both pub.dev and unpub speak it.
    if curl -sf -o /dev/null --max-time 3 \
         "$PUB_HOSTED_URL/api/packages/$pkg/versions/$ver" 2>/dev/null; then
      echo "    ✅ $pkg@$ver visible"
      return 0
    fi
    printf "    poll %d/%d - not yet, retrying in 5 s\n" "$attempt" "$max_attempts"
    sleep 5
    attempt=$((attempt + 1))
  done
  echo "⚠️   Timed out waiting for $pkg@$ver - the publish itself succeeded." >&2
  echo "    Continuing optimistically; downstream publishes may need a manual retry." >&2
  return 0
}

# ── Publish in dep order ─────────────────────────────────────────────

echo ""
echo "📦  Publishing Dart/Flutter packages to: $PUB_HOSTED_URL"

publish_one dart/media_cache              media_cache              "$MEDIA_CACHE_FLUTTER_VERSION"
[ "$DRY_RUN" -eq 0 ] && ! skip_pkg media_cache && wait_for_pub_index   media_cache              "$MEDIA_CACHE_FLUTTER_VERSION"

publish_one dart/media_cache_video_player_android      media_cache_video_player_android      "$MEDIA_CACHE_VIDEO_PLAYER_ANDROID_VERSION"
publish_one dart/media_cache_video_player_avfoundation media_cache_video_player_avfoundation "$MEDIA_CACHE_VIDEO_PLAYER_AVFOUNDATION_VERSION"
[ "$DRY_RUN" -eq 0 ] && ! skip_pkg media_cache_video_player_android && wait_for_pub_index   media_cache_video_player_android      "$MEDIA_CACHE_VIDEO_PLAYER_ANDROID_VERSION"
[ "$DRY_RUN" -eq 0 ] && ! skip_pkg media_cache_video_player_avfoundation && wait_for_pub_index   media_cache_video_player_avfoundation "$MEDIA_CACHE_VIDEO_PLAYER_AVFOUNDATION_VERSION"

publish_one dart/media_cache_video_player      media_cache_video_player      "$MEDIA_CACHE_VIDEO_PLAYER_VERSION"

# ── Summary ─────────────────────────────────────────────────────────

if [ "$DRY_RUN" -eq 1 ]; then
  echo ""
  echo "🟡  --dry-run complete. No packages uploaded."
  exit 0
fi

echo ""
echo "══════════════════════════════════════════════════════════════"
echo "  pub publish complete (registry: $PUB_HOSTED_URL)"
echo "──────────────────────────────────────────────────────────────"
echo "  Per-package versions (from versions.env):"
echo "    media_cache@$MEDIA_CACHE_FLUTTER_VERSION"
echo "    media_cache_video_player_android@$MEDIA_CACHE_VIDEO_PLAYER_ANDROID_VERSION"
echo "    media_cache_video_player_avfoundation@$MEDIA_CACHE_VIDEO_PLAYER_AVFOUNDATION_VERSION"
echo "    media_cache_video_player@$MEDIA_CACHE_VIDEO_PLAYER_VERSION"
echo ""
echo "  Consumer install:"
echo "    flutter pub add media_cache:^$MEDIA_CACHE_FLUTTER_VERSION"
echo "    flutter pub add media_cache_video_player:^$MEDIA_CACHE_VIDEO_PLAYER_VERSION"
echo ""
echo "  (media_cache_video_player_{android,avfoundation} are pulled in"
echo "   transitively by media_cache_video_player via the federated"
echo "   plugin mechanism - consumers don't add them directly.)"
echo "══════════════════════════════════════════════════════════════"
