cmake_minimum_required(VERSION 3.22)
project(tester_plugins LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)

# mediacache-android ships a prefab module (libmediacache_jni.so + public
# `mediacache/*.h` plugin headers) inside its published AAR (see
# mediacache-android/build.gradle → `prefabPublishing`). AGP extracts the
# module from the AAR before externalNativeBuild configures, so
# `find_package(mediacache-android CONFIG)` resolves cleanly — no
# task-ordering race because the AAR is immutable and was pre-built by
# `make build-aar` before any app Gradle build started.
find_package(mediacache-android REQUIRED CONFIG)

add_library(tester_plugins SHARED
    demo_plugins.cpp
    demo_eviction_policies.cpp
    demo_plugin_counters_jni.cpp)

target_link_libraries(tester_plugins PRIVATE
    mediacache-android::mediacache_jni
    log)
