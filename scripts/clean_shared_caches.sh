#!/usr/bin/env bash
#
# `make clean-all`: this repo's build caches, and then the ones it shares with
# every other project on the machine.
#
# `make clean` deliberately stops at this repo's boundary - its build
# directories, its Pods, its Gradle state, its Metro cache, and the Xcode
# DerivedData belonging to its own workspaces. That is the right default, and it
# is not always enough: Xcode, Metro, CocoaPods, Gradle and Cargo all keep a cache
# outside any project, and when one of those goes stale the only way to clear
# ours is to clear the lot.
#
# So this is the wider sweep, asked for on purpose. What it costs, since the
# prompt should not be a mystery: every Xcode project on the machine does a cold
# rebuild, every React Native project re-transforms its bundle, every CocoaPods
# project re-downloads its pods and specs, and every Gradle and Cargo project
# re-downloads its dependencies. Nothing is lost that a build cannot produce
# again.
#
#   scripts/clean_shared_caches.sh              # ask, then clean
#   scripts/clean_shared_caches.sh --yes        # do not ask
#   scripts/clean_shared_caches.sh --dry-run    # print what would go
#
# ~/.m2/repository is the one shared cache left out, and on purpose: unlike a
# Gradle or CocoaPods cache it also holds artifacts people installed from a
# working copy, which a build here cannot reproduce. `make clean` already removes
# our own group id (dev.mediacache) from it, which is the part we put there.
# The same goes for ~/.cargo/bin: those are tools someone installed, not a cache,
# so only Cargo's registry and git checkouts go.
#
# The prompt precedes every deletion, `make clean` included, so declining leaves
# the machine exactly as it was - which is why this lives in a script. A
# Makefile recipe runs each line in its own shell, so a declined prompt there
# cannot stop the lines that follow it.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"

ASSUME_YES=0
DRY_RUN=0
for arg in "$@"; do
  case "$arg" in
    --yes|-y)     ASSUME_YES=1 ;;
    --dry-run|-n) DRY_RUN=1 ;;
    -h|--help) sed -n '2,/^set -euo pipefail$/p' "$0" | sed -E 's/^# ?//' | sed '$d'; exit 0 ;;
    *) echo "unknown flag: $arg" >&2; exit 2 ;;
  esac
done

TMP="${TMPDIR:-/tmp}"
TMP="${TMP%/}"
CARGO_DIR="${CARGO_HOME:-$HOME/.cargo}"

# Reported in the prompt, because the size of the shared caches is the whole
# story of what running this costs. Slow enough on a large ~/.gradle to be worth
# announcing.
size_of() {
  [ -d "$1" ] || { echo "absent"; return; }
  du -sh "$1" 2>/dev/null | cut -f1 | tr -d ' ' || echo "?"
}

if [ "$ASSUME_YES" = "0" ] && [ "$DRY_RUN" = "0" ]; then
  if [ -t 1 ]; then printf "    measuring the shared caches...\r"; fi
  pods_size="$(size_of "$HOME/Library/Caches/CocoaPods")"
  gradle_size="$(size_of "$HOME/.gradle/caches")"
  cargo_registry_size="$(size_of "$CARGO_DIR/registry")"
  cargo_git_size="$(size_of "$CARGO_DIR/git")"
  if [ -t 1 ]; then printf "                                  \r"; fi

  echo "⚠️   About to run \`make clean\`, and then clear caches shared with every"
  echo "    other project on this machine:"
  echo "      • all Xcode DerivedData, not just this repo's workspaces"
  echo "      • the Metro dev server on :8081, if one is up, and every Gradle daemon"
  echo "      • Metro's shared transform and file-map caches in \$TMPDIR"
  echo "      • every watchman watch"
  echo "      • the whole CocoaPods cache, downloaded specs included ($pods_size)"
  echo "      • Gradle's shared caches, ~/.gradle/caches ($gradle_size)"
  echo "      • Cargo's registry ($cargo_registry_size) and git checkouts ($cargo_git_size)"
  echo ""
  echo "    Other projects will rebuild and re-download. Nothing unrecoverable."
  printf "    Continue? [y/N] "
  read -r reply
  case "$reply" in
    y|Y|yes|YES) ;;
    *) echo "    Nothing removed."; exit 0 ;;
  esac
  echo
