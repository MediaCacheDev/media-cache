import XCTest
@testable import MediaCacheKit

/// The per-video options bundle a player view sends (Flutter, RN, Capacitor)
/// has to reach both the progressive request and the HLS member store, or a
/// video silently ignores the ttl / tags / pin / priority / retry / timeouts it
/// was given. Wire shape mirrors Kotlin `GetOptions.fromJsonString`.
final class PlayerOptionsTests: XCTestCase {

    private let bundle = """
        {"ttl":120,"ignoreServerHeaders":1,"tags":["a"],"pinned":true,"priority":0,
         "version":"v2","cacheKey":"video-1",
         "headerKeys":["Authorization"],"headerValues":["Bearer x"],
         "includeQueryString":false,
         "retryConfigJson":"{\\"transport\\":{\\"maxRetries\\":2}}",
         "timeouts":{"stallMs":45000},
         "videoEvictionMode":"chunk","chunkSizeBytes":1048576}
        """

    private func parse(_ json: String?) -> StreamingSessionOptions {
        MCKitCache.parseOptions(json, strategy: .cacheFirst, downloadMode: nil,
                                videoEvictionMode: nil, log: .silent)
    }

    func testBundleCarriesEveryRequestField() {
        let req = parse(bundle).request

        XCTAssertEqual(req.ttl, 120)
        XCTAssertTrue(req.ignoreServerHeaders)
        XCTAssertEqual(req.tags, ["a"])
        XCTAssertTrue(req.pinned)
        XCTAssertEqual(req.priority, .high)
        XCTAssertEqual(req.version, "v2")
        XCTAssertEqual(req.cacheKey, "video-1")
        XCTAssertEqual(req.headers, ["Authorization": "Bearer x"])
        XCTAssertEqual(req.includeQueryString, false)
        XCTAssertEqual(req.retry?.transport?.maxRetries, 2)
        XCTAssertEqual(req.timeouts?.stallMs, 45_000)
    }

    func testUnsetTtlAndMissingKeysStayDefault() {
        let req = parse(#"{"ttl":-1}"#).request

        XCTAssertNil(req.ttl)
        XCTAssertFalse(req.ignoreServerHeaders)
        XCTAssertTrue(req.tags.isEmpty)
        XCTAssertFalse(req.pinned)
        XCTAssertEqual(req.priority, .normal)
        XCTAssertNil(req.retry)
        XCTAssertNil(req.timeouts)
    }

    func testHlsMemberStoreGetsTheRequest() {
        let options = parse(bundle)
        let cfg = VideoMemberStoreConfig.forPlayer(request: options.request,
                                                   strategy: .cacheFirst,
                                                   format: "hls",
                                                   cacheKey: "video-1",
                                                   videoEvictionMode: options.videoEvictionMode,
                                                   chunkSizeBytes: options.chunkSizeBytes)

        XCTAssertEqual(cfg.ttl, 120)
        XCTAssertEqual(cfg.ignoreServerHeaders, true)
        XCTAssertEqual(cfg.tags, ["a"])
        XCTAssertTrue(cfg.pinned)
        XCTAssertEqual(cfg.priority, .high)
        XCTAssertEqual(cfg.version, "v2")
        XCTAssertEqual(cfg.headers, ["Authorization": "Bearer x"])
        XCTAssertFalse(cfg.includeQueryString)
        XCTAssertEqual(cfg.retry?.transport?.maxRetries, 2)
        XCTAssertEqual(cfg.timeouts?.stallMs, 45_000)
        XCTAssertEqual(cfg.videoEvictionMode, .chunk)
        XCTAssertEqual(cfg.chunkSizeBytes, 1_048_576)
    }

    func testRequestDefaultsInheritOnTheMemberStore() {
        let cfg = VideoMemberStoreConfig.forPlayer(request: GetOptions(),
                                                   strategy: .cacheFirst,
                                                   format: "hls",
                                                   cacheKey: nil,
                                                   videoEvictionMode: nil,
                                                   chunkSizeBytes: 0)

        XCTAssertNil(cfg.priority)
        XCTAssertNil(cfg.ignoreServerHeaders)
        XCTAssertNil(cfg.ttl)
        XCTAssertTrue(cfg.includeQueryString)
    }
}
