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
        .target(
            name: "CMediaCacheTestSupport",
            dependencies: ["CMediaCache"],
            path: "Tests/CMediaCacheTestSupport",
            publicHeadersPath: "include",
            cxxSettings: [
                .headerSearchPath("../../Sources/CMediaCache/private_headers"),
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
