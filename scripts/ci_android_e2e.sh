#!/usr/bin/env bash
#
# ci_android_e2e.sh — run one Android e2e suite against an already-booted
# emulator, and take everything off the device that a post-mortem needs.
#
# Usage: ci_android_e2e.sh <native|rn|flutter|ionic>
#
# Why this is a script and not a `script:` block in the workflow:
# reactivecircus/android-emulator-runner runs *each line* of its `script` input
# through a separate `sh -c`. So a multi-line `if` is a syntax error ("end of
# file unexpected (expecting \"fi\")"), and a variable assigned on one line is
# gone by the next — which silently cost us both the failure capture and the
# suite's real exit code. One line, one process, no surprises.
#
# The capture has to happen here rather than in a later workflow step: the
# action kills the emulator as soon as this returns, so by the time a `Collect
# logs` step runs there is no device left to ask for a screenshot.

set -uo pipefail

suite="${1:-}"
case "$suite" in
  native | rn | flutter | ionic) ;;
  *)
    echo "usage: $0 <native|rn|flutter|ionic>" >&2
    exit 2
    ;;
esac

mkdir -p ci-failure

# Suppress the "X isn't responding" dialogs. This is not cosmetic: on a
# software-rendered emulator sharing four vCPUs, Play services and SystemUI miss
# their deadlines constantly (`ANR in com.android.systemui`, `ANR in
# com.google.android.gms`), and each ANR puts a modal system dialog over
# whatever is in front. Maestro's screenshot caught it exactly — the Ionic app
# had rendered its Test Runner page correctly, with "System UI isn't responding"
# on top of it, and all 41 flows failed on `"Test Runner" is visible` because
# the assertion only reads the focused window.
#
# It hides our own app's dialogs too, which is fine: a crash or an ANR in the
# app under test still shows up in the logcat this script keeps, and still fails
# the flow that was waiting on it.
adb shell settings put global hide_error_dialogs 1 >/dev/null 2>&1 || true

# Stream logcat for the whole run instead of dumping the buffer at the end. The
# Ionic suite is 41 flows over ~30 minutes, and against the default 2 MB buffer
# a trailing `logcat -d` has long since rolled past the app's first launch —
# the only part that matters when the app never renders.
adb logcat -G 16M >/dev/null 2>&1 || true
adb logcat -c >/dev/null 2>&1 || true
adb logcat -v time >ci-failure/logcat.txt 2>&1 &
logcat_pid=$!

status=0
make "e2e-${suite}-android" || status=$?

if [ "$status" -ne 0 ]; then
  # A screenshot of whatever is on screen when the suite gives up, plus the
  # hierarchy Maestro was matching against. Between them they separate "the
  # WebView never rendered" from "it rendered and the text is simply not in the
  # accessibility tree" — the two explanations for `"Test Runner" is visible`
  # failing that the logcat alone cannot tell apart.
  adb exec-out screencap -p >ci-failure/screen.png 2>/dev/null || true
  cp -r "$HOME/.maestro/tests" ci-failure/maestro-tests 2>/dev/null || true
  cp -r examples/ionic/maestro-output ci-failure/maestro-output 2>/dev/null || true
fi

kill "$logcat_pid" 2>/dev/null || true
exit "$status"
