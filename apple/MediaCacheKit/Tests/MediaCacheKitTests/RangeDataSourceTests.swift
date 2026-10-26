import XCTest
import Network
@testable import MediaCacheKit
import CMediaCache

// MARK: - range-source's registry, as the adapter finds it: by Objective-C name

@objc(RangeDataInfo)
final class TestRangeDataInfo: NSObject {
    @objc let size: Int64
    @objc let etag: String?
    @objc let lastModified: String?

    @objc(initWithSize:etag:lastModified:)
    init(size: Int64, etag: String?, lastModified: String?) {
        self.size = size
        self.etag = etag
        self.lastModified = lastModified
    }
}

@objc(RangeDataSources)
final class TestRangeDataSources: NSObject {
    private static let lock = NSLock()
    private static var sources: [String: AnyObject] = [:]

    @objc(registerDataSource:name:)
    static func register(_ source: AnyObject, name: String) {
        lock.lock(); defer { lock.unlock() }
        sources[name] = source
    }

    @objc(unregisterName:)
    static func unregister(name: String) {
        lock.lock(); defer { lock.unlock() }
        sources[name] = nil
    }

    @objc(dataSourceNamed:)
    static func dataSource(named name: String) -> AnyObject? {
        lock.lock(); defer { lock.unlock() }
        return sources[name]
    }
}

/// How a player calls a data source.
@objc private protocol PlayerSideDataSource {
    @objc(readURL:offset:length:headers:response:data:completion:)
    func read(url: URL, offset: Int64, length: Int64, headers: [String: String],
              response: @escaping (AnyObject) -> Void,
              data: @escaping (Data) -> Void,
              completion: @escaping (Error?) -> Void) -> AnyObject
}

// MARK: - A server that answers byte ranges

private final class RangeServer {
    let body: Data
    private var listener: NWListener!
    private let queue = DispatchQueue(label: "range-server", attributes: .concurrent)
    private let lock = NSLock()
    private var _requests: [[String: String]] = []
    var requests: [[String: String]] { lock.lock(); defer { lock.unlock() }; return _requests }
    /// Sends bodies 16 KB at a time this far apart, so that downloads are still running when a test acts.
    var chunkDelay: TimeInterval = 0

    init(body: Data) { self.body = body }

    func start() throws {
        listener = try NWListener(using: .tcp, on: .any)
        let ready = DispatchSemaphore(value: 0)
        listener.stateUpdateHandler = { if case .ready = $0 { ready.signal() } }
        listener.newConnectionHandler = { [weak self] in self?.handle($0) }
        listener.start(queue: queue)
        ready.wait()
    }

    func stop() { listener.cancel() }

    func url(_ path: String) -> URL { URL(string: "http://127.0.0.1:\(listener.port!.rawValue)\(path)")! }

    private func handle(_ conn: NWConnection) {
        conn.start(queue: queue)
        conn.receive(minimumIncompleteLength: 1, maximumLength: 65536) { [weak self] data, _, _, _ in
            guard let self, let data, let text = String(data: data, encoding: .utf8) else { conn.cancel(); return }
            var headers: [String: String] = [:]
            for line in text.components(separatedBy: "\r\n").dropFirst() {
                guard let colon = line.firstIndex(of: ":") else { continue }
                headers[line[..<colon].lowercased()] = line[line.index(after: colon)...].trimmingCharacters(in: .whitespaces)
            }
            self.lock.lock(); self._requests.append(headers); self.lock.unlock()

            let total = self.body.count
            var start = 0, end = total - 1, status = "200 OK"
            if let range = headers["range"], range.hasPrefix("bytes=") {
                let parts = range.dropFirst(6).split(separator: "-", omittingEmptySubsequences: false)
                start = Int(parts[0]) ?? 0
                if parts.count > 1, let last = Int(parts[1]) { end = min(last, total - 1) }
                status = "206 Partial Content"
            }
            let slice = self.body.subdata(in: start..<(end + 1))
            var head = "HTTP/1.1 \(status)\r\nContent-Length: \(slice.count)\r\nAccept-Ranges: bytes\r\nConnection: close\r\n"
            if status.hasPrefix("206") { head += "Content-Range: bytes \(start)-\(end)/\(total)\r\n" }
            head += "\r\n"
            guard self.chunkDelay > 0 else {
                var response = Data(head.utf8)
                response.append(slice)
                conn.send(content: response, completion: .contentProcessed { _ in conn.cancel() })
                return
            }
            conn.send(content: Data(head.utf8), completion: .contentProcessed { _ in })
            self.sendSlowly(slice, from: 0, on: conn)
        }
    }

