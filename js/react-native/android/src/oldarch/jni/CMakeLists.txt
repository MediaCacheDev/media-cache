cmake_minimum_required(VERSION 3.13)
project(mediacache_oldarch CXX)

# Old architecture only. On the new architecture, React Native's autolinking
# builds `src/main/jni/CMakeLists.txt` into the app's native build, together
# with the codegen TurboModule provider. The old architecture has no codegen
# and no app-side native build, so this module builds the JSI installer itself.
# Same library name, so `MediaCacheModule.ensureJniLoaded` loads either one.
set(LIB_TARGET_NAME react_codegen_mediacache)

set(LIB_ANDROID_DIR ${CMAKE_CURRENT_SOURCE_DIR}/../../..)
set(LIB_MAIN_JNI_DIR ${LIB_ANDROID_DIR}/src/main/jni)
set(LIB_SHARED_CPP_DIR ${LIB_ANDROID_DIR}/../cpp)
file(GLOB LIB_SHARED_CPP_SRCS CONFIGURE_DEPENDS ${LIB_SHARED_CPP_DIR}/*.cpp)

find_package(ReactAndroid REQUIRED CONFIG)
find_package(media-cache REQUIRED CONFIG)

add_library(
  ${LIB_TARGET_NAME}
  SHARED
  ${LIB_MAIN_JNI_DIR}/mediacache_jsi.cpp
  ${LIB_SHARED_CPP_SRCS}
)

target_include_directories(${LIB_TARGET_NAME} PRIVATE ${LIB_SHARED_CPP_DIR})

target_link_libraries(
  ${LIB_TARGET_NAME}
  ReactAndroid::jsi
  media-cache::mediacache_jni
)

target_compile_options(
  ${LIB_TARGET_NAME}
  PRIVATE
  -fexceptions
  -frtti
  -std=c++20
  -Wall
)

# 16 KB pages, which Google Play requires of apps targeting Android 15+. This
# builds with the app's NDK, and before r28 the default is 4 KB.
target_link_options(${LIB_TARGET_NAME} PRIVATE "-Wl,-z,max-page-size=16384")
