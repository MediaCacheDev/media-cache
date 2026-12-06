// swift-tools-version: 5.9
//
// SwiftPM root manifest - public binary distribution
// ───────────────────────────────────────────────────
//
// This is the root `Package.swift` consumed by SwiftPM users that add
// `media-cache` as a dependency:
//
//     .package(url: "https://github.com/MediaCacheDev/media-cache", from: "1.0.0")
//
// SwiftPM resolves a single `Package.swift` per git URL at the repo root
// (it cannot point at a subfolder), so this manifest exposes BOTH
// xcframeworks as `.binaryTarget(url:, checksum:)` entries hosted on the
// matching GitHub Release. Mirrors the Firebase-iOS / Sentry-iOS layout
// of "monorepo with a thin root manifest that wraps prebuilt
// xcframeworks". Source-form Swift development still happens against
// `MediaCacheKit/Package.swift` - that's where contributors run
// `swift test` and where the source of truth for the Swift API lives.
//
// ── How this file is maintained ────────────────────────────────────
//
// The `binaryTargetURL` and `binaryTargetChecksum` constants below are
// written by `scripts/publish_release.sh` on every tagged release. The
// script:
//   1. Verifies `dist/{CMediaCache,MediaCacheKit}.xcframework.zip` exist
//      (rebuilds via `make build-xcframework` if not).
//   2. Computes SHA256 of each zip via `swift package compute-checksum`.
//   3. Templates the new URL + checksum into this file.
//   4. Commits the change as `chore(release): v<X>`.
//   5. Tags the commit `v<X>` and pushes the tag.
//   6. Creates the GitHub Release with both zips attached as assets.
//
// HEAD between releases therefore always pins the *most recently
// published* version's URL + checksum - which is what you want, because
// `swift package resolve` against any commit reachable from `main`
// downloads a real, verifiable artefact. When working against an
// in-repo checkout, contributors point at `MediaCacheKit/Package.swift`
// (source form, no binary download) - see the test apps under
// `examples/ios/` for an example.
//
// ── Pre-1.0.0 placeholders ────────────────────────────────────────
//
// Until `scripts/publish_release.sh 1.0.0` lands the first real GitHub
// Release, the URLs below 404 and the checksums are zeros - `swift
// package resolve` will fail with a checksum mismatch. This is the
// desired pre-release state: there is no consumer-facing distribution
// to download yet. The publish script flips this to a real release on
// first run, and the file becomes self-validating from that point on.

import PackageDescription

// Bumped by `scripts/publish_release.sh` on every release.
private let mediaCacheVersion = "1.0.0"

// `https://github.com/<owner>/<repo>` - the canonical SwiftPM consumer
// URL. Hard-coded rather than read from the env so this manifest is
// fully self-contained when SwiftPM clones the repo into its checkouts
// directory.
private let releaseURLPrefix =
    "https://github.com/MediaCacheDev/media-cache/releases/download"

private func binaryTargetURL(_ artifact: String) -> String {
    "\(releaseURLPrefix)/v\(mediaCacheVersion)/\(artifact).xcframework.zip"
}

// ── Checksums ──────────────────────────────────────────────────────
// REPLACE-ME-ON-RELEASE - overwritten by scripts/publish_release.sh.
// To compute manually:  swift package compute-checksum <artifact>.xcframework.zip
private let cmediacacheChecksum  =
    "e2a0479ab60e1d3762a6c7b6ee84089018458dd31d402eee10e65b4060c67de3"
private let mediacachekitChecksum =
    "c52af63034a422c9857f98c0fbd36fdeb389c88c4a3db0ee9adb68885a2c9581"

let package = Package(
    name: "media-cache",
    // The xcframeworks carry iOS device and simulator slices only.
    platforms: [
        .iOS(.v15),
    ],
    products: [
        // Default consumer entry - `MediaCacheKit` pulls `CMediaCache` in
        // transitively. Most users only need this one product.
        .library(
            name: "MediaCacheKit",
            targets: ["MediaCacheKit", "CMediaCache"]
        ),
        // Direct C/ObjC++ access for plugin authors writing
        // `IEvictionPolicy` / `CachePlugin` C++ subclasses against
        // `<CMediaCache/mediacache/*.h>`. Pure-Swift consumers can
        // ignore this.
        .library(
            name: "CMediaCache",
            targets: ["CMediaCache"]
        ),
    ],
    targets: [
        .binaryTarget(
            name: "CMediaCache",
            url: binaryTargetURL("CMediaCache"),
            checksum: cmediacacheChecksum
        ),
        .binaryTarget(
            name: "MediaCacheKit",
            url: binaryTargetURL("MediaCacheKit"),
            checksum: mediacachekitChecksum
        ),
    ]
)
