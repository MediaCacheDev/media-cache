import Foundation
import Network

/// Lightweight HTTP proxy on `127.0.0.1` that serves rewritten HLS playlists
/// and caches segments through `MediaCache`.
///
/// Uses `NWListener` (Network.framework, iOS 12+, zero external deps).
/// Reference-counted: starts on first HLS player, stops when last is released.
public final class HlsProxyServer {

    // MARK: - Singleton & ref-counting

    private static let lock = NSLock()
    private static var instance: HlsProxyServer?
    private static var refCount = 0

    /// Acquire a running proxy tied to the given cache. Increments the reference count.
    public static func acquire(cache: MediaCache) -> HlsProxyServer {
        lock.lock()
        defer { lock.unlock() }

        if let existing = instance {
            refCount += 1
            return existing
        }
        let server = HlsProxyServer(cache: cache)
        server.start()
        instance = server
        refCount = 1
        return server
    }

    /// Decrement the reference count; stops the proxy when it reaches zero.
    public static func release() {
        lock.lock()
        defer { lock.unlock() }
        guard refCount > 0 else { return }
        refCount -= 1
        if refCount == 0 {
            instance?.stop()
            instance = nil
        }
    }

    // MARK: - Properties

    let cache: MediaCache
    private var listener: NWListener?
    private let queue = DispatchQueue(label: "dev.mediacache.hlsproxy", qos: .userInitiated)

    /// The port the proxy is listening on (available after `start()`).
    public private(set) var port: UInt16 = 0

    /// Random per-instance path segment every request must start with.
    ///
    /// Loopback is shared by every process on the device, and the `vid` token is
    /// the master playlist URL - guessable. Without this, another process could
    /// read cached segments through the proxy, or make it fetch with the app's
    /// configured headers.
    private let secret: String = (0..<16)
        .map { _ in String(format: "%02x", UInt8.random(in: .min ... .max)) }
        .joined()

    /// The proxy origin plus its secret, e.g. `http://127.0.0.1:54321/3f9a…`.
    /// Every URL handed to a player is built from this.
    public var proxyBase: String { "http://127.0.0.1:\(port)/\(secret)" }

    // MARK: - Per-video member stores

    /// One ``VideoMemberStore`` per video (keyed by the master playlist URL =
    /// `videoId`). Every `/playlist`, `/segment` and `/key` request carries a
    /// `vid` token so it routes to the right store ("one cache entry per video").
    /// The proxy is a shared singleton, so requests are otherwise stateless.
    private let storesLock = NSLock()
    private var stores: [String: VideoMemberStore] = [:]

    /// Return the existing store for `videoId`, or create one via `makeConfig`
    /// and register it. Idempotent - safe to call once per asset.
    @discardableResult
    func acquireStore(videoId: String, makeConfig: () -> VideoMemberStoreConfig) -> VideoMemberStore {
        storesLock.lock()
        defer { storesLock.unlock() }
        if let existing = stores[videoId] { return existing }
        let store = cache.createVideoMemberStore(makeConfig())
        stores[videoId] = store
        return store
    }

    /// Look up the store for a `vid` token (nil if none registered).
    func videoStore(forVideoId videoId: String) -> VideoMemberStore? {
        storesLock.lock()
        defer { storesLock.unlock() }
        return stores[videoId]
    }

    // MARK: - Init

    private init(cache: MediaCache) {
        self.cache = cache
        self.log = cache.log
    }

    /// The proxy is a singleton shared by every HLS player, so it logs through
    /// whichever cache acquired it first - the same one whose bytes it serves.
    private let log: MediaCacheLog

    // MARK: - Lifecycle

