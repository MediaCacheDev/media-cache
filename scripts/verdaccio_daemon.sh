#!/usr/bin/env bash
#
# Lifecycle controller for the local Verdaccio npm registry.
#
# Why we run a real registry locally
# ───────────────────────────────────
# The dev flow's whole point is "look identical to a public consumer's
# install path". Public consumers do `npm install media-cache` (by
# name); we want the same to work in our test apps. That requires a
# real registry — `npm install ./*.tgz` with a relative path is by-path,
# not by-name, and breaks the parity invariant.
#
# Verdaccio is the canonical local-npm-registry daemon — single Node.js
# process, ~20 MB resident, packages stored as gzipped tarballs in a
# config-directed directory, optional caching proxy for upstream
# packages (so `npm install react` still works out-of-the-box). It is
# the npm equivalent of `mavenLocal()` + the local CocoaPods spec repo
# already wired in this repo.
#
# Storage / config / state files
# ──────────────────────────────
#   tools/verdaccio.config.yaml            — committed config
#   .local-registries/verdaccio/storage/   — gitignored package storage
#   .local-registries/verdaccio/htpasswd   — gitignored (anon = OK)
#   .build-logs/verdaccio.pid              — pid of the running daemon
#   .build-logs/verdaccio.log              — daemon stdout/stderr
#
# Usage
# ─────
#   scripts/verdaccio_daemon.sh start     # boot if not running
#   scripts/verdaccio_daemon.sh stop      # kill the daemon
#   scripts/verdaccio_daemon.sh status    # exit 0 if running, 1 if not
#   scripts/verdaccio_daemon.sh ensure    # start if not running, no-op if running (used by publish_local_npm.sh)
#   scripts/verdaccio_daemon.sh logs      # tail .build-logs/verdaccio.log
#   scripts/verdaccio_daemon.sh restart   # stop + start
#
# Environment
# ───────────
#   VERDACCIO_PORT      Default 4873. Override if 4873 is taken.
#   VERDACCIO_BIN       Default `npx --yes verdaccio`. Override to a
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
VERDACCIO_BIN="${VERDACCIO_BIN:-npx --yes verdaccio@latest}"
REGISTRY_URL="http://localhost:${VERDACCIO_PORT}"

# Default user created on first daemon start. Both fields are committed
# to source — this is local-only auth, no secrets at stake. The bcrypt
# token Verdaccio mints in response is what actually authorises
# publish/unpublish; we just need *some* user to exist so npm doesn't
# 401 before sending the request.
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
  # `nohup ... &` is enough on macOS — nohup ignores SIGHUP, the `&`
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
  echo "❌  Verdaccio didn't start listening on $REGISTRY_URL within 60 s" >&2
  return 1
}

# Ensure a Verdaccio auth token exists for $REGISTRY_URL.
#
# Why we need this
# ────────────────
# Even though tools/verdaccio.config.yaml grants `$all` (anonymous)
# publish + unpublish on every package, **npm itself refuses to send a
# publish request without a non-empty `_authToken` in `.npmrc` first**.
# That's an `ENEEDAUTH` error before Verdaccio ever sees the request.
#
# Verdaccio supports anonymous publish in two ways:
#   1. Pre-populate `htpasswd` with a user, login via API, save token.
#   2. Use the `verdaccio-auth-anonymous` plugin (extra install).
#
# Option 1 needs zero extra deps and is what we do here. The "auth"
# is fake (local-only, password committed to source); the token just
# satisfies npm's pre-flight check. Verdaccio is configured with
# `unpublish: $all` so the token-bearer can also unpublish, which is
# what enables the same-version-republish flow in publish_local_npm.sh.
#
# Idempotent — re-running this against an already-set-up Verdaccio
# is a no-op (the create-user API returns 409 Conflict, the existing
# token in $NPMRC_FILE stays valid).
ensure_auth_token() {
  # If we already have an .npmrc with a token, trust it. The token
  # remains valid for the lifetime of the Verdaccio storage dir;
  # `make clean-local-registries` wipes both together.
  if [ -f "$NPMRC_FILE" ] && grep -q '_authToken=' "$NPMRC_FILE" 2>/dev/null; then
    return 0
  fi

  echo "🔐  Provisioning Verdaccio auth token (one-time, anonymous-equivalent)..."

  # PUT /-/user/org.couchdb.user:<username> works for BOTH create and
  # login on Verdaccio:
  #   • New user      → 201 Created   + {"token": "...", ...}
  #   • Existing user → 200 OK        + {"token": "...", ...}     (password matches)
  #   • Wrong password → 401 Unauthorized
  # We use `curl -s` (no -f) so we always get the body regardless of
  # status — the token presence in the JSON tells us if it worked.
  local body
  body=$(printf '{"name":"%s","password":"%s","email":"%s"}' \
    "$VERDACCIO_USER" "$VERDACCIO_PASS" "$VERDACCIO_EMAIL")

  local resp
  resp=$(curl -s -X PUT \
    "$REGISTRY_URL/-/user/org.couchdb.user:$VERDACCIO_USER" \
    -H "Content-Type: application/json" \
    -d "$body" 2>/dev/null || echo "")

  # Extract the token from the JSON response. Pure shell — no jq dep.
  local token
  token=$(echo "$resp" | sed -n 's/.*"token"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -1)

  if [ -z "$token" ]; then
    echo "⚠️   Could not provision Verdaccio auth token via API." >&2
    echo "    Server response: $resp" >&2
    echo "    Falling back to: \`npm adduser --registry $REGISTRY_URL\`" >&2
    echo "    (interactive — you'll be prompted for username/password/email)" >&2
    return 1
  fi

  # Persist the token to a `.npmrc` under the storage dir. This file
  # is gitignored and gets wiped by `make clean-local-registries`.
  cat > "$NPMRC_FILE" <<EOF
# Auto-generated by scripts/verdaccio_daemon.sh on $(date -u +"%Y-%m-%d %H:%M:%S UTC").
# This auth token is local-only — Verdaccio binds to localhost and the
# password is intentionally committed to the script. The token just
# satisfies npm's "must have an _authToken" pre-flight check; the
# actual ACL is governed by tools/verdaccio.config.yaml's \`\$all\` grants.
registry=$REGISTRY_URL/
//localhost:$VERDACCIO_PORT/:_authToken=$token
EOF

  echo "    ✅ Token persisted to $NPMRC_FILE"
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
  # in scope — kept for backwards compatibility), then fall back to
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
      # Daemon may have been booted by an earlier version of this
      # script that didn't provision a token; re-check on every
      # `ensure` so the .npmrc always exists before a publish runs.
      ensure_auth_token
    else
      start_daemon
    fi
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
    echo "Usage: $(basename "$0") {start|stop|ensure|restart|status|logs}" >&2
    exit 2
    ;;
esac
