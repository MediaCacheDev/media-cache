#!/usr/bin/env bash
#
# Lifecycle controller for the local Verdaccio npm registry.
#
# Why we run a real registry locally
# ───────────────────────────────────
# The dev flow's whole point is "look identical to a public consumer's
# install path". Public consumers do `npm install media-cache` (by
# name); we want the same to work in our test apps. That requires a
# real registry - `npm install ./*.tgz` with a relative path is by-path,
# not by-name, and breaks the parity invariant.
#
# Verdaccio is the canonical local-npm-registry daemon - single Node.js
# process, ~20 MB resident, packages stored as gzipped tarballs in a
# config-directed directory, optional caching proxy for upstream
# packages (so `npm install react` still works out-of-the-box). It is
# the npm equivalent of `mavenLocal()` + the local CocoaPods spec repo
# already wired in this repo.
#
# Storage / config / state files
# ──────────────────────────────
#   tools/verdaccio.config.yaml            - committed config
#   .local-registries/verdaccio/storage/   - gitignored package storage
#   .local-registries/verdaccio/htpasswd   - gitignored (anon = OK)
#   .build-logs/verdaccio.pid              - pid of the running daemon
#   .build-logs/verdaccio.log              - daemon stdout/stderr
#
# Usage
# ─────
#   scripts/verdaccio_daemon.sh start     # boot if not running
#   scripts/verdaccio_daemon.sh stop      # kill the daemon
#   scripts/verdaccio_daemon.sh status    # exit 0 if running, 1 if not
#   scripts/verdaccio_daemon.sh ensure    # start if not running, no-op if running (used by publish_local_npm.sh)
#   scripts/verdaccio_daemon.sh token     # mint an auth token if the current one is not accepted
#   scripts/verdaccio_daemon.sh remint    # mint a fresh auth token unconditionally
#   scripts/verdaccio_daemon.sh logs      # tail .build-logs/verdaccio.log
#   scripts/verdaccio_daemon.sh restart   # stop + start
#
# Environment
# ───────────
#   VERDACCIO_PORT      Default 4873. Override if 4873 is taken.
#   VERDACCIO_BIN       Default `npx --yes verdaccio@8`. Override to a
#                       globally installed `verdaccio` if you have one
#                       (skip the npx download).

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PID_FILE="$REPO_ROOT/.build-logs/verdaccio.pid"
LOG_FILE="$REPO_ROOT/.build-logs/verdaccio.log"
CONFIG="$REPO_ROOT/tools/verdaccio.config.yaml"
STORAGE_DIR="$REPO_ROOT/.local-registries/verdaccio"
NPMRC_FILE="$STORAGE_DIR/.npmrc"

VERDACCIO_PORT="${VERDACCIO_PORT:-4873}"
# Pinned to a major rather than `@latest`. The registry is part of the test
# harness, and `@latest` means a Verdaccio release can change what the harness
# is under an otherwise untouched commit - which is how "requires Node >= 22"
# arrived mid-CI-run and took the rn and ionic suites down.
#
# 6 is the stable line: `latest` is 6.9.2, and 7, 8 and 9 exist only as
# `-next` prereleases that a bare major range will not match at all. 6.9.2 is
# also the release that needs Node 22, which every workflow reaching this
# script now installs.
VERDACCIO_BIN="${VERDACCIO_BIN:-npx --yes verdaccio@6}"
REGISTRY_URL="http://localhost:${VERDACCIO_PORT}"

# Default user created on first daemon start. All three fields are committed to
# source - this is local-only auth, no secrets at stake. We need *some* user to
# exist so npm has a token to send at all (it will not publish without one), and
# the token that user gets back is a real login, which is what the catch-all
# rules in tools/verdaccio.config.yaml require of anything that is not one of our
# own three packages.
VERDACCIO_USER="${VERDACCIO_USER:-mediacache-dev}"
VERDACCIO_PASS="${VERDACCIO_PASS:-local-only-dev-password}"
VERDACCIO_EMAIL="${VERDACCIO_EMAIL:-dev@local}"

mkdir -p "$REPO_ROOT/.build-logs" "$STORAGE_DIR/storage" "$STORAGE_DIR/plugins"
# Empty htpasswd → anon publishes allowed (see config).
[ -f "$STORAGE_DIR/htpasswd" ] || touch "$STORAGE_DIR/htpasswd"

# ── Helpers ──────────────────────────────────────────────────────────

is_running() {
  if [ -f "$PID_FILE" ]; then
    local pid; pid="$(cat "$PID_FILE")"
    if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
      return 0
    fi
    rm -f "$PID_FILE"
  fi
  return 1
}

