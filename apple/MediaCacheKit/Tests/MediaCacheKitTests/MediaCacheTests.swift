import XCTest
import Network
import CMediaCacheTestSupport
@testable import MediaCacheKit

// MARK: - Lightweight HTTP Server for Tests

private final class TestHTTPServer {
    /// One queued reply. `chunkSize == 0` (default) means "send the whole
    /// body in a single `conn.send`" - the legacy fast path. A positive
    /// `chunkSize` switches to a paced delivery loop (used by the
    /// `HandleSurfaceTests` throttle suite to emit deterministic
    /// `DOWNLOAD_PROGRESS` ticks).
    private struct Response {
        let status: Int
        let body: Data
        let headers: [String: String]
        let delay: TimeInterval
        let chunkSize: Int
        let interChunkDelay: TimeInterval
    }

    private var listener: NWListener!
    private let queue = DispatchQueue(label: "test-http-server", attributes: .concurrent)
    private var responses: [Response] = []
    private let lock = NSLock()
    private(set) var requestCount = 0
    var port: UInt16 { listener.port!.rawValue }

    func enqueue(
        _ body: String,
        status: Int = 200,
        headers: [String: String] = [:],
        delay: TimeInterval = 0
    ) {
        lock.lock(); defer { lock.unlock() }
        responses.append(Response(
            status: status, body: Data(body.utf8), headers: headers,
            delay: delay, chunkSize: 0, interChunkDelay: 0,
        ))
    }

    /// Enqueue a response used for §P1.5g cold-fan-in: the first (and only)
    /// HTTP request the native leader gate will emit parks for `delay`
    /// seconds so every follower caller has time to subscribe to the
    /// shared in-flight promise before the leader finishes its fetch.
    func enqueueHeld(body: String, delay: TimeInterval = 0.2) {
        enqueue(body, delay: delay)
    }

    /// Enqueue a binary response that the server delivers in
    /// `chunkSize`-byte slices with `interChunkDelay` seconds between
    /// each one. Used by the `Handle.on(.downloadProgress)` throttle
    /// tests - by spacing chunks well apart we get a deterministic
    /// number of `DOWNLOAD_PROGRESS` events from the native engine, so
    /// the test can assert "successive deliveries are ≥ everyMs apart"
    /// without flakes.
    ///
    /// The body is `payload.count` bytes long; `Content-Length` is
    /// emitted up-front so the engine populates `totalBytes` / `percent`
    /// on every progress tick.
    func enqueueChunked(
        body payload: Data,
        chunkSize: Int,
        interChunkDelay: TimeInterval,
        status: Int = 200,
        headers: [String: String] = [:]
    ) {
        precondition(chunkSize > 0, "chunkSize must be positive")
        lock.lock(); defer { lock.unlock() }
        responses.append(Response(
            status: status, body: payload, headers: headers,
            delay: 0, chunkSize: chunkSize, interChunkDelay: interChunkDelay,
        ))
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
        conn.receive(minimumIncompleteLength: 1, maximumLength: 65536) { [weak self] _, _, _, _ in
            guard let self else { conn.cancel(); return }
            self.lock.lock()
            self.requestCount += 1
            let r: Response
            if !self.responses.isEmpty {
                r = self.responses.removeFirst()
            } else {
                r = Response(
                    status: 500, body: Data("No response queued".utf8),
                    headers: [:], delay: 0, chunkSize: 0, interChunkDelay: 0,
                )
            }
            self.lock.unlock()

            // Always ship the headers first - even chunked bodies need
            // the `Content-Length` up-front so the engine can populate
            // `totalBytes` on every `DOWNLOAD_PROGRESS` tick.
            let sendHeaders: () -> Void = {
                var hdr = "HTTP/1.1 \(r.status) OK\r\nContent-Length: \(r.body.count)\r\nConnection: close\r\n"
                for (k, v) in r.headers { hdr += "\(k): \(v)\r\n" }
                hdr += "\r\n"
                conn.send(content: Data(hdr.utf8), completion: .contentProcessed { _ in })
            }

            let sendWhole: () -> Void = {
                sendHeaders()
                conn.send(content: r.body, completion: .contentProcessed { _ in conn.cancel() })
            }

            // Paced delivery: send the headers, then walk the body in
            // `chunkSize` slices with `interChunkDelay` between each.
            // Each `conn.send(...)` produces one TCP write, which the
            // client-side `URLSession` typically surfaces as a separate
            // `urlSession(_:dataTask:didReceive:)` callback - and
            // therefore one `DOWNLOAD_PROGRESS` event from the native
            // engine. That gives the throttle suite a predictable
            // number of ticks to coalesce.
            let sendChunked: () -> Void = {
                sendHeaders()
                var offset = 0
                func sendNextChunk() {
                    if offset >= r.body.count {
                        conn.cancel()
                        return
                    }
                    let end = min(offset + r.chunkSize, r.body.count)
                    let slice = r.body.subdata(in: offset..<end)
                    offset = end
                    conn.send(content: slice, completion: .contentProcessed { _ in
                        if r.interChunkDelay > 0 {
                            self.queue.asyncAfter(deadline: .now() + r.interChunkDelay) {
                                sendNextChunk()
                            }
                        } else {
                            sendNextChunk()
                        }
                    })
                }
                sendNextChunk()
            }

            let send: () -> Void = (r.chunkSize > 0) ? sendChunked : sendWhole

            if r.delay > 0 {
                self.queue.asyncAfter(deadline: .now() + r.delay) { send() }
            } else {
                send()
            }
        }
    }
}

// MARK: - Concurrency-safe test helpers

/// Lock-protected counter used in `@Sendable` closures (e.g. signed-URL
/// resolvers) where Swift 6 forbids capturing a mutable `var` from the
/// enclosing scope.
private final class AtomicCounter: @unchecked Sendable {
    private let lock = NSLock()
    private var _value = 0

    @discardableResult
    func increment() -> Int {
        lock.lock(); defer { lock.unlock() }
        _value += 1
        return _value
    }

    var value: Int {
        lock.lock(); defer { lock.unlock() }
        return _value
    }
}

// MARK: - MediaCache Lifecycle Tests

final class MediaCacheLifecycleTests: XCTestCase {

    private var server: TestHTTPServer!
    private var cache: MediaCache!
    private var basePath: String!

    override func setUp() {
        super.setUp()
        server = TestHTTPServer()
        try! server.start()

        basePath = NSTemporaryDirectory() + "test_mc_\(ProcessInfo.processInfo.globallyUniqueString)"
        cache = MediaCache(config: CacheConfig(
            basePath: basePath,
            maxSizeBytes: 10 * 1024 * 1024,
            strategy: .cacheFirst
        ))
    }

    override func tearDown() {
        server.stop()
        cache = nil
        try? FileManager.default.removeItem(atPath: basePath)
        super.tearDown()
    }

    @discardableResult
    private func fetchAssertOk(_ path: String, options: GetOptions = GetOptions()) async throws -> CachedMedia {
        let result = try await cache.get(server.url(path), options: options).value
        XCTAssertNotNil(result, "get(\(path)) returned nil - HTTP fetch likely failed")
        return result!
    }

    // ─── Get / Has ───────────────────────────────────────────────

    func testGetFetchesAndCaches() async throws{
        server.enqueue("hello-world")
        let result = try await fetchAssertOk("/file.txt")
        XCTAssertGreaterThan(result.sizeBytes, 0)
        XCTAssertTrue(cache.has(server.url("/file.txt")))
    }

    func testGetServesFromCacheOnSecondCall() async throws{
        server.enqueue("data-one")
        let r1 = try await fetchAssertOk("/cached.txt")
        XCTAssertFalse(r1.fromCache)

        let r2 = try await fetchAssertOk("/cached.txt")
        XCTAssertTrue(r2.fromCache)
        XCTAssertEqual(server.requestCount, 1)
    }

    func testHasReturnsFalseForUncachedKey() {
        XCTAssertFalse(cache.has("https://example.com/never-fetched"))
    }

    // ─── Invalidate ──────────────────────────────────────────────

    func testInvalidateRemovesEntry() async throws{
        server.enqueue("to-delete")
        try await fetchAssertOk("/deleteme.txt")
        XCTAssertTrue(cache.has(server.url("/deleteme.txt")))

        cache.invalidate(server.url("/deleteme.txt"))
        XCTAssertFalse(cache.has(server.url("/deleteme.txt")))
    }

    func testInvalidateManyRemovesEveryKeyItIsGiven() async throws{
        server.enqueue("one")
        server.enqueue("two")
        server.enqueue("three")
        try await fetchAssertOk("/m1.txt")
        try await fetchAssertOk("/m2.txt")
        try await fetchAssertOk("/m3.txt")

        let removed = cache.invalidateMany([server.url("/m1.txt"), server.url("/m2.txt")])
        XCTAssertEqual(removed, 2)
        XCTAssertFalse(cache.has(server.url("/m1.txt")))
        XCTAssertFalse(cache.has(server.url("/m2.txt")))
        XCTAssertTrue(cache.has(server.url("/m3.txt")))
    }

    func testInvalidateManyCountsOnlyTheKeysThatWereThere() async throws{
        server.enqueue("only-one")
        try await fetchAssertOk("/m4.txt")

        let removed = cache.invalidateMany([server.url("/m4.txt"), "https://example.com/never-cached"])
        XCTAssertEqual(removed, 1)
        XCTAssertEqual(cache.invalidateMany([]), 0)
    }

    func testInvalidateByTagRemovesTaggedEntries() async throws{
        server.enqueue("tagged1")
        server.enqueue("tagged2")
        server.enqueue("untagged")

        try await fetchAssertOk("/t1.txt", options: GetOptions(tags: ["campaign"]))
        try await fetchAssertOk("/t2.txt", options: GetOptions(tags: ["campaign"]))
        try await fetchAssertOk("/u1.txt", options: GetOptions(tags: ["other"]))

        let removed = cache.invalidateByTag("campaign")
        XCTAssertEqual(removed, 2)
        XCTAssertFalse(cache.has(server.url("/t1.txt")))
        XCTAssertFalse(cache.has(server.url("/t2.txt")))
        XCTAssertTrue(cache.has(server.url("/u1.txt")))
    }

    func testSoftInvalidateKeepsTheBytes() async throws {
        server.enqueue("soft-one")
        server.enqueue("soft-two")
        try await fetchAssertOk("/s1.txt", options: GetOptions(tags: ["soft"]))
        try await fetchAssertOk("/s2.txt")

        cache.invalidate(server.url("/s2.txt"), mode: .soft)
        XCTAssertEqual(cache.invalidateByTag("soft", mode: .soft), 1)
        XCTAssertTrue(cache.has(server.url("/s1.txt")))
        XCTAssertTrue(cache.has(server.url("/s2.txt")))
    }

    // ─── Revalidate ──────────────────────────────────────────────

    func testRevalidateNotModifiedKeepsTheEntry() async throws {
        server.enqueue("v1", headers: ["ETag": "\"v1\"", "Cache-Control": "max-age=60"])
        server.enqueue("", status: 304, headers: ["ETag": "\"v1\""])
        try await fetchAssertOk("/rv-304.txt")

        let r = await cache.revalidate(server.url("/rv-304.txt"))

        XCTAssertEqual(r.status, .notModified)
        XCTAssertEqual(r.entry?.cachedBytes, 2)
        XCTAssertNil(r.error)
        XCTAssertEqual(server.requestCount, 2)
    }

    func testRevalidateReplacesAChangedBody() async throws {
        server.enqueue("v1", headers: ["ETag": "\"v1\""])
        server.enqueue("version-2", headers: ["ETag": "\"v2\""])
        try await fetchAssertOk("/rv-200.txt")

        let r = await cache.revalidate(server.url("/rv-200.txt"))

        XCTAssertEqual(r.status, .updated)
        XCTAssertEqual(r.entry?.cachedBytes, 9)
    }

    func testRevalidateUnknownKeyFails() async {
        let r = await cache.revalidate("https://example.com/never-cached")

        XCTAssertEqual(r.status, .failed)
        XCTAssertEqual(r.errorCode, "ENTRY_NOT_FOUND")
        XCTAssertNotNil(r.error)
        XCTAssertNil(r.entry)
        XCTAssertEqual(server.requestCount, 0)
    }

    func testHandleRevalidateUsesItsCacheKey() async throws {
        server.enqueue("handle-v1", headers: ["ETag": "\"h1\""])
        server.enqueue("", status: 304, headers: ["ETag": "\"h1\""])
        let handle = cache.get(server.url("/rv-handle.txt"))
        _ = try await handle.value

        let r = await handle.revalidate()

        XCTAssertEqual(r.status, .notModified)
        XCTAssertEqual(r.cacheKey, handle.cacheKey)
    }

