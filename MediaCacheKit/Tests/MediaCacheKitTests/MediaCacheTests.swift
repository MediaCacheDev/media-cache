import XCTest
import Network
@testable import MediaCacheKit

// MARK: - Lightweight HTTP Server for Tests

private final class TestHTTPServer {
    private var listener: NWListener!
    private let queue = DispatchQueue(label: "test-http-server", attributes: .concurrent)
    private var responses: [(status: Int, body: Data, headers: [String: String], delay: TimeInterval)] = []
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
        responses.append((status, Data(body.utf8), headers, delay))
    }

    /// Enqueue a response used for §P1.5g cold-fan-in: the first (and only)
    /// HTTP request the native leader gate will emit parks for `delay`
    /// seconds so every follower caller has time to subscribe to the
    /// shared in-flight promise before the leader finishes its fetch.
    func enqueueHeld(body: String, delay: TimeInterval = 0.2) {
        enqueue(body, delay: delay)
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
            let r: (status: Int, body: Data, headers: [String: String], delay: TimeInterval)
            if !self.responses.isEmpty {
                r = self.responses.removeFirst()
            } else {
                r = (500, Data("No response queued".utf8), [:], 0)
            }
            self.lock.unlock()

            let send = {
                var hdr = "HTTP/1.1 \(r.status) OK\r\nContent-Length: \(r.body.count)\r\nConnection: close\r\n"
                for (k, v) in r.headers { hdr += "\(k): \(v)\r\n" }
                hdr += "\r\n"

                var data = Data(hdr.utf8)
                data.append(r.body)
                conn.send(content: data, completion: .contentProcessed { _ in conn.cancel() })
            }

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
            defaultStrategy: .cacheFirst
        ))
    }

    override func tearDown() {
        server.stop()
        cache = nil
        try? FileManager.default.removeItem(atPath: basePath)
        super.tearDown()
    }

    @discardableResult
    private func fetchAssertOk(_ path: String, options: GetOptions = GetOptions()) -> CachedMedia {
        let result = cache.get(server.url(path), options: options)
        XCTAssertNotNil(result, "get(\(path)) returned nil — HTTP fetch likely failed")
        return result!
    }

    // ─── Get / Has ───────────────────────────────────────────────

    func testGetFetchesAndCaches() {
        server.enqueue("hello-world")
        let result = fetchAssertOk("/file.txt")
        XCTAssertGreaterThan(result.sizeBytes, 0)
        XCTAssertTrue(cache.has(server.url("/file.txt")))
    }

    func testGetServesFromCacheOnSecondCall() {
        server.enqueue("data-one")
        let r1 = fetchAssertOk("/cached.txt")
        XCTAssertFalse(r1.fromCache)

        let r2 = fetchAssertOk("/cached.txt")
        XCTAssertTrue(r2.fromCache)
        XCTAssertEqual(server.requestCount, 1)
    }

    func testHasReturnsFalseForUncachedKey() {
        XCTAssertFalse(cache.has("https://example.com/never-fetched"))
    }

    // ─── Invalidate ──────────────────────────────────────────────

    func testInvalidateRemovesEntry() {
        server.enqueue("to-delete")
        fetchAssertOk("/deleteme.txt")
        XCTAssertTrue(cache.has(server.url("/deleteme.txt")))

        cache.invalidate(server.url("/deleteme.txt"))
        XCTAssertFalse(cache.has(server.url("/deleteme.txt")))
    }

    func testInvalidateByTagRemovesTaggedEntries() {
        server.enqueue("tagged1")
        server.enqueue("tagged2")
        server.enqueue("untagged")

        fetchAssertOk("/t1.txt", options: GetOptions(tags: ["campaign"]))
        fetchAssertOk("/t2.txt", options: GetOptions(tags: ["campaign"]))
        fetchAssertOk("/u1.txt", options: GetOptions(tags: ["other"]))

        let removed = cache.invalidateByTag("campaign")
        XCTAssertEqual(removed, 2)
        XCTAssertFalse(cache.has(server.url("/t1.txt")))
        XCTAssertFalse(cache.has(server.url("/t2.txt")))
        XCTAssertTrue(cache.has(server.url("/u1.txt")))
    }

    // ─── Clear ───────────────────────────────────────────────────

    func testClearRemovesAllEntries() {
        server.enqueue("a")
        server.enqueue("b")
        fetchAssertOk("/a.txt")
        fetchAssertOk("/b.txt")
        XCTAssertEqual(cache.entries.count, 2)

        cache.clear()
        XCTAssertEqual(cache.entries.count, 0)
    }

    // ─── Stats / Metrics ─────────────────────────────────────────

    func testStatsReflectCachedData() {
        server.enqueue("stats-data")
        fetchAssertOk("/stats.txt")

        let stats = cache.stats
        XCTAssertEqual(stats.entryCount, 1)
        XCTAssertGreaterThan(stats.totalSize, 0)
        XCTAssertEqual(stats.maxSize, 10 * 1024 * 1024)
    }

    func testMetricsTrackRequests() {
        server.enqueue("m1")
        fetchAssertOk("/m1.txt")
        _ = fetchAssertOk("/m1.txt") // cache hit

        let metrics = cache.metrics
        XCTAssertEqual(metrics.totalRequests, 2)
        XCTAssertGreaterThanOrEqual(metrics.cacheHits, 1)
    }

    func testResetMetricsClearsCounters() {
        server.enqueue("rm")
        fetchAssertOk("/rm.txt")
        cache.resetMetrics()
        XCTAssertEqual(cache.metrics.totalRequests, 0)
    }

    // ─── Entries ─────────────────────────────────────────────────

    func testEntriesReturnsAllEntries() {
        server.enqueue("e1")
        server.enqueue("e2")
        fetchAssertOk("/e1.txt")
        fetchAssertOk("/e2.txt")
        XCTAssertEqual(cache.entries.count, 2)
    }

    // ─── Pin / Unpin ─────────────────────────────────────────────

    func testPinAndUnpinRoundTrip() {
        server.enqueue("pinned")
        fetchAssertOk("/pin.txt")

        cache.pin(server.url("/pin.txt"))
        let entry = cache.entries.first { $0.key == server.url("/pin.txt") }
        XCTAssertTrue(entry!.pinned)

        cache.unpin(server.url("/pin.txt"))
        let entry2 = cache.entries.first { $0.key == server.url("/pin.txt") }
        XCTAssertFalse(entry2!.pinned)
    }

    func testPinSurvivesSubsequentGet() {
        server.enqueue("pin-survive-1")
        server.enqueue("pin-survive-1")
        fetchAssertOk("/pin-survive.txt")

        cache.pin(server.url("/pin-survive.txt"))
        let pinned = cache.entries.first { $0.key == server.url("/pin-survive.txt") }
        XCTAssertTrue(pinned!.pinned, "entry should be pinned after pin()")

        fetchAssertOk("/pin-survive.txt")
        let afterGet = cache.entries.first { $0.key == server.url("/pin-survive.txt") }
        XCTAssertTrue(afterGet!.pinned, "pin must survive a subsequent get()")
    }

    func testGetWithPinnedOption() {
        server.enqueue("pinopt")
        fetchAssertOk("/pinopt.txt", options: GetOptions(pinned: true))

        let entry = cache.entries.first { $0.key == server.url("/pinopt.txt") }
        XCTAssertTrue(entry!.pinned)
    }

    // ─── Sync ────────────────────────────────────────────────────

    func testSyncOnCleanCacheReturnsZeroes() {
        server.enqueue("sync")
        fetchAssertOk("/sync.txt")
        let result = cache.sync()
        XCTAssertEqual(result.orphanedEntries, 0)
        XCTAssertEqual(result.orphanedFiles, 0)
    }

    // ─── Strategies ──────────────────────────────────────────────

    func testNetworkOnlyDoesNotCache() {
        server.enqueue("netonly")
        let result = fetchAssertOk("/netonly.txt", options: GetOptions(strategy: .networkOnly))
        XCTAssertFalse(result.fromCache)
        XCTAssertFalse(cache.has(server.url("/netonly.txt")))
    }

    func testCacheOnlyReturnsNilOnMiss() {
        let result = cache.get(server.url("/cacheonly.txt"), options: GetOptions(strategy: .cacheOnly))
        XCTAssertNil(result)
    }

    func testNetworkFirstAlwaysHitsNetwork() {
        server.enqueue("nf1")
        server.enqueue("nf2")

        fetchAssertOk("/nf.txt", options: GetOptions(strategy: .networkFirst))
        fetchAssertOk("/nf.txt", options: GetOptions(strategy: .networkFirst))

        XCTAssertEqual(server.requestCount, 2)
    }

    // ─── TTL ─────────────────────────────────────────────────────

    func testTtlZeroExpiresImmediately() {
        server.enqueue("ttl0-1")
        server.enqueue("ttl0-2")

        fetchAssertOk("/ttl0.txt", options: GetOptions(ttl: 0))
        fetchAssertOk("/ttl0.txt")

        XCTAssertEqual(server.requestCount, 2)
    }

    func testMaxAgeCacheFirstRespectsIt() {
        server.enqueue("max-age-data", headers: ["Cache-Control": "max-age=3600"])

        let r1 = fetchAssertOk("/maxage.txt")
        XCTAssertFalse(r1.fromCache)

        let r2 = fetchAssertOk("/maxage.txt")
        XCTAssertTrue(r2.fromCache)
        XCTAssertEqual(server.requestCount, 1)
    }

    func testNoStoreSkipsCache() {
        server.enqueue("no-store-1", headers: ["Cache-Control": "no-store"])
        server.enqueue("no-store-2", headers: ["Cache-Control": "no-store"])

        fetchAssertOk("/nostore.txt")
        fetchAssertOk("/nostore.txt")

        XCTAssertEqual(server.requestCount, 2)
    }

    func testExplicitTtlZeroOverridesServerMaxAge() {
        server.enqueue("ttl0-override-1", headers: ["Cache-Control": "max-age=3600"])
        server.enqueue("ttl0-override-2", headers: ["Cache-Control": "max-age=3600"])

        fetchAssertOk("/ttl0-override.txt", options: GetOptions(ttl: 0))
        fetchAssertOk("/ttl0-override.txt")

        XCTAssertEqual(server.requestCount, 2)
    }

    func testImmutableCachesForever() {
        server.enqueue("immutable-data", headers: ["Cache-Control": "immutable"])

        let r1 = fetchAssertOk("/immutable.txt")
        XCTAssertFalse(r1.fromCache)

        let r2 = fetchAssertOk("/immutable.txt")
        XCTAssertTrue(r2.fromCache)
        XCTAssertEqual(server.requestCount, 1)
    }

    // ─── ignoreServerHeaders (cache-level + per-request) ─────────
    //
    // Verifies the A8 threading contract: `CacheConfig.ignoreServerHeaders`
    // (Swift) → `MCNativeCache` init → `mediacache::MediaCacheConfig`
    // → `StrategyEngine` (C++). Also covers per-request override.

    func testCacheLevelIgnoreServerHeadersIgnoresNoStore() {
        let ishPath = NSTemporaryDirectory() + "test_mc_ish_\(ProcessInfo.processInfo.globallyUniqueString)"
        defer { try? FileManager.default.removeItem(atPath: ishPath) }

        let ishCache = MediaCache(config: CacheConfig(
            basePath: ishPath,
            maxSizeBytes: 10 * 1024 * 1024,
            defaultStrategy: .cacheFirst,
            ignoreServerHeaders: true
        ))

        server.enqueue("ish-global-1", headers: ["Cache-Control": "no-store"])

        let r1 = ishCache.get(server.url("/ish-global.txt"))
        XCTAssertNotNil(r1)
        XCTAssertFalse(r1!.fromCache)

        let r2 = ishCache.get(server.url("/ish-global.txt"))
        XCTAssertNotNil(r2)
        XCTAssertTrue(r2!.fromCache,
            "cache-level ignoreServerHeaders=true must cause no-store to be ignored")
        XCTAssertEqual(server.requestCount, 1)
    }

    func testPerRequestIgnoreServerHeadersOverridesCacheLevelFalse() {
        server.enqueue("ish-per-req-1", headers: ["Cache-Control": "no-store"])

        let opts = GetOptions(ignoreServerHeaders: true)
        let r1 = cache.get(server.url("/ish-per-req.txt"), options: opts)
        XCTAssertNotNil(r1)
        XCTAssertFalse(r1!.fromCache)

        let r2 = cache.get(server.url("/ish-per-req.txt"), options: opts)
        XCTAssertNotNil(r2)
        XCTAssertTrue(r2!.fromCache,
            "per-request ignoreServerHeaders=true must override cache-level false")
        XCTAssertEqual(server.requestCount, 1)
    }

    func testCacheLevelIgnoreServerHeadersKeepsEntryPastMaxAge() {
        let ishPath = NSTemporaryDirectory() + "test_mc_ish_maxage_\(ProcessInfo.processInfo.globallyUniqueString)"
        defer { try? FileManager.default.removeItem(atPath: ishPath) }

        let ishCache = MediaCache(config: CacheConfig(
            basePath: ishPath,
            maxSizeBytes: 10 * 1024 * 1024,
            defaultStrategy: .cacheFirst,
            ignoreServerHeaders: true
        ))

        server.enqueue("ish-maxage-data", headers: ["Cache-Control": "max-age=1"])

        _ = ishCache.get(server.url("/ish-maxage.txt"))
        Thread.sleep(forTimeInterval: 1.2)
        let r2 = ishCache.get(server.url("/ish-maxage.txt"))

        XCTAssertNotNil(r2)
        XCTAssertTrue(r2!.fromCache,
            "with ignoreServerHeaders=true even a past-max-age entry must stay cached")
        XCTAssertEqual(server.requestCount, 1)
    }

    func testCacheLevelFalseRespectsNoStore() {
        // Companion: locks in that ignoreServerHeaders defaults to false
        // and the cache still honours no-store when the flag isn't set.
        server.enqueue("no-store-default-1", headers: ["Cache-Control": "no-store"])
        server.enqueue("no-store-default-2", headers: ["Cache-Control": "no-store"])

        fetchAssertOk("/ns-default.txt")
        fetchAssertOk("/ns-default.txt")

        XCTAssertEqual(server.requestCount, 2,
            "default ignoreServerHeaders=false must still honour no-store")
    }

    // ─── Stale-While-Revalidate ─────────────────────────────────

    func testSwrReturnsStaleAndRevalidates() {
        server.enqueue("swr-v1")
        server.enqueue("swr-v2")

        fetchAssertOk("/swr.txt", options: GetOptions(ttl: 0))

        let r2 = fetchAssertOk("/swr.txt", options: GetOptions(strategy: .staleWhileRevalidate))
        XCTAssertTrue(r2.fromCache, "SWR should return stale data from cache")

        Thread.sleep(forTimeInterval: 1.0)
        XCTAssertEqual(server.requestCount, 2, "SWR should trigger background revalidation")
    }

    func testSwrRevalidation304RefreshesTTL() {
        server.enqueue("swr-304-data", headers: [
            "ETag": "\"v1\"",
            "Cache-Control": "max-age=0"
        ])
        server.enqueue("", status: 304, headers: [
            "ETag": "\"v1\"",
            "Cache-Control": "max-age=3600"
        ])

        fetchAssertOk("/swr-304.txt")

        let r2 = fetchAssertOk("/swr-304.txt", options: GetOptions(strategy: .staleWhileRevalidate))
        XCTAssertTrue(r2.fromCache, "SWR should return stale data")

        Thread.sleep(forTimeInterval: 1.5)

        let r3 = fetchAssertOk("/swr-304.txt")
        XCTAssertTrue(r3.fromCache, "Cache-first after SWR 304 should hit refreshed cache")
        XCTAssertEqual(server.requestCount, 2, "Only initial + SWR revalidation")
    }

    func testSwrRevalidation200UpdatesCachedData() {
        server.enqueue("old-data", headers: ["Cache-Control": "max-age=0"])
        server.enqueue("new-data-after-revalid", headers: ["Cache-Control": "max-age=3600"])

        let r1 = fetchAssertOk("/swr-200.txt")
        XCTAssertEqual(r1.sizeBytes, 8, "Initial fetch size")

        let r2 = fetchAssertOk("/swr-200.txt", options: GetOptions(strategy: .staleWhileRevalidate))
        XCTAssertTrue(r2.fromCache, "SWR should return stale data")
        XCTAssertEqual(r2.sizeBytes, 8, "SWR returns stale (old) size")

        Thread.sleep(forTimeInterval: 1.5)

        let r3 = fetchAssertOk("/swr-200.txt")
        XCTAssertTrue(r3.fromCache, "Cache-first after SWR 200 update should hit cache")
        XCTAssertEqual(r3.sizeBytes, 22, "Cached data should now be the new (longer) version")
        XCTAssertEqual(server.requestCount, 2, "Only initial + SWR revalidation")

        let fileContent = try? String(contentsOfFile: r3.src, encoding: .utf8)
        XCTAssertEqual(fileContent, "new-data-after-revalid", "File on disk should contain new data")
    }

    // ─── Custom cacheKey ──────────────────────────────────────

    func testCustomCacheKeyStoresUnderDifferentKey() {
        server.enqueue("custom-key-data")

        fetchAssertOk("/custom.txt", options: GetOptions(cacheKey: "my-custom-key"))

        XCTAssertTrue(cache.has("my-custom-key"))
        XCTAssertFalse(cache.has(server.url("/custom.txt")))
    }

    // ─── Per-request strategy ─────────────────────────────────

    func testPerRequestStrategyOverridesDefault() {
        server.enqueue("data-1")
        server.enqueue("data-2")

        fetchAssertOk("/per-req.txt")
        fetchAssertOk("/per-req.txt", options: GetOptions(strategy: .networkFirst))

        XCTAssertEqual(server.requestCount, 2)
    }

    // ─── defaultStrategy config ───────────────────────────────

    func testDefaultStrategyNetworkFirst() {
        let nfCache = MediaCache(config: CacheConfig(
            basePath: basePath + "_nf",
            defaultStrategy: .networkFirst
        ))
        defer {
            try? FileManager.default.removeItem(atPath: basePath + "_nf")
        }

        server.enqueue("nf-1")
        server.enqueue("nf-2")

        let _ = nfCache.get(server.url("/nf-default.txt"))
        let _ = nfCache.get(server.url("/nf-default.txt"))

        XCTAssertEqual(server.requestCount, 2, "network-first default should always hit network")
    }

    // ─── ETag / Conditional Revalidation ────────────────────────

    func testEtagStoredFromServerResponse() {
        server.enqueue("etag-data", headers: ["ETag": "\"abc123\"", "Cache-Control": "max-age=3600"])

        let r = fetchAssertOk("/etag.txt")
        XCTAssertFalse(r.fromCache)

        let entry = cache.getEntry(for: server.url("/etag.txt"))
        XCTAssertNotNil(entry)
    }

    func testExpiredEtagEntryRefetches() {
        server.enqueue("etag-v1", headers: ["ETag": "\"v1\"", "Cache-Control": "max-age=0"])
        server.enqueue("etag-v2", headers: ["ETag": "\"v2\""])

        fetchAssertOk("/etag-expire.txt")
        fetchAssertOk("/etag-expire.txt")

        XCTAssertEqual(server.requestCount, 2)
    }

    func testEtagWithLongMaxAgeCachesNormally() {
        server.enqueue("etag-cached", headers: ["ETag": "\"cached\"", "Cache-Control": "max-age=3600"])

        let r1 = fetchAssertOk("/etag-cached.txt")
        XCTAssertFalse(r1.fromCache)

        let r2 = fetchAssertOk("/etag-cached.txt")
        XCTAssertTrue(r2.fromCache)
        XCTAssertEqual(server.requestCount, 1)
    }

    // ─── Buffered Ranges ─────────────────────────────────────────

    func testBufferedRangesAndCachedBytes() {
        server.enqueue("range-test-data")
        fetchAssertOk("/range.txt")

        let ranges = cache.bufferedRanges(for: server.url("/range.txt"))
        XCTAssertFalse(ranges.isEmpty)
    }

    // ─── Connectivity Bridge ─────────────────────────────────────

    func testConnectivityBridgeStartStop() {
        let retryCache = MediaCache(config: CacheConfig(
            basePath: basePath + "_conn",
            retry: RetryConfig(enabled: true, retryOnReconnect: true)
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

    // ─── Sweep on Empty Cache ────────────────────────────────────

    func testSweepOnEmptyCacheReturnsZero() {
        let sweepCache = MediaCache(config: CacheConfig(
            basePath: basePath + "_sweep",
            defaultStrategy: .cacheFirst,
            evictionPolicy: LRUEvictionPolicy(),
            proactiveSweep: ProactiveSweepConfig(enabled: true, targetPercent: 50.0)
        ))
        defer { try? FileManager.default.removeItem(atPath: basePath + "_sweep") }
        XCTAssertEqual(sweepCache.runProactiveSweep(), 0)
        XCTAssertEqual(sweepCache.runIdleSweep(), 0)
        XCTAssertEqual(sweepCache.runBackgroundSweep(), 0)
    }

    // ─── mappedData (zero-copy mmap) ─────────────────────────────

    func testMappedDataReturnsCorrectBytes() {
        let bodyStr = "hello-mmap-world-1234567890"
        server.enqueue(bodyStr)
        let result = fetchAssertOk("/mmap.txt")

        let data = cache.mappedData(forKey: result.key)
        XCTAssertNotNil(data, "mappedData should return non-nil for a cached entry")
        XCTAssertEqual(data!.count, bodyStr.utf8.count)
        XCTAssertEqual(String(data: data!, encoding: .utf8), bodyStr)
    }

    func testMappedDataReturnsNilForUnknownKey() {
        let data = cache.mappedData(forKey: "nonexistent_key")
        XCTAssertNil(data)
    }

    // ─── Signed URL resolver ──────────────────────────────────

    func testSignedUrlResolverFetchesSuccessfully() {
        server.enqueue("signed-payload")

        let result = cache.get(server.url("/signed/asset.bin"), options: GetOptions(
            cacheKey: "signed-key-ios-1",
            resolveSignedUrl: { _ in
                SignedUrlResult(url: self.server.url("/signed/asset.bin?token=valid"))
            }
        ))
        XCTAssertNotNil(result, "signed URL fetch should succeed")
        XCTAssertFalse(result!.fromCache)
        XCTAssertGreaterThan(result!.sizeBytes, 0)
    }

    func testSignedUrlCacheHitByLogicalKey() {
        server.enqueue("signed-hit-data")

        _ = cache.get(server.url("/signed/hit.bin"), options: GetOptions(
            cacheKey: "signed-hit-ios",
            resolveSignedUrl: { _ in
                SignedUrlResult(url: self.server.url("/signed/hit.bin?token=tok1"))
            }
        ))
        let r2 = cache.get(server.url("/signed/hit.bin"), options: GetOptions(
            cacheKey: "signed-hit-ios",
            resolveSignedUrl: { _ in
                SignedUrlResult(url: self.server.url("/signed/hit.bin?token=tok2"))
            }
        ))
        XCTAssertNotNil(r2)
        XCTAssertTrue(r2!.fromCache, "Second request should be cache hit")
        XCTAssertEqual(server.requestCount, 1)
    }

    func testSignedUrl403TriggersReResolution() {
        server.enqueue("Forbidden", status: 403)
        server.enqueue("fresh-payload")

        // `SignedUrlResolver` is `@Sendable`, so the closure may run on any
        // thread. Capturing a plain `var callCount` from the test scope is
        // a hard error under Swift 6. Use a lock-protected counter that the
        // closure captures by reference instead.
        let counter = AtomicCounter()
        let result = cache.get("logical-retry-ios", options: GetOptions(
            cacheKey: "logical-retry-ios",
            resolveSignedUrl: { _ in
                let n = counter.increment()
                let token = n == 1 ? "expired" : "fresh"
                return SignedUrlResult(url: self.server.url("/signed/retry.bin?token=\(token)"))
            }
        ))
        XCTAssertNotNil(result, "Should succeed after re-resolution")
        XCTAssertEqual(counter.value, 2, "Resolver should be called twice")
        XCTAssertEqual(server.requestCount, 2)
    }

    // MARK: - once() async event API

    func testOnceResolvesOnDownloadCompleted() async throws {
        server.enqueue("payload")

        async let event = cache.once(.downloadCompleted, timeoutMs: 5_000)
        try await Task.sleep(nanoseconds: 50_000_000)
        _ = cache.get(server.url("/once-ok.bin"), options: GetOptions())

        let received = try await event
        XCTAssertEqual(received.type, .downloadCompleted)
        XCTAssertGreaterThan(received.sizeBytes, 0)
    }

    func testOnceTimesOutWhenNoEventFires() async {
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

    func testOnceCancelsOnTaskCancellation() async {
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
        evictionPolicy: EvictionPolicyProtocol = LRUEvictionPolicy()
    ) -> MediaCache {
        MediaCache(config: CacheConfig(
            basePath: basePath,
            maxSizeBytes: maxSizeBytes,
            defaultStrategy: .cacheFirst,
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

    private func fetchOk(_ cache: MediaCache, _ path: String, options: GetOptions = GetOptions()) -> CachedMedia {
        let r = cache.get(server.url(path), options: options)
        XCTAssertNotNil(r, "get(\(path)) returned nil")
        return r!
    }

    // ─── Proactive sweep reduces cache size ──────────────────────

    func testProactiveSweepReducesCacheSize() {
        let cache = makeCache(maxSizeBytes: 8000, proactiveSweepTarget: 50.0)
        let b = body(2000)
        for i in 0..<5 { server.enqueue(b); _ = fetchOk(cache, "/file\(i).txt") }

        // Inline eviction caps at maxSize; proactive target is 50% = 4000
        XCTAssertGreaterThan(cache.stats.totalSize, 4000)

        let evicted = cache.runProactiveSweep()

        XCTAssertGreaterThan(evicted, 0)
        XCTAssertLessThanOrEqual(cache.stats.totalSize, 4000)
    }

    // ─── Pinned entry survives eviction ──────────────────────────

    func testPinnedEntrySurvivesEviction() {
        let cache = makeCache(maxSizeBytes: 8000, proactiveSweepTarget: 50.0)
        let b = body(2000)
        // Pin item 0 at fetch time so inline eviction skips it
        server.enqueue(b); _ = fetchOk(cache, "/pf0.txt", options: GetOptions(pinned: true))
        for i in 1..<5 { server.enqueue(b); _ = fetchOk(cache, "/pf\(i).txt") }

        cache.runProactiveSweep()

        XCTAssertTrue(cache.has(server.url("/pf0.txt")), "Pinned entry should survive eviction")
        let entry = cache.entries.first { $0.key == server.url("/pf0.txt") }
        XCTAssertNotNil(entry)
        XCTAssertTrue(entry!.pinned)
    }

    // ─── Multiple pinned entries survive ─────────────────────────

    func testMultiplePinnedEntriesSurvive() {
        let cache = makeCache(maxSizeBytes: 8000, proactiveSweepTarget: 50.0)
        let b = body(2000)
        // Pin items 0 and 1 at fetch time so inline eviction skips them
        server.enqueue(b); _ = fetchOk(cache, "/mp0.txt", options: GetOptions(pinned: true))
        server.enqueue(b); _ = fetchOk(cache, "/mp1.txt", options: GetOptions(pinned: true))
        for i in 2..<5 { server.enqueue(b); _ = fetchOk(cache, "/mp\(i).txt") }

        cache.runProactiveSweep()

        XCTAssertTrue(cache.has(server.url("/mp0.txt")))
        XCTAssertTrue(cache.has(server.url("/mp1.txt")))
    }

    // ─── Idle sweep evicts when idle ─────────────────────────────

    func testIdleSweepEvictsWhenIdle() {
        let cache = makeCache(
            maxSizeBytes: 8000,
            proactiveSweepEnabled: false,
            idleDecayEnabled: true,
            idleDecayHalfLifeDays: 0.00000001
        )
        let b = body(2000)
        for i in 0..<3 { server.enqueue(b); _ = fetchOk(cache, "/idle\(i).txt") }

        Thread.sleep(forTimeInterval: 0.05)

        let evicted = cache.runIdleSweep()
        XCTAssertGreaterThan(evicted, 0, "Idle sweep should evict entries")
    }

    // ─── Background sweep combines both ──────────────────────────

    func testBackgroundSweepEvicts() {
        let cache = makeCache(maxSizeBytes: 8000, proactiveSweepTarget: 50.0)
        let b = body(2000)
        for i in 0..<5 { server.enqueue(b); _ = fetchOk(cache, "/bg\(i).txt") }

        let evicted = cache.runBackgroundSweep()
        XCTAssertGreaterThan(evicted, 0)
    }

    // ─── LRU evicts least recently accessed ──────────────────────

    func testLruEvictsLeastRecentlyAccessed() {
        let cache = makeCache(maxSizeBytes: 8000, proactiveSweepTarget: 50.0)
        let b = body(2000)
        for i in 0..<5 { server.enqueue(b); _ = fetchOk(cache, "/lru\(i).txt") }

        // Re-access entries 3 and 4
        _ = fetchOk(cache, "/lru3.txt")
        _ = fetchOk(cache, "/lru4.txt")

        cache.runProactiveSweep()

        XCTAssertTrue(cache.has(server.url("/lru3.txt")), "Recently accessed 3 should survive")
        XCTAssertTrue(cache.has(server.url("/lru4.txt")), "Recently accessed 4 should survive")
    }

    // ─── Eviction reduces totalSize below target ─────────────────

    func testEvictionReducesTotalSizeBelowTarget() {
        let cache = makeCache(maxSizeBytes: 8000, proactiveSweepTarget: 50.0)
        let b = body(2000)
        for i in 0..<6 { server.enqueue(b); _ = fetchOk(cache, "/sz\(i).txt") }

        // Inline eviction caps at maxSize; still above proactive target of 4000
        let before = cache.stats.totalSize
        XCTAssertGreaterThan(before, 4000)

        cache.runProactiveSweep()

        let after = cache.stats.totalSize
        XCTAssertLessThan(after, before)
        XCTAssertLessThanOrEqual(after, 4000)
    }

    // ─── Entry count decreases after eviction ────────────────────

    func testEntryCountDecreasesAfterEviction() {
        let cache = makeCache(maxSizeBytes: 8000, proactiveSweepTarget: 50.0)
        let b = body(2000)
        for i in 0..<5 { server.enqueue(b); _ = fetchOk(cache, "/ec\(i).txt") }

        // Inline eviction may have already removed 1 entry; at least 4 remain
        let countBefore = cache.stats.entryCount
        XCTAssertGreaterThanOrEqual(countBefore, 4)

        cache.runProactiveSweep()

        XCTAssertLessThan(cache.stats.entryCount, countBefore)
    }

    // ─── Clear then sweep evicts nothing ─────────────────────────

    func testClearFollowedBySweepEvictsNothing() {
        let cache = makeCache(maxSizeBytes: 8000, proactiveSweepTarget: 50.0)
        let b = body(2000)
        for i in 0..<3 { server.enqueue(b); _ = fetchOk(cache, "/clr\(i).txt") }

        cache.clear()

        let evicted = cache.runProactiveSweep()
        XCTAssertEqual(evicted, 0)
        XCTAssertEqual(cache.stats.entryCount, 0)
    }

    // ─── Unpin makes entry evictable ─────────────────────────────

    func testUnpinnedEntryBecomesEvictable() {
        let cache = makeCache(maxSizeBytes: 8000, proactiveSweepTarget: 50.0)
        let b = body(2000)
        // Pin item 0 at fetch time, then unpin after filling cache
        server.enqueue(b); _ = fetchOk(cache, "/unp0.txt", options: GetOptions(pinned: true))
        for i in 1..<5 { server.enqueue(b); _ = fetchOk(cache, "/unp\(i).txt") }

        cache.unpin(server.url("/unp0.txt"))

        cache.runProactiveSweep()

        XCTAssertLessThanOrEqual(cache.stats.totalSize, 4000)
    }

    // ─── Decay eviction policy works ─────────────────────────────

    func testDecayEvictionPolicyEvicts() {
        let cache = makeCache(
            maxSizeBytes: 8000,
            proactiveSweepTarget: 50.0,
            evictionPolicy: DecayEvictionPolicy()
        )
        let b = body(2000)
        for i in 0..<5 { server.enqueue(b); _ = fetchOk(cache, "/decay\(i).txt") }

        let evicted = cache.runProactiveSweep()
        XCTAssertGreaterThan(evicted, 0)
        XCTAssertLessThanOrEqual(cache.stats.totalSize, 4000)
    }

    // ─── LFU eviction policy works ───────────────────────────────

    func testLfuEvictionPolicyEvicts() {
        let cache = makeCache(
            maxSizeBytes: 8000,
            proactiveSweepTarget: 50.0,
            evictionPolicy: LFUEvictionPolicy()
        )
        let b = body(2000)
        for i in 0..<5 { server.enqueue(b); _ = fetchOk(cache, "/lfu\(i).txt") }

        let evicted = cache.runProactiveSweep()
        XCTAssertGreaterThan(evicted, 0)
    }

    // ─── Inline eviction keeps cache within maxSize ──────────────

    func testGetEvictsWhenOverBudget() {
        let maxSize: Int64 = 50 * 1024
        let cache = makeCache(maxSizeBytes: maxSize)
        let b = body(30 * 1024)
        for i in 0..<3 { server.enqueue(b); _ = fetchOk(cache, "/evict\(i).bin") }

        XCTAssertLessThanOrEqual(
            cache.stats.totalSize, maxSize,
            "Cache totalSize (\(cache.stats.totalSize)) should be <= maxSize (\(maxSize)) after inline eviction"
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
            defaultStrategy: .cacheFirst
        ))
    }

    override func tearDown() {
        server.stop()
        cache = nil
        try? FileManager.default.removeItem(atPath: basePath)
        super.tearDown()
    }

    func testKParallelGetsOnColdUrlShareOneFetchAndStore() {
        let k = 5
        // 200 ms hold on the single response — long enough for the K-1
        // follower callers to reach `fetchAndStore` and subscribe to the
        // leader's shared_future before the HTTP body arrives back on the
        // socket.
        server.enqueueHeld(body: "cold-fanin-payload", delay: 0.2)

        // Per-type counters, guarded with a serial queue (CacheEvent
        // callbacks can fire on arbitrary threads).
        let counterQueue = DispatchQueue(label: "cold-fanin-counters")
        var counts: [EventType: Int] = [:]
        var cancellables: [Cancellable] = []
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

        let group = DispatchGroup()
        var results: [CachedMedia?] = Array(repeating: nil, count: k)
        let resultsLock = NSLock()

        // Fire K parallel synchronous gets. `DispatchQueue.concurrentPerform`
        // blocks until all iterations complete.
        DispatchQueue.global().async(group: group) {
            DispatchQueue.concurrentPerform(iterations: k) { i in
                let r = self.cache.get(self.server.url("/cold-fanin.bin"))
                resultsLock.lock()
                results[i] = r
                resultsLock.unlock()
            }
        }
        group.wait()

        // Let the EventEmitter drain any in-flight callbacks queued after
        // the final get() returned.
        Thread.sleep(forTimeInterval: 0.3)

        let frozen = counterQueue.sync { counts }

        // All K callers should receive identical, non-empty bytes.
        let sizes = results.compactMap { $0?.sizeBytes }
        XCTAssertEqual(sizes.count, k, "every caller must receive a result")
        XCTAssertTrue(sizes.allSatisfy { $0 == sizes.first && $0 > 0 },
                      "all K callers must receive identically-sized bytes")

        // Work is deduped — exactly one HTTP request reached the server
        // even though K callers raced on the same cold URL.
        XCTAssertEqual(server.requestCount, 1,
                       "exactly 1 HTTP request should reach the server for K concurrent gets on the same cold URL")

        // Observability is per-caller for request-level events.
        XCTAssertEqual(frozen[.mediaRequested] ?? 0, k,
                       "mediaRequested must fire once per caller")
        XCTAssertEqual(frozen[.cacheMiss] ?? 0, k,
                       "cacheMiss must fire once per caller")
        XCTAssertEqual(frozen[.cacheHit] ?? 0, 0,
                       "no cacheHit expected — all K callers race on cold key")

        // Observability is per-work for download-lifecycle events.
        XCTAssertEqual(frozen[.downloadStarted] ?? 0, 1,
                       "exactly 1 downloadStarted (work is deduped)")
        XCTAssertEqual(frozen[.downloadCompleted] ?? 0, 1,
                       "exactly 1 downloadCompleted (work is deduped)")
        XCTAssertEqual(frozen[.cacheStored] ?? 0, 1,
                       "exactly 1 cacheStored (work is deduped)")
    }
}

// MARK: - GetOptions per-request shape — Bucket B5 parity anchors
//
// These tests are the Swift-side anchors for the cross-SDK config + per-request
// shape alignment closed in §C20-B5 (PRE_RELEASE_AUDIT.md). The pinned-survives
// case exists already as `MediaCacheEvictionTests.testPinnedEntrySurvivesEviction`
// — what's covered here is the *priority* field which had no E2E coverage in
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

    /// With `maxConcurrentDownloads = 1` the C++ download manager runs a
    /// single worker thread, so the priority queue's `top()` ordering is
    /// the only thing that decides which pending request runs next. We
    /// park the slot on a slow blocker, then enqueue three siblings at
    /// low → normal → high in inverse priority order so the assertion
    /// proves priority — not enqueue-order — drives completion.
    func testPriorityOrderingDrivesQueueOrder() {
        // 4 server-side responses: the blocker holds the wire for 1.0s,
        // the other three return immediately. The queue inside the C++
        // engine must therefore order them by `req.priority`.
        server.enqueue("blocker", delay: 1.0)
        server.enqueue("low")
        server.enqueue("normal")
        server.enqueue("high")

        let cache = MediaCache(config: CacheConfig(
            basePath: basePath,
            maxSizeBytes: 10 * 1024 * 1024,
            defaultStrategy: .cacheFirst,
            maxConcurrentDownloads: 1
        ))

        let group = DispatchGroup()
        let lock = NSLock()
        var order: [String] = []

        // Park slot 0 on the blocker first so the queue actually has
        // pending work for priority to act on. Use .normal so it doesn't
        // accidentally get bumped if a later .high request beats it to
        // the queue.
        group.enter()
        DispatchQueue.global().async {
            _ = cache.get(self.server.url("/blocker.txt"), options: GetOptions(priority: .normal))
            group.leave()
        }
        // Tiny yield so the worker actually picks up the blocker before
        // we enqueue the priority-ordered siblings.
        Thread.sleep(forTimeInterval: 0.05)

        // Submit in inverse priority order on purpose: enqueue order is
        // low → normal → high but completion order should reorder to
        // high → normal → low because of the C++ priority queue.
        for (path, prio, tag) in [
            ("/low.txt", DownloadPriority.low, "low"),
            ("/normal.txt", DownloadPriority.normal, "normal"),
            ("/high.txt", DownloadPriority.high, "high"),
        ] {
            group.enter()
            DispatchQueue.global().async {
                _ = cache.get(self.server.url(path), options: GetOptions(priority: prio))
                lock.lock()
                order.append(tag)
                lock.unlock()
                group.leave()
            }
        }

        // Must be > 1.0s blocker delay + 3 × instant responses, with
        // headroom for thread scheduling on slow CI hosts.
        let waitResult = group.wait(timeout: .now() + 10.0)
        XCTAssertEqual(waitResult, .success, "all 4 gets should complete within 10s")

        XCTAssertEqual(order, ["high", "normal", "low"],
                       "expected priority queue to reorder pending work to high → normal → low, got \(order)")
    }
}
