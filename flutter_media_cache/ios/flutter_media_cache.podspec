Pod::Spec.new do |s|
  s.name             = 'flutter_media_cache'
  s.version          = '1.0.0'
  s.summary          = 'Native media caching for Flutter (iOS), powered by libmediacache C++ core'
  s.homepage         = 'https://github.com/example/flutter_media_cache'
  s.license          = { :type => 'MIT' }
  s.author           = { 'Author' => 'author@example.com' }
  s.source           = { :path => '.' }

  s.ios.deployment_target = '13.0'

  # Only plugin-specific glue code — libmediacache comes from MediaCacheKit
  s.source_files = 'Classes/**/*.{h,m,mm,cpp}'
  s.public_header_files = 'Classes/**/*.h'

  s.frameworks = 'Foundation'
  s.library = 'c++'

  # Resolve MediaCacheKit's root relative to the real (not symlinked) podspec
  real_podspec_dir = File.dirname(File.realpath(__FILE__))
  mediacache_kit_root = File.expand_path('../../MediaCacheKit', real_podspec_dir)

  s.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES',
    'CLANG_CXX_LANGUAGE_STANDARD' => 'c++17',
    'GCC_PREPROCESSOR_DEFINITIONS' => '$(inherited) MEDIACACHE_IOS=1',
    'HEADER_SEARCH_PATHS' => "\"#{mediacache_kit_root}/libmediacache/include\" \"#{mediacache_kit_root}/Sources/CMediaCache/include\"",
  }

  s.dependency 'Flutter'
  s.dependency 'MediaCacheKit'
end