    private func sendSlowly(_ body: Data, from offset: Int, on conn: NWConnection) {
        guard offset < body.count else { conn.cancel(); return }
        let end = min(offset + 16 * 1024, body.count)
        conn.send(content: body.subdata(in: offset..<end), completion: .contentProcessed { [weak self] error in
            guard let self, error == nil else { conn.cancel(); return }
            self.queue.asyncAfter(deadline: .now() + self.chunkDelay) {
                self.sendSlowly(body, from: end, on: conn)
            }
        })
    }
}

// MARK: - Tests

final class RangeDataSourceTests: XCTestCase {
    private var server: RangeServer!
    private var cache: MediaCache!
    private var basePath: String!
    private let body = Data((0..<(600 * 1024)).map { UInt8(truncatingIfNeeded: $0 &* 31 % 251) })

    override func setUp() {
        super.setUp()
        server = RangeServer(body: body)
        try! server.start()
        basePath = NSTemporaryDirectory() + "test_rs_\(ProcessInfo.processInfo.globallyUniqueString)"
        cache = MediaCache(config: CacheConfig(basePath: basePath, maxSizeBytes: 50 * 1024 * 1024, strategy: .cacheFirst))
    }

    override func tearDown() {
        server.stop()
        cache.destroy()
        cache = nil
        try? FileManager.default.removeItem(atPath: basePath)
        super.tearDown()
    }

    private struct Result {
        var size: Int64 = -2
        var bytes = Data()
        var error: Error?
    }

    private func source(_ name: String = MediaCache.rangeDataSourceName) -> PlayerSideDataSource {
        let registered = TestRangeDataSources.dataSource(named: name)
        XCTAssertNotNil(registered)
        return unsafeBitCast(registered!, to: PlayerSideDataSource.self)
    }

    private func read(_ source: PlayerSideDataSource, offset: Int64, length: Int64,
                      headers: [String: String] = [:]) -> Result {
        var result = Result()
        let done = expectation(description: "read")
        let lock = NSLock()
        _ = source.read(url: server.url("/clip.webm"), offset: offset, length: length, headers: headers,
                        response: { info in
                            lock.lock(); result.size = (info as! TestRangeDataInfo).size; lock.unlock()
                        },
                        data: { bytes in
                            lock.lock(); result.bytes.append(bytes); lock.unlock()
                        },
                        completion: { error in
                            lock.lock(); result.error = error; lock.unlock()
                            done.fulfill()
                        })
        wait(for: [done], timeout: 30)
        return result
    }

    func testRegistersUnderItsName() {
        XCTAssertTrue(MCRangeSourceBridge.isAvailable)
        XCTAssertTrue(cache.registerRangeDataSource())
        XCTAssertNotNil(TestRangeDataSources.dataSource(named: "mediacache"))
    }

    func testReadsAFileNotCachedYetWithItsSize() {
        cache.registerRangeDataSource()
        let source = source()
        let first = read(source, offset: 0, length: 256 * 1024)
        XCTAssertNil(first.error)
        XCTAssertEqual(first.size, Int64(body.count))
        XCTAssertEqual(first.bytes, body.prefix(256 * 1024))

        let rest = read(source, offset: 256 * 1024, length: 4 * 1024 * 1024)
        XCTAssertNil(rest.error)
        XCTAssertEqual(rest.bytes, body.suffix(from: 256 * 1024))
    }

    func testReadsFromAnOffset() {
        cache.registerRangeDataSource()
        let result = read(source(), offset: 500_000, length: 50_000)
        XCTAssertNil(result.error)
        XCTAssertEqual(result.bytes, body.subdata(in: 500_000..<550_000))
    }

    func testAReadAtTheEndEndsAtOnce() {
        cache.registerRangeDataSource()
        let source = source()
        _ = read(source, offset: 0, length: 1024)
        let result = read(source, offset: Int64(body.count), length: 1024)
        XCTAssertNil(result.error)
        XCTAssertEqual(result.size, Int64(body.count))
        XCTAssertTrue(result.bytes.isEmpty)
    }

