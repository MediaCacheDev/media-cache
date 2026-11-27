cmake_minimum_required(VERSION 3.13)
set(CMAKE_VERBOSE_MAKEFILE ON)

set(LIB_LITERAL mediacache)
set(LIB_TARGET_NAME react_codegen_${LIB_LITERAL})

set(LIB_ANDROID_DIR ${CMAKE_CURRENT_SOURCE_DIR}/../../..)
set(LIB_ANDROID_GENERATED_JNI_DIR ${LIB_ANDROID_DIR}/build/generated/source/codegen/jni)
set(LIB_ANDROID_GENERATED_COMPONENTS_DIR ${LIB_ANDROID_GENERATED_JNI_DIR}/react/renderer/components/MediaCacheNativeSpec)

file(GLOB LIB_CUSTOM_SRCS CONFIGURE_DEPENDS *.cpp)
file(GLOB LIB_CODEGEN_SRCS CONFIGURE_DEPENDS ${LIB_ANDROID_GENERATED_JNI_DIR}/*.cpp ${LIB_ANDROID_GENERATED_COMPONENTS_DIR}/*.cpp)

# Shared C++ JSI installer (used by both the Android JNI shim
# `mediacache_jsi.cpp` here and iOS's `MediaCacheModule.mm` via the
# podspec's `cpp/**` glob). One source of truth, two thin platform shims.
set(LIB_SHARED_CPP_DIR ${LIB_ANDROID_DIR}/../cpp)
file(GLOB LIB_SHARED_CPP_SRCS CONFIGURE_DEPENDS ${LIB_SHARED_CPP_DIR}/*.cpp)

# `JSIWriteBytesInstaller.cpp` (in the shared cpp/ dir) calls into
# `mediacache::MediaCache::put(...)` directly from the JS thread, so the
# JNI library needs to link against the C++ core shipped inside the
# `media-cache-android` AAR (prefab `mediacache_jni`). Same mechanism the
# tester apps use; matches how iOS gets the symbols via the
# `MediaCacheKit` / `CMediaCache` framework dependency in the podspec.
find_package(media-cache REQUIRED CONFIG)

add_library(
  ${LIB_TARGET_NAME}
  SHARED
  ${LIB_CUSTOM_SRCS}
  ${LIB_CODEGEN_SRCS}
  ${LIB_SHARED_CPP_SRCS}
)

target_include_directories(
  ${LIB_TARGET_NAME}
  PUBLIC
  .
  ${LIB_SHARED_CPP_DIR}
  ${LIB_ANDROID_GENERATED_JNI_DIR}
  ${LIB_ANDROID_GENERATED_COMPONENTS_DIR}
)

if (REACTNATIVE_MERGED_SO)
  target_link_libraries(
    ${LIB_TARGET_NAME}
    fbjni
    jsi
    reactnative
    media-cache::mediacache_jni
  )
else()
  target_link_libraries(
    ${LIB_TARGET_NAME}
    fbjni
    folly_runtime
    glog
    jsi
    react_codegen_rncore
    react_debug
    react_nativemodule_core
    react_render_core
    react_render_debug
    react_render_graphics
    react_render_mapbuffer
    react_render_componentregistry
    react_utils
    rrc_view
    turbomodulejsijni
    yoga
    media-cache::mediacache_jni
  )
endif()

target_compile_options(
  ${LIB_TARGET_NAME}
  PRIVATE
  -DLOG_TAG=\"ReactNative\"
  -fexceptions
  -frtti
  -std=c++20
  -Wall
)

# 16 KB pages, which Google Play requires of apps targeting Android 15+. This
# builds with the app's NDK, and before r28 the default is 4 KB.
target_link_options(${LIB_TARGET_NAME} PRIVATE "-Wl,-z,max-page-size=16384")

target_include_directories(
  ${CMAKE_PROJECT_NAME}
  PUBLIC
  ${CMAKE_CURRENT_SOURCE_DIR}
)
