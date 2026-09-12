import XCTest
import Network
@testable import MediaCacheKit
import CMediaCache

/// The video-shape knobs (`videoStorageMode` / `videoEvictionMode` /
/// `chunkSizeBytes`) resolve inside the C++ core, so the value of a Swift test
/// here is proving the whole chain carries an intent faithfully: a Swift
/// optional enum → the tri-state ObjC int → `std::optional<VideoShape>` → the
/// resolution rules → what lands on the persisted entry. A unit test of the
/// Swift struct alone would pass even if the bridge dropped every field.
final class VideoShapeTests: XCTestCase {

    private var server: ShapeTestServer!
    private var basePath: String!

    override func setUp() {
        super.setUp()
        server = ShapeTestServer()
        try! server.start()
        basePath = NSTemporaryDirectory() + "test_shape_\(ProcessInfo.processInfo.globallyUniqueString)"
    }

    override func tearDown() {
        server.stop()
        try? FileManager.default.removeItem(atPath: basePath)
        super.tearDown()
    }

    private func makeCache(storage: VideoShape? = nil,
                           eviction: VideoShape? = nil,
                           chunkSizeBytes: Int64 = 4 * 1024 * 1024) -> MediaCache {
        MediaCache(config: CacheConfig(
            basePath: basePath,
            maxSizeBytes: 50 * 1024 * 1024,
            defaultStrategy: .cacheFirst,
            videoStorageMode: storage,
            videoEvictionMode: eviction,
            chunkSizeBytes: chunkSizeBytes
        ))
    }

    /// Stream `payload` to completion and hand back the persisted parent entry.
    private func streamAndSettle(_ cache: MediaCache,
                                 path: String,
                                 payload: Data,
                                 options: StreamingSessionOptions) -> CacheEntry? {
        server.enqueueData(payload)
        let url = server.url(path)
        let session = cache.createSession(key: url, url: url, options: options)
        session.requestRange(fromBytes: 0, toBytes: Int64(payload.count))
        Thread.sleep(forTimeInterval: 1.5)
        return cache.getEntry(for: url)
    }

    // ─── Defaults ────────────────────────────────────────────────

    func testDefaultsToWholeStorageAndWholeEviction() {
        let cache = makeCache()
        let entry = streamAndSettle(cache, path: "/default.mp4",
                                    payload: Data(count: 8192),
                                    options: .init())
        XCTAssertEqual(entry?.videoEvictionMode, .whole,
                       "chunk bookkeeping should cost nothing until asked for")
        XCTAssertEqual(cache.listChunks(server.url("/default.mp4")).count, 0,
                       "whole eviction should not write chunk rows")
    }

    // ─── Rule 2: chunk eviction promotes storage ─────────────────

    func testChunkEvictionAlonePromotesStorageToChunk() {
        let cache = makeCache(eviction: .chunk, chunkSizeBytes: 4096)
        let entry = streamAndSettle(cache, path: "/promote.mp4",
                                    payload: Data(count: 16384),
                                    options: .init())
        XCTAssertEqual(entry?.videoEvictionMode, .chunk)
        XCTAssertGreaterThan(cache.listChunks(server.url("/promote.mp4")).count, 0,
                             "promoting storage is what makes chunks reclaimable")
    }

    // ─── Rule 3: explicit whole storage refuses chunk eviction ───

    func testExplicitWholeStorageDowngradesChunkEviction() {
        let cache = makeCache(storage: .whole, eviction: .chunk)
        let entry = streamAndSettle(cache, path: "/refuse.mp4",
                                    payload: Data(count: 8192),
                                    options: .init())
        XCTAssertEqual(entry?.videoEvictionMode, .whole,
                       "one file has nothing to reclaim piecewise")
    }

    // ─── Per-item overrides beat the cache level ─────────────────

    func testPerItemShapeOverridesCacheLevel() {
        let cache = makeCache(storage: .whole, eviction: .whole)
        let entry = streamAndSettle(
            cache, path: "/override.mp4",
            payload: Data(count: 16384),
            options: .init(videoStorageMode: .chunk,
                           videoEvictionMode: .chunk,
                           chunkSizeBytes: 4096))
        XCTAssertEqual(entry?.videoEvictionMode, .chunk)
        XCTAssertGreaterThan(cache.listChunks(server.url("/override.mp4")).count, 0)
    }

