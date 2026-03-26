cmake_minimum_required(VERSION 3.16)
project(flutter_media_cache_native LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)

include(FetchContent)
FetchContent_Declare(
    nlohmann_json
    GIT_REPOSITORY https://github.com/nlohmann/json.git
    GIT_TAG v3.11.3
    GIT_SHALLOW TRUE
)
FetchContent_MakeAvailable(nlohmann_json)

# Collect all libmediacache source files
set(LIBMEDIACACHE_DIR "${CMAKE_CURRENT_SOURCE_DIR}/../../libmediacache")
file(GLOB MC_SOURCES "${LIBMEDIACACHE_DIR}/src/*.cpp")

set(ALL_SOURCES ${MC_SOURCES})

if(ANDROID)
    list(APPEND ALL_SOURCES
        "${CMAKE_CURRENT_SOURCE_DIR}/android/platform_http_okhttp.cpp"
        "${CMAKE_CURRENT_SOURCE_DIR}/android/flutter_mc_init.cpp"
    )
endif()

add_library(flutter_media_cache_native SHARED ${ALL_SOURCES})

target_include_directories(flutter_media_cache_native PUBLIC
    "${LIBMEDIACACHE_DIR}/include"
)

if(ANDROID)
    target_include_directories(flutter_media_cache_native PRIVATE
        "${CMAKE_CURRENT_SOURCE_DIR}/android"
    )
endif()

target_link_libraries(flutter_media_cache_native PRIVATE nlohmann_json::nlohmann_json)

find_package(Threads REQUIRED)
target_link_libraries(flutter_media_cache_native PRIVATE Threads::Threads)

if(ANDROID)
    target_link_libraries(flutter_media_cache_native PRIVATE log)
endif()

set_target_properties(flutter_media_cache_native PROPERTIES
    PUBLIC_HEADER "${LIBMEDIACACHE_DIR}/include/mediacache/mediacache.h"
    OUTPUT_NAME "mediacache"
)

if(APPLE)
    target_link_libraries(flutter_media_cache_native PRIVATE "-framework Foundation")
endif()
