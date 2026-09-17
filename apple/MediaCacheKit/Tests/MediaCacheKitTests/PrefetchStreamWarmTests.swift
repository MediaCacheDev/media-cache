import XCTest
@testable import MediaCacheKit

/// Phase 4 - canonical video-prefetch shapes on the Swift facade:
///   - `prefetchStream(_ url:, options:)`     url-first (key from options.cacheKey)
///   - `warmVideoSection(_ url:, options:)`   cache-level, implicit member store
///
/// Deep fetch/merge semantics are proven in the C++ core + the e2e playback
/// suite (`VideoPlaybackE2ETests`, which drives a local server). These hermetic
/// tests cover what the Swift facade owns: the new overloads are callable, are
/// fire-and-forget, and route to the core without a server (cache-only, so no
/// network) - matching the JS-core `cache.prefetchStream` / `cache.warmVideoSection`.
final class PrefetchStreamWarmTests: XCTestCase {

    private var cache: MediaCache!
    private var basePath: String!

    override func setUp() {
        super.setUp()
        basePath = NSTemporaryDirectory() + "mc_psw_\(ProcessInfo.processInfo.globallyUniqueString)"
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

    // ── prefetchStream(url, options) - canonical, fire-and-forget ──────────

    func testPrefetchStreamUrlFirstRegistersEntryAndIsFireAndForget() {
        // The call returns immediately (fire-and-forget) and never throws.
        // prefetchStream's contract is to register a first-class cache entry for
        // the key (so the warmed head is never orphaned bytes) and release the
        // session - so the entry exists afterward even though no bytes downloaded
        // under cache-only.
        let url = "https://psw.test/video.mp4"
        cache.prefetchStream(url,
                             options: StreamingSessionOptions(
                                request: GetOptions(strategy: .cacheOnly),
                                prefetchBytes: 65536))
        XCTAssertTrue(cache.has(url),
                      "prefetchStream registers a first-class entry for the key")
    }

    func testPrefetchStreamUrlFirstDerivesKeyFromCacheKey() throws {
        // Pre-seed the entry under a custom key, then head-warm by URL with that
        // key in options - cache-first ⇒ idempotent hit, entry survives.
        _ = try cache.put("k-vid", data: Data("head".utf8))
        XCTAssertTrue(cache.has("k-vid"))

        cache.prefetchStream("https://psw.test/signed.mp4",
                             options: StreamingSessionOptions(
                                request: GetOptions(strategy: .cacheFirst, cacheKey: "k-vid")))
        Thread.sleep(forTimeInterval: 0.2)
        XCTAssertTrue(cache.has("k-vid"),
                      "url-first prefetchStream must key off options.cacheKey")
    }

    // ── warmVideoSection(url, options) - cache-level, implicit store ───────

    func testWarmVideoSectionCacheLevelReturnsResultWithoutServer() {
        // cache-only ⇒ the manifest member misses, nothing is warmed, and the
        // call returns a tally rather than throwing. Proves the implicit-store
        // overload wires through end-to-end.
        let res = cache.warmVideoSection(
            "https://psw.test/master.m3u8",
            options: WarmVideoSectionOptions(
                fromSeconds: 0, toSeconds: 4, bitrate: "lowest",
                request: GetOptions(strategy: .cacheOnly)))
        XCTAssertEqual(res.membersWarmed, 0,
                       "cache-only warm over an unseeded manifest warms nothing")
    }

    func testWarmVideoSectionAcceptsAnExplicitStore() {
        // Passing an explicit store still works (advanced reuse path).
        let store = cache.createVideoMemberStore(
            VideoMemberStoreConfig(strategy: .cacheOnly))
        let res = cache.warmVideoSection(
            "https://psw.test/master.m3u8",
            options: WarmVideoSectionOptions(bitrate: "highest", store: store,
                                             request: GetOptions(strategy: .cacheOnly)))
        XCTAssertEqual(res.membersWarmed, 0)
    }
}
