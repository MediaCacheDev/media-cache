import XCTest
import Network
@testable import MediaCacheKit

/**
 * Cookies on Apple platforms.
 *
 * `URLSession` has always done this for us - its default configuration shares
 * the app's `HTTPCookieStorage`, so a `Set-Cookie` is stored and presented on
 * the next request without the cache being involved. What is new, and what
 * these tests are actually for, is the two ways of *not* getting that: the
 * `cookies: false` switch, and a `Cookie` header the caller supplied, which
 * must survive rather than be overwritten from storage.
 *
 * Cookie storage is process-wide and keyed by host, not by port, so every
 * server here shares `127.0.0.1` with every other test in the suite. Both
 * setUp and tearDown clear it, so these tests neither inherit a session nor
 * leave one behind.
 */

// MARK: - Scoped HTTP Server

/// Records the `Cookie` header of each request and answers from a queue.
/// `TestHTTPServer` in `MediaCacheTests.swift` is private to that file, and
/// none of the existing copies record request headers.
private final class CookieTestServer {
    private var listener: NWListener!
    private let queue = DispatchQueue(label: "cookie-test-http", attributes: .concurrent)
    private let lock = NSLock()
    private var responses: [(body: Data, setCookie: String?)] = []
    private var cookieHeaders: [String: String?] = [:]
    var port: UInt16 { listener.port!.rawValue }

    func enqueue(_ body: String, setCookie: String? = nil) {
        lock.lock(); defer { lock.unlock() }
        responses.append((Data(body.utf8), setCookie))
    }

    /// The `Cookie` header seen on the request for `path`; the outer optional
    /// distinguishes "never requested" from the inner "sent no cookie".
    func cookieSent(on path: String) -> String?? {
        lock.lock(); defer { lock.unlock() }
        return cookieHeaders[path]
    }

    func start() throws {
        listener = try NWListener(using: .tcp, on: .any)
        let ready = DispatchSemaphore(value: 0)
        listener.stateUpdateHandler = { if case .ready = $0 { ready.signal() } }
        listener.newConnectionHandler = { [weak self] c in self?.handle(c) }
        listener.start(queue: queue)
        ready.wait()
    }

    func stop() { listener.cancel() }

    func url(_ path: String) -> String { "http://127.0.0.1:\(port)\(path)" }

    private func handle(_ conn: NWConnection) {
        conn.start(queue: queue)
        conn.receive(minimumIncompleteLength: 1, maximumLength: 65536) { [weak self] data, _, _, _ in
            guard let self else { conn.cancel(); return }
            let request = String(data: data ?? Data(), encoding: .utf8) ?? ""

            self.lock.lock()
            if let path = CookieTestServer.path(of: request) {
                self.cookieHeaders[path] = CookieTestServer.header("Cookie", in: request)
            }
            let response = self.responses.isEmpty
                ? (body: Data("no response queued".utf8), setCookie: nil)
                : self.responses.removeFirst()
            self.lock.unlock()

            var head = "HTTP/1.1 200 OK\r\n"
            head += "Content-Length: \(response.body.count)\r\n"
            head += "Connection: close\r\n"
            if let setCookie = response.setCookie { head += "Set-Cookie: \(setCookie)\r\n" }
            head += "\r\n"

            var packet = Data(head.utf8)
            packet.append(response.body)
            conn.send(content: packet, completion: .contentProcessed { _ in conn.cancel() })
        }
    }

    private static func path(of request: String) -> String? {
        guard let line = request.split(separator: "\r\n").first else { return nil }
        let parts = line.split(separator: " ")
        return parts.count >= 2 ? String(parts[1]) : nil
    }

    private static func header(_ name: String, in request: String) -> String? {
        for line in request.split(separator: "\r\n").dropFirst() {
            let pair = line.split(separator: ":", maxSplits: 1)
            guard pair.count == 2,
                  pair[0].caseInsensitiveCompare(name) == .orderedSame else { continue }
            return pair[1].trimmingCharacters(in: .whitespaces)
        }
        return nil
    }
}

// MARK: - Tests

final class CookieTests: XCTestCase {
    private var server: CookieTestServer!
    private var basePath: String!

    override func setUp() {
        super.setUp()
        clearStoredCookies()
        server = CookieTestServer()
        try! server.start()
        basePath = NSTemporaryDirectory() + "test_cookies_\(ProcessInfo.processInfo.globallyUniqueString)"
    }

    override func tearDown() {
        server.stop()
        try? FileManager.default.removeItem(atPath: basePath)
        clearStoredCookies()
        super.tearDown()
    }

    private func clearStoredCookies() {
        let storage = HTTPCookieStorage.shared
        for cookie in storage.cookies ?? [] where cookie.domain.contains("127.0.0.1") {
            storage.deleteCookie(cookie)
        }
    }

    private func makeCache(cookies: Bool = true) -> MediaCache {
        MediaCache(config: CacheConfig(
            basePath: basePath,
            maxSizeBytes: 10 * 1024 * 1024,
            defaultStrategy: .networkFirst,
            cookies: cookies
        ))
    }

    func testSessionFromOneResponseIsPresentedOnTheNext() async throws {
        server.enqueue("login-ok", setCookie: "sid=abc123; Path=/")
        server.enqueue("payload")
        let cache = makeCache()

        _ = try await cache.get(server.url("/login")).value
        _ = try await cache.get(server.url("/asset.bin")).value

        XCTAssertEqual(server.cookieSent(on: "/asset.bin") ?? nil, "sid=abc123")
    }

    func testCookiesOffSendsNothingAndLearnsNothing() async throws {
        server.enqueue("login-ok", setCookie: "sid=abc123; Path=/")
        server.enqueue("payload")
        let cache = makeCache(cookies: false)

        _ = try await cache.get(server.url("/login")).value
        _ = try await cache.get(server.url("/asset.bin")).value

        XCTAssertEqual(server.cookieSent(on: "/asset.bin") ?? nil, nil,
                       "storage is detached from this cache, so nothing was stored to replay")
        XCTAssertTrue((HTTPCookieStorage.shared.cookies ?? [])
                        .allSatisfy { !$0.domain.contains("127.0.0.1") },
                      "and nothing reached the app-wide storage either")
    }

    // `URLSession` overwrites a request's `Cookie` header from storage unless
    // the request opts out. A caller who names the cookie has decided.
    func testCallerSuppliedCookieIsNotReplacedByStorage() async throws {
        server.enqueue("login-ok", setCookie: "sid=from-storage; Path=/")
        server.enqueue("payload")
        let cache = makeCache()

        _ = try await cache.get(server.url("/login")).value
        _ = try await cache.get(server.url("/asset.bin"),
                                options: GetOptions(headers: ["Cookie": "sid=chosen-by-caller"])).value

        XCTAssertEqual(server.cookieSent(on: "/asset.bin") ?? nil, "sid=chosen-by-caller")
    }

    func testCallerSuppliedCookieWorksWithTheStoreOff() async throws {
        server.enqueue("payload")
        let cache = makeCache(cookies: false)

        _ = try await cache.get(server.url("/asset.bin"),
                                options: GetOptions(headers: ["Cookie": "sid=manual"])).value

        XCTAssertEqual(server.cookieSent(on: "/asset.bin") ?? nil, "sid=manual")
    }
}
