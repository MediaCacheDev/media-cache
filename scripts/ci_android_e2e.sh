#!/usr/bin/env bash
#
# ci_android_e2e.sh - run one Android e2e suite against an already-booted
# emulator, and take everything off the device that a post-mortem needs.
#
# Usage: ci_android_e2e.sh <native|rn|flutter|ionic|playback>
#
# Why this is a script and not a `script:` block in the workflow:
# reactivecircus/android-emulator-runner runs *each line* of its `script` input
# through a separate `sh -c`. So a multi-line `if` is a syntax error ("end of
# file unexpected (expecting \"fi\")"), and a variable assigned on one line is
# gone by the next - which silently cost us both the failure capture and the
# suite's real exit code. One line, one process, no surprises.
#
# The capture has to happen here rather than in a later workflow step: the
# action kills the emulator as soon as this returns, so by the time a `Collect
# logs` step runs there is no device left to ask for a screenshot.

set -uo pipefail

suite="${1:-}"
case "$suite" in
  native | rn | flutter | ionic) target="e2e-${suite}-android" ;;
  # ExoPlayer real-decode suite in examples/android. Its target predates the
  # e2e-<suite>-android naming.
  playback) target="e2e-android-playback" ;;
  *)
    echo "usage: $0 <native|rn|flutter|ionic|playback>" >&2
    exit 2
    ;;
esac

mkdir -p ci-failure

# Suppress the "X isn't responding" dialogs. This is not cosmetic: on a
# software-rendered emulator sharing four vCPUs, Play services and SystemUI miss
# their deadlines constantly (`ANR in com.android.systemui`, `ANR in
# com.google.android.gms`), and each ANR puts a modal system dialog over
# whatever is in front. Maestro's screenshot caught it exactly - the Ionic app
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
# a trailing `logcat -d` has long since rolled past the app's first launch -
# the only part that matters when the app never renders.
adb logcat -G 16M >/dev/null 2>&1 || true
adb logcat -c >/dev/null 2>&1 || true
adb logcat -v time >ci-failure/logcat.txt 2>&1 &
logcat_pid=$!

# Build native code for the ABI this emulator actually runs, and no others.
# React Native's default is all four, so the rn app compiles hermes, reanimated
# and screens four times over - three for ABIs the emulator cannot load, at
# roughly two minutes each plus a configure step. `.detoxrc.js` turns this into
# `-PreactNativeArchitectures`.
#
# Asking the device beats hardcoding x86_64: if the workflow's `arch:` ever
# changes, this follows it instead of quietly building the wrong thing.
device_abi=$(adb shell getprop ro.product.cpu.abi 2>/dev/null | tr -d '\r\n')
if [ -n "$device_abi" ]; then
  export RN_ANDROID_ABI="$device_abi"
  # Our own AAR and the tester apps' native code too: all four ABIs of the C++
  # core is the bulk of every leg's build, and on the flutter leg it ran the
  # runner out of disk and memory.
  export ANDROID_ABIS="$device_abi"
  echo "[ci] building native code for $device_abi only"
fi

# Run the rn suite against a release APK, which carries its JS bundle inside it.
# The debug build fetches the bundle from Metro at launch, so on CI it would
# need a dev server running for the whole suite - a second node process beside
# an emulator on a runner that has already been killed once, and a new way for
# the run to fail that has nothing to do with the cache. The Makefile default
# stays debug, where Metro earns its keep.
export RN_DETOX_ANDROID=android.emu.release

# Sample memory and disk to *stdout*, once a minute, for the whole run.
#
# The rn leg died mid-build with nothing but "The runner has received a shutdown
# signal" - the trace a VM leaves when it is killed rather than when it fails,
# and by definition the artifact upload never runs, so a file would not have
# survived either. The streamed log does. Four ABIs of clang, a Gradle daemon, a
# booted emulator, Verdaccio and Metro on a 16 GB runner make memory the first
# thing to suspect, and this is what turns that into something we can read.
(
  while :; do
    mem=$(free -m 2>/dev/null | awk '/^Mem:/ {print "avail=" $7 "MB"}')
    swp=$(free -m 2>/dev/null | awk '/^Swap:/ {print "swap_used=" $3 "MB"}')
    dsk=$(df -Pm . 2>/dev/null | awk 'NR==2 {print "disk_avail=" $4 "MB"}')
    # The guest's own /data, which is a different number from the host's disk
    # and the one that matters for the cache: Android silently clears app cache
    # directories when free space crosses the low-storage threshold (5% of the
    # partition), and a suite that suddenly re-fetches what it just cached
    # looks exactly like a cache bug from inside the app.
    gst=$(adb shell df -k /data 2>/dev/null | awk 'NR==2 {printf "guest_data_avail=%dMB", $4/1024}')
    echo "[res] $(date -u +%H:%M:%S) $mem $swp $dsk $gst"
    sleep 60
  done
) &
sampler_pid=$!

status=0
make "$target" || status=$?

if [ "$status" -ne 0 ]; then
  # A screenshot of whatever is on screen when the suite gives up, plus the
  # hierarchy Maestro was matching against. This is what showed the Ionic app
  # rendered correctly under an ANR dialog - a conclusion no amount of logcat
  # could reach, because "the app never rendered" and "something is covering it"
  # look identical from there.
  adb exec-out screencap -p >ci-failure/screen.png 2>/dev/null || true
  cp -r "$HOME/.maestro/tests" ci-failure/maestro-tests 2>/dev/null || true
  cp -r examples/ionic/maestro-output ci-failure/maestro-output 2>/dev/null || true
fi

# Where the disk went: the flutter leg has run / out of space twice, the second
# time taking the runner and its log with it.
echo "[disk] after the suite"
df -h / /mnt
sudo du -xsh "$PWD" "$HOME" /usr/local/lib/android/sdk /opt/hostedtoolcache /tmp /var/lib/docker 2>/dev/null | sort -h
du -xh -d 2 "$PWD" 2>/dev/null | sort -h | tail -12

kill "$sampler_pid" 2>/dev/null || true
kill "$logcat_pid" 2>/dev/null || true
exit "$status"
