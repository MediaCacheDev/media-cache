// End-to-end tests for the EXAMPLE "xor-fs" encrypting storage adapter in
// test-app-ios. The adapter ships only as the copy-paste example at
// `tester-plugins/xor_fs_adapter_example.cpp`, compiled into the `DemoPlugins`
// SwiftPM target here; `CacheConfig.storageAdapterType` selects it.
//
// What a downstream app relies on: the bytes on disk are sealed, the result
// has no file, and `data()` reads the plaintext back through the adapter.

import XCTest
import DemoPlugins
import MediaCacheKit

final class XorFsAdapterE2ETests: XCTestCase {

    private var basePath: String!

    override func setUp() {
        super.setUp()
        mc_xor_fs_example_reset_counters()
        basePath = NSTemporaryDirectory() + "mc_xor_fs_\(ProcessInfo.processInfo.globallyUniqueString)"
    }

    override func tearDown() {
        try? FileManager.default.removeItem(atPath: basePath)
        super.tearDown()
    }

    func testXorFsExampleLibraryLoaded() {
        XCTAssertEqual(
            mc_xor_fs_example_loaded(), 1,
            "DemoPlugins target is not linked; __attribute__((constructor)) in " +
            "xor_fs_adapter_example.cpp did not run")
    }

    func testStoredBytesAreSealedOnDiskAndReadBackPlain() async throws {
        let cache = MediaCache(config: CacheConfig(
            basePath: basePath,
            strategy: .cacheFirst,
            storageAdapterType: "xor-fs",
            storageAdapterConfig: ["key": "ios-e2e-key"]))
        let cacheKey = "local:xor-fs/secret"
        let plaintext = Data("sealed at rest, plain when read".utf8)

        try cache.put(nil, data: plaintext, options: PutOptions(cacheKey: cacheKey))
        let fetched = try await cache.get(cacheKey, options: GetOptions(strategy: .cacheOnly)).value
        let result = try XCTUnwrap(fetched, "bytes must round-trip through the xor-fs adapter")

        XCTAssertGreaterThan(
            mc_xor_fs_example_created_count(), 0,
            "storageAdapterType:\"xor-fs\" must instantiate the example adapter")
        XCTAssertTrue(result.fromCache)
        XCTAssertEqual(result.src, "", "a sealed file must never be handed out as the body")
        XCTAssertEqual(try result.data(), plaintext)

        let stored = storedFiles(under: basePath + "/data")
        XCTAssertTrue(stored.contains { $0.count == plaintext.count },
                      "the sealed body lives under <basePath>/data")
        XCTAssertFalse(stored.contains { $0 == plaintext }, "no plaintext copy on disk")
    }

    private func storedFiles(under dir: String) -> [Data] {
        let enumerator = FileManager.default.enumerator(
            at: URL(fileURLWithPath: dir), includingPropertiesForKeys: nil)
        return (enumerator?.compactMap { $0 as? URL } ?? []).compactMap { try? Data(contentsOf: $0) }
    }
}
