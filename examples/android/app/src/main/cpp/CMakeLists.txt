cmake_minimum_required(VERSION 3.18)
project(tester_plugins LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)

# Discovers libmediacache_jni.so + `mediacache/*.h` headers via the prefab
# metadata shipped inside the media-cache-android AAR. Requires:
#   - media-cache-android/build.gradle   → buildFeatures { prefabPublishing true } + prefab { mediacache_jni { … } }
#   - test-app-android/app/build.gradle.kts → buildFeatures { prefab = true }
#
# After find_package, the imported target `media-cache::mediacache_jni`
# exposes include dirs + the .so to link against.
find_package(media-cache REQUIRED CONFIG)

# Shared plugin code lives at repo-root `tester-plugins/` and is symlinked
# into this directory so every tester app (iOS / Android / RN / Flutter /
# Ionic) compiles bit-identical plugin logic. Follow the symlink with
# CMAKE_ABSOLUTE_DESTINATION_FILES semantics so the build is deterministic.
add_library(tester_plugins SHARED
    demo_plugins.cpp
    demo_eviction_policies.cpp
    demo_strategies.cpp
    xor_fs_adapter_example.cpp
    demo_plugin_counters_jni.cpp
)

target_link_libraries(tester_plugins PRIVATE
    media-cache::mediacache_jni
    log
)

# 16 KB pages, which Google Play requires of apps targeting Android 15+. The
# default from NDK r28; explicit so a build with an older NDK stays aligned.
target_link_options(tester_plugins PRIVATE "-Wl,-z,max-page-size=16384")

# ── Example SQLite storage/index adapter (design §11.4) ──────────────────────
# SQLite is NOT bundled in media-cache-android - the "sqlite" backend ships only
# as a copy-paste example under tester-plugins/. Compiling it + a fetched SQLite
# amalgamation into libtester_plugins.so self-registers the "sqlite" factories at
# dlopen. The sqlite3.{c,h} symlinks point into the git-ignored fetch dir, so run
# `scripts/fetch_sqlite.sh` at the repo root before building this app.
enable_language(C)
if(NOT EXISTS ${CMAKE_CURRENT_SOURCE_DIR}/sqlite3.c)
    message(FATAL_ERROR
        "SQLite amalgamation missing - run scripts/fetch_sqlite.sh at the repo root.")
endif()
target_sources(tester_plugins PRIVATE
    sqlite_adapters_example.cpp
    sqlite3.c)
target_include_directories(tester_plugins PRIVATE ${CMAKE_CURRENT_SOURCE_DIR})
set_source_files_properties(sqlite3.c PROPERTIES COMPILE_OPTIONS "-w")
target_compile_definitions(tester_plugins PRIVATE
    SQLITE_OMIT_LOAD_EXTENSION SQLITE_DQS=0 SQLITE_THREADSAFE=1)
