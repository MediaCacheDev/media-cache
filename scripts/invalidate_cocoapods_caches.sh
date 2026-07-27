#!/usr/bin/env bash
#
# Invalidate CocoaPods' auto-mirror of our local spec repo and its download
# cache for CMediaCache + MediaCacheKit. Run UNCONDITIONALLY by the
# `build-xcframework` Makefile target — even when the xcframework itself is
# up-to-date — because the failure mode it prevents is orthogonal to whether
# we rebuilt this invocation.
#
# The bug in CocoaPods' file:// + :sha256 flow
# --------------------------------------------
# When a Podfile declares `source 'file://<path>'`, CocoaPods silently
# clones that spec repo into `~/.cocoapods/repos/<mangled-path>/` on the
# first `pod install` and **never refreshes it** on subsequent runs (since
# the version string — `1.0.0` — hasn't changed, there's no resolver churn
# to trigger a `git fetch`). The auto-mirror then serves the STALE podspec
# with the previous build's sha256; the downloader fetches the CURRENT zip
# from dist/, sha mismatches, `pod install` blows up with:
#
#   "Verification checksum was incorrect, expected <new>, got <old>"
#
# Likewise, `<cache-root>/Pods/Release/<name>/<ver>-<fp>/` keeps the
# EXTRACTED framework from the previous build. Even when the auto-mirror is
# in sync, a stale Release cache means `pod install` re-links the OLD
# xcframework (missing newly-added headers, etc.).
#
# Both caches are purely derived state — wiping them forces the next
# `pod install` to re-clone the spec repo from $SPEC_REPO_DIR and re-
# fetch + re-extract the freshly-zipped xcframework. This is the iOS
# analog of `./gradlew --refresh-dependencies` for the AAR workflow.
#
# Why run on EVERY `build-xcframework`, not just when we rebuilt?
# --------------------------------------------------------------
# A previous session may have rebuilt + repopulated the cache with sha_A,
# then a later session (with sources unchanged) marks the xcframework
# "up-to-date" and skips the rebuild. Between those two, anything that
# touches the spec repo or dist/ (manual git operations, a different
# branch's earlier build, a half-finished build that got ^C'd) can leave
# the cache pointing at sha_B while the spec says sha_A. Wiping on every
# invocation is the safe, cheap default — the mirror is just a git clone
# (~20ms) and the release cache is one directory per pod (~a few MB).
set -euo pipefail

COCOAPODS_LOCAL_REPO="${COCOAPODS_LOCAL_REPO:-$HOME/.cocoapods/repos/media-cache-local}"

# Where CocoaPods keeps its derived state. `CP_HOME_DIR` relocates both the
# spec-repo clones (`$CP_HOME_DIR/repos`) and the download cache
# (`$CP_HOME_DIR/cache`); some sandboxed dev environments set it. Clearing only
# the default locations there leaves the stale copies that this script exists to
# remove, and the next `pod install` re-links the previous xcframework — which
# surfaces as "no member named …" in a bridge file that plainly has it.
if [ -n "${CP_HOME_DIR:-}" ]; then
  REPOS_DIR="$CP_HOME_DIR/repos"
  CP_CACHE="$CP_HOME_DIR/cache/Pods"
else
  REPOS_DIR="$HOME/.cocoapods/repos"
  CP_CACHE="$HOME/Library/Caches/CocoaPods/Pods"
fi

# CocoaPods mangles a file:// spec-repo path by lowercasing it, stripping
# the leading slash, and replacing '/' with '-'. We compute it here rather
# than globbing so we only ever touch the mirror belonging to *this* spec
# repo.
MIRROR_NAME="$(printf '%s' "$COCOAPODS_LOCAL_REPO" \
  | sed 's:^/::; s:/:-:g' \
  | tr '[:upper:]' '[:lower:]')"
MIRROR_DIR="$REPOS_DIR/$MIRROR_NAME"

if [ -d "$MIRROR_DIR" ]; then
  rm -rf "$MIRROR_DIR"
  echo "🧹  Invalidated CocoaPods auto-mirror → $MIRROR_DIR"
fi

for pod in CMediaCache MediaCacheKit; do
  for sub in Release Specs/Release; do
    if [ -d "$CP_CACHE/$sub/$pod" ]; then
      rm -rf "$CP_CACHE/$sub/$pod"
    fi
  done
done
echo "🧹  Cleared CocoaPods Release cache for CMediaCache + MediaCacheKit"
