cmake_minimum_required(VERSION 3.16)
project(libmediacache VERSION 1.0.0 LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)
set(CMAKE_EXPORT_COMPILE_COMMANDS ON)

option(MC_BUILD_TESTS "Build tests" ON)
option(MC_BUILD_SHARED "Build shared library" OFF)
option(MC_COVERAGE "Build with code coverage instrumentation" OFF)
# SQLite is NOT bundled in the cache core (design §11.4) — the "sqlite" backend
# ships only as a copy-paste example under tester-plugins/. Turn this ON to
# compile that example + the fetched amalgamation into the gtest binary so the
# end-to-end "sqlite" path is exercised (run scripts/fetch_sqlite.sh first).
option(MC_BUILD_SQLITE_EXAMPLE_TESTS "Compile the tester-plugins SQLite example into the tests" OFF)

include(FetchContent)

FetchContent_Declare(
    nlohmann_json
    GIT_REPOSITORY https://github.com/nlohmann/json.git
    GIT_TAG        v3.11.3
    GIT_SHALLOW    TRUE
)
FetchContent_MakeAvailable(nlohmann_json)

set(MC_SOURCES
    src/logging.cpp
    src/boundary.cpp
    src/range_map.cpp
    src/range_store.cpp
    src/storage_adapter.cpp
    src/index_adapter.cpp
    src/composite_store.cpp
    src/cache_index.cpp
    src/event_emitter.cpp
    src/blocking_reader.cpp
    src/download_manager.cpp
    src/eviction_policy.cpp
    src/eviction_manager.cpp
    src/cache_plugin.cpp
    src/invalidation.cpp
    src/strategy_engine.cpp
    src/platform_http_common.cpp
    src/platform_http_mock.cpp
    src/mp4_parser.cpp
    src/hls_manager.cpp
    src/dash_manager.cpp
    src/streaming_session.cpp
    src/metrics_collector.cpp
    src/cache_sync.cpp
    src/cache_key.cpp
    src/signed_url.cpp
    src/signed_url_session.cpp
    src/video_member_store.cpp
    src/tee_buffer.cpp
    src/media_cache.cpp
    src/mediacache_capi.cpp
    src/retry_policy_json.cpp
    src/config_json.cpp
)

if(MC_BUILD_SHARED)
    add_library(mediacache SHARED ${MC_SOURCES})
else()
    add_library(mediacache STATIC ${MC_SOURCES})
endif()

target_include_directories(mediacache PUBLIC
    $<BUILD_INTERFACE:${CMAKE_CURRENT_SOURCE_DIR}/include>
    $<INSTALL_INTERFACE:include>
)

target_link_libraries(mediacache
    PRIVATE nlohmann_json::nlohmann_json
)

if(APPLE)
    target_link_libraries(mediacache PRIVATE "-framework Foundation")
endif()

find_package(Threads REQUIRED)
target_link_libraries(mediacache PRIVATE Threads::Threads)

set_target_properties(mediacache PROPERTIES
    POSITION_INDEPENDENT_CODE ON
    VERSION ${PROJECT_VERSION}
    SOVERSION 1
)

if(MC_COVERAGE)
    target_compile_options(mediacache PRIVATE --coverage -O0 -g)
    target_link_options(mediacache PRIVATE --coverage)
endif()

