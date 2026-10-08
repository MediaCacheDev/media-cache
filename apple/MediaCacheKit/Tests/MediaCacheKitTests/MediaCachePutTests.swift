import XCTest
@testable import MediaCacheKit

/// Cross-SDK parity tests for ``MediaCache/put(_:data:options:)`` and the
/// `entry.requestDefaults` round-trip. Mirrors the matrix exercised by
/// the JS / Kotlin / Flutter / Capacitor / RN suites - every persistable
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
            strategy: .cacheFirst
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
        let cacheKey = try cache.put(url, data: bytes)
        XCTAssertEqual(cacheKey, url)
        XCTAssertTrue(cache.has(cacheKey))
        let entry = cache.getEntry(for: cacheKey)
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
        let cacheKey = try cache.put(
            nil, data: Data("u".utf8),
            options: PutOptions(cacheKey: "https://urlless.test/k1")
        )
        XCTAssertEqual(cacheKey, "https://urlless.test/k1")
        let entry = cache.getEntry(for: cacheKey)
        XCTAssertEqual(entry?.url, "")
        XCTAssertEqual(entry?.requestDefaults.refetchable, false)
    }

    func testPutPersistsAllRequestDefaults() throws {
        let url = "https://urlful.test/withopts.bin"
        let cacheKey = try cache.put(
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
        let entry = cache.getEntry(for: cacheKey)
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

    func testPutThenCacheOnlyGetServesBlob() async throws {
        let cacheKey = "https://urlless.test/cache-only"
        let bytes = Data("cached-only".utf8)
        try cache.put(nil, data: bytes, options: PutOptions(cacheKey: cacheKey))
        let result = try await cache.get(cacheKey, options: GetOptions(strategy: .cacheOnly)).value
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

    // MARK: - putFromPath (file-install) ─────────────────────────────────
    //
    // Same option-persistence + key-resolution semantics as `put`, but the
    // bytes never enter user space - the bridge either renames or copies
    // the source file directly into the cache's storage tree.

    /// Sources live OUTSIDE the cache base path so the C++ guard
    /// (rejects sources inside the cache tree) doesn't trip.
    private func makeSourceFile(named name: String, contents: String) throws -> String {
        let dir = NSTemporaryDirectory() + "mc_put_src_\(ProcessInfo.processInfo.globallyUniqueString)"
        try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
        let path = (dir as NSString).appendingPathComponent(name)
        try contents.data(using: .utf8)!.write(to: URL(fileURLWithPath: path))
        return path
    }

    func testPutFromPathCopyModeStoresAndLeavesSourceInPlace() throws {
        let src = try makeSourceFile(named: "src.bin", contents: "file-payload-bytes")
        defer { try? FileManager.default.removeItem(atPath: src) }
        let url = "https://urlful.test/file-copy.bin"

        let cacheKey = try cache.put(url, filePath: src, move: false)
        XCTAssertEqual(cacheKey, url)
        XCTAssertTrue(FileManager.default.fileExists(atPath: src),
                      "copy must not unlink the source")

        let entry = cache.getEntry(for: cacheKey)
        XCTAssertEqual(entry?.totalSize, 18)
        XCTAssertEqual(entry?.filename, (src as NSString).lastPathComponent)
        XCTAssertTrue(entry?.requestDefaults.refetchable == true)
    }

    func testPutFromPathMoveModeUnlinksSource() throws {
        let src = try makeSourceFile(named: "moveme.bin", contents: "move-payload")
        let url = "https://urlful.test/file-move.bin"

        let cacheKey = try cache.put(url, filePath: src, move: true)
        XCTAssertEqual(cacheKey, url)
        XCTAssertFalse(FileManager.default.fileExists(atPath: src),
                       "move must unlink the source after install")

        let entry = cache.getEntry(for: cacheKey)
        XCTAssertEqual(entry?.totalSize, 12)
    }

    func testPutFromPathFilenameOverrideWinsOverBasename() throws {
        let src = try makeSourceFile(named: "from.bin", contents: "xy")
        defer { try? FileManager.default.removeItem(atPath: src) }
        let url = "https://urlful.test/named.bin"

        let cacheKey = try cache.put(url, filePath: src, move: false,
                                options: PutOptions(filename: "renamed.dat"))
        XCTAssertEqual(cacheKey, url)
        let entry = cache.getEntry(for: cacheKey)
        XCTAssertEqual(entry?.filename, "renamed.dat")
    }

    func testPutFromPathMissingSourceThrows() {
        XCTAssertThrowsError(
            try cache.put("https://urlful.test/missing.bin",
                          filePath: "/private/var/tmp/this-does-not-exist-xyz.bin")
        ) { err in
            guard case MediaCachePutError.nativePutFailed = err else {
                XCTFail("expected nativePutFailed, got \(err)")
                return
            }
        }
    }

    func testPutFromPathUrlLessRequiresCacheKey() throws {
        let src = try makeSourceFile(named: "src.bin", contents: "p")
        defer { try? FileManager.default.removeItem(atPath: src) }
        XCTAssertThrowsError(try cache.put(nil, filePath: src)) { err in
            guard case MediaCachePutError.missingCacheKey = err else {
                XCTFail("expected missingCacheKey, got \(err)")
                return
            }
        }
    }

    func testPutFromPathUrlLessWithCacheKeyServesFromCache() async throws {
        let src = try makeSourceFile(named: "src.bin", contents: "local-asset-bytes")
        let cacheKey = try cache.put(nil, filePath: src, move: true,
                                options: PutOptions(cacheKey: "local:asset/42"))
        XCTAssertEqual(cacheKey, "local:asset/42")
        let result = try await cache.get(cacheKey, options: GetOptions(strategy: .cacheOnly)).value
        XCTAssertNotNil(result)
        XCTAssertTrue(result!.fromCache)
        XCTAssertEqual(result!.sizeBytes, 17)
    }
}
