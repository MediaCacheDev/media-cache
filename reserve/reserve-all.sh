#!/usr/bin/env bash
# Dry-run every package-name reservation and print the manual one-time steps.
# This never publishes anything — run the per-ecosystem scripts with CONFIRM=1
# to actually reserve. See ./README.md.
set -euo pipefail
cd "$(dirname "$0")"

echo "════════════════════════════════════════════════════════════════"
echo " MediaCache — package name reservation (DRY RUN)"
echo "════════════════════════════════════════════════════════════════"
echo

echo "▶ npm ──────────────────────────────────────────────────────────"
( ./npm/publish-npm.sh ) || echo "  (npm dry-run reported issues — see above)"
echo

echo "▶ pub.dev ──────────────────────────────────────────────────────"
( ./pub/publish-pub.sh ) || echo "  (pub dry-run reported issues — see above)"
echo

echo "▶ CocoaPods ────────────────────────────────────────────────────"
( ./cocoapods/publish-pods.sh ) || echo "  (pod lint reported issues — see above)"
echo

echo "▶ Maven Central ────────────────────────────────────────────────"
echo "  Manual, no dry-run. Verify the dev.mediacache namespace by DNS:"
echo "  → reserve/maven/README.md"
echo

echo "════════════════════════════════════════════════════════════════"
echo " Manual one-time steps still required:"
echo "   • Maven:     add DNS TXT for dev.mediacache namespace (Central Portal)"
echo "   • pub.dev:   create verified publisher 'mediacache.dev'"
echo "   • CocoaPods: pod trunk register dev@mediacache.dev 'MediaCache'"
echo "                + push git tag reserve-v0.0.1"
echo " Then re-run each script with CONFIRM=1 to publish."
echo "════════════════════════════════════════════════════════════════"
