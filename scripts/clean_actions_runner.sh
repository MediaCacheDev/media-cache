#!/usr/bin/env bash
#
# `make clean-actions-runner`: the disk a self-hosted GitHub Actions runner
# accumulates, which nothing else on this machine prunes.
#
# A hosted runner is thrown away after every job. A self-hosted one is not, so
# everything a job leaves behind stays until someone deletes it, and the pile is
# not small - an Android/iOS e2e run here leaves node_modules, Pods, Gradle
# intermediates and a Flutter SDK behind, several gigabytes per repo:
#
#   _work/<repo>/<repo>   the job workspace: the checkout and everything the
#                         build wrote into it. actions/checkout recreates it.
#   _work/_actions        the actions each workflow uses, re-downloaded per run.
#   _work/_temp           per-job scratch, already dead when the job ends.
#   _work/_tool           the hosted-tool cache - Flutter, Node - that
#                         setup-flutter and setup-node populate and reuse.
#   _diag                 a listener and worker log per job, kept forever.
#   actions-runner-*.tar.gz  the installer, still sitting there extracted.
#
# All of it is reproducible, but not at the same price, so the tool cache is
# opt-in (`--tools`): dropping it costs the next Flutter job a multi-minute
# re-download, where dropping a workspace costs it a clone.
#
#   scripts/clean_actions_runner.sh              # workspaces, logs, installer
#   scripts/clean_actions_runner.sh --tools      # ...and the hosted-tool cache
#   scripts/clean_actions_runner.sh --all        # both
#   scripts/clean_actions_runner.sh --dry-run    # print what would go
#   scripts/clean_actions_runner.sh --yes        # do not ask
#
# What it will not touch, because the runner cannot be re-registered without it
# and no build can produce it again: .runner and .credentials* (this machine's
# registration with GitHub), and bin/ externals/ svc.sh (the runner itself).
#
# Nor does it touch the caches the runner shares with local development -
# ~/.gradle, ~/.m2, ~/.pub-cache, CocoaPods, Xcode DerivedData. The runner
# executes as this user, so those are the same directories you build into by
# hand, and they are `make clean-all`'s to clear, not this script's.
set -euo pipefail

RUNNER_DIR="${MC_ACTIONS_RUNNER:-$HOME/code/actions-runner}"
ASSUME_YES=0
DRY_RUN=0
WITH_TOOLS=0

while [ "$#" -gt 0 ]; do
  case "$1" in
    --yes|-y)     ASSUME_YES=1 ;;
    --dry-run|-n) DRY_RUN=1 ;;
    --tools)      WITH_TOOLS=1 ;;
    --all)        WITH_TOOLS=1 ;;
    --runner)     shift; RUNNER_DIR="${1:-}" ;;
    --runner=*)   RUNNER_DIR="${1#--runner=}" ;;
    -h|--help) sed -n '2,/^set -euo pipefail$/p' "$0" | sed -E 's/^# ?//' | sed '$d'; exit 0 ;;
    *) echo "unknown flag: $1" >&2; exit 2 ;;
  esac
  shift
done

# Refuse to guess. Everything below is `rm -rf` against a path that came from an
# environment variable or a flag, so it has to look like a runner first: the
# scripts the installer lays down, and the directory it works in.
if [ ! -d "$RUNNER_DIR" ]; then
  echo "❌  No runner at $RUNNER_DIR" >&2
  echo "    Point at one with --runner PATH or MC_ACTIONS_RUNNER=PATH." >&2
  exit 1
fi
RUNNER_DIR="$(cd "$RUNNER_DIR" && pwd)"
if [ ! -f "$RUNNER_DIR/config.sh" ] || [ ! -f "$RUNNER_DIR/run.sh" ]; then
  echo "❌  $RUNNER_DIR does not look like an actions runner" >&2
  echo "    (no config.sh / run.sh). Refusing to delete anything inside it." >&2
  exit 1
fi

# A worker process means a job is running right now, and its workspace is the
# first thing this script deletes. The listener may keep running: it holds
# nothing under _work while idle, and it picks the next job up regardless.
if pgrep -f "Runner.Worker" >/dev/null 2>&1; then
  echo "❌  A job is running on this runner (Runner.Worker is up)." >&2
  echo "    Deleting its workspace mid-job would fail the run. Wait for it to finish." >&2
  exit 1
fi

size_of() {
  [ -e "$1" ] || { echo "absent"; return; }
  du -sh "$1" 2>/dev/null | cut -f1 | tr -d ' ' || echo "?"
}

# Anything in _work that is not one of the runner's own underscore-prefixed
# directories is a repo workspace.
workspaces=()
if [ -d "$RUNNER_DIR/_work" ]; then
  while IFS= read -r dir; do
    [ -n "$dir" ] || continue
    case "$(basename "$dir")" in _*) continue ;; esac
    workspaces+=("$dir")
  done < <(find "$RUNNER_DIR/_work" -mindepth 1 -maxdepth 1 -type d 2>/dev/null)
