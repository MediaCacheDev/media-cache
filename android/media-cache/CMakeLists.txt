cmake_minimum_required(VERSION 3.18)
project(mediacache_jni LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)

include(FetchContent)
# The release tarball (111 KB), not the git repo: every ABI fetches its own
# copy, and even a shallow clone pulls the tip of every branch and tag.
FetchContent_Declare(
    nlohmann_json
    URL https://github.com/nlohmann/json/releases/download/v3.11.3/json.tar.xz
    URL_HASH SHA256=d6c65aca6b1ed68e7a182f4757257b107ae403032760ed6ef121c9d55e81757d
)
FetchContent_MakeAvailable(nlohmann_json)

set(LIBMEDIACACHE_DIR ${CMAKE_CURRENT_SOURCE_DIR}/../../cpp/libmediacache)

set(LIBMEDIACACHE_SOURCES
    ${LIBMEDIACACHE_DIR}/src/logging.cpp
    ${LIBMEDIACACHE_DIR}/src/boundary.cpp
    ${LIBMEDIACACHE_DIR}/src/extension.cpp
    ${LIBMEDIACACHE_DIR}/src/ext_http_transport.cpp
    ${LIBMEDIACACHE_DIR}/src/ext_selection.cpp
    ${LIBMEDIACACHE_DIR}/src/media_cache.cpp
    ${LIBMEDIACACHE_DIR}/src/strategy_engine.cpp
    ${LIBMEDIACACHE_DIR}/src/cache_index.cpp
    ${LIBMEDIACACHE_DIR}/src/range_store.cpp
    ${LIBMEDIACACHE_DIR}/src/storage_adapter.cpp
    ${LIBMEDIACACHE_DIR}/src/index_adapter.cpp
    ${LIBMEDIACACHE_DIR}/src/composite_store.cpp
    ${LIBMEDIACACHE_DIR}/src/range_map.cpp
    ${LIBMEDIACACHE_DIR}/src/download_manager.cpp
    ${LIBMEDIACACHE_DIR}/src/blocking_reader.cpp
    ${LIBMEDIACACHE_DIR}/src/eviction_manager.cpp
    ${LIBMEDIACACHE_DIR}/src/eviction_policy.cpp
    ${LIBMEDIACACHE_DIR}/src/invalidation.cpp
    ${LIBMEDIACACHE_DIR}/src/event_emitter.cpp
    ${LIBMEDIACACHE_DIR}/src/metrics_collector.cpp
    ${LIBMEDIACACHE_DIR}/src/cache_sync.cpp
    ${LIBMEDIACACHE_DIR}/src/streaming_session.cpp
    ${LIBMEDIACACHE_DIR}/src/mp4_parser.cpp
    ${LIBMEDIACACHE_DIR}/src/hls_manager.cpp
    ${LIBMEDIACACHE_DIR}/src/dash_manager.cpp
    ${LIBMEDIACACHE_DIR}/src/cache_key.cpp
    ${LIBMEDIACACHE_DIR}/src/signed_url.cpp
    ${LIBMEDIACACHE_DIR}/src/signed_url_session.cpp
    ${LIBMEDIACACHE_DIR}/src/video_member_store.cpp
    ${LIBMEDIACACHE_DIR}/src/tee_buffer.cpp
    ${LIBMEDIACACHE_DIR}/src/session_buffer.cpp
    ${LIBMEDIACACHE_DIR}/src/platform_http_common.cpp
    ${LIBMEDIACACHE_DIR}/src/platform_http_mock.cpp
    ${LIBMEDIACACHE_DIR}/src/cache_plugin.cpp
    ${LIBMEDIACACHE_DIR}/src/cache_strategy.cpp
    ${LIBMEDIACACHE_DIR}/src/retry_policy_json.cpp
    ${LIBMEDIACACHE_DIR}/src/negative_cache.cpp
    ${LIBMEDIACACHE_DIR}/src/negative_cache_json.cpp
    ${LIBMEDIACACHE_DIR}/src/config_json.cpp
)

set(JNI_SOURCES
    src/main/cpp/jni_bridge.cpp
    src/main/cpp/platform_http_okhttp.cpp
)

add_library(mediacache_jni SHARED
    ${LIBMEDIACACHE_SOURCES}
    ${JNI_SOURCES}
)

target_include_directories(mediacache_jni PRIVATE
    ${LIBMEDIACACHE_DIR}/include
    src/main/cpp
)

# ── androidTest-only plugin fixtures ────────────────────────────────────────
# Compiled into this target rather than a sibling library because the plugin
# factory registry is a static inside libmediacache, whose sources are built
# into `mediacache_jni` - a second .so would recompile them and register into
# its own registry, invisible to the cache. Only the debug variant passes the
# flag (see build.gradle), so the published release AAR is unaffected.
option(MEDIACACHE_TEST_PLUGINS
    "Compile the androidTest C++ plugin fixtures into mediacache_jni" OFF)
if(MEDIACACHE_TEST_PLUGINS)
    target_sources(mediacache_jni PRIVATE src/androidTest/cpp/test_plugins.cpp)
endif()

target_link_libraries(mediacache_jni PRIVATE
    nlohmann_json::nlohmann_json
    log
)

# 16 KB pages, which Google Play requires of apps targeting Android 15+. The
# default from NDK r28; explicit so a build with an older NDK stays aligned.
target_link_options(mediacache_jni PRIVATE "-Wl,-z,max-page-size=16384")
