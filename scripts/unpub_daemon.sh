#!/usr/bin/env bash
#
# Lifecycle controller for the local unpub Dart/Flutter pub registry.
#
# Why we run a real registry locally
# ───────────────────────────────────
# Same reason as Verdaccio for npm: public consumers add Flutter
# packages by name with `flutter pub add flutter_media_cache`; we want
# our test-app pubspecs to look identical. `path: ../...` references
# are by-path, not by-name, and break the parity invariant.
#
# `unpub` (https://pub.dev/packages/unpub) is the Dart equivalent of
# Verdaccio: a self-hosted private pub server speaking the same HTTP
# protocol as pub.dev. Single Dart process, low resource footprint.
#
# MongoDB is required (not a daemon WE manage)
# ────────────────────────────────────────────
# unpub stores **package metadata** in MongoDB and **package tarballs**
# on the filesystem. There is no built-in filesystem-only metadata
# store — the `--database` flag accepts a MongoDB URI only.
#
# One-time setup on macOS:
#
#     brew tap mongodb/brew
#     brew install mongodb-community
#     brew services start mongodb-community     # daemonised; survives reboot
#
# Once-only — and you can stop with `brew services stop mongodb-community`
# whenever you want to free the ~200 MB resident process. unpub_daemon.sh
# probes MongoDB before starting unpub and surfaces a clear error if it
# isn't reachable on localhost:27017.
#
# Why not just use path: refs in pubspecs? — That works (`dependency_overrides`
# is the standard Flutter monorepo pattern), but it doesn't simulate the
# public install path. unpub does. The cost is one persistent local
# MongoDB instance, which most Dart enterprise dev setups already have.
#
# Same-version republish
# ──────────────────────
# unpub follows the pub protocol's "versions are immutable" rule (matches
# pub.dev). To republish the same version locally — the dominant dev
# loop — `scripts/publish_local_pub.sh --force` (default ON) wipes that
# package's MongoDB document + tarball directory before publishing fresh.
# See that script for the wipe details. This script just runs unpub.
#
# Storage / config / state files
# ──────────────────────────────
#   .local-registries/unpub/                — gitignored tarball storage
#   MongoDB collection `dart_pub.packages`  — package metadata (in your local mongod)
#   .build-logs/unpub.pid                   — pid of the running daemon
#   .build-logs/unpub.log                   — daemon stdout/stderr
#
# Usage
# ─────
#   scripts/unpub_daemon.sh start       # boot if not running
#   scripts/unpub_daemon.sh stop        # kill the daemon
#   scripts/unpub_daemon.sh status      # exit 0 if running, 1 if not
#   scripts/unpub_daemon.sh ensure      # idempotent start (used by publish_local_pub.sh)
#   scripts/unpub_daemon.sh logs        # tail .build-logs/unpub.log
#   scripts/unpub_daemon.sh restart
#   scripts/unpub_daemon.sh check-mongo # verify MongoDB is reachable (used by ensure)
#
# Environment
# ───────────
#   UNPUB_PORT      Default 4000.
#   UNPUB_HOST      Default 0.0.0.0 (so device emulators can reach it
#                   if you ever need to install Flutter packages over
#                   the network — usually localhost is fine).
#   MONGO_URI       Default mongodb://localhost:27017/dart_pub.
#                   Override if your mongod listens elsewhere.

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PID_FILE="$REPO_ROOT/.build-logs/unpub.pid"
LOG_FILE="$REPO_ROOT/.build-logs/unpub.log"
STORAGE_DIR="$REPO_ROOT/.local-registries/unpub"

UNPUB_PORT="${UNPUB_PORT:-4000}"
UNPUB_HOST="${UNPUB_HOST:-0.0.0.0}"
MONGO_URI="${MONGO_URI:-mongodb://localhost:27017/dart_pub}"
REGISTRY_URL="http://localhost:${UNPUB_PORT}"

mkdir -p "$REPO_ROOT/.build-logs" "$STORAGE_DIR"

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
  # Drop `-f` (which makes curl exit non-zero on 4xx/5xx) and probe `/`
  # instead of `/api/packages`. The previous probe was a false-negative:
  # unpub returns 404 from `/api/packages` (it's a `GET /api/packages/<name>`
  # endpoint, not a list endpoint), and `-f` turned that perfectly-valid
  # "the server is up and answering HTTP" response into a failure.
  #
  # `curl -s` (no -f) exits 0 on ANY HTTP response and non-zero only on
  # connection-level errors (refused, timeout, DNS) — exactly the signal
  # we want for a "is the daemon listening?" check.
  curl -s -o /dev/null --max-time 2 "$REGISTRY_URL/" 2>/dev/null
}

