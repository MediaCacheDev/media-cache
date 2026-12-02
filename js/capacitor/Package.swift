// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    // The Capacitor CLI links a plugin's package and product by its podspec name.
    name: "MediaCacheCapacitor",
    platforms: [.iOS(.v15)],
    products: [
        .library(name: "MediaCacheCapacitor", targets: ["MediaCachePlugin"]),
    ],
    dependencies: [
        // Capacitor 6, 7 and 8; the app's Capacitor version picks one.
        .package(url: "https://github.com/ionic-team/capacitor-swift-pm.git", "6.0.0"..<"9.0.0"),
        // The range is written by scripts/bump_versions.sh from versions.env.
        .package(url: "https://github.com/MediaCacheDev/media-cache", "1.0.0"..<"2.0.0"),
    ],
    targets: [
        .target(
            name: "MediaCachePlugin",
            dependencies: [
                .product(name: "Capacitor", package: "capacitor-swift-pm"),
                .product(name: "MediaCacheKit", package: "media-cache"),
            ],
            path: "ios/Sources/MediaCachePlugin"
        ),
    ]
)
