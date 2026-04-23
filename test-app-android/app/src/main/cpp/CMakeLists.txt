cmake_minimum_required(VERSION 3.18)
project(tester_plugins LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)

# Discovers libmediacache_jni.so + `mediacache/*.h` headers via the prefab
# metadata shipped inside the mediacache-android AAR. Requires:
#   - mediacache-android/build.gradle   → buildFeatures { prefabPublishing true } + prefab { mediacache_jni { … } }
#   - test-app-android/app/build.gradle.kts → buildFeatures { prefab = true }
#
# After find_package, the imported target `mediacache-android::mediacache_jni`
# exposes include dirs + the .so to link against.
find_package(mediacache-android REQUIRED CONFIG)

# Shared plugin code lives at repo-root `tester-plugins/` and is symlinked
# into this directory so every tester app (iOS / Android / RN / Flutter /
# Ionic) compiles bit-identical plugin logic. Follow the symlink with
# CMAKE_ABSOLUTE_DESTINATION_FILES semantics so the build is deterministic.
add_library(tester_plugins SHARED
    demo_plugins.cpp
    demo_eviction_policies.cpp
    demo_plugin_counters_jni.cpp
)

target_link_libraries(tester_plugins PRIVATE
    mediacache-android::mediacache_jni
    log
)
