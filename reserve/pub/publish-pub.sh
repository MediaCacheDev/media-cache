#!/usr/bin/env bash
# Reserve the pub.dev package names by publishing minimal 0.0.1 placeholders.
#
# Names reserved:
#   media_cache, media_cache_video_player,
#   media_cache_video_player_android, media_cache_video_player_avfoundation
#
# These stubs are pure-Dart (no Flutter dep) so `dart pub publish` works without
# a Flutter install.
#
# Auth (either works):
#   • Interactive:  dart pub login            (opens a browser for Google OAuth)
#   • CI / scripted: provide a pub token, e.g.
#                    dart pub token add https://pub.dev --env-var PUB_TOKEN
#
# Verified publisher (recommended): create the publisher `mediacache.dev` on
# pub.dev first (Account → Create publisher → verify via Google Search Console
# for mediacache.dev). Publishing while you're a member of that publisher, or
# transferring afterward (package Admin tab → "Transfer to publisher"), ties all
# packages to the domain.
#
# Safety: DRY RUN by default (`--dry-run`). Set CONFIRM=1 to actually publish
# (irreversible: pub.dev versions can be retracted/discontinued but not deleted).
#
#   ./publish-pub.sh            # dry run for all four
#   CONFIRM=1 ./publish-pub.sh  # really publish
set -euo pipefail
cd "$(dirname "$0")"

PKGS=(
  media_cache
  media_cache_video_player
  media_cache_video_player_android
  media_cache_video_player_avfoundation
)
CONFIRM="${CONFIRM:-0}"

for p in "${PKGS[@]}"; do
  echo "── $p ─────────────────────────────────────────────"
  if [ "$CONFIRM" = "1" ]; then
    ( cd "$p" && dart pub publish --force )
    echo "✅  published $p 0.0.1"
  else
    ( cd "$p" && dart pub publish --dry-run )
    echo "ℹ️   dry run only - set CONFIRM=1 to publish $p 0.0.1"
  fi
  echo
done
