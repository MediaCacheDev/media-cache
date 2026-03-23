Pod::Spec.new do |s|
  s.name         = "media-cache-react-native"
  s.version      = "1.0.0"
  s.summary      = "React Native bindings for libmediacache"
  s.homepage     = "https://github.com/example/media-cache"
  s.license      = "MIT"
  s.author       = "MediaCache Contributors"
  s.source       = { :git => "https://github.com/example/media-cache.git", :tag => s.version }
  s.platform     = :ios, "15.0"

  s.source_files = "ios/**/*.{h,m,mm}", "cpp/**/*.{h,cpp}"
  s.dependency "React-Core"
  s.dependency "MediaCacheKit"

  s.dependency "React-callinvoker"

  s.pod_target_xcconfig = {
    "CLANG_CXX_LANGUAGE_STANDARD" => "c++17",
    "HEADER_SEARCH_PATHS" => [
      "$(PODS_ROOT)/../../libmediacache/include",
      "$(PODS_ROOT)/Headers/Private/React-jsi",
    ].join(" ")
  }
end