    // ─── Clear ───────────────────────────────────────────────────

    func testClearRemovesAllEntries() async throws{
        server.enqueue("a")
        server.enqueue("b")
        try await fetchAssertOk("/a.txt")
        try await fetchAssertOk("/b.txt")
        XCTAssertEqual(cache.entries.count, 2)

        cache.clear()
        XCTAssertEqual(cache.entries.count, 0)
    }

    // ─── Stats / Metrics ─────────────────────────────────────────

    func testStatsReflectCachedData() async throws{
        server.enqueue("stats-data")
        try await fetchAssertOk("/stats.txt")

        let stats = cache.stats
        XCTAssertEqual(stats.entryCount, 1)
        XCTAssertGreaterThan(stats.totalSizeBytes, 0)
        XCTAssertEqual(stats.maxSizeBytes, 10 * 1024 * 1024)
    }

    func testMetricsTrackRequests() async throws{
        server.enqueue("m1")
        try await fetchAssertOk("/m1.txt")
        _ = try await fetchAssertOk("/m1.txt") // cache hit

        let metrics = cache.metrics
        XCTAssertEqual(metrics.totalRequests, 2)
        XCTAssertGreaterThanOrEqual(metrics.cacheHits, 1)
    }

    func testResetMetricsClearsCounters() async throws{
        server.enqueue("rm")
        try await fetchAssertOk("/rm.txt")
        cache.resetMetrics()
        XCTAssertEqual(cache.metrics.totalRequests, 0)
    }

    // ─── Entries ─────────────────────────────────────────────────

    func testEntriesReturnsAllEntries() async throws{
        server.enqueue("e1")
        server.enqueue("e2")
        try await fetchAssertOk("/e1.txt")
        try await fetchAssertOk("/e2.txt")
        XCTAssertEqual(cache.entries.count, 2)
    }

    // ─── Pin / Unpin ─────────────────────────────────────────────

    func testPinAndUnpinRoundTrip() async throws{
        server.enqueue("pinned")
        try await fetchAssertOk("/pin.txt")

        cache.pin(server.url("/pin.txt"))
        let entry = cache.entries.first { $0.cacheKey == server.url("/pin.txt") }
        XCTAssertTrue(entry!.pinned)

        cache.unpin(server.url("/pin.txt"))
        let entry2 = cache.entries.first { $0.cacheKey == server.url("/pin.txt") }
        XCTAssertFalse(entry2!.pinned)
    }

    func testPinSurvivesSubsequentGet() async throws{
        server.enqueue("pin-survive-1")
        server.enqueue("pin-survive-1")
        try await fetchAssertOk("/pin-survive.txt")

        cache.pin(server.url("/pin-survive.txt"))
        let pinned = cache.entries.first { $0.cacheKey == server.url("/pin-survive.txt") }
        XCTAssertTrue(pinned!.pinned, "entry should be pinned after pin()")

        try await fetchAssertOk("/pin-survive.txt")
        let afterGet = cache.entries.first { $0.cacheKey == server.url("/pin-survive.txt") }
        XCTAssertTrue(afterGet!.pinned, "pin must survive a subsequent get()")
    }

    func testGetWithPinnedOption() async throws{
        server.enqueue("pinopt")
        try await fetchAssertOk("/pinopt.txt", options: GetOptions(pinned: true))

        let entry = cache.entries.first { $0.cacheKey == server.url("/pinopt.txt") }
        XCTAssertTrue(entry!.pinned)
    }

    // ─── Sync ────────────────────────────────────────────────────

    func testSyncOnCleanCacheReturnsZeroes() async throws{
        server.enqueue("sync")
        try await fetchAssertOk("/sync.txt")
        let result = cache.sync()
        XCTAssertEqual(result.orphanedEntries, 0)
        XCTAssertEqual(result.orphanedFiles, 0)
    }

    /// Phase 2 sweeps unowned directories under the store's data subtree, so
    /// that is what an "orphan on disk" has to be for these two tests.
    private func plantOrphanDir(_ name: String) -> String {
        let path = basePath + "/data/" + name
        try? FileManager.default.createDirectory(atPath: path, withIntermediateDirectories: true)
        return path
    }

    /// A bare `sync()` inherits the cache's own policy rather than assuming
    /// either answer, so a host that asked for deletion keeps getting it.
    func testBareSyncInheritsConfiguredRemoveOrphans() async throws {
        let orphan = plantOrphanDir("orphan-inherit")

        // Default config: leaves it where it is.
        XCTAssertEqual(cache.sync().removedFiles, 0)
        XCTAssertTrue(FileManager.default.fileExists(atPath: orphan))

        // Same call, on a cache configured to reclaim. Reaching native at all is
        // the point: the group only exists on this side of the bridge.
        let deleting = MediaCache(config: CacheConfig(
            basePath: basePath,
            sync: SyncConfig(onStartup: false, removeOrphanedFiles: true)
        ))
        XCTAssertGreaterThan(deleting.sync().removedFiles, 0)
        XCTAssertFalse(FileManager.default.fileExists(atPath: orphan))
    }

    /// The per-call argument overrides the config in both directions.
    func testSyncArgumentOverridesConfig() async throws {
        let orphan = plantOrphanDir("orphan-override")

        let deleting = MediaCache(config: CacheConfig(
            basePath: basePath,
            sync: SyncConfig(onStartup: false, removeOrphanedFiles: true)
        ))
        XCTAssertEqual(deleting.sync(removeOrphans: false).removedFiles, 0)
        XCTAssertTrue(FileManager.default.fileExists(atPath: orphan))

        XCTAssertGreaterThan(cache.sync(removeOrphans: true).removedFiles, 0)
        XCTAssertFalse(FileManager.default.fileExists(atPath: orphan))
    }

    // ─── Strategies ──────────────────────────────────────────────

    func testNetworkOnlyDoesNotCache() async throws{
        server.enqueue("netonly")
        let result = try await fetchAssertOk("/netonly.txt", options: GetOptions(strategy: .networkOnly))
        XCTAssertFalse(result.fromCache)
        XCTAssertFalse(cache.has(server.url("/netonly.txt")))
    }

    func testNetworkOnlyBodyIsReadFromMemory() async throws {
        server.enqueue("{\"held\":\"in memory\"}")
        let result = try await fetchAssertOk("/netonly.json", options: GetOptions(strategy: .networkOnly))

        XCTAssertEqual(result.rawSrc, "")
        XCTAssertEqual(try result.text(), "{\"held\":\"in memory\"}")
        XCTAssertEqual(try result.json() as? [String: String], ["held": "in memory"])
    }

    func testNetworkOnlyEmptySrcWarnsOncePerCache() async throws {
        let sink = RecordingLogger()
        let logged = MediaCache(config: CacheConfig(basePath: basePath + "-logged", logger: sink))
        defer { try? FileManager.default.removeItem(atPath: basePath + "-logged") }
        server.enqueue("one")
        server.enqueue("two")

        for path in ["/one.txt", "/two.txt"] {
            let media = try await logged.get(server.url(path), options: GetOptions(strategy: .networkOnly)).value
            XCTAssertEqual(media?.src, "")
            XCTAssertEqual(media?.src, "")
        }

        XCTAssertEqual(sink.events(LogEvents.storageSrcUnavailable).count, 1)
    }

    func testNetworkOnlyBodyOverTheCapFails() async throws {
        let capped = MediaCache(config: CacheConfig(basePath: basePath + "-capped", maxInMemoryBodyBytes: 4))
        defer { try? FileManager.default.removeItem(atPath: basePath + "-capped") }
        server.enqueue("more than four bytes")

        do {
            _ = try await capped.get(server.url("/big.txt"), options: GetOptions(strategy: .networkOnly)).value
            XCTFail("a body over maxInMemoryBodyBytes must fail")
        } catch MediaCacheError.getFailed(let message) {
            XCTAssertTrue(message.contains("maxInMemoryBodyBytes"), message)
        }
    }

    func testRequestCapOverridesTheCacheCap() async throws {
        let capped = MediaCache(config: CacheConfig(basePath: basePath + "-raised", maxInMemoryBodyBytes: 4))
        defer { try? FileManager.default.removeItem(atPath: basePath + "-raised") }
        server.enqueue("more than four bytes")

        let options = GetOptions(strategy: .networkOnly, maxInMemoryBodyBytes: 1024)
        let media = try await capped.get(server.url("/raised.txt"), options: options).value
        XCTAssertEqual(try XCTUnwrap(media).text(), "more than four bytes")
    }

    /// "sqlite" is the example adapter CMediaCacheTestSupport links in; it keeps no files.
    func testStoredBodyWithoutAFileIsReadThroughTheCache() async throws {
        let dir = basePath + "-sqlite"
        let fileless = MediaCache(config: CacheConfig(basePath: dir, storageAdapterType: "sqlite"))
        defer { try? FileManager.default.removeItem(atPath: dir) }
        server.enqueue("kept in a blob column")

        let miss = try await fileless.get(server.url("/blob.txt")).value
        let hit = try await fileless.get(server.url("/blob.txt")).value

        XCTAssertEqual(miss?.rawSrc, "")
        XCTAssertEqual(try miss?.text(), "kept in a blob column")
        XCTAssertEqual(hit?.fromCache, true)
        XCTAssertEqual(hit?.rawSrc, "")
        XCTAssertEqual(hit?.hasSrc, false)
        XCTAssertEqual(hit?.isInMemory, false)
        XCTAssertEqual(try hit?.text(), "kept in a blob column")
        XCTAssertEqual(server.requestCount, 1)
        XCTAssertFalse(FileManager.default.fileExists(atPath: dir + "/data/.assembled"))
    }

    func testStoredBodyWithoutAFileThrowsOnceGone() async throws {
        let dir = basePath + "-sqlite-gone"
        let fileless = MediaCache(config: CacheConfig(basePath: dir, storageAdapterType: "sqlite"))
        defer { try? FileManager.default.removeItem(atPath: dir) }
        server.enqueue("short-lived")

        let fetched = try await fileless.get(server.url("/gone.txt")).value
        let media = try XCTUnwrap(fetched)
        fileless.invalidate(media.cacheKey)

        XCTAssertThrowsError(try media.data())
    }

    func testEncryptingStorageAdapterKeepsOnlySealedBytesOnDisk() async throws {
        XCTAssertEqual(mc_xor_fs_example_loaded(), 1)
        mc_xor_fs_example_reset_counters()
        let dir = basePath + "-xor-fs"
        let sealed = MediaCache(config: CacheConfig(
            basePath: dir, storageAdapterType: "xor-fs",
            storageAdapterConfig: ["key": "swift-test-key"]))
        defer { try? FileManager.default.removeItem(atPath: dir) }
        let plaintext = "stored sealed, read back plain"
        server.enqueue(plaintext)

        _ = try await sealed.get(server.url("/sealed.txt")).value
        let fetched = try await sealed.get(server.url("/sealed.txt")).value
        let hit = try XCTUnwrap(fetched)

        XCTAssertEqual(mc_xor_fs_example_created_count(), 1)
        XCTAssertEqual(hit.fromCache, true)
        XCTAssertEqual(hit.hasSrc, false)
        XCTAssertEqual(try hit.text(), plaintext)
        XCTAssertEqual(server.requestCount, 1)

        let dataDir = URL(fileURLWithPath: dir + "/data")
        let stored = (FileManager.default.enumerator(at: dataDir, includingPropertiesForKeys: nil)?
            .compactMap { $0 as? URL } ?? [])
            .compactMap { try? Data(contentsOf: $0) }
        XCTAssertTrue(stored.contains { $0.count == plaintext.utf8.count })
        XCTAssertFalse(stored.contains { $0 == Data(plaintext.utf8) })
    }

    func testCacheOnlyThrowsOnMiss() async throws{
        // Parity with the JS core's CacheOnlyMissError: a cache-only miss is a
        // terminal failure ("response or throw"), not a nil success.
        do {
            _ = try await cache.get(server.url("/cacheonly.txt"), options: GetOptions(strategy: .cacheOnly)).value
            XCTFail("cache-only miss must throw MediaCacheError.cacheOnlyMiss")
        } catch MediaCacheError.cacheOnlyMiss {
            // expected
        }
    }

    func testNetworkFirstAlwaysHitsNetwork() async throws{
        server.enqueue("nf1")
        server.enqueue("nf2")

        try await fetchAssertOk("/nf.txt", options: GetOptions(strategy: .networkFirst))
        try await fetchAssertOk("/nf.txt", options: GetOptions(strategy: .networkFirst))

        XCTAssertEqual(server.requestCount, 2)
    }

