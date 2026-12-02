#!/usr/bin/env bash
#
# quiet-build.sh - run a build step with suppressed output.
#
# Usage: quiet-build.sh LABEL -- CMD [ARG...]
#
# Behaviour:
#   - Runs CMD, capturing all stdout+stderr to  .build-logs/<LABEL>.log
#   - Shows a single "→ <label> (log: …)" progress line up front.
#   - On success, shows a ✓ summary line plus any BUILD/passed/failed
#     one-liners from common build tools (Gradle, Flutter, Xcode, Maestro).
#   - On failure, dumps the last N lines of the log (default 200) indented
#     under a visible "FAILED" banner so errors are obvious, and exits
#     with the same non-zero code.
#
# Rationale: the default `make e2e-*` runs produced multi-MB log streams
# dominated by Gradle/CMake/pod chatter that drowns the actual failure
# signal. This helper restores a signal-to-noise ratio where the user sees
# per-step status + real errors, and can drill into the log file when
# needed (`tail -f .build-logs/<label>.log` while the build runs).

set -uo pipefail

if [ $# -lt 3 ] || [ "$2" != "--" ]; then
  echo "usage: $0 LABEL -- CMD [ARG...]" >&2
  exit 2
fi

label="$1"; shift
shift  # drop the "--" sentinel

# Find repo root by walking up from this script's location; fall back to PWD.
script_dir="$(cd "$(dirname "$0")" && pwd)"
repo_root="$(cd "$script_dir/.." && pwd)"
log_dir="$repo_root/.build-logs"
mkdir -p "$log_dir"
logfile="$log_dir/$label.log"

tail_lines="${QUIET_BUILD_TAIL_LINES:-200}"

# Output is captured on CI too: streamed, one xcodebuild alone is ~70k lines,
# which buries the test results. Nobody can `tail -f` on CI, so a long build
# prints a heartbeat line instead of going silent (indistinguishable from a
# hang), and the workflows upload .build-logs/ when a job fails, times out or
# is cancelled.
#
# QUIET_BUILD_VERBOSE=1 streams instead. QUIET_BUILD_HEARTBEAT=<seconds> sets
# the heartbeat interval (default 60 on CI, off locally; 0 turns it off).
verbose="${QUIET_BUILD_VERBOSE:-}"
[ "$verbose" = "0" ] && verbose=""
heartbeat="${QUIET_BUILD_HEARTBEAT:-$([ -n "${CI:-}" ] && echo 60 || echo 0)}"

indent() { sed 's/^/    /'; }

run_step() {
  if [ -n "$verbose" ]; then
    "$@" 2>&1 | tee "$logfile"
    return "${PIPESTATUS[0]}"
  fi
  if [ "$heartbeat" -le 0 ] 2>/dev/null || [ -z "$heartbeat" ]; then
    "$@" >"$logfile" 2>&1
    return
  fi
  "$@" >"$logfile" 2>&1 &
  local pid=$! waited=0
  while kill -0 "$pid" 2>/dev/null; do
    sleep 1
    waited=$((waited + 1))
    if [ $((waited % heartbeat)) -eq 0 ]; then
      echo "    … $label still running (${waited}s, $(wc -l <"$logfile" | tr -d ' ') log lines)"
    fi
  done
  wait "$pid"
}

if [ -n "$verbose" ]; then
  echo "  → $label (streaming; also at .build-logs/$label.log)"
else
  echo "  → $label (log: .build-logs/$label.log)"
fi
start_ts=$(date +%s 2>/dev/null || echo 0)

if run_step "$@"; then
  end_ts=$(date +%s 2>/dev/null || echo 0)
  dur=$((end_ts - start_ts))
  # Surface the useful one-liners that build tools print at the end.
  # Grep patterns matched: Gradle, Flutter, Xcode, Maestro summaries.
  # Only worth extracting when the output was hidden; streaming already showed it.
  summary=$(
    [ -n "$verbose" ] || grep -E \
      '^BUILD SUCCESSFUL|^BUILD FAILED|^[0-9]+ actionable tasks|^All tests passed|^[0-9]+ passed|tests? passed|tests? failed|^\*\* BUILD |^\*\* TEST |tests? total|Test Suites:|^\[Passed\]|^\[Failed\]' \
      "$logfile" 2>/dev/null | tail -3 || true
  )
  if [ -n "$summary" ]; then
    echo "$summary" | indent
  fi
  if [ "$dur" -gt 0 ]; then
    echo "    ✓ $label (${dur}s)"
  else
    echo "    ✓ $label"
  fi
  exit 0
else
  ec=$?
  end_ts=$(date +%s 2>/dev/null || echo 0)
  dur=$((end_ts - start_ts))
  echo ""
  echo "    ══════════════════════════════════════════════════════════"
  echo "    ✗ $label FAILED (exit=$ec, ${dur}s)"
  # Nothing to replay when it was already on screen.
  if [ -z "$verbose" ]; then
    echo "    ──── last $tail_lines lines of .build-logs/$label.log ────"
    tail -n "$tail_lines" "$logfile" | indent
  fi
  echo "    ══════════════════════════════════════════════════════════"
  echo "    (full log: $logfile)"
  exit $ec
fi
