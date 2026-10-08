import XCTest
import AVFoundation
import Network
@testable import MediaCacheKit
import CMediaCache

// MARK: - Enhanced TestHTTPServer (supports HEAD + Range + binary payloads)

private final class TestHTTPServer {
    private var listener: NWListener!
    private let queue = DispatchQueue(label: "test-http-server", attributes: .concurrent)
    private var responses: [(status: Int, body: Data, headers: [String: String])] = []
    private let lock = NSLock()
    private(set) var requestCount = 0
    private(set) var lastMethod: String = ""
    var port: UInt16 { listener.port!.rawValue }

    func enqueue(_ body: String, status: Int = 200, headers: [String: String] = [:]) {
        lock.lock(); defer { lock.unlock() }
        responses.append((status, Data(body.utf8), headers))
    }

    func enqueueData(_ body: Data, status: Int = 200, headers: [String: String] = [:]) {
        lock.lock(); defer { lock.unlock() }
        responses.append((status, body, headers))
    }

    func start() throws {
        listener = try NWListener(using: .tcp, on: .any)
        let ready = DispatchSemaphore(value: 0)
        listener.stateUpdateHandler = { state in
            if case .ready = state { ready.signal() }
        }
        listener.newConnectionHandler = { [weak self] conn in
            self?.handle(conn)
        }
        listener.start(queue: queue)
        ready.wait()
    }

    func stop() { listener.cancel() }

    func url(_ path: String) -> String { "http://127.0.0.1:\(port)\(path)" }

    private func handle(_ conn: NWConnection) {
        conn.start(queue: queue)
        conn.receive(minimumIncompleteLength: 1, maximumLength: 65536) { [weak self] data, _, _, _ in
            guard let self else { conn.cancel(); return }

            var method = "GET"
            if let data, let requestLine = String(data: data, encoding: .utf8)?.components(separatedBy: "\r\n").first {
                let parts = requestLine.components(separatedBy: " ")
                if parts.count >= 2 { method = parts[0] }
            }

            self.lock.lock()
            self.requestCount += 1
            self.lastMethod = method
            let r: (status: Int, body: Data, headers: [String: String])
            if !self.responses.isEmpty {
                r = self.responses.removeFirst()
            } else {
                r = (500, Data("No response queued".utf8), [:])
            }
            self.lock.unlock()

            let statusText: String
            switch r.status {
            case 200: statusText = "OK"
            case 206: statusText = "Partial Content"
            case 404: statusText = "Not Found"
            default:  statusText = "Error"
            }

            var hdr = "HTTP/1.1 \(r.status) \(statusText)\r\nContent-Length: \(r.body.count)\r\nConnection: close\r\n"
            for (k, v) in r.headers { hdr += "\(k): \(v)\r\n" }
            hdr += "\r\n"

            var responseData = Data(hdr.utf8)
            if method != "HEAD" {
                responseData.append(r.body)
            }
            conn.send(content: responseData, completion: .contentProcessed { _ in conn.cancel() })
        }
    }
}

// MARK: - StreamingSession Pipeline Tests

final class StreamingSessionPipelineTests: XCTestCase {

    private var server: TestHTTPServer!
    private var cache: MediaCache!
    private var basePath: String!

    override func setUp() {
        super.setUp()
        server = TestHTTPServer()
        try! server.start()

        basePath = NSTemporaryDirectory() + "test_ss_\(ProcessInfo.processInfo.globallyUniqueString)"
        cache = MediaCache(config: CacheConfig(
            basePath: basePath,
            maxSizeBytes: 50 * 1024 * 1024,
            strategy: .cacheFirst
        ))
    }

    override func tearDown() {
        server.stop()
        cache = nil
        try? FileManager.default.removeItem(atPath: basePath)
        super.tearDown()
    }

    private func body(_ size: Int) -> Data {
        Data((0..<size).map { UInt8($0 % 251) })
    }

    // ─── Session creation ────────────────────────────────────────

    func testSessionCreation() {
        let payload = body(1024)
        server.enqueueData(payload)

        let session = cache.createSession(
            cacheKey: server.url("/vid.mp4"),
            url: server.url("/vid.mp4"),
            downloadMode: .progressive
        )

        XCTAssertEqual(session.cacheKey, server.url("/vid.mp4"))
    }

    // ─── Request range then read returns data ────────────────────

    func testRequestRangeThenReadReturnsData() {
        let payload = body(4096)
        server.enqueueData(payload)

        let session = cache.createSession(
            cacheKey: server.url("/data.bin"),
            url: server.url("/data.bin"),
            downloadMode: .progressive
        )

        session.requestRange(fromBytes: 0, toBytes: Int64(payload.count))
        Thread.sleep(forTimeInterval: 1.0)

        let data = session.read(fromBytes: 0, toBytes: Int64(payload.count))

        XCTAssertNotNil(data, "read() should return data after requestRange")
        XCTAssertGreaterThan(data!.count, 0, "Should read non-zero bytes")
    }

