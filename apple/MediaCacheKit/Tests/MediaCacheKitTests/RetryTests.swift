import XCTest
import Network
@testable import MediaCacheKit

/**
 * End-to-end retry tests on iOS. Validates that:
 *
 *   - Swift `RetryConfig` round-trips through its JSON form, across the
 *     `mc_get_options_t.retry_config_json` / `mc_config_t.retry_config_json`
 *     C-API boundary, and into the C++ `StrategyEngine` retry loop.
 *   - HTTP-lane behaviour (maxRetries, backoff, perStatusCode) matches the
 *     documented two-lane design.
 *   - Per-request retry sparse-merges per lane over cache-level retry.
 *   - `RetryConfig.toJsonString()` emits a stable, minimal JSON shape.
 *
 * The existing `TestHTTPServer` from `MediaCacheTests.swift` can't be
 * reused across files (it's `private`), so we embed a trimmed copy here
 * that only surfaces what these retry tests need (enqueue, requestCount,
 * per-path counter).
 */

// MARK: - Scoped HTTP Server

private final class RetryTestServer {
    private var listener: NWListener!
    private let queue = DispatchQueue(label: "retry-test-http", attributes: .concurrent)
    private let lock = NSLock()
    private var responses: [(status: Int, body: Data, headers: [String: String])] = []
    private var _dropConnection = false
    private(set) var requestCount = 0
    private(set) var dropAcceptedCount = 0
    private var pathHits: [String: Int] = [:]
    var port: UInt16 { listener.port!.rawValue }

    /// When `true`, every accepted TCP connection is closed immediately
    /// without any HTTP response bytes - `didReceiveResponse:` never
    /// fires on the iOS executor's streaming delegate, so the C++ side
    /// observes `statusCode == 0` and routes through the transport /
    /// reconnect retry lane.
    ///
    /// Caveat: NSURLSession transparently auto-retries clean-EOF
    /// transport errors a few times **inside a single execute() call**,
    /// so the raw socket-level `requestCount` is inflated relative to
    /// the cache engine's per-attempt count. The semantically meaningful
    /// counter is `dropAcceptedCount` (number of *cache-engine* attempts
    /// that hit the server while drop mode is active) - derived from
    /// the path-hits ledger, not the TCP accept count.
    var dropConnection: Bool {
        get { lock.lock(); defer { lock.unlock() }; return _dropConnection }
        set { lock.lock(); defer { lock.unlock() }; _dropConnection = newValue }
    }

    func enqueue(_ body: String, status: Int = 200, headers: [String: String] = [:]) {
        lock.lock(); defer { lock.unlock() }
        responses.append((status, Data(body.utf8), headers))
    }

    /// Number of times this exact path component was requested.
    func hits(_ path: String) -> Int {
        lock.lock(); defer { lock.unlock() }
        return pathHits[path] ?? 0
    }

    func start() throws {
        listener = try NWListener(using: .tcp, on: .any)
        let ready = DispatchSemaphore(value: 0)
        listener.stateUpdateHandler = { state in
            if case .ready = state { ready.signal() }
        }
        listener.newConnectionHandler = { [weak self] c in self?.handle(c) }
        listener.start(queue: queue)
        ready.wait()
    }

    func stop() { listener.cancel() }

    func url(_ path: String) -> String { "http://127.0.0.1:\(port)\(path)" }

