import XCTest
@testable import MediaCacheKit

/// Cross-SDK parity tests for ``MediaCache/put(_:data:options:)`` and the
/// `entry.requestDefaults` round-trip. Mirrors the matrix exercised by
/// the JS / Kotlin / Flutter / Capacitor / RN suites — every persistable
/// option set on `put()` must surface back through `getEntry(...)` and
/// drive the 3-tier resolver on later refetches.
final class MediaCachePutTests: XCTestCase {

    private var cache: MediaCache!
    private var basePath: String!

    override func setUp() {
        super.setUp()
        basePath = NSTemporaryDirectory() + "mc_put_\(ProcessInfo.processInfo.globallyUniqueString)"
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

    func testPutWithUrlStoresAndExposesEntry() throws {
        let url = "https://urlful.test/blob.bin"
        let bytes = Data("hello-put".utf8)
        let key = try cache.put(url, data: bytes)
        XCTAssertEqual(key, url)
        XCTAssertTrue(cache.has(key))
        let entry = cache.getEntry(for: key)
        XCTAssertNotNil(entry)
        XCTAssertEqual(entry?.totalSize, Int64(bytes.count))
        XCTAssertEqual(entry?.url, url)
        XCTAssertTrue(entry?.requestDefaults.refetchable == true)
    }

    func testPutWithoutUrlRequiresCacheKey() {
        XCTAssertThrowsError(try cache.put(nil, data: Data([1, 2, 3]))) { err in
            guard case MediaCachePutError.missingCacheKey = err else {
                XCTFail("expected missingCacheKey, got \(err)")
                return
            }
        }
    }

    func testPutWithoutUrlIsNonRefetchable() throws {
        let key = try cache.put(
            nil, data: Data("u".utf8),
            options: PutOptions(cacheKey: "https://urlless.test/k1")
        )
        XCTAssertEqual(key, "https://urlless.test/k1")
        let entry = cache.getEntry(for: key)
        XCTAssertEqual(entry?.url, "")
        XCTAssertEqual(entry?.requestDefaults.refetchable, false)
    }

    func testPutPersistsAllRequestDefaults() throws {
        let url = "https://urlful.test/withopts.bin"
        let key = try cache.put(
            url, data: Data("o".utf8),
            options: PutOptions(
                strategy: .staleWhileRevalidate,
                ignoreServerHeaders: true,
                tags: ["v1"],
                headers: ["Authorization": "Bearer x"],
                pinned: true,
                includeQueryString: false,
                priority: .low,
                credentials: "include",
                naming: "uuid"
            )
        )
        let entry = cache.getEntry(for: key)
        XCTAssertNotNil(entry)
        let rd = entry!.requestDefaults
        XCTAssertEqual(rd.strategy, .staleWhileRevalidate)
        XCTAssertEqual(rd.priority, .low)
        XCTAssertEqual(rd.ignoreServerHeaders, true)
        XCTAssertEqual(rd.includeQueryString, false)
        XCTAssertEqual(rd.credentials, "include")
        XCTAssertEqual(rd.naming, "uuid")
        XCTAssertEqual(rd.headers?["Authorization"], "Bearer x")
        XCTAssertTrue(rd.refetchable)
        XCTAssertTrue(entry!.pinned)
    }

    func testPutThenCacheOnlyGetServesBlob() throws {
        let key = "https://urlless.test/cache-only"
        let bytes = Data("cached-only".utf8)
        try cache.put(nil, data: bytes, options: PutOptions(cacheKey: key))
        let result = cache.get(key, options: GetOptions(strategy: .cacheOnly))
        XCTAssertNotNil(result)
        XCTAssertTrue(result!.fromCache)
        XCTAssertEqual(result!.sizeBytes, Int64(bytes.count))
    }

    func testPutReplacesPreviousBlobAndUpdatesDefaults() throws {
        let url = "https://urlful.test/replace.bin"
        try cache.put(url, data: Data("v1".utf8),
                      options: PutOptions(strategy: .cacheFirst, headers: ["X-Tag": "v1"]))
        try cache.put(url, data: Data("v2-bigger".utf8),
                      options: PutOptions(strategy: .networkOnly, headers: ["X-Tag": "v2"]))

        let entry = cache.getEntry(for: url)
        XCTAssertNotNil(entry)
        XCTAssertEqual(entry?.totalSize, Int64(Data("v2-bigger".utf8).count))
        XCTAssertEqual(entry?.requestDefaults.strategy, .networkOnly)
        XCTAssertEqual(entry?.requestDefaults.headers?["X-Tag"], "v2")
    }
}
