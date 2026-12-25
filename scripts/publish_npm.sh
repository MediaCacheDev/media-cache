#!/usr/bin/env bash
#
# Publish all three npm packages (media-cache, media-cache-react-native,
# media-cache-capacitor) to the public npm registry in dependency order.
# Flutter's `media_cache` does NOT go to npm - it ships to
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
#           └── media-cache-capacitor                [peerDep media-cache]
#
# Pre-requisites - one-time setup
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
#        media-cache-capacitor, with publish permission). Set
#        `export NPM_TOKEN=npm_…` in your shell rc, and add to ~/.npmrc:
#            //registry.npmjs.org/:_authToken=${NPM_TOKEN}
#
# 3. (Recommended) 2FA on your npmjs.com account. `npm publish` then asks
#    for a one-time code, which is fine: this runs on a maintainer's
#    machine, never in CI (scripts/lib/dev_machine_only.sh).
#
# Usage
# ─────
#    scripts/publish_npm.sh
#    scripts/publish_npm.sh --dry-run         # `npm publish --dry-run` only
#    scripts/publish_npm.sh --skip <pkg>      # e.g. --skip media-cache-capacitor
#    scripts/publish_npm.sh --only <pkg>      # publish just one, e.g. --only media-cache
#    scripts/publish_npm.sh --tag next        # publish under `next` dist-tag (default: latest)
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
ONLY=""
NPM_PUBLISH_RETRIES="${NPM_PUBLISH_RETRIES:-5}"
NPM_PUBLISH_DELAY_S="${NPM_PUBLISH_DELAY_S:-15}"
# Internal env var - set by publish_local_npm.sh to redirect publishes
# to a local Verdaccio instance. Empty = canonical npm registry.
NPM_REGISTRY="${NPM_REGISTRY:-}"

while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run)    DRY_RUN=1 ;;
    --tag)        DIST_TAG="${2:?--tag needs an argument}"; shift ;;
    --skip)       SKIP_LIST="${SKIP_LIST}${SKIP_LIST:+ }${2:?--skip needs an arg}"; shift ;;
    --only)       ONLY="${2:?--only needs an arg}"; shift ;;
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

# shellcheck source=lib/dev_machine_only.sh
. "$REPO_ROOT/scripts/lib/dev_machine_only.sh"
[ -z "$NPM_REGISTRY" ] && dev_machine_only "npm"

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
  if ! npm whoami ${REGISTRY_ARGS[@]+"${REGISTRY_ARGS[@]}"} >/dev/null 2>&1; then
    if [ -n "$NPM_REGISTRY" ]; then
      # Local registries (Verdaccio) often allow anonymous publishes -
      # don't hard-fail on whoami; let the publish itself fail if auth
      # is required.
      echo "🔓  No npm session for $NPM_REGISTRY - proceeding (local registries often allow anon publish)"
    else
      echo "❌  Not logged in to npm." >&2
      echo "    Run once:  npm login   (or set NPM_TOKEN env var)" >&2
      exit 1
    fi
  else
    echo "🔐  Authenticated to npm as: $(npm whoami ${REGISTRY_ARGS[@]+"${REGISTRY_ARGS[@]}"})"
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

# media-cache builds via tsup → dist/ ; media-cache-capacitor builds
# via tsc + rollup → dist/ ; media-cache-react-native ships src/
# directly, so there's no build step (its package.json `main` /
# `react-native` fields point at `src/index.ts`).
( cd js/core && pnpm run build )
( cd js/capacitor && pnpm run build )

# ── Helpers ─────────────────────────────────────────────────────────

skip_pkg() {
  local name="$1"
  if [ -n "$ONLY" ] && [ "$ONLY" != "$name" ]; then return 0; fi
  for s in $SKIP_LIST; do
    [ "$s" = "$name" ] && return 0
  done
  return 1
}

# Wait for `npm view <pkg>@<version>` to return a hit. Used between
# dependent publishes - npm's index is usually instant but occasionally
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
    if npm view ${REGISTRY_ARGS[@]+"${REGISTRY_ARGS[@]}"} "$pkg@$ver" version >/dev/null 2>&1; then
      echo "    ✅ $pkg@$ver visible"
      return 0
    fi
    printf "    poll %d/%d - not yet, retrying in %ds\n" "$attempt" "$NPM_PUBLISH_RETRIES" "$NPM_PUBLISH_DELAY_S"
    sleep "$NPM_PUBLISH_DELAY_S"
    attempt=$((attempt + 1))
  done
  echo "⚠️   Timed out waiting for $pkg@$ver - the publish itself succeeded." >&2
  echo "    Continuing optimistically; downstream publishes may need a manual retry." >&2
  return 0   # don't fail the script - the publish succeeded; index lag is benign
}