    // ─── TTL ─────────────────────────────────────────────────────

    func testTtlZeroExpiresImmediately() async throws{
        server.enqueue("ttl0-1")
        server.enqueue("ttl0-2")

        try await fetchAssertOk("/ttl0.txt", options: GetOptions(ttl: 0))
        try await fetchAssertOk("/ttl0.txt")

        XCTAssertEqual(server.requestCount, 2)
    }

    func testMaxAgeCacheFirstRespectsIt() async throws{
        server.enqueue("max-age-data", headers: ["Cache-Control": "max-age=3600"])

        let r1 = try await fetchAssertOk("/maxage.txt")
        XCTAssertFalse(r1.fromCache)

        let r2 = try await fetchAssertOk("/maxage.txt")
        XCTAssertTrue(r2.fromCache)
        XCTAssertEqual(server.requestCount, 1)
    }

    func testNoStoreIsIgnoredAndCached() async throws{
        // Policy: `no-store` is intentionally ignored - fetching through
        // MediaCache is treated as intent to cache, so the response is
        // stored like any other. The second get is therefore a cache hit
        // and only one HTTP request is made. (Use the `network-only`
        // strategy to opt out of storage.) See README §TTL & Cache Headers
        // and strategy_engine.cpp.
        server.enqueue("no-store-1", headers: ["Cache-Control": "no-store"])

        let r1 = try await fetchAssertOk("/nostore.txt")
        XCTAssertFalse(r1.fromCache)

        let r2 = try await fetchAssertOk("/nostore.txt")
        XCTAssertTrue(r2.fromCache, "no-store must be ignored - the entry stays cached")
        XCTAssertEqual(server.requestCount, 1)
    }

    func testExplicitTtlZeroOverridesServerMaxAge() async throws{
        server.enqueue("ttl0-override-1", headers: ["Cache-Control": "max-age=3600"])
        server.enqueue("ttl0-override-2", headers: ["Cache-Control": "max-age=3600"])

        try await fetchAssertOk("/ttl0-override.txt", options: GetOptions(ttl: 0))
        try await fetchAssertOk("/ttl0-override.txt")

        XCTAssertEqual(server.requestCount, 2)
    }

    func testImmutableCachesForever() async throws{
        server.enqueue("immutable-data", headers: ["Cache-Control": "immutable"])

        let r1 = try await fetchAssertOk("/immutable.txt")
        XCTAssertFalse(r1.fromCache)

        let r2 = try await fetchAssertOk("/immutable.txt")
        XCTAssertTrue(r2.fromCache)
        XCTAssertEqual(server.requestCount, 1)
    }

    // ─── ignoreServerHeaders (cache-level + per-request) ─────────
    //
    // Verifies the A8 threading contract: `CacheConfig.ignoreServerHeaders`
    // (Swift) → `MCNativeCache` init → `mediacache::MediaCacheConfig`
    // → `StrategyEngine` (C++). Also covers per-request override.

    func testCacheLevelIgnoreServerHeadersIgnoresNoStore() async throws{
        let ishPath = NSTemporaryDirectory() + "test_mc_ish_\(ProcessInfo.processInfo.globallyUniqueString)"
        defer { try? FileManager.default.removeItem(atPath: ishPath) }

        let ishCache = MediaCache(config: CacheConfig(
            basePath: ishPath,
            maxSizeBytes: 10 * 1024 * 1024,
            strategy: .cacheFirst,
            ignoreServerHeaders: true
        ))

        server.enqueue("ish-global-1", headers: ["Cache-Control": "no-store"])

        let r1 = try await ishCache.get(server.url("/ish-global.txt")).value
        XCTAssertNotNil(r1)
        XCTAssertFalse(r1!.fromCache)

        let r2 = try await ishCache.get(server.url("/ish-global.txt")).value
        XCTAssertNotNil(r2)
        XCTAssertTrue(r2!.fromCache,
            "cache-level ignoreServerHeaders=true must cause no-store to be ignored")
        XCTAssertEqual(server.requestCount, 1)
    }

    func testPerRequestIgnoreServerHeadersOverridesCacheLevelFalse() async throws{
        server.enqueue("ish-per-req-1", headers: ["Cache-Control": "no-store"])

        let opts = GetOptions(ignoreServerHeaders: true)
        let r1 = try await cache.get(server.url("/ish-per-req.txt"), options: opts).value
        XCTAssertNotNil(r1)
        XCTAssertFalse(r1!.fromCache)

        let r2 = try await cache.get(server.url("/ish-per-req.txt"), options: opts).value
        XCTAssertNotNil(r2)
        XCTAssertTrue(r2!.fromCache,
            "per-request ignoreServerHeaders=true must override cache-level false")
        XCTAssertEqual(server.requestCount, 1)
    }

    func testCacheLevelIgnoreServerHeadersKeepsEntryPastMaxAge() async throws{
        let ishPath = NSTemporaryDirectory() + "test_mc_ish_maxage_\(ProcessInfo.processInfo.globallyUniqueString)"
        defer { try? FileManager.default.removeItem(atPath: ishPath) }

        let ishCache = MediaCache(config: CacheConfig(
            basePath: ishPath,
            maxSizeBytes: 10 * 1024 * 1024,
            strategy: .cacheFirst,
            ignoreServerHeaders: true
        ))

        server.enqueue("ish-maxage-data", headers: ["Cache-Control": "max-age=1"])

        _ = try await ishCache.get(server.url("/ish-maxage.txt")).value
        try await Task.sleep(nanoseconds: 1_200_000_000)
        let r2 = try await ishCache.get(server.url("/ish-maxage.txt")).value

        XCTAssertNotNil(r2)
        XCTAssertTrue(r2!.fromCache,
            "with ignoreServerHeaders=true even a past-max-age entry must stay cached")
        XCTAssertEqual(server.requestCount, 1)
    }

    func testDefaultStillIgnoresNoStore() async throws{
        // Companion: locks in that even at the default `ignoreServerHeaders`
        // (false), `no-store` is still ignored. The flag governs whether
        // *freshness* headers (max-age/no-cache) are consulted - it is not
        // what makes no-store non-blocking. Only the `network-only` strategy
        // opts out of storage. See README §TTL & Cache Headers.
        server.enqueue("no-store-default-1", headers: ["Cache-Control": "no-store"])

        let r1 = try await fetchAssertOk("/ns-default.txt")
        XCTAssertFalse(r1.fromCache)

        let r2 = try await fetchAssertOk("/ns-default.txt")
        XCTAssertTrue(r2.fromCache,
            "default ignoreServerHeaders=false still ignores no-store (entry cached)")
        XCTAssertEqual(server.requestCount, 1)
    }

    // ─── Stale-While-Revalidate ─────────────────────────────────

    func testSwrReturnsStaleAndRevalidates() async throws{
        server.enqueue("swr-v1")
        server.enqueue("swr-v2")

        try await fetchAssertOk("/swr.txt", options: GetOptions(ttl: 0))

        let r2 = try await fetchAssertOk("/swr.txt", options: GetOptions(strategy: .staleWhileRevalidate))
        XCTAssertTrue(r2.fromCache, "SWR should return stale data from cache")

        try await Task.sleep(nanoseconds: 1_000_000_000)
        XCTAssertEqual(server.requestCount, 2, "SWR should trigger background revalidation")
    }

    func testSwrRevalidation304RefreshesTTL() async throws{
        server.enqueue("swr-304-data", headers: [
            "ETag": "\"v1\"",
            "Cache-Control": "max-age=0"
        ])
        server.enqueue("", status: 304, headers: [
            "ETag": "\"v1\"",
            "Cache-Control": "max-age=3600"
        ])

        try await fetchAssertOk("/swr-304.txt")

        let r2 = try await fetchAssertOk("/swr-304.txt", options: GetOptions(strategy: .staleWhileRevalidate))
        XCTAssertTrue(r2.fromCache, "SWR should return stale data")

        try await Task.sleep(nanoseconds: 1_500_000_000)

        let r3 = try await fetchAssertOk("/swr-304.txt")
        XCTAssertTrue(r3.fromCache, "Cache-first after SWR 304 should hit refreshed cache")
        XCTAssertEqual(server.requestCount, 2, "Only initial + SWR revalidation")
    }

    func testSwrRevalidation200UpdatesCachedData() async throws{
        server.enqueue("old-data", headers: ["Cache-Control": "max-age=0"])
        server.enqueue("new-data-after-revalid", headers: ["Cache-Control": "max-age=3600"])

        let r1 = try await fetchAssertOk("/swr-200.txt")
        XCTAssertEqual(r1.sizeBytes, 8, "Initial fetch size")

        let r2 = try await fetchAssertOk("/swr-200.txt", options: GetOptions(strategy: .staleWhileRevalidate))
        XCTAssertTrue(r2.fromCache, "SWR should return stale data")
        XCTAssertEqual(r2.sizeBytes, 8, "SWR returns stale (old) size")

        try await Task.sleep(nanoseconds: 1_500_000_000)

        let r3 = try await fetchAssertOk("/swr-200.txt")
        XCTAssertTrue(r3.fromCache, "Cache-first after SWR 200 update should hit cache")
        XCTAssertEqual(r3.sizeBytes, 22, "Cached data should now be the new (longer) version")
        XCTAssertEqual(server.requestCount, 2, "Only initial + SWR revalidation")

        let fileContent = try? String(contentsOfFile: r3.src, encoding: .utf8)
        XCTAssertEqual(fileContent, "new-data-after-revalid", "File on disk should contain new data")
    }

    // ─── Custom cacheKey ──────────────────────────────────────

    func testCustomCacheKeyStoresUnderDifferentKey() async throws{
        server.enqueue("custom-key-data")

        try await fetchAssertOk("/custom.txt", options: GetOptions(cacheKey: "my-custom-key"))

        XCTAssertTrue(cache.has("my-custom-key"))
        XCTAssertFalse(cache.has(server.url("/custom.txt")))
    }

    // ─── Per-request strategy ─────────────────────────────────

    func testPerRequestStrategyOverridesDefault() async throws{
        server.enqueue("data-1")
        server.enqueue("data-2")

        try await fetchAssertOk("/per-req.txt")
        try await fetchAssertOk("/per-req.txt", options: GetOptions(strategy: .networkFirst))

        XCTAssertEqual(server.requestCount, 2)
    }

    // ─── cache-level strategy config ───────────────────────────────

    func testCacheStrategyNetworkFirst() async throws{
        let nfCache = MediaCache(config: CacheConfig(
            basePath: basePath + "_nf",
            strategy: .networkFirst
        ))
        defer {
            try? FileManager.default.removeItem(atPath: basePath + "_nf")
        }

        server.enqueue("nf-1")
        server.enqueue("nf-2")

        let _ = try await nfCache.get(server.url("/nf-default.txt")).value
        let _ = try await nfCache.get(server.url("/nf-default.txt")).value

        XCTAssertEqual(server.requestCount, 2, "network-first default should always hit network")
    }

    // ─── Transport timeouts ─────────────────────────────────

    private func makeTimeoutCache(_ suffix: String, timeouts: TransportTimeouts?) -> MediaCache {
        MediaCache(config: CacheConfig(
            basePath: basePath + suffix,
            retry: RetryConfig(transport: TransportRetryConfig(enabled: false)),
            timeouts: timeouts
        ))
    }

    func testStallTimeoutAbortsASilentServer() async throws {
        let tCache = makeTimeoutCache("_stall", timeouts: TransportTimeouts(stallMs: 500))
        defer { try? FileManager.default.removeItem(atPath: basePath + "_stall") }

        server.enqueue("late", delay: 3)
        let started = Date()
        let result = try? await tCache.get(server.url("/stall.txt")).value

        XCTAssertNil(result)
        XCTAssertLessThan(Date().timeIntervalSince(started), 2.5, "the stall limit, not the server, should end the request")
    }

    func testRequestStallTimeoutOverridesTheCacheValue() async throws {
        let tCache = makeTimeoutCache("_stall_req", timeouts: TransportTimeouts(stallMs: 60_000))
        defer { try? FileManager.default.removeItem(atPath: basePath + "_stall_req") }

        server.enqueue("late", delay: 3)
        let started = Date()
        let result = try? await tCache.get(server.url("/stall-req.txt"),
                                           options: GetOptions(timeouts: TransportTimeouts(stallMs: 500))).value

        XCTAssertNil(result)
        XCTAssertLessThan(Date().timeIntervalSince(started), 2.5)
    }

    func testSlowButSteadyServerIsNotCutOff() async throws {
        let tCache = makeTimeoutCache("_steady", timeouts: TransportTimeouts(stallMs: 2_000))
        defer { try? FileManager.default.removeItem(atPath: basePath + "_steady") }

        server.enqueue("steady", delay: 1)
        let result = try await tCache.get(server.url("/steady.txt")).value

        XCTAssertNotNil(result)
    }

