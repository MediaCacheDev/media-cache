import XCTest
@testable import MediaCacheKit

/// Lock-protected counter usable from `@Sendable` resolver closures.
private final class AtomicCounter: @unchecked Sendable {
    private let lock = NSLock()
    private var _value = 0
    var value: Int { lock.lock(); defer { lock.unlock() }; return _value }
    @discardableResult func increment() -> Int {
        lock.lock(); defer { lock.unlock() }; _value += 1; return _value
    }
}

/// Cross-SDK parity tests for the composite-entry / per-video member surface
/// (`cache.composite(parent)`, `cache.createVideoMemberStore`, byte-range
/// `get`/`readRange`). Mirrors the C-API suite in
/// `libmediacache/tests/test_video_member_capi.cpp`. Hermetic - no network.
final class CompositeAndVideoMemberTests: XCTestCase {

    private var cache: MediaCache!
    private var basePath: String!

    override func setUp() {
        super.setUp()
        basePath = NSTemporaryDirectory() + "mc_composite_\(ProcessInfo.processInfo.globallyUniqueString)"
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

    // MARK: - Composite members

    func testCompositeMemberWriteReadHasRoundtrip() {
        let parent = "https://cdn.example.com/video/master.m3u8"
        let entry = cache.composite(parent)
        let seg0 = Data("segment-zero-bytes".utf8)
        let seg1 = Data("segment-one-bytes-longer".utf8)

        entry.write(memberId: "seg0", data: seg0)
        entry.write(memberId: "seg1", data: seg1)

        XCTAssertTrue(entry.has(memberId: "seg0"))
        XCTAssertTrue(entry.has(memberId: "seg1"))
        XCTAssertFalse(entry.has(memberId: "seg2"))

        XCTAssertEqual(entry.read(memberId: "seg0"), seg0)
        XCTAssertEqual(entry.read(memberId: "seg1"), seg1)
        XCTAssertNil(entry.read(memberId: "seg2"))
    }

    func testCompositeListAndEvict() {
        let parent = "https://cdn.example.com/v2/master.m3u8"
        let entry = cache.composite(parent)
        entry.write(memberId: "a", data: Data("aaaa".utf8))
        entry.write(memberId: "b", data: Data("bbbbbb".utf8))

        let members = entry.list()
        XCTAssertEqual(Set(members.map(\.id)), ["a", "b"])
        XCTAssertTrue(members.allSatisfy { $0.present })
        XCTAssertEqual(members.first(where: { $0.id == "b" })?.length, 6)

        entry.evict(memberId: "a")
        XCTAssertFalse(entry.has(memberId: "a"))
        XCTAssertTrue(entry.has(memberId: "b"))
    }

    func testByteRangeMemberIdConvention() {
        let url = "https://cdn.example.com/movie.mp4"
        let id = CompositeEntry.byteRangeMemberId(forUrl: url, fromBytes: 0, toBytes: 1024)
        XCTAssertEqual(id, "\(url)#0-1024")
    }

    // MARK: - VideoMemberStore

    func testVideoMemberStoreNoteAndWriteReadRoundtrip() {
        let store = cache.createVideoMemberStore(
            VideoMemberStoreConfig(strategy: .cacheFirst)
        )
        let master = "https://cdn.example.com/hls/master.m3u8"
        let segment = "https://cdn.example.com/hls/seg_00001.ts"

        store.note(url: master, isManifest: true)
        XCTAssertFalse(store.parentCacheKey.isEmpty)

        let bytes = Data(repeating: 0xAB, count: 4096)
        store.write(url: segment, data: bytes, kind: .segment)

        XCTAssertEqual(store.read(url: segment), bytes)
        XCTAssertNil(store.read(url: "https://cdn.example.com/hls/seg_99999.ts"))
    }

    /// A parent TTL of 0 means "expire immediately" - the entry is written, but
    /// already stale, so the next read revalidates the manifest. Both the Swift
    /// `ttl ?? -1` lowering and the C++ side have to keep 0 distinct from
    /// absent for that to hold; folding them together cached the video forever.
    func testParentTtlZeroExpiresImmediately() {
        let store = cache.createVideoMemberStore(
            VideoMemberStoreConfig(cacheKey: "zero-ttl-video", ttl: 0)
        )
        store.note(url: "https://cdn.example.com/hls/master.m3u8", isManifest: true)
        store.write(url: "https://cdn.example.com/hls/seg_00001.ts",
                    data: Data(repeating: 0xAB, count: 64), kind: .segment)

        let entry = cache.getEntry(for: "zero-ttl-video")
        XCTAssertNotNil(entry)
        XCTAssertNotNil(entry?.expiresAt, "0 must not read as 'never expires'")
        XCTAssertLessThanOrEqual(entry!.expiresAt!, Date())
    }

    func testParentTtlUnsetLeavesNoExpiry() {
        let store = cache.createVideoMemberStore(
            VideoMemberStoreConfig(cacheKey: "unset-ttl-video")
        )
        store.note(url: "https://cdn.example.com/hls/master.m3u8", isManifest: true)
        store.write(url: "https://cdn.example.com/hls/seg_00001.ts",
                    data: Data(repeating: 0xAB, count: 64), kind: .segment)

        XCTAssertNil(cache.getEntry(for: "unset-ttl-video")?.expiresAt)
    }

    func testExplicitCacheKeyOverridesUrlDerivedParent() {
        let store = cache.createVideoMemberStore(
            VideoMemberStoreConfig(cacheKey: "my-video-id")
        )
        store.note(url: "https://cdn.example.com/hls/master.m3u8?token=abc",
                   isManifest: true)
        // Parent key is the explicit cacheKey, not normalizeUrl(master).
        XCTAssertEqual(store.parentCacheKey, "my-video-id")
        // URLs are still used for member ids (master → "manifest").
        XCTAssertEqual(store.memberId(forUrl: "https://cdn.example.com/hls/master.m3u8?token=abc"),
                       "manifest")
    }

    func testExplicitCacheKeyGroupsDistinctManifestUrls() {
        // Two stores over DIFFERENT manifest URLs sharing one cacheKey resolve to
        // the same composite parent, so a segment written via URL A reads via B.
        let cfg = VideoMemberStoreConfig(cacheKey: "shared-key")
        let seg = "https://cdn.example.com/hls/seg_00001.ts"
        let bytes = Data(repeating: 0x7E, count: 2048)

        let a = cache.createVideoMemberStore(cfg)
        a.note(url: "https://cdn.example.com/hls/master.m3u8", isManifest: true)
        a.write(url: seg, data: bytes, kind: .segment)
        XCTAssertEqual(a.parentCacheKey, "shared-key")

        let b = cache.createVideoMemberStore(cfg)
        b.note(url: "https://cdn.example.com/hls/master.m3u8?token=other",
               isManifest: true)
        XCTAssertEqual(b.parentCacheKey, "shared-key")
        XCTAssertEqual(b.read(url: seg), bytes)
    }

    func testVideoMemberIdSchemeMatchesComposite() {
        let store = cache.createVideoMemberStore()
        let master = "https://cdn.example.com/x/master.m3u8"
        store.note(url: master, isManifest: true)

        // Master manifest collapses to the canonical "manifest" id.
        XCTAssertEqual(store.memberId(forUrl: master), "manifest")
    }

    func testSignUrlReusesUntilExpiryThenForceRefreshes() {
        let calls = AtomicCounter()
        // Far-future expiry (epoch ms) so the first result is reused.
        let expiresAt = Int64(Date().timeIntervalSince1970 * 1000) + 600_000
        let store = cache.createVideoMemberStore(
            VideoMemberStoreConfig(resolveSignedUrl: { cacheKey in
                let n = calls.increment()
                return SignedUrlResult(url: "\(cacheKey)?sig=\(n)", expiresAt: expiresAt)
            })
        )
        let url = "https://s3.example.com/hls/seg_1.ts"

        let first = store.signUrl(url)
        let second = store.signUrl(url)
        XCTAssertEqual(first, second, "unexpired signed URL must be reused")
        XCTAssertEqual(calls.value, 1, "resolver must be called once while valid")

        let refreshed = store.signUrl(url, forceRefresh: true)
        XCTAssertNotEqual(first, refreshed, "forceRefresh must re-resolve")
        XCTAssertEqual(calls.value, 2)
    }

    func testSignUrlWithoutResolverReturnsUrlUnchanged() {
        let store = cache.createVideoMemberStore()
        let url = "https://cdn.example.com/public/seg_1.ts"
        XCTAssertEqual(store.signUrl(url), url)
    }

    func testFetchThroughCacheOnlyMissThrows() {
        let store = cache.createVideoMemberStore(
            VideoMemberStoreConfig(strategy: .cacheOnly)
        )
        store.note(url: "https://cdn.example.com/co/master.m3u8", isManifest: true)
        XCTAssertThrowsError(
            try store.fetchThrough(url: "https://cdn.example.com/co/seg_1.ts")
        ) { error in
            guard case VideoMemberError.http = error else {
                return XCTFail("expected VideoMemberError.http, got \(error)")
            }
        }
    }
}
