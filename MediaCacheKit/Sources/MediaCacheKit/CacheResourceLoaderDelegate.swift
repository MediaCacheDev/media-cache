import AVFoundation
import CMediaCache
import os.log

private let log = OSLog(subsystem: "com.mediacache", category: "ResourceLoader")

/// Controls whether the entire file is downloaded eagerly or only the ranges
/// requested by AVPlayer.
public enum VideoPrefetchStrategy: Sendable, Hashable {
    /// Download only the byte ranges AVPlayer requests (saves bandwidth).
    case progressive
    /// Download the entire file from byte 0 while also serving AVPlayer's
    /// requests (ensures the full file is cached for offline playback).
    case full
}

/// `AVAssetResourceLoaderDelegate` that serves byte-range requests through the
/// media cache. Attach via `MediaCache.streamingAsset(for:key:)` or manually.
public final class CacheResourceLoaderDelegate: NSObject, AVAssetResourceLoaderDelegate {
    private let cachePtr: mc_cache_t
    private let session: mc_session_t
    private let key: String
    private let originalURL: URL
    private let prefetchStrategy: VideoPrefetchStrategy
    private let cacheStrategy: CacheStrategy

    /// Known total size of the resource (-1 if unknown).
    public var contentLength: Int64

    /// UTI content type reported to AVFoundation (e.g. `"public.mpeg-4"`).
    public var contentType: String

    private let resolveOnce = DispatchQueue(label: "com.mediacache.resolve")
    private var contentLengthResolved = false
    private var fullDownloadStarted = false
    private var teeResized = false

    public init(cache: MediaCache, key: String, originalURL: URL,
                contentLength: Int64 = -1,
                contentType: String = "public.mpeg-4",
                prefetchStrategy: VideoPrefetchStrategy = .progressive,
                cacheStrategy: CacheStrategy = .cacheFirst) {
        self.cachePtr = cache.nativePointer
        self.key = key
        self.originalURL = originalURL
        self.contentLength = contentLength
        self.contentType = contentType
        self.prefetchStrategy = prefetchStrategy
        self.cacheStrategy = cacheStrategy
        let cPrefetch: Int32 = (prefetchStrategy == .full) ? MC_PREFETCH_FULL : MC_PREFETCH_PROGRESSIVE
        self.session = mc_create_session(cache.nativePointer, key, originalURL.absoluteString,
                                           cPrefetch, cacheStrategy.rawValue)
        super.init()
        os_log(.info, log: log, "init prefetch=%{public}@ strategy=%{public}@ contentLength=%lld key=%{public}@",
               prefetchStrategy == .full ? "full" : "progressive",
               String(describing: cacheStrategy),
               contentLength, key)
    }

    deinit {
        os_log(.info, log: log, "deinit key=%{public}@", key)
        mc_destroy_session(session)
    }

    // MARK: - AVAssetResourceLoaderDelegate

