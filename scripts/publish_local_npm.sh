#!/usr/bin/env bash
#
# Publish all three npm packages to the local Verdaccio registry.
#
# This is the npm analogue of `make build-aar` (which publishes to
# `mavenLocal()`) and `make build-xcframework` (which publishes to the
# local CocoaPods spec repo). After this runs, test apps can install
# `media-cache`, `media-cache-react-native`, `media-cache-capacitor` by
# **name** (with version specifiers), exactly like a public consumer
# would - instead of pointing at relative `*.tgz` paths.
#
# Same-version republish (default ON)
# ───────────────────────────────────
# Local-publish ALWAYS unpublishes the existing version first, then
# republishes. This is what you want during dev: edit code, run
# `make publish-local-npm`, see the new code in your test app - no
# version bump required. (The public publish flow is the opposite -
# `npm publish` to npmjs.org refuses same-version overwrites by design,
# and we don't want to fight that.)
#
# Whether that version is on the registry is decided by asking the registry -
# `GET /<pkg>/<version>`, 200 or 404 - and not by running `npm unpublish` and
# reading a failure as absence. Those are different things, and conflating them
# used to print "not present (first publish)" over an authentication error,
# which sends you looking in the wrong place entirely. It also avoids handing
# `npm unpublish --force` a version that is not there: npm's response to that is
# to report `- <pkg>`, as though it had removed the package whole.
#
# A version that is present and then refuses to be unpublished aborts the run
# before the publish. Republishing over a version that is still on the registry
# is not something to discover afterwards from a test app resolving last week's
# tarball.
#
# Pass `--no-force` to skip the unpublish step (rare - useful for
# verifying that publish_npm.sh's "version already exists" idempotent
# branch actually runs in the local mirror flow, exercising the same
# code path a public re-run would).
#
# How it works
# ────────────
#  1. `scripts/verdaccio_daemon.sh ensure` - boots Verdaccio if not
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
#   scripts/publish_local_npm.sh                # republish all (default - unpublish first)
#   scripts/publish_local_npm.sh --no-force     # additive (skip unpublish - only publishes if version is fresh)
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
# Booting Verdaccio also puts a token at $VERDACCIO_NPMRC that the registry has
# just been asked to confirm it accepts - presence alone was not enough, since a
# token stops working when the storage secret is regenerated and nothing about
# the file admits it. See verdaccio_daemon.sh::token_is_valid. npm refuses to
# publish without an _authToken even where Verdaccio allows anonymous writes.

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
  echo "      make verdaccio-token      # mint one against the running registry" >&2
  echo "      make verdaccio-restart    # if the registry itself is unhealthy" >&2
fi

# ── Force-republish: unpublish existing versions ──────────────────────

skip_pkg() {
  local name="$1"
  for s in $SKIP_LIST; do
    [ "$s" = "$name" ] && return 0
  done
  return 1
}

