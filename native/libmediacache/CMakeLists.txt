cmake_minimum_required(VERSION 3.16)
# VERSION is derived state: `make bump-versions` writes MEDIA_CACHE_NATIVE_VERSION
# from versions.env into the line below. Don't hand-edit it.
project(libmediacache VERSION 1.0.0 LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)
set(CMAKE_EXPORT_COMPILE_COMMANDS ON)

include(GNUInstallDirs)

# PROJECT_IS_TOP_LEVEL is CMake 3.21+; we still support 3.16.
if(CMAKE_CURRENT_SOURCE_DIR STREQUAL CMAKE_SOURCE_DIR)
    set(MC_IS_TOP_LEVEL ON)
else()
    set(MC_IS_TOP_LEVEL OFF)
endif()

# Tests and install rules default to "only when we're the build being run".
# An external project pulling us in via FetchContent/CPM or add_subdirectory
# gets neither googletest nor our headers in their install prefix unless it
# asks for them.
option(MC_BUILD_TESTS "Build tests" ${MC_IS_TOP_LEVEL})
option(MC_INSTALL "Generate install/export rules for libmediacache" ${MC_IS_TOP_LEVEL})
option(MC_BUILD_SHARED "Build shared library" OFF)
option(MC_COVERAGE "Build with code coverage instrumentation" OFF)
option(MC_BUILD_CURL_HTTP "Build the reference cURL PlatformHttp backend" OFF)
option(MC_USE_SYSTEM_NLOHMANN "Resolve nlohmann_json with find_package instead of the pinned fetch" OFF)
# SQLite is NOT bundled in the cache core (design §11.4) - the "sqlite" backend
# ships only as a copy-paste example under tester-plugins/. Turn this ON to
# compile that example + the fetched amalgamation into the gtest binary so the
# end-to-end "sqlite" path is exercised (run scripts/fetch_sqlite.sh first).
option(MC_BUILD_SQLITE_EXAMPLE_TESTS "Compile the tester-plugins SQLite example into the tests" OFF)

include(FetchContent)

# nlohmann is a build-time-only dependency (see the target_link_libraries note
# below). Take whatever a parent build already provides; otherwise fetch the
# pinned copy, so a plain build stays hermetic and reproducible. Consumers who
# want their own package-manager copy opt in with -DMC_USE_SYSTEM_NLOHMANN=ON.
if(NOT TARGET nlohmann_json::nlohmann_json)
    if(MC_USE_SYSTEM_NLOHMANN)
        find_package(nlohmann_json 3.11 REQUIRED)
    else()
        FetchContent_Declare(
            nlohmann_json
            GIT_REPOSITORY https://github.com/nlohmann/json.git
            GIT_TAG        v3.11.3
            GIT_SHALLOW    TRUE
        )
        FetchContent_MakeAvailable(nlohmann_json)
    endif()
endif()

set(MC_SOURCES
    src/logging.cpp
    src/boundary.cpp
    src/extension.cpp
    src/ext_storage_adapter.cpp
    src/ext_index_adapter.cpp
    src/ext_cache_plugin.cpp
    src/ext_cache_strategy.cpp
    src/ext_http_transport.cpp
    src/ext_eviction_policy.cpp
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
    src/cache_strategy.cpp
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
    src/session_buffer.cpp
    src/media_cache.cpp
    src/mediacache_capi.cpp
    src/retry_policy_json.cpp
    src/negative_cache.cpp
    src/negative_cache_json.cpp
    src/config_json.cpp
)

if(MC_BUILD_SHARED)
    add_library(mediacache SHARED ${MC_SOURCES})
else()
    add_library(mediacache STATIC ${MC_SOURCES})
endif()

add_library(MediaCache::mediacache ALIAS mediacache)

target_include_directories(mediacache PUBLIC
    $<BUILD_INTERFACE:${CMAKE_CURRENT_SOURCE_DIR}/include>
    $<INSTALL_INTERFACE:${CMAKE_INSTALL_INCLUDEDIR}>
)