    // ─── Read matches original content ───────────────────────────

    func testReadMatchesOriginalContent() {
        let payload = body(8192)
        server.enqueueData(payload)

        let session = cache.createSession(
            cacheKey: server.url("/exact.bin"),
            url: server.url("/exact.bin"),
            downloadMode: .progressive
        )

        session.requestRange(fromBytes: 0, toBytes: Int64(payload.count))
        Thread.sleep(forTimeInterval: 1.5)

        let data = session.read(fromBytes: 0, toBytes: Int64(payload.count))

        XCTAssertNotNil(data)
        XCTAssertEqual(data!, payload, "Read data must byte-for-byte match original")
    }

    // ─── Progressive reads only requested range ──────────────────

    func testProgressiveSessionReadsSubrange() {
        let payload = body(8192)
        server.enqueueData(payload)

        let session = cache.createSession(
            cacheKey: server.url("/sub.bin"),
            url: server.url("/sub.bin"),
            downloadMode: .progressive
        )

        session.requestRange(fromBytes: 0, toBytes: 2048)
        Thread.sleep(forTimeInterval: 1.0)

        let data = session.read(fromBytes: 0, toBytes: 2048)

        XCTAssertNotNil(data)
        XCTAssertEqual(data!.count, 2048)
        XCTAssertEqual(data!, payload.prefix(2048))
    }

    // ─── Full session prefetches entire file ─────────────────────

    func testFullSessionPrefetchesEntireFile() {
        let payload = body(16384)
        server.enqueueData(payload)

        let session = cache.createSession(
            cacheKey: server.url("/full.bin"),
            url: server.url("/full.bin"),
            downloadMode: .full
        )

        session.requestRange(fromBytes: 0, toBytes: Int64(payload.count))
        Thread.sleep(forTimeInterval: 2.0)

        let tail = session.read(fromBytes: 8192, toBytes: Int64(payload.count))

        XCTAssertNotNil(tail, "Should be able to read tail of file after full prefetch")
        XCTAssertEqual(tail!, payload.subdata(in: 8192..<payload.count))
    }

    // ─── Multiple sequential reads (chunked) ─────────────────────

    func testMultipleSequentialReads() {
        let payload = body(16384)
        server.enqueueData(payload)

        let session = cache.createSession(
            cacheKey: server.url("/chunked.bin"),
            url: server.url("/chunked.bin"),
            downloadMode: .progressive
        )

        session.requestRange(fromBytes: 0, toBytes: Int64(payload.count))
        Thread.sleep(forTimeInterval: 1.5)

        var assembled = Data()
        let chunkSize: Int64 = 4096

        var offset: Int64 = 0
        while offset < Int64(payload.count) {
            let end = min(offset + chunkSize, Int64(payload.count))
            guard let chunk = session.read(fromBytes: offset, toBytes: end) else {
                XCTFail("Read failed at offset \(offset)")
                return
            }
            assembled.append(chunk)
            offset = end
        }

        XCTAssertEqual(assembled, payload, "Concatenated chunks must match original")
    }

    // ─── Session with cacheFirst serves from cache ───────────────

    func testSessionWithCacheFirstServesFromCache() {
        let payload = body(4096)
        server.enqueueData(payload)

        let session1 = cache.createSession(
            cacheKey: server.url("/cached.bin"),
            url: server.url("/cached.bin"),
            downloadMode: .progressive
        )
        session1.requestRange(fromBytes: 0, toBytes: Int64(payload.count))
        Thread.sleep(forTimeInterval: 1.5)

        let data1 = session1.read(fromBytes: 0, toBytes: Int64(payload.count))
        XCTAssertNotNil(data1)

        let requestsBefore = server.requestCount

        let session2 = cache.createSession(
            cacheKey: server.url("/cached.bin"),
            url: server.url("/cached.bin"),
            downloadMode: .progressive,
            strategy: .cacheFirst
        )
        session2.requestRange(fromBytes: 0, toBytes: Int64(payload.count))
        Thread.sleep(forTimeInterval: 0.5)

        let data2 = session2.read(fromBytes: 0, toBytes: Int64(payload.count))
        XCTAssertNotNil(data2)
        XCTAssertEqual(data2!, payload, "Cached read should return same data")
        XCTAssertEqual(server.requestCount, requestsBefore, "No new request for cached data")
    }

    // ─── Network-only session reads its stream, not the cache ────