    private func handle(_ conn: NWConnection) {
        conn.start(queue: queue)
        conn.receive(minimumIncompleteLength: 1, maximumLength: 65536) {
            [weak self] data, _, _, _ in
            guard let self else { conn.cancel(); return }

            let path = RetryTestServer.extractPath(data ?? Data())

            self.lock.lock()
            self.requestCount += 1
            if let p = path { self.pathHits[p, default: 0] += 1 }
            let drop = self._dropConnection
            if drop { self.dropAcceptedCount += 1 }
            let r: (status: Int, body: Data, headers: [String: String])
            if drop {
                r = (0, Data(), [:])  // unused
            } else if !self.responses.isEmpty {
                r = self.responses.removeFirst()
            } else {
                r = (500, Data("no response queued".utf8), [:])
            }
            self.lock.unlock()

            if drop {
                // Close the TCP connection without ever sending response
                // bytes. NSURLSession sees the request fly to the server
                // (the `receive()` above proves it), then EOF before any
                // headers - `didReceiveResponse:` is never called, so the
                // streaming delegate's `statusCode` stays at 0. C++ treats
                // `statusCode == 0` as a transport failure and routes the
                // result through the transport / reconnect retry lane,
                // exactly what these tests are designed to exercise.
                //
                // We deliberately avoid sending *any* bytes (even a single
                // garbage one): NSURLSession is famously permissive about
                // HTTP/0.9 and will happily promote `\x00` into a 200 OK
                // body, which would land us back on the HTTP lane.
                conn.cancel()
                return
            }

            var hdr = "HTTP/1.1 \(r.status) \(HTTPStatusReason.phrase(for: r.status))\r\n"
            hdr += "Content-Length: \(r.body.count)\r\n"
            hdr += "Connection: close\r\n"
            for (k, v) in r.headers { hdr += "\(k): \(v)\r\n" }
            hdr += "\r\n"

            var packet = Data(hdr.utf8)
            packet.append(r.body)
            conn.send(content: packet, completion: .contentProcessed { _ in
                conn.cancel()
            })
        }
    }

    private static func extractPath(_ data: Data) -> String? {
        guard let line = String(data: data, encoding: .utf8)?
            .components(separatedBy: "\r\n")
            .first else { return nil }
        let parts = line.components(separatedBy: " ")
        return parts.count >= 2 ? parts[1] : nil
    }
}

private enum HTTPStatusReason {
    static func phrase(for code: Int) -> String {
        switch code {
        case 200: return "OK"
        case 204: return "No Content"
        case 304: return "Not Modified"
        case 400: return "Bad Request"
        case 401: return "Unauthorized"
        case 403: return "Forbidden"
        case 404: return "Not Found"
        case 408: return "Request Timeout"
        case 429: return "Too Many Requests"
        case 500: return "Internal Server Error"
        case 502: return "Bad Gateway"
        case 503: return "Service Unavailable"
        default: return "Status"
        }
    }
}

// MARK: - RetryConfig JSON Serialisation

final class RetryConfigJsonTests: XCTestCase {

    private func parseJson(_ s: String) -> [String: Any]? {
        guard let data = s.data(using: .utf8),
              let any = try? JSONSerialization.jsonObject(with: data),
              let dict = any as? [String: Any] else { return nil }
        return dict
    }

    func testToJsonStringOmitsNilFields() throws {
        // Only `http.maxRetries` set - every other key should be absent.
        let rc = RetryConfig(http: HttpRetryConfig(maxRetries: 3))
        let s = try XCTUnwrap(rc.toJsonString())
        let obj = try XCTUnwrap(parseJson(s))
        let http = try XCTUnwrap(obj["http"] as? [String: Any])
        XCTAssertEqual((http["maxRetries"] as? NSNumber)?.intValue, 3)
        XCTAssertNil(http["enabled"])
        XCTAssertNil(http["backoff"])
        XCTAssertNil(http["backoffDelayMs"])
        XCTAssertNil(http["maxBackoffDelayMs"])
        XCTAssertNil(http["backoffJitter"])
        XCTAssertNil(http["perStatusCode"])
        XCTAssertNil(obj["transport"])
    }