# nlohmann appears in no public header and is compiled into our objects, so
# consumers of the installed library need neither its headers nor its linkage.
# The BUILD_INTERFACE wrapper says exactly that: a static library otherwise
# republishes its PRIVATE deps as $<LINK_ONLY:...> in the exported interface,
# which makes install(EXPORT) demand that nlohmann be exported too.
target_link_libraries(mediacache
    PRIVATE $<BUILD_INTERFACE:nlohmann_json::nlohmann_json>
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

# ── Reference cURL PlatformHttp ──────────────────────────────────────────────
# The core ships no HTTP client; every host injects one. This is the reference
# implementation desktop_example uses, kept opt-in so the default build has no
# cURL dependency and the mobile SDKs (which bring URLSession / OkHttp) are
# unaffected. Consumers include it as "platform_http_curl.h" from both the
# build tree and an install tree.
if(MC_BUILD_CURL_HTTP)
    find_package(CURL REQUIRED)

    add_library(mediacache_curl_http STATIC src/platform_http_curl.cpp)
    add_library(MediaCache::curl_http ALIAS mediacache_curl_http)

    target_compile_definitions(mediacache_curl_http PUBLIC MC_HAS_CURL)
    target_include_directories(mediacache_curl_http PUBLIC
        $<BUILD_INTERFACE:${CMAKE_CURRENT_SOURCE_DIR}/src>
        $<INSTALL_INTERFACE:${CMAKE_INSTALL_INCLUDEDIR}/mediacache/contrib>
    )
    target_link_libraries(mediacache_curl_http PUBLIC mediacache CURL::libcurl)
    # EXPORT_NAME so the install tree spells it MediaCache::curl_http too -
    # the build-tree ALIAS above doesn't survive export.
    set_target_properties(mediacache_curl_http PROPERTIES
        POSITION_INDEPENDENT_CODE ON
        EXPORT_NAME curl_http)
endif()

# ── Install / export ─────────────────────────────────────────────────────────
if(MC_INSTALL)
    include(CMakePackageConfigHelpers)

    set(MC_INSTALL_TARGETS mediacache)
    if(MC_BUILD_CURL_HTTP)
        list(APPEND MC_INSTALL_TARGETS mediacache_curl_http)
    endif()

    install(TARGETS ${MC_INSTALL_TARGETS} EXPORT MediaCacheTargets
        ARCHIVE  DESTINATION ${CMAKE_INSTALL_LIBDIR}
        LIBRARY  DESTINATION ${CMAKE_INSTALL_LIBDIR}
        RUNTIME  DESTINATION ${CMAKE_INSTALL_BINDIR})
    install(DIRECTORY include/ DESTINATION ${CMAKE_INSTALL_INCLUDEDIR})
    if(MC_BUILD_CURL_HTTP)
        install(FILES src/platform_http_curl.h
            DESTINATION ${CMAKE_INSTALL_INCLUDEDIR}/mediacache/contrib)
    endif()

    install(EXPORT MediaCacheTargets
        FILE MediaCacheTargets.cmake
        NAMESPACE MediaCache::
        DESTINATION ${CMAKE_INSTALL_LIBDIR}/cmake/MediaCache)

    configure_package_config_file(cmake/MediaCacheConfig.cmake.in
        ${CMAKE_CURRENT_BINARY_DIR}/MediaCacheConfig.cmake
        INSTALL_DESTINATION ${CMAKE_INSTALL_LIBDIR}/cmake/MediaCache)
    write_basic_package_version_file(
        ${CMAKE_CURRENT_BINARY_DIR}/MediaCacheConfigVersion.cmake
        VERSION ${PROJECT_VERSION} COMPATIBILITY SameMajorVersion)
    install(FILES
        ${CMAKE_CURRENT_BINARY_DIR}/MediaCacheConfig.cmake
        ${CMAKE_CURRENT_BINARY_DIR}/MediaCacheConfigVersion.cmake
        DESTINATION ${CMAKE_INSTALL_LIBDIR}/cmake/MediaCache)
endif()

if(MC_BUILD_TESTS)
    enable_testing()

    # Same story as nlohmann: defer to a parent build that already has GTest.
    # INSTALL_GTEST defaults ON in 1.14, which would drag googletest into our
    # install prefix.
    if(NOT TARGET GTest::gtest_main)
        FetchContent_Declare(
            googletest
            GIT_REPOSITORY https://github.com/google/googletest.git
            GIT_TAG        v1.14.0
            GIT_SHALLOW    TRUE
        )
        set(gtest_force_shared_crt ON CACHE BOOL "" FORCE)
        set(INSTALL_GTEST OFF CACHE BOOL "" FORCE)
        FetchContent_MakeAvailable(googletest)
    endif()

    set(MC_TEST_SOURCES
        tests/test_range_map.cpp
        tests/test_range_store.cpp
        tests/test_fileless_storage.cpp
        tests/test_composite_store.cpp
        tests/test_composite_eviction_budget.cpp
        tests/test_composite_capi.cpp
        tests/test_prefetch_capi.cpp
        tests/test_network_only_capi.cpp
        tests/test_storage_layout.cpp
        tests/test_cache_index.cpp
        tests/test_event_emitter.cpp
        tests/test_cache_progress_events.cpp
        tests/test_streaming_events.cpp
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
        tests/test_network_only_streaming.cpp
        tests/test_download_dedup.cpp
        tests/test_strategy_events.cpp
        tests/test_etag_revalidation.cpp
        tests/test_cache_sync_events.cpp
        tests/test_retry.cpp
        tests/test_transport_timeouts.cpp
        tests/test_negative_cache.cpp
        tests/test_metrics_collector.cpp
        tests/test_eviction_factory.cpp
        tests/test_cache_plugins.cpp
        tests/test_ttl.cpp
        tests/test_strategy_lifecycle.cpp
        tests/test_strategy_offline.cpp
        tests/test_strategy_conformance.cpp
        tests/test_strategy_pluggable.cpp
        tests/test_video_chunk_eviction.cpp
        tests/test_prefetch_seconds.cpp
        tests/test_auto_prefetch.cpp
        tests/test_prefetch_stream.cpp
        tests/test_segmented_storage.cpp
        tests/test_cancel_refcount.cpp
        tests/test_cancel_teardown.cpp
        tests/test_auth_schemes.cpp
        tests/test_concurrent_gets.cpp
        tests/test_teardown_race.cpp
        tests/test_put.cpp
        tests/test_sync_lifecycle.cpp
        tests/test_download_progress.cpp
        tests/test_download_status_gate.cpp
        tests/test_partial_discard.cpp
        tests/test_revalidate.cpp
        tests/test_adapters.cpp
        tests/test_config_json.cpp
        tests/test_logging.cpp
        tests/test_logging_coverage.cpp
        tests/test_index_coherence.cpp
        tests/test_index_layout.cpp
        tests/test_storage_pressure.cpp
        tests/test_query_pushdown.cpp
        tests/test_xor_fs_adapter.cpp
        tests/test_background_failures.cpp
        tests/test_extension.cpp
        tests/test_ext_adapters.cpp
        tests/test_ext_eviction_policy.cpp
        tests/test_ext_cache_plugin.cpp
        tests/test_capi_platform.cpp
        tests/test_ext_http_transport.cpp
        tests/test_ext_cache_strategy.cpp
    )

    # The tester-plugins "xor-fs" encrypting storage example needs only the
    # public headers, so its test always builds. So do the "c-memory",
    # "c-largest-first", "c-gatekeeper" and "c-stale-fallback" examples, which
    # are plain C - compiled as C, to prove the ABI from C.
    set(MC_TESTER_PLUGINS_DIR ${CMAKE_CURRENT_SOURCE_DIR}/../tester-plugins)
    enable_language(C)
    set(MC_TESTER_PLUGINS_C_SOURCES
        ${MC_TESTER_PLUGINS_DIR}/memory_adapters_example.c
        ${MC_TESTER_PLUGINS_DIR}/eviction_policy_example.c
        ${MC_TESTER_PLUGINS_DIR}/cache_plugin_example.c
        ${MC_TESTER_PLUGINS_DIR}/strategy_example.c)
    list(APPEND MC_TEST_SOURCES
        ${MC_TESTER_PLUGINS_DIR}/xor_fs_adapter_example.cpp
        ${MC_TESTER_PLUGINS_C_SOURCES})
    if(NOT MSVC)
        set_source_files_properties(${MC_TESTER_PLUGINS_C_SOURCES} PROPERTIES
            COMPILE_OPTIONS "-std=c99;-Wall;-Wextra;-pedantic")
    endif()

    # Optionally compile the tester-plugins SQLite example + the fetched
    # amalgamation into the test binary so the end-to-end "sqlite" adapter path
    # is exercised (design §11.4). OFF by default - run scripts/fetch_sqlite.sh
    # then configure with -DMC_BUILD_SQLITE_EXAMPLE_TESTS=ON.
    if(MC_BUILD_SQLITE_EXAMPLE_TESTS)
        enable_language(C)
        if(NOT EXISTS ${MC_TESTER_PLUGINS_DIR}/third_party/sqlite3/sqlite3.c)
            message(FATAL_ERROR
                "MC_BUILD_SQLITE_EXAMPLE_TESTS=ON but the SQLite amalgamation is "
                "missing - run scripts/fetch_sqlite.sh first.")
        endif()
        list(APPEND MC_TEST_SOURCES
            ${MC_TESTER_PLUGINS_DIR}/sqlite_adapters_example.cpp
            ${MC_TESTER_PLUGINS_DIR}/third_party/sqlite3/sqlite3.c)
    endif()

    add_executable(mediacache_tests ${MC_TEST_SOURCES})
    target_link_libraries(mediacache_tests PRIVATE mediacache GTest::gtest_main
        nlohmann_json::nlohmann_json)
    target_include_directories(mediacache_tests PRIVATE
        ${CMAKE_CURRENT_SOURCE_DIR}/include
        ${MC_TESTER_PLUGINS_DIR}
    )
    target_compile_definitions(mediacache_tests PRIVATE
        MC_CONFORMANCE_DIR="${CMAKE_CURRENT_SOURCE_DIR}/../../conformance")

    if(MC_BUILD_SQLITE_EXAMPLE_TESTS)
        target_compile_definitions(mediacache_tests PRIVATE MEDIACACHE_SQLITE_EXAMPLE)
        target_include_directories(mediacache_tests PRIVATE
            ${MC_TESTER_PLUGINS_DIR}
            ${MC_TESTER_PLUGINS_DIR}/third_party/sqlite3)
        set_source_files_properties(
            ${MC_TESTER_PLUGINS_DIR}/third_party/sqlite3/sqlite3.c PROPERTIES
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
