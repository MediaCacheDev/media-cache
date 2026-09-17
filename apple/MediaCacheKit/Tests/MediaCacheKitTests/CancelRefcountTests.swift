import XCTest
import Network
@testable import MediaCacheKit

/**
 * Subscriber-aware cancellation, end to end through the Swift binding.
 *
 * Several `get`s for one URL are deduplicated onto a single transfer inside the
 * C++ engine. A cancel keyed only on the cache key therefore abandons the bytes
 * for every caller sharing it - dismissing one sheet would blank the same image
 * in a nav bar. `Handle.cancel()` instead withdraws the one caller it belongs to,
 * naming itself with the `requestId` its `get` carried, and the download stops
 * only once nobody is left. `MediaCache.cancelDownload(_:)` remains the way to
 * stop a download outright.
 *
 * These tests exercise the full chain: `Handle` mints an id → `MCGetOptions` →
 * C++ `GetOptions` → the engine's per-key caller registry → `withdrawCaller`.
 * The refcount semantics in isolation are covered by `test_cancel_refcount.cpp`.
 */

// MARK: - Parking HTTP server

/// Accepts a request and holds the connection open, sending nothing, until
/// `release()`. That keeps a download reliably in flight while the test cancels
/// one of its callers - the whole point being that the transfer is still there to
/// be either abandoned or kept.
private final class ParkingHTTPServer {
    private var listener: NWListener!
    private let queue = DispatchQueue(label: "parking-test-http", attributes: .concurrent)
    private let lock = NSLock()
    private var held: [NWConnection] = []
    private var released = false
    private var _requestCount = 0
    private var pathHits: [String: Int] = [:]
    private let body: Data

    init(body: Data) { self.body = body }

    var requestCount: Int { lock.lock(); defer { lock.unlock() }; return _requestCount }

    /// How many requests asked for this exact path.
    func hits(_ path: String) -> Int {
        lock.lock(); defer { lock.unlock() }
        return pathHits[path] ?? 0
    }
    var port: UInt16 { listener.port!.rawValue }
    func url(_ path: String) -> String { "http://127.0.0.1:\(port)\(path)" }

    func start() throws {
        listener = try NWListener(using: .tcp, on: .any)
        let ready = DispatchSemaphore(value: 0)
        listener.stateUpdateHandler = { if case .ready = $0 { ready.signal() } }
        listener.newConnectionHandler = { [weak self] c in self?.accept(c) }
        listener.start(queue: queue)
        ready.wait()
    }

    /// Answer everything parked so far, and anything that arrives afterwards.
    func release() {
        lock.lock()
        released = true
        let parked = held
        held.removeAll()
        lock.unlock()
        for conn in parked { respond(conn) }
    }

    func stop() {
        release()
        listener.cancel()
    }

    private func accept(_ conn: NWConnection) {
        conn.start(queue: queue)
        conn.receive(minimumIncompleteLength: 1, maximumLength: 65536) { [weak self] data, _, _, _ in
            guard let self else { conn.cancel(); return }
            let path = ParkingHTTPServer.requestPath(data ?? Data())
            self.lock.lock()
            self._requestCount += 1
            if let path { self.pathHits[path, default: 0] += 1 }
            let answerNow = self.released
            if !answerNow { self.held.append(conn) }
            self.lock.unlock()
            if answerNow { self.respond(conn) }
        }
    }

    private static func requestPath(_ data: Data) -> String? {
        guard let head = String(data: data, encoding: .utf8)?
            .split(separator: "\r\n").first else { return nil }
        let parts = head.split(separator: " ")
        return parts.count >= 2 ? String(parts[1]) : nil
    }

    private func respond(_ conn: NWConnection) {
        let header = "HTTP/1.1 200 OK\r\n"
            + "Content-Length: \(body.count)\r\n"
            + "Content-Type: application/octet-stream\r\n"
            + "Cache-Control: no-store\r\n\r\n"
        var out = Data(header.utf8)
        out.append(body)
        conn.send(content: out, completion: .contentProcessed { _ in conn.cancel() })
    }
}

