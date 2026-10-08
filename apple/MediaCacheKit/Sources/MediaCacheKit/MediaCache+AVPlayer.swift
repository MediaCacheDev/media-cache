import AVFoundation
import ObjectiveC

extension MediaCache {

    /// Creates an `AVURLAsset` whose byte-range requests are routed through the
    /// media cache using a custom `mediacache://` URL scheme.
    ///
    /// For HLS URLs (`.m3u8`), the asset is created via the local HLS proxy
    /// instead of the custom scheme + resource loader delegate path.
    ///
    /// - Parameters:
    ///   - url:              Original remote URL (e.g. `https://cdn.example.com/video.mp4`).
    ///   - cacheKey:         Cache key. Defaults to `url.absoluteString`.
    ///   - contentLength:    Known file size in bytes, or `-1` if unknown.
    ///   - contentType:      UTI string (e.g. `"public.mpeg-4"`). Defaults to `"public.mpeg-4"`.
    ///   - downloadMode: `.progressive` downloads only what the player needs;
    ///                       `.full` downloads the entire file from byte 0 for
    ///                       offline caching while also streaming to the player.
    ///   - strategy:         Cache strategy. `.cacheOnly` serves only cached data (offline).
    ///   - isHLS:            Force HLS proxy path. Auto-detected from `.m3u8` extension if `nil`.
    ///   - options:          Full ``StreamingSessionOptions`` bundle. When supplied,
    ///                       its `downloadMode`/`request.strategy` win over the
    ///                       positional `downloadMode`/`strategy` args.
    /// - Returns: A configured asset ready for `AVPlayer` / `AVPlayerItem`.
    public func streamingAsset(
        for url: URL,
        cacheKey: String? = nil,
        contentLength: Int64 = -1,
        contentType: String = "public.mpeg-4",
        downloadMode: VideoDownloadMode = .progressive,
        strategy: CacheStrategy? = nil,
        isHLS: Bool? = nil,
        options: StreamingSessionOptions? = nil
    ) -> AVURLAsset {
        let useHLS = isHLS ?? (url.pathExtension.lowercased() == "m3u8")

        // When an option bundle carries an explicit strategy, it wins; else the
        // positional `strategy` arg, else the cache default.
        let resolvedStrategy = options?.request.strategy ?? strategy ?? self.strategy

        if useHLS {
            return hlsAsset(for: url, cacheKey: cacheKey, strategy: resolvedStrategy, options: options)
        }
        let resolvedCacheKey = cacheKey ?? url.absoluteString

        // A URL this SDK cannot rewrite is a reason not to cache it, not a reason
        // to kill the host app mid-playback. The player still gets a working
        // asset - straight to the origin, uncached - and the record says why.
        guard var components = URLComponents(url: url, resolvingAgainstBaseURL: false),
              let customURL = { () -> URL? in
                  components.scheme = "mediacache"
                  return components.url
              }() else {
            log.warn(LogEvents.configOptionDowngraded, [
                LogFields.field: "streamingAsset",
                LogFields.reason: "url_not_rewritable",
                LogFields.url: url.absoluteString,
                LogFields.cacheKey: resolvedCacheKey,
            ])
            return AVURLAsset(url: url)
        }

        let asset = AVURLAsset(url: customURL)
        let delegate = CacheResourceLoaderDelegate(
            cache: self,
            cacheKey: resolvedCacheKey,
            originalURL: url,
            contentLength: contentLength,
            contentType: contentType,
            downloadMode: downloadMode,
            cacheStrategy: resolvedStrategy,
            options: options
        )

        objc_setAssociatedObject(asset, &_AssociatedKeys.delegate, delegate, .OBJC_ASSOCIATION_RETAIN)

        let queue = DispatchQueue(label: "dev.mediacache.resourceloader.\(resolvedCacheKey.hashValue)")
        asset.resourceLoader.setDelegate(delegate, queue: queue)

        return asset
    }

    /// Convenience: create an `AVPlayerItem` backed by the cache.
    ///
    /// When `options.fetchAheadSeconds > 0`, the sliding fetch-ahead window is
    /// mapped to `AVPlayerItem.preferredForwardBufferDuration` (seconds). When
    /// `0`/unset, AVPlayer's automatic default is left untouched.
    public func playerItem(
        for url: URL,
        cacheKey: String? = nil,
        contentLength: Int64 = -1,
        contentType: String = "public.mpeg-4",
        downloadMode: VideoDownloadMode = .progressive,
        strategy: CacheStrategy? = nil,
        isHLS: Bool? = nil,
        options: StreamingSessionOptions? = nil
    ) -> AVPlayerItem {
        let asset = streamingAsset(for: url, cacheKey: cacheKey,
                                   contentLength: contentLength,
                                   contentType: contentType,
                                   downloadMode: downloadMode,
                                   strategy: strategy,
                                   isHLS: isHLS,
                                   options: options)
        let item = AVPlayerItem(asset: asset)
        // Map the sliding fetch-ahead window to AVPlayer's forward-buffer hint.
        // Per-session `fetchAheadSeconds` wins; otherwise inherit a NON-default
        // cache-level `fetchAheadSeconds` (bufferAheadMs). We skip the built-in
        // 10s default so AVPlayer keeps its automatic behaviour unless the app
        // deliberately configured a different window (mirrors Android, where the
        // cache-level default now drives MediaCacheDataSource's byte window too).
        if let fetchAheadSeconds = options?.fetchAheadSeconds, fetchAheadSeconds > 0 {
            item.preferredForwardBufferDuration = TimeInterval(fetchAheadSeconds)
        } else {
            let cacheDefaultMs = videoFetchAheadMsDefault
            if cacheDefaultMs > 0, cacheDefaultMs != 10000 {
                item.preferredForwardBufferDuration = TimeInterval(cacheDefaultMs) / 1000.0
            }
        }

        // `bitrate` caps ABR. AVPlayer only exposes a *hint* - the peak bit rate
        // it prefers not to exceed - so this is best-effort, not an exact cap.
        if let peak = BitrateOption.preferredPeakBitRate(options?.bitrate) {
            item.preferredPeakBitRate = peak
        }
        return item
    }

