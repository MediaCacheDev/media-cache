#!/usr/bin/env bash
#
# Publish all three npm packages to the local Verdaccio registry.
#
# This is the npm analogue of `make build-aar` (which publishes to
# `mavenLocal()`) and `make build-xcframework` (which publishes to the
# local CocoaPods spec repo). After this runs, test apps can install
# `media-cache`, `media-cache-react-native`, `media-cache-capacitor` by
# **name** (with version specifiers), exactly like a public consumer
# would — instead of pointing at relative `*.tgz` paths.
#
# Same-version republish (default ON)
# ───────────────────────────────────
# Local-publish ALWAYS unpublishes the existing version first, then
# republishes. This is what you want during dev: edit code, run
# `make publish-local-npm`, see the new code in your test app — no
# version bump required. (The public publish flow is the opposite —
# `npm publish` to npmjs.org refuses same-version overwrites by design,
# and we don't want to fight that.)
#
# Verdaccio's config grants anonymous unpublish (`unpublish: $all` in
# tools/verdaccio.config.yaml) so `npm unpublish <pkg>@<ver> --force`
# succeeds without auth. If the version doesn't exist yet (first
# publish), the unpublish is a silent no-op.
#
# Pass `--no-force` to skip the unpublish step (rare — useful for
# verifying that publish_npm.sh's "version already exists" idempotent
# branch actually runs in the local mirror flow, exercising the same
# code path a public re-run would).
#
# How it works
# ────────────
#  1. `scripts/verdaccio_daemon.sh ensure` — boots Verdaccio if not
#     already running. Idempotent.
#  2. Unpublish each version (default; --no-force opts out).
#  3. Delegates to `scripts/publish_npm.sh --registry <verdaccio-url>`.
#     The publish_npm script's logic is identical regardless of which
#     registry we're targeting; it just uses different auth + URL.
#
# Why this is just a thin wrapper
# ───────────────────────────────
# We deliberately want the local-publish path to exercise the *same*
# script the public publish does. The only difference is the
# `--registry` argument and the unpublish-first step. That way, a bug
# in our publish flow surfaces in dev (running `make publish-local-npm`
# daily) instead of waiting for the rare public-release moment.
#
# Usage
# ─────
#   scripts/publish_local_npm.sh                # republish all (default — unpublish first)
#   scripts/publish_local_npm.sh --no-force     # additive (skip unpublish — only publishes if version is fresh)
#   scripts/publish_local_npm.sh --skip media-cache    # partial
#   scripts/publish_local_npm.sh --tag dev      # publish under `dev` dist-tag
#
# All flags except `--no-force` pass through to publish_npm.sh; see
# that script for the full list (--dry-run, --skip <pkg>, --tag <tag>,
# --provenance).

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$REPO_ROOT"

VERDACCIO_PORT="${VERDACCIO_PORT:-4873}"
REGISTRY_URL="http://localhost:${VERDACCIO_PORT}"
VERDACCIO_NPMRC="$REPO_ROOT/.local-registries/verdaccio/.npmrc"

# ── Args ──────────────────────────────────────────────────────────
#
# Two flags belong to *this* wrapper; everything else passes through
# to publish_npm.sh.

FORCE=1
SKIP_LIST=""
DRY_RUN=0
PASSTHROUGH=()

while [ $# -gt 0 ]; do
  case "$1" in
    --no-force) FORCE=0 ;;
    --force)    FORCE=1 ;;
    --dry-run)
      # Captured as well as passed through: a dry run that unpublishes the
      # versions it was only asked to describe is not a dry run.
      DRY_RUN=1
      PASSTHROUGH+=("$1")
      ;;
    --skip)
      # Capture --skip <pkg> for our unpublish step AND pass it
      # through to publish_npm.sh so both halves agree on what to skip.
      SKIP_LIST="${SKIP_LIST}${SKIP_LIST:+ }${2:?--skip needs an arg}"
      PASSTHROUGH+=("$1" "$2")
      shift
      ;;
    --help|-h)
      sed -n '2,/^set -euo pipefail$/p' "$0" | sed -E 's/^# ?//'
      exit 0
      ;;
    *) PASSTHROUGH+=("$1") ;;
  esac
  shift
done

