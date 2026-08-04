#!/usr/bin/env bash
#
# Removes the Xcode DerivedData belonging to this repo's tester apps, and no one
# else's.
#
# The obvious way to write this is a name glob, and that is what it used to be:
#
#   rm -rf ~/Library/Developer/Xcode/DerivedData/MediaCacheDemo-* Runner-* App-* Pods-*
#
# `MediaCacheDemo-*` is ours. The other three are not names we chose — they are
# what the tooling calls things. Every Flutter app in existence builds a workspace
# called `Runner`, every Capacitor app one called `App`, and `Pods-*` belongs to
# whatever project CocoaPods generated it for. So the glob reached into unrelated
# projects on the same machine and deleted their build state, which costs their
# owner a full rebuild for a change they did not make.
#
# Xcode records the workspace each directory was built from, in
# `<dir>/info.plist` under `WorkspacePath`. Reading that is exact where a name
# cannot be: a directory goes only if the workspace it belongs to is inside this
# repo. A directory with no readable `info.plist` is left alone — better a stale
# build directory of ours than a deleted one of someone else's.
#
#   scripts/clean_derived_data.sh              # remove ours
#   scripts/clean_derived_data.sh --dry-run    # print what would go
#   scripts/clean_derived_data.sh --quiet      # only speak if something goes
#   scripts/clean_derived_data.sh --every-project
#
# `--every-project` is the old glob's blast radius, asked for on purpose: it
# empties the directory, other people's projects included. `make clean-all` uses
# it; `make clean` does not.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DERIVED_DATA="${DERIVED_DATA_DIR:-$HOME/Library/Developer/Xcode/DerivedData}"

DRY_RUN=0
QUIET=0
EVERY_PROJECT=0
for arg in "$@"; do
  case "$arg" in
    --dry-run|-n)    DRY_RUN=1 ;;
    --quiet|-q)      QUIET=1 ;;
    --every-project) EVERY_PROJECT=1 ;;
    -h|--help) sed -n '2,/^set -euo pipefail$/p' "$0" | sed -E 's/^# ?//' | sed '$d'; exit 0 ;;
    *) echo "unknown flag: $arg" >&2; exit 2 ;;
  esac
done

[ -d "$DERIVED_DATA" ] || exit 0

if [ "$EVERY_PROJECT" = "1" ]; then
  # One `rm` per entry rather than `find -exec rm {} +`, which asks for
  # _SC_ARG_MAX and so fails outright under a sandbox that withholds it.
  count=0
  for entry in "$DERIVED_DATA"/*; do
    [ -e "$entry" ] || continue          # nothing matched the glob
    count=$((count + 1))
    if [ "$DRY_RUN" = "0" ]; then
      rm -rf "$entry" || true
    fi
  done
  # "entries" rather than "projects": alongside one directory per project sit
  # Xcode's shared ModuleCache.noindex, CompilationCache.noindex and
  # SDKStatCaches.noindex, which belong to no project and which the repo-scoped
  # pass below leaves alone.
  if [ "$count" = "0" ]; then
    [ "$QUIET" = "1" ] || echo "    DerivedData is already empty"
  elif [ "$DRY_RUN" = "1" ]; then
    echo "    would remove all $count DerivedData entries — every project's, plus Xcode's shared caches"
  else
    echo "    🗑   removed all $count DerivedData entries — every project's, plus Xcode's shared caches"
  fi
  exit 0
fi

# `plutil -extract ... raw` is on every macOS; PlistBuddy is the fallback for the
# odd binary plist it refuses, and both fail quietly on a directory that has no
# info.plist at all (the shared ModuleCache.noindex and friends).
workspace_of() {
  local plist="$1/info.plist"
  [ -f "$plist" ] || return 1
  plutil -extract WorkspacePath raw "$plist" 2>/dev/null && return 0
  /usr/libexec/PlistBuddy -c "Print :WorkspacePath" "$plist" 2>/dev/null && return 0
  return 1
}

removed=0
skipped=0
foreign=0
for dir in "$DERIVED_DATA"/*; do
  [ -d "$dir" ] || continue
  case "$(basename "$dir")" in
    *.noindex) continue ;;
  esac

  if ! workspace="$(workspace_of "$dir")"; then
    skipped=$((skipped + 1))
    continue
  fi

  case "$workspace" in
    "$REPO_ROOT"/*)
      if [ "$DRY_RUN" = "1" ]; then
        echo "    would remove $(basename "$dir")  ← $workspace"
      else
        [ "$QUIET" = "1" ] || echo "    🗑   $(basename "$dir")  ← ${workspace#"$REPO_ROOT"/}"
        rm -rf "$dir"
      fi
      removed=$((removed + 1))
      ;;
    *) foreign=$((foreign + 1)) ;;
  esac
done

if [ "$QUIET" = "1" ] && [ "$removed" = "0" ]; then
  exit 0
fi

others="$foreign other project(s), $skipped with no readable info.plist"
if [ "$DRY_RUN" = "1" ]; then
  echo "    dry run: $removed of ours would go; left alone: $others"
else
  echo "    ✅  $removed DerivedData director$([ "$removed" = "1" ] && echo y || echo ies) of ours removed; left alone: $others"
fi