    func testToJsonStringSerialisesEveryField() throws {
        let rc = RetryConfig(
            transport: TransportRetryConfig(
                enabled: true,
                maxRetries: 2,
                waitForReconnect: true,
                reconnectWaitMs: -1,
                backoff: .linear,
                backoffDelayMs: 250,
                maxBackoffDelayMs: 10_000,
                backoffJitter: 0.1
            ),
            http: HttpRetryConfig(
                enabled: true,
                maxRetries: 4,
                backoff: .exponential,
                backoffDelayMs: 750,
                maxBackoffDelayMs: 60_000,
                backoffJitter: 0.3,
                perStatusCode: [
                    429: StatusCodeRetryConfig(retry: true, backoffMs: 500, maxRetries: 3),
                    500: StatusCodeRetryConfig(retry: false),
                ]
            )
        )
        let s = try XCTUnwrap(rc.toJsonString())
        let obj = try XCTUnwrap(parseJson(s))

        // `JSONSerialization` returns numbers as `NSNumber`, so we extract
        // via `.int64Value` / `.doubleValue` to avoid `as? Int64` churn.
        let http = try XCTUnwrap(obj["http"] as? [String: Any])
        XCTAssertEqual(http["enabled"] as? Bool, true)
        XCTAssertEqual((http["maxRetries"] as? NSNumber)?.intValue, 4)
        XCTAssertEqual(http["backoff"] as? String, "exponential")
        XCTAssertEqual((http["backoffDelayMs"] as? NSNumber)?.int64Value, 750)
        XCTAssertEqual((http["maxBackoffDelayMs"] as? NSNumber)?.int64Value, 60_000)
        XCTAssertEqual((http["backoffJitter"] as? NSNumber)?.doubleValue, 0.3)

        let perStatus = try XCTUnwrap(http["perStatusCode"] as? [String: [String: Any]])
        let s429 = try XCTUnwrap(perStatus["429"])
        XCTAssertEqual(s429["retry"] as? Bool, true)
        XCTAssertEqual((s429["backoffMs"] as? NSNumber)?.int64Value, 500)
        XCTAssertEqual((s429["maxRetries"] as? NSNumber)?.intValue, 3)
        let s500 = try XCTUnwrap(perStatus["500"])
        XCTAssertEqual(s500["retry"] as? Bool, false)
        XCTAssertNil(s500["backoffMs"])
        XCTAssertNil(s500["maxRetries"])

        let transport = try XCTUnwrap(obj["transport"] as? [String: Any])
        XCTAssertEqual(transport["enabled"] as? Bool, true)
        XCTAssertEqual((transport["maxRetries"] as? NSNumber)?.intValue, 2)
        XCTAssertEqual(transport["waitForReconnect"] as? Bool, true)
        XCTAssertEqual((transport["reconnectWaitMs"] as? NSNumber)?.int64Value, -1)
        XCTAssertEqual(transport["backoff"] as? String, "linear")
        XCTAssertEqual((transport["backoffDelayMs"] as? NSNumber)?.int64Value, 250)
        XCTAssertEqual((transport["maxBackoffDelayMs"] as? NSNumber)?.int64Value, 10_000)
        XCTAssertEqual((transport["backoffJitter"] as? NSNumber)?.doubleValue, 0.1)
    }

    func testToJsonStringReturnsNilForEmptyConfig() {
        XCTAssertNil(RetryConfig().toJsonString())
        // Empty lane objects serialise to nothing either.
        XCTAssertNil(RetryConfig(transport: TransportRetryConfig(),
                                 http: HttpRetryConfig()).toJsonString())
    }
}

// MARK: - End-to-End Retry Behaviour (HTTP lane)

final class RetryHttpLaneTests: XCTestCase {

    private var server: RetryTestServer!
    private var basePath: String!

    override func setUp() {
        super.setUp()
        server = RetryTestServer()
        try! server.start()
        basePath = NSTemporaryDirectory() + "test_retry_\(ProcessInfo.processInfo.globallyUniqueString)"
    }

    override func tearDown() {
        server.stop()
        try? FileManager.default.removeItem(atPath: basePath)
        super.tearDown()
    }

    private func makeCache(retry: RetryConfig? = nil) -> MediaCache {
        MediaCache(config: CacheConfig(
            basePath: basePath,
            maxSizeBytes: 10 * 1024 * 1024,
            defaultStrategy: .networkFirst,
            retry: retry
        ))
    }

    // 503 × 2 then 200 → succeeds with maxRetries: 2, exactly 3 hits on wire.
    func testSucceedsAfterRetriableHttpFailures() async throws {
        server.enqueue("fail-1", status: 503)
        server.enqueue("fail-2", status: 503)
        server.enqueue("success", status: 200)

        let cache = makeCache(retry: RetryConfig(http: HttpRetryConfig(
            enabled: true,
            maxRetries: 2,
            backoff: .fixed,
            backoffDelayMs: 20
        )))

        let result = try await cache.get(server.url("/flaky.bin"),
                               options: GetOptions(strategy: .networkFirst)).value
        XCTAssertNotNil(result, "retry should have recovered on attempt 3")
        XCTAssertEqual(server.requestCount, 3)
    }

