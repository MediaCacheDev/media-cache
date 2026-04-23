Pod::Spec.new do |s|
  s.name         = "DemoPlugins"
  s.version      = "1.0.0"
  s.summary      = "Tester-only C++ CachePlugin factories + JS counter bridge for test-app-rn"
  s.description  = <<-DESC
    Compiles the shared `tester-plugins/demo_plugins.cpp` (symlinked from
    `ios/DemoPlugins/`) into the test-app-rn iOS binary so the four demo
    plugin factories (xor-encrypt / hook-counter / key-prefix / evict-veto)
    auto-register at process launch. Also ships a minimal React Native
    native module `DemoPluginCounters` that lets Detox tests query and
    reset the per-hook counters from JavaScript.

    Only consumed by the test app — never shipped to end users.
  DESC
  s.homepage     = "https://github.com/danielkpl2/media-cache"
  s.license      = "MIT"
  s.author       = { 'Daniel Kasprowicz' => '9932671+danielkpl2@users.noreply.github.com' }
  s.source       = { :git => "https://github.com/danielkpl2/media-cache.git", :tag => s.version }
  s.platform     = :ios, "15.0"

  s.source_files = "ios/DemoPlugins/**/*.{h,mm,cpp}"

  s.dependency "React-Core"
  # MediaCacheKit transitively pulls in CMediaCache.xcframework, which
  # exposes the public C++ plugin-author headers at
  # `CMediaCache.framework/Headers/mediacache/*.h`. CocoaPods adds the
  # framework to the -F search path automatically so the plugin
  # sources can `#include <CMediaCache/mediacache/cache_plugin.h>`.
  s.dependency "media-cache-react-native"
  s.dependency "MediaCacheKit"

  # NOTE: do NOT set `s.static_framework = true` here — same trap we
  # sidestep in `media-cache-react-native.podspec`. This is a *source*
  # pod that depends on React-Core; marking it a static framework
  # flips React-Core into modular-headers mode for this subgraph, so
  # CocoaPods splits React-Core into `React-Core-<hash>` +
  # `React-Core.common` with separate umbrella headers. ExpoModulesCore
  # then fails with `'React/React-Core-umbrella.h' file not found`.
  # DemoPlugins is built straight into the app's static-lib graph, so
  # it doesn't need to be a framework itself; the vendored-binary deps
  # (MediaCacheKit + CMediaCache) already carry `static_framework = true`
  # where it's actually required.

  s.pod_target_xcconfig = {
    "CLANG_CXX_LANGUAGE_STANDARD" => "c++17",
    "GCC_C_LANGUAGE_STANDARD"     => "c11",
  }
end
