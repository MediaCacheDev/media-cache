import AVFoundation
import ObjectiveC

extension MediaCache {

    /// Creates an `AVURLAsset` whose byte-range requests are routed through the
    /// media cache using a custom `mediacache://` URL scheme.
    ///
    /// - Parameters:
    ///   - url:              Original remote URL (e.g. `https://cdn.example.com/video.mp4`).
    ///   - key:              Cache key. Defaults to `url.absoluteString`.
    ///   - contentLength:    Known file size in bytes, or `-1` if unknown.
    ///   - contentType:      UTI string (e.g. `"public.mpeg-4"`). Defaults to `"public.mpeg-4"`.
    ///   - prefetchStrategy: `.progressive` downloads only what the player needs;
    ///                       `.full` downloads the entire file from byte 0 for
    ///                       offline caching while also streaming to the player.
    ///   - strategy:         Cache strategy. `.cacheOnly` serves only cached data (offline).
    /// - Returns: A configured asset ready for `AVPlayer` / `AVPlayerItem`.
    public func streamingAsset(
        for url: URL,
        key: String? = nil,
        contentLength: Int64 = -1,
        contentType: String = "public.mpeg-4",
        prefetchStrategy: VideoPrefetchStrategy = .progressive,
        strategy: CacheStrategy? = nil
    ) -> AVURLAsset {
        let resolvedStrategy = strategy ?? defaultStrategy
        let resolvedKey = key ?? url.absoluteString

        guard var components = URLComponents(url: url, resolvingAgainstBaseURL: false) else {
            fatalError("MediaCacheKit: Unable to parse URL components from \(url)")
        }
        components.scheme = "mediacache"
        guard let customURL = components.url else {
            fatalError("MediaCacheKit: Unable to construct mediacache:// URL from \(url)")
        }

        let asset = AVURLAsset(url: customURL)
        let delegate = CacheResourceLoaderDelegate(
            cache: self,
            key: resolvedKey,
            originalURL: url,
            contentLength: contentLength,
            contentType: contentType,
            prefetchStrategy: prefetchStrategy,
            cacheStrategy: resolvedStrategy
        )

        objc_setAssociatedObject(asset, &_AssociatedKeys.delegate, delegate, .OBJC_ASSOCIATION_RETAIN)

        let queue = DispatchQueue(label: "com.mediacache.resourceloader.\(resolvedKey.hashValue)")
        asset.resourceLoader.setDelegate(delegate, queue: queue)

        return asset
    }

    /// Convenience: create an `AVPlayerItem` backed by the cache.
    public func playerItem(
        for url: URL,
        key: String? = nil,
        contentLength: Int64 = -1,
        contentType: String = "public.mpeg-4",
        prefetchStrategy: VideoPrefetchStrategy = .progressive,
        strategy: CacheStrategy? = nil
    ) -> AVPlayerItem {
        let asset = streamingAsset(for: url, key: key,
                                   contentLength: contentLength,
                                   contentType: contentType,
                                   prefetchStrategy: prefetchStrategy,
                                   strategy: strategy)
        return AVPlayerItem(asset: asset)
    }
}

/// Retrieve the `CacheResourceLoaderDelegate` associated with a streaming asset.
extension MediaCache {
    public static func resourceLoaderDelegate(for asset: AVURLAsset) -> CacheResourceLoaderDelegate? {
        objc_getAssociatedObject(asset, &_AssociatedKeys.delegate) as? CacheResourceLoaderDelegate
    }

    /// Convenience: resize the tee buffer once the player reports the video
    /// duration. Safe to call multiple times — only the first call takes effect.
    public static func resizeTee(for asset: AVURLAsset, durationMs: Double) {
        resourceLoaderDelegate(for: asset)?.resizeTee(durationMs: durationMs)
    }
}

private enum _AssociatedKeys {
    static var delegate: UInt8 = 0
}
