#!/usr/bin/env bash
#
# Keeps the SDKs and bridges off the platform loggers.
#
# A raw `Log.d` / `os_log` / `print` / `debugPrint` bypasses the host's sink and
# the configured level, which is the whole thing the logging design exists to
# prevent - and it is the kind of line that arrives back one PR at a time.
#
# Two escape hatches, both narrow:
#   - the file that *implements* a sink obviously writes to the platform logger;
#   - a sink can throw or a bridge can be torn down, and reporting that through
#     the same broken route would not work. Those lines carry a trailing
#     `log-sink-fallback` marker.
set -uo pipefail

cd "$(dirname "$0")/.."

fail=0

# $1 = human description, $2 = pattern, $3 = file glob, $4… = paths.
# Any line tagged `log-sink-fallback`, and any file whose name ends in one of
# the sink implementations, is exempt.
check() {
  local what="$1" pattern="$2" glob="$3"
  shift 3
  local existing=()
  for path in "$@"; do
    [ -e "$path" ] && existing+=("$path")
  done
  [ ${#existing[@]} -eq 0 ] && return 0

  local hits
  hits="$(grep -rnE "$pattern" "${existing[@]}" --include="$glob" 2>/dev/null \
    | grep -v 'log-sink-fallback' \
    | grep -vE '/(MediaCacheLogger|logging)\.(kt|swift|dart|ts):' \
    | grep -vE '/MCNativeCache\.mm:' \
    | grep -vE ':[0-9]+: *(//|\*|/\*)' \
    || true)"
  if [ -n "$hits" ]; then
    echo "❌ $what used outside the sink:"
    echo "$hits"
    fail=1
  fi
}

check 'android.util.Log' '(^|[^a-zA-Z.])(android\.util\.)?Log\.[dwiev]\(' '*.kt' \
  android/media-cache/src/main \
  js/react-native/android/src/main \
  js/capacitor/android/src/main \
  dart/media_cache/android/src/main

check 'os_log/NSLog/print' 'os_log|NSLog\(|(^|[^a-zA-Z.])print\(' '*.swift' \
  apple/MediaCacheKit/Sources \
  js/capacitor/ios/Sources

# The ObjC++ bridges, where a stray NSLog is just as invisible to a host's sink.
check 'os_log/NSLog' 'os_log|NSLog\(' '*.mm' \
  apple/MediaCacheKit/Sources \
  js/react-native/ios \
  dart/media_cache/ios

check 'print/debugPrint' '(^|[^a-zA-Z._])(print|debugPrint)\(' '*.dart' \
  dart/media_cache/lib \
  dart/media_cache_video_player/lib \
  dart/media_cache_video_player_android/lib \
  dart/media_cache_video_player_avfoundation/lib

if [ $fail -eq 0 ]; then
  echo "✅ log sinks clean"
fi
exit $fail
