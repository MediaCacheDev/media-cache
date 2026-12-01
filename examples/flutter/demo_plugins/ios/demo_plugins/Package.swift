// swift-tools-version: 5.9

import PackageDescription

let package = Package(
    name: "demo_plugins",
    platforms: [
        .iOS("15.0"),
    ],
    products: [
        .library(name: "demo-plugins", targets: ["demo_plugins"]),
    ],
    dependencies: [
        .package(name: "FlutterFramework", path: "../FlutterFramework"),
        // The same package media_cache depends on, so SwiftPM links one copy
        // of the core and the factories register into the registry it uses.
        .package(url: "https://github.com/MediaCacheDev/media-cache", "1.0.0"..<"2.0.0"),
    ],
    targets: [
        .target(
            name: "demo_plugins",
            dependencies: [
                .product(name: "FlutterFramework", package: "FlutterFramework"),
                .product(name: "CMediaCache", package: "media-cache"),
            ],
            cSettings: [
                // Trims the SQLite amalgamation the example adapter compiles.
                .define("SQLITE_OMIT_LOAD_EXTENSION"),
                .define("SQLITE_DQS", to: "0"),
                .define("SQLITE_THREADSAFE", to: "1"),
            ]
        ),
    ],
    cLanguageStandard: .c11,
    cxxLanguageStandard: .cxx17
)
