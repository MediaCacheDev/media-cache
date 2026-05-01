#!/usr/bin/env bash
#
# Publish all three npm packages (media-cache, media-cache-react-native,
# capacitor-media-cache) to the public npm registry in dependency order.
# Flutter's `flutter_media_cache` does NOT go to npm — it ships to
# pub.dev separately (out of scope for this script).
#
# What this script does
# ─────────────────────
#  1. Verifies `npm whoami` succeeds (npm login or NPM_TOKEN env present).
#  2. Bumps versions (delegates to scripts/bump_versions.sh).
#  3. Builds each package's `dist/` (pnpm install + build is idempotent).
#  4. Publishes in dependency order, with the npm registry's
#     usually-instant-but-occasionally-laggy index propagation handled
#     by polling `npm view <pkg>@<version>` between dependent pushes:
#
#         media-cache                                [no deps]
#           ├── media-cache-react-native             [peerDep media-cache]
#           └── capacitor-media-cache                [peerDep media-cache]
#
# Pre-requisites — one-time setup
# ───────────────────────────────
#
# 1. npm account at https://www.npmjs.com/signup. Free.
#
# 2. Authentication. One of:
#    (a) Interactive:  `npm login` once on this machine. Writes a
#        session token to ~/.npmrc that lasts until you log out or
#        revoke it from npmjs.com. This is the easiest path for
#        local-machine publishing.
#    (b) Token-based:  generate an "Automation" token at
#        https://www.npmjs.com/settings/<you>/tokens (Granular →
#        scoped to media-cache + media-cache-react-native +
#        capacitor-media-cache, with publish permission). Set
#        `export NPM_TOKEN=npm_…` in your shell rc, and add to ~/.npmrc:
#            //registry.npmjs.org/:_authToken=${NPM_TOKEN}
#        Required for CI publishing.
#
# 3. (Optional but recommended) 2FA enforcement. npm respects the
#    "auth-only" 2FA mode, which lets automation tokens bypass the OTP
#    prompt while still requiring a code for human logins. Configure
#    on your npmjs.com account → Two-Factor Authentication. Without
#    this, `npm publish` will block on an OTP prompt and fail in CI.
#
# Usage
# ─────
#    scripts/publish_npm.sh 1.0.0
#    scripts/publish_npm.sh 1.0.0 --dry-run         # `npm publish --dry-run` only
#    scripts/publish_npm.sh 1.0.0 --skip <pkg>      # e.g. --skip capacitor-media-cache
#    scripts/publish_npm.sh 1.0.0 --tag next        # publish under `next` dist-tag (default: latest)
#    scripts/publish_npm.sh 1.0.0 --provenance      # add --provenance flag (only valid in GitHub Actions)
#
# Environment variables
# ─────────────────────
#    NPM_TOKEN            Automation token (alternative to `npm login`)
#    NPM_PUBLISH_RETRIES  Times to retry between dependent publishes (default: 5)
#    NPM_PUBLISH_DELAY_S  Seconds between retries (default: 15)

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$REPO_ROOT"

DRY_RUN=0
DIST_TAG="latest"
SKIP_LIST=""
PROVENANCE=0
NPM_PUBLISH_RETRIES="${NPM_PUBLISH_RETRIES:-5}"
NPM_PUBLISH_DELAY_S="${NPM_PUBLISH_DELAY_S:-15}"
# Internal env var — set by publish_local_npm.sh to redirect publishes
# to a local Verdaccio instance. Empty = canonical npm registry.
NPM_REGISTRY="${NPM_REGISTRY:-}"

while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run)    DRY_RUN=1 ;;
    --provenance) PROVENANCE=1 ;;
    --tag)        DIST_TAG="${2:?--tag needs an argument}"; shift ;;
    --skip)       SKIP_LIST="${SKIP_LIST}${SKIP_LIST:+ }${2:?--skip needs an arg}"; shift ;;
    --registry)   NPM_REGISTRY="${2:?--registry needs an argument}"; shift ;;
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

# ── Pre-flight ────────────────────────────────────────────────────────

command -v npm >/dev/null 2>&1 || {
  echo "❌  npm not found. Install Node.js (which ships npm)." >&2
  exit 1
}

# `pnpm` is the workspace manager; we use it for installs but `npm publish`
# is the canonical publish command. (pnpm publish is *also* fine but adds
# an extra layer of behaviour we don't need to debug here.)
command -v pnpm >/dev/null 2>&1 || {
  echo "❌  pnpm not found. Install:  npm install -g pnpm" >&2
  exit 1
}

