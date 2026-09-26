#!/usr/bin/env bash
#
# Publish all four Dart/Flutter packages to the local unpub registry.
#
# This is the Flutter analogue of `make publish-local-npm` (Verdaccio
# for npm), `make build-aar` (mavenLocal for Android), and `make
# build-xcframework` (local CocoaPods spec repo for iOS). After this
# runs, test apps' `pubspec.yaml` declarations look identical to a
# public consumer's - `media_cache: ^1.0.0` - and resolve from
# unpub via `PUB_HOSTED_URL=http://localhost:4000`.
#
# Same-version republish (default ON)
# ───────────────────────────────────
# unpub follows the pub protocol's "versions are immutable" rule (same
# as pub.dev), but local dev needs the opposite - edit code, run
# `make publish-local-pub`, see the new code in your test app, no
# version bump required.
#
# Force mode (default) takes the cleanest path: **stop unpub → remove
# the packages we are about to publish → start unpub → publish fresh**.
# This works because unpub's storage is split:
#
#   • Package metadata     →  MongoDB collection `dart_pub.packages`
#   • Package tarballs     →  `.local-registries/unpub/`
#
# Both halves are removed per package name, by `scripts/lib/unpub_local.sh`,
# which the reset in `make clean-local-registries` shares. Idempotent:
# a package that was never published is a quiet no-op. Restart is fast
# (~2 s); the publish recreates everything.
#
# Per package rather than per version, because unpub's HTTP API exposes
# no delete-version endpoint and pulling a single entry out of the
# `versions[]` array means editing a schema we do not own. Removing the
# whole package and immediately republishing it reaches the same place -
# in local dev the registry only ever holds the current version.
#
# It is *not* the whole registry, though it used to be: this step dropped
# the `packages` collection and rm -rf'd the tarball directory, which
# takes any other package you host in unpub with it on every publish.
# `make clean-local-registries` has the same boundary.
#
# `--no-force` skips the removal - useful for the rare case of layering
# new packages onto an existing store. `--skip <pkg>` leaves a package
# in place *and* out of the publish, so nothing removes what will not be
# put back.
#
# How it works
# ────────────
#  1. `scripts/unpub_daemon.sh ensure` - boots unpub if not already
#     running. Probes MongoDB first; surfaces clear instructions if
#     mongod isn't up.
#  2. (force mode) Stop unpub, wipe both stores, restart unpub.
#  3. Delegates to `scripts/publish_pub.sh --hosted-url <unpub-url>`.
#     The publish_pub script's logic is identical regardless of which
#     registry we're targeting; it just sets PUB_HOSTED_URL and lets
#     `dart pub publish` do the rest.
#
# Pre-requisites
# ──────────────
#   1. MongoDB running on localhost:27017 (one-time setup):
#        brew tap mongodb/brew
#        brew install mongodb-community
#        brew services start mongodb-community
#
#      Verify with: scripts/unpub_daemon.sh check-mongo
#
#   2. unpub installed as a Dart pub global package:
#        dart pub global activate unpub
#        export PATH="$PATH:$HOME/.pub-cache/bin"
#
#   3. A MongoDB client, used only by --force mode to remove our metadata
#      documents. Any one of these will do:
#        brew install mongosh                  # modern shell, preferred
#        brew install mongodb-database-tools   # mongoimport --mode=delete fallback
#      Without one, force mode can only remove tarballs and republishing at
#      the same version fails with "already exists".
#
# Usage
# ─────
#   scripts/publish_local_pub.sh                # republish all (default - removes ours first)
#   scripts/publish_local_pub.sh --no-force     # additive (skip the removal)
#   scripts/publish_local_pub.sh --skip media_cache_video_player_avfoundation
#   scripts/publish_local_pub.sh --dry-run

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$REPO_ROOT"

UNPUB_PORT="${UNPUB_PORT:-4000}"
MONGO_URI="${MONGO_URI:-mongodb://localhost:27017/dart_pub}"
REGISTRY_URL="http://localhost:${UNPUB_PORT}"
STORAGE_DIR="$REPO_ROOT/.local-registries/unpub"

# ── Args ──────────────────────────────────────────────────────────

