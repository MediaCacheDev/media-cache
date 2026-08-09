// swift-tools-version: 5.9
import PackageDescription
import Foundation

// swift-docc-plugin is only pulled in when MEDIACACHE_BUILD_DOCS is set, which
// `scripts/gen-api.mjs` does. Declaring it unconditionally would make every
// consumer of MediaCacheKit resolve and check out a dependency they never
// build — the same reason Apple's own packages gate it this way.
let doccPlugin: [Package.Dependency] =
    ProcessInfo.processInfo.environment["MEDIACACHE_BUILD_DOCS"] != nil
        ? [.package(url: "https://github.com/apple/swift-docc-plugin", from: "1.3.0")]
        : []

let package = Package(
    name: "MediaCacheKit",
    platforms: [.iOS(.v15), .macOS(.v12), .tvOS(.v15)],
    products: [
        .library(name: "MediaCacheKit", targets: ["MediaCacheKit"]),
    ],
    dependencies: doccPlugin,
    targets: [
        .target(
            name: "CMediaCache",
            path: "Sources/CMediaCache",
            exclude: ["private_headers"],
            publicHeadersPath: "include",
            cxxSettings: [
                .headerSearchPath("private_headers"),
            ],
            linkerSettings: [
                .linkedFramework("Foundation"),
            ]
        ),
        .target(
            name: "MediaCacheKit",
            dependencies: ["CMediaCache"],
            path: "Sources/MediaCacheKit"
        ),
        // Test-only C++: plugin factories + the example SQLite adapters
        // (symlinks to tester-plugins/, incl. the fetched amalgamation — run
        // scripts/fetch_sqlite.sh once) so SqliteVideoPlaybackE2ETests can
        // exercise storageAdapterType/indexAdapterType = "sqlite".
        .target(
            name: "CMediaCacheTestSupport",
            dependencies: ["CMediaCache"],
            path: "Tests/CMediaCacheTestSupport",
            publicHeadersPath: "include",
            cSettings: [
                .headerSearchPath("."),
                .define("SQLITE_OMIT_LOAD_EXTENSION"),
                .define("SQLITE_DQS", to: "0"),
                .define("SQLITE_THREADSAFE", to: "1"),
            ],
            cxxSettings: [
                .headerSearchPath("."),
            ]
        ),
        .testTarget(
            name: "MediaCacheKitTests",
            dependencies: ["MediaCacheKit", "CMediaCacheTestSupport"],
            path: "Tests/MediaCacheKitTests"
        ),
    ],
    cxxLanguageStandard: .cxx17
)