// MARK: - Tests

final class CancelRefcountTests: XCTestCase {
    private var server: ParkingHTTPServer!
    private var cache: MediaCache!
    private var basePath: String!

    private static let payload = Data(repeating: 0x7A, count: 4096)

    override func setUp() {
        super.setUp()
        server = ParkingHTTPServer(body: Self.payload)
        try! server.start()
        basePath = NSTemporaryDirectory()
            + "test_cancel_refcount_\(ProcessInfo.processInfo.globallyUniqueString)"
        cache = MediaCache(config: CacheConfig(
            basePath: basePath,
            maxSizeBytes: 10 * 1024 * 1024,
            defaultStrategy: .cacheFirst
        ))
    }

    override func tearDown() {
        server.stop()
        cache = nil
        try? FileManager.default.removeItem(atPath: basePath)
        super.tearDown()
    }

    /// Poll until the download has actually reached the server, so a cancel lands
    /// mid-flight rather than before the request was even issued.
    private func waitForRequestInFlight() async throws {
        let deadline = Date().addingTimeInterval(5)
        while server.requestCount < 1 {
            if Date() > deadline { XCTFail("no HTTP request arrived within 5s"); return }
            try await Task.sleep(nanoseconds: 10_000_000)
        }
    }

    func testCancellingOneCallerLeavesTheSharedDownloadForTheOther() async throws {
        let url = server.url("/shared.bin")
        let leaving = cache.get(url)
        let staying = cache.get(url)

        try await waitForRequestInFlight()
        XCTAssertEqual(server.requestCount, 1,
                       "the two gets must share one transfer, or there is nothing to refcount")

        leaving.cancel()
        XCTAssertTrue(leaving.task.isCancelled)

        server.release()

        let media = try await staying.value
        XCTAssertEqual(media?.sizeBytes, Int64(Self.payload.count),
                       "the surviving caller must still get its bytes")
        XCTAssertTrue(cache.has(url), "and they must be cached, not discarded")
    }

    func testCancellingEveryCallerStopsTheDownloadAndKeepsNothing() async throws {
        let url = server.url("/abandoned.bin")
        let first = cache.get(url)
        let second = cache.get(url)

        try await waitForRequestInFlight()
        XCTAssertEqual(server.requestCount, 1)

        first.cancel()
        second.cancel()

        // Nobody is waiting, so the transfer is aborted and its partial bytes go
        // with it - a half-written whole-asset download is not servable.
        server.release()
        _ = try? await first.value
        _ = try? await second.value

        XCTAssertFalse(cache.has(url),
                       "an abandoned download must not leave a servable entry")
    }

    func testCacheLevelCancelStopsTheDownloadForEveryone() async throws {
        let url = server.url("/forced.bin")
        let a = cache.get(url)
        let b = cache.get(url)

        try await waitForRequestInFlight()
        XCTAssertEqual(server.requestCount, 1)

        // The imperative form: no refcount, no survivors.
        cache.cancelDownload(url)

        server.release()
        _ = try? await a.value
        _ = try? await b.value

        XCTAssertFalse(cache.has(url))
    }

    func testCancelIsIdempotentForOneCaller() async throws {
        let url = server.url("/twice.bin")
        let leaving = cache.get(url)
        let staying = cache.get(url)

        try await waitForRequestInFlight()

        leaving.cancel()
        // A repeated cancel must not be able to withdraw a second caller - the
        // one that is still waiting never asked to stop.
        leaving.cancel()

        server.release()

        let media = try await staying.value
        XCTAssertEqual(media?.sizeBytes, Int64(Self.payload.count))
    }

