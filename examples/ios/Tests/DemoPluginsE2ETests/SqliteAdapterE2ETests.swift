// End-to-end tests for the EXAMPLE SQLite adapters in examples/ios.
//
// SQLite is NOT bundled in MediaCacheKit (design §11.4) - the "sqlite" storage +
// index backend ships only as the copy-paste example at
// `tester-plugins/sqlite_adapters_example.cpp`, compiled into the `DemoPlugins`
// SwiftPM target here alongside a fetched SQLite amalgamation (sqlite3.c). The
// example's `__attribute__((constructor))` registers the "sqlite" factories at
// dyld load, and `CacheConfig.indexAdapterType` / `storageAdapterType` select
// them - exactly how a downstream app would drop in its own backend.
//
// Sibling to DemoPluginsE2ETests / DemoEvictionPoliciesE2ETests: MediaCacheKit
// consumed purely as a SwiftPM package, the example compiled in from the shared
// tester-plugins/ source, counters asserted through the `mc_sqlite_example_*`
// bridge to prove persistence routed through THIS example (not a lib default).
//
// Requires `scripts/fetch_sqlite.sh` (repo root) to have populated the
// git-ignored amalgamation before `swift test`.

import XCTest
import DemoPlugins
import MediaCacheKit

final class SqliteAdapterE2ETests: XCTestCase {

    private var basePath: String!

    override func setUp() {
        super.setUp()
        mc_sqlite_example_reset_counters()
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
            strategy: .cacheFirst,
            storageAdapterType: storage,
            indexAdapterType: index
        ))
    }

    // MARK: - Sanity: example linked + "sqlite" factories registered

    func testSqliteExampleLibraryLoaded() {
        XCTAssertEqual(
            mc_sqlite_example_loaded(), 1,
            "DemoPlugins target is not linked or the amalgamation wasn't fetched; " +
            "__attribute__((constructor)) in sqlite_adapters_example.cpp did not run"
        )
    }

    // MARK: - Index surface routes through the example

    func testSqliteIndexRoundTripUsesExample() throws {
        let cache = makeCache(index: "sqlite")
        let url = "https://sqlite.test/blob.bin"
        let bytes = Data("sqlite-index-payload".utf8)

        let cacheKey = try cache.put(url, data: bytes)
        XCTAssertEqual(cacheKey, url)
        XCTAssertTrue(cache.has(cacheKey))

        let entry = cache.getEntry(for: cacheKey)
        XCTAssertNotNil(entry, "entry must be readable through the SQLite index")
        XCTAssertEqual(entry?.totalSize, Int64(bytes.count))

        // Proves the index was served by THIS example, not the filesystem default.
        XCTAssertGreaterThan(
            mc_sqlite_example_index_created_count(), 0,
            "indexAdapterType:\"sqlite\" must instantiate the example SqliteIndexAdapter")
        XCTAssertTrue(
            FileManager.default.fileExists(atPath: basePath + "/index.sqlite"),
            "the example index adapter roots its db at <basePath>/index.sqlite")
    }

    /// The SQLite index record must survive a cold reopen - the §9.6
    /// one-row-per-entry persistence path. (Byte-range coverage isn't re-served
    /// here: `put()` deliberately doesn't persist coverage; that's the
    /// `get()`/StrategyEngine path.)
    func testSqliteIndexPersistsAcrossReopen() throws {
        let url = "https://sqlite.test/persist.bin"
        let bytes = Data("survive-the-reopen".utf8)

        do {
            let cache = makeCache(index: "sqlite")
            try cache.put(url, data: bytes)
            // Drop the first instance so ~MediaCache flushes the index to disk.
        }

        let reopened = makeCache(index: "sqlite")
        let entry = try XCTUnwrap(reopened.getEntry(for: url),
                                  "the SQLite index must rehydrate the entry on cold start")
        XCTAssertEqual(entry.totalSize, Int64(bytes.count))
        XCTAssertEqual(entry.url, url)
        XCTAssertTrue(reopened.has(url))
    }

    // MARK: - Storage surface routes through the example

    func testSqliteStorageRoundTripUsesExample() async throws {
        let cache = makeCache(storage: "sqlite")
        let cacheKey = "local:sqlite/storage-only"
        let bytes = Data("bytes-in-a-blob-column".utf8)

        try cache.put(nil, data: bytes, options: PutOptions(cacheKey: cacheKey))
        let result = try await cache.get(cacheKey, options: GetOptions(strategy: .cacheOnly)).value
        XCTAssertNotNil(result, "bytes must round-trip through the SQLite storage adapter")
        XCTAssertTrue(result!.fromCache)
        XCTAssertEqual(result!.sizeBytes, Int64(bytes.count))

        // No file holds the bytes, so there is no path; data() reads them
        // through the adapter rather than from a plaintext copy on disk.
        XCTAssertEqual(result!.src, "")
        XCTAssertEqual(try result!.data(), bytes)
        XCTAssertFalse(FileManager.default.fileExists(atPath: basePath + "/data/.assembled"))

        XCTAssertGreaterThan(
            mc_sqlite_example_storage_created_count(), 0,
            "storageAdapterType:\"sqlite\" must instantiate the example SqliteStorageAdapter")
    }

    // MARK: - Both surfaces simultaneously

    func testSqliteForBothSurfaces() throws {
        let cache = makeCache(storage: "sqlite", index: "sqlite")
        let url = "https://sqlite.test/both.bin"
        let bytes = Data("both-surfaces".utf8)
        let cacheKey = try cache.put(url, data: bytes)
        XCTAssertEqual(cacheKey, url)
        XCTAssertEqual(cache.getEntry(for: cacheKey)?.totalSize, Int64(bytes.count))

        XCTAssertGreaterThan(mc_sqlite_example_index_created_count(), 0)
        XCTAssertGreaterThan(mc_sqlite_example_storage_created_count(), 0)
    }
}
