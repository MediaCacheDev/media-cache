Pod::Spec.new do |s|
  s.name             = 'MediaCacheKit'
  s.version          = '1.0.0'
  s.summary          = 'iOS/macOS media caching SDK powered by libmediacache C++ core'
  s.homepage         = 'https://github.com/danielkpl2/media-cache/tree/main/MediaCacheKit'
  s.license          = { :type => 'MIT' }
  s.author           = { 'Daniel Kasprowicz' => '9932671+danielkpl2@users.noreply.github.com' }
  s.source           = { :path => '.' }

  s.ios.deployment_target = '13.0'

  s.source_files = [
    # C++ core (via symlink)
    'libmediacache/src/**/*.cpp',
    'libmediacache/include/**/*.h',
    # Vendored SQLite amalgamation (compiled as C) — backs the bundled
    # "sqlite" backend. sqlite_adapters.cpp is guarded by MEDIACACHE_WITH_SQLITE
    # (set in pod_target_xcconfig below).
    'libmediacache/third_party/sqlite3/sqlite3.c',
    # C bridge (URLSession adapter + C API header)
    'Sources/CMediaCache/**/*.{mm,h}',
    # Swift API
    'Sources/MediaCacheKit/**/*.swift',
  ]

  # Exclude platform-specific C++ files not relevant to iOS
  s.exclude_files = [
    'libmediacache/src/platform_http_curl.cpp',
    'libmediacache/src/platform_http_mock.cpp',
  ]

  # Listed explicitly (not via `**/*.h`) so the symlink at
  # Sources/CMediaCache/include/mediacache -> ../../libmediacache/include/mediacache
  # (added for SPM plugin-authoring visibility) does NOT accidentally drag
  # the C++17 `mediacache/*.h` headers into CocoaPods' auto-generated
  # framework umbrella — those headers can't live in a Swift-importable
  # clang module.
  #
  # C++ plugin authors reach `<mediacache/cache_plugin.h>` via the
  # HEADER_SEARCH_PATHS set in `pod_target_xcconfig` below, which is the
  # CocoaPods-native way to expose headers to C/C++/Obj-C++ consumers
  # without promoting them to the framework umbrella.
  s.public_header_files = [
    'Sources/CMediaCache/include/CMediaCache.h',
    'Sources/CMediaCache/include/MCNativeCache.h',
  ]

  s.preserve_paths = [
    'libmediacache',
    'Sources',
    'Vendor',
  ]

  s.frameworks = 'Foundation', 'AVFoundation', 'Network'
  s.library = 'c++'

  s.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES',
    'HEADER_SEARCH_PATHS' => [
      '"${PODS_TARGET_SRCROOT}/libmediacache/include"',
      '"${PODS_TARGET_SRCROOT}/libmediacache/third_party/sqlite3"',
      '"${PODS_TARGET_SRCROOT}/Sources/CMediaCache/include"',
      '"${PODS_TARGET_SRCROOT}/Vendor"',
    ].join(' '),
    'CLANG_CXX_LANGUAGE_STANDARD' => 'c++17',
    'GCC_PREPROCESSOR_DEFINITIONS' => '$(inherited) MEDIACACHE_IOS=1 MEDIACACHE_WITH_SQLITE SQLITE_OMIT_LOAD_EXTENSION SQLITE_DQS=0 SQLITE_THREADSAFE=1',
    'SWIFT_INCLUDE_PATHS' => '"${PODS_TARGET_SRCROOT}/Sources/CMediaCache/include"',
  }
end