    func testExplicitCacheFirstOverridesNetworkFirstDefault() async throws {
        let nfCache = MediaCache(config: CacheConfig(
            basePath: basePath + "_nf_cf",
            strategy: .networkFirst
        ))
        defer {
            try? FileManager.default.removeItem(atPath: basePath + "_nf_cf")
        }

        server.enqueue("cf-1", headers: ["Cache-Control": "max-age=3600"])
        server.enqueue("cf-2", headers: ["Cache-Control": "max-age=3600"])

        let url = server.url("/nf-explicit-cf.txt")
        let _ = try await nfCache.get(url).value
        let second = try await nfCache.get(url, strategy: .cacheFirst).value

        XCTAssertEqual(server.requestCount, 1, "explicit cache-first must beat the network-first default")
        XCTAssertEqual(second?.fromCache, true)
    }

    // ─── Strategy types and options ─────────────────────────────

    func testNetworkFirstFallbackAfterMsAnswersFromCacheWhenTheNetworkIsSlow() async throws {
        server.enqueue("fresh-1")
        server.enqueue("fresh-2", delay: 3)
        let url = server.url("/nf-fallback.txt")
        _ = try await cache.get(url, strategy: .networkFirst).value

        let started = Date()
        let second = try await cache.get(url, strategy: .networkFirst(fallbackAfterMs: 200)).value

        XCTAssertEqual(second?.fromCache, true)
        XCTAssertLessThan(Date().timeIntervalSince(started), 2.0, "the fallback, not the server, should answer")
    }

    func testStrategiesListConfiguresTheBareType() async throws {
        let listCache = MediaCache(config: CacheConfig(
            basePath: basePath + "_list",
            strategies: [.networkFirst(fallbackAfterMs: 200)]
        ))
        defer { try? FileManager.default.removeItem(atPath: basePath + "_list") }

        server.enqueue("list-1")
        server.enqueue("list-2", delay: 3)
        let url = server.url("/nf-list.txt")
        _ = try await listCache.get(url, strategy: .networkFirst).value

        let started = Date()
        let second = try await listCache.get(url, strategy: .networkFirst).value

        XCTAssertEqual(second?.fromCache, true)
        XCTAssertLessThan(Date().timeIntervalSince(started), 2.0)
    }

    func testUnknownStrategyTypeFailsTheRequest() async throws {
        do {
            _ = try await cache.get(server.url("/unknown-strategy.txt"),
                                    strategy: .custom("no-such-strategy")).value
            XCTFail("an unregistered type must not fall back silently")
        } catch MediaCacheError.getFailed(let message) {
            XCTAssertTrue(message.contains("no-such-strategy"), message)
        }
        XCTAssertEqual(server.requestCount, 0)
    }

    func testEntryReportsItsStoredStrategyType() async throws {
        server.enqueue("typed", headers: ["Cache-Control": "max-age=3600"])
        let url = server.url("/typed.txt")
        _ = try await cache.get(url, strategy: .networkFirst(fallbackAfterMs: 500)).value

        let entry = cache.getEntry(for: cache.cacheKey(forUrl: url))
        XCTAssertEqual(entry?.requestDefaults.strategy, .networkFirst, "only the type is persisted")
    }

    func testCacheLevelStrategyReadsBackFromTheCore() {
        let unknownCache = MediaCache(config: CacheConfig(
            basePath: basePath + "_unknown_level",
            strategy: .custom("no-such-strategy")
        ))
        defer { try? FileManager.default.removeItem(atPath: basePath + "_unknown_level") }

        XCTAssertEqual(unknownCache.strategy, .cacheFirst)
        XCTAssertEqual(cache.strategy, .cacheFirst)
    }

    func testIsKnownType() {
        XCTAssertTrue(CacheStrategy.isKnown(type: "stale-while-revalidate"))
        XCTAssertFalse(CacheStrategy.isKnown(type: "no-such-strategy"))
    }

    func testStrategyConfigSurvivesTheJsonBridge() {
        let original = CacheStrategy.custom("wifi-only", config: [
            "cellularMaxBytes": 5_000_000, "ratio": 0.5, "label": "x", "strict": true,
        ])
        XCTAssertEqual(CacheStrategy(type: original.type, configJson: original.configJson), original)
        XCTAssertNil(CacheStrategy.cacheFirst.configJson)
    }

    // ─── ETag / Conditional Revalidation ────────────────────────

    func testEtagStoredFromServerResponse() async throws{
        server.enqueue("etag-data", headers: ["ETag": "\"abc123\"", "Cache-Control": "max-age=3600"])

        let r = try await fetchAssertOk("/etag.txt")
        XCTAssertFalse(r.fromCache)

        let entry = cache.getEntry(for: server.url("/etag.txt"))
        XCTAssertNotNil(entry)
    }

    func testExpiredEtagEntryRefetches() async throws{
        server.enqueue("etag-v1", headers: ["ETag": "\"v1\"", "Cache-Control": "max-age=0"])
        server.enqueue("etag-v2", headers: ["ETag": "\"v2\""])

        try await fetchAssertOk("/etag-expire.txt")
        try await fetchAssertOk("/etag-expire.txt")

        XCTAssertEqual(server.requestCount, 2)
    }

    func testEtagWithLongMaxAgeCachesNormally() async throws{
        server.enqueue("etag-cached", headers: ["ETag": "\"cached\"", "Cache-Control": "max-age=3600"])

        let r1 = try await fetchAssertOk("/etag-cached.txt")
        XCTAssertFalse(r1.fromCache)

        let r2 = try await fetchAssertOk("/etag-cached.txt")
        XCTAssertTrue(r2.fromCache)
        XCTAssertEqual(server.requestCount, 1)
    }

    // ─── Buffered Ranges ─────────────────────────────────────────

    func testBufferedRangesAndCachedBytes() async throws{
        server.enqueue("range-test-data")
        try await fetchAssertOk("/range.txt")

        let ranges = cache.bufferedRanges(for: server.url("/range.txt"))
        XCTAssertFalse(ranges.isEmpty)
    }

    // ─── Connectivity Bridge ─────────────────────────────────────

    func testConnectivityBridgeStartStop() {
        let retryCache = MediaCache(config: CacheConfig(
            basePath: basePath + "_conn",
            retry: RetryConfig(transport: TransportRetryConfig(enabled: true, waitForReconnect: true))
        ))
        defer {
            retryCache.setOnline(true) // cleanup
            try? FileManager.default.removeItem(atPath: basePath + "_conn")
        }

        if let bridge = NWPathConnectivityBridge(cache: retryCache) {
            bridge.start()
            bridge.stop()
        }
    }

    // ─── ARC-based Lifecycle ─────────────────────────────────────

    func testCacheReleasedViaARC() {
        var tmpCache: MediaCache? = MediaCache(config: CacheConfig(
            basePath: basePath + "_arc"
        ))
        let s = tmpCache!.stats
        XCTAssertEqual(s.entryCount, 0)
        tmpCache = nil // ARC releases the C++ cache
        try? FileManager.default.removeItem(atPath: basePath + "_arc")
    }

    // ─── create() ────────────────────────────────────────────────

    func testCreateBuildsTheSameCacheAsTheInitializer() async throws {
        let path = basePath + "_create"
        defer { try? FileManager.default.removeItem(atPath: path) }

        let created = MediaCache.create(CacheConfig(basePath: path, strategy: .cacheFirst))
        server.enqueue("made-by-create")
        let result = try await created.get(server.url("/create.txt")).value
        XCTAssertNotNil(result)
        XCTAssertTrue(created.has(server.url("/create.txt")))
    }

    // ─── Explicit destroy() ──────────────────────────────────────

    /// With the index coalesced behind a ten-minute debounce nothing reaches
    /// `index.json` on its own, so a file appearing there can only have come
    /// from the explicit flush - which is the reason `destroy()` exists.
    func testDestroyFlushesTheIndexWithoutWaitingForRelease() async throws {
        let path = basePath + "_destroy_flush"
        defer { try? FileManager.default.removeItem(atPath: path) }

        let cache = MediaCache.create(CacheConfig(
            basePath: path,
            indexPersistence: IndexPersistenceConfig(
                mode: "coalesced", debounceMs: 600_000, maxDelayMs: 600_000, maxBatch: 100_000
            )
        ))
        server.enqueue("persist-me")
        _ = try await cache.get(server.url("/persist.txt")).value
        XCTAssertFalse(FileManager.default.fileExists(atPath: path + "/index.json"),
                       "a ten-minute debounce should not have written the index yet")

        cache.destroy()
        XCTAssertTrue(FileManager.default.fileExists(atPath: path + "/index.json"),
                      "destroy() is the known point at which the index becomes durable")
    }

    func testDestroyIsIdempotent() {
        let path = basePath + "_destroy_twice"
        defer { try? FileManager.default.removeItem(atPath: path) }

        var cache: MediaCache? = MediaCache.create(CacheConfig(basePath: path))
        cache!.destroy()
        cache!.destroy()
        cache!.destroy()
        cache = nil // deinit calls it once more, after three explicit calls
        XCTAssertNil(cache)
    }

    func testEntriesSurviveDestroyAndReopen() async throws {
        let path = basePath + "_destroy_reopen"
        defer { try? FileManager.default.removeItem(atPath: path) }
        let url = server.url("/survives.txt")

        var first: MediaCache? = MediaCache.create(CacheConfig(basePath: path))
        server.enqueue("outlives-me")
        _ = try await first!.get(url).value
        first!.destroy()
        first = nil

        let second = MediaCache.create(CacheConfig(basePath: path))
        XCTAssertTrue(second.has(url), "the flush at destroy() should have recorded the entry")
    }

    // ─── Sweep on Empty Cache ────────────────────────────────────

    func testSweepOnEmptyCacheReturnsZero() {
        let sweepCache = MediaCache(config: CacheConfig(
            basePath: basePath + "_sweep",
            strategy: .cacheFirst,
            evictionPolicy: LRUEvictionPolicy(),
            proactiveSweep: ProactiveSweepConfig(enabled: true, targetPercent: 50.0)
        ))
        defer { try? FileManager.default.removeItem(atPath: basePath + "_sweep") }
        XCTAssertEqual(sweepCache.runProactiveSweep(), 0)
        XCTAssertEqual(sweepCache.runIdleSweep(), 0)
        XCTAssertEqual(sweepCache.runBackgroundSweep(), 0)
    }

    // ─── mappedData (zero-copy mmap) ─────────────────────────────

    func testMappedDataReturnsCorrectBytes() async throws{
        let bodyStr = "hello-mmap-world-1234567890"
        server.enqueue(bodyStr)
        let result = try await fetchAssertOk("/mmap.txt")

        let data = cache.mappedData(forCacheKey: result.cacheKey)
        XCTAssertNotNil(data, "mappedData should return non-nil for a cached entry")
        XCTAssertEqual(data!.count, bodyStr.utf8.count)
        XCTAssertEqual(String(data: data!, encoding: .utf8), bodyStr)
    }

    func testMappedDataReturnsNilForUnknownKey() {
        let data = cache.mappedData(forCacheKey: "nonexistent_key")
        XCTAssertNil(data)
    }

    // ─── Signed URL resolver ──────────────────────────────────

    func testSignedUrlResolverFetchesSuccessfully() async throws{
        server.enqueue("signed-payload")

        let result = try await cache.get(server.url("/signed/asset.bin"), options: GetOptions(
            cacheKey: "signed-key-ios-1",
            resolveSignedUrl: { _ in
                SignedUrlResult(url: self.server.url("/signed/asset.bin?token=valid"))
            }
        )).value
        XCTAssertNotNil(result, "signed URL fetch should succeed")
        XCTAssertFalse(result!.fromCache)
        XCTAssertGreaterThan(result!.sizeBytes, 0)
    }

    func testSignedUrlCacheHitByLogicalKey() async throws{
        server.enqueue("signed-hit-data")

        _ = try await cache.get(server.url("/signed/hit.bin"), options: GetOptions(
            cacheKey: "signed-hit-ios",
            resolveSignedUrl: { _ in
                SignedUrlResult(url: self.server.url("/signed/hit.bin?token=tok1"))
            }
        )).value
        let r2 = try await cache.get(server.url("/signed/hit.bin"), options: GetOptions(
            cacheKey: "signed-hit-ios",
            resolveSignedUrl: { _ in
                SignedUrlResult(url: self.server.url("/signed/hit.bin?token=tok2"))
            }
        )).value
        XCTAssertNotNil(r2)
        XCTAssertTrue(r2!.fromCache, "Second request should be cache hit")
        XCTAssertEqual(server.requestCount, 1)
    }

