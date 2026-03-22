// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "MediaCacheDemo",
    platforms: [.iOS(.v16), .macOS(.v13)],
    dependencies: [
        .package(path: "../MediaCacheKit"),
    ],
    targets: [
        .executableTarget(
            name: "MediaCacheDemo",
            dependencies: [
                .product(name: "MediaCacheKit", package: "MediaCacheKit"),
            ],
            path: "Sources"
        )
    ]
)