fi

run() {
  if [ "$DRY_RUN" = "1" ]; then
    echo "    would run: $*"
  else
    "$@" || true
  fi
}

# ── This repo first ───────────────────────────────────────────────────
if [ "$DRY_RUN" = "1" ]; then
  echo "    would run: ${MAKE:-make} -s clean"
else
  "${MAKE:-make}" -s clean
  echo
fi

echo "🧹 Clearing shared caches..."

# ── Every project's Xcode DerivedData ─────────────────────────────────
# The name-glob that `make clean` used to carry (`Runner-*`, `App-*`, `Pods-*`)
# was reaching for this by accident; here it is on purpose.
if [ "$DRY_RUN" = "1" ]; then
  ./scripts/clean_derived_data.sh --every-project --dry-run
else
  ./scripts/clean_derived_data.sh --every-project || true
fi

# ── Metro, the running server ─────────────────────────────────────────
# Before its caches go, not after. A Metro that survives this sweep is
# guaranteed stale: its transform cache and file map are about to be deleted and
# its watchman watch dropped, all underneath a live process. And it will not be
# replaced on the next run, because `make start-metro` reuses whatever answers
# on :8081 - by design, so an e2e run does not kill a Metro you started
# yourself. The result is a fresh APK bundled against a pre-wipe module graph,
# which fails as stale JS rather than as anything naming Metro. Stopping it here
# costs a ~30 s restart.
if lsof -i :8081 -sTCP:LISTEN >/dev/null 2>&1; then
  if [ "$DRY_RUN" = "1" ]; then
    echo "    would stop the Metro dev server on :8081"
  else
    kill $(lsof -t -i :8081) 2>/dev/null || true
    echo "    🗑   Metro dev server stopped"
  fi
fi

# ── Metro, machine-wide ───────────────────────────────────────────────
# Metro and Expo both default to `os.tmpdir()/metro-cache` for transforms and
# `os.tmpdir()/metro-file-map-<hash>` for the file map: one set of directories
# for every React Native project on the machine. (This repo's tester app is
# pointed at examples/rn/.metro-cache instead - see its metro.config.js - so
# `make clean` can clear ours without touching these.) /tmp as well, for a Linux
# TMPDIR or an older Metro's `haste-map-*` naming.
metro_paths=()
for dir in "$TMP" /tmp; do
  [ -d "$dir" ] || continue
  while IFS= read -r hit; do
    [ -n "$hit" ] || continue
    metro_paths+=("$hit")
  done < <(find "$dir" -maxdepth 1 \
    \( -name "metro-cache" -o -name "metro-file-map-*" -o -name "haste-map-*" -o -name "metro-*" \) \
    2>/dev/null)
done

if [ "${#metro_paths[@]}" -eq 0 ]; then
  echo "    no shared Metro caches present"
else
  for p in "${metro_paths[@]}"; do
    if [ "$DRY_RUN" = "1" ]; then
      echo "    would remove $p"
    else
      rm -rf "$p" || true
    fi
  done
  [ "$DRY_RUN" = "1" ] || echo "    🗑   ${#metro_paths[@]} shared Metro cache path(s) removed"
fi

# ── Watchman, every watch ─────────────────────────────────────────────
# `make reset-rn-metro` deletes only this repo's watch. This is the `-all` form.
if command -v watchman >/dev/null 2>&1; then
  if [ "$DRY_RUN" = "1" ]; then
    echo "    would run: watchman watch-del-all"
  else
    # `sh -c` so that a watchman which aborts - it does when its service is not
    # running - is reported by that shell, whose stderr we drop.
    sh -c 'watchman watch-del-all >/dev/null 2>&1' 2>/dev/null || true
    echo "    🗑   watchman watches dropped"
  fi