is_listening() {
  curl -sf -o /dev/null --max-time 2 "$REGISTRY_URL/-/ping" 2>/dev/null
}

start_daemon() {
  if is_running; then
    echo "✅  Verdaccio already running (pid $(cat "$PID_FILE"), $REGISTRY_URL)"
    return 0
  fi

  if is_listening; then
    echo "⚠️   Something is already listening on port $VERDACCIO_PORT but we don't have a PID file." >&2
    echo "    Either stop that process or set VERDACCIO_PORT=<other>." >&2
    return 1
  fi

  echo "🚀  Starting Verdaccio on $REGISTRY_URL..."
  # `nohup ... &` is enough on macOS - nohup ignores SIGHUP, the `&`
  # backgrounds the process. Linux + macOS portable. Earlier versions
  # of this script also wrapped with `setsid` to detach the process
  # group, but `setsid` is a Linux util-linux command that isn't on
  # macOS by default; relying on it broke `make verdaccio-start` on
  # vanilla macOS dev machines. The daemon survives the parent shell
  # exit fine without it.
  nohup $VERDACCIO_BIN \
    --config "$CONFIG" \
    --listen "$REGISTRY_URL" \
    > "$LOG_FILE" 2>&1 &
  local pid=$!
  echo "$pid" > "$PID_FILE"
  disown "$pid" 2>/dev/null || true

  # Poll for the registry to actually answer requests. Verdaccio first-run
  # downloads itself via npx, which can take 10–30 s on a cold cache.
  echo "⏳  Waiting for registry to answer (up to 60 s)..."
  local waited=0
  while [ "$waited" -lt 60 ]; do
    if is_listening; then
      echo "✅  Verdaccio ready (pid $pid, $REGISTRY_URL)"
      echo "    Logs: tail -f $LOG_FILE"
      ensure_auth_token
      return 0
    fi
    if ! kill -0 "$pid" 2>/dev/null; then
      echo "❌  Verdaccio process died during startup. Check the log:" >&2
      tail -20 "$LOG_FILE" >&2
      rm -f "$PID_FILE"
      return 1
    fi
    sleep 1
    waited=$((waited + 1))
  done
  # Dump the log here too, not just on the died-outright branch. `$pid` is npx's,
  # and npx can outlive the Verdaccio it spawned - so the same fatal error shows
  # up as a death on one machine and a 60-second silence on another. That is
  # exactly what happened across two CI legs of one run: identical Node-version
  # rejection, but only the leg that tripped the `kill -0` check said why.
  echo "❌  Verdaccio didn't start listening on $REGISTRY_URL within 60 s" >&2
  echo "    Last 20 lines of $LOG_FILE:" >&2
  tail -20 "$LOG_FILE" >&2 || true
  return 1
}

# Does $REGISTRY_URL still accept the token in $NPMRC_FILE?
#
# Presence is not validity. A Verdaccio token is AES-encrypted with the
# `secret` in `storage/.verdaccio-db.json`, so it stops being decodable the
# moment that secret is regenerated - which is what happens when the storage
# directory is recreated, and what left a token minted in April being refused
# in August. Nothing about the file says so.
#
# Two things make a stale token hard to spot, which is why this check exists
# rather than a comment claiming tokens last forever:
#
#   • `GET /-/whoami` answers 200 with an empty `{}` for a token it cannot
#     decode, not 401, so an HTTP status is no evidence at all.
#   • Verdaccio treats an undecodable token as *anonymous* rather than
#     rejecting it. Our own three packages grant anonymous publish and
#     unpublish, so writes to them keep working and the staleness stays
#     invisible; every other package requires `$authenticated`, and those fail
#     with `E401 Unable to authenticate, your authentication token seems to be
#     invalid`. A registry that hosts anything besides our packages therefore
#     breaks long before this flow notices.
#
# `npm whoami` is the check because it is the same code path a publish takes:
# it parses this `.npmrc`, matches the registry URL to the `_authToken` key,
# and asks the server who it is. A curl with a hand-extracted token would pass
# even when npm cannot match the key to the URL.
token_is_valid() {
  if [ ! -f "$NPMRC_FILE" ]; then
    return 1
  fi
  if ! grep -q '_authToken=' "$NPMRC_FILE" 2>/dev/null; then
    return 1
  fi

  local who
  who="$(NPM_CONFIG_USERCONFIG="$NPMRC_FILE" \
    npm whoami --registry "$REGISTRY_URL" 2>/dev/null || true)"
  [ -n "$who" ]
}