    func testASecondReadComesFromTheCache() {
        cache.registerRangeDataSource()
        let source = source()
        XCTAssertEqual(read(source, offset: 0, length: Int64(body.count)).bytes, body)
        let fetched = server.requests.count
        XCTAssertEqual(read(source, offset: 0, length: Int64(body.count)).bytes, body)
        XCTAssertEqual(server.requests.count, fetched)
    }

    // "Clear and reload": the file's last session is still kept when its entry goes.
    func testAFileReadAgainAfterItsEntryIsRemovedComesWithItsSize() {
        cache.registerRangeDataSource()
        let source = source()
        XCTAssertEqual(read(source, offset: 0, length: Int64(body.count)).bytes, body)
        cache.invalidate(server.url("/clip.webm").absoluteString)

        let again = read(source, offset: 0, length: 256 * 1024)
        XCTAssertNil(again.error)
        XCTAssertEqual(again.size, Int64(body.count))
        XCTAssertEqual(again.bytes, body.prefix(256 * 1024))
    }

    func testSendsThePlayersHeaders() {
        cache.registerRangeDataSource()
        _ = read(source(), offset: 0, length: 1024, headers: ["X-Player": "alpha-video"])
        XCTAssertTrue(server.requests.contains { $0["x-player"] == "alpha-video" })
    }

    // Two readers of one file with sessions of their own: two players registered apart, or a
    // player and an AVPlayer. The one stopping must leave the other's download running.
    func testOneReaderStoppingLeavesAnotherReaderOfTheFileItsBytes() {
        server.chunkDelay = 0.05
        XCTAssertTrue(cache.registerRangeDataSource(name: "first"))
        XCTAssertTrue(cache.registerRangeDataSource(name: "second"))

        let firstDone = expectation(description: "first read")
        let firstRead = source("first").read(
            url: server.url("/clip.webm"), offset: 0, length: Int64(body.count), headers: [:],
            response: { _ in }, data: { _ in }, completion: { _ in firstDone.fulfill() })

        Thread.sleep(forTimeInterval: 0.3)
        let offset = 400 * 1024
        var tail = Data()
        var tailError: Error?
        let lock = NSLock()
        let secondDone = expectation(description: "second read")
        _ = source("second").read(
            url: server.url("/clip.webm"), offset: Int64(offset), length: Int64(body.count - offset), headers: [:],
            response: { _ in },
            data: { bytes in lock.lock(); tail.append(bytes); lock.unlock() },
            completion: { error in lock.lock(); tailError = error; lock.unlock(); secondDone.fulfill() })

        Thread.sleep(forTimeInterval: 0.3)
        (firstRead as! NSObject).perform(NSSelectorFromString("cancel"))
        wait(for: [firstDone], timeout: 15)

        wait(for: [secondDone], timeout: 20)
        lock.lock(); defer { lock.unlock() }
        XCTAssertNil(tailError)
        XCTAssertEqual(tail, body.suffix(from: offset))
    }

    func testUnregisterAndDestroyRemoveTheName() {
        XCTAssertTrue(cache.registerRangeDataSource(name: "first"))
        XCTAssertTrue(cache.registerRangeDataSource(name: "second"))
        cache.unregisterRangeDataSource(name: "first")
        XCTAssertNil(TestRangeDataSources.dataSource(named: "first"))
        XCTAssertNotNil(TestRangeDataSources.dataSource(named: "second"))
        cache.destroy()
        XCTAssertNil(TestRangeDataSources.dataSource(named: "second"))
        XCTAssertFalse(cache.registerRangeDataSource(name: "third"))
        XCTAssertNil(TestRangeDataSources.dataSource(named: "third"))
    }

    func testTheBridgeFacadeRegistersFromJSONAndUnregistersEverything() {
        let kit = MCKitCache(borrowingHandle: cache.nativeWrapper.cppHandle())
        let json = #"{"strategy":{"type":"network-first"},"headerKeys":["X-App"],"headerValues":["rn"]}"#
        XCTAssertTrue(kit.registerRangeDataSource(name: "rn", downloadMode: "progressive", optionsJSON: json))
        XCTAssertTrue(kit.registerRangeDataSource(name: "rn-full", downloadMode: "full", optionsJSON: nil))
        _ = read(source("rn"), offset: 0, length: 1024)
        XCTAssertTrue(server.requests.contains { $0["x-app"] == "rn" })

        kit.unregisterRangeDataSources()
        XCTAssertNil(TestRangeDataSources.dataSource(named: "rn"))
        XCTAssertNil(TestRangeDataSources.dataSource(named: "rn-full"))
    }
}
