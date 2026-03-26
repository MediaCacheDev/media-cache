cmake_minimum_required(VERSION 3.16)
project(cached_video_player_jni LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)

set(LIBMEDIACACHE_DIR "${CMAKE_CURRENT_SOURCE_DIR}/../../../../../libmediacache")

add_library(cached_video_player_jni SHARED jni_bridge.cpp)

target_include_directories(cached_video_player_jni PRIVATE
    "${LIBMEDIACACHE_DIR}/include"
)

target_link_libraries(cached_video_player_jni PRIVATE log)