FORCE=1
SKIP_LIST=""
DRY_RUN=0
PASSTHROUGH=()

while [ $# -gt 0 ]; do
  case "$1" in
    --no-force) FORCE=0 ;;
    --force)    FORCE=1 ;;
    --dry-run)
      # Captured as well as passed through: a dry run that deletes the metadata
      # it was only asked to describe is not a dry run.
      DRY_RUN=1
      PASSTHROUGH+=("$1")
      ;;
    --skip)
      # Captured for the removal step below as well as passed through, so both
      # halves agree on what is being left alone.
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

# ── Force-republish: remove the packages we are about to publish ──────

skip_pkg() {
  local name="$1"
  for s in $SKIP_LIST; do
    [ "$s" = "$name" ] && return 0
  done
  return 1
}

if [ "$FORCE" -eq 1 ]; then
  echo ""
  echo "🗑   Force mode: removing our packages from unpub for a fresh republish..."
  echo "    (run with --no-force to skip - only publishes if versions are fresh)"
  echo ""

  # The four packages publish_pub.sh publishes, minus anything --skip'd. A
  # skipped package must stay in the registry: nothing is going to put it back.
  FORCE_PACKAGES=()
  for pkg in media_cache media_cache_video_player \
             media_cache_video_player_android media_cache_video_player_avfoundation; do
    if skip_pkg "$pkg"; then
      echo "    ↪️  skip $pkg (--skip)"
    else
      FORCE_PACKAGES+=("$pkg")
    fi
  done

  if [ "$DRY_RUN" -eq 1 ]; then
    echo "    ↪️  dry run: would remove ${FORCE_PACKAGES[*]} from unpub, and nothing else"
    echo ""
  else
    # 1. Stop unpub if running. publish_pub.sh re-ensures unpub is up via the
    #    daemon `ensure` call below, so this is just "release file/db handles
    #    before we touch their backing stores".
    if "$REPO_ROOT/scripts/unpub_daemon.sh" status >/dev/null 2>&1; then
      "$REPO_ROOT/scripts/unpub_daemon.sh" stop
    fi

    # 2. Delete our metadata documents and our tarballs, by name. This used to
    #    drop the whole `packages` collection and rm -rf the tarball directory,
    #    which is a fine way to republish and a poor way to share a registry:
    #    anything else hosted in unpub went with it, on every publish.
    UNPUB_LOG_PREFIX="    "
    # shellcheck source=lib/unpub_local.sh
    . "$REPO_ROOT/scripts/lib/unpub_local.sh"

    metadata_status=0
    unpub_delete_names "$MONGO_URI" ${FORCE_PACKAGES[@]+"${FORCE_PACKAGES[@]}"} \
      || metadata_status=$?
    if [ "$metadata_status" -eq 1 ]; then
      echo "    ⚠️   No MongoDB client found on PATH (mongosh, mongo, mongoimport)." >&2
      if [ "$(uname -s)" = "Darwin" ]; then
        echo "       Install with:  brew install mongosh" >&2
      else
        # Linux CI reaches this too, where brew is not the answer. mongosh ships
        # on npm, which every runner here already has.
        echo "       Install with:  npm install -g mongosh" >&2
      fi
    elif [ "$metadata_status" -ne 0 ]; then
      echo "    ⚠️   Could not remove the metadata from $MONGO_URI." >&2
      echo "       Check it with:  scripts/unpub_daemon.sh check-mongo" >&2
    fi

    unpub_delete_tarballs "$STORAGE_DIR" ${FORCE_PACKAGES[@]+"${FORCE_PACKAGES[@]}"}
    mkdir -p "$STORAGE_DIR"
    if [ "$metadata_status" -eq 0 ]; then
      echo "    ✅ ${#FORCE_PACKAGES[@]} package(s) cleared; anything else in unpub is untouched"
    else
      echo "    ⚠️   Tarballs removed, but unpub's metadata is still there, so the" >&2
      echo "       publish below will fail with 'version already exists'." >&2
    fi
    echo ""
  fi
fi

# ── Ensure unpub is up ────────────────────────────────────────────────

"$REPO_ROOT/scripts/unpub_daemon.sh" ensure

