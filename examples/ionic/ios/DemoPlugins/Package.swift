// swift-tools-version: 5.9

// Tester-only: compiles cpp/tester-plugins into the Ionic app so the demo
// factories register at launch, and adds the DemoPluginCounters Capacitor
// plugin the Maestro flows read their counters through. Never shipped.

import PackageDescription

let package = Package(
    name: "DemoPlugins",
    platforms: [.iOS(.v15)],
    products: [
        .library(name: "DemoPlugins", targets: ["DemoPlugins"]),
    ],
    dependencies: [
        .package(url: "https://github.com/ionic-team/capacitor-swift-pm.git", "6.0.0"..<"9.0.0"),
        // The same package media-cache-capacitor depends on, so SwiftPM links
        // one copy of the core and the factories register into the registry
        // it uses.
        .package(url: "https://github.com/MediaCacheDev/media-cache", "1.0.0"..<"2.0.0"),
    ],
    targets: [
        // SwiftPM targets can't mix Swift with C-family sources. The Swift
        // plugin calls the counters by symbol (`@_silgen_name`), so this
        // target needs no public headers.
        .target(
            name: "DemoPluginsNative",
            dependencies: [
                .product(name: "CMediaCache", package: "media-cache"),
            ],
            cSettings: [
                // Trims the SQLite amalgamation the example adapter compiles.
                .define("SQLITE_OMIT_LOAD_EXTENSION"),
                .define("SQLITE_DQS", to: "0"),
                .define("SQLITE_THREADSAFE", to: "1"),
            ]
        ),
        .target(
            name: "DemoPlugins",
            dependencies: [
                "DemoPluginsNative",
                .product(name: "Capacitor", package: "capacitor-swift-pm"),
            ]
        ),
    ],
    cLanguageStandard: .c11,
    cxxLanguageStandard: .cxx17
)