    /// A caller-supplied id (what the Capacitor bridge does, because the handle a
    /// user cancels lives in JavaScript) is honoured rather than replaced.
    func testAHostSuppliedRequestIdIsUsedForTheWithdrawal() async throws {
        let url = server.url("/host-id.bin")
        let leaving = cache.get(url, options: GetOptions(requestId: 9_001))
        let staying = cache.get(url, options: GetOptions(requestId: 9_002))

        try await waitForRequestInFlight()

        cache.cancelDownload(url, requestId: 9_001)
        server.release()

        let media = try await staying.value
        XCTAssertEqual(media?.sizeBytes, Int64(Self.payload.count),
                       "withdrawing 9001 must not abandon 9002")
        XCTAssertTrue(cache.has(url))
        // Drained last so the withdrawn caller's handle stays alive across the
        // cancel above - a released handle deliberately does not cancel itself.
        _ = try? await leaving.value
    }
}

/**
 * The lane those blocking calls wait in.
 *
 * Cancelling a caller no longer aborts the shared download, so a parked call is
 * released when the *download* ends. That makes the number of simultaneously parked
 * threads worth bounding, and bounding it somewhere that is ours rather than in the
 * pool the host app runs its own work on.
 */
final class NativeCallQueueTests: XCTestCase {
    func testTheLaneNeverRunsWiderThanItsCeiling() {
        let lane = NativeCallQueue(width: 3)
        let hold = DispatchSemaphore(value: 0)
        let finished = expectation(description: "every call ran")
        finished.expectedFulfillmentCount = 12

        // Twelve calls that all block. Nothing can leave the lane until the test
        // says so, so however many are inside are inside simultaneously.
        for _ in 0..<12 {
            lane.enqueue {
                hold.wait()
                finished.fulfill()
            }
        }

        let deadline = Date().addingTimeInterval(5)
        while lane.peakConcurrency < lane.width {
            if Date() > deadline {
                XCTFail("the lane never ran \(lane.width) calls at once")
                break
            }
            Thread.sleep(forTimeInterval: 0.001)
        }
        // Settle: with the lane full and every call blocked, a fourth could only
        // appear if the ceiling were not being enforced.
        Thread.sleep(forTimeInterval: 0.05)
        XCTAssertEqual(lane.peakConcurrency, lane.width,
                       "the ceiling is the whole point of the lane")

        for _ in 0..<12 { hold.signal() }
        wait(for: [finished], timeout: 5)
        XCTAssertEqual(lane.peakConcurrency, lane.width,
                       "and draining the backlog must not widen it either")
    }

    /// A caller that gives up while its call is still queued must not then take a
    /// slot to run a download nobody will read - with a ceiling in place, that slot
    /// is what the next live caller is waiting for.
    func testACallAbandonedWhileQueuedNeverReachesTheCore() async throws {
        let server = ParkingHTTPServer(body: Data(repeating: 0x5A, count: 1024))
        try server.start()
        defer { server.stop() }

        let basePath = NSTemporaryDirectory()
            + "test_lane_\(ProcessInfo.processInfo.globallyUniqueString)"
        let cache = MediaCache(config: CacheConfig(
            basePath: basePath,
            maxSizeBytes: 10 * 1024 * 1024,
            defaultStrategy: .cacheFirst
        ))
        defer { try? FileManager.default.removeItem(atPath: basePath) }

        // A lane of one, so the second get provably has to wait for the first.
        cache.nativeCalls = NativeCallQueue(width: 1)

        let parked = cache.get(server.url("/parked.bin"))
        let deadline = Date().addingTimeInterval(5)
        while server.requestCount < 1 {
            if Date() > deadline { XCTFail("the first get never reached the server"); return }
            try await Task.sleep(nanoseconds: 10_000_000)
        }

        let queued = cache.get(server.url("/queued.bin"))
        queued.cancel()

        server.release()
        _ = try? await parked.value

        do {
            _ = try await queued.value
            XCTFail("an abandoned call should not resolve with a fetch")
        } catch is CancellationError {
            // Expected.
        }

        XCTAssertEqual(server.hits("/queued.bin"), 0,
                       "the abandoned call must never have been made")
    }
}
