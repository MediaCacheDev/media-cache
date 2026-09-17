#!/usr/bin/env bash
# Reserve the npm package names by publishing minimal 0.0.1 placeholders.
#
# Names reserved:
#   media-cache, media-cache-react-native, media-cache-capacitor
#
# Auth (either works):
#   • Interactive:  npm login            (will prompt for the 2FA OTP)
#   • CI / scripted: export an automation token, e.g.
#                    export NPM_TOKEN=npm_xxx
#                    (classic "Automation" tokens bypass the interactive OTP)
#
# Safety: DRY RUN by default - prints exactly what `npm publish` would send.
# Set CONFIRM=1 to actually publish (irreversible: a published name+version
# cannot be truly deleted or re-registered).
#
#   ./publish-npm.sh            # dry run for all three
#   CONFIRM=1 ./publish-npm.sh  # really publish
set -euo pipefail
cd "$(dirname "$0")"

PKGS=(media-cache media-cache-react-native media-cache-capacitor)
CONFIRM="${CONFIRM:-0}"

# If a token is provided, wire it into a scoped .npmrc for this process only.
if [ -n "${NPM_TOKEN:-}" ]; then
  export npm_config_userconfig="$(mktemp)"
  echo "//registry.npmjs.org/:_authToken=${NPM_TOKEN}" > "$npm_config_userconfig"
  trap 'rm -f "$npm_config_userconfig"' EXIT
fi

echo "🔎  npm identity: $(npm whoami 2>/dev/null || echo '(not logged in - run `npm login` or set NPM_TOKEN)')"
echo

for p in "${PKGS[@]}"; do
  echo "── $p ─────────────────────────────────────────────"
  if [ "$CONFIRM" = "1" ]; then
    ( cd "$p" && npm publish --access public )
    echo "✅  published $p@0.0.1"
  else
    ( cd "$p" && npm publish --access public --dry-run )
    echo "ℹ️   dry run only - set CONFIRM=1 to publish $p@0.0.1"
  fi
  echo
done
