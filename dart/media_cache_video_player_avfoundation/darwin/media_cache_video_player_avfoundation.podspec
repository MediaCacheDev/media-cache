Pod::Spec.new do |s|
  s.name             = 'media_cache_video_player_avfoundation'
  s.version          = '2.9.4'
  s.summary          = 'iOS implementation of media_cache_video_player'
  s.description      = <<-DESC
A fork of Flutter's video_player_avfoundation that plays through MediaCacheKit.
Downloaded by pub (not CocoaPods).
                       DESC
  s.homepage         = 'https://mediacache.dev'
  s.license          = { :type => 'BSD', :file => '../LICENSE' }
  s.author           = { 'Daniel Kasprowicz' => '9932671+danielkpl2@users.noreply.github.com' }
  s.source           = { :path => '.' }
  s.documentation_url = 'https://pub.dev/packages/media_cache_video_player'
  s.source_files = 'media_cache_video_player_avfoundation/Sources/media_cache_video_player_avfoundation/**/*.{h,m,mm}'
  s.ios.source_files = 'media_cache_video_player_avfoundation/Sources/media_cache_video_player_avfoundation_ios/*'
  s.public_header_files = 'media_cache_video_player_avfoundation/Sources/media_cache_video_player_avfoundation/include/**/*.h'
  s.ios.deployment_target = '15.0'
  s.dependency 'Flutter'
  s.dependency 'MediaCacheKit', '>= 1.0.0', '< 2.0'
  s.pod_target_xcconfig = { 'DEFINES_MODULE' => 'YES' }
  s.resource_bundles = {'video_player_avfoundation_privacy' => ['media_cache_video_player_avfoundation/Sources/media_cache_video_player_avfoundation/Resources/PrivacyInfo.xcprivacy']}

  # MediaCacheKit and CMediaCache are static xcframeworks; under Flutter's
  # default `use_frameworks!` CocoaPods rejects a dynamic pod that links them.
  s.static_framework = true
end
