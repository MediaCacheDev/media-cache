#!/usr/bin/env bash
#
# Fails if a 64-bit native library isn't aligned for 16 KB pages.
#
# Google Play requires it of apps targeting Android 15+: every LOAD segment of
# every arm64-v8a and x86_64 .so must be aligned to 16 KB (0x4000) or more.
# 32-bit ABIs are exempt, since no 16 KB-page device runs them.
#
# Takes AARs, APKs, AABs and directories:
#
#   scripts/check_16kb_alignment.sh ~/.m2/repository/dev/mediacache/media-cache/1.0.0/media-cache-1.0.0.aar
#   scripts/check_16kb_alignment.sh examples/android/app/build/outputs/apk/release/app-release.apk
#
# Reads the ELF headers with $READELF if set, else llvm-readelf from the newest
# NDK in the Android SDK ($ANDROID_HOME, else ~/Library/Android/sdk), else a
# readelf on the PATH.
set -euo pipefail

if [ $# -eq 0 ]; then
  echo "usage: $0 <aar|apk|aab|dir>..." >&2
  exit 2
fi

find_readelf() {
  if [ -n "${READELF:-}" ]; then echo "$READELF"; return; fi
  local sdk="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-$HOME/Library/Android/sdk}}"
  local ndk
  ndk="$(ls -1 "$sdk/ndk" 2>/dev/null | sort -t. -k1,1n -k2,2n -k3,3n | tail -1)"
  if [ -n "$ndk" ]; then
    local found
    found="$(ls "$sdk/ndk/$ndk"/toolchains/llvm/prebuilt/*/bin/llvm-readelf 2>/dev/null | head -1)"
    if [ -n "$found" ]; then echo "$found"; return; fi
  fi
  command -v llvm-readelf || command -v readelf || true
}

READELF_BIN="$(find_readelf)"
if [ -z "$READELF_BIN" ]; then
  echo "❌ no llvm-readelf or readelf found (install an NDK, or set READELF)" >&2
  exit 2
fi

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

failed=0

# $1: the .so, $2: how to name it in the report.
check_so() {
  local min="" a
  for a in $("$READELF_BIN" -lW "$1" | awk '$1 == "LOAD" { print $NF }'); do
    if [ -z "$min" ] || [ $((a)) -lt $((min)) ]; then min="$a"; fi
  done
  if [ -z "$min" ]; then
    echo "❌ $2: no LOAD segments - not a shared library?"
    failed=1
  elif [ $((min)) -lt 16384 ]; then
    echo "❌ $2: aligned to $min, needs 0x4000 (16 KB)"
    failed=1
  else
    echo "✅ $2: $min"
  fi
}

for input in "$@"; do
  if [ -d "$input" ]; then
    root="$input"
  elif [ -f "$input" ]; then
    root="$work/$(basename "$input")"
    mkdir -p "$root"
    unzip -q -o "$input" '*.so' -d "$root" 2>/dev/null || true
  else
    echo "❌ $input: not found"
    failed=1
    continue
  fi

  libs="$(find "$root" -name '*.so' \( -path '*/arm64-v8a/*' -o -path '*/x86_64/*' \) | sort)"
  if [ -z "$libs" ]; then
    echo "❌ $input: no arm64-v8a or x86_64 libraries"
    failed=1
    continue
  fi

  echo "$input"
  while IFS= read -r so; do
    check_so "$so" "  ${so#"$root"/}"
  done <<<"$libs"
done

exit "$failed"
