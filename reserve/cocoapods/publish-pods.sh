#!/usr/bin/env bash
# Reserve the CocoaPods trunk names by pushing minimal 0.0.1 podspecs.
#
# Names reserved:
#   CMediaCache, MediaCacheKit, media-cache-react-native,
#   MediaCacheCapacitor, media_cache
#
# One-time auth (email-confirmed, ties trunk ownership to this address):
#   pod trunk register dev@mediacache.dev 'MediaCache' --description='reserve'
#   # then click the link in the confirmation email
#   pod trunk me        # verify you're registered
#
# PREREQUISITE — the podspecs source from a git tag that must exist & be
# fetchable at push time (CocoaPods clones it during lint):
#   git tag reserve-v0.0.1 && git push origin reserve-v0.0.1
#
# If the repo is not yet at MediaCacheDev, point at the current remote:
#   export MC_GIT_URL=https://github.com/MediaCacheDev/media-cache.git
# Override the tag if you used a different one:
#   export MC_TAG=reserve-v0.0.1
#
# Safety: DRY RUN by default (`pod spec lint --quick`, no network/tag needed).
# Set CONFIRM=1 to actually `pod trunk push` (names are then claimed on trunk).
#
#   ./publish-pods.sh            # lint only
#   CONFIRM=1 ./publish-pods.sh  # really push
set -euo pipefail
cd "$(dirname "$0")"

SPECS=(
  CMediaCache.podspec
  MediaCacheKit.podspec
  media-cache-react-native.podspec
  MediaCacheCapacitor.podspec
  media_cache.podspec
)
CONFIRM="${CONFIRM:-0}"

if [ "$CONFIRM" = "1" ]; then
  echo "🔎  trunk identity:"
  pod trunk me 2>/dev/null || { echo "❌  not registered — run 'pod trunk register …' first"; exit 1; }
  echo
fi

for spec in "${SPECS[@]}"; do
  echo "── $spec ──────────────────────────────────────────"
  if [ "$CONFIRM" = "1" ]; then
    pod trunk push "$spec" --allow-warnings --synchronous
    echo "✅  pushed $spec"
  else
    pod spec lint "$spec" --allow-warnings --quick
    echo "ℹ️   lint only — set CONFIRM=1 (and push the git tag) to reserve $spec"
  fi
  echo
done
