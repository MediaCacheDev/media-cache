cmake_minimum_required(VERSION 3.16)
project(mediacache_desktop_example LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)

# Build libmediacache with its reference cURL PlatformHttp. This mirrors what
# an external add_subdirectory / FetchContent consumer writes, so the example
# doubles as a check that the exported target names still work.
set(MC_BUILD_CURL_HTTP ON)

add_subdirectory(../libmediacache ${CMAKE_BINARY_DIR}/libmediacache)

add_executable(mediacache_example main.cpp)

# Brings the core, cURL, the MC_HAS_CURL definition, and both include paths.
target_link_libraries(mediacache_example PRIVATE MediaCache::curl_http)