# ── Ensure dart has a token registered for the local unpub URL ────────
#
# unpub responds to upload requests with `missing authorization header`
# unless the request includes `Authorization: Bearer <token>`. unpub
# doesn't actually validate the value of the token (its default auth
# provider accepts any non-empty bearer), but `dart pub publish` only
# sends an Authorization header when it has a token registered for the
# target hosted URL via `dart pub token add`.
#
# We register a fake token by merging an entry into dart's global
# `pub-tokens.json` (preserving any existing entries the user has for
# pub.dev or other private registries). Idempotent - re-runs are
# no-ops.
#
# Why edit the JSON file directly instead of `dart pub token add`?
#   • `dart pub token add` is interactive (reads from stdin) AND
#     rejects http:// URLs in dart >= 2.18 unless `--env-var` is used.
#   • `dart pub token add <url> --env-var NAME` is non-interactive but
#     newer dart versions still warn / can fail on http://localhost.
#   • Writing the file directly bypasses all that and works on every
#     dart version that supports `pub-tokens.json` v1 (dart >= 2.17).
ensure_local_pub_token() {
  local tokens_file
  case "$(uname -s)" in
    Darwin)  tokens_file="$HOME/Library/Application Support/dart/pub-tokens.json" ;;
    Linux)   tokens_file="${XDG_CONFIG_HOME:-$HOME/.config}/dart/pub-tokens.json" ;;
    MINGW*|MSYS*|CYGWIN*) tokens_file="${APPDATA:-$HOME}/dart/pub-tokens.json" ;;
    *)
      echo "⚠️   Unsupported OS for pub-tokens.json - skipping token setup." >&2
      echo "    \`dart pub publish\` may fail with 'missing authorization header'." >&2
      return 0
      ;;
  esac

  # Fast path: already registered.
  if [ -f "$tokens_file" ] && grep -q "\"$REGISTRY_URL\"" "$tokens_file" 2>/dev/null; then
    return 0
  fi

  echo "🔐  Registering local pub token for $REGISTRY_URL..."
  mkdir -p "$(dirname "$tokens_file")"

  if ! command -v python3 >/dev/null 2>&1; then
    echo "⚠️   python3 not found - falling back to overwriting pub-tokens.json." >&2
    echo "    If you have other registry tokens registered, install python3 and re-run." >&2
    cat > "$tokens_file" <<EOF
{
  "version": 1,
  "hosted": [
    { "url": "$REGISTRY_URL", "token": "anonymous-local-unpub" }
  ]
}
EOF
  else
    # Safe merge: preserve any existing entries (e.g. real pub.dev token,
    # other private registries the user has set up), only add/replace our
    # localhost entry.
    python3 - "$tokens_file" "$REGISTRY_URL" <<'PYEOF'
import json, os, sys
path, url = sys.argv[1], sys.argv[2]
data = {"version": 1, "hosted": []}
if os.path.exists(path):
    try:
        with open(path) as f:
            existing = json.load(f)
            if isinstance(existing, dict):
                data = existing
    except Exception:
        # Malformed file - start fresh; original is preserved as a backup.
        os.rename(path, path + ".bak")
        print(f"  ⚠️   existing {path} was malformed; backed up to {path}.bak")
data.setdefault("version", 1)
data.setdefault("hosted", [])
# De-dupe our entry (allows re-running with a different token), then append.
data["hosted"] = [h for h in data["hosted"] if h.get("url") != url]
data["hosted"].append({"url": url, "token": "anonymous-local-unpub"})
with open(path, "w") as f:
    json.dump(data, f, indent=2)
PYEOF
  fi
  echo "    ✅ token registered (entry merged into $tokens_file)"
}

ensure_local_pub_token

# ── Delegate to publish_pub.sh ────────────────────────────────────────

echo ""
echo "📦  Publishing to local unpub registry: $REGISTRY_URL"
echo ""

# `${PASSTHROUGH[@]+...}` is the bash-`set -u`-safe way to expand an
# array that may be empty.
exec "$REPO_ROOT/scripts/publish_pub.sh" --hosted-url "$REGISTRY_URL" ${PASSTHROUGH[@]+"${PASSTHROUGH[@]}"}
