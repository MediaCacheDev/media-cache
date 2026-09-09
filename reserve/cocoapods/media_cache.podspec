Pod::Spec.new do |s|
  s.name             = 'media_cache'
  s.version          = '0.0.1'
  s.summary          = 'Reserved name for the MediaCache project.'
  s.description      = <<-DESC
    Placeholder 0.0.1 reserving the media_cache pod name (the Flutter plugin's
    iOS side) for the MediaCache project. The real release supersedes it.
    https://mediacache.dev
  DESC
  s.homepage         = 'https://mediacache.dev'
  s.license          = { :type => 'MIT', :file => 'LICENSE' }
  s.author           = { 'MediaCache' => 'dev@mediacache.dev' }

  git_url = ENV['MC_GIT_URL'] || 'https://github.com/MediaCacheDev/media-cache.git'
  s.source           = { :git => git_url, :tag => (ENV['MC_TAG'] || "reserve-v#{s.version}") }
  s.source_files     = 'reserve/cocoapods/Placeholder/**/*.swift'
  s.swift_version    = '5.0'
  s.ios.deployment_target = '12.0'
  s.osx.deployment_target = '10.13'
end
