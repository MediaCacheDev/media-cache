#!/usr/bin/env bash
#
# Publish all four Dart/Flutter packages to the local unpub registry.
#
# This is the Flutter analogue of `make publish-local-npm` (Verdaccio
# for npm), `make build-aar` (mavenLocal for Android), and `make
# build-xcframework` (local CocoaPods spec repo for iOS). After this
# runs, test apps' `pubspec.yaml` declarations look identical to a
# public consumer's — `media_cache: ^1.0.0` — and resolve from
# unpub via `PUB_HOSTED_URL=http://localhost:4000`.
#
# Same-version republish (default ON)
# ───────────────────────────────────
# unpub follows the pub protocol's "versions are immutable" rule (same
# as pub.dev), but local dev needs the opposite — edit code, run
# `make publish-local-pub`, see the new code in your test app, no
# version bump required.
#
# Force mode (default) takes the cleanest path: **stop unpub → wipe
# both stores → start unpub → publish fresh**. This works because
# unpub's storage is split:
#
#   • Package metadata     →  MongoDB collection `dart_pub.packages`
#   • Package tarballs     →  `.local-registries/unpub/unpub-packages/`
#
# We drop the MongoDB collection (keeps the database — clean re-init)
# and wipe the tarball directory. Both ops are idempotent. Restart
# is fast (~2 s); first publish recreates everything.
#
# Why nuclear instead of per-version? unpub's HTTP API doesn't expose
# a clean delete-version endpoint, and mongosh-driven `db.packages.update(...)`
# to surgically pull a specific version from the `versions[]` array
# is fragile (touches a schema we don't own). The full reset is the
# operation we'd want anyway 95% of the time during dev.
#
# `--no-force` skips the wipe — useful for the rare case of layering
# new packages onto an existing store.
#
# How it works
# ────────────
#  1. `scripts/unpub_daemon.sh ensure` — boots unpub if not already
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
#   3. A MongoDB client, used only by --force mode to drop the metadata
#      collection. Any one of these will do:
#        brew install mongosh              # modern shell, preferred
#        brew install mongodb-database-tools   # mongoimport --drop fallback
#      Without one, force mode can only wipe tarballs and republishing at
#      the same version fails with "already exists".
#
# Usage
# ─────
#   scripts/publish_local_pub.sh                # republish all (default — wipes first)
#   scripts/publish_local_pub.sh --no-force     # additive (skip wipe)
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
PASSTHROUGH=()

while [ $# -gt 0 ]; do
  case "$1" in
    --no-force) FORCE=0 ;;
    --force)    FORCE=1 ;;
    --help|-h)
      sed -n '2,/^set -euo pipefail$/p' "$0" | sed -E 's/^# ?//'
      exit 0
      ;;
    *) PASSTHROUGH+=("$1") ;;
  esac
  shift
done

# ── Force-republish: wipe MongoDB collection + tarball storage ───────

if [ "$FORCE" -eq 1 ]; then
  echo ""
  echo "🗑   Force mode: wiping unpub state for fresh republish..."
  echo "    (run with --no-force to skip — only publishes if versions are fresh)"
  echo ""

  # 1. Stop unpub if running. publish_pub.sh re-ensures unpub is up
  #    via the daemon `ensure` call below, so this is just "release
  #    file/db handles before we wipe their backing stores".
  if "$REPO_ROOT/scripts/unpub_daemon.sh" status >/dev/null 2>&1; then
    "$REPO_ROOT/scripts/unpub_daemon.sh" stop
  fi

  # 2. Drop the MongoDB metadata collection (keeps the database — a
  #    fresh `db.packages.insertOne` call from unpub re-creates the
  #    collection on first publish, so we don't need to drop the db
  #    itself).
  if command -v mongosh >/dev/null 2>&1; then
    # Extract the database name from MONGO_URI using pure bash parameter
    # expansion — avoids BSD-vs-GNU sed regex incompatibilities (BSD sed
    # on macOS doesn't support the `+?` non-greedy quantifier even with
    # `-E`). Given `mongodb://host:port/dbname?opts=...` we want `dbname`.
    mongo_db_name="${MONGO_URI##*/}"          # "dbname" or "dbname?opts=..."
    mongo_db_name="${mongo_db_name%%\?*}"     # strip query string if present
    if [ -z "$mongo_db_name" ] || [ "$mongo_db_name" = "$MONGO_URI" ]; then
      mongo_db_name="dart_pub"
    fi

    echo "    🗄   mongosh: dropping collection \`$mongo_db_name.packages\`..."
    if mongosh "$MONGO_URI" --quiet \
        --eval "db.packages.drop()" 2>/dev/null | sed 's/^/        /'; then
      echo "    ✅ MongoDB collection dropped"
    else
      echo "    ⚠️   mongosh exited non-zero — collection may not have existed yet (fine for first run)" >&2
    fi
  elif command -v mongo >/dev/null 2>&1; then
    # Legacy `mongo` shell — supported up through MongoDB 5.x.
    echo "    🗄   mongo (legacy): dropping collection \`dart_pub.packages\`..."
    mongo "$MONGO_URI" --quiet \
        --eval "db.packages.drop()" >/dev/null 2>&1 || true
    echo "    ✅ MongoDB collection dropped (legacy shell)"
  elif command -v mongoimport >/dev/null 2>&1; then
    # No shell on PATH, but mongodb-database-tools is installed — and
    # `mongoimport --drop` drops the collection before it imports, so
    # importing an empty file is a drop with extra steps. Worth the
    # detour: the tools are a far more common install than mongosh, and
    # without a drop of some kind every republish at the same version
    # dies with "already exists".
    echo "    🗄   mongoimport: dropping collection \`packages\` (no mongosh on PATH)..."
    empty_import="$(mktemp -t unpub-empty)"
    : > "$empty_import"
    if mongoimport --uri "$MONGO_URI" --collection packages --drop \
        --type json --file "$empty_import" >/dev/null 2>&1; then
      echo "    ✅ MongoDB collection dropped"
    else
      echo "    ⚠️   mongoimport exited non-zero — collection may not have existed yet (fine for first run)" >&2
    fi
    rm -f "$empty_import"
  else
    echo "    ⚠️   No MongoDB client found on PATH (mongosh, mongo, mongoimport)." >&2
    echo "       Install with:  brew install mongosh" >&2
    echo "       (force mode falls back to tarball-only wipe — MongoDB metadata stays put;" >&2
    echo "        the next publish will fail with 'version already exists'. Either install" >&2
    echo "        mongosh or run \`make clean-local-registries\` for a deeper reset.)" >&2
  fi

  # 3. Wipe the tarball storage directory. unpub's `bin/unpub.dart`
  #    creates `unpub-packages/` relative to its cwd, which our
  #    daemon launches inside $STORAGE_DIR — so tarballs live at
  #    $STORAGE_DIR/unpub-packages/.
  echo "    🗑   Wiping tarball storage: $STORAGE_DIR/unpub-packages/"
  rm -rf "$STORAGE_DIR/unpub-packages" 2>/dev/null || true
  mkdir -p "$STORAGE_DIR"
  echo "    ✅ Tarball storage wiped"
  echo ""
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
# pub.dev or other private registries). Idempotent — re-runs are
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
      echo "⚠️   Unsupported OS for pub-tokens.json — skipping token setup." >&2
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
    echo "⚠️   python3 not found — falling back to overwriting pub-tokens.json." >&2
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
        # Malformed file — start fresh; original is preserved as a backup.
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
