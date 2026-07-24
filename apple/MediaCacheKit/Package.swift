// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "MediaCacheKit",
    platforms: [.iOS(.v15), .macOS(.v12), .tvOS(.v15)],
    products: [
        .library(name: "MediaCacheKit", targets: ["MediaCacheKit"]),
    ],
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
