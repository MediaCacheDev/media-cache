import XCTest
import CMediaCache
import CMediaCacheTestSupport

/// `mc_http_transport_urlsession` is the transport handle a C host - Flutter's
/// FFI path on iOS and macOS - passes as `mc_config_t.http`. The cache keeps
/// its own reference, so the host may release the handle straight away.
final class URLSessionTransportTests: XCTestCase {
    private var dir: URL!

    override func setUpWithError() throws {
        dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("mc-urlsession-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    }

    override func tearDownWithError() throws {
        try? FileManager.default.removeItem(at: dir)
    }

    func testCreatesACacheWithCookies() {
        XCTAssertEqual(mc_test_create_with_urlsession_transport(dir.path, 1), 1,
                       mc_test_last_error().map { String(cString: $0) } ?? "")
    }

    func testCreatesACacheWithoutCookies() {
        XCTAssertEqual(mc_test_create_with_urlsession_transport(dir.path, 0), 1,
                       mc_test_last_error().map { String(cString: $0) } ?? "")
    }
}