    // MARK: - HLS proxy path

    /// Create an `AVURLAsset` that plays an HLS stream through the local proxy.
    ///
    /// Each video maps to a single ``VideoMemberStore`` (one cache entry per
    /// video): the master playlist, media playlists, segments and keys are
    /// stored as members under one parent key. The proxy routes every `/playlist`,
    /// `/segment` and `/key` request to that store via a `vid` token carried in
    /// the rewritten URLs, so caching, offline replay, TTLs and the
    /// native→JS signed-URL resolver all flow through ``VideoMemberStore``.
    private func hlsAsset(for url: URL, cacheKey: String?, strategy: CacheStrategy, options: StreamingSessionOptions?) -> AVURLAsset {
        let proxy = HlsProxyServer.acquire(cache: self)
        // Explicit cache key (`options.request.cacheKey`, or a positional `cacheKey`
        // that differs from the URL) becomes the composite parent identity, so
        // distinct manifest URLs can share one video entry; otherwise derive the
        // parent key from the manifest URL (legacy - callers that pass `key ==
        // url`, e.g. the RN view's default, keep the normalizeUrl derivation).
        // The URL is still used for proxy fetches + member ids. The key also
        // serves as the proxy's per-video store lookup token (`vid`).
        let explicitCacheKey =
            options?.request.cacheKey ?? cacheKey.flatMap { $0 != url.absoluteString ? $0 : nil }
        let videoId = explicitCacheKey ?? url.absoluteString

        // A `nil` resolver on the request inherits the cache-level resolver
        // inside `createVideoMemberStore`.
        _ = proxy.acquireStore(videoId: videoId) {
            VideoMemberStoreConfig.forPlayer(request: options?.request,
                                             strategy: strategy,
                                             format: "hls",
                                             cacheKey: explicitCacheKey,
                                             videoEvictionMode: options?.videoEvictionMode,
                                             chunkSizeBytes: options?.chunkSizeBytes ?? 0)
        }

        guard let encodedURL = url.absoluteString.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed),
              let encodedVid = videoId.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed),
              let encodedStrategy = HlsProxyServer.encodeQueryValue(strategy.type),
              let proxyURL = URL(string: "\(proxy.proxyBase)/playlist?url=\(encodedURL)&base=\(encodedURL)&vid=\(encodedVid)&strategy=\(encodedStrategy)") else {
            // Same bargain as the progressive path: play it uncached rather than
            // trap. Releasing the proxy reference we just took keeps the ref
            // count honest, so the port closes when the last real player goes.
            HlsProxyServer.release()
            log.warn(LogEvents.configOptionDowngraded, [
                LogFields.field: "hlsAsset",
                LogFields.reason: "proxy_url_not_constructible",
                LogFields.url: url.absoluteString,
                LogFields.cacheKey: videoId,
            ])
            return AVURLAsset(url: url)
        }

        log.debug(LogEvents.videoSessionOpened, [
            LogFields.cacheKey: videoId,
            LogFields.url: url.absoluteString,
            LogFields.strategy: strategy.type,
            LogFields.downloadMode: "hls_proxy",
            LogFields.port: Int(proxy.port),
        ])
        return AVURLAsset(url: proxyURL)
    }

    /// Release the HLS proxy reference for this player. Call when the player is destroyed.
    public func releaseHlsProxy() {
        HlsProxyServer.release()
    }
}

/// Retrieve the `CacheResourceLoaderDelegate` associated with a streaming asset.
extension MediaCache {
    public static func resourceLoaderDelegate(for asset: AVURLAsset) -> CacheResourceLoaderDelegate? {
        objc_getAssociatedObject(asset, &_AssociatedKeys.delegate) as? CacheResourceLoaderDelegate
    }

    /// Convenience: resize the tee buffer once the player reports the video
    /// duration. Safe to call multiple times - only the first call takes effect.
    public static func resizeTee(for asset: AVURLAsset, durationMs: Double) {
        resourceLoaderDelegate(for: asset)?.resizeTee(durationMs: durationMs)
    }
}

private enum _AssociatedKeys {
    static var delegate: UInt8 = 0
}
