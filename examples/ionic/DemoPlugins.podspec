Pod::Spec.new do |s|
  s.name         = "DemoPlugins"
  s.version      = "1.0.0"
  s.summary      = "Tester-only C++ CachePlugin + IEvictionPolicy factories + Capacitor bridge for test-app-ionic"
  s.description  = <<-DESC
    Compiles the shared `tester-plugins/demo_plugins.cpp` and
    `tester-plugins/demo_eviction_policies.cpp` (symlinked from
    `ios/DemoPlugins/`) into the test-app-ionic App binary so the
    four demo CachePlugin factories (xor-encrypt / hook-counter /
    key-prefix / evict-veto) and the three demo IEvictionPolicy
    factories (fifo / priority-prefix / evict-none) auto-register at
    process launch. Also ships a minimal Capacitor plugin -
    `DemoPluginCounters` - that lets Maestro flows query and reset
    both the per-hook plugin counters and the per-type policy
    counters from web-layer JS.

    Only consumed by the test app - never shipped to end users.
  DESC
  s.homepage     = "https://github.com/MediaCacheDev/media-cache"
  s.license      = "MIT"
  s.author       = { 'Daniel Kasprowicz' => '9932671+danielkpl2@users.noreply.github.com' }
  s.source       = { :git => "https://github.com/MediaCacheDev/media-cache.git", :tag => s.version }
  s.platform     = :ios, "15.0"
  s.swift_version = "5.9"

  # `.c` is included so the fetched SQLite amalgamation (ios/DemoPlugins/sqlite3.c,
  # a symlink into the git-ignored fetch dir) compiles alongside the example
  # adapter. Run `scripts/fetch_sqlite.sh` at the repo root before `pod install`.
  s.source_files = "ios/DemoPlugins/**/*.{swift,h,m,mm,cpp,c}"

  s.dependency "Capacitor"
  # MediaCacheCapacitor depends on MediaCacheKit, which transitively
  # pulls in CMediaCache.xcframework (the C++/ObjC++ core). Our plugin
  # .cpp sources `#include <CMediaCache/mediacache/...>` - CocoaPods
  # adds the framework to the -F search path so the framework-qualified
  # include resolves without extra HEADER_SEARCH_PATHS here.
  s.dependency "MediaCacheCapacitor"
  s.dependency "MediaCacheKit"

  # Matches MediaCacheKit / CMediaCache linkage - see their podspecs.
  s.static_framework = true

  s.pod_target_xcconfig = {
    "CLANG_CXX_LANGUAGE_STANDARD" => "c++17",
    "GCC_C_LANGUAGE_STANDARD"     => "c11",
    # Example SQLite adapter (design §11.4): trim the amalgamation + let the
    # example resolve "sqlite3.h" (symlinked beside it in ios/DemoPlugins).
    "GCC_PREPROCESSOR_DEFINITIONS" => "$(inherited) SQLITE_OMIT_LOAD_EXTENSION SQLITE_DQS=0 SQLITE_THREADSAFE=1",
    "HEADER_SEARCH_PATHS" => "$(inherited) \"${PODS_TARGET_SRCROOT}/ios/DemoPlugins\"",
  }
end
