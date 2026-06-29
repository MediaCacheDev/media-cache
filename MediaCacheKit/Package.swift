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
            // Bundle the vendored SQLite amalgamation + reference adapters so the
            // "sqlite" backend is selectable on iOS (design §11.4). The .c file is
            // picked up via the Sources/CMediaCache/sqlite3 symlink; the trim
            // defines mirror libmediacache/CMakeLists.txt.
            cSettings: [
                .headerSearchPath("sqlite3"),
                .define("MEDIACACHE_WITH_SQLITE"),
                .define("SQLITE_OMIT_LOAD_EXTENSION"),
                .define("SQLITE_DQS", to: "0"),
                .define("SQLITE_THREADSAFE", to: "1"),
            ],
            cxxSettings: [
                .headerSearchPath("private_headers"),
                .headerSearchPath("sqlite3"),
                .define("MEDIACACHE_WITH_SQLITE"),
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
        .target(
            name: "CMediaCacheTestSupport",
            dependencies: ["CMediaCache"],
            path: "Tests/CMediaCacheTestSupport",
            publicHeadersPath: "include"
        ),
        .testTarget(
            name: "MediaCacheKitTests",
            dependencies: ["MediaCacheKit", "CMediaCacheTestSupport"],
            path: "Tests/MediaCacheKitTests"
        ),
    ],
    cxxLanguageStandard: .cxx17
)