    func testPerItemWholeOverridesCacheLevelChunk() {
        let cache = makeCache(storage: .chunk, eviction: .chunk, chunkSizeBytes: 4096)
        let entry = streamAndSettle(
            cache, path: "/optout.mp4",
            payload: Data(count: 16384),
            options: .init(videoStorageMode: .whole, videoEvictionMode: .whole))
        XCTAssertEqual(entry?.videoEvictionMode, .whole)
    }

    // ─── setVideoEvictionMode ────────────────────────────────────

    func testSetVideoEvictionModeRefusesChunkOnWholeStoredEntry() {
        let cache = makeCache()
        let url = server.url("/whole.mp4")
        _ = streamAndSettle(cache, path: "/whole.mp4",
                            payload: Data(count: 8192), options: .init())

        XCTAssertFalse(cache.setVideoEvictionMode(url, mode: .chunk),
                       "there are no chunks to reclaim, so this must not silently succeed")
        XCTAssertEqual(cache.getEntry(for: url)?.videoEvictionMode, .whole)
    }

    func testSetVideoEvictionModeAcceptsWholeOnChunkStoredEntry() {
        let cache = makeCache(eviction: .chunk, chunkSizeBytes: 4096)
        let url = server.url("/chunked.mp4")
        _ = streamAndSettle(cache, path: "/chunked.mp4",
                            payload: Data(count: 16384), options: .init())

        XCTAssertTrue(cache.setVideoEvictionMode(url, mode: .whole))
        XCTAssertEqual(cache.getEntry(for: url)?.videoEvictionMode, .whole)
    }

    // ─── Tri-state marshalling ───────────────────────────────────

    func testUnsetShapeMarshalsAsZero() {
        // A zeroed C struct has to read back as "unset", not as an accidental
        // `whole`, or every default would become an explicit choice that then
        // refuses chunk eviction.
        let none: VideoShape? = nil
        XCTAssertEqual(none.abiValue, 0)
        XCTAssertEqual(VideoShape.whole.abiValue, 1)
        XCTAssertEqual(VideoShape.chunk.abiValue, 2)
    }
}

// MARK: - Minimal range-capable test server

private final class ShapeTestServer {
    private var listener: NWListener!
    private let queue = DispatchQueue(label: "shape-test-http", attributes: .concurrent)
    private var payload = Data()
    private let lock = NSLock()
    var port: UInt16 { listener.port!.rawValue }

    func enqueueData(_ body: Data) {
        lock.lock(); defer { lock.unlock() }
        payload = body
    }

    func start() throws {
        listener = try NWListener(using: .tcp, on: .any)
        let ready = DispatchSemaphore(value: 0)
        listener.stateUpdateHandler = { if case .ready = $0 { ready.signal() } }
        listener.newConnectionHandler = { [weak self] in self?.handle($0) }
        listener.start(queue: queue)
        ready.wait()
    }

    func stop() { listener.cancel() }

    func url(_ path: String) -> String { "http://127.0.0.1:\(port)\(path)" }

    private func handle(_ conn: NWConnection) {
        conn.start(queue: queue)
        conn.receive(minimumIncompleteLength: 1, maximumLength: 65536) { [weak self] data, _, _, _ in
            guard let self else { conn.cancel(); return }

            let request = data.flatMap { String(data: $0, encoding: .utf8) } ?? ""
            let method = request.components(separatedBy: " ").first ?? "GET"

            self.lock.lock()
            let body = self.payload
            self.lock.unlock()

            // Honour Range so the core can stream chunk by chunk.
            var start = 0, end = body.count - 1
            var status = 200
            if let r = request.range(of: "Range: bytes="),
               let line = request[r.upperBound...].components(separatedBy: "\r\n").first {
                let parts = line.components(separatedBy: "-")
                start = Int(parts.first ?? "") ?? 0
                if parts.count > 1, let e = Int(parts[1]) { end = min(e, body.count - 1) }
                status = 206
            }
            guard start <= end, start < body.count else { conn.cancel(); return }
            let slice = body.subdata(in: start..<(end + 1))

            var head = "HTTP/1.1 \(status) \(status == 206 ? "Partial Content" : "OK")\r\n"
            head += "Content-Length: \(slice.count)\r\n"
            head += "Accept-Ranges: bytes\r\n"
            head += "Content-Type: video/mp4\r\n"
            if status == 206 {
                head += "Content-Range: bytes \(start)-\(end)/\(body.count)\r\n"
            }
            head += "Connection: close\r\n\r\n"

            var out = Data(head.utf8)
            if method != "HEAD" { out.append(slice) }
            conn.send(content: out, completion: .contentProcessed { _ in conn.cancel() })
        }
    }
}
