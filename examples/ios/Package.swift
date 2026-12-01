// swift-tools-version: 5.9
import PackageDescription

// ────────────────────────────────────────────────────────────────────
//  examples/ios - local SwiftPM consumer (LOCAL DEV ONLY)
// ────────────────────────────────────────────────────────────────────
//
// This Package.swift exercises the SAME `.binaryTarget` ABI boundary
// that downstream users hit (pre-compiled Swift + C++ linked into a
// consumer binary), but uses `path:` refs into the in-repo `dist/`
// directory instead of `url:`+`checksum:` against a GitHub Release.
//
// In other words: this is a path-based local mirror, equivalent in
// spirit to `npm install file:../tarball.tgz` - fast dev loop, no
// network, but does NOT exercise SwiftPM's binary-download or sha256
// checksum-verification code paths. Real consumers' `.binaryTarget`
// entries are `url:`+`checksum:`-based; ours are `path:`-based.
//
// Source rebuild: `make build-xcframework` (regenerates dist/*.xcframework).
//
// ── How public users actually install media-cache ──────────────────
//
// SwiftPM (Apple, no extra tool, ships with Xcode 11+):
//
//     // Package.swift
//     dependencies: [
//         .package(url: "https://github.com/MediaCacheDev/media-cache",
//                  from: "1.0.0"),
//     ],
//     targets: [
//         .target(
//             name: "YourApp",
//             dependencies: [
//                 .product(name: "MediaCacheKit", package: "media-cache"),
//             ]
//         ),
//     ]
//
//     // …or via Xcode → File → Add Package Dependencies → URL above.
//
// CocoaPods (third-party Ruby gem, popular in legacy/cross-platform apps):
//
//     # Podfile
//     platform :ios, '15.0'
//     target 'YourApp' do
//       use_frameworks!
//       pod 'MediaCacheKit', '~> 1.0'
//     end
//
//     $ pod install && open YourApp.xcworkspace
//
// Both install paths resolve to the same xcframeworks hosted on the
// matching GitHub Release - `make publish` pushes both indexes on
// every tagged release. See README §"SwiftPM vs CocoaPods - which
// should I use?" for the decision matrix; in short, new Swift-first
// apps tend to prefer SwiftPM, existing Podfile-based apps stay on
// CocoaPods, and React Native / Capacitor / Flutter consumers
// always go through CocoaPods (their iOS dep layer is Pods-based).
//
// ── Why examples/ios stays on path: refs ───────────────────────────
//
// The cross-platform test apps (test-app-{rn,ionic,flutter}) already
// exercise the public CocoaPods install path 1:1 via their iOS
// Podfiles, which `source` from `~/.cocoapods/repos/media-cache-local/`
// - populated by `make publish-local-pods` on every release-build.
// The path-based SwiftPM ref here is the cheapest possible way to
// keep a pure-SwiftPM iOS test target alive without standing up a
// local SwiftPM "registry" (bare git repo + HTTP server hosting
// xcframework zips) - which is doable but ~300 lines of new daemon
// infrastructure for one test app. See README §"How it will be
// published" for the full local/public mapping across all 5
// channels (SwiftPM, CocoaPods, Maven, npm, pub.dev).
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
        // via a plain -I search path - SPM's .binaryTarget exposes
        // framework Headers/ to Swift import but NOT to dependent
        // Clang C/C++ targets.
        // Also compiles the example SQLite adapter (sqlite_adapters_example.cpp)
        // + a fetched SQLite amalgamation (sqlite3.c) - both symlinks into the
        // shared tester-plugins/ + its git-ignored third_party/sqlite3/ fetch
        // dir. SQLite is NOT bundled in MediaCacheKit (design §11.4); run
        // `scripts/fetch_sqlite.sh` at the repo root before `swift build`.
        //
        // `dist-headers` is an in-package symlink → ../../dist/mediacache-headers
        // (the flat-header copy emitted by build_xcframework.sh). SwiftPM
        // rejects a `.headerSearchPath` that lexically escapes the package
        // root, so we point at the symlink (which lives inside the target)
        // rather than at `../../dist/...` directly - same trick the sqlite3.c
        // symlink uses. Run `make build-xcframework` before `swift build` so
        // the symlink target exists.
        .target(
            name: "DemoPlugins",
            dependencies: ["MediaCacheKit", "CMediaCache"],
            path: "DemoPlugins",
            publicHeadersPath: "include",
            cSettings: [
                .headerSearchPath("."),
                .define("SQLITE_OMIT_LOAD_EXTENSION"),
                .define("SQLITE_DQS", to: "0"),
                .define("SQLITE_THREADSAFE", to: "1"),
            ],
            cxxSettings: [
                .headerSearchPath("dist-headers"),
                .headerSearchPath("."),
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