# Ensure $NPMRC_FILE holds a token this registry accepts, minting one if not.
# Pass `--force` to mint unconditionally.
#
# Why we need a token at all
# ──────────────────────────
# tools/verdaccio.config.yaml grants `$all` (anonymous) publish and unpublish
# on our three packages, but **npm itself refuses to send a publish request
# without a non-empty `_authToken` in `.npmrc`**. That is an `ENEEDAUTH` error
# before Verdaccio ever sees the request.
#
# Verdaccio supports anonymous publish in two ways:
#   1. Pre-populate `htpasswd` with a user, login via API, save token.
#   2. Use the `verdaccio-auth-anonymous` plugin (extra install).
#
# Option 1 needs zero extra deps and is what we do here. The "auth" is fake
# (local-only, password committed to source). It has since become load-bearing
# for a second reason: the catch-all package rules require `$authenticated`, so
# this token is also what lets you publish packages of your own here.
#
# Idempotent, and self-healing: a token the registry no longer accepts is
# replaced rather than trusted, so no flow needs a human to delete a file.
ensure_auth_token() {
  local force=0
  if [ "${1:-}" = "--force" ]; then
    force=1
  fi

  if [ "$force" -eq 0 ] && token_is_valid; then
    return 0
  fi

  if [ -f "$NPMRC_FILE" ] && [ "$force" -eq 0 ]; then
    echo "🔐  Verdaccio no longer accepts the saved token - re-minting..."
    echo "    (expected after the storage secret was regenerated; nothing to clean up by hand)"
  else
    echo "🔐  Provisioning Verdaccio auth token (one-time, anonymous-equivalent)..."
  fi

  # PUT /-/user/org.couchdb.user:<username> is npm's legacy login endpoint, and
  # it serves as both signup and login - but only if the request carries the
  # credentials as HTTP Basic auth. Without them Verdaccio reads the PUT as a
  # signup and answers an existing user with `{"error":"username is already
  # registered"}` and no token, which is precisely the case a re-mint needs:
  #
  #   • New user                    → {"ok":"user '<u>' created",             "token": "..."}
  #   • Existing user, right pass   → {"ok":"you are authenticated as '<u>'", "token": "..."}
  #   • Existing user, wrong pass   → {"error":"unauthorized access"}         (no token)
  #   • Existing user, no basic auth → {"error":"username is already registered"} (no token)
  #
  # The token it returns is Verdaccio's AES form, which has no expiry of its own
  # - unlike the JWT from the web UI's login route, which lasts an hour and would
  # put us right back here.
  #
  # `curl -s` without `-f` so we always get the body whatever the status: the
  # presence of a token is what tells us it worked. `</dev/null` because curl
  # prompts for a password on a malformed `-u`, and a prompt inside a `make` run
  # is a hang rather than an error.
  local body
  body=$(printf '{"name":"%s","password":"%s","email":"%s"}' \
    "$VERDACCIO_USER" "$VERDACCIO_PASS" "$VERDACCIO_EMAIL")

  local resp
  resp=$(curl -s -X PUT \
    "$REGISTRY_URL/-/user/org.couchdb.user:$VERDACCIO_USER" \
    -H "Content-Type: application/json" \
    -u "$VERDACCIO_USER:$VERDACCIO_PASS" \
    -d "$body" </dev/null 2>/dev/null || echo "")

  # Extract the token from the JSON response. Pure shell - no jq dep.
  local token
  token=$(echo "$resp" | sed -n 's/.*"token"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -1)

  if [ -z "$token" ]; then
    echo "⚠️   Could not provision Verdaccio auth token via API." >&2
    echo "    Server response: $resp" >&2
    case "$resp" in
      *unauthorized*)
        # The likeliest cause by far: htpasswd holds a $VERDACCIO_USER line whose
        # password is not $VERDACCIO_PASS, so neither login nor signup can win.
        echo "" >&2
        echo "    '$VERDACCIO_USER' exists in $STORAGE_DIR/htpasswd with a different" >&2
        echo "    password than this script uses. Either set VERDACCIO_PASS to match," >&2
        echo "    or drop that user's line from htpasswd and re-run to recreate it." >&2
        ;;
      *)
        echo "    Falling back to: \`npm adduser --registry $REGISTRY_URL\`" >&2
        echo "    (interactive - you'll be prompted for username/password/email)" >&2
        ;;
    esac
    return 1
  fi

  # Persist the token to a `.npmrc` under the storage dir. This file
  # is gitignored and gets wiped by `make clean-local-registries`.
  cat > "$NPMRC_FILE" <<EOF