    private func start() {
        do {
            let params = NWParameters.tcp
            // Bind to the loopback interface (lo0). `acceptLocalOnly` restricts to
            // the local *link*, which on the iOS simulator EXCLUDES loopback - so
            // AVPlayer's inbound 127.0.0.1 connection was dropped at the NW layer
            // before any HTTP request reached us (client saw NSURLError -1005; the
            // proxy never logged a request). macOS tolerated `acceptLocalOnly`,
            // which is why the host-run native HLS tests passed and only the iOS
            // simulator (RN e2e) surfaced it. `requiredInterfaceType = .loopback`
            // accepts 127.0.0.1 clients and keeps the proxy off the wider network.
            params.requiredInterfaceType = .loopback
            listener = try NWListener(using: params, on: .any)
        } catch {
            log.error(LogEvents.videoProxyFailed, [
                LogFields.reason: "listener_create_failed",
                LogFields.error: error.localizedDescription,
            ])
            return
        }

        // `acquire()` → `hlsAsset` reads `port` synchronously to build the
        // asset URL, but NWListener binds asynchronously - without blocking
        // here the first player gets a `http://127.0.0.1:0/…` URL and fails
        // with "Could not connect to the server".
        let bound = DispatchSemaphore(value: 0)

        listener?.stateUpdateHandler = { [weak self] state in
            switch state {
            case .ready:
                if let port = self?.listener?.port?.rawValue {
                    self?.port = port
                    self?.log.info(LogEvents.videoProxyStarted, [LogFields.port: Int(port)])
                }
                bound.signal()
            case .failed(let err):
                self?.log.error(LogEvents.videoProxyFailed, [
                    LogFields.reason: "listener_failed",
                    LogFields.error: err.localizedDescription,
                ])
                self?.listener?.cancel()
                bound.signal()
            default:
                break
            }
        }

        listener?.newConnectionHandler = { [weak self] connection in
            self?.handleConnection(connection)
        }

        listener?.start(queue: queue)

        if bound.wait(timeout: .now() + 5) == .timedOut {
            // The caller is about to hand a player `http://127.0.0.1:0/…`, which
            // fails with "could not connect to the server" and no other clue.
            log.error(LogEvents.videoProxyFailed, [
                LogFields.reason: "bind_timeout",
                LogFields.durationMs: 5000,
            ])
        }
    }

    func stop() {
        let released = port
        listener?.cancel()
        listener = nil
        port = 0
        // Release per-video stores before the owning cache is torn down - they
        // borrow the cache's composite/range storage + HTTP client.
        storesLock.lock()
        stores.removeAll()
        storesLock.unlock()
        log.info(LogEvents.videoProxyStopped, [LogFields.port: Int(released)])
    }

    // MARK: - Connection handling

    private func handleConnection(_ connection: NWConnection) {
        connection.start(queue: queue)
        receiveHTTPRequest(connection)
    }

    private func receiveHTTPRequest(_ connection: NWConnection) {
        connection.receive(minimumIncompleteLength: 1, maximumLength: 65536) { [weak self] data, _, isComplete, _ in
            guard let self = self, let data = data, !data.isEmpty else {
                connection.cancel()
                return
            }
            guard let requestString = String(data: data, encoding: .utf8) else {
                self.sendError(connection, status: 400, message: "Bad Request")
                return
            }

            self.routeRequest(requestString, connection: connection)

            if isComplete {
                connection.cancel()
            }
        }
    }

    // MARK: - Routing

    private func routeRequest(_ raw: String, connection: NWConnection) {
        guard let firstLine = raw.components(separatedBy: "\r\n").first else {
            sendError(connection, status: 400, message: "Bad Request")
            return
        }
        let parts = firstLine.split(separator: " ", maxSplits: 2)
        guard parts.count >= 2 else {
            sendError(connection, status: 400, message: "Bad Request")
            return
        }
        let method = String(parts[0])
        let path = String(parts[1])

        guard method == "GET" else {
            sendError(connection, status: 405, message: "Method Not Allowed")
            return
        }

        guard let url = URL(string: path, relativeTo: URL(string: proxyBase)) else {
            sendError(connection, status: 400, message: "Bad Request")
            return
        }

        let components = URLComponents(url: url, resolvingAgainstBaseURL: true)
        let queryItems = components?.queryItems ?? []
        let params = Dictionary(queryItems.compactMap { item -> (String, String)? in
            guard let val = item.value else { return nil }
            return (item.name, val)
        }, uniquingKeysWith: { _, last in last })

        guard let routePath = Self.stripSecret(components?.path ?? path, secret: secret) else {
            sendError(connection, status: 404, message: "Not Found")
            return
        }

        switch routePath {
        case "/playlist":
            handlePlaylist(params: params, connection: connection)
        case "/segment":
            handleSegment(params: params, connection: connection)
        case "/key":
            handleKey(params: params, connection: connection)
        default:
            sendError(connection, status: 404, message: "Not Found")
        }
    }