# 0 if $REGISTRY_URL is serving this exact version, 1 if it is not there, and a
# hard exit for any other answer - an unreachable registry or a refused read is
# not the same as an absent version and must not be rounded down to one.
#
# `/` is percent-encoded so a scoped name (@scope/pkg) addresses the right
# document; ours are unscoped, but a caller with a scope would otherwise get a
# 404 from a path that never existed and read it as "absent".
version_on_registry() {
  local pkg="$1" ver="$2" path code
  path="$(printf '%s' "$pkg" | sed 's|/|%2f|g')"
  code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 15 \
    "$REGISTRY_URL/$path/$ver" 2>/dev/null || echo 000)"

  case "$code" in
    200) return 0 ;;
    404) return 1 ;;
    000)
      echo "" >&2
      echo "❌  $REGISTRY_URL stopped answering while checking $pkg@$ver." >&2
      echo "    Check the daemon:  make verdaccio-status && make verdaccio-logs" >&2
      exit 1
      ;;
    401|403)
      # Reads are `access: $all` for every pattern, so this means the config has
      # changed rather than that we are missing a credential.
      echo "" >&2
      echo "❌  $REGISTRY_URL refused a read of $pkg@$ver (HTTP $code)." >&2
      echo "    Every package pattern in tools/verdaccio.config.yaml is meant to" >&2
      echo "    grant \`access: \$all\`; check what changed there." >&2
      exit 1
      ;;
    *)
      echo "" >&2
      echo "❌  Unexpected HTTP $code from $REGISTRY_URL for $pkg@$ver." >&2
      echo "    Logs: make verdaccio-logs" >&2
      exit 1
      ;;
  esac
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

    if ! version_on_registry "$pkg" "$ver"; then
      echo "    ↪️  $pkg@$ver not on the registry - nothing to unpublish"
      return 0
    fi

    # The version is there, so from here every failure is a real one. Keep the
    # output instead of sending it to /dev/null: it is the only thing that says
    # which kind of failure this was.
    local out status
    set +e
    out="$(npm unpublish "$pkg@$ver" --force --registry "$REGISTRY_URL" 2>&1)"
    status=$?
    set -e

    if [ "$status" -ne 0 ]; then
      echo "" >&2
      if printf '%s' "$out" | grep -qE 'E401|ENEEDAUTH|EAUTHUNKNOWN|Unable to authenticate'; then
        # Credentials were not accepted. Surprising here, because `ensure`
        # confirmed them seconds ago - so say what would explain it rather than
        # sending you to re-mint a token that was just validated.
        echo "❌  $REGISTRY_URL would not accept our credentials to unpublish $pkg@$ver." >&2
        echo "" >&2
        echo "    \`verdaccio_daemon.sh ensure\` validated the token moments ago, so" >&2
        echo "    something changed since: the registry was restarted onto a different" >&2
        echo "    storage directory, or NPM_CONFIG_USERCONFIG is not the file we minted" >&2
        echo "    into ($VERDACCIO_NPMRC)." >&2
        echo "" >&2
        echo "    Fresh token:  make verdaccio-token" >&2
        echo "    Own login:    npm login --registry $REGISTRY_URL" >&2
      elif printf '%s' "$out" | grep -qE 'E403|Forbidden|EPERM'; then
        # Authenticated, and not allowed. That is a config question.
        echo "❌  $REGISTRY_URL refused to unpublish $pkg@$ver - authenticated, not permitted." >&2
        echo "" >&2
        echo "    Check which pattern $pkg matches in tools/verdaccio.config.yaml and" >&2
        echo "    what that pattern grants for \`unpublish\`. Our own three packages" >&2
        echo "    allow it anonymously; every other pattern requires \$authenticated," >&2
        echo "    and a group name no user belongs to refuses everyone." >&2
      else
        echo "❌  Could not unpublish $pkg@$ver from $REGISTRY_URL." >&2
      fi
      echo "" >&2
      printf '%s\n' "$out" | sed 's/^/    /' >&2
      echo "" >&2
      # Deliberately before the publish. A republish over a version that is
      # still there leaves the old tarball serving while this run reports
      # success, which is the failure that takes an afternoon to find.
      echo "    Stopping before the publish so the stale $pkg@$ver cannot be" >&2
      echo "    mistaken for the build you just made." >&2
      exit 1
    fi

    # npm reported success; confirm the registry agrees. Cheap, and the whole
    # point of the force-republish step is this one postcondition.
    if version_on_registry "$pkg" "$ver"; then
      echo "" >&2
      echo "❌  npm reported $pkg@$ver unpublished, but $REGISTRY_URL is still serving it." >&2
      echo "    Publishing now would report success over the old tarball. Stopping." >&2
      echo "    Logs: make verdaccio-logs" >&2
      exit 1
    fi

    echo "    🗑   $pkg@$ver unpublished"
  }

  unpublish_one media-cache              "$MEDIA_CACHE_JS_VERSION"
  unpublish_one media-cache-react-native "$MEDIA_CACHE_RN_VERSION"
  unpublish_one media-cache-capacitor    "$MEDIA_CACHE_CAPACITOR_VERSION"
fi

# ── Delegate to publish_npm.sh ────────────────────────────────────────

echo ""
echo "📦  Publishing to local Verdaccio registry: $REGISTRY_URL"
echo ""

# `--registry` redirects publish + the wait_for_npm_index polling to Verdaccio.
# publish_npm.sh gates on `npm whoami` and, for a custom registry, only warns
# when it fails - a sensible default for a registry that might allow anonymous
# writes, and the reason a stale token used to slip past this point unremarked.
# By here the token has been confirmed, so that branch reports the username.
# `${PASSTHROUGH[@]+"${PASSTHROUGH[@]}"}` is the bash-`set -u`-safe way
# to expand an array that may be empty (a plain `"${PASSTHROUGH[@]}"`
# blows up with `unbound variable` under `set -u` if no flags were
# passed through).
exec "$REPO_ROOT/scripts/publish_npm.sh" --registry "$REGISTRY_URL" ${PASSTHROUGH[@]+"${PASSTHROUGH[@]}"}
