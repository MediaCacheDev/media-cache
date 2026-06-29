cmake_minimum_required(VERSION 3.18)
project(mediacache_jni LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)

include(FetchContent)
FetchContent_Declare(
    nlohmann_json
    GIT_REPOSITORY https://github.com/nlohmann/json.git
    GIT_TAG v3.11.3
)
FetchContent_MakeAvailable(nlohmann_json)

# Bundle the vendored SQLite amalgamation + reference storage/index adapters
# (design §11.4) so the "sqlite" backend is selectable on Android out of the
# box. OFF drops the dependency and leaves the "sqlite" factory unregistered.
option(MEDIACACHE_WITH_SQLITE "Build the bundled SQLite storage/index adapters" ON)

set(LIBMEDIACACHE_DIR ${CMAKE_CURRENT_SOURCE_DIR}/../libmediacache)

set(LIBMEDIACACHE_SOURCES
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
    ${LIBMEDIACACHE_DIR}/src/platform_http_common.cpp
    ${LIBMEDIACACHE_DIR}/src/platform_http_mock.cpp
    ${LIBMEDIACACHE_DIR}/src/cache_plugin.cpp
    ${LIBMEDIACACHE_DIR}/src/retry_policy_json.cpp
)

if(MEDIACACHE_WITH_SQLITE)
    enable_language(C)
    list(APPEND LIBMEDIACACHE_SOURCES
        ${LIBMEDIACACHE_DIR}/src/sqlite_adapters.cpp
        ${LIBMEDIACACHE_DIR}/third_party/sqlite3/sqlite3.c
    )
endif()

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

if(MEDIACACHE_WITH_SQLITE)
    target_compile_definitions(mediacache_jni PRIVATE MEDIACACHE_WITH_SQLITE)
    target_include_directories(mediacache_jni PRIVATE
        ${LIBMEDIACACHE_DIR}/third_party/sqlite3)
    set_source_files_properties(
        ${LIBMEDIACACHE_DIR}/third_party/sqlite3/sqlite3.c PROPERTIES
        COMPILE_OPTIONS "-w")
    target_compile_definitions(mediacache_jni PRIVATE
        SQLITE_OMIT_LOAD_EXTENSION
        SQLITE_DQS=0
        SQLITE_THREADSAFE=1)
endif()

target_link_libraries(mediacache_jni PRIVATE
    nlohmann_json::nlohmann_json
    log
)
