// swift-tools-version: 5.9
import PackageDescription

// Binary-artifact layout. Mirrors how downstream users of a published
// MediaCacheKit SDK would consume it via SwiftPM:
//
//   .package(url: "https://github.com/danielkpl2/media-cache", from: "1.0.0")
//
// Local test-app-ios points those two .binaryTarget entries at the
// xcframeworks produced under `dist/` by `make build-xcframework`.
// This exercises the SAME ABI boundary that downstream users hit —
// pre-compiled Swift + C++ linked into a consumer binary — which was
// the whole point of the xcframework migration.
let package = Package(
    name: "MediaCacheDemo",
    platforms: [.iOS(.v16), .macOS(.v13)],
    targets: [
        .binaryTarget(
            name: "CMediaCache",
            path: "../dist/CMediaCache.xcframework"
        ),
        .binaryTarget(
            name: "MediaCacheKit",
            path: "../dist/MediaCacheKit.xcframework"
        ),
        .executableTarget(
            name: "MediaCacheDemo",
            dependencies: ["MediaCacheKit", "CMediaCache"],
            path: "Sources"
        ),
        // Demonstrates how a real app ships its own C++ `CachePlugin`
        // subclasses. Sources are a symlink to the shared
        // `tester-plugins/demo_plugins.cpp` (used by every other tester
        // app too). The flat-header copy at dist/mediacache-headers/
        // (also produced by build_xcframework.sh) lets this Clang
        // target resolve `#include <CMediaCache/mediacache/cache_plugin.h>`
        // via a plain -I search path — SPM's .binaryTarget exposes
        // framework Headers/ to Swift import but NOT to dependent
        // Clang C/C++ targets.
        .target(
            name: "DemoPlugins",
            dependencies: ["MediaCacheKit", "CMediaCache"],
            path: "DemoPlugins",
            publicHeadersPath: "include",
            cxxSettings: [
                .headerSearchPath("../../dist/mediacache-headers"),
            ]
        ),
        .testTarget(
            name: "DemoPluginsE2ETests",
            dependencies: ["MediaCacheKit", "CMediaCache", "DemoPlugins"],
            path: "Tests/DemoPluginsE2ETests"
        ),
    ],
    cxxLanguageStandard: .cxx17
)
