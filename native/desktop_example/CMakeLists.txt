cmake_minimum_required(VERSION 3.16)
project(mediacache_desktop_example LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)

# Build libmediacache
add_subdirectory(../libmediacache ${CMAKE_BINARY_DIR}/libmediacache)

# Build the curl HTTP backend
find_package(CURL REQUIRED)

add_executable(mediacache_example
    main.cpp
    ../libmediacache/src/platform_http_curl.cpp
)

target_include_directories(mediacache_example PRIVATE
    ../libmediacache/include
    ../libmediacache/src
)

target_link_libraries(mediacache_example PRIVATE
    mediacache
    CURL::libcurl
)

target_compile_definitions(mediacache_example PRIVATE MC_HAS_CURL)
