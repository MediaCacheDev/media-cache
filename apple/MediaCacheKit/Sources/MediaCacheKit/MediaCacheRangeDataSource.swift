import CMediaCache
import Foundation

extension MediaCache {
    /// The name ``registerRangeDataSource(name:options:keyFor:)`` registers under unless given another.
    public static let rangeDataSourceName = "mediacache"

    /// Registers this cache with range-source under `name`, for the players that read through
    /// it: alpha-video and alpha-video-gpu. Give a player the name (`dataSource = name`, or
    /// `source={{ uri, dataSource: name }}` in React Native) and its files stream through the
    /// cache: fetched once, kept under its eviction, TTL and offline replay, and not stored by
    /// the player as well.
    ///
    /// - Parameters:
    ///   - name: the name players use to read through this cache; ``rangeDataSourceName`` by default
    ///   - options: the streamed entries' options; `downloadMode` is `.progressive` by default
    ///   - keyFor: the cache key for a URL, for signed URLs whose query changes; the URL itself if nil
    /// - Returns: false if the app doesn't have range-source, which those players bring
    @discardableResult
    public func registerRangeDataSource(
        name: String = MediaCache.rangeDataSourceName,
        options: StreamingSessionOptions = .init(),
        keyFor: ((URL) -> String)? = nil
    ) -> Bool {
        guard MCRangeSourceBridge.isAvailable else { return false }
        let source = MediaCacheRangeDataSource(cache: self, options: options, keyFor: keyFor)
        guard MCRangeSourceBridge.registerDataSource(source, name: name) else { return false }
        guard let previous = swapRangeSourceRegistration(name: name, source: source) else { return true }
        previous.release()
        if previous === source {
            MCRangeSourceBridge.unregisterDataSource(source, name: name)
            return false
        }
        return true
    }

    /// Undoes ``registerRangeDataSource(name:options:keyFor:)``. ``destroy()`` does this for every name.
    public func unregisterRangeDataSource(name: String = MediaCache.rangeDataSourceName) {
        guard let source = swapRangeSourceRegistration(name: name, source: nil) else { return }
        MCRangeSourceBridge.unregisterDataSource(source, name: name)
        source.release()
    }

    func unregisterRangeDataSources() {
        for name in rangeSourceRegistrationNames() {
            unregisterRangeDataSource(name: name)
        }
    }
}

/// MediaCache as a range-source data source. range-source's registry only sends it
/// `readURL:offset:length:headers:response:data:completion:`, so it declares no protocol and
/// MediaCacheKit needs no build dependency on range-source.
///
/// Reads of one file share a streaming session, as AVPlayer's loading requests do through
/// ``CacheResourceLoaderDelegate``, released a while after the last read ends.
final class MediaCacheRangeDataSource: NSObject {
    private weak var cache: MediaCache?
    private let native: MCNativeCache
    private let options: StreamingSessionOptions
    private let keyFor: ((URL) -> String)?
    private let queue = DispatchQueue(label: "dev.mediacache.range-source", qos: .userInitiated, attributes: .concurrent)
    private let lock = NSLock()
    private var streams: [String: Stream] = [:]

    private static let chunkBytes: Int64 = 256 * 1024
    private static let idleRelease: TimeInterval = 30

    private final class Stream {
        let session: MCStreamingSession
        var readers = 0
        var fullDownloadStarted = false
        var idleRelease: DispatchWorkItem?

        init(session: MCStreamingSession) {
            self.session = session
        }
    }

    /// What a read returns to range-source; it only sends it `cancel`.
    final class Read: NSObject {
        private let lock = NSLock()
        private var cancelled = false

        @objc func cancel() {
            lock.lock()
            cancelled = true
            lock.unlock()
        }

        var isCancelled: Bool {
            lock.lock()
            defer { lock.unlock() }
            return cancelled
        }
    }

    init(cache: MediaCache, options: StreamingSessionOptions, keyFor: ((URL) -> String)?) {
        self.cache = cache
        self.native = cache.nativeWrapper
        self.options = options
        self.keyFor = keyFor
    }

    @objc(readURL:offset:length:headers:response:data:completion:)
    func read(url: URL, offset: Int64, length: Int64, headers: [String: String],
              response: @escaping (Any) -> Void,
              data: @escaping (Data) -> Void,
              completion: @escaping (Error?) -> Void) -> NSObject {
        let read = Read()
        queue.async { [self] in
            guard let cache else {
                completion(Self.error("The cache was released"))
                return
            }
            let cacheKey = keyFor?(url) ?? url.absoluteString
            let stream = acquire(cacheKey: cacheKey, url: url, headers: headers, cache: cache)
            defer { release(stream, cacheKey: cacheKey) }
            let version = cache.getEntry(for: cacheKey)?.requestDefaults.version
            transfer(stream, offset: offset, length: length, read: read, version: version,
                     response: response, data: data, completion: completion)
        }
        return read
    }

