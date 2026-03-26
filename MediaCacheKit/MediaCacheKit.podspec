Pod::Spec.new do |s|
  s.name             = 'MediaCacheKit'
  s.version          = '1.0.0'
  s.summary          = 'iOS/macOS media caching SDK powered by libmediacache C++ core'
  s.homepage         = 'https://github.com/example/MediaCacheKit'
  s.license          = { :type => 'MIT' }
  s.author           = { 'Author' => 'author@example.com' }
  s.source           = { :path => '.' }

  s.ios.deployment_target = '13.0'

  s.source_files = [
    # C++ core (via symlink)
    'libmediacache/src/**/*.cpp',
    'libmediacache/include/**/*.h',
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

  s.public_header_files = [
    'Sources/CMediaCache/include/**/*.h',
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
      '"${PODS_TARGET_SRCROOT}/Sources/CMediaCache/include"',
      '"${PODS_TARGET_SRCROOT}/Vendor"',
    ].join(' '),
    'CLANG_CXX_LANGUAGE_STANDARD' => 'c++17',
    'GCC_PREPROCESSOR_DEFINITIONS' => '$(inherited) MEDIACACHE_IOS=1',
    'SWIFT_INCLUDE_PATHS' => '"${PODS_TARGET_SRCROOT}/Sources/CMediaCache/include"',
  }
end