# ── Ensure Verdaccio is up ────────────────────────────────────────────
#
# Booting Verdaccio also provisions an auth token at $VERDACCIO_NPMRC
# (one-time PUT to /-/user/org.couchdb.user:<user> on first run; cached
# afterwards). See verdaccio_daemon.sh::ensure_auth_token for the
# rationale — npm refuses to publish without an _authToken even when
# Verdaccio is configured for anonymous publish.

"$REPO_ROOT/scripts/verdaccio_daemon.sh" ensure

# Inject the Verdaccio .npmrc into every `npm` invocation downstream
# (the unpublish-first flow below + publish_npm.sh's actual publish
# calls). NPM_CONFIG_USERCONFIG redirects npm's user-level config
# lookup at this exact `.npmrc` instead of `~/.npmrc`, which means:
#   • The auth token for localhost:4873 is in scope.
#   • The user's normal ~/.npmrc (with auth tokens for npmjs.org etc.)
#     is bypassed, so a stray prepublishOnly hook can't accidentally
#     leak a public-registry credential through this local flow.
if [ -f "$VERDACCIO_NPMRC" ]; then
  export NPM_CONFIG_USERCONFIG="$VERDACCIO_NPMRC"
else
  echo "⚠️   $VERDACCIO_NPMRC not found after \`verdaccio_daemon.sh ensure\`." >&2
  echo "    The publish step will fail with ENEEDAUTH. Try:" >&2
  echo "      make verdaccio-restart" >&2
  echo "    which forces a fresh token provisioning." >&2
fi

# ── Force-republish: unpublish existing versions ──────────────────────

skip_pkg() {
  local name="$1"
  for s in $SKIP_LIST; do
    [ "$s" = "$name" ] && return 0
  done
  return 1
}

if [ "$FORCE" -eq 1 ]; then
  echo ""
  echo "🗑   Force mode: unpublishing existing versions from Verdaccio first..."
  echo "    (run with --no-force to skip this step)"
  echo ""

  # shellcheck source=/dev/null
  . "$REPO_ROOT/versions.env"

  unpublish_one() {
    local pkg="$1" ver="$2"
    if skip_pkg "$pkg"; then
      echo "    ↪️  skip $pkg (--skip)"
      return 0
    fi

    if [ "$DRY_RUN" -eq 1 ]; then
      echo "    ↪️  dry run: would unpublish $pkg@$ver"
      return 0
    fi

    # `npm unpublish <pkg>@<ver> --force` deletes the single version
    # tarball + removes it from the package's `versions` map. If the
    # version doesn't exist (first publish, or already wiped), npm
    # exits non-zero with E404; we squash that — the precondition we
    # care about ("version is gone") holds either way.
    if npm unpublish "$pkg@$ver" --force --registry "$REGISTRY_URL" 2>/dev/null; then
      echo "    🗑   $pkg@$ver unpublished"
    else
      # 404 = version wasn't there to begin with (typical for first
      # publish or after `make clean-local-registries`). Anything else
      # surfaces below when the publish itself fails.
      echo "    ↪️  $pkg@$ver was not present (first publish, or already wiped)"
    fi
  }

  unpublish_one media-cache              "$MEDIA_CACHE_JS_VERSION"
  unpublish_one media-cache-react-native "$MEDIA_CACHE_RN_VERSION"
  unpublish_one media-cache-capacitor    "$MEDIA_CACHE_CAPACITOR_VERSION"
fi

# ── Delegate to publish_npm.sh ────────────────────────────────────────

echo ""
echo "📦  Publishing to local Verdaccio registry: $REGISTRY_URL"
echo ""

# `--registry` redirects publish + the wait_for_npm_index polling to
# Verdaccio. `npm whoami` against Verdaccio with no config returns
# 401 (anonymous), but the publish_npm.sh script's whoami branch
# treats anon-on-custom-registry as OK and proceeds.
# `${PASSTHROUGH[@]+"${PASSTHROUGH[@]}"}` is the bash-`set -u`-safe way
# to expand an array that may be empty (a plain `"${PASSTHROUGH[@]}"`
# blows up with `unbound variable` under `set -u` if no flags were
# passed through).
exec "$REPO_ROOT/scripts/publish_npm.sh" --registry "$REGISTRY_URL" ${PASSTHROUGH[@]+"${PASSTHROUGH[@]}"}