# We don't run the bundled `unpub` binary directly any more — its
# default config calls `oauth2.googleapis.com/tokeninfo` to validate
# every upload's bearer token, which makes a fully-offline local
# registry impossible.
#
# Instead we run `tools/unpub_local/bin/unpub_local.dart` — a 30-line
# wrapper around the same `unpub.App` class that passes
# `overrideUploaderEmail`, short-circuiting the auth path. See
# `tools/unpub_local/pubspec.yaml` for the rationale and a pointer
# to the relevant unpub 2.1.0 source location.
#
# This function makes sure `dart` is on PATH and that the wrapper
# project's deps are resolved. It runs `dart pub get` once on first
# invocation; subsequent invocations are no-ops (pub stamps a
# `.dart_tool/package_config.json` that pub get sees as up-to-date).
UNPUB_LOCAL_DIR="$REPO_ROOT/tools/unpub_local"

ensure_unpub_local_ready() {
  if ! command -v dart >/dev/null 2>&1; then
    echo "❌  \`dart\` not found on PATH." >&2
    echo "" >&2
    echo "    Install Dart or Flutter (which bundles Dart):" >&2
    echo "      brew install --cask flutter   # macOS" >&2
    echo "      https://dart.dev/get-dart    # other platforms" >&2
    return 1
  fi

  if [ ! -f "$UNPUB_LOCAL_DIR/pubspec.yaml" ]; then
    echo "❌  $UNPUB_LOCAL_DIR/pubspec.yaml is missing." >&2
    echo "    Did you delete the tools/unpub_local/ directory?" >&2
    return 1
  fi

  if [ ! -f "$UNPUB_LOCAL_DIR/.dart_tool/package_config.json" ]; then
    echo "📦  Resolving tools/unpub_local/ dependencies (one-time)..."
    (cd "$UNPUB_LOCAL_DIR" && dart pub get) >> "$LOG_FILE" 2>&1 || {
      echo "❌  \`dart pub get\` failed in $UNPUB_LOCAL_DIR. Check $LOG_FILE." >&2
      return 1
    }
  fi
  return 0
}

# Probe MongoDB on the host:port encoded in MONGO_URI. We don't need
# mongosh for this — a TCP connect handshake is enough to know mongod
# is alive. MongoDB's wire protocol responds to a no-op handshake on
# the port even without auth; an HTTP probe (which curl will send by
# default) will get a "It looks like you are trying to access MongoDB
# over HTTP on the native driver port" 200 response, which is exactly
# what we want — alive AND speaking the right protocol.
mongo_probe() {
  # Extract host:port from MONGO_URI. URI shape: mongodb://host:port/db
  local hostport
  hostport="$(echo "$MONGO_URI" | sed -E 's|^mongodb://([^/]+)/.*$|\1|')"
  if [ -z "$hostport" ] || [ "$hostport" = "$MONGO_URI" ]; then
    hostport="localhost:27017"
  fi

  local host port
  host="${hostport%:*}"
  port="${hostport##*:}"
  [ "$host" = "$hostport" ] && host="localhost"
  [ -z "$port" ] && port="27017"

  # `nc -z` is portable and exits 0 iff the port is open. macOS ships
  # a BSD `nc`, Linux usually has either BSD or netcat-openbsd.
  if command -v nc >/dev/null 2>&1; then
    nc -z -w 2 "$host" "$port" 2>/dev/null
    return $?
  fi

  # Fallback: bash /dev/tcp (works on bash but not pure POSIX sh; this
  # script's shebang is bash, so we're fine).
  exec 3<>"/dev/tcp/$host/$port" 2>/dev/null && {
    exec 3>&-
    return 0
  }
  return 1
}

