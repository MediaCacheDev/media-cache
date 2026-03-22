import AVFoundation
import CMediaCache

/// Controls whether the entire file is downloaded eagerly or only the ranges
/// requested by AVPlayer.
public enum VideoPrefetchStrategy: Sendable, Hashable {
    /// Download only the byte ranges AVPlayer requests (saves bandwidth).
    case progressive
    /// Download the entire file from byte 0 while also serving AVPlayer's
    /// requests (ensures the full file is cached for offline playback).
    case fullPrefetch
}

/// `AVAssetResourceLoaderDelegate` that serves byte-range requests through the
/// media cache. Attach via `MediaCache.streamingAsset(for:key:)` or manually.
public final class CacheResourceLoaderDelegate: NSObject, AVAssetResourceLoaderDelegate {
    private let cachePtr: mc_cache_t
    private let session: mc_session_t
    private let key: String
    private let originalURL: URL
    private let prefetchStrategy: VideoPrefetchStrategy

    /// Known total size of the resource (-1 if unknown).
    public var contentLength: Int64

    /// UTI content type reported to AVFoundation (e.g. `"public.mpeg-4"`).
    public var contentType: String

    private let resolveOnce = DispatchQueue(label: "com.mediacache.resolve")
    private var contentLengthResolved = false
    private var fullPrefetchStarted = false

    public init(cache: MediaCache, key: String, originalURL: URL,
                contentLength: Int64 = -1,
                contentType: String = "public.mpeg-4",
                prefetchStrategy: VideoPrefetchStrategy = .progressive) {
        self.cachePtr = cache.nativePointer
        self.key = key
        self.originalURL = originalURL
        self.contentLength = contentLength
        self.contentType = contentType
        self.prefetchStrategy = prefetchStrategy
        self.session = mc_create_session(cache.nativePointer, key, originalURL.absoluteString)
        super.init()
    }

    deinit {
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
        mc_cancel_download(cachePtr, key)
    }

    // MARK: - Private

    private func handleLoadingRequest(_ loadingRequest: AVAssetResourceLoadingRequest) {
        resolveContentLengthIfNeeded()
        startFullPrefetchIfNeeded()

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

        mc_request_range(session, offset, end)

        let chunkSize: Int64 = 256 * 1024
        var currentOffset = offset
        var buffer = [UInt8](repeating: 0, count: Int(chunkSize))

        while currentOffset < end {
            if loadingRequest.isCancelled { return }

            let chunkEnd = min(currentOffset + chunkSize, end)
            let thisLength = Int(chunkEnd - currentOffset)

            let bytesRead = mc_read_blocking(cachePtr, key,
                                             currentOffset, chunkEnd,
                                             &buffer, thisLength)

            if bytesRead > 0 {
                dataRequest.respond(with: Data(bytes: buffer, count: Int(bytesRead)))
                currentOffset += Int64(bytesRead)
            } else {
                loadingRequest.finishLoading(with: Self.cacheError("Read timeout"))
                return
            }
        }

        loadingRequest.finishLoading()
    }

    /// If full-prefetch is enabled and we know the content length, request
    /// the entire file once so the download manager fetches it in the background.
    private func startFullPrefetchIfNeeded() {
        guard prefetchStrategy == .fullPrefetch,
              contentLength > 0,
              !fullPrefetchStarted else { return }
        fullPrefetchStarted = true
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

        // If caller already provided a known size, nothing to discover.
        if contentLength > 0 { return }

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
        }
    }

    private static func cacheError(_ message: String) -> NSError {
        NSError(domain: "MediaCacheKit", code: -1,
                userInfo: [NSLocalizedDescriptionKey: message])
    }
}