    public func resourceLoader(
        _ resourceLoader: AVAssetResourceLoader,
        shouldWaitForLoadingOfRequestedResource loadingRequest: AVAssetResourceLoadingRequest
    ) -> Bool {
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            guard let self else {
                loadingRequest.finishLoading(with: Self.cacheError("Delegate deallocated"))
                return
            }
            self.handleLoadingRequest(loadingRequest)
        }
        return true
    }

    public func resourceLoader(
        _ resourceLoader: AVAssetResourceLoader,
        didCancel loadingRequest: AVAssetResourceLoadingRequest
    ) {
        os_log(.debug, log: log, "didCancel key=%{public}@", key)
        mc_session_player_idle(session)
    }

    // MARK: - Private

    private func handleLoadingRequest(_ loadingRequest: AVAssetResourceLoadingRequest) {
        resolveContentLengthIfNeeded()
        startFullDownloadIfNeeded()

        if let info = loadingRequest.contentInformationRequest {
            info.isByteRangeAccessSupported = true
            info.contentType = contentType
            if contentLength > 0 {
                info.contentLength = contentLength
            }
        }

        guard let dataRequest = loadingRequest.dataRequest else {
            loadingRequest.finishLoading()
            return
        }

        let offset = dataRequest.requestedOffset
        var end: Int64

        if dataRequest.requestsAllDataToEndOfResource, contentLength > 0 {
            end = contentLength
        } else {
            end = offset + Int64(dataRequest.requestedLength)
        }

        if contentLength > 0 {
            end = min(end, contentLength)
        }

        if end <= offset {
            loadingRequest.finishLoading()
            return
        }

        os_log(.debug, log: log, "request range [%lld, %lld) (%lld bytes) key=%{public}@",
               offset, end, end - offset, key)

        mc_request_range(session, offset, end)

        let chunkSize: Int64 = 256 * 1024
        var currentOffset = offset
        var buffer = [UInt8](repeating: 0, count: Int(chunkSize))

        while currentOffset < end {
            if loadingRequest.isCancelled {
                os_log(.debug, log: log, "loading request cancelled at offset %lld key=%{public}@",
                       currentOffset, key)
                return
            }

            let chunkEnd = min(currentOffset + chunkSize, end)
            let thisLength = Int(chunkEnd - currentOffset)

            let bytesRead = mc_read_blocking(cachePtr, key,
                                             currentOffset, chunkEnd,
                                             &buffer, thisLength)

            if bytesRead > 0 {
                dataRequest.respond(with: Data(bytes: buffer, count: Int(bytesRead)))
                currentOffset += Int64(bytesRead)
            } else {
                os_log(.error, log: log, "read timeout at offset %lld key=%{public}@",
                       currentOffset, key)
                loadingRequest.finishLoading(with: Self.cacheError("Read timeout"))
                return
            }
        }

        os_log(.debug, log: log, "request complete [%lld, %lld) key=%{public}@",
               offset, end, key)
        loadingRequest.finishLoading()
    }

    /// If full download is enabled and we know the content length, request
    /// the entire file once so the download manager fetches it in the background.
    private func startFullDownloadIfNeeded() {
        guard prefetchStrategy == .full,
              contentLength > 0,
              !fullDownloadStarted else { return }
        fullDownloadStarted = true
        os_log(.info, log: log, "full download started: range [0, %lld) key=%{public}@",
               contentLength, key)
        mc_request_range(session, 0, contentLength)
    }

    /// Issues a single HEAD request to the original URL to discover the file
    /// size. Called at most once; subsequent calls are no-ops.
    private func resolveContentLengthIfNeeded() {
        var shouldResolve = false
        resolveOnce.sync {
            if !contentLengthResolved {
                contentLengthResolved = true
                shouldResolve = true
            }
        }
        guard shouldResolve else { return }

        if contentLength > 0 { return }

        os_log(.info, log: log, "resolving content length via HEAD key=%{public}@", key)

        var request = URLRequest(url: originalURL)
        request.httpMethod = "HEAD"

        let sem = DispatchSemaphore(value: 0)
        var resolved: Int64 = -1

        let task = URLSession.shared.dataTask(with: request) { _, response, _ in
            if let http = response as? HTTPURLResponse {
                resolved = http.expectedContentLength
            }
            sem.signal()
        }
        task.resume()
        sem.wait()

        if resolved > 0 {
            contentLength = resolved
            os_log(.info, log: log, "content length resolved: %lld bytes key=%{public}@",
                   resolved, key)
        } else {
            os_log(.error, log: log, "content length resolution failed key=%{public}@", key)
        }
    }

    /// Dynamically resize the in-memory tee buffer for this key based on
    /// the video's actual bitrate. Call once the player reports the duration
    /// (e.g. via `AVPlayerItem.duration` after status becomes `.readyToPlay`).
    public func resizeTee(durationMs: Double) {
        guard !teeResized, contentLength > 0, durationMs > 0 else { return }
        teeResized = true
        let capacity = mc_compute_tee_capacity(Int64(contentLength), durationMs)
        mc_resize_tee(cachePtr, key, capacity)
        os_log(.info, log: log, "tee resized: %luKB for key=%{public}@ (%lldMB, %.0fs)",
               capacity / 1024, key, contentLength / (1024 * 1024), durationMs / 1000)
    }

    private static func cacheError(_ message: String) -> NSError {
        NSError(domain: "MediaCacheKit", code: -1,
                userInfo: [NSLocalizedDescriptionKey: message])
    }
}