ensure_mongo_running() {
  if mongo_probe; then
    return 0
  fi

  echo "❌  MongoDB not reachable at $MONGO_URI" >&2
  echo "" >&2
  echo "    unpub stores package metadata in MongoDB. One-time setup on macOS:" >&2
  echo "" >&2
  echo "      brew tap mongodb/brew" >&2
  echo "      brew install mongodb-community" >&2
  echo "      brew services start mongodb-community" >&2
  echo "" >&2
  echo "    If MongoDB is installed but not running:" >&2
  echo "      brew services start mongodb-community" >&2
  echo "" >&2
  echo "    Verify status:  brew services list | grep mongo" >&2
  echo "" >&2
  echo "    To stop later:  brew services stop mongodb-community" >&2
  echo "" >&2
  echo "    Override the URI for non-default mongod:  export MONGO_URI=mongodb://...:27017/dart_pub" >&2
  return 1
}

start_daemon() {
  ensure_unpub_local_ready || return 1
  ensure_mongo_running     || return 1

  if is_running; then
    echo "✅  unpub already running (pid $(cat "$PID_FILE"), $REGISTRY_URL)"
    return 0
  fi

  if is_listening; then
    # An orphaned process (e.g. a Dart VM spawned by a previous
    # `pub global run unpub` run that outlived its wrapper script)
    # is still bound to $UNPUB_PORT but isn't tracked in our PID file.
    # `pub global run unpub` exec-chains through a shell wrapper at
    # ~/.pub-cache/bin/unpub → `dart pub global run unpub:unpub` → a
    # Dart VM child. When the wrapper is killed (our stop_daemon),
    # the Dart VM child can survive as a process under init.
    #
    # Auto-recover by killing anything bound to the port via lsof.
    # Safe because the daemon owns this port exclusively for our
    # workflow — there's no other reasonable user of localhost:4000
    # in this repo's context.
    echo "⚠️   Port $UNPUB_PORT is in use but we have no PID file."
    echo "    Likely an orphaned Dart VM from a previous run — clearing it..."
    if command -v lsof >/dev/null 2>&1; then
      local orphans
      orphans=$(lsof -ti :"$UNPUB_PORT" 2>/dev/null || true)
      if [ -n "$orphans" ]; then
        # `kill` first, give 2s to settle, then SIGKILL anything still alive.
        echo "$orphans" | xargs -n1 kill 2>/dev/null || true
        sleep 2
        orphans=$(lsof -ti :"$UNPUB_PORT" 2>/dev/null || true)
        if [ -n "$orphans" ]; then
          echo "$orphans" | xargs -n1 kill -9 2>/dev/null || true
          sleep 1
        fi
      fi
    fi
    if is_listening; then
      echo "❌  Could not free port $UNPUB_PORT. Stop the process manually:" >&2
      echo "      lsof -i :$UNPUB_PORT" >&2
      echo "    or set UNPUB_PORT=<other> for a different port." >&2
      return 1
    fi
    echo "    ✅ Port $UNPUB_PORT freed"
  fi

  echo "🚀  Starting unpub on $REGISTRY_URL..."
  echo "    MongoDB: $MONGO_URI"
  echo "    Tarball storage: $STORAGE_DIR"
  echo "    Auth: bypassed (overrideUploaderEmail = local-dev@unpub-local)"

  # Run our custom wrapper from tools/unpub_local/. We pin --packages-dir
  # to the absolute storage path (the wrapper exposes that flag, unlike
  # the upstream `bin/unpub.dart` which derives it from cwd). cwd is
  # set to the wrapper project so `dart run` resolves package_config
  # correctly without a hot-reload race.
  #
  # `nohup ... &` is enough — `setsid` isn't available on macOS by
  # default and isn't required to survive the parent shell exit
  # (nohup ignores SIGHUP). See verdaccio_daemon.sh for the same
  # rationale.
  (
    cd "$UNPUB_LOCAL_DIR"
    nohup dart run bin/unpub_local.dart \
      --port "$UNPUB_PORT" \
      --host "$UNPUB_HOST" \
      --database "$MONGO_URI" \
      --packages-dir "$STORAGE_DIR" \
      > "$LOG_FILE" 2>&1 &
    echo $! > "$PID_FILE"
    disown $! 2>/dev/null || true
  )
  local pid; pid="$(cat "$PID_FILE")"

  # Poll for readiness. First-ever run with a cold `.dart_tool/` cache
  # in tools/unpub_local/ has to JIT-compile a kernel snapshot, which
  # can take 15–25 s. Subsequent invocations reuse the snapshot and
  # come up in 1–2 s. Use a generous 60 s budget to swallow the cold
  # case without spurious timeouts.
  echo "⏳  Waiting for registry to answer (up to 60 s, first run is slower)..."
  local waited=0
  while [ "$waited" -lt 60 ]; do
    if is_listening; then
      echo "✅  unpub ready (pid $pid, $REGISTRY_URL)"
      echo "    Logs: tail -f $LOG_FILE"
      return 0
    fi
    if ! kill -0 "$pid" 2>/dev/null; then
      echo "❌  unpub process died during startup. Check the log:" >&2
      tail -20 "$LOG_FILE" >&2
      rm -f "$PID_FILE"
      return 1
    fi
    sleep 1
    waited=$((waited + 1))
  done
  echo "❌  unpub didn't start listening on $REGISTRY_URL within 60 s" >&2
  echo "    Tail of $LOG_FILE:" >&2
  tail -20 "$LOG_FILE" >&2 || true
  return 1
}

