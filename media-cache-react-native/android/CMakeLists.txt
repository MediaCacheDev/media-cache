cmake_minimum_required(VERSION 3.18)
project(mediacache_rn LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)

find_package(ReactAndroid REQUIRED CONFIG)

include(FetchContent)
FetchContent_Declare(
    nlohmann_json
    GIT_REPOSITORY https://github.com/nlohmann/json.git
    GIT_TAG v3.11.3
)
FetchContent_MakeAvailable(nlohmann_json)

set(LIBMEDIACACHE_DIR ${CMAKE_CURRENT_SOURCE_DIR}/../../libmediacache)
set(MEDIACACHE_ANDROID_DIR ${CMAKE_CURRENT_SOURCE_DIR}/../../mediacache-android)
set(CPP_DIR ${CMAKE_CURRENT_SOURCE_DIR}/../cpp)

file(GLOB LIBMEDIACACHE_SOURCES "${LIBMEDIACACHE_DIR}/src/*.cpp")

add_library(mediacache_rn SHARED
    ${LIBMEDIACACHE_SOURCES}
    ${MEDIACACHE_ANDROID_DIR}/src/main/cpp/platform_http_okhttp.cpp
    ${CPP_DIR}/MediaCacheHostObject.cpp
    src/main/cpp/jsi_installer.cpp
)

target_include_directories(mediacache_rn PRIVATE
    ${LIBMEDIACACHE_DIR}/include
    ${MEDIACACHE_ANDROID_DIR}/src/main/cpp
    ${CPP_DIR}
)

target_link_libraries(mediacache_rn PRIVATE
    ReactAndroid::jsi
    nlohmann_json::nlohmann_json
    log
)
