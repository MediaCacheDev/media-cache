import AVFoundation
import CMediaCache
import os.log

private let log = OSLog(subsystem: "com.mediacache", category: "ResourceLoader")

/// Controls whether the entire file is downloaded eagerly or only the ranges
/// requested by AVPlayer.
public enum VideoDownloadMode: Sendable, Hashable {
    /// Download only the byte ranges AVPlayer requests (saves bandwidth).
    case progressive
    /// Download the entire file from byte 0 while also serving AVPlayer's
    /// requests (ensures the full file is cached for offline playback).
    case full
}

/// `AVAssetResourceLoaderDelegate` that serves byte-range requests through the
/// media cache. Attach via `MediaCache.streamingAsset(for:key:)` or manually.
public final class CacheResourceLoaderDelegate: NSObject, AVAssetResourceLoaderDelegate {
    private let nativeCache: MCNativeCache
    private let session: MCStreamingSession
    private let key: String
    private let originalURL: URL
    private let downloadMode: VideoDownloadMode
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
                downloadMode: VideoDownloadMode = .progressive,
                cacheStrategy: CacheStrategy = .cacheFirst,
                options: StreamingSessionOptions? = nil) {
        self.nativeCache = cache.nativeWrapper
        self.key = key
        self.originalURL = originalURL
        self.contentLength = contentLength
        self.contentType = contentType
        if let options {
            // Full streaming option bundle: makes the streamed video a
            // first-class cache entry (ttl/tags/headers/priority/retry/
            // resolveSignedUrl/pinned via `request`) and applies the
            // streaming-only knobs (downloadMode/prefetch/fetchAhead/
            // videoStorageMode/evictionGranularity). The bundle's downloadMode
            // and request.strategy win over the positional args.
            self.downloadMode = options.downloadMode
            self.cacheStrategy = options.request.strategy
            let cPrefetch: Int32 = (options.downloadMode == .full) ? 1 : 0
            let mcOpts = cache.makeMCStreamingOptions(options)
            self.session = cache.nativeWrapper.createSession(
                withKey: key, url: originalURL.absoluteString,
                downloadMode: cPrefetch, cacheStrategy: mcOpts.strategy,
                options: mcOpts, evictionGranularity: options.evictionGranularity)
        } else {
            self.downloadMode = downloadMode
            self.cacheStrategy = cacheStrategy
            let cPrefetch: Int32 = (downloadMode == .full) ? 1 : 0
            self.session = cache.nativeWrapper.createSession(
                withKey: key, url: originalURL.absoluteString,
                downloadMode: cPrefetch, cacheStrategy: cacheStrategy.rawValue)
        }
        super.init()
        os_log(.info, log: log, "init prefetch=%{public}@ strategy=%{public}@ contentLength=%lld key=%{public}@",
               self.downloadMode == .full ? "full" : "progressive",
               String(describing: self.cacheStrategy),
               contentLength, key)
    }

    deinit {
        os_log(.info, log: log, "deinit key=%{public}@", key)
        // Teardown: stop this session's download so its cached bytes are no
        // longer eviction-protected. In full mode playerIdle() deliberately
        // keeps the background download running (a paused player keeps
        // buffering), so without an explicit abort here the whole-file fetch
        // would stay registered in-flight and pin every byte of the key against
        // the proactive sweep. One delegate == one session per key on iOS, so
        // aborting here never disturbs another live session.
        session.abortSession()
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
        session.playerIdle()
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

        session.requestRange(from: offset, to: end)

        let chunkSize: Int64 = 256 * 1024
        var currentOffset = offset

        while currentOffset < end {
            if loadingRequest.isCancelled {
                os_log(.debug, log: log, "loading request cancelled at offset %lld key=%{public}@",
                       currentOffset, key)
                return
            }

            let chunkEnd = min(currentOffset + chunkSize, end)

            guard let data = nativeCache.readBlockingKey(key, start: currentOffset, end: chunkEnd) else {
                os_log(.error, log: log, "read timeout at offset %lld key=%{public}@",
                       currentOffset, key)
                loadingRequest.finishLoading(with: Self.cacheError("Read timeout"))
                return
            }

            dataRequest.respond(with: data)
            currentOffset += Int64(data.count)
        }

        os_log(.debug, log: log, "request complete [%lld, %lld) key=%{public}@",
               offset, end, key)
        loadingRequest.finishLoading()
    }

    /// If full download is enabled and we know the content length, request
    /// the entire file once so the download manager fetches it in the background.
    private func startFullDownloadIfNeeded() {
        guard downloadMode == .full,
              contentLength > 0,
              !fullDownloadStarted else { return }
        fullDownloadStarted = true
        os_log(.info, log: log, "full download started: range [0, %lld) key=%{public}@",
               contentLength, key)
        session.requestRange(from: 0, to: contentLength)
    }

    /// Resolves content length. Checks cache metadata first (instant), then
    /// falls back to HEAD / Range GET if the size isn't known yet.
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

        let cachedSize = nativeCache.getTotalSize(key)
        if cachedSize > 0 {
            contentLength = cachedSize
            session.setTotalSize(cachedSize)
            return
        }

        os_log(.info, log: log, "resolving content length via HEAD key=%{public}@", key)

        let timeout: TimeInterval = 10

        var resolved = headContentLength(timeout: timeout)

        if resolved <= 0 {
            os_log(.info, log: log, "HEAD failed, trying Range GET fallback key=%{public}@", key)
            resolved = rangeGetContentLength(timeout: timeout)
        }

        if resolved > 0 {
            contentLength = resolved
            session.setTotalSize(resolved)
            os_log(.info, log: log, "content length resolved: %lld bytes key=%{public}@",
                   resolved, key)
        } else {
            os_log(.error, log: log, "content length resolution failed key=%{public}@", key)
        }
    }

    private func headContentLength(timeout: TimeInterval) -> Int64 {
        var request = URLRequest(url: originalURL, timeoutInterval: timeout)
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

        let result = sem.wait(timeout: .now() + timeout + 2)
        if result == .timedOut {
            task.cancel()
            os_log(.error, log: log, "HEAD request timed out key=%{public}@", key)
        }
        return resolved
    }

    private func rangeGetContentLength(timeout: TimeInterval) -> Int64 {
        var request = URLRequest(url: originalURL, timeoutInterval: timeout)
        request.httpMethod = "GET"
        request.setValue("bytes=0-0", forHTTPHeaderField: "Range")

        let sem = DispatchSemaphore(value: 0)
        var resolved: Int64 = -1

        let task = URLSession.shared.dataTask(with: request) { _, response, _ in
            if let http = response as? HTTPURLResponse {
                // Content-Range: bytes 0-0/12345678
                if let contentRange = http.value(forHTTPHeaderField: "Content-Range"),
                   let slashIdx = contentRange.lastIndex(of: "/") {
                    let sizeStr = contentRange[contentRange.index(after: slashIdx)...]
                    if sizeStr != "*", let total = Int64(sizeStr) {
                        resolved = total
                    }
                }
                // Fallback: non-206 might still have Content-Length
                if resolved <= 0 {
                    resolved = http.expectedContentLength
                }
            }
            sem.signal()
        }
        task.resume()

        let result = sem.wait(timeout: .now() + timeout + 2)
        if result == .timedOut {
            task.cancel()
        }
        return resolved
    }

    /// Dynamically resize the in-memory tee buffer for this key based on
    /// the video's actual bitrate. Call once the player reports the duration
    /// (e.g. via `AVPlayerItem.duration` after status becomes `.readyToPlay`).
    public func resizeTee(durationMs: Double) {
        guard !teeResized, contentLength > 0, durationMs > 0 else { return }
        teeResized = true
        let capacity = nativeCache.computeTeeCapacity(Int64(contentLength), durationMs: durationMs)
        nativeCache.resizeTee(key, capacity: capacity)
        os_log(.info, log: log, "tee resized: %luKB for key=%{public}@ (%lldMB, %.0fs)",
               capacity / 1024, key, contentLength / (1024 * 1024), durationMs / 1000)
    }

    private static func cacheError(_ message: String) -> NSError {
        NSError(domain: "MediaCacheKit", code: -1,
                userInfo: [NSLocalizedDescriptionKey: message])
    }
}
