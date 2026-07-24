Pod::Spec.new do |s|
  s.name         = "media-cache-react-native"
  s.version      = "1.0.0"
  s.summary      = "React Native bindings for libmediacache"
  s.homepage     = "https://github.com/danielkpl2/media-cache/tree/main/media-cache-react-native"
  s.license      = "MIT"
  s.author       = { 'Daniel Kasprowicz' => '9932671+danielkpl2@users.noreply.github.com' }
  # The repo's release tags are `v$MEDIA_CACHE_NATIVE_VERSION` (the SwiftPM
  # / GitHub Release tag). Source-form podspecs check out that tag at install
  # time, so per-package version drift is allowed as long as the `v<X>` tag
  # exists in the repo. Hardcoded to "v" + s.version because that's the
  # convention `scripts/publish_release.sh` follows for every release.
  s.source       = { :git => "https://github.com/danielkpl2/media-cache.git", :tag => "v#{s.version}" }
  s.platform     = :ios, "15.0"

  s.source_files = "ios/**/*.{h,m,mm}", "cpp/**/*.{h,cpp}"
  s.public_header_files = "ios/**/*.h"
  s.pod_target_xcconfig = {
    "CLANG_CXX_LANGUAGE_STANDARD" => "c++17",
    "HEADER_SEARCH_PATHS" => "\"$(PODS_TARGET_SRCROOT)/cpp\"",
  }
  s.dependency "React-Core"
  # MediaCacheKit transitively depends on CMediaCache (the C++/ObjC++
  # core). The RN bridge's .mm files include public C++ headers as
  # `<CMediaCache/mediacache/...>`, which CocoaPods resolves via the
  # CMediaCache framework's Headers/ search path (no explicit
  # HEADER_SEARCH_PATHS needed here).
  s.dependency "MediaCacheKit"

  # Note: do NOT set `s.static_framework = true` here.
  #
  # `static_framework` is only valid on pods that ship a vendored
  # binary (our `CMediaCache` + `MediaCacheKit` podspecs do). Setting
  # it on a *source* pod like this one — which compiles .mm against
  # `React-Core` — quietly flips CocoaPods into modular-headers mode
  # for React-Core on this subgraph, while plain consumers (e.g.
  # ExpoModulesCore) still see it in non-modular mode. CocoaPods
  # resolves the conflict by splitting React-Core into two pod
  # targets (`React-Core-<hash>` + `React-Core.common`), each with
  # its own umbrella header. ExpoModulesCore then fails to compile
  # with `'React/React-Core-umbrella.h' file not found`, because the
  # un-hashed umbrella no longer exists — it's called
  # `React-Core-<hash>-umbrella.h` now.
  #
  # MediaCacheKit + CMediaCache are themselves marked
  # `static_framework = true`, which is sufficient to keep the
  # vendored-binary chain install-able under either `use_frameworks!`
  # linkage mode without pulling React-Core into the split.

  if ENV['RCT_NEW_ARCH_ENABLED'] == '1'
    install_modules_dependencies(s)
  end
end