    func testSignedUrl403TriggersReResolution() async throws{
        // The free re-resolve fires only for a *reused* (cached, still-unexpired)
        // signature - a 403 on a *freshly* minted URL is a genuine auth error and
        // is governed by the retry policy (see the C++
        // `GetFreshSignedUrl403IsRealNoFreeReResolve` test). So we must (1) seed a
        // reuse-eligible signature (future expiry, so the store keeps it) and
        // (2) force a network refetch (`networkFirst`) that hits the now-stale
        // reused URL → one free re-resolve to a fresh one.
        server.enqueue("seed-payload")           // seed fetch: token=A → 200
        server.enqueue("Forbidden", status: 403) // refetch: reused token=A now stale → 403
        server.enqueue("fresh-payload")          // free re-resolve: token=B → 200

        // `SignedUrlResolver` is `@Sendable`, so the closure may run on any
        // thread. Capturing a plain `var callCount` from the test scope is
        // a hard error under Swift 6. Use a lock-protected counter that the
        // closure captures by reference instead.
        let counter = AtomicCounter()
        let futureExpiry = Int64(Date().timeIntervalSince1970 * 1000) + 3_600_000
        func makeOptions() -> GetOptions {
            GetOptions(
                strategy: .networkFirst,
                cacheKey: "logical-retry-ios",
                resolveSignedUrl: { _ in
                    let n = counter.increment()
                    let token = n == 1 ? "A" : "B"
                    return SignedUrlResult(
                        url: self.server.url("/signed/retry.bin?token=\(token)"),
                        expiresAt: futureExpiry)
                })
        }

        // Seed: resolves token=A (200) and persists it as a reuse-eligible
        // signature on the entry.
        let seed = try await cache.get("logical-retry-ios", options: makeOptions()).value
        XCTAssertNotNil(seed)
        XCTAssertEqual(counter.value, 1, "Seed resolves once")

        // Refetch: networkFirst reuses the stored token=A → 403 → exactly one
        // free re-resolve to token=B → 200.
        let result = try await cache.get("logical-retry-ios", options: makeOptions()).value
        XCTAssertNotNil(result, "Should succeed after re-resolution")
        XCTAssertFalse(result!.fromCache)
        XCTAssertEqual(counter.value, 2, "Reused 403 earns one free re-resolve")
        XCTAssertEqual(server.requestCount, 3, "seed + stale-reused + fresh")
    }

    // MARK: - once() async event API

    func testOnceResolvesOnDownloadCompleted() async throws {
        server.enqueue("payload")

        async let event = cache.once(.downloadCompleted, timeoutMs: 5_000)
        try await Task.sleep(nanoseconds: 50_000_000)
        _ = try await cache.get(server.url("/once-ok.bin"), options: GetOptions()).value

        let received = try await event
        XCTAssertEqual(received.type, .downloadCompleted)
        XCTAssertGreaterThan(received.sizeBytes, 0)
    }

    func testOnceTimesOutWhenNoEventFires() async throws {
        do {
            _ = try await cache.once(.downloadCompleted, timeoutMs: 100)
            XCTFail("once() should throw on timeout")
        } catch MediaCacheError.timeout(let type, let timeoutMs) {
            XCTAssertEqual(type, .downloadCompleted)
            XCTAssertEqual(timeoutMs, 100)
        } catch {
            XCTFail("Expected MediaCacheError.timeout, got \(error)")
        }
    }

    func testOnceCancelsOnTaskCancellation() async throws {
        let task = Task { try await cache.once(.downloadCompleted, timeoutMs: 5_000) }
        try? await Task.sleep(nanoseconds: 50_000_000)
        task.cancel()

        do {
            _ = try await task.value
            XCTFail("once() should throw on cancellation")
        } catch is CancellationError {
            // expected
        } catch {
            XCTFail("Expected CancellationError, got \(error)")
        }
    }
}

// MARK: - Eviction Tests

final class MediaCacheEvictionTests: XCTestCase {

    private var server: TestHTTPServer!
    private var basePath: String!

    override func setUp() {
        super.setUp()
        server = TestHTTPServer()
        try! server.start()
        basePath = NSTemporaryDirectory() + "test_eviction_\(ProcessInfo.processInfo.globallyUniqueString)"
    }

    override func tearDown() {
        server.stop()
        try? FileManager.default.removeItem(atPath: basePath)
        super.tearDown()
    }

    private func body(_ size: Int = 2000) -> String { String(repeating: "x", count: size) }

    private func makeCache(
        maxSizeBytes: Int64 = 8000,
        proactiveSweepEnabled: Bool = true,
        proactiveSweepTarget: Double = 50.0,
        idleDecayEnabled: Bool = false,
        idleDecayHalfLifeDays: Double = 7.0,
        evictionPolicy: EvictionPolicy = LRUEvictionPolicy()
    ) -> MediaCache {
        MediaCache(config: CacheConfig(
            basePath: basePath,
            maxSizeBytes: maxSizeBytes,
            strategy: .cacheFirst,
            evictionPolicy: evictionPolicy,
            proactiveSweep: ProactiveSweepConfig(
                enabled: proactiveSweepEnabled,
                targetPercent: proactiveSweepTarget
            ),
            idleCacheDecay: IdleCacheDecayConfig(
                enabled: idleDecayEnabled,
                halfLifeDays: idleDecayHalfLifeDays
            )
        ))
    }

    /// Async helper used by every fetch-and-assert test in this suite.
    /// `(try await cache.get(_:).value)` returns a ``Handle`` immediately; we await the
    /// resolved entry and force-unwrap once for terseness - failures
    /// surface as a direct test failure on the `XCTAssertNotNil` line.
    private func fetchOk(_ cache: MediaCache, _ path: String, options: GetOptions = GetOptions()) async throws -> CachedMedia {
        let r = try await cache.get(server.url(path), options: options).value
        XCTAssertNotNil(r, "get(\(path)) returned nil")
        return r!
    }

    // ─── Proactive sweep reduces cache size ──────────────────────

    func testProactiveSweepReducesCacheSize() async throws{
        let cache = makeCache(maxSizeBytes: 8000, proactiveSweepTarget: 50.0)
        let b = body(2000)
        for i in 0..<5 { server.enqueue(b); _ = try await fetchOk(cache, "/file\(i).txt") }

        // Inline eviction caps at maxSize; proactive target is 50% = 4000
        XCTAssertGreaterThan(cache.stats.totalSizeBytes, 4000)

        let evicted = cache.runProactiveSweep()

        XCTAssertGreaterThan(evicted, 0)
        XCTAssertLessThanOrEqual(cache.stats.totalSizeBytes, 4000)
    }

    // ─── Pinned entry survives eviction ──────────────────────────

    func testPinnedEntrySurvivesEviction() async throws{
        let cache = makeCache(maxSizeBytes: 8000, proactiveSweepTarget: 50.0)
        let b = body(2000)
        // Pin item 0 at fetch time so inline eviction skips it
        server.enqueue(b); _ = try await fetchOk(cache, "/pf0.txt", options: GetOptions(pinned: true))
        for i in 1..<5 { server.enqueue(b); _ = try await fetchOk(cache, "/pf\(i).txt") }

        cache.runProactiveSweep()

        XCTAssertTrue(cache.has(server.url("/pf0.txt")), "Pinned entry should survive eviction")
        let entry = cache.entries.first { $0.cacheKey == server.url("/pf0.txt") }
        XCTAssertNotNil(entry)
        XCTAssertTrue(entry!.pinned)
    }

    // ─── Multiple pinned entries survive ─────────────────────────

    func testMultiplePinnedEntriesSurvive() async throws{
        let cache = makeCache(maxSizeBytes: 8000, proactiveSweepTarget: 50.0)
        let b = body(2000)
        // Pin items 0 and 1 at fetch time so inline eviction skips them
        server.enqueue(b); _ = try await fetchOk(cache, "/mp0.txt", options: GetOptions(pinned: true))
        server.enqueue(b); _ = try await fetchOk(cache, "/mp1.txt", options: GetOptions(pinned: true))
        for i in 2..<5 { server.enqueue(b); _ = try await fetchOk(cache, "/mp\(i).txt") }

        cache.runProactiveSweep()

        XCTAssertTrue(cache.has(server.url("/mp0.txt")))
        XCTAssertTrue(cache.has(server.url("/mp1.txt")))
    }

    // ─── Idle sweep evicts when idle ─────────────────────────────

    func testIdleSweepEvictsWhenIdle() async throws{
        let cache = makeCache(
            maxSizeBytes: 8000,
            proactiveSweepEnabled: false,
            idleDecayEnabled: true,
            idleDecayHalfLifeDays: 0.00000001
        )
        let b = body(2000)
        for i in 0..<3 { server.enqueue(b); _ = try await fetchOk(cache, "/idle\(i).txt") }

        try await Task.sleep(nanoseconds: 50_000_000)

        let evicted = cache.runIdleSweep()
        XCTAssertGreaterThan(evicted, 0, "Idle sweep should evict entries")
    }

    // ─── Background sweep combines both ──────────────────────────

    func testBackgroundSweepEvicts() async throws{
        let cache = makeCache(maxSizeBytes: 8000, proactiveSweepTarget: 50.0)
        let b = body(2000)
        for i in 0..<5 { server.enqueue(b); _ = try await fetchOk(cache, "/bg\(i).txt") }

        let evicted = cache.runBackgroundSweep()
        XCTAssertGreaterThan(evicted, 0)
    }

    // ─── LRU evicts least recently accessed ──────────────────────

    func testLruEvictsLeastRecentlyAccessed() async throws{
        let cache = makeCache(maxSizeBytes: 8000, proactiveSweepTarget: 50.0)
        let b = body(2000)
        for i in 0..<5 { server.enqueue(b); _ = try await fetchOk(cache, "/lru\(i).txt") }

        // Re-access entries 3 and 4
        _ = try await fetchOk(cache, "/lru3.txt")
        _ = try await fetchOk(cache, "/lru4.txt")

        cache.runProactiveSweep()

        XCTAssertTrue(cache.has(server.url("/lru3.txt")), "Recently accessed 3 should survive")
        XCTAssertTrue(cache.has(server.url("/lru4.txt")), "Recently accessed 4 should survive")
    }

    // ─── Eviction reduces totalSize below target ─────────────────

    func testEvictionReducesTotalSizeBelowTarget() async throws{
        let cache = makeCache(maxSizeBytes: 8000, proactiveSweepTarget: 50.0)
        let b = body(2000)
        for i in 0..<6 { server.enqueue(b); _ = try await fetchOk(cache, "/sz\(i).txt") }

        // Inline eviction caps at maxSize; still above proactive target of 4000
        let before = cache.stats.totalSizeBytes
        XCTAssertGreaterThan(before, 4000)

        cache.runProactiveSweep()

        let after = cache.stats.totalSizeBytes
        XCTAssertLessThan(after, before)
        XCTAssertLessThanOrEqual(after, 4000)
    }

    // ─── Entry count decreases after eviction ────────────────────

    func testEntryCountDecreasesAfterEviction() async throws{
        let cache = makeCache(maxSizeBytes: 8000, proactiveSweepTarget: 50.0)
        let b = body(2000)
        for i in 0..<5 { server.enqueue(b); _ = try await fetchOk(cache, "/ec\(i).txt") }

        // Inline eviction may have already removed 1 entry; at least 4 remain
        let countBefore = cache.stats.entryCount
        XCTAssertGreaterThanOrEqual(countBefore, 4)

        cache.runProactiveSweep()

        XCTAssertLessThan(cache.stats.entryCount, countBefore)
    }

    // ─── Clear then sweep evicts nothing ─────────────────────────

    func testClearFollowedBySweepEvictsNothing() async throws{
        let cache = makeCache(maxSizeBytes: 8000, proactiveSweepTarget: 50.0)
        let b = body(2000)
        for i in 0..<3 { server.enqueue(b); _ = try await fetchOk(cache, "/clr\(i).txt") }

        cache.clear()

        let evicted = cache.runProactiveSweep()
        XCTAssertEqual(evicted, 0)
        XCTAssertEqual(cache.stats.entryCount, 0)
    }

    // ─── Unpin makes entry evictable ─────────────────────────────

