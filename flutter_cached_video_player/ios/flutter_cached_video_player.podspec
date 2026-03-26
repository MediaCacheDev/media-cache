Pod::Spec.new do |s|
  s.name             = 'flutter_cached_video_player'
  s.version          = '1.0.0'
  s.summary          = 'Cache-backed video player for Flutter using AVPlayer, powered by libmediacache'
  s.homepage         = 'https://github.com/example/flutter_cached_video_player'
  s.license          = { :type => 'MIT' }
  s.author           = { 'Author' => 'author@example.com' }
  s.source           = { :path => '.' }

  s.ios.deployment_target = '13.0'

  s.source_files = 'Classes/**/*.{h,m,mm}'
  s.public_header_files = 'Classes/CachedVideoPlayerPlugin.h'

  s.frameworks = 'AVFoundation', 'CoreMedia', 'CoreVideo', 'QuartzCore'

  s.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES',
    'CLANG_CXX_LANGUAGE_STANDARD' => 'c++17'
  }

  s.dependency 'Flutter'
  s.dependency 'MediaCacheKit'
end
