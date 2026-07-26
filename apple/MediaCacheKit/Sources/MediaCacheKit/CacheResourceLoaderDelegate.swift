import AVFoundation
import CMediaCache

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
    /// Bound to this key, so every record below carries it without repeating it.
    private let log: MediaCacheLog

    /// Known total size of the resource (-1 if unknown).
    public var contentLength: Int64

    /// UTI content type reported to AVFoundation (e.g. `"public.mpeg-4"`).
    public var contentType: String

    private let resolveOnce = DispatchQueue(label: "dev.mediacache.resolve")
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
        self.log = cache.log.with([LogFields.cacheKey: key])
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
        let mode = self.downloadMode
        let strategy = self.cacheStrategy
        log.debug(LogEvents.videoSessionOpened, [
            LogFields.downloadMode: mode == .full ? "full" : "progressive",
            LogFields.strategy: String(describing: strategy),
            LogFields.totalBytes: contentLength,
        ])
    }

    deinit {
        log.debug(LogEvents.videoSessionClosed)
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
        log.debug(LogEvents.videoPlaybackState, [LogFields.reason: "loader_cancelled"])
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

        log.trace(LogEvents.videoWindowExtended, [
            LogFields.rangeStart: offset,
            LogFields.rangeLength: end - offset,
        ])

        session.requestRange(from: offset, to: end)

        let chunkSize: Int64 = 256 * 1024
        var currentOffset = offset

        while currentOffset < end {
            if loadingRequest.isCancelled {
                log.trace(LogEvents.videoReadProgress, [
                    LogFields.rangeStart: currentOffset,
                    LogFields.reason: "cancelled",
                ])
                return
            }

            let chunkEnd = min(currentOffset + chunkSize, end)

            guard let data = nativeCache.readBlockingKey(key, start: currentOffset, end: chunkEnd) else {
                // Not a slow read: the loading request is failed here and
                // AVPlayer stops, so this is the one thing in the read loop that
                // ends playback.
                log.error(LogEvents.videoSessionFailed, [
                    LogFields.reason: "read_timeout",
                    LogFields.rangeStart: currentOffset,
                    LogFields.rangeLength: chunkEnd - currentOffset,
                ])
                loadingRequest.finishLoading(with: Self.cacheError("Read timeout"))
                return
            }

            dataRequest.respond(with: data)
            currentOffset += Int64(data.count)
        }

        log.trace(LogEvents.videoReadProgress, [
            LogFields.rangeStart: offset,
            LogFields.bytes: end - offset,
        ])
        loadingRequest.finishLoading()
    }

    /// If full download is enabled and we know the content length, request
    /// the entire file once so the download manager fetches it in the background.
    private func startFullDownloadIfNeeded() {
        guard downloadMode == .full,
              contentLength > 0,
              !fullDownloadStarted else { return }
        fullDownloadStarted = true
        log.debug(LogEvents.videoWindowExtended, [
            LogFields.rangeStart: 0,
            LogFields.rangeLength: contentLength,
            LogFields.reason: "full_mode",
        ])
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

        let timeout: TimeInterval = 10
        let startedAt = DispatchTime.now().uptimeNanoseconds

        var resolved = headContentLength(timeout: timeout)
        // Not worth a warning on its own: plenty of CDNs answer HEAD with 405
        // and are perfectly happy with a one-byte Range GET.
        var probe = "head"

        if resolved <= 0 {
            probe = "range_get"
            resolved = rangeGetContentLength(timeout: timeout)
        }

        let elapsedMs = Int64((DispatchTime.now().uptimeNanoseconds - startedAt) / 1_000_000)
        if resolved > 0 {
            contentLength = resolved
            session.setTotalSize(resolved)
            log.debug(LogEvents.videoProbeResolved, [
                LogFields.totalBytes: resolved,
                LogFields.reason: probe,
                LogFields.durationMs: elapsedMs,
            ])
        } else {
            // Playback can still work — AVPlayer asks for ranges and the engine
            // discovers the size — but seeking stays poor until it does, and
            // nothing else reports that, so it is a warning rather than a debug.
            log.warn(LogEvents.videoProbeResolved, [
                LogFields.reason: "unresolved",
                LogFields.durationMs: elapsedMs,
            ])
        }
    }

    private func headContentLength(timeout: TimeInterval) -> Int64 {
        var request = URLRequest(url: originalURL, timeoutInterval: timeout)
        request.httpMethod = "HEAD"

        let sem = DispatchSemaphore(value: 0)
        var resolved: Int64 = -1

        let task = URLSession.shared.dataTask(with: request) { [log] _, response, error in
            if let http = response as? HTTPURLResponse {
                resolved = http.expectedContentLength
            }
            // The transport error is the whole story when the probe fails —
            // an expired signature, a DNS failure, ATS refusing the origin —
            // and it used to be dropped on the floor here.
            if let error {
                log.debug(LogEvents.videoProbeResolved, [
                    LogFields.reason: "head_failed",
                    LogFields.error: String(describing: error),
                ])
            }
            sem.signal()
        }
        task.resume()

        let result = sem.wait(timeout: .now() + timeout + 2)
        if result == .timedOut {
            task.cancel()
            log.warn(LogEvents.videoProbeResolved, [
                LogFields.reason: "head_timeout",
                LogFields.durationMs: Int64(timeout * 1000),
            ])
        }
        return resolved
    }

    private func rangeGetContentLength(timeout: TimeInterval) -> Int64 {
        var request = URLRequest(url: originalURL, timeoutInterval: timeout)
        request.httpMethod = "GET"
        request.setValue("bytes=0-0", forHTTPHeaderField: "Range")

        let sem = DispatchSemaphore(value: 0)
        var resolved: Int64 = -1

        let task = URLSession.shared.dataTask(with: request) { [log] _, response, error in
            if let error {
                log.debug(LogEvents.videoProbeResolved, [
                    LogFields.reason: "range_get_failed",
                    LogFields.error: String(describing: error),
                ])
            }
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
        log.debug(LogEvents.videoTeeResized, [
            LogFields.bytes: capacity,
            LogFields.totalBytes: contentLength,
            LogFields.positionMs: durationMs,
        ])
    }

    private static func cacheError(_ message: String) -> NSError {
        NSError(domain: "MediaCacheKit", code: -1,
                userInfo: [NSLocalizedDescriptionKey: message])
    }
}
