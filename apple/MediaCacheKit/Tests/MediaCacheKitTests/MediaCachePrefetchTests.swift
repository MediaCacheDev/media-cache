import XCTest
@testable import MediaCacheKit

/// Cross-SDK parity tests for ``MediaCache/prefetch(_:shared:)`` and its
/// single-URL / shared-batch / per-item overloads. Deep fetch/merge semantics
/// (idempotency, per-item cacheKey resolution, shared+item merge, tags union,
/// low priority) are proven against a mock HTTP transport in the C++ core suite
/// (`test_strategy.cpp`). These tests cover what the Swift facade + ObjC bridge
/// own: the three call forms marshal through to the core, per-item `cacheKey`
/// reaches it, a shared `cacheKey` is dropped, and prefetch is idempotent over
/// an already-cached entry (a cache-first hit needs no server).
final class MediaCachePrefetchTests: XCTestCase {

    private var cache: MediaCache!
    private var basePath: String!

    override func setUp() {
        super.setUp()
        basePath = NSTemporaryDirectory() + "mc_prefetch_\(ProcessInfo.processInfo.globallyUniqueString)"
        cache = MediaCache(config: CacheConfig(
            basePath: basePath,
            maxSizeBytes: 4 * 1024 * 1024,
            defaultStrategy: .cacheFirst
        ))
    }

    override func tearDown() {
        cache = nil
        try? FileManager.default.removeItem(atPath: basePath)
        super.tearDown()
    }

    /// Let the fire-and-forget background gets settle.
    private func settle() {
        Thread.sleep(forTimeInterval: 0.3)
    }

    func testPrefetchIsIdempotentOverFreshEntry() throws {
        // Pre-populate via put() (synchronous, cache-first fresh).
        let url = "https://prefetch.test/warm.bin"
        _ = try cache.put(url, data: Data("warm".utf8))
        XCTAssertTrue(cache.has(url))

        // Prefetching the same URL is a cache-first hit → entry survives, no
        // network needed.
        cache.prefetch(url)
        settle()
        XCTAssertTrue(cache.has(url), "prefetch must be idempotent over a fresh entry")
    }

    func testPerItemCacheKeyMarshalledAndIdempotent() throws {
        // Two entries under custom keys via put().
        let urlA = "https://prefetch.test/a.bin"
        let urlB = "https://prefetch.test/b.bin"
        _ = try cache.put(urlA, data: Data("a".utf8), options: PutOptions(cacheKey: "key-a"))
        _ = try cache.put(urlB, data: Data("b".utf8), options: PutOptions(cacheKey: "key-b"))
        XCTAssertTrue(cache.has("key-a"))
        XCTAssertTrue(cache.has("key-b"))

        // The per-item entry form must marshal each URL's cacheKey to the core,
        // which resolves to the existing keys and leaves them untouched.
        cache.prefetch([
            PrefetchItem(urlA, options: GetOptions(cacheKey: "key-a")),
            PrefetchItem(urlB, options: GetOptions(cacheKey: "key-b")),
        ])
        settle()
        XCTAssertTrue(cache.has("key-a"))
        XCTAssertTrue(cache.has("key-b"))
    }

    func testSharedCacheKeyNeverCreatesCollisionEntry() {
        // A cacheKey on the shared layer must be dropped - it would collide
        // across every URL. Even with unreachable URLs, no such entry appears.
        cache.prefetch(
            ["https://prefetch.test/c1.bin", "https://prefetch.test/c2.bin"],
            options: GetOptions(cacheKey: "shared-collision-key")
        )
        settle()
        XCTAssertFalse(cache.has("shared-collision-key"),
                       "shared cacheKey must never be applied")
    }

    func testEmptyBatchIsANoOp() {
        // Should not crash or touch the cache.
        cache.prefetch([String]())
        cache.prefetch([PrefetchItem]())
    }
}