stop_daemon() {
  if ! is_running; then
    echo "ℹ️   unpub not running"
    return 0
  fi

  local pid; pid="$(cat "$PID_FILE")"
  echo "🛑  Stopping unpub (pid $pid)..."
  # Process-group kill if available, lone pid otherwise (macOS path).
  kill -- "-$pid" 2>/dev/null || kill "$pid" 2>/dev/null || true

  local waited=0
  while [ "$waited" -lt 10 ] && kill -0 "$pid" 2>/dev/null; do
    sleep 1
    waited=$((waited + 1))
  done

  if kill -0 "$pid" 2>/dev/null; then
    echo "    process did not exit cleanly, sending SIGKILL"
    kill -9 "$pid" 2>/dev/null || true
  fi

  # Belt-and-braces: also reap any orphaned Dart VM still bound to
  # $UNPUB_PORT. `pub global run unpub` exec-chains through a shell
  # wrapper, and on macOS the child Dart VM occasionally outlives its
  # wrapper parent — leaving a zombie process holding the port even
  # after we've "killed unpub". Without this, the next start_daemon
  # bails on the port-in-use pre-check.
  if command -v lsof >/dev/null 2>&1; then
    local orphans
    orphans=$(lsof -ti :"$UNPUB_PORT" 2>/dev/null || true)
    if [ -n "$orphans" ]; then
      echo "    🧹 Reaping orphaned process(es) still on port $UNPUB_PORT..."
      echo "$orphans" | xargs -n1 kill 2>/dev/null || true
      sleep 1
      orphans=$(lsof -ti :"$UNPUB_PORT" 2>/dev/null || true)
      if [ -n "$orphans" ]; then
        echo "$orphans" | xargs -n1 kill -9 2>/dev/null || true
      fi
    fi
  fi

  rm -f "$PID_FILE"
  echo "✅  unpub stopped"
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
    if is_running && is_listening; then
      ensure_mongo_running >/dev/null 2>&1 || {
        echo "⚠️   unpub is running but MongoDB is not reachable at $MONGO_URI" >&2
        echo "    unpub will fail on the next publish until MongoDB is back up." >&2
        ensure_mongo_running    # surface the brew instructions
        exit 1
      }
      echo "✅  unpub already running ($REGISTRY_URL)"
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
      echo "✅  unpub running (pid $(cat "$PID_FILE"), $REGISTRY_URL)"
      mongo_probe && echo "✅  MongoDB reachable ($MONGO_URI)" || echo "⚠️   MongoDB NOT reachable ($MONGO_URI) — publishes will fail"
      exit 0
    fi
    echo "ℹ️   unpub not running"
    mongo_probe && echo "✅  MongoDB reachable ($MONGO_URI)" || echo "ℹ️   MongoDB not reachable ($MONGO_URI)"
    exit 1
    ;;
  check-mongo)
    if mongo_probe; then
      echo "✅  MongoDB reachable at $MONGO_URI"
      exit 0
    fi
    ensure_mongo_running    # prints the brew instructions
    exit 1
    ;;
  logs)
    [ -f "$LOG_FILE" ] || { echo "no log file at $LOG_FILE" >&2; exit 1; }
    tail -n 200 -f "$LOG_FILE"
    ;;
  *)
    echo "Usage: $(basename "$0") {start|stop|ensure|restart|status|check-mongo|logs}" >&2
    exit 2
    ;;
esac
