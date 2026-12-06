#!/usr/bin/env bash
#
# Removes this repo's packages from the local registries, and nothing else.
#
# The registries are shared. Verdaccio proxies npmjs and keeps every upstream
# tarball it has served under the same storage directory as the packages we
# publish, so hundreds of @babel, @expo and the rest live there - as does
# anything else you have chosen to host locally. Deleting that directory to
# republish media-cache throws away a lot that is nothing to do with us: a slow
# cold npm install is the mild consequence, a locally-hosted package of yours
# vanishing is the bad one.
#
# Two files in particular have to survive, which is why this is a script rather
# than a shorter rm -rf:
#
#   htpasswd                      the registry's user accounts.
#   storage/.verdaccio-db.json    the list of locally-published packages *and*
#                                 the token-signing secret. Remove it and every
#                                 npm token this registry has issued stops
#                                 working, including tokens for packages we do
#                                 not own. So the file is edited: our names come
#                                 out of `list`, the secret stays.
#
# unpub gets the same treatment - matching tarballs only, and a MongoDB
# deleteMany over our names rather than dropping the packages collection.
#
#   scripts/clean_local_registries.sh              # remove ours
#   scripts/clean_local_registries.sh --dry-run    # print what would go
#
# Package names come from the manifests rather than a list kept here, so a rename
# cannot leave this script deleting a name nobody publishes any more, or missing
# the new one. Names we have published under before are the exception: nothing in
# the tree remembers them, so they are spelled out below.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"

DRY_RUN=0
for arg in "$@"; do
  case "$arg" in
    --dry-run|-n) DRY_RUN=1 ;;
    -h|--help) sed -n '2,/^set -euo pipefail$/p' "$0" | sed -E 's/^# ?//' | sed '$d'; exit 0 ;;
    *) echo "unknown flag: $arg" >&2; exit 2 ;;
  esac
done

VERDACCIO_STORAGE=".local-registries/verdaccio/storage"
VERDACCIO_DB="$VERDACCIO_STORAGE/.verdaccio-db.json"
UNPUB_STORAGE=".local-registries/unpub"

# ── Which packages are ours ───────────────────────────────────────────

# The npm packages scripts/publish_npm.sh publishes, by the name in each
# manifest.
NPM_PACKAGES=()
for dir in js/core js/react-native js/capacitor; do
  [ -f "$dir/package.json" ] || continue
  NPM_PACKAGES+=("$(node -p "require('./$dir/package.json').name")")
done

# Every publishable Dart package under dart/ - the pub half of the same release.
PUB_PACKAGES=()
for manifest in dart/*/pubspec.yaml; do
  [ -f "$manifest" ] || continue
  PUB_PACKAGES+=("$(sed -n 's/^name:[[:space:]]*//p' "$manifest" | head -1)")
done

# Names this repo published under before it was renamed. They leave tarballs and
# .verdaccio-db.json entries behind that no manifest mentions, and they are still
# our mess to clear. The video player moved to its own repo, but its packages
# still go into this unpub for the Flutter tester app.
NPM_PACKAGES+=(capacitor-media-cache)
PUB_PACKAGES+=(
  media_cache_video_player
  media_cache_video_player_android
  media_cache_video_player_avfoundation
  flutter_media_cache
  flutter_cached_video_player
  cached_video_player_android
  cached_video_player_avfoundation
)

echo "🧹  Clearing this repo's packages from the local registries"
echo "    npm: ${NPM_PACKAGES[*]}"
echo "    pub: ${PUB_PACKAGES[*]}"
if [ "$DRY_RUN" = "1" ]; then echo "    (dry run - nothing will be removed)"; fi
echo

run() {
  if [ "$DRY_RUN" = "1" ]; then
    echo "    would run: $*"
  else
    "$@"
  fi
}

# ── Stop whatever is running, and note it to restart later ─────────────
#
# Verdaccio holds .verdaccio-db.json in memory and rewrites it on publish, so an
# edit underneath a running instance can be undone by the next write. `status`
# exits 0 only when the daemon is up and listening.
VERDACCIO_WAS_UP=0
UNPUB_WAS_UP=0
if ./scripts/verdaccio_daemon.sh status >/dev/null 2>&1; then VERDACCIO_WAS_UP=1; fi
if ./scripts/unpub_daemon.sh status >/dev/null 2>&1; then UNPUB_WAS_UP=1; fi

if [ "$VERDACCIO_WAS_UP" = "1" ]; then run ./scripts/verdaccio_daemon.sh stop; fi
if [ "$UNPUB_WAS_UP" = "1" ]; then run ./scripts/unpub_daemon.sh stop; fi