    func testUnpinnedEntryBecomesEvictable() async throws{
        let cache = makeCache(maxSizeBytes: 8000, proactiveSweepTarget: 50.0)
        let b = body(2000)
        // Pin item 0 at fetch time, then unpin after filling cache
        server.enqueue(b); _ = try await fetchOk(cache, "/unp0.txt", options: GetOptions(pinned: true))
        for i in 1..<5 { server.enqueue(b); _ = try await fetchOk(cache, "/unp\(i).txt") }

        cache.unpin(server.url("/unp0.txt"))

        cache.runProactiveSweep()

        XCTAssertLessThanOrEqual(cache.stats.totalSizeBytes, 4000)
    }

    // ─── Decay eviction policy works ─────────────────────────────

    func testDecayEvictionPolicyEvicts() async throws{
        let cache = makeCache(
            maxSizeBytes: 8000,
            proactiveSweepTarget: 50.0,
            evictionPolicy: DecayEvictionPolicy()
        )
        let b = body(2000)
        for i in 0..<5 { server.enqueue(b); _ = try await fetchOk(cache, "/decay\(i).txt") }

        let evicted = cache.runProactiveSweep()
        XCTAssertGreaterThan(evicted, 0)
        XCTAssertLessThanOrEqual(cache.stats.totalSizeBytes, 4000)
    }

    // ─── LFU eviction policy works ───────────────────────────────

    func testLfuEvictionPolicyEvicts() async throws{
        let cache = makeCache(
            maxSizeBytes: 8000,
            proactiveSweepTarget: 50.0,
            evictionPolicy: LFUEvictionPolicy()
        )
        let b = body(2000)
        for i in 0..<5 { server.enqueue(b); _ = try await fetchOk(cache, "/lfu\(i).txt") }

        let evicted = cache.runProactiveSweep()
        XCTAssertGreaterThan(evicted, 0)
    }

    // ─── A native policy by name ─────────────────────────────────

    func testNativeCustomPolicyResolvesABuiltInNameWithConfig() async throws {
        XCTAssertTrue(NativeCustomEvictionPolicy.isRegistered(type: "decay"))
        let policy = NativeCustomEvictionPolicy(
            type: "decay", config: ["decayHalfLifeMs": 60_000, "sizeWeight": 0.25])
        let cache = makeCache(maxSizeBytes: 8000, proactiveSweepTarget: 50.0, evictionPolicy: policy)
        let b = body(2000)
        for i in 0..<5 { server.enqueue(b); _ = try await fetchOk(cache, "/named\(i).txt") }

        XCTAssertGreaterThan(cache.runProactiveSweep(), 0)
        XCTAssertLessThanOrEqual(cache.stats.totalSizeBytes, 4000)
    }

    func testAnUnregisteredNativePolicyIsReportedAndFallsBack() {
        XCTAssertFalse(NativeCustomEvictionPolicy.isRegistered(type: "no-such-policy"))
        let sink = RecordingLogger()
        let cache = MediaCache(config: CacheConfig(
            basePath: basePath,
            logLevel: .warn,
            logger: sink,
            evictionPolicy: NativeCustomEvictionPolicy(type: "no-such-policy")
        ))
        defer { _ = cache }
        let downgraded = sink.events(LogEvents.configOptionDowngraded)
        XCTAssertEqual(downgraded.first?.context[LogFields.reason] as? String,
                       "custom_policy_not_registered")
    }

    // ─── Inline eviction keeps cache within maxSize ──────────────

    func testGetEvictsWhenOverBudget() async throws{
        let maxSize: Int64 = 50 * 1024
        let cache = makeCache(maxSizeBytes: maxSize)
        let b = body(30 * 1024)
        for i in 0..<3 { server.enqueue(b); _ = try await fetchOk(cache, "/evict\(i).bin") }

        XCTAssertLessThanOrEqual(
            cache.stats.totalSizeBytes, maxSize,
            "Cache totalSize (\(cache.stats.totalSizeBytes)) should be <= maxSize (\(maxSize)) after inline eviction"
        )
    }
}

// MARK: - §P1.5g: Concurrent gets on same cold URL

/// Verifies the "deduplicate work, not observability" contract at the
/// Swift/MediaCacheKit level. The native C++ test
/// `libmediacache/tests/test_concurrent_gets.cpp` covers this at the
/// engine layer with a hermetic blocking HTTP mock; this test pins the
/// same contract across the Swift API surface using a held TCP response
/// so all K callers pile up inside the native leader gate before the
/// fetch completes.
final class MediaCacheConcurrentGetsTests: XCTestCase {

    private var server: TestHTTPServer!
    private var cache: MediaCache!
    private var basePath: String!

    override func setUp() {
        super.setUp()
        server = TestHTTPServer()
        try! server.start()

        basePath = NSTemporaryDirectory() + "test_mc_fanin_\(ProcessInfo.processInfo.globallyUniqueString)"
        cache = MediaCache(config: CacheConfig(
            basePath: basePath,
            maxSizeBytes: 10 * 1024 * 1024,
            strategy: .cacheFirst
        ))
    }

    override func tearDown() {
        server.stop()
        cache = nil
        try? FileManager.default.removeItem(atPath: basePath)
        super.tearDown()
    }

    func testKParallelGetsOnColdUrlShareOneFetchAndStore() async throws{
        let k = 5
        // 200 ms hold on the single response - long enough for the K-1
        // follower callers to reach `fetchAndStore` and subscribe to the
        // leader's shared_future before the HTTP body arrives back on the
        // socket.
        server.enqueueHeld(body: "cold-fanin-payload", delay: 0.2)

        // Per-type counters, guarded with a serial queue (CacheEvent
        // callbacks can fire on arbitrary threads).
        let counterQueue = DispatchQueue(label: "cold-fanin-counters")
        var counts: [EventType: Int] = [:]
        // Fully-qualified to disambiguate from `Combine.Cancellable`,
        // which the Handle-surface tests below pull in for `sink`.
        var cancellables: [MediaCacheKit.Cancellable] = []
        let types: [EventType] = [
            .mediaRequested,
            .downloadStarted,
            .downloadCompleted,
            .cacheMiss,
            .cacheHit,
            .cacheStored,
        ]
        for t in types {
            let c = cache.on(t) { _ in
                counterQueue.sync { counts[t, default: 0] += 1 }
            }
            cancellables.append(c)
        }
        defer { for c in cancellables { c() } }

        var results: [CachedMedia?] = Array(repeating: nil, count: k)

        // Fire K parallel async gets. `withTaskGroup` blocks the
        // surrounding `async throws` test until every child task
        // resolves - giving us the same "all K finished" semantics as
        // the original `DispatchGroup` + `concurrentPerform` shape.
        await withTaskGroup(of: (Int, CachedMedia?).self) { group in
            for i in 0..<k {
                group.addTask {
                    let r = try? await self.cache.get(self.server.url("/cold-fanin.bin")).value
                    return (i, r)
                }
            }
            for await (i, r) in group {
                results[i] = r
            }
        }

        // Let the EventEmitter drain any in-flight callbacks queued after
        // the final get() returned.
        try await Task.sleep(nanoseconds: 300_000_000)

        let frozen = counterQueue.sync { counts }

        // All K callers should receive identical, non-empty bytes.
        let sizes = results.compactMap { $0?.sizeBytes }
        XCTAssertEqual(sizes.count, k, "every caller must receive a result")
        XCTAssertTrue(sizes.allSatisfy { $0 == sizes.first && $0 > 0 },
                      "all K callers must receive identically-sized bytes")

        // Work is deduped - exactly one HTTP request reached the server
        // even though K callers raced on the same cold URL.
        XCTAssertEqual(server.requestCount, 1,
                       "exactly 1 HTTP request should reach the server for K concurrent gets on the same cold URL")

        // Observability is per-caller for request-level events.
        XCTAssertEqual(frozen[.mediaRequested] ?? 0, k,
                       "mediaRequested must fire once per caller")
        XCTAssertEqual(frozen[.cacheMiss] ?? 0, k,
                       "cacheMiss must fire once per caller")
        XCTAssertEqual(frozen[.cacheHit] ?? 0, 0,
                       "no cacheHit expected - all K callers race on cold key")

        // Observability is per-work for download-lifecycle events.
        XCTAssertEqual(frozen[.downloadStarted] ?? 0, 1,
                       "exactly 1 downloadStarted (work is deduped)")
        XCTAssertEqual(frozen[.downloadCompleted] ?? 0, 1,
                       "exactly 1 downloadCompleted (work is deduped)")
        XCTAssertEqual(frozen[.cacheStored] ?? 0, 1,
                       "exactly 1 cacheStored (work is deduped)")
    }
}

// MARK: - GetOptions per-request shape - Bucket B5 parity anchors
//
// These tests are the Swift-side anchors for the cross-SDK config + per-request
// shape alignment closed in §C20-B5 (PRE_RELEASE_AUDIT.md). The pinned-survives
// case exists already as `MediaCacheEvictionTests.testPinnedEntrySurvivesEviction`
// - what's covered here is the *priority* field which had no E2E coverage in
// MediaCacheKit before B5 added `GetOptions.priority` to Swift. Mirrors the RN
// `getoptions-priority-ordering` op + Kotlin `priorityOrderingDrivesQueueOrder`.
final class MediaCacheGetOptionsTests: XCTestCase {

    private var server: TestHTTPServer!
    private var basePath: String!

    override func setUp() {
        super.setUp()
        server = TestHTTPServer()
        try! server.start()
        basePath = NSTemporaryDirectory() + "test_getopts_\(ProcessInfo.processInfo.globallyUniqueString)"
    }

    override func tearDown() {
        server.stop()
        try? FileManager.default.removeItem(atPath: basePath)
        super.tearDown()
    }

    /// Poll until `pred` holds, and report whether it ever did.
    ///
    /// For a test whose subject is queue behaviour, the queue's own counters
    /// are the only honest way to know a request has reached the engine: the
    /// `get` completes far too late to observe, and a fixed sleep is a guess
    /// about the machine it runs on. On a CI emulator the equivalent guess in
    /// the Capacitor twin of this test was wrong, and it reported a priority
    /// bug that did not exist.
    private static func waitUntil(
        timeout: TimeInterval = 5,
        _ pred: () -> Bool
    ) async -> Bool {
        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline {
            if pred() { return true }
            try? await Task.sleep(nanoseconds: 25_000_000)
        }
        return pred()
    }

    /// With `maxConcurrentDownloads = 1` the C++ download manager runs a
    /// single worker thread, so the priority queue's `top()` ordering is
    /// the only thing that decides which pending request runs next. We
    /// park the slot on a slow blocker, then enqueue three siblings at
    /// low → normal → high in inverse priority order so the assertion
    /// proves priority - not enqueue-order - drives completion.
    func testPriorityOrderingDrivesQueueOrder() async throws{
        // 4 server-side responses: the blocker holds the wire for 3.0s,
        // the other three return immediately. The queue inside the C++
        // engine must therefore order them by `req.priority`.
        server.enqueue("blocker", delay: 3.0)
        server.enqueue("low")
        server.enqueue("normal")
        server.enqueue("high")

        let cache = MediaCache(config: CacheConfig(
            basePath: basePath,
            maxSizeBytes: 10 * 1024 * 1024,
            strategy: .cacheFirst,
            maxConcurrentDownloads: 1
        ))

        // We can't use `withTaskGroup` to await the blocker AND the priority
        // siblings together: the siblings have to be enqueued *after* the
        // blocker has parked on the only worker slot, which means the
        // blocker is in flight while we still need to register more tasks.
        // Two task groups (or async let + group) keep that ordering clean.
        async let blocker: Void = {
            // `cache` is a local - capture it (and the server) so the
            // child task isn't forced to reach back through `self`.
            let blockerCache = cache
            let blockerServer = server!
            _ = try? await blockerCache.get(blockerServer.url("/blocker.txt"), options: GetOptions(priority: .normal)).value
        }()

        // Wait for the worker to actually pick the blocker up, rather than
        // sleeping 50 ms and hoping. The whole assertion rests on this: with
        // the only slot still free, the first sibling to arrive runs straight
        // away and priority never gets a say.
        let parked = await Self.waitUntil { cache.stats.activeDownloads >= 1 }
        XCTAssertTrue(parked,
                      "the blocker never took the only download slot, so "
                      + "nothing below would be measuring priority")

        // Submit in inverse priority order on purpose: enqueue order is
        // low → normal → high but completion order should reorder to
        // high → normal → low because of the C++ priority queue.
        let (order, allQueued): ([String], Bool) = await withTaskGroup(of: (Date, String).self) { group in
            for (path, prio, tag) in [
                ("/low.txt", DownloadPriority.low, "low"),
                ("/normal.txt", DownloadPriority.normal, "normal"),
                ("/high.txt", DownloadPriority.high, "high"),
            ] {
                let prioCache = cache
                let prioServer = server!
                group.addTask {
                    _ = try? await prioCache.get(prioServer.url(path), options: GetOptions(priority: prio)).value
                    return (Date(), tag)
                }
            }
            // All three have to be waiting *together* before the slot frees,
            // or the queue never has to choose between them. Checked rather
            // than assumed, so a machine too slow to get them there says so
            // instead of failing as a wrong order.
            let queued = await Self.waitUntil { cache.stats.queuedDownloads >= 3 }
            // Sort by completion timestamp so we observe the order in which
            // the priority queue actually drained - independent of the
            // (non-deterministic) order TaskGroup yields finished children.
            var stamped: [(Date, String)] = []
            for await pair in group { stamped.append(pair) }
            return (stamped.sorted { $0.0 < $1.0 }.map { $0.1 }, queued)
        }

        // Make sure the blocker has finished too so we don't tear down the
        // cache mid-flight.
        _ = await blocker

        XCTAssertTrue(allQueued,
                      "only some siblings reached the queue before the blocker "
                      + "finished, so the queue never had to order all three; "
                      + "completion order was \(order)")
        XCTAssertEqual(order, ["high", "normal", "low"],
                       "expected priority queue to reorder pending work to high → normal → low, got \(order)")
    }
}

