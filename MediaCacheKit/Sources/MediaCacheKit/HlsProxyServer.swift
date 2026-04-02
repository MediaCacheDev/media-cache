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
    private let queue = DispatchQueue(label: "com.mediacache.hlsproxy", qos: .userInitiated)

    /// The port the proxy is listening on (available after `start()`).
    public private(set) var port: UInt16 = 0

    /// The proxy origin, e.g. `http://127.0.0.1:54321`.
    public var proxyBase: String { "http://127.0.0.1:\(port)" }

    // MARK: - Init

    private init(cache: MediaCache) {
        self.cache = cache
    }

    // MARK: - Lifecycle

    private func start() {
        do {
            let params = NWParameters.tcp
            params.acceptLocalOnly = true
            listener = try NWListener(using: params, on: .any)
        } catch {
            NSLog("[HlsProxy] Failed to create NWListener: %@", error.localizedDescription)
            return
        }

        listener?.stateUpdateHandler = { [weak self] state in
            switch state {
            case .ready:
                if let port = self?.listener?.port?.rawValue {
                    self?.port = port
                    NSLog("[HlsProxy] Listening on 127.0.0.1:%d", port)
                }
            case .failed(let err):
                NSLog("[HlsProxy] Listener failed: %@", err.localizedDescription)
                self?.listener?.cancel()
            default:
                break
            }
        }

        listener?.newConnectionHandler = { [weak self] connection in
            self?.handleConnection(connection)
        }

        listener?.start(queue: queue)
    }

    func stop() {
        listener?.cancel()
        listener = nil
        port = 0
        NSLog("[HlsProxy] Stopped")
    }

    // MARK: - Connection handling

    private func handleConnection(_ connection: NWConnection) {
        connection.start(queue: queue)
        receiveHTTPRequest(connection)
    }

    private func receiveHTTPRequest(_ connection: NWConnection) {
        connection.receive(minimumIncompleteLength: 1, maximumLength: 65536) { [weak self] data, _, isComplete, error in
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

        let routePath = components?.path ?? path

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

    // MARK: - /playlist

    private func handlePlaylist(params: [String: String], connection: NWConnection) {
        guard let urlString = params["url"],
              let playlistURL = URL(string: urlString) else {
            sendError(connection, status: 400, message: "Missing url param")
            return
        }

        let extraQuery = params["strategy"].map { "strategy=\($0)" }

        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            guard let self = self else { return }

            do {
                let data = try Data(contentsOf: playlistURL)
                guard let text = String(data: data, encoding: .utf8) else {
                    self.sendError(connection, status: 502, message: "Invalid playlist encoding")
                    return
                }
                let rewritten = HlsPlaylistRewriter.rewrite(text, baseURL: playlistURL, proxyBase: self.proxyBase, extraQuery: extraQuery)
                let body = Data(rewritten.utf8)
                self.sendResponse(connection, status: 200, contentType: "application/vnd.apple.mpegurl", body: body)
            } catch {
                NSLog("[HlsProxy] Playlist fetch error: %@", error.localizedDescription)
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

        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            guard let self = self else { return }

            do {
                let data = try self.fetchSegmentData(url: urlString, strategy: strategy)
                let contentType = HlsContentType.from(urlString: urlString)
                self.sendResponse(connection, status: 200, contentType: contentType, body: data)
            } catch {
                NSLog("[HlsProxy] Segment fetch/cache error for %@: %@", urlString, error.localizedDescription)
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

        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            guard let self = self else { return }

            do {
                let data = try self.fetchSegmentData(url: urlString, strategy: strategy)
                self.sendResponse(connection, status: 200, contentType: "application/octet-stream", body: data)
            } catch {
                NSLog("[HlsProxy] Key fetch/cache error for %@: %@", urlString, error.localizedDescription)
                self.sendError(connection, status: 502, message: "Key fetch failed")
            }
        }
    }

    private static func parseStrategy(_ raw: String?) -> CacheStrategy {
        guard let raw = raw, let val = Int32(raw) else { return .cacheFirst }
        return CacheStrategy(rawValue: val) ?? .cacheFirst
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
