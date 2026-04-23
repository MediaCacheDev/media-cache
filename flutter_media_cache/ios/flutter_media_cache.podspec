Pod::Spec.new do |s|
  s.name             = 'flutter_media_cache'
  s.version          = '1.0.0'
  s.summary          = 'Native media caching for Flutter (iOS), powered by libmediacache C++ core'
  s.homepage         = 'https://github.com/danielkpl2/media-cache/tree/main/flutter_media_cache'
  s.license          = { :type => 'MIT' }
  s.author           = { 'Daniel Kasprowicz' => '9932671+danielkpl2@users.noreply.github.com' }
  s.source           = { :path => '.' }

  s.ios.deployment_target = '15.0'

  # Plugin glue only — libmediacache/MediaCacheKit ship as binary
  # xcframeworks via the `MediaCacheKit` pod dependency below.
  s.source_files = 'Classes/**/*.{h,m,mm,cpp}'
  s.public_header_files = 'Classes/**/*.h'

  s.frameworks = 'Foundation'
  s.library    = 'c++'

  s.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES',
    'CLANG_CXX_LANGUAGE_STANDARD' => 'c++17',
    'GCC_PREPROCESSOR_DEFINITIONS' => '$(inherited) MEDIACACHE_IOS=1',
  }

  s.dependency 'Flutter'
  # MediaCacheKit's podspec declares s.dependency 'CMediaCache', so
  # the C++ core (and its Headers/mediacache/*.h public tree) is
  # available transitively to our plugin .mm files via
  # `#include <CMediaCache/mediacache/...>`.
  s.dependency 'MediaCacheKit'

  # MediaCacheKit + CMediaCache are vendored as static xcframeworks
  # (see scripts/build_xcframework.sh). Flutter apps use
  # `use_frameworks!`, so this pod (which transitively links both)
  # must advertise itself as a static framework — otherwise CocoaPods
  # rejects the graph with "transitive dependencies that include
  # statically linked binaries".
  s.static_framework = true
end