REGISTRY_ARGS=()
if [ -n "$NPM_REGISTRY" ]; then
  echo "📡  Using custom registry: $NPM_REGISTRY"
  REGISTRY_ARGS=(--registry "$NPM_REGISTRY")
fi

if [ "$DRY_RUN" -eq 0 ]; then
  if ! npm whoami "${REGISTRY_ARGS[@]}" >/dev/null 2>&1; then
    if [ -n "$NPM_REGISTRY" ]; then
      # Local registries (Verdaccio) often allow anonymous publishes —
      # don't hard-fail on whoami; let the publish itself fail if auth
      # is required.
      echo "🔓  No npm session for $NPM_REGISTRY — proceeding (local registries often allow anon publish)"
    else
      echo "❌  Not logged in to npm." >&2
      echo "    Run once:  npm login   (or set NPM_TOKEN env var)" >&2
      exit 1
    fi
  else
    echo "🔐  Authenticated to npm as: $(npm whoami "${REGISTRY_ARGS[@]}")"
  fi
fi

# Provenance only works inside GitHub Actions. Soft-warn elsewhere.
if [ "$PROVENANCE" -eq 1 ]; then
  if [ -z "${GITHUB_ACTIONS:-}" ]; then
    echo "⚠️   --provenance only works in GitHub Actions runners (npm signs the package against the runner's OIDC identity)." >&2
    echo "    Continuing without --provenance." >&2
    PROVENANCE=0
  fi
fi

# ── Bump versions ────────────────────────────────────────────────────

echo "✏️   Re-aligning derived files with versions.env..."
"$REPO_ROOT/scripts/bump_versions.sh"

# ── Build everything from a clean state ─────────────────────────────

echo ""
echo "🔨  Building all publishable packages from a clean state..."
echo "   (workspace install ensures inter-package peerDeps resolve correctly)"
pnpm install --frozen-lockfile=false --silent

# media-cache builds via tsup → dist/ ; capacitor-media-cache builds
# via tsc + rollup → dist/ ; media-cache-react-native ships src/
# directly, so there's no build step (its package.json `main` /
# `react-native` fields point at `src/index.ts`).
( cd packages/media-cache && pnpm run build )
( cd capacitor-media-cache && pnpm run build )

# ── Helpers ─────────────────────────────────────────────────────────

skip_pkg() {
  local name="$1"
  for s in $SKIP_LIST; do
    [ "$s" = "$name" ] && return 0
  done
  return 1
}

# Wait for `npm view <pkg>@<version>` to return a hit. Used between
# dependent publishes — npm's index is usually instant but occasionally
# lags by 5–30 s, and a peerDep-aware install (e.g. `npm install
# media-cache-react-native@1.0.0` resolving its `media-cache` peerDep)
# can fail with "No matching version found for media-cache@^1.0.0"
# until the index sees the new version.
wait_for_npm_index() {
  local pkg="$1"
  local ver="$2"
  echo "⏳  Polling registry for $pkg@$ver to be visible..."
  local attempt=1
  while [ "$attempt" -le "$NPM_PUBLISH_RETRIES" ]; do
    if npm view "${REGISTRY_ARGS[@]}" "$pkg@$ver" version >/dev/null 2>&1; then
      echo "    ✅ $pkg@$ver visible"
      return 0
    fi
    printf "    poll %d/%d — not yet, retrying in %ds\n" "$attempt" "$NPM_PUBLISH_RETRIES" "$NPM_PUBLISH_DELAY_S"
    sleep "$NPM_PUBLISH_DELAY_S"
    attempt=$((attempt + 1))
  done
  echo "⚠️   Timed out waiting for $pkg@$ver — the publish itself succeeded." >&2
  echo "    Continuing optimistically; downstream publishes may need a manual retry." >&2
  return 0   # don't fail the script — the publish succeeded; index lag is benign
}

