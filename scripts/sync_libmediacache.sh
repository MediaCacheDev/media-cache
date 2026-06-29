#!/usr/bin/env bash
#
# Sync the canonical libmediacache/ C++ source to all target locations.
#
# Canonical source:  libmediacache/   (repo root)
# Targets:
#   MediaCacheKit/libmediacache/           – iOS SDK (full copy: src + headers)
#
# Android does NOT need a copy — mediacache-android/CMakeLists.txt references
# ../libmediacache directly.
#
# Flutter / React Native / Capacitor do NOT need a copy — their .mm bridges
# now consume CMediaCache.xcframework's public Headers/ directly via
# `#include <CMediaCache/mediacache/X.h>` framework-qualified paths.
#
# Usage:
#   ./scripts/sync_libmediacache.sh            # sync from canonical → targets
#   ./scripts/sync_libmediacache.sh --check    # dry-run, exit 1 if out of sync
#   ./scripts/sync_libmediacache.sh --reverse  # sync from MediaCacheKit → canonical

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
CANONICAL="$REPO_ROOT/libmediacache"

# Full targets get both src/ and include/mediacache/
FULL_TARGETS=(
  "$REPO_ROOT/MediaCacheKit/libmediacache"
)

# Header-only targets get just include/mediacache/
HEADER_TARGETS=()

# Extra files to sync (src → dest pairs)
EXTRA_SYNCS=()

TARGETS=("${FULL_TARGETS[@]}")

check_mode=false
reverse_mode=false

for arg in "$@"; do
  case "$arg" in
    --check)   check_mode=true ;;
    --reverse) reverse_mode=true ;;
    -h|--help)
      echo "Usage: $0 [--check|--reverse]"
      echo "  (default)   Copy libmediacache/ → all targets"
      echo "  --check     Dry-run; exit 1 if any target is out of sync"
      echo "  --reverse   Copy MediaCacheKit/libmediacache/ → canonical"
      exit 0
      ;;
    *) echo "Unknown option: $arg"; exit 1 ;;
  esac
done

if [ "$reverse_mode" = true ]; then
  src="${TARGETS[0]}"
  echo "Reverse sync: $src → $CANONICAL"
  rsync -a --delete "$src/src/" "$CANONICAL/src/"
  rsync -a --delete "$src/include/" "$CANONICAL/include/"
  echo "✓ Canonical libmediacache updated from MediaCacheKit"
  exit 0
fi

out_of_sync=false

sync_dir_to_targets() {
  local subdir="$1"
  shift
  local targets=("$@")
  local src_dir="$CANONICAL/$subdir"

  if [ ! -d "$src_dir" ]; then
    echo "WARNING: $src_dir does not exist, skipping"
    return
  fi

  for target in "${targets[@]}"; do
    local tgt_dir="$target/$subdir"
    mkdir -p "$tgt_dir"

    for src_file in "$src_dir"/*; do
      [ -f "$src_file" ] || continue

      local fname
      fname="$(basename "$src_file")"
      local tgt_file="$tgt_dir/$fname"

      if [ "$check_mode" = true ]; then
        if [ ! -f "$tgt_file" ] || ! diff -q "$src_file" "$tgt_file" >/dev/null 2>&1; then
          echo "OUT OF SYNC: $tgt_file"
          out_of_sync=true
        fi
      else
        if [ ! -f "$tgt_file" ] || ! diff -q "$src_file" "$tgt_file" >/dev/null 2>&1; then
          cp "$src_file" "$tgt_file"
          echo "  updated  $tgt_file"
        fi
      fi
    done
  done
}

sync_file() {
  local src="$1"
  local dst="$2"

  if [ ! -f "$src" ]; then
    echo "WARNING: $src does not exist, skipping"
    return
  fi

  mkdir -p "$(dirname "$dst")"

  if [ "$check_mode" = true ]; then
    if [ ! -f "$dst" ] || ! diff -q "$src" "$dst" >/dev/null 2>&1; then
      echo "OUT OF SYNC: $dst"
      out_of_sync=true
    fi
  else
    if [ ! -f "$dst" ] || ! diff -q "$src" "$dst" >/dev/null 2>&1; then
      cp "$src" "$dst"
      echo "  updated  $dst"
    fi
  fi
}

echo "Syncing libmediacache C++ sources..."
echo "  Canonical: $CANONICAL"
echo ""

if [ ${#HEADER_TARGETS[@]} -gt 0 ]; then
  ALL_TARGETS=("${FULL_TARGETS[@]}" "${HEADER_TARGETS[@]}")
else
  ALL_TARGETS=("${FULL_TARGETS[@]}")
fi

sync_dir_to_targets "src" "${FULL_TARGETS[@]}"
sync_dir_to_targets "include/mediacache" "${ALL_TARGETS[@]}"
# Vendored SQLite amalgamation — needed by the iOS source builds (SwiftPM +
# MediaCacheKit.podspec) so the bundled "sqlite" backend compiles in.
sync_dir_to_targets "third_party/sqlite3" "${FULL_TARGETS[@]}"

# Sync extra individual files
if [ ${#EXTRA_SYNCS[@]} -gt 0 ]; then
  i=0
  while [ $i -lt ${#EXTRA_SYNCS[@]} ]; do
    sync_file "${EXTRA_SYNCS[$i]}" "${EXTRA_SYNCS[$((i+1))]}"
    i=$((i + 2))
  done
fi

if [ "$check_mode" = true ]; then
  if [ "$out_of_sync" = true ]; then
    echo ""
    echo "FAIL: Some targets are out of sync. Run ./scripts/sync_libmediacache.sh to fix."
    exit 1
  else
    echo "All targets are in sync. ✓"
    exit 0
  fi
else
  echo ""
  echo "Done. All targets synced from canonical libmediacache/."
fi
