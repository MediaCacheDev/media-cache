import XCTest
@testable import MediaCacheKit

/// End-to-end coverage for the bundled SQLite backends (design §11.4) wired
/// through `CacheConfig.indexAdapterType` / `storageAdapterType`. Proves the
/// `"sqlite"` factory is compiled in (MEDIACACHE_WITH_SQLITE) and registered on
/// the iOS source build, that put/get round-trips through it, and that the index
/// survives a cold reopen — the §9.6 "one row per entry" persistence path.
final class SqliteAdapterTests: XCTestCase {

    private var basePath: String!

    override func setUp() {
        super.setUp()
        basePath = NSTemporaryDirectory() + "mc_sqlite_\(ProcessInfo.processInfo.globallyUniqueString)"
    }

    override func tearDown() {
        try? FileManager.default.removeItem(atPath: basePath)
        super.tearDown()
    }

    private func makeCache(storage: String? = nil, index: String? = nil) -> MediaCache {
        MediaCache(config: CacheConfig(
            basePath: basePath,
            maxSizeBytes: 4 * 1024 * 1024,
            defaultStrategy: .cacheFirst,
            storageAdapterType: storage,
            indexAdapterType: index
        ))
    }

    func testSqliteIndexRoundTrip() throws {
        let cache = makeCache(index: "sqlite")
        let url = "https://sqlite.test/blob.bin"
        let bytes = Data("sqlite-index-payload".utf8)

        let key = try cache.put(url, data: bytes)
        XCTAssertEqual(key, url)
        XCTAssertTrue(cache.has(key))

        let entry = cache.getEntry(for: key)
        XCTAssertNotNil(entry, "entry must be readable through the SQLite index")
        XCTAssertEqual(entry?.totalSize, Int64(bytes.count))

        // The bundled factory roots its db at <basePath>/index.sqlite.
        XCTAssertTrue(
            FileManager.default.fileExists(atPath: basePath + "/index.sqlite"),
            "the SQLite index adapter must persist its db under basePath")
    }

    /// The SQLite index record must survive a cold reopen. We assert on the
    /// rehydrated entry metadata (the §9.6 one-row-per-entry persistence path);
    /// byte-range coverage isn't re-served here because `put()` deliberately
    /// doesn't persist coverage (that's the `get()`/StrategyEngine path).
    func testSqliteIndexPersistsAcrossReopen() throws {
        let url = "https://sqlite.test/persist.bin"
        let bytes = Data("survive-the-reopen".utf8)

        do {
            let cache = makeCache(index: "sqlite")
            try cache.put(url, data: bytes)
            // Drop the first instance so ~MediaCache flushes the index to disk.
        }

        // Cold reopen on the same basePath + same backend.
        let reopened = makeCache(index: "sqlite")
        let entry = try XCTUnwrap(reopened.getEntry(for: url),
                                  "the SQLite index must rehydrate the entry on cold start")
        XCTAssertEqual(entry.totalSize, Int64(bytes.count))
        XCTAssertEqual(entry.url, url)
        XCTAssertTrue(reopened.has(url))
    }

    func testSqliteStorageRoundTrip() async throws {
        let cache = makeCache(storage: "sqlite")
        let key = "local:sqlite/storage-only"
        let bytes = Data("bytes-in-a-blob-column".utf8)

        try cache.put(nil, data: bytes, options: PutOptions(cacheKey: key))
        let result = try await cache.get(key, options: GetOptions(strategy: .cacheOnly)).value
        XCTAssertNotNil(result, "bytes must round-trip through the SQLite storage adapter")
        XCTAssertTrue(result!.fromCache)
        XCTAssertEqual(result!.sizeBytes, Int64(bytes.count))
    }

    func testSqliteForBothSurfaces() throws {
        let cache = makeCache(storage: "sqlite", index: "sqlite")
        let url = "https://sqlite.test/both.bin"
        let bytes = Data("both-surfaces".utf8)
        let key = try cache.put(url, data: bytes)
        XCTAssertEqual(key, url)
        XCTAssertEqual(cache.getEntry(for: key)?.totalSize, Int64(bytes.count))
    }
}