    private func transfer(_ stream: Stream, offset: Int64, length: Int64, read: Read, version: String?,
                          response: @escaping (Any) -> Void,
                          data: @escaping (Data) -> Void,
                          completion: @escaping (Error?) -> Void) {
        let session = stream.session
        var size = session.totalSize()
        var end = size > 0 ? min(offset + length, size) : offset + length
        var responded = false

        func respond() {
            responded = true
            startFullDownloadIfNeeded(stream, size: size)
            if let info = MCRangeSourceBridge.dataInfo(withSize: size > 0 ? size : -1, etag: version, lastModified: nil) {
                response(info)
            }
        }

        if size > 0 { respond() }
        if offset < end { session.requestRange(from: offset, to: end) }

        var position = offset
        while position < end {
            if read.isCancelled {
                completion(Self.error("Read cancelled"))
                return
            }
            let chunkEnd = min(position + Self.chunkBytes, end)
            let bytes = native.readBlockingSession(session, fromBytes: position, toBytes: chunkEnd)
            if !responded {
                // A file not cached yet: its size came with the first response.
                size = session.totalSize()
                if size > 0 { end = min(end, size) }
                respond()
            }
            guard let bytes, !bytes.isEmpty else {
                if position >= end { break }
                completion(Self.error("Read timed out"))
                return
            }
            let usable = bytes.count > Int(end - position) ? bytes.prefix(Int(end - position)) : bytes
            data(usable)
            position += Int64(usable.count)
        }
        if !responded { respond() }
        completion(nil)
    }

    private func acquire(cacheKey: String, url: URL, headers: [String: String], cache: MediaCache) -> Stream {
        lock.lock()
        var stale: Stream?
        defer {
            lock.unlock()
            stale?.session.abortSession()
        }
        if let stream = streams[cacheKey] {
            // An idle session outlives its entry when the entry is removed (invalidated, evicted,
            // cleared), and then knows neither the file's size nor its bytes.
            if stream.readers > 0 || cache.getEntry(for: cacheKey) != nil {
                stream.readers += 1
                stream.idleRelease?.cancel()
                stream.idleRelease = nil
                return stream
            }
            stream.idleRelease?.cancel()
            streams[cacheKey] = nil
            stale = stream
        }
        let mcOptions = cache.makeMCStreamingOptions(options)
        if !headers.isEmpty {
            mcOptions.headers = mcOptions.headers.merging(headers) { _, player in player }
        }
        let session = native.createSession(
            withCacheKey: cacheKey, url: url.absoluteString,
            downloadMode: options.downloadMode == .full ? 1 : 0,
            cacheStrategy: mcOptions.strategy, options: mcOptions)
        let stream = Stream(session: session)
        stream.readers = 1
        streams[cacheKey] = stream
        return stream
    }

    private func release(_ stream: Stream, cacheKey: String) {
        lock.lock()
        defer { lock.unlock() }
        stream.readers -= 1
        guard stream.readers == 0 else { return }
        stream.session.playerIdle()
        let work = DispatchWorkItem { [weak self] in
            self?.retire(stream, cacheKey: cacheKey)
        }
        stream.idleRelease = work
        queue.asyncAfter(deadline: .now() + Self.idleRelease, execute: work)
    }

    private func retire(_ stream: Stream, cacheKey: String) {
        lock.lock()
        guard stream.readers == 0, streams[cacheKey] === stream else {
            lock.unlock()
            return
        }
        streams[cacheKey] = nil
        lock.unlock()
        stream.session.abortSession()
    }

    private func startFullDownloadIfNeeded(_ stream: Stream, size: Int64) {
        guard options.downloadMode == .full, size > 0 else { return }
        lock.lock()
        let start = !stream.fullDownloadStarted
        stream.fullDownloadStarted = true
        lock.unlock()
        if start { stream.session.requestRange(from: 0, to: size) }
    }

    /// Ends every session; reads still running fail as their sessions go.
    func release() {
        lock.lock()
        let all = Array(streams.values)
        streams.removeAll()
        lock.unlock()
        for stream in all {
            stream.idleRelease?.cancel()
            stream.session.abortSession()
        }
    }

    private static func error(_ message: String) -> NSError {
        NSError(domain: "MediaCacheKit", code: -1, userInfo: [NSLocalizedDescriptionKey: message])
    }
}
