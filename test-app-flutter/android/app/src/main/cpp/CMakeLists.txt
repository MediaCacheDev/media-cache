cmake_minimum_required(VERSION 3.18)
project(tester_plugins LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)

# `:mediacache-android` publishes its `libmediacache_jni.so` + public
# `mediacache/*.h` headers as a prefab module (see
# mediacache-android/build.gradle → `prefabPublishing`). The Flutter test
# app depends on it transitively via `flutter_media_cache`; Android
# Gradle's `buildFeatures { prefab = true }` exposes the IMPORTED target
# below so `#include <mediacache/cache_plugin.h>` in demo_plugins.cpp
# resolves with no extra include paths, and the resulting
# libtester_plugins.so dynamic-links against the same JNI binary that
# owns the singleton plugin factory registry.
find_package(mediacache-android REQUIRED CONFIG)

add_library(tester_plugins SHARED
    demo_plugins.cpp
    demo_eviction_policies.cpp
    demo_plugin_counters_jni.cpp
)

target_link_libraries(tester_plugins PRIVATE
    mediacache-android::mediacache_jni
    log
)
