Pod::Spec.new do |s|
  s.name             = 'flutter_media_cache'
  s.version          = '1.0.0'
  s.summary          = 'Native media caching for Flutter (iOS), powered by libmediacache C++ core'
  s.homepage         = 'https://github.com/example/flutter_media_cache'
  s.license          = { :type => 'MIT' }
  s.author           = { 'Author' => 'author@example.com' }
  s.source           = { :path => '.' }

  s.ios.deployment_target = '13.0'

  s.source_files = [
    'Classes/**/*.{h,m,mm,cpp}',
    'libmediacache/src/**/*.cpp',
    'libmediacache/include/**/*.h'
  ]

  s.public_header_files = 'libmediacache/include/**/*.h'
  s.preserve_paths = ['Classes/vendor/**', 'libmediacache']

  s.user_target_xcconfig = {}

  s.frameworks = 'Foundation'
  s.library = 'c++'

  s.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES',
    'HEADER_SEARCH_PATHS' => '"${PODS_TARGET_SRCROOT}/libmediacache/include" "${PODS_TARGET_SRCROOT}/Classes/vendor"',
    'CLANG_CXX_LANGUAGE_STANDARD' => 'c++17',
    'GCC_PREPROCESSOR_DEFINITIONS' => '$(inherited) MEDIACACHE_IOS=1'
  }

  s.dependency 'Flutter'
end
