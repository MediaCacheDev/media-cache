import XCTest
import CMediaCache
import CMediaCacheTestSupport

/// `mc_create_with_urlsession` is the C constructor Flutter uses on iOS and
/// macOS. It used to copy the config field by field, and silently dropped every
/// field the copy did not name - adapters, layout, sync, negative caching,
/// plugins. It now differs from `mc_create` only in the transport.
final class URLSessionCreateTests: XCTestCase {
    private var dir: URL!

    override func setUpWithError() throws {
        dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("mc-urlsession-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    }

    override func tearDownWithError() throws {
        try? FileManager.default.removeItem(at: dir)
    }

    func testCreatesACache() {
        let cache = mc_test_create_with_urlsession(dir.path, nil)
        XCTAssertNotNil(cache)
        mc_destroy(cache)
    }

    func testReadsFieldsTheOldCopyDropped() {
        // An unknown index backend is rejected at construction, so naming one
        // shows the field was read. The old copy skipped it and built a cache
        // on the default backend.
        let cache = mc_test_create_with_urlsession(dir.path, "no-such-backend")
        let error = mc_test_last_error().map { String(cString: $0) } ?? ""
        XCTAssertNil(cache)
        XCTAssertTrue(error.contains("no-such-backend"), error)
        if let cache { mc_destroy(cache) }
    }
}
