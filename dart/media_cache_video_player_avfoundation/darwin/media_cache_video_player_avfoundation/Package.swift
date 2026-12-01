// swift-tools-version: 5.9

// Copyright 2013 The Flutter Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

import PackageDescription

let package = Package(
  name: "media_cache_video_player_avfoundation",
  platforms: [
    .iOS("15.0"),
  ],
  products: [
    // Flutter links each plugin by its name with hyphens for underscores.
    .library(
      name: "media-cache-video-player-avfoundation",
      targets: ["media_cache_video_player_avfoundation"])
  ],
  dependencies: [
    .package(name: "FlutterFramework", path: "../FlutterFramework"),
    // The range is written by scripts/bump_versions.sh from versions.env.
    .package(url: "https://github.com/MediaCacheDev/media-cache", "1.0.0"..<"2.0.0"),
  ],
  targets: [
    .target(
      name: "media_cache_video_player_avfoundation",
      dependencies: [
        .target(name: "media_cache_video_player_avfoundation_ios"),
        .product(name: "FlutterFramework", package: "FlutterFramework"),
        .product(name: "MediaCacheKit", package: "media-cache"),
      ],
      resources: [
        .process("Resources")
      ],
      cSettings: [
        .headerSearchPath("include/media_cache_video_player_avfoundation")
      ]
    ),
    .target(
      name: "media_cache_video_player_avfoundation_ios",
      dependencies: [
        .product(name: "FlutterFramework", package: "FlutterFramework"),
      ],
      cSettings: [
        .headerSearchPath(
          "../media_cache_video_player_avfoundation/include/media_cache_video_player_avfoundation")
      ]
    ),
  ]
)