// MARK: - Handle Surface Tests
//
// New surface added by the unified `Handle` API: awaitable result,
// observable `HandleState`, lifecycle control (`cancel` /
// `setPriority`), `onChange`, and the `SubscribeOptions` throttler.
//
// Lives in MediaCacheTests.swift so we can re-use the file-private
// `TestHTTPServer` helper without duplicating it.

import Combine

final class HandleSurfaceTests: XCTestCase {

    private var server: TestHTTPServer!
    private var cache: MediaCache!
    private var basePath: String!
    private var bag: Set<AnyCancellable> = []

    override func setUp() {
        super.setUp()
        server = TestHTTPServer()
        try! server.start()
        basePath = NSTemporaryDirectory() + "test_mc_handle_surface_\(ProcessInfo.processInfo.globallyUniqueString)"
        cache = MediaCache(config: CacheConfig(
            basePath: basePath,
            maxSizeBytes: 50_000_000,
            strategy: .cacheFirst
        ))
    }

    override func tearDown() {
        bag.removeAll()
        server.stop()
        cache = nil
        try? FileManager.default.removeItem(atPath: basePath)
        super.tearDown()
    }

    // ─── Awaitable result ──────────────────────────────────────────

    /// `try await handle.value` resolves to the same `CachedMedia` you
    /// would have gotten from the legacy synchronous `cache.get`. This
    /// is the single most-used entry point - the rest of the surface
    /// builds on this contract.
    func testValue_resolvesAfterFetch() async throws {
        server.enqueue("hello-world")
        let handle = cache.get(server.url("/value.txt"))
        let media = try await handle.value
        XCTAssertNotNil(media, "handle.value resolved to nil")
        XCTAssertGreaterThan(media!.sizeBytes, 0)
        XCTAssertFalse(media!.fromCache)
        XCTAssertEqual(media!.cacheKey, handle.cacheKey,
                       "CachedMedia.key must equal handle.key for the same fetch")
    }

    /// `handle.src` and `handle.entry` are async aliases over `value`.
    /// They MUST resolve to the same data (no double-fetch, no stale
    /// snapshot). Repeated awaits on the same handle re-use the cached
    /// `Task` result.
    func testSrcAndEntryAliasValue() async throws {
        server.enqueue("aliased")
        let handle = cache.get(server.url("/aliased.bin"))

        // Three independent awaits across three accessors should all
        // observe the same final entry - Swift `Task` memoises its
        // result so the cost is one HTTP request.
        let v = try await handle.value
        let e = try await handle.entry
        let s = try await handle.src

        XCTAssertEqual(v?.src, s)
        XCTAssertEqual(v?.src, e?.src)
        XCTAssertEqual(server.requestCount, 1,
                       "repeated awaits must NOT re-issue the HTTP request")
    }

    // ─── Live state - sync + Combine ───────────────────────────────

    /// The handle starts in `.idle` (or `.downloading` if the engine
    /// races us), then transitions to `.cached` once the fetch lands.
    /// `state.entry` and `state.src` are populated synchronously the
    /// moment the awaitable resolves.
    func testState_transitionsToCached() async throws {
        server.enqueue("statey", delay: 0.1)
        let handle = cache.get(server.url("/state.bin"))

        // Pre-await snapshot - must be in flight, not yet cached.
        XCTAssertTrue(handle.loading,
                      "handle should be loading immediately after get(...)")
        XCTAssertNotEqual(handle.status, .cached)
        XCTAssertNil(handle.error)

        let media = try await handle.value
        XCTAssertNotNil(media)

        // Give Combine + the state-mirror Task one runloop to settle.
        try await Task.sleep(nanoseconds: 50_000_000)

        XCTAssertEqual(handle.status, .cached)
        XCTAssertFalse(handle.loading)
        XCTAssertEqual(handle.state.entry?.src, media?.src)
        XCTAssertEqual(handle.state.src, media?.src)
        XCTAssertNil(handle.error)
    }

    /// `statePublisher` emits the current value to new subscribers
    /// AND every transition. We capture every snapshot, then assert
    /// the sequence ends with a fully-resolved `.cached` state.
    func testStatePublisher_emitsCurrentAndTransitions() async throws {
        server.enqueue("publisher-data", delay: 0.05)
        let handle = cache.get(server.url("/publisher.bin"))

        let snapshots = SnapshotBox()
        handle.statePublisher
            .sink { state in snapshots.append(state) }
            .store(in: &bag)

        _ = try await handle.value
        try await Task.sleep(nanoseconds: 100_000_000)

        let captured = snapshots.values()
        XCTAssertGreaterThanOrEqual(captured.count, 2,
            "expected at least an initial + a terminal emission")
        XCTAssertEqual(captured.last?.status, .cached)
        XCTAssertNotNil(captured.last?.entry)
    }

    /// `onChange` is the lower-level callback shape (no Combine
    /// dependency). It MUST fire immediately on registration with the
    /// current state - matches the JS `onChange` semantics.
    func testOnChange_firesOnRegistrationAndTransitions() async throws {
        server.enqueue("onchange-data", delay: 0.05)
        let handle = cache.get(server.url("/onchange.bin"))

        let snapshots = SnapshotBox()
        let off = handle.onChange { state in snapshots.append(state) }
        defer { off() }

        // Should have at least one snapshot already (the initial state).
        XCTAssertFalse(snapshots.values().isEmpty,
                       "onChange must fire once on registration")

        _ = try await handle.value
        try await Task.sleep(nanoseconds: 100_000_000)

        let final = snapshots.values().last
        XCTAssertEqual(final?.status, .cached)
        XCTAssertFalse(final?.loading ?? true)
    }

    // ─── Lifecycle - cancel ────────────────────────────────────────

    /// `cancel()` is a non-blocking operation that flips
    /// `task.isCancelled` immediately. This test exercises only that
    /// synchronous contract - the "await unwinds with a
    /// CancellationError" guarantee can't be tested at the SDK layer
    /// because the native `performBlockingGet` is a synchronous C++
    /// call that doesn't honour Swift `Task.cancel()`. Interrupt-on-
    /// cancel is a C++ engine concern (see the `download_manager.cpp`
    /// tests in the libmediacache suite).
    ///
    /// We pre-populate the cache and use `.cacheOnly` so the fetch
    /// resolves immediately - that way the test method doesn't leave
    /// an in-flight `Task` blocking the test runner's tear-down.
    func testCancel_isNonBlockingAndMarksTaskCancelled() async throws {
        // Seed the cache with a URL-less entry so `.cacheOnly` can
        // resolve it without ever touching the network.
        let cacheKey = "https://example.com/cancel-key.bin"
        _ = try cache.put(cacheKey, data: Data([1, 2, 3]))

        let handle = cache.get(cacheKey, options: GetOptions(strategy: .cacheOnly))

        let t0 = Date()
        handle.cancel()
        let elapsed = Date().timeIntervalSince(t0)

        XCTAssertLessThan(elapsed, 0.1,
                          "cancel() must return in <100 ms - actually took \(elapsed)s")
        XCTAssertTrue(handle.task.isCancelled,
                      "task.isCancelled must be true after cancel()")

        // Cancel is idempotent - second call must be a no-op.
        handle.cancel()
        XCTAssertTrue(handle.task.isCancelled, "cancel() must remain idempotent")
    }

    // ─── Lifecycle - setPriority ───────────────────────────────────

    /// `setPriority` is a convenience over `cache.setPriority(forKey:)`
    /// - for a fast-cached fetch it's a no-op but MUST NOT crash. We
    /// also assert that bumping a queued download does not break the
    /// underlying fetch.
    func testSetPriority_doesNotBreakFetch() async throws {
        server.enqueue("priority-data", delay: 0.05)
        let handle = cache.get(server.url("/prio.bin"),
                               options: GetOptions(priority: .normal))

        // Bump the priority while the fetch is still queued.
        handle.setPriority(.high)

        let media = try await handle.value
        XCTAssertNotNil(media)
        XCTAssertGreaterThan(media!.sizeBytes, 0)
    }

    // ─── Throttling - SubscribeOptions ─────────────────────────────

    /// Smoke test for `everyMs` - driving the same key through five
    /// rapid `cacheStored` puts with a 100 ms throttle MUST collapse
    /// the deliveries. We don't pin to an exact count (timing is
    /// platform-dependent), only that it's strictly fewer than the
    /// number of puts.
    func testEveryMsThrottle_coalescesRapidEvents() async throws {
        let handle = cache.handle(for: "https://example.com/throttle.bin")

        let countBox = ThreadSafeCounter()
        let off = handle.on(.cacheStored, options: SubscribeOptions(everyMs: 100)) { _ in
            countBox.increment()
        }
        defer { off() }

        // Five rapid puts under the same key. Each fires a
        // `cacheStored` event; the throttle should swallow most.
        let url = "https://example.com/throttle.bin"
        for i in 0..<5 {
            _ = try? cache.put(url, data: Data([UInt8(i)]))
            try await Task.sleep(nanoseconds: 5_000_000) // 5 ms between puts
        }
        try await Task.sleep(nanoseconds: 50_000_000)

        let total = countBox.value()
        XCTAssertGreaterThan(total, 0, "leading edge should fire at least once")
        XCTAssertLessThan(total, 5,
                          "everyMs=100 should swallow some of 5 rapid puts (got \(total))")
    }

    /// Cache-level `on(_:options:)` shares the same throttler as
    /// `Handle.on` - five rapid `cacheStored` puts under one key with a
    /// 100 ms gate MUST collapse to strictly fewer deliveries.
    func testCacheLevelEveryMsThrottle_coalescesRapidEvents() async throws {
        let countBox = ThreadSafeCounter()
        let off = cache.on(.cacheStored, options: SubscribeOptions(everyMs: 100)) { _ in
            countBox.increment()
        }
        defer { off() }

        let url = "https://example.com/cache-throttle.bin"
        for i in 0..<5 {
            _ = try? cache.put(url, data: Data([UInt8(i)]))
            try await Task.sleep(nanoseconds: 5_000_000) // 5 ms between puts
        }
        try await Task.sleep(nanoseconds: 50_000_000)

        let total = countBox.value()
        XCTAssertGreaterThan(total, 0, "leading edge should fire at least once")
        XCTAssertLessThan(total, 5,
                          "cache-level everyMs=100 should swallow some of 5 rapid puts (got \(total))")
    }

    /// Terminal events (`downloadCompleted` / `downloadFailed` /
    /// `downloadCancelled`) MUST bypass throttling - consumers
    /// rendering a progress bar would otherwise miss the final tick.
    func testTerminalEventsBypassThrottle() async throws {
        server.enqueue("terminal-data")
        let handle = cache.get(server.url("/terminal.bin"))

        let completed = expectation(description: "downloadCompleted delivered")
        let off = handle.on(
            .downloadCompleted,
            options: SubscribeOptions(everyMs: 60_000) // absurd throttle
        ) { _ in
            completed.fulfill()
        }
        defer { off() }

        _ = try await handle.value
        await fulfillment(of: [completed], timeout: 5.0)
    }

    // ─── Throttling on real `downloadProgress` ─────────────────────
    //
    // The two cases above exercise the throttler on synthetic
    // `cacheStored` events (rapid `put`s). The cases below drive a real
    // network fetch through the chunked `TestHTTPServer` so we observe
    // the same throttle wrapper applied to genuine `downloadProgress`
    // events from the native `DownloadManager`. Mirrors the Kotlin
    // `HandleE2ETest.handleOnThrottle_*` suite and the JS Playwright
    // `e2e/handle-events.spec.ts` cases.