# A registry started by hand rather than by `make verdaccio-start` has no PID
# file, so `status` reports it down and `stop` cannot reach it. The clean-up below
# still does its work - Verdaccio reads packages from storage per request - but the
# live instance may write our names back into `list` from memory on its next
# publish, so it is worth saying so rather than looking like it worked cleanly.
if [ "$VERDACCIO_WAS_UP" = "0" ] &&
   curl -sf -o /dev/null --max-time 2 "http://localhost:${VERDACCIO_PORT:-4873}/-/ping" 2>/dev/null; then
  echo "  ⚠️   Something is serving port ${VERDACCIO_PORT:-4873} without a PID file - not started by"
  echo "      \`make verdaccio-start\`, so it cannot be stopped here. Stop it yourself if a"
  echo "      stale name in .verdaccio-db.json's list would bother you."
  echo
fi

# ── Verdaccio: our package directories ────────────────────────────────
removed_npm=0
for pkg in "${NPM_PACKAGES[@]}"; do
  dir="$VERDACCIO_STORAGE/$pkg"
  if [ -d "$dir" ]; then
    echo "  📦  $pkg"
    run rm -rf "$dir"
    removed_npm=$((removed_npm + 1))
  fi
done
if [ "$removed_npm" = "0" ]; then echo "  📦  nothing of ours in Verdaccio's storage"; fi

# ── Verdaccio: prune the published list, keep the secret ──────────────
if [ -f "$VERDACCIO_DB" ]; then
  if [ "$DRY_RUN" = "1" ]; then
    echo "    would prune from .verdaccio-db.json: ${NPM_PACKAGES[*]}"
  else
    node -e '
      const fs = require("fs");
      const [dbPath, ...ours] = process.argv.slice(1);
      const db = JSON.parse(fs.readFileSync(dbPath, "utf8"));
      const before = (db.list ?? []).length;
      // Only `list` is rewritten. `secret` signs every token this registry has
      // already handed out, for our packages and for any other.
      db.list = (db.list ?? []).filter((name) => !ours.includes(name));
      const gone = before - db.list.length;
      fs.writeFileSync(dbPath, JSON.stringify(db));
      console.log(`  🗂   ${gone} of ${before} entries pruned from .verdaccio-db.json, ${db.list.length} left, secret kept`);
    ' "$VERDACCIO_DB" "${NPM_PACKAGES[@]}"
  fi
fi

# ── unpub: our tarballs and our metadata documents ────────────────────
#
# Both halves live in scripts/lib/unpub_local.sh, shared with the force-mode
# removal in publish_local_pub.sh - the two want the same operation over
# different sets of names.
MONGO_URI="${MONGO_URI:-mongodb://localhost:27017/dart_pub}"
# shellcheck source=lib/unpub_local.sh
. "$REPO_ROOT/scripts/lib/unpub_local.sh"

if [ "$DRY_RUN" = "1" ]; then
  # Same two directories and same glob the helper uses, so the dry run cannot
  # describe a different set from the one that would go.
  for dir in "$UNPUB_STORAGE" "$UNPUB_STORAGE/unpub-packages"; do
    [ -d "$dir" ] || continue
    for pkg in "${PUB_PACKAGES[@]}"; do
      while IFS= read -r tarball; do
        [ -n "$tarball" ] || continue
        echo "  🎯  $(basename "$tarball")"
        echo "    would run: rm -f $tarball"
      done < <(find "$dir" -maxdepth 1 -name "$pkg-[0-9]*.tar.gz" 2>/dev/null)
    done
  done
  echo "    would remove ${#PUB_PACKAGES[@]} of our names from unpub's metadata, leaving the rest"
else
  UNPUB_TARBALLS_REMOVED=0
  unpub_delete_tarballs "$UNPUB_STORAGE" "${PUB_PACKAGES[@]}"
  if [ "$UNPUB_TARBALLS_REMOVED" = "0" ]; then
    echo "  🎯  nothing of ours in unpub's storage"
  fi

  metadata_status=0
  unpub_delete_names "$MONGO_URI" "${PUB_PACKAGES[@]}" || metadata_status=$?
  if [ "$metadata_status" -eq 1 ]; then
    echo "  ⚠️   No MongoDB client found (mongosh, mongo, mongoimport) - pub metadata left as it was."
    echo "      Install:  brew install mongosh"
    echo "      Without it, republishing at the same version can still resolve stale metadata."
  elif [ "$metadata_status" -ne 0 ]; then
    echo "  ⚠️   Could not remove pub metadata from $MONGO_URI - is mongod running?"
    echo "      Check:  ./scripts/unpub_daemon.sh check-mongo"
  fi
fi

# ── Put back what was running ─────────────────────────────────────────
if [ "$VERDACCIO_WAS_UP" = "1" ]; then run ./scripts/verdaccio_daemon.sh start; fi
if [ "$UNPUB_WAS_UP" = "1" ]; then run ./scripts/unpub_daemon.sh start; fi

echo
if [ "$DRY_RUN" = "1" ]; then
  echo "✅  Dry run complete - nothing was removed."
else
  echo "✅  Ours are gone. The upstream cache, the accounts, the tokens and anything else hosted here are untouched."
fi