# Auto-generated by scripts/verdaccio_daemon.sh on $(date -u +"%Y-%m-%d %H:%M:%S UTC").
# This auth token is local-only - the password is committed to that script on
# purpose. It satisfies npm's "must have an _authToken" pre-flight check, and it
# is a real login, which is what the \`\$authenticated\` catch-all rules in
# tools/verdaccio.config.yaml require for any package that is not one of ours.
#
# Regenerate with \`make verdaccio-token\` if it is ever refused - the token is
# tied to the storage secret and does not survive that being regenerated.
registry=$REGISTRY_URL/
//localhost:$VERDACCIO_PORT/:_authToken=$token
EOF

  # Verify the thing we just wrote, rather than assuming a 200 from the mint
  # means npm can use what came back. This catches an .npmrc whose registry key
  # does not match $REGISTRY_URL, which looks exactly like a bad token later on.
  if ! token_is_valid; then
    echo "❌  Minted a token that $REGISTRY_URL then refused." >&2
    echo "    Check that the user in $STORAGE_DIR/htpasswd still matches" >&2
    echo "    VERDACCIO_USER / VERDACCIO_PASS, then retry:" >&2
    echo "      make verdaccio-token" >&2
    return 1
  fi

  echo "    ✅ Token persisted to $NPMRC_FILE and accepted by $REGISTRY_URL"
  echo "    publish_local_npm.sh will inject this via \`npm publish --userconfig\`"
}

stop_daemon() {
  if ! is_running; then
    echo "ℹ️   Verdaccio not running (no PID file or stale process)"
    return 0
  fi

  local pid; pid="$(cat "$PID_FILE")"
  echo "🛑  Stopping Verdaccio (pid $pid)..."
  # Try the process group first (works if a Linux setsid wrapper was
  # in scope - kept for backwards compatibility), then fall back to
  # the lone pid (the macOS path; nohup-only daemon).
  kill -- "-$pid" 2>/dev/null || kill "$pid" 2>/dev/null || true

  # Wait up to 10s for clean shutdown.
  local waited=0
  while [ "$waited" -lt 10 ] && kill -0 "$pid" 2>/dev/null; do
    sleep 1
    waited=$((waited + 1))
  done

  if kill -0 "$pid" 2>/dev/null; then
    echo "    process did not exit cleanly, sending SIGKILL"
    kill -9 "$pid" 2>/dev/null || true
  fi

  rm -f "$PID_FILE"
  echo "✅  Verdaccio stopped"
}

# ── CLI ──────────────────────────────────────────────────────────────

cmd="${1:-status}"
case "$cmd" in
  start)
    start_daemon
    ;;
  stop)
    stop_daemon
    ;;
  ensure)
    # Used by publish_local_npm.sh as a pre-flight; idempotent.
    if is_running && is_listening; then
      echo "✅  Verdaccio already running ($REGISTRY_URL)"
      # Re-checked on every `ensure`, not just when the file is missing: the
      # token may have been minted against a storage secret that no longer
      # exists, and the publish is the thing that would find out.
      ensure_auth_token
    elif is_listening; then
      # A registry is answering but no PID file names it - someone started
      # Verdaccio by hand, or the pid file was cleaned away. `start` is right to
      # refuse this, but `ensure` only promises a working registry at this URL,
      # and there is one. Publishing into it is exactly what the caller wants.
      echo "✅  Verdaccio answering at $REGISTRY_URL (not started by us - \`stop\`/\`restart\` will not manage it)"
      ensure_auth_token
    else
      start_daemon
    fi
    ;;
  token)
    # Mint only if the current token is refused. Safe to run any time.
    if ! is_listening; then
      echo "❌  Nothing is answering at $REGISTRY_URL - start it first: make verdaccio-start" >&2
      exit 1
    fi
    if ensure_auth_token; then
      echo "✅  $REGISTRY_URL accepts the token in $NPMRC_FILE"
    else
      exit 1
    fi
    ;;
  remint)
    # Mint unconditionally. For when you want a fresh token regardless.
    if ! is_listening; then
      echo "❌  Nothing is answering at $REGISTRY_URL - start it first: make verdaccio-start" >&2
      exit 1
    fi
    ensure_auth_token --force
    ;;
  restart)
    stop_daemon
    start_daemon
    ;;
  status)
    if is_running && is_listening; then
      echo "✅  Verdaccio running (pid $(cat "$PID_FILE"), $REGISTRY_URL)"
      exit 0
    fi
    echo "ℹ️   Verdaccio not running"
    exit 1
    ;;
  logs)
    [ -f "$LOG_FILE" ] || { echo "no log file at $LOG_FILE" >&2; exit 1; }
    tail -n 200 -f "$LOG_FILE"
    ;;
  *)
    echo "Usage: $(basename "$0") {start|stop|ensure|token|remint|restart|status|logs}" >&2
    exit 2
    ;;
esac