if(MC_BUILD_TESTS)
    enable_testing()

    FetchContent_Declare(
        googletest
        GIT_REPOSITORY https://github.com/google/googletest.git
        GIT_TAG        v1.14.0
        GIT_SHALLOW    TRUE
    )
    set(gtest_force_shared_crt ON CACHE BOOL "" FORCE)
    FetchContent_MakeAvailable(googletest)

    set(MC_TEST_SOURCES
        tests/test_range_map.cpp
        tests/test_range_store.cpp
        tests/test_composite_store.cpp
        tests/test_composite_eviction_budget.cpp
        tests/test_composite_capi.cpp
        tests/test_prefetch_capi.cpp
        tests/test_storage_layout.cpp
        tests/test_cache_index.cpp
        tests/test_event_emitter.cpp
        tests/test_cache_progress_events.cpp
        tests/test_capi_events.cpp
        tests/test_mp4_parser.cpp
        tests/test_hls_manager.cpp
        tests/test_eviction.cpp
        tests/test_strategy.cpp
        tests/test_media_cache.cpp
        tests/test_cache_key.cpp
        tests/test_signed_url.cpp
        tests/test_signed_url_session.cpp
        tests/test_video_member_store.cpp
        tests/test_video_member_capi.cpp
        tests/test_warm_video_section.cpp
        tests/test_get_range.cpp
        tests/test_tee_buffer.cpp
        tests/test_download_dedup.cpp
        tests/test_strategy_events.cpp
        tests/test_etag_revalidation.cpp
        tests/test_cache_sync_events.cpp
        tests/test_retry.cpp
        tests/test_metrics_collector.cpp
        tests/test_eviction_factory.cpp
        tests/test_cache_plugins.cpp
        tests/test_ttl.cpp
        tests/test_strategy_lifecycle.cpp
        tests/test_strategy_offline.cpp
        tests/test_video_chunk_eviction.cpp
        tests/test_prefetch_seconds.cpp
        tests/test_auto_prefetch.cpp
        tests/test_prefetch_stream.cpp
        tests/test_segmented_storage.cpp
        tests/test_concurrent_gets.cpp
        tests/test_teardown_race.cpp
        tests/test_put.cpp
        tests/test_download_progress.cpp
        tests/test_download_status_gate.cpp
        tests/test_adapters.cpp
        tests/test_config_json.cpp
        tests/test_logging.cpp
        tests/test_logging_coverage.cpp
        tests/test_index_coherence.cpp
        tests/test_storage_pressure.cpp
        tests/test_query_pushdown.cpp
    )

    # Optionally compile the tester-plugins SQLite example + the fetched
    # amalgamation into the test binary so the end-to-end "sqlite" adapter path
    # is exercised (design §11.4). OFF by default — run scripts/fetch_sqlite.sh
    # then configure with -DMC_BUILD_SQLITE_EXAMPLE_TESTS=ON.
    set(MC_SQLITE_EXAMPLE_DIR ${CMAKE_CURRENT_SOURCE_DIR}/../tester-plugins)
    if(MC_BUILD_SQLITE_EXAMPLE_TESTS)
        enable_language(C)
        if(NOT EXISTS ${MC_SQLITE_EXAMPLE_DIR}/third_party/sqlite3/sqlite3.c)
            message(FATAL_ERROR
                "MC_BUILD_SQLITE_EXAMPLE_TESTS=ON but the SQLite amalgamation is "
                "missing — run scripts/fetch_sqlite.sh first.")
        endif()
        list(APPEND MC_TEST_SOURCES
            ${MC_SQLITE_EXAMPLE_DIR}/sqlite_adapters_example.cpp
            ${MC_SQLITE_EXAMPLE_DIR}/third_party/sqlite3/sqlite3.c)
    endif()

    add_executable(mediacache_tests ${MC_TEST_SOURCES})
    target_link_libraries(mediacache_tests PRIVATE mediacache GTest::gtest_main
        nlohmann_json::nlohmann_json)
    target_include_directories(mediacache_tests PRIVATE
        ${CMAKE_CURRENT_SOURCE_DIR}/include
    )

    if(MC_BUILD_SQLITE_EXAMPLE_TESTS)
        target_compile_definitions(mediacache_tests PRIVATE MEDIACACHE_SQLITE_EXAMPLE)
        target_include_directories(mediacache_tests PRIVATE
            ${MC_SQLITE_EXAMPLE_DIR}
            ${MC_SQLITE_EXAMPLE_DIR}/third_party/sqlite3)
        set_source_files_properties(
            ${MC_SQLITE_EXAMPLE_DIR}/third_party/sqlite3/sqlite3.c PROPERTIES
            COMPILE_OPTIONS "-w")
        target_compile_definitions(mediacache_tests PRIVATE
            SQLITE_OMIT_LOAD_EXTENSION
            SQLITE_DQS=0
            SQLITE_THREADSAFE=1
            # ln() for the tier-3 decayRank ORDER BY expression (§2.3).
            SQLITE_ENABLE_MATH_FUNCTIONS)
    endif()

    if(MC_COVERAGE)
        target_compile_options(mediacache_tests PRIVATE --coverage -O0 -g)
        target_link_options(mediacache_tests PRIVATE --coverage)
    endif()

    include(GoogleTest)
    gtest_discover_tests(mediacache_tests)
endif()
