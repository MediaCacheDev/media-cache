#!/usr/bin/env bash
# verify_cpp_consumer.sh - prove libmediacache is consumable from outside the repo.
#
# The C++ core is distributed as source, consumed by CMake (RENAME_PLAN §13).
# Nothing in the repo's own build exercises that path - every SDK compiles the
# sources directly - so this script stands in for an external project and
# checks both supported entry points:
#
#   1. find_package(MediaCache)  - against a real install tree
#   2. FetchContent + SOURCE_SUBDIR - the snippet the README documents
#
# Both link MediaCache::mediacache and the optional MediaCache::curl_http, and
# both compile a translation unit that includes the public headers, so a header
# that stops being self-contained fails here.
#
# Usage: scripts/verify_cpp_consumer.sh
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

PREFIX="$WORK/prefix"
JOBS="$(getconf _NPROCESSORS_ONLN 2>/dev/null || echo 4)"

consumer_main() {
  cat <<'EOF'
#include <mediacache/media_cache.h>
#include <mediacache/mediacache.h>
#include "platform_http_curl.h"

#include <iostream>

int main() {
    mediacache::MediaCacheConfig config;
    config.basePath = "/tmp/mediacache-consumer-check";
    config.http = std::make_shared<mediacache::CurlPlatformHttp>();

    mediacache::MediaCache cache(config);
    std::cout << "entries=" << cache.stats().entryCount
              << " logLevel=" << mc_get_log_level() << std::endl;
    return 0;
}
EOF
}

echo "── 1/2  find_package(MediaCache) against an install tree ─────────────────"
cmake -S "$REPO_ROOT/native/libmediacache" -B "$WORK/build-install" \
  -DCMAKE_BUILD_TYPE=Release \
  -DMC_BUILD_TESTS=OFF \
  -DMC_INSTALL=ON \
  -DMC_BUILD_CURL_HTTP=ON >/dev/null
cmake --build "$WORK/build-install" -j"$JOBS" >/dev/null
cmake --install "$WORK/build-install" --prefix "$PREFIX" >/dev/null

mkdir -p "$WORK/find-package"
consumer_main > "$WORK/find-package/main.cpp"
cat > "$WORK/find-package/CMakeLists.txt" <<'EOF'
cmake_minimum_required(VERSION 3.16)
project(consumer_find_package LANGUAGES CXX)
set(CMAKE_CXX_STANDARD 17)
find_package(MediaCache 1.0 REQUIRED)
add_executable(app main.cpp)
target_link_libraries(app PRIVATE MediaCache::curl_http)
EOF
cmake -S "$WORK/find-package" -B "$WORK/find-package/build" \
  -DCMAKE_PREFIX_PATH="$PREFIX" >/dev/null
cmake --build "$WORK/find-package/build" -j"$JOBS" >/dev/null
"$WORK/find-package/build/app" >/dev/null
echo "   ✓ installed, found, linked, ran"

echo "── 2/2  FetchContent + SOURCE_SUBDIR (the documented snippet) ────────────"
mkdir -p "$WORK/fetch-content"
consumer_main > "$WORK/fetch-content/main.cpp"
# SOURCE_DIR stands in for GIT_REPOSITORY so the check stays offline; the
# SOURCE_SUBDIR hop into the monorepo - the part that actually breaks when the
# core moves - is exercised for real.
cat > "$WORK/fetch-content/CMakeLists.txt" <<EOF
cmake_minimum_required(VERSION 3.16)
project(consumer_fetch_content LANGUAGES CXX)
set(CMAKE_CXX_STANDARD 17)
set(MC_BUILD_CURL_HTTP ON)   # plain set(), exactly as the README documents
include(FetchContent)
FetchContent_Declare(MediaCache
    SOURCE_DIR    "$REPO_ROOT"
    SOURCE_SUBDIR native/libmediacache)
FetchContent_MakeAvailable(MediaCache)
add_executable(app main.cpp)
target_link_libraries(app PRIVATE MediaCache::curl_http)
EOF
cmake -S "$WORK/fetch-content" -B "$WORK/fetch-content/build" >/dev/null
cmake --build "$WORK/fetch-content/build" -j"$JOBS" >/dev/null
"$WORK/fetch-content/build/app" >/dev/null
echo "   ✓ fetched, configured, linked, ran"

# A FetchContent consumer must not have inherited our test suite or our
# install rules just by adding us.
if [ -d "$WORK/fetch-content/build/_deps/googletest-src" ]; then
  echo "   ✗ googletest was fetched into a consumer build (MC_BUILD_TESTS leaked ON)" >&2
  exit 1
fi
echo "   ✓ no googletest in the consumer build"

echo ""
echo "✅ libmediacache is consumable out-of-tree (find_package + FetchContent)."