    /// `/<secret>/playlist` → `/playlist`; nil when the first segment isn't the
    /// secret. Compared in constant time, so response timing doesn't leak how
    /// much of a guess was right.
    static func stripSecret(_ path: String, secret: String) -> String? {
        let segments = path.split(separator: "/", maxSplits: 1, omittingEmptySubsequences: false)
        guard segments.count == 2, segments[0].isEmpty else { return nil }
        let rest = segments[1].split(separator: "/", maxSplits: 1, omittingEmptySubsequences: false)
        let candidate = Array(rest[0].utf8)
        let expected = Array(secret.utf8)
        guard candidate.count == expected.count else { return nil }
        var diff: UInt8 = 0
        for (a, b) in zip(candidate, expected) { diff |= a ^ b }
        guard diff == 0 else { return nil }
        return rest.count == 2 ? "/" + rest[1] : "/"
    }

    // MARK: - /playlist

    private func handlePlaylist(params: [String: String], connection: NWConnection) {
        guard let urlString = params["url"],
              let playlistURL = URL(string: urlString) else {
            sendError(connection, status: 400, message: "Missing url param")
            return
        }

        // Carry the `vid` token + strategy onto every rewritten child URL so
        // segments/keys/media-playlists route back to the same per-video store.
        let videoId = params["vid"]
        let store = videoId.flatMap { self.videoStore(forVideoId: $0) }
        var extraParts: [String] = []
        if let strategy = params["strategy"].flatMap(Self.encodeQueryValue) {
            extraParts.append("strategy=\(strategy)")
        }
        if let videoId = videoId,
           let encodedVid = videoId.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) {
            extraParts.append("vid=\(encodedVid)")
        }
        let extraQuery = extraParts.isEmpty ? nil : extraParts.joined(separator: "&")

        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            guard let self = self else { return }