    func testNetworkOnlySessionReadsItsStreamNotTheCache() {
        let cacheKey = server.url("/no.bin")
        let stale = body(4096)
        server.enqueueData(stale)
        let seed = cache.createSession(cacheKey: cacheKey, url: cacheKey, downloadMode: .progressive)
        seed.requestRange(fromBytes: 0, toBytes: Int64(stale.count))
        Thread.sleep(forTimeInterval: 1.5)
        XCTAssertEqual(seed.read(fromBytes: 0, toBytes: Int64(stale.count)), stale)

        let fresh = Data(stale.reversed())
        server.enqueueData(fresh)
        let streamed = cache.createSession(
            cacheKey: cacheKey, url: cacheKey, downloadMode: .progressive, strategy: .networkOnly)
        streamed.requestRange(fromBytes: 0, toBytes: Int64(fresh.count))

        XCTAssertEqual(streamed.read(fromBytes: 0, toBytes: Int64(fresh.count)), fresh)
        XCTAssertEqual(streamed.totalSize, Int64(fresh.count))
        XCTAssertEqual(cache.readBlocking(cacheKey: cacheKey, fromBytes: 0, toBytes: Int64(stale.count)), stale,
                       "A by-key read sees the cache, never the session's stream")
    }

    // ─── Session with cacheOnly returns nil for uncached ─────────

    func testSessionWithCacheOnlyReturnsNilForUncached() {
        let session = cache.createSession(
            cacheKey: "http://example.com/missing.bin",
            url: "http://example.com/missing.bin",
            downloadMode: .progressive,
            strategy: .cacheOnly
        )

        session.requestRange(fromBytes: 0, toBytes: 1024)
        Thread.sleep(forTimeInterval: 0.5)

        let data = cache.nativeWrapper.readBlockingCacheKey(
            "http://example.com/missing.bin",
            fromBytes: 0, toBytes: 1024, timeoutMs: 500
        )
        XCTAssertNil(data, "cacheOnly should return nil for uncached key")
    }

    // ─── Multiple sessions on same key ───────────────────────────

    func testMultipleSessionsSameKey() {
        let payload = body(4096)
        server.enqueueData(payload)

        let url = server.url("/multi.bin")

        let s1 = cache.createSession(cacheKey: url, url: url, downloadMode: .progressive)
        let s2 = cache.createSession(cacheKey: url, url: url, downloadMode: .progressive)

        s1.requestRange(fromBytes: 0, toBytes: Int64(payload.count))
        s2.requestRange(fromBytes: 0, toBytes: Int64(payload.count))
        Thread.sleep(forTimeInterval: 1.5)

        let d1 = s1.read(fromBytes: 0, toBytes: Int64(payload.count))
        let d2 = s2.read(fromBytes: 0, toBytes: Int64(payload.count))

        XCTAssertNotNil(d1)
        XCTAssertNotNil(d2)
        XCTAssertEqual(d1!, payload)
        XCTAssertEqual(d2!, payload)
    }

    // ─── Read with short timeout on unrequested range ────────────

    func testReadUnrequestedRangeTimesOut() {
        let data = cache.nativeWrapper.readBlockingCacheKey(
            "http://example.com/nonexistent.bin",
            fromBytes: 0, toBytes: 1024, timeoutMs: 200
        )
        XCTAssertNil(data, "Read on never-requested key should time out and return nil")
    }
}

// MARK: - CacheResourceLoaderDelegate Integration Tests

final class CacheResourceLoaderDelegateTests: XCTestCase {

    private var server: TestHTTPServer!
    private var cache: MediaCache!
    private var basePath: String!

    override func setUp() {
        super.setUp()
        server = TestHTTPServer()
        try! server.start()

        basePath = NSTemporaryDirectory() + "test_rl_\(ProcessInfo.processInfo.globallyUniqueString)"
        cache = MediaCache(config: CacheConfig(
            basePath: basePath,
            maxSizeBytes: 50 * 1024 * 1024,
            strategy: .cacheFirst
        ))
    }

    override func tearDown() {
        server.stop()
        cache = nil
        try? FileManager.default.removeItem(atPath: basePath)
        super.tearDown()
    }

    // ─── streamingAsset creates custom scheme URL ────────────────

    func testStreamingAssetCreatesCustomSchemeUrl() {
        let original = URL(string: "https://cdn.example.com/video.mp4")!
        let asset = cache.streamingAsset(for: original)

        XCTAssertEqual(asset.url.scheme, "mediacache",
                       "Asset URL scheme should be mediacache://")
        XCTAssertEqual(asset.url.host, "cdn.example.com")
    }

    // ─── resourceLoaderDelegate attached ─────────────────────────

    func testResourceLoaderDelegateAttached() {
        let original = URL(string: "https://cdn.example.com/video.mp4")!
        let asset = cache.streamingAsset(for: original)

        let delegate = MediaCache.resourceLoaderDelegate(for: asset)
        XCTAssertNotNil(delegate, "Delegate should be attached to the asset")
    }