fi

# ── CocoaPods, the whole cache ────────────────────────────────────────
# `make clean` removes only the two pods we build plus our own spec repo. This
# takes the download cache and the CDN spec mirror with it.
if [ -d "$HOME/Library/Caches/CocoaPods" ]; then
  if [ "$DRY_RUN" = "1" ]; then
    echo "    would remove ~/Library/Caches/CocoaPods ($(du -sh "$HOME/Library/Caches/CocoaPods" 2>/dev/null | cut -f1))"
  else
    rm -rf "$HOME/Library/Caches/CocoaPods" || true
    echo "    🗑   CocoaPods cache removed"
  fi
fi

# ── Gradle's shared caches ────────────────────────────────────────────
# Daemons hold file handles under ~/.gradle/caches, so they have to stop before
# it goes. `--stop` only reaches daemons of the wrapper's own Gradle version,
# and this repo runs several at once (8.6 for the Android and Ionic examples,
# 8.10.2 for React Native, 8.14 for Flutter), so every wrapper has to be asked.
#
# Asking only one is not a partial fix, it is a trap: the survivor keeps
# in-memory state pointing into a cache that no longer exists, the next build
# connects to it rather than starting fresh, and it fails on something like
# "Could not read workspace metadata from .../metadata.bin" - a file the build
# never wrote and a path that is simply absent. Nothing about that names the
# daemon, so it reads as a corrupt cache and survives another `clean-all`.
if [ -d "$HOME/.gradle/caches" ]; then
  if [ "$DRY_RUN" = "1" ]; then
    echo "    would stop every Gradle daemon, then remove ~/.gradle/caches ($(du -sh "$HOME/.gradle/caches" 2>/dev/null | cut -f1))"
  else
    find . -maxdepth 4 -name gradlew -type f -not -path '*/node_modules/*' -print0 2>/dev/null |
      while IFS= read -r -d '' wrapper; do
        ( cd "$(dirname "$wrapper")" && ./gradlew --stop >/dev/null 2>&1 ) || true
      done
    rm -rf "$HOME/.gradle/caches" || true
    echo "    🗑   Gradle caches removed"

    # A daemon that has been dropped from ~/.gradle/daemon is invisible to
    # `--stop`, which cheerfully reports "No Gradle daemons are running" while it
    # is still up. That orphan will break the next build exactly as above, so say
    # so plainly here rather than let it be discovered later. Not killed
    # automatically: it may belong to a build running in another window, and
    # interrupting that is worse than making it rebuild.
    survivors="$(pgrep -f GradleDaemon 2>/dev/null | tr '\n' ' ')"
    if [ -n "${survivors// /}" ]; then
      echo "    ⚠️   Gradle daemon(s) still running: ${survivors% }"
      echo "        They outlived the cache they were using and will fail the next"
      echo "        build with an unreadable workspace. Stop them with:"
      echo "            kill ${survivors% }"
    fi
  fi
fi

# ── Cargo's shared caches ─────────────────────────────────────────────
# The registry index, the downloaded crates and their unpacked sources, and git
# dependencies' checkouts. `make clean` already took this repo's rust/target.
# A cargo build running elsewhere at the time loses sources from under it and
# fails; rerunning it downloads them again.
for cargo_cache in "$CARGO_DIR/registry" "$CARGO_DIR/git"; do
  [ -d "$cargo_cache" ] || continue
  if [ "$DRY_RUN" = "1" ]; then
    echo "    would remove $cargo_cache ($(du -sh "$cargo_cache" 2>/dev/null | cut -f1))"
  else
    rm -rf "$cargo_cache" || true
    echo "    🗑   $cargo_cache removed"
  fi
done

echo
if [ "$DRY_RUN" = "1" ]; then
  echo "✅  Dry run complete - nothing was removed."
else
  echo "✅  Shared caches cleared too. The next build of anything on this machine is cold."
fi