            do {
                // Cache the ORIGINAL playlist as a `manifest` member (the first
                // manifest establishes the master / parent key). Rewrite a fresh
                // copy on every serve since the proxy port is dynamic.
                let data: Data
                if let store = store {
                    store.note(url: urlString, isManifest: true)
                    data = try store.fetchThrough(url: urlString, kind: .manifest)
                } else {
                    // Defensive fallback: no store registered (should not happen
                    // for the proxy-driven path) - fetch the playlist live.
                    data = try Data(contentsOf: playlistURL)
                }
                guard let text = String(data: data, encoding: .utf8) else {
                    self.sendError(connection, status: 502, message: "Invalid playlist encoding")
                    return
                }
                let rewritten = HlsPlaylistRewriter.rewrite(text, baseURL: playlistURL, proxyBase: self.proxyBase, extraQuery: extraQuery)
                let body = Data(rewritten.utf8)
                self.sendResponse(connection, status: 200, contentType: "application/vnd.apple.mpegurl", body: body)
            } catch {
                self.log.warn(LogEvents.videoMemberFailed, [
                    LogFields.memberId: playlistURL,
                    LogFields.url: playlistURL,
                    LogFields.reason: "playlist_fetch_failed",
                    LogFields.error: error.localizedDescription,
                ])
                self.sendError(connection, status: 502, message: "Playlist fetch failed: \(error.localizedDescription)")
            }
        }
    }

    // MARK: - /segment

    private func handleSegment(params: [String: String], connection: NWConnection) {
        guard let urlString = params["url"] else {
            sendError(connection, status: 400, message: "Missing url param")
            return
        }
        let strategy = Self.parseStrategy(params["strategy"])
        let store = params["vid"].flatMap { self.videoStore(forVideoId: $0) }

        Task.detached(priority: .userInitiated) { [weak self] in
            guard let self = self else { return }

            do {
                let data: Data
                if let store = store {
                    data = try store.fetchThrough(url: urlString, kind: .segment)
                } else {
                    data = try await self.fetchSegmentData(url: urlString, strategy: strategy)
                }
                let contentType = HlsContentType.from(urlString: urlString)
                self.sendResponse(connection, status: 200, contentType: contentType, body: data)
            } catch {
                self.log.warn(LogEvents.videoMemberFailed, [
                    LogFields.memberId: urlString,
                    LogFields.url: urlString,
                    LogFields.reason: "segment_fetch_failed",
                    LogFields.error: error.localizedDescription,
                ])
                self.sendError(connection, status: 502, message: "Segment fetch failed")
            }
        }
    }

    // MARK: - /key

    private func handleKey(params: [String: String], connection: NWConnection) {
        guard let urlString = params["url"] else {
            sendError(connection, status: 400, message: "Missing url param")
            return
        }
        let strategy = Self.parseStrategy(params["strategy"])
        let store = params["vid"].flatMap { self.videoStore(forVideoId: $0) }

        Task.detached(priority: .userInitiated) { [weak self] in
            guard let self = self else { return }

            do {
                let data: Data
                if let store = store {
                    data = try store.fetchThrough(url: urlString, kind: .key)
                } else {
                    data = try await self.fetchSegmentData(url: urlString, strategy: strategy)
                }
                self.sendResponse(connection, status: 200, contentType: "application/octet-stream", body: data)
            } catch {
                self.log.warn(LogEvents.videoMemberFailed, [
                    LogFields.memberId: urlString,
                    LogFields.url: urlString,
                    LogFields.reason: "key_fetch_failed",
                    LogFields.error: error.localizedDescription,
                ])
                self.sendError(connection, status: 502, message: "Key fetch failed")
            }
        }
    }

    /// `nil` (the cache's own resolution) when the URL carries no strategy.
    private static func parseStrategy(_ raw: String?) -> CacheStrategy? {
        guard let raw, !raw.isEmpty else { return nil }
        return CacheStrategy(type: raw)
    }

    private static let queryValueAllowed = CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "-._~"))

    /// Strict enough for a query *value*: `.urlQueryAllowed` keeps `&` and `=`.
    static func encodeQueryValue(_ value: String) -> String? {
        value.addingPercentEncoding(withAllowedCharacters: queryValueAllowed)
    }

    // MARK: - HTTP Response helpers

    private func sendResponse(_ connection: NWConnection, status: Int, contentType: String, body: Data) {
        let statusText = httpStatusText(status)
        let header = "HTTP/1.1 \(status) \(statusText)\r\n" +
                     "Content-Type: \(contentType)\r\n" +
                     "Content-Length: \(body.count)\r\n" +
                     "Access-Control-Allow-Origin: *\r\n" +
                     "Connection: close\r\n\r\n"
        var responseData = Data(header.utf8)
        responseData.append(body)

        connection.send(content: responseData, completion: .contentProcessed { _ in
            connection.cancel()
        })
    }

    func sendError(_ connection: NWConnection, status: Int, message: String) {
        let body = Data(message.utf8)
        sendResponse(connection, status: status, contentType: "text/plain", body: body)
    }

    private func httpStatusText(_ code: Int) -> String {
        switch code {
        case 200: return "OK"
        case 400: return "Bad Request"
        case 404: return "Not Found"
        case 405: return "Method Not Allowed"
        case 502: return "Bad Gateway"
        default:  return "Error"
        }
    }
}

// MARK: - Content-Type mapping

enum HlsContentType {
    static func from(urlString: String) -> String {
        let lower = urlString.lowercased()
        if lower.hasSuffix(".ts") { return "video/MP2T" }
        if lower.hasSuffix(".m4s") { return "video/iso.segment" }
        if lower.hasSuffix(".mp4") { return "video/mp4" }
        if lower.hasSuffix(".aac") { return "audio/aac" }
        if lower.hasSuffix(".m3u8") { return "application/vnd.apple.mpegurl" }
        if lower.hasSuffix(".vtt") || lower.hasSuffix(".webvtt") { return "text/vtt" }
        return "application/octet-stream"
    }
}