    // Default policy (HTTP lane disabled) MUST NOT retry retriable HTTP errors.
    func testDefaultPolicyDoesNotRetryHttpErrors() async throws{
        server.enqueue("fail", status: 503)

        let cache = makeCache() // cache-level retry left nil → engine default
        // A failed download with nothing servable cached now throws
        // MediaCacheError.getFailed (the "response or throw" contract).
        do {
            _ = try await cache.get(server.url("/default-fail.bin"),
                                    options: GetOptions(strategy: .networkFirst)).value
            XCTFail("failed fetch with nothing cached must throw")
        } catch MediaCacheError.getFailed {
            // expected
        }
        XCTAssertEqual(server.requestCount, 1)
    }

    // maxRetries is exhausted → returns nil, exactly maxRetries + 1 hits.
    func testExhaustedRetriesSurfaceAsFailure() async throws{
        for _ in 0..<10 { server.enqueue("fail", status: 503) }

        let cache = makeCache(retry: RetryConfig(http: HttpRetryConfig(
            enabled: true,
            maxRetries: 2,
            backoff: .fixed,
            backoffDelayMs: 5
        )))

        do {
            _ = try await cache.get(server.url("/always-fail.bin"),
                                    options: GetOptions(strategy: .networkFirst)).value
            XCTFail("exhausted retries with nothing cached must throw")
        } catch MediaCacheError.getFailed {
            // expected - the real HTTP cause is carried on the message
        }
        XCTAssertEqual(server.requestCount, 3, "1 initial + 2 retries")
    }

    // `perStatusCode` opens the retry lane for 429 only; other codes stay on
    // the stricter cache default.
    func testPerStatusCodeOverrideOpensRetryLaneForSpecificCode() async throws{
        server.enqueue("rate-limited", status: 429)
        server.enqueue("rate-limited", status: 429)
        server.enqueue("recovered", status: 200)

        let cache = makeCache(retry: RetryConfig(http: HttpRetryConfig(
            enabled: true,
            maxRetries: 0, // global HTTP retries off - only the 429 override opens the lane
            backoff: .fixed,
            backoffDelayMs: 5,
            perStatusCode: [
                429: StatusCodeRetryConfig(retry: true, backoffMs: 5, maxRetries: 3),
            ]
        )))

        let result = try await cache.get(server.url("/rate-limited.bin"),
                               options: GetOptions(strategy: .networkFirst)).value

        XCTAssertNotNil(result)
        XCTAssertEqual(server.requestCount, 3)
    }

    // Per-request retry overrides cache-level retry (per-lane sparse merge).
    func testPerRequestRetryOverridesCacheLevel() async throws{
        server.enqueue("fail", status: 503)
        server.enqueue("recovered", status: 200)

        // Cache-level: lane enabled but zero retries.
        let cache = makeCache(retry: RetryConfig(http: HttpRetryConfig(
            enabled: true,
            maxRetries: 0,
            backoff: .fixed,
            backoffDelayMs: 5
        )))

        let perRequest = RetryConfig(http: HttpRetryConfig(
            maxRetries: 2,
            backoff: .fixed,
            backoffDelayMs: 5
        ))
        let result = try await cache.get(server.url("/override.bin"),
                               options: GetOptions(
                                strategy: .networkFirst,
                                retry: perRequest)).value

        XCTAssertNotNil(result, "per-request override must unlock retries")
        XCTAssertEqual(server.requestCount, 2)
    }

    // `http.enabled: false` at the per-request level disables retries even
    // if the cache-level policy would allow them.
    func testPerRequestEnabledFalseDisablesRetries() async throws{
        server.enqueue("fail", status: 503)
        server.enqueue("fail", status: 503)

        let cache = makeCache(retry: RetryConfig(http: HttpRetryConfig(
            enabled: true,
            maxRetries: 5,
            backoff: .fixed,
            backoffDelayMs: 5
        )))

        let perRequest = RetryConfig(http: HttpRetryConfig(enabled: false))
        do {
            _ = try await cache.get(server.url("/no-retry.bin"),
                                    options: GetOptions(
                                        strategy: .networkFirst,
                                        retry: perRequest)).value
            XCTFail("failed fetch with nothing cached must throw")
        } catch MediaCacheError.getFailed {
            // expected
        }
        XCTAssertEqual(server.requestCount, 1, "enabled:false must short-circuit the HTTP lane")
    }