# Publish one package. Idempotent - a version the registry already has
# (a rerun after a partial failure, or a package a patch release leaves
# alone) is skipped.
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
    echo "↪️  skip $pkg_name"
    return 0
  fi

  if [ "$pkg_version" != "$expected_version" ]; then
    echo "❌  $dir/package.json has version $pkg_version, expected $expected_version (from versions.env)" >&2
    echo "    Did bump_versions.sh fail to update it? Run \`make bump-versions\` and check git diff." >&2
    return 1
  fi

  # Checked before publishing, not after a failure: a patch release leaves
  # some packages at a version the registry already has, `npm publish
  # --dry-run` rejects those too, and a real attempt costs a one-time password.
  if npm view ${REGISTRY_ARGS[@]+"${REGISTRY_ARGS[@]}"} "$pkg_name@$pkg_version" version >/dev/null 2>&1; then
    echo ""
    echo "↪️  $pkg_name@$pkg_version is already on the registry - skipping."
    return 0
  fi

  local args=(publish --access public --tag "$DIST_TAG" ${REGISTRY_ARGS[@]+"${REGISTRY_ARGS[@]}"})
  [ "$DRY_RUN" -eq 1 ] && args+=(--dry-run)

  echo ""
  echo "🚀  npm publish $pkg_name@$pkg_version (dist-tag=$DIST_TAG${NPM_REGISTRY:+, registry=$NPM_REGISTRY})..."
  if ( cd "$dir" && npm "${args[@]}" 2>&1 ); then
    echo "    ✅ $pkg_name@$pkg_version published"
    return 0
  fi

  echo "❌  npm publish $pkg_name@$pkg_version failed" >&2
  return 1
}

# ── Publish in dependency order ─────────────────────────────────────

echo ""
echo "🚀  Publishing to npm in dependency order..."

publish_one js/core     "$MEDIA_CACHE_JS_VERSION"
[ "$DRY_RUN" -eq 0 ] && ! skip_pkg media-cache && wait_for_npm_index "media-cache" "$MEDIA_CACHE_JS_VERSION"

# These two are independent of each other but both peerDep `media-cache`,
# so they can run in parallel-ish - we just publish sequentially for
# simpler error attribution.
publish_one js/react-native "$MEDIA_CACHE_RN_VERSION"
publish_one js/capacitor    "$MEDIA_CACHE_CAPACITOR_VERSION"

# ── Summary ─────────────────────────────────────────────────────────

if [ "$DRY_RUN" -eq 1 ]; then
  echo ""
  echo "🟡  --dry-run complete. No artifacts uploaded."
  echo "   Tarballs would be: $(ls js/core/*.tgz js/react-native/*.tgz js/capacitor/*.tgz 2>/dev/null || echo '<not packed>')"
  exit 0
fi

echo ""
echo "══════════════════════════════════════════════════════════════"
echo "  npm publish complete${NPM_REGISTRY:+ ($NPM_REGISTRY)}"
echo "──────────────────────────────────────────────────────────────"
echo "  Per-package versions (from versions.env):"
echo "    media-cache@$MEDIA_CACHE_JS_VERSION"
echo "    media-cache-react-native@$MEDIA_CACHE_RN_VERSION"
echo "    media-cache-capacitor@$MEDIA_CACHE_CAPACITOR_VERSION"
echo ""
echo "  Verify:"
echo "    npm view ${REGISTRY_ARGS[*]:-} media-cache@$MEDIA_CACHE_JS_VERSION"
echo "    npm view ${REGISTRY_ARGS[*]:-} media-cache-react-native@$MEDIA_CACHE_RN_VERSION"
echo "    npm view ${REGISTRY_ARGS[*]:-} media-cache-capacitor@$MEDIA_CACHE_CAPACITOR_VERSION"
echo ""
echo "  Consumer install:"
echo "    npm install media-cache@$MEDIA_CACHE_JS_VERSION"
echo "    npm install media-cache-react-native@$MEDIA_CACHE_RN_VERSION media-cache@$MEDIA_CACHE_JS_VERSION"
echo "    npm install media-cache-capacitor@$MEDIA_CACHE_CAPACITOR_VERSION media-cache@$MEDIA_CACHE_JS_VERSION"
echo "══════════════════════════════════════════════════════════════"