    /// Successive `downloadProgress` deliveries MUST be ≥ `everyMs`
    /// apart (modulo a small slack for the leading edge, which always
    /// fires immediately). 64 KiB body sent in 4 KiB chunks every
    /// 50 ms ≈ 800 ms total - gives ≳15 raw ticks for the throttler
    /// to coalesce.
    func testProgressThrottle_everyMs_capsDeliveryRate() async throws {
        let payload = Data(count: 64 * 1024)
        server.enqueueChunked(
            body: payload, chunkSize: 4 * 1024, interChunkDelay: 0.05
        )
        let handle = cache.get(server.url("/throttle-every.bin"))

        let timestamps = TimestampBox()
        let off = handle.on(
            .downloadProgress,
            options: SubscribeOptions(everyMs: 200)
        ) { _ in
            timestamps.append(Int64(Date().timeIntervalSince1970 * 1000))
        }
        defer { off() }

        _ = try await handle.value
        // Drain any post-await ticks before snapshotting.
        try await Task.sleep(nanoseconds: 100_000_000)

        let ts = timestamps.values()
        XCTAssertFalse(ts.isEmpty,
            "expected at least one progress delivery (leading edge)")

        // `everyMs = 200` → successive non-leading deliveries must be
        // ≥ 200 ms apart. 5 ms slack absorbs scheduler jitter.
        for i in 1..<ts.count {
            let gap = ts[i] - ts[i - 1]
            XCTAssertGreaterThanOrEqual(gap, 195,
                "successive progress gap=\(gap)ms violates everyMs=200 (timestamps=\(ts))")
        }
    }

    /// `deltaPercent` is the percent-jump gate. With `everyMs`
    /// effectively disabled (60 s window over a sub-second download)
    /// and `leading: false`, every non-terminal delivery MUST reflect
    /// at least the configured percent jump.
    func testProgressThrottle_deltaPercent_filtersSmallJumps() async throws {
        let payload = Data(count: 64 * 1024)
        server.enqueueChunked(
            body: payload, chunkSize: 4 * 1024, interChunkDelay: 0.04
        )
        let handle = cache.get(server.url("/throttle-delta-pct.bin"))

        let percents = PercentBox()
        let off = handle.on(
            .downloadProgress,
            options: SubscribeOptions(
                everyMs: 60_000,
                deltaPercent: 50,
                leading: false
            )
        ) { event in
            percents.append(event.percent)
        }
        defer { off() }

        _ = try await handle.value
        try await Task.sleep(nanoseconds: 100_000_000)

        let pcts = percents.values()
        for i in 1..<pcts.count {
            let jump = abs(pcts[i] - pcts[i - 1])
            XCTAssertGreaterThanOrEqual(jump, 50.0 - 1e-9,
                "successive percent delta=\(jump) violates deltaPercent=50 (percents=\(pcts))")
        }
    }

    /// `deltaBytes` is the byte-jump gate. Same isolation pattern as
    /// the percent test - we block time and percent gates so only
    /// `deltaBytes` can let non-terminal events through.
    func testProgressThrottle_deltaBytes_filtersSmallJumps() async throws {
        let payload = Data(count: 128 * 1024)
        server.enqueueChunked(
            body: payload, chunkSize: 4 * 1024, interChunkDelay: 0.03
        )
        let handle = cache.get(server.url("/throttle-delta-bytes.bin"))

        let bytes = BytesBox()
        let off = handle.on(
            .downloadProgress,
            options: SubscribeOptions(
                everyMs: 60_000,
                deltaBytes: 32 * 1024,
                leading: false
            )
        ) { event in
            bytes.append(event.bytesReceived)
        }
        defer { off() }

        _ = try await handle.value
        try await Task.sleep(nanoseconds: 100_000_000)

        let bs = bytes.values()
        for i in 1..<bs.count {
            let jump = abs(bs[i] - bs[i - 1])
            XCTAssertGreaterThanOrEqual(jump, 32 * 1024,
                "successive bytes delta=\(jump) violates deltaBytes=32768 (bytes=\(bs))")
        }
    }

    /// `downloadCompleted` MUST bypass even an absurd `everyMs` set on
    /// a `downloadProgress` subscription's sibling (they're independent
    /// throttle states, but the test confirms the contract holds
    /// regardless of which event-type carries the throttle).
    func testProgressThrottle_terminalDownloadCompletedAlwaysFires() async throws {
        let payload = Data(count: 16 * 1024)
        server.enqueueChunked(
            body: payload, chunkSize: 4 * 1024, interChunkDelay: 0.02
        )
        let handle = cache.get(server.url("/throttle-terminal.bin"))

        let progressFired = AtomicCounter()
        let completedFired = expectation(description: "downloadCompleted delivered")

        let offProgress = handle.on(
            .downloadProgress,
            options: SubscribeOptions(everyMs: 60_000)
        ) { _ in
            progressFired.increment()
        }
        let offCompleted = handle.on(
            .downloadCompleted,
            options: SubscribeOptions(everyMs: 60_000)
        ) { _ in
            completedFired.fulfill()
        }
        defer { offProgress(); offCompleted() }

        _ = try await handle.value
        await fulfillment(of: [completedFired], timeout: 5.0)

        // A 1-minute throttle on `progress` means at most the leading
        // edge fires (≥1) - definitely not all the raw ticks.
        let pCount = progressFired.value
        XCTAssertGreaterThanOrEqual(pCount, 1,
            "leading-edge progress delivery should fire at least once")
        XCTAssertLessThan(pCount, 4,
            "everyMs=60_000 should swallow all non-leading progress ticks (got \(pCount))")
    }

    // ─── Subscription-driven producer cadence (retune / relax) ──────
    //
    // The cases above prove a *subscription* filters its own view. The
    // two below prove the *native producer* itself retunes: a coarse
    // cache-wide default (10 s) is tightened by a fine
    // `handle.on(everyMs:)` subscription, and the effect is visible to a
    // RAW sibling listener that requested no cadence of its own - so the
    // extra ticks can only come from the source emit rate, not
    // consumer-side filtering. Exercised through the full Swift facade →
    // `MCNativeCache` (ObjC++) → native `DownloadManager` bridge. Mirrors
    // the C++ `test_download_progress.cpp` PerKeyCadence_* / ClearCadence_*
    // cases and the JS `progress-cadence-e2e.test.ts` suite.

    /// A fine per-key `everyMs` retunes the native producer finer; a raw
    /// unthrottled sibling on the same key sees ~one tick per chunk,
    /// where the coarse 10 s default alone would yield only
    /// leading + terminal.
    func testProgressCadence_fineSubscriberRetunesNativeProducer() async throws {
        let coarsePath = NSTemporaryDirectory() +
            "test_mc_cadence_\(ProcessInfo.processInfo.globallyUniqueString)"
        let coarseCache = MediaCache(config: CacheConfig(
            basePath: coarsePath,
            maxSizeBytes: 50_000_000,
            downloadProgressIntervalMs: 10_000   // coarse: normally leading+terminal
        ))
        defer { try? FileManager.default.removeItem(atPath: coarsePath) }

        // 64 KiB in 4 KiB chunks @ 30 ms ≈ 16 raw ticks over ~480 ms.
        server.enqueueChunked(
            body: Data(count: 64 * 1024), chunkSize: 4 * 1024, interChunkDelay: 0.03
        )
        let handle = coarseCache.get(server.url("/cadence-fine.bin"))

        // Raw sibling: no options ⇒ no throttle AND no cadence request. A
        // pure window onto the producer's emit rate.
        let raw = BytesBox()
        let offRaw = handle.on(.downloadProgress) { raw.append($0.bytesReceived) }
        // Fine subscriber on the same key retunes the producer to ~1 ms.
        let offFine = handle.on(
            .downloadProgress,
            options: SubscribeOptions(everyMs: 1)
        ) { _ in }
        defer { offFine(); offRaw() }

        _ = try await handle.value
        try await Task.sleep(nanoseconds: 100_000_000)

        let ticks = raw.values()
        XCTAssertGreaterThanOrEqual(ticks.count, 6,
            "fine everyMs should retune the native producer so the raw sibling sees per-chunk ticks (got \(ticks.count))")
        XCTAssertEqual(ticks.last, 64 * 1024,
            "terminal tick must carry the final byte count")
    }

    /// Once the fine subscriber unsubscribes, the native producer relaxes
    /// back to the coarse default: a fresh download observed only by a raw
    /// sibling collapses to leading + terminal again.
    func testProgressCadence_relaxesToDefaultAfterFineSubscriberLeaves() async throws {
        let coarsePath = NSTemporaryDirectory() +
            "test_mc_cadence_relax_\(ProcessInfo.processInfo.globallyUniqueString)"
        let coarseCache = MediaCache(config: CacheConfig(
            basePath: coarsePath,
            maxSizeBytes: 50_000_000,
            downloadProgressIntervalMs: 10_000
        ))
        defer { try? FileManager.default.removeItem(atPath: coarsePath) }

        // Phase 1 - fine subscriber live during the first download.
        server.enqueueChunked(
            body: Data(count: 64 * 1024), chunkSize: 4 * 1024, interChunkDelay: 0.03
        )
        let h1 = coarseCache.get(server.url("/cadence-relax-1.bin"))
        let fine = BytesBox()
        let offFine = h1.on(
            .downloadProgress,
            options: SubscribeOptions(everyMs: 1)
        ) { fine.append($0.bytesReceived) }
        _ = try await h1.value
        try await Task.sleep(nanoseconds: 100_000_000)
        offFine()  // fine observer leaves → its cadence request is withdrawn
        XCTAssertGreaterThanOrEqual(fine.values().count, 6,
            "sanity: the fine subscriber saw per-chunk ticks in phase 1")

        // Phase 2 - fresh key, only a raw observer. Producer has relaxed.
        server.enqueueChunked(
            body: Data(count: 64 * 1024), chunkSize: 4 * 1024, interChunkDelay: 0.03
        )
        let h2 = coarseCache.get(server.url("/cadence-relax-2.bin"))
        let raw = BytesBox()
        let offRaw = h2.on(.downloadProgress) { raw.append($0.bytesReceived) }
        defer { offRaw() }
        _ = try await h2.value
        try await Task.sleep(nanoseconds: 100_000_000)

        let ticks = raw.values()
        XCTAssertLessThanOrEqual(ticks.count, 4,
            "after the fine subscriber left, the producer must relax to the 10 s default (got \(ticks.count))")
        XCTAssertEqual(ticks.last, 64 * 1024)
    }
}

// MARK: - Helpers

/// Thread-safe `[HandleState]` box used by the `statePublisher` /
/// `onChange` tests. Sink closures fire on arbitrary queues so we
/// guard the array with a lock - matches the pattern used elsewhere
/// in the suite.
private final class SnapshotBox: @unchecked Sendable {
    private let lock = NSLock()
    private var _values: [HandleState] = []

    func append(_ state: HandleState) {
        lock.lock(); defer { lock.unlock() }
        _values.append(state)
    }
    func values() -> [HandleState] {
        lock.lock(); defer { lock.unlock() }
        return _values
    }
}

private final class ThreadSafeCounter: @unchecked Sendable {
    private let lock = NSLock()
    private var n = 0
    func increment() { lock.lock(); n += 1; lock.unlock() }
    func value() -> Int { lock.lock(); defer { lock.unlock() }; return n }
}

/// Lock-protected `[Int64]` collector used by the throttle suites that
/// observe progress timestamps. Listeners fan out from arbitrary URL-
/// session queues so we cannot use a plain `var` from a `@Sendable`
/// closure. Same pattern as `SnapshotBox` / `ThreadSafeCounter`.
private final class TimestampBox: @unchecked Sendable {
    private let lock = NSLock()
    private var _values: [Int64] = []
    func append(_ ms: Int64) {
        lock.lock(); defer { lock.unlock() }
        _values.append(ms)
    }
    func values() -> [Int64] {
        lock.lock(); defer { lock.unlock() }
        return _values
    }
}

private final class PercentBox: @unchecked Sendable {
    private let lock = NSLock()
    private var _values: [Double] = []
    func append(_ p: Double) {
        lock.lock(); defer { lock.unlock() }
        _values.append(p)
    }
    func values() -> [Double] {
        lock.lock(); defer { lock.unlock() }
        return _values
    }
}

private final class BytesBox: @unchecked Sendable {
    private let lock = NSLock()
    private var _values: [Int64] = []
    func append(_ b: Int64) {
        lock.lock(); defer { lock.unlock() }
        _values.append(b)
    }
    func values() -> [Int64] {
        lock.lock(); defer { lock.unlock() }
        return _values
    }
}