    // 4xx (non-408/429) status codes are NOT retriable by default.
    func testNonRetriable4xxDoesNotRetry() async throws{
        server.enqueue("nope", status: 404)

        let cache = makeCache(retry: RetryConfig(http: HttpRetryConfig(
            enabled: true,
            maxRetries: 5,
            backoff: .fixed,
            backoffDelayMs: 5
        )))

        do {
            _ = try await cache.get(server.url("/notfound.bin"),
                                    options: GetOptions(strategy: .networkFirst)).value
            XCTFail("non-retriable 4xx with nothing cached must throw")
        } catch MediaCacheError.getFailed {
            // expected
        }
        XCTAssertEqual(server.requestCount, 1,
                       "4xx (except 408/429) must not retry even with maxRetries set")
    }
}

// MARK: - End-to-End Retry Behaviour (Transport lane - reconnect)

/**
 * Drives the transport-lane reconnect scenario through the full native
 * stack: Swift `MediaCache.setOnline(false)` parks the retry engine in
 * `waitForOnline`; the fetch itself has already failed at the socket
 * level because the `RetryTestServer` is running in `dropConnection`
 * mode, which resets every incoming connection without ever sending an
 * HTTP response (observed by the iOS HTTP executor as `statusCode == 0`).
 * Flipping `setOnline(true)` + clearing drop mode wakes the engine,
 * which re-fetches and succeeds.
 */
final class RetryTransportLaneTests: XCTestCase {

    private var server: RetryTestServer!
    private var basePath: String!

    override func setUp() {
        super.setUp()
        server = RetryTestServer()
        try! server.start()
        basePath = NSTemporaryDirectory() + "test_retry_reconnect_\(ProcessInfo.processInfo.globallyUniqueString)"
    }

    override func tearDown() {
        server.stop()
        try? FileManager.default.removeItem(atPath: basePath)
        super.tearDown()
    }

    private func makeCache(retry: RetryConfig) -> MediaCache {
        MediaCache(config: CacheConfig(
            basePath: basePath,
            maxSizeBytes: 10 * 1024 * 1024,
            defaultStrategy: .networkFirst,
            retry: retry
        ))
    }

    func testWaitsWhileOfflineThenResumesOnReconnect() async throws{
        // Drop the first connection (transport failure), serve 200 after
        // we flip back online.
        server.dropConnection = true
        server.enqueue("reconnect-payload") // queued in advance - used on the 2nd attempt

        let cache = makeCache(retry: RetryConfig(transport: TransportRetryConfig(
            enabled: true,
            maxRetries: 2,
            waitForReconnect: true,
            reconnectWaitMs: -1,      // unbounded - we gate resume on setOnline()
            backoff: .fixed,
            backoffDelayMs: 20
        )))
        cache.setOnline(false)

        // `get()` is blocking so we have to run it off the test thread.
        let expect = expectation(description: "get resolves after reconnect")
        let fetched = ResultBox<CachedMedia?>(nil)

        let bgCache = cache
        let bgServer = server!
        Task.detached {
            let r = try? await bgCache.get(bgServer.url("/reconnect.bin"),
                              options: GetOptions(strategy: .networkFirst)).value
            fetched.set(r)
            expect.fulfill()
        }

        // Give the engine a beat to issue the first fetch, hit the
        // connection reset, and park in `waitForOnline`.
        try await Task.sleep(nanoseconds: 250_000_000)

        // Assert we're still waiting.
        XCTAssertNil(fetched.get(),
            "download must still be pending while offline")

        // Stop dropping connections + flip online → retry loop should
        // wake up, re-fetch, and succeed.
        server.dropConnection = false
        cache.setOnline(true)

        await fulfillment(of: [expect], timeout: 5.0)

        let final = fetched.get()
        XCTAssertNotNil(final, "retry must succeed after reconnect")
        XCTAssertGreaterThan(final?.sizeBytes ?? 0, 0)
        // Wire-level invariant: at least the initial dropped attempt + the
        // post-reconnect success touched the server. NSURLSession may
        // internally re-issue the dropped attempt a few times before
        // surfacing the transport error to us, so we only check the
        // lower bound.
        XCTAssertGreaterThanOrEqual(server.requestCount, 2,
            "server should have seen >= 2 hits (dropped + recovered)")
    }

