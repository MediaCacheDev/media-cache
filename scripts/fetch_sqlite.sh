#!/usr/bin/env bash
#
# Fetch the SQLite amalgamation for the *example* SQLite adapters in
# tester-plugins/ (sqlite_adapters_example.{h,cpp}).
#
# SQLite is deliberately NOT vendored in the repo and NOT bundled inside
# libmediacache — the cache core ships slim, and the "sqlite" backend is provided
# only as a copy-paste example a downstream app compiles itself (design §11.4).
# This script pulls a pinned, checksum-verified amalgamation into a git-ignored
# directory that each tester app's native build compiles alongside the example.
#
# Pinned release: SQLite 3.53.3 (amalgamation). Bump VERSION + the two SHA256s
# together when upgrading — get the new zip hash from the download page, and the
# extracted sqlite3.c hash with `shasum -a 256`.
#
# Usage:
#   ./scripts/fetch_sqlite.sh            # download + verify + extract
#   ./scripts/fetch_sqlite.sh --check    # exit 0 iff already present + verified
#   ./scripts/fetch_sqlite.sh --force    # re-download even if present
#
# Output (git-ignored):
#   tester-plugins/third_party/sqlite3/sqlite3.c
#   tester-plugins/third_party/sqlite3/sqlite3.h
#   tester-plugins/third_party/sqlite3/sqlite3ext.h

set -euo pipefail

VERSION="3530300"                 # 3.53.3
URL="https://www.sqlite.org/2026/sqlite-amalgamation-${VERSION}.zip"
ZIP_SHA256="646421e12aac110282ef8cc68f1a62d4bb15fc7b8f09da0b53e29ee690500431"
SQLITE3C_SHA256="87497ab605bedd0dbee27a209c1eeff8c89b229b13f921a7efdbb81a13f779fd"

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DEST="$REPO_ROOT/native/tester-plugins/third_party/sqlite3"

mode="fetch"
case "${1:-}" in
  --check) mode="check" ;;
  --force) mode="force" ;;
  "" ) ;;
  * ) echo "Unknown option: $1"; exit 1 ;;
esac

sha256_of() {
  if command -v shasum >/dev/null 2>&1; then shasum -a 256 "$1" | awk '{print $1}';
  else sha256sum "$1" | awk '{print $1}'; fi
}

verify_present() {
  [ -f "$DEST/sqlite3.c" ] && [ -f "$DEST/sqlite3.h" ] || return 1
  [ "$(sha256_of "$DEST/sqlite3.c")" = "$SQLITE3C_SHA256" ] || return 1
  return 0
}

if [ "$mode" = "check" ]; then
  if verify_present; then echo "✓ SQLite $VERSION present + verified at $DEST"; exit 0; fi
  echo "✗ SQLite amalgamation missing/outdated — run scripts/fetch_sqlite.sh"; exit 1
fi

if [ "$mode" != "force" ] && verify_present; then
  echo "✓ SQLite $VERSION already present at $DEST (use --force to re-download)"
  exit 0
fi

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

echo "⬇  Downloading $URL"
curl -fsSL -o "$tmp/sqlite.zip" "$URL"

got="$(sha256_of "$tmp/sqlite.zip")"
if [ "$got" != "$ZIP_SHA256" ]; then
  echo "❌ zip checksum mismatch!"
  echo "   expected: $ZIP_SHA256"
  echo "   got:      $got"
  exit 1
fi
echo "✓ zip checksum OK"

( cd "$tmp" && unzip -q sqlite.zip )
src="$tmp/sqlite-amalgamation-${VERSION}"

extracted="$(sha256_of "$src/sqlite3.c")"
if [ "$extracted" != "$SQLITE3C_SHA256" ]; then
  echo "❌ extracted sqlite3.c checksum mismatch!"
  echo "   expected: $SQLITE3C_SHA256"
  echo "   got:      $extracted"
  exit 1
fi

mkdir -p "$DEST"
cp "$src/sqlite3.c" "$src/sqlite3.h" "$src/sqlite3ext.h" "$DEST/"
echo "✓ SQLite $VERSION extracted → $DEST"