# Publish one package. Idempotent — if the version already exists on
# the registry (rerun after partial failure), `npm publish` exits with
# E403 / EPUBLISHCONFLICT which we treat as success.
#
# The expected version comes from versions.env (passed in via $2)
# rather than from the script's only-positional-arg, because each of
# the 3 npm packages has its own per-package version variable.
publish_one() {
  local dir="$1"
  local expected_version="$2"
  local pkg_name; pkg_name="$(node -p "require('./$dir/package.json').name")"
  local pkg_version; pkg_version="$(node -p "require('./$dir/package.json').version")"

  if skip_pkg "$pkg_name"; then
    echo "↪️  skip $pkg_name (--skip)"
    return 0
  fi

  if [ "$pkg_version" != "$expected_version" ]; then
    echo "❌  $dir/package.json has version $pkg_version, expected $expected_version (from versions.env)" >&2
    echo "    Did bump_versions.sh fail to update it? Run \`make bump-versions\` and check git diff." >&2
    return 1
  fi

  local args=(publish --access public --tag "$DIST_TAG" "${REGISTRY_ARGS[@]}")
  [ "$DRY_RUN" -eq 1 ] && args+=(--dry-run)
  [ "$PROVENANCE" -eq 1 ] && args+=(--provenance)

  echo ""
  echo "🚀  npm publish $pkg_name@$pkg_version (dist-tag=$DIST_TAG${NPM_REGISTRY:+, registry=$NPM_REGISTRY})..."
  if ( cd "$dir" && npm "${args[@]}" 2>&1 ); then
    echo "    ✅ $pkg_name@$pkg_version published"
    return 0
  fi

  # `npm publish` returns non-zero when the version already exists.
  # Treat that as success so the script is rerun-safe.
  if [ "$DRY_RUN" -eq 0 ] && npm view "${REGISTRY_ARGS[@]}" "$pkg_name@$pkg_version" version >/dev/null 2>&1; then
    echo "    ↪️  $pkg_name@$pkg_version already exists — treating as success (idempotent)."
    return 0
  fi

  echo "❌  npm publish $pkg_name@$pkg_version failed" >&2
  return 1
}

# ── Publish in dependency order ─────────────────────────────────────

echo ""
echo "🚀  Publishing to npm in dependency order..."

publish_one packages/media-cache     "$MEDIA_CACHE_JS_VERSION"
[ "$DRY_RUN" -eq 0 ] && wait_for_npm_index "media-cache" "$MEDIA_CACHE_JS_VERSION"

# These two are independent of each other but both peerDep `media-cache`,
# so they can run in parallel-ish — we just publish sequentially for
# simpler error attribution.
publish_one media-cache-react-native "$MEDIA_CACHE_RN_VERSION"
publish_one capacitor-media-cache    "$MEDIA_CACHE_CAPACITOR_VERSION"

# ── Summary ─────────────────────────────────────────────────────────

if [ "$DRY_RUN" -eq 1 ]; then
  echo ""
  echo "🟡  --dry-run complete. No artifacts uploaded."
  echo "   Tarballs would be: $(ls packages/media-cache/*.tgz media-cache-react-native/*.tgz capacitor-media-cache/*.tgz 2>/dev/null || echo '<not packed>')"
  exit 0
fi

echo ""
echo "══════════════════════════════════════════════════════════════"
echo "  npm publish complete${NPM_REGISTRY:+ ($NPM_REGISTRY)}"
echo "──────────────────────────────────────────────────────────────"
echo "  Per-package versions (from versions.env):"
echo "    media-cache@$MEDIA_CACHE_JS_VERSION"
echo "    media-cache-react-native@$MEDIA_CACHE_RN_VERSION"
echo "    capacitor-media-cache@$MEDIA_CACHE_CAPACITOR_VERSION"
echo ""
echo "  Verify:"
echo "    npm view ${REGISTRY_ARGS[*]:-} media-cache@$MEDIA_CACHE_JS_VERSION"
echo "    npm view ${REGISTRY_ARGS[*]:-} media-cache-react-native@$MEDIA_CACHE_RN_VERSION"
echo "    npm view ${REGISTRY_ARGS[*]:-} capacitor-media-cache@$MEDIA_CACHE_CAPACITOR_VERSION"
echo ""
echo "  Consumer install:"
echo "    npm install media-cache@$MEDIA_CACHE_JS_VERSION"
echo "    npm install media-cache-react-native@$MEDIA_CACHE_RN_VERSION media-cache@$MEDIA_CACHE_JS_VERSION"
echo "    npm install capacitor-media-cache@$MEDIA_CACHE_CAPACITOR_VERSION media-cache@$MEDIA_CACHE_JS_VERSION"
echo "══════════════════════════════════════════════════════════════"
