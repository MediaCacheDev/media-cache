import Foundation

/// Media shown by the demo views (Basic Cache, Strategies, Events, Downloads).
///
/// Served by the local test-server through the same catalog the automated ops use
/// (`make fixtures`), so the demo works offline and depends on no third party.
enum DemoConfig {
    /// ~30 s, ~5 MB: long enough that download progress is watchable.
    static let videoURL = VideoSourceCatalog.mediaUrl("testvideo-long.mp4")

    /// Five visibly different frames - the galleries show them side by side.
    static let imageURLs: [URL] = (1...5).map {
        VideoSourceCatalog.mediaUrl("images/photo_0\($0).jpg")
    }
}