fi

installers=()
while IFS= read -r f; do
  [ -n "$f" ] || continue
  installers+=("$f")
done < <(find "$RUNNER_DIR" -maxdepth 1 -name 'actions-runner-*.tar.gz' 2>/dev/null)

if [ "$ASSUME_YES" = "0" ] && [ "$DRY_RUN" = "0" ]; then
  if [ -t 1 ]; then printf "    measuring the runner...\r"; fi
  work_size="$(size_of "$RUNNER_DIR/_work")"
  tool_size="$(size_of "$RUNNER_DIR/_work/_tool")"
  if [ -t 1 ]; then printf "                          \r"; fi

  echo "⚠️   About to clear cached state from the self-hosted runner at"
  echo "    $RUNNER_DIR (_work is $work_size in total):"
  if [ "${#workspaces[@]}" -eq 0 ]; then
    echo "      • no repo workspaces present"
  else
    for w in "${workspaces[@]}"; do
      echo "      • workspace $(basename "$w") ($(size_of "$w")) - re-cloned on the next run"
    done
  fi
  echo "      • _actions, _temp, and job logs in _diag older than 7 days"
  [ "${#installers[@]}" -eq 0 ] || echo "      • the extracted installer tarball(s)"
  if [ "$WITH_TOOLS" = "1" ]; then
    echo "      • the hosted-tool cache, _work/_tool ($tool_size) - the next"
    echo "        Flutter or Node job re-downloads its SDK"
  else
    echo ""
    echo "    Keeping the hosted-tool cache ($tool_size). Add --tools to drop that too."
  fi
  echo ""
  echo "    Registration, the runner binaries, and the caches shared with local"
  echo "    development (~/.gradle, ~/.pub-cache, DerivedData) are left alone."
  printf "    Continue? [y/N] "
  read -r reply
  case "$reply" in
    y|Y|yes|YES) ;;
    *) echo "    Nothing removed."; exit 0 ;;
  esac
  echo
fi

remove() {
  local path="$1" label="$2"
  [ -e "$path" ] || return 0
  if [ "$DRY_RUN" = "1" ]; then
    echo "    would remove $label ($(size_of "$path"))"
  else
    rm -rf "$path" || true
    echo "    🗑   $label removed"
  fi
}

echo "🧹 Clearing runner state in $RUNNER_DIR..."

# ── Repo workspaces ───────────────────────────────────────────────────
# The whole workspace, not a hand-written list of build directories inside it:
# actions/checkout recreates it, and a list would go stale the first time a
# workflow wrote somewhere new. _PipelineMapping only records which workspace
# belongs to which pipeline, so it goes with them.
if [ "${#workspaces[@]}" -eq 0 ]; then
  echo "    no repo workspaces present"
else
  for w in "${workspaces[@]}"; do
    remove "$w" "workspace $(basename "$w")"
  done
  remove "$RUNNER_DIR/_work/_PipelineMapping" "pipeline mapping"
fi

# ── Per-job scratch and downloaded actions ────────────────────────────
remove "$RUNNER_DIR/_work/_temp" "_temp scratch"
remove "$RUNNER_DIR/_work/_actions" "downloaded actions"

# ── Job logs ──────────────────────────────────────────────────────────
# Kept for a week: these are the only record of why a run behaved oddly, and
# they are megabytes, not gigabytes.
if [ -d "$RUNNER_DIR/_diag" ]; then
  if [ "$DRY_RUN" = "1" ]; then
    stale="$(find "$RUNNER_DIR/_diag" -type f -mtime +7 2>/dev/null | wc -l | tr -d ' ')"
    echo "    would remove $stale job log(s) in _diag older than 7 days"
  else
    find "$RUNNER_DIR/_diag" -type f -mtime +7 -delete 2>/dev/null || true
    echo "    🗑   job logs older than 7 days removed"
  fi
fi

# ── The installer we already unpacked ─────────────────────────────────
for f in "${installers[@]:-}"; do
  [ -n "$f" ] || continue
  remove "$f" "installer $(basename "$f")"
done

# ── The hosted-tool cache, on request ─────────────────────────────────
if [ "$WITH_TOOLS" = "1" ]; then
  remove "$RUNNER_DIR/_work/_tool" "hosted-tool cache"
fi

echo
if [ "$DRY_RUN" = "1" ]; then
  echo "✅  Dry run complete - nothing was removed."
else
  echo "✅  Runner cleared. Free space now: $(df -h / | awk 'NR==2 {print $4}')"
  [ "$WITH_TOOLS" = "1" ] || echo "    The hosted-tool cache is still there; --tools drops it."
fi
