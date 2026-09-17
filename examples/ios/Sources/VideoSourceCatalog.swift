import Foundation

/// Swift port of the RN test app's `video-source-catalog.ts`.
///
/// One source of truth for the real, decodable media fixtures served by the Node
/// test-server (`test-server/media/*`). The manual video-tab showcase reads from
/// here so the fixture list never drifts from the cross-platform reference.
///
/// Native iOS reaches the test-server on `localhost` (the RN catalog additionally
/// maps the Android emulator loopback to `10.0.2.2`).
///
/// WebM and DASH are intentionally **omitted** from this port: WebM/VP9 has no
/// iOS decoder and AVPlayer has no DASH demuxer, so including them would force
/// per-platform gaps. Native iOS also has no E2E dependency on this file, so the
/// subset here is exactly the uniform showcase set (progressive MP4 + HLS). The
/// automated E2E suites still exercise WebM/DASH elsewhere.
struct VideoAsset {
    /// Stable id used by cache keys and the source picker.
    let id: String
    let label: String
    /// Path under `/media/`.
    let file: String
    /// RFC-6381 mime+codecs (progressive assets).
    let mimeType: String?
    /// Adaptive container hint - `"hls"`, or `nil` for progressive.
    let format: String?
    /// Ground-truth duration (seconds) from the fixture manifest.
    let approxDurationSec: Double
    /// Ground-truth byte size from the fixture manifest (progressive assets).
    let bytes: Int64?
}

enum VideoSourceCatalog {
    /// Test-server origin. Native iOS simulator reaches the host via localhost.
    static let testServer = "http://localhost:4567"

    /// Build a `/media/<file>` fixture URL, optionally throttled (kbps).
    static func mediaUrl(_ file: String, throttleKbps: Int? = nil) -> URL {
        let base = "\(testServer)/media/\(file)"
        let full = throttleKbps.map { "\(base)?__throttle_kbps=\($0)" } ?? base
        guard let url = URL(string: full) else {
            fatalError("VideoSourceCatalog: invalid media URL \(full)")
        }
        return url
    }

    /// Resolve the fixture URL for a catalog asset id.
    static func assetUrl(_ id: String, throttleKbps: Int? = nil) -> URL {
        guard let asset = assets[id] else {
            fatalError("VideoSourceCatalog: unknown asset id \(id)")
        }
        return mediaUrl(asset.file, throttleKbps: throttleKbps)
    }

    /// Progressive + adaptive fixtures, keyed by id (values from `manifest.json`).
    static let assets: [String: VideoAsset] = [
        "faststart": VideoAsset(
            id: "faststart",
            label: "MP4 faststart (moov-first)",
            file: "testvideo-faststart.mp4",
            mimeType: "video/mp4; codecs=\"avc1.4D401E, mp4a.40.2\"",
            format: nil,
            approxDurationSec: 8,
            bytes: 1_172_481
        ),
        "slowstart": VideoAsset(
            id: "slowstart",
            label: "MP4 slowstart (moov-last)",
            file: "testvideo-slowstart.mp4",
            mimeType: "video/mp4; codecs=\"avc1.4D401E, mp4a.40.2\"",
            format: nil,
            approxDurationSec: 8,
            bytes: 1_172_481
        ),
        "frag": VideoAsset(
            id: "frag",
            label: "fragmented MP4",
            file: "testvideo-frag.mp4",
            mimeType: "video/mp4; codecs=\"avc1.4D401E, mp4a.40.2\"",
            format: nil,
            approxDurationSec: 8.067,
            bytes: 1_169_170
        ),
        "long": VideoAsset(
            id: "long",
            label: "MP4 long (~30s)",
            file: "testvideo-long.mp4",
            mimeType: "video/mp4; codecs=\"avc1.4D401E, mp4a.40.2\"",
            format: nil,
            approxDurationSec: 30,
            bytes: 4_847_630
        ),
        "hls": VideoAsset(
            id: "hls",
            label: "HLS VOD (TS)",
            file: "hls/master.m3u8",
            mimeType: nil,
            format: "hls",
            approxDurationSec: 8,
            bytes: nil
        ),
    ]

    /// Assets offered in the manual video-tab showcase, in display order.
    static let showcaseAssetIds: [String] = [
        "faststart",
        "slowstart",
        "frag",
        "long",
        "hls",
    ]

    /// Whether a catalog asset is an adaptive (HLS) manifest.
    static func isAdaptive(_ id: String) -> Bool {
        assets[id]?.format != nil
    }
}