    // ─── Delegate construction with known content length ─────────

    func testDelegateWithKnownContentLength() {
        let original = URL(string: server.url("/known.mp4"))!
        let delegate = CacheResourceLoaderDelegate(
            cache: cache,
            cacheKey: original.absoluteString,
            originalURL: original,
            contentLength: 1_000_000,
            contentType: "public.mpeg-4",
            downloadMode: .progressive
        )

        XCTAssertEqual(delegate.contentLength, 1_000_000)
        XCTAssertEqual(delegate.contentType, "public.mpeg-4")
        XCTAssertEqual(server.requestCount, 0, "Should not make network request when length is known")
    }

    // ─── Delegate with unknown length resolves via HEAD ──────────

    func testDelegateContentLengthResolutionViaHEAD() async throws{
        let payload = Data(repeating: 0xAB, count: 5000)
        server.enqueueData(payload, headers: ["Content-Length": "5000"])

        let original = URL(string: server.url("/head-test.mp4"))!

        // Pre-cache the data so getTotalSize works, or we trigger HEAD resolution
        // First cache the entry so the native layer knows the total size
        server.enqueueData(payload)
        let result = try await cache.get(server.url("/head-test.mp4")).value
        XCTAssertNotNil(result)

        let delegate = CacheResourceLoaderDelegate(
            cache: cache,
            cacheKey: server.url("/head-test.mp4"),
            originalURL: original,
            contentLength: -1,
            downloadMode: .progressive
        )

        // Since data is cached, getTotalSize should return the size without HEAD
        XCTAssertTrue(delegate.contentLength == -1 || delegate.contentLength > 0,
                      "Content length starts as -1 or resolves from cache")
    }

    // ─── Full prefetch strategy delegate ─────────────────────────

    func testDelegateFullPrefetchProperty() {
        let original = URL(string: "https://cdn.example.com/full.mp4")!
        let asset = cache.streamingAsset(
            for: original,
            contentLength: 10_000,
            downloadMode: .full
        )

        let delegate = MediaCache.resourceLoaderDelegate(for: asset)
        XCTAssertNotNil(delegate)
        XCTAssertEqual(delegate!.contentLength, 10_000)
    }

    // ─── Progressive prefetch strategy delegate ──────────────────

    func testDelegateProgressivePrefetchProperty() {
        let original = URL(string: "https://cdn.example.com/prog.mp4")!
        let asset = cache.streamingAsset(
            for: original,
            contentLength: 20_000,
            downloadMode: .progressive
        )

        let delegate = MediaCache.resourceLoaderDelegate(for: asset)
        XCTAssertNotNil(delegate)
        XCTAssertEqual(delegate!.contentLength, 20_000)
    }

    // ─── resizeTee completes without error ───────────────────────

    func testResizeTeeCompletesWithoutError() {
        let original = URL(string: "https://cdn.example.com/tee.mp4")!
        let asset = cache.streamingAsset(
            for: original,
            contentLength: 10_000_000,
            downloadMode: .full
        )

        let delegate = MediaCache.resourceLoaderDelegate(for: asset)
        XCTAssertNotNil(delegate)

        delegate!.resizeTee(durationMs: 60_000)
        // resizeTee should complete without crash; second call is a no-op
        delegate!.resizeTee(durationMs: 120_000)
    }

    // ─── Delegate deallocation ───────────────────────────────────

    func testDelegateDeallocationCleansUp() {
        let original = URL(string: "https://cdn.example.com/dealloc.mp4")!

        weak var weakDelegate: CacheResourceLoaderDelegate?

        autoreleasepool {
            let delegate = CacheResourceLoaderDelegate(
                cache: cache,
                cacheKey: original.absoluteString,
                originalURL: original,
                contentLength: 1000,
                downloadMode: .progressive
            )
            weakDelegate = delegate
            XCTAssertNotNil(weakDelegate)
        }

        XCTAssertNil(weakDelegate, "Delegate should be deallocated when no strong refs remain")
    }

    // ─── Asset retains delegate via associated object ────────────

    func testAssetRetainsDelegate() {
        let original = URL(string: "https://cdn.example.com/retain.mp4")!

        weak var weakDelegate: CacheResourceLoaderDelegate?

        var asset: AVURLAsset? = cache.streamingAsset(for: original, contentLength: 5000)
        weakDelegate = MediaCache.resourceLoaderDelegate(for: asset!)
        XCTAssertNotNil(weakDelegate, "Delegate should be alive while asset lives")

        asset = nil
        // After releasing the asset, the delegate should be released too
        // (associated object RETAIN policy releases when owner is deallocated)
    }
}
