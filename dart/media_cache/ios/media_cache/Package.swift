// swift-tools-version: 5.9

import PackageDescription

let package = Package(
    name: "media_cache",
    platforms: [
        .iOS("15.0"),
    ],
    products: [
        // Flutter links each plugin by its name with hyphens for underscores.
        .library(name: "media-cache", targets: ["media_cache"]),
    ],
    dependencies: [
        .package(name: "FlutterFramework", path: "../FlutterFramework"),
        // The range is written by scripts/bump_versions.sh from versions.env.
        .package(url: "https://github.com/MediaCacheDev/media-cache", "1.0.0"..<"2.0.0"),
    ],
    targets: [
        .target(
            name: "media_cache",
            dependencies: [
                .product(name: "FlutterFramework", package: "FlutterFramework"),
                .product(name: "CMediaCache", package: "media-cache"),
            ],
            cxxSettings: [
                .define("MEDIACACHE_IOS", to: "1"),
            ]
        ),
    ],
    cxxLanguageStandard: .cxx17
)
