Pod::Spec.new do |s|
  s.name         = "demo_plugins"
  s.version      = "1.0.0"
  s.summary      = "Tester-only C++ plugin factories + Flutter MethodChannel bridge for examples/flutter"
  s.description  = <<-DESC
    Compiles the shared cpp/tester-plugins sources (symlinked into
    demo_plugins/Sources/demo_plugins) into the examples/flutter iOS app, so
    the demo factories register by name at launch, and exposes the
    `dev.mediacache.demo.flutter/plugin_counters` MethodChannel that
    integration_test reads the counters through. Flutter uses this podspec
    when Swift Package Manager is off, and demo_plugins/Package.swift when
    it's on. Never shipped to end users.
  DESC
  s.homepage     = "https://github.com/MediaCacheDev/media-cache"
  s.license      = "MIT"
  s.author       = { 'Daniel Kasprowicz' => '9932671+danielkpl2@users.noreply.github.com' }
  s.source       = { :path => '.' }
  s.platform     = :ios, "15.0"

  # `.c` is included so the fetched SQLite amalgamation (a symlink into the
  # git-ignored fetch dir) compiles alongside the example adapter. Run
  # `scripts/fetch_sqlite.sh` at the repo root before `pod install`.
  s.source_files        = "demo_plugins/Sources/demo_plugins/**/*.{h,mm,cpp,c}"
  s.public_header_files = "demo_plugins/Sources/demo_plugins/include/**/*.h"

  s.dependency "Flutter"
  # The same pod media_cache depends on, so the app links one copy of the
  # core and the factories register into the registry it uses.
  s.dependency "MediaCacheKit"

  # Matches MediaCacheKit / CMediaCache linkage - see their podspecs.
  s.static_framework = true

  s.pod_target_xcconfig = {
    "CLANG_CXX_LANGUAGE_STANDARD" => "c++17",
    "GCC_C_LANGUAGE_STANDARD"     => "c11",
    "GCC_PREPROCESSOR_DEFINITIONS" => "$(inherited) SQLITE_OMIT_LOAD_EXTENSION SQLITE_DQS=0 SQLITE_THREADSAFE=1",
  }
end
