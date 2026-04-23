Pod::Spec.new do |s|
  s.name         = "DemoPlugins"
  s.version      = "1.0.0"
  s.summary      = "Tester-only C++ CachePlugin factories + Flutter MethodChannel bridge for test-app-flutter"
  s.description  = <<-DESC
    Compiles the shared `tester-plugins/demo_plugins.cpp` (symlinked from
    `ios/DemoPlugins/`) into the test-app-flutter iOS binary so the four
    demo plugin factories (xor-encrypt / hook-counter / key-prefix /
    evict-veto) auto-register at process launch. Also ships a minimal
    Flutter MethodChannel handler — `com.mediacache.demo.flutter/plugin_counters`
    — that lets integration_test query and reset the per-hook counters
    from Dart.

    Only consumed by the test app — never shipped to end users.
  DESC
  s.homepage     = "https://github.com/danielkpl2/media-cache"
  s.license      = "MIT"
  s.author       = { 'Daniel Kasprowicz' => '9932671+danielkpl2@users.noreply.github.com' }
  s.source       = { :git => "https://github.com/danielkpl2/media-cache.git", :tag => s.version }
  s.platform     = :ios, "15.0"

  s.source_files = "ios/DemoPlugins/**/*.{h,mm,cpp}"

  s.dependency "Flutter"
  # flutter_media_cache depends on MediaCacheKit, which transitively
  # pulls in CMediaCache.xcframework. `#include <CMediaCache/mediacache/
  # cache_plugin.h>` resolves via the framework's Headers/ over the -F
  # search path that CocoaPods threads in automatically.
  s.dependency "flutter_media_cache"
  s.dependency "MediaCacheKit"

  # Matches MediaCacheKit / CMediaCache linkage — see their podspecs.
  s.static_framework = true

  s.pod_target_xcconfig = {
    "CLANG_CXX_LANGUAGE_STANDARD" => "c++17",
    "GCC_C_LANGUAGE_STANDARD"     => "c11",
  }
end
