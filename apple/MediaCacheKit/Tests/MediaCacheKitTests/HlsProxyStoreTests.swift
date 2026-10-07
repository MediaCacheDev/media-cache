import XCTest
@testable import MediaCacheKit

/// Tests for the per-video ``VideoMemberStore`` registry on ``HlsProxyServer``.
/// The proxy is a shared singleton, so it maps a `vid` token (the master
/// playlist URL) → one store per video ("one cache entry per video"). Hermetic -
/// no network: the offline test pre-seeds the manifest member and relies on a
/// cache hit.
final class HlsProxyStoreTests: XCTestCase {

    private var cache: MediaCache!
    private var basePath: String!

    override func setUp() {
        super.setUp()
        basePath = NSTemporaryDirectory() + "mc_hlsproxy_\(ProcessInfo.processInfo.globallyUniqueString)"
        cache = MediaCache(config: CacheConfig(
            basePath: basePath,
            maxSizeBytes: 8 * 1024 * 1024,
            strategy: .cacheFirst
        ))
    }

    override func tearDown() {
        cache = nil
        try? FileManager.default.removeItem(atPath: basePath)
        super.tearDown()
    }

    func testAcquireStoreIsIdempotentPerVideoId() {
        let proxy = HlsProxyServer.acquire(cache: cache)
        defer { HlsProxyServer.release() }

        let vid = "https://cdn.example.com/v/master.m3u8"
        let s1 = proxy.acquireStore(videoId: vid) {
            VideoMemberStoreConfig(strategy: .cacheFirst, format: "hls")
        }
        let s2 = proxy.acquireStore(videoId: vid) {
            VideoMemberStoreConfig(strategy: .cacheFirst, format: "hls")
        }
        XCTAssertTrue(s1 === s2, "Same videoId must reuse one store")
        XCTAssertTrue(proxy.videoStore(forVideoId: vid) === s1)
    }

    func testDistinctVideoIdsGetDistinctStores() {
        let proxy = HlsProxyServer.acquire(cache: cache)
        defer { HlsProxyServer.release() }

        let a = proxy.acquireStore(videoId: "https://cdn/a/master.m3u8") {
            VideoMemberStoreConfig(strategy: .cacheFirst, format: "hls")
        }
        let b = proxy.acquireStore(videoId: "https://cdn/b/master.m3u8") {
            VideoMemberStoreConfig(strategy: .cacheFirst, format: "hls")
        }
        XCTAssertFalse(a === b)
    }

    func testStripSecretAcceptsOnlyTheExactSecret() {
        let secret = "0123456789abcdef0123456789abcdef"
        XCTAssertEqual(HlsProxyServer.stripSecret("/\(secret)/playlist", secret: secret), "/playlist")
        XCTAssertEqual(HlsProxyServer.stripSecret("/\(secret)/a/b", secret: secret), "/a/b")
        XCTAssertNil(HlsProxyServer.stripSecret("/playlist", secret: secret))
        XCTAssertNil(HlsProxyServer.stripSecret("/\(secret.dropLast())/playlist", secret: secret))
        XCTAssertNil(HlsProxyServer.stripSecret("/\(secret)x/playlist", secret: secret))
        XCTAssertNil(HlsProxyServer.stripSecret("\(secret)/playlist", secret: secret))
        XCTAssertNil(HlsProxyServer.stripSecret("", secret: secret))
    }

    /// A request that doesn't carry the per-instance secret is refused before
    /// routing, so another process on the device can't use the proxy.
    func testRequestsWithoutTheSecretAreRefused() async throws {
        let proxy = HlsProxyServer.acquire(cache: cache)
        defer { HlsProxyServer.release() }

        let base = try XCTUnwrap(URL(string: proxy.proxyBase))
        XCTAssertEqual(base.pathComponents.count, 2, "proxyBase carries one secret path segment")
        XCTAssertEqual(base.lastPathComponent.count, 32)

        let bare = try XCTUnwrap(URL(string: "http://127.0.0.1:\(proxy.port)/playlist"))
        let (_, bareResponse) = try await URLSession.shared.data(from: bare)
        XCTAssertEqual((bareResponse as? HTTPURLResponse)?.statusCode, 404)

        // With the secret the request is routed: /playlist without `url` is a 400.
        let routed = try XCTUnwrap(URL(string: "\(proxy.proxyBase)/playlist"))
        let (_, routedResponse) = try await URLSession.shared.data(from: routed)
        XCTAssertEqual((routedResponse as? HTTPURLResponse)?.statusCode, 400)
    }

    func testVideoStoreLookupReturnsNilForUnknownVid() {
        let proxy = HlsProxyServer.acquire(cache: cache)
        defer { HlsProxyServer.release() }
        XCTAssertNil(proxy.videoStore(forVideoId: "https://unknown/master.m3u8"))
    }

    /// Offline replay: a manifest cached as a member is served from the store
    /// without any network access (cache hit under `.cacheFirst`).
    func testStoreServesCachedManifestWithoutNetwork() throws {
        let proxy = HlsProxyServer.acquire(cache: cache)
        defer { HlsProxyServer.release() }

        let vid = "https://cdn.example.com/off/master.m3u8"
        let store = proxy.acquireStore(videoId: vid) {
            VideoMemberStoreConfig(strategy: .cacheFirst, format: "hls")
        }

        // First note establishes master + parent key, so the master manifest's
        // member id resolves to the canonical "manifest" slot.
        store.note(url: vid, isManifest: true)
        let manifest = Data("#EXTM3U\n#EXT-X-ENDLIST".utf8)
        store.write(url: vid, data: manifest, kind: .manifest)

        let served = try store.fetchThrough(url: vid, kind: .manifest)
        XCTAssertEqual(served, manifest)
    }
}