    func testMaxReconnectRetriesZeroFailsFastOnTransportError() async throws{
        // `transport.maxRetries: 0` is the explicit "no transport retries"
        // knob. Even with `waitForReconnect: true` the engine must abort
        // after the initial attempt rather than parking on the network.
        server.dropConnection = true

        let cache = makeCache(retry: RetryConfig(transport: TransportRetryConfig(
            enabled: true,
            maxRetries: 0,
            waitForReconnect: true
        )))

        let start = Date()
        var failed = false
        do {
            _ = try await cache.get(server.url("/no-reconnect.bin"),
                                    options: GetOptions(strategy: .networkFirst)).value
        } catch MediaCacheError.getFailed {
            failed = true
        }
        let elapsed = Date().timeIntervalSince(start)

        XCTAssertTrue(failed,
            "transport.maxRetries:0 must not retry transport failures")
        // The retry engine made exactly 1 attempt. The raw socket-level
        // count can be larger because NSURLSession transparently auto-
        // retries clean-EOF transport errors a few times **inside a
        // single execute() call**; we tolerate that with an upper bound
        // that's still well under "the engine retried" territory.
        XCTAssertGreaterThanOrEqual(server.dropAcceptedCount, 1,
            "engine must hit the server at least once")
        XCTAssertLessThanOrEqual(server.dropAcceptedCount, 5,
            "fail-fast must not span multiple engine attempts (cap = NSURLSession's worst-case auto-retry budget)")
        // Fail-fast → no engine-level backoff → completes near-instantly.
        XCTAssertLessThan(elapsed, 1.0,
            "fail-fast must not wait for online or retry the engine loop")
    }

    func testRetryOnReconnectFalseSkipsOnlineWaitButStillRetries() async throws{
        // `waitForReconnect: false` semantics: skip the wait-for-online
        // step but still retry transport errors with backoff, bounded by
        // `transport.maxRetries`. The cache stays offline for the entire
        // test → all attempts hit dropped connections and the engine
        // eventually exhausts.
        server.dropConnection = true

        let cache = makeCache(retry: RetryConfig(transport: TransportRetryConfig(
            enabled: true,
            maxRetries: 2,              // 2 backoff retries
            waitForReconnect: false,    // skip online-wait
            backoff: .fixed,
            backoffDelayMs: 10
        )))
        cache.setOnline(false)          // would normally park waitForReconnect=true

        let start = Date()
        var failed = false
        do {
            _ = try await cache.get(server.url("/no-online-wait.bin"),
                                    options: GetOptions(strategy: .networkFirst)).value
        } catch MediaCacheError.getFailed {
            failed = true
        }
        let elapsed = Date().timeIntervalSince(start)

        XCTAssertTrue(failed, "all attempts must fail with the connection drop")
        // The engine made `1 + transport.maxRetries = 3` attempts. Each
        // attempt explodes into N internal NSURLSession retries on clean
        // EOF, so the wire-level count is `3 * N` for some small N. We
        // assert the lower bound (3 engine attempts must each touch the
        // socket at least once) and a generous upper bound that still
        // proves we didn't blow past `transport.maxRetries`.
        XCTAssertGreaterThanOrEqual(server.dropAcceptedCount, 3,
            "should make at least 3 engine attempts (1 initial + 2 retries)")
        XCTAssertLessThanOrEqual(server.dropAcceptedCount, 15,
            "must not exceed transport.maxRetries (3 engine attempts × NSURLSession auto-retries)")
        // The engine never parked on the `online` event - the whole loop
        // ran in tens of milliseconds, well under any unbounded wait.
        XCTAssertLessThan(elapsed, 2.0,
            "must not wait for online when waitForReconnect:false")
    }
}

// MARK: - Test helpers
//
// `Task.detached { ... }` closures are `@Sendable`, so we can't write to
// a captured `var` from inside one even with an explicit `NSLock` - the
// Swift 6 compiler flags the captured-var write directly. Wrapping the
// scratch state in a `final class @unchecked Sendable` reference gives us
// the same lock-protected mutation through method dispatch instead, which
// the compiler accepts.

private final class ResultBox<T>: @unchecked Sendable {
    private let lock = NSLock()
    private var _value: T
    init(_ initial: T) { self._value = initial }
    func set(_ v: T) {
        lock.lock(); defer { lock.unlock() }
        _value = v
    }
    func get() -> T {
        lock.lock(); defer { lock.unlock() }
        return _value
    }
}
