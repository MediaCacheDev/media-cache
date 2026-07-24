import XCTest
@testable import MediaCacheKit

final class HlsPlaylistRewriterTests: XCTestCase {

    let proxyBase = "http://127.0.0.1:8765"

    // MARK: - Master playlist rewriting

    func testMasterPlaylistVariantURIsAreRewritten() {
        let master = """
        #EXTM3U
        #EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360
        360p/playlist.m3u8
        #EXT-X-STREAM-INF:BANDWIDTH=1400000,RESOLUTION=1280x720
        720p/playlist.m3u8
        """
        let base = URL(string: "https://cdn.example.com/live/master.m3u8")!
        let result = HlsPlaylistRewriter.rewrite(master, baseURL: base, proxyBase: proxyBase)

        XCTAssertTrue(result.contains("http://127.0.0.1:8765/playlist?url="))
        XCTAssertTrue(result.contains("360p/playlist.m3u8"))
        XCTAssertTrue(result.contains("720p/playlist.m3u8"))
        XCTAssertFalse(result.contains("\nhttps://cdn.example.com"))

        let lines = result.components(separatedBy: "\n")
        let variantLines = lines.filter { $0.hasPrefix("http://127.0.0.1:8765/playlist") }
        XCTAssertEqual(variantLines.count, 2)
    }

    func testMasterPlaylistWithAbsoluteURLs() {
        let master = """
        #EXTM3U
        #EXT-X-STREAM-INF:BANDWIDTH=800000
        https://cdn2.example.com/360p/playlist.m3u8
        """
        let base = URL(string: "https://cdn.example.com/live/master.m3u8")!
        let result = HlsPlaylistRewriter.rewrite(master, baseURL: base, proxyBase: proxyBase)

        XCTAssertTrue(result.contains("http://127.0.0.1:8765/playlist?url="))
        XCTAssertTrue(result.contains("cdn2.example.com"))
    }

    func testIFrameStreamInfURIRewrite() {
        let master = """
        #EXTM3U
        #EXT-X-I-FRAME-STREAM-INF:BANDWIDTH=100000,URI="iframe.m3u8"
        """
        let base = URL(string: "https://cdn.example.com/live/master.m3u8")!
        let result = HlsPlaylistRewriter.rewrite(master, baseURL: base, proxyBase: proxyBase)

        XCTAssertTrue(result.contains("URI=\"http://127.0.0.1:8765/playlist"))
        XCTAssertTrue(result.contains("iframe.m3u8"))
    }

    // MARK: - Media playlist rewriting

    func testMediaPlaylistSegmentsAreRewritten() {
        let media = """
        #EXTM3U
        #EXT-X-TARGETDURATION:10
        #EXT-X-VERSION:3
        #EXT-X-MEDIA-SEQUENCE:0
        #EXTINF:10.0,
        segment0.ts
        #EXTINF:10.0,
        segment1.ts
        #EXTINF:8.5,
        segment2.ts
        #EXT-X-ENDLIST
        """
        let base = URL(string: "https://cdn.example.com/live/360p/playlist.m3u8")!
        let result = HlsPlaylistRewriter.rewrite(media, baseURL: base, proxyBase: proxyBase)

        let lines = result.components(separatedBy: "\n")
        let segmentLines = lines.filter { $0.hasPrefix("http://127.0.0.1:8765/segment") }
        XCTAssertEqual(segmentLines.count, 3)

        XCTAssertTrue(result.contains("segment0.ts"))
        XCTAssertTrue(result.contains("segment1.ts"))
        XCTAssertTrue(result.contains("segment2.ts"))

        XCTAssertTrue(result.contains("#EXTINF:10.0,"))
        XCTAssertTrue(result.contains("#EXT-X-ENDLIST"))
    }

    func testByteRangeSegmentsAreRewritten() {
        let media = """
        #EXTM3U
        #EXT-X-TARGETDURATION:10
        #EXTINF:10.0,
        #EXT-X-BYTERANGE:1000@0
        segment.ts
        #EXTINF:10.0,
        #EXT-X-BYTERANGE:1000@1000
        segment.ts
        """
        let base = URL(string: "https://cdn.example.com/vod/playlist.m3u8")!
        let result = HlsPlaylistRewriter.rewrite(media, baseURL: base, proxyBase: proxyBase)

        let lines = result.components(separatedBy: "\n")
        let segmentLines = lines.filter { $0.hasPrefix("http://127.0.0.1:8765/segment") }
        XCTAssertEqual(segmentLines.count, 2)
    }

    // MARK: - EXT-X-KEY rewriting

    func testEncryptionKeyURIIsRewritten() {
        let media = """
        #EXTM3U
        #EXT-X-KEY:METHOD=AES-128,URI="https://keys.example.com/key1.key",IV=0x1234
        #EXTINF:10.0,
        segment0.ts
        """
        let base = URL(string: "https://cdn.example.com/live/playlist.m3u8")!
        let result = HlsPlaylistRewriter.rewrite(media, baseURL: base, proxyBase: proxyBase)

        XCTAssertTrue(result.contains("URI=\"http://127.0.0.1:8765/key"))
        XCTAssertTrue(result.contains("keys.example.com"))
        XCTAssertTrue(result.contains("METHOD=AES-128"))
        XCTAssertTrue(result.contains("IV=0x1234"))
    }

    func testRelativeKeyURIIsResolved() {
        let media = """
        #EXTM3U
        #EXT-X-KEY:METHOD=AES-128,URI="../keys/key1.key"
        #EXTINF:10.0,
        segment0.ts
        """
        let base = URL(string: "https://cdn.example.com/live/360p/playlist.m3u8")!
        let result = HlsPlaylistRewriter.rewrite(media, baseURL: base, proxyBase: proxyBase)

        XCTAssertTrue(result.contains("URI=\"http://127.0.0.1:8765/key"))
        XCTAssertTrue(result.contains("keys/key1.key"))
    }

    func testSessionKeyIsRewritten() {
        let master = """
        #EXTM3U
        #EXT-X-SESSION-KEY:METHOD=AES-128,URI="https://keys.example.com/session.key"
        #EXT-X-STREAM-INF:BANDWIDTH=800000
        360p.m3u8
        """
        let base = URL(string: "https://cdn.example.com/live/master.m3u8")!
        let result = HlsPlaylistRewriter.rewrite(master, baseURL: base, proxyBase: proxyBase)

        XCTAssertTrue(result.contains("URI=\"http://127.0.0.1:8765/key"))
    }

    // MARK: - EXT-X-MAP rewriting

    func testMapInitSegmentURIIsRewritten() {
        let media = """
        #EXTM3U
        #EXT-X-MAP:URI="init.mp4"
        #EXTINF:10.0,
        segment0.m4s
        """
        let base = URL(string: "https://cdn.example.com/live/playlist.m3u8")!
        let result = HlsPlaylistRewriter.rewrite(media, baseURL: base, proxyBase: proxyBase)

        XCTAssertTrue(result.contains("URI=\"http://127.0.0.1:8765/segment"))
        XCTAssertTrue(result.contains("init.mp4"))
    }

    // MARK: - Relative URI resolution

    func testRelativeURIResolution() {
        let base = URL(string: "https://cdn.example.com/live/stream/playlist.m3u8")!

        let resolved = HlsPlaylistRewriter.resolveURI("segment0.ts", against: base)
        XCTAssertEqual(resolved, "https://cdn.example.com/live/stream/segment0.ts")

        let parentResolved = HlsPlaylistRewriter.resolveURI("../other/seg.ts", against: base)
        XCTAssertTrue(parentResolved.contains("live/other/seg.ts"))
    }

    func testAbsoluteURIPassthrough() {
        let base = URL(string: "https://cdn.example.com/live/playlist.m3u8")!
        let resolved = HlsPlaylistRewriter.resolveURI("https://other.cdn.com/seg.ts", against: base)
        XCTAssertEqual(resolved, "https://other.cdn.com/seg.ts")
    }

    // MARK: - Non-URI lines pass through

    func testNonURILinesAreUnchanged() {
        let media = """
        #EXTM3U
        #EXT-X-TARGETDURATION:10
        #EXT-X-VERSION:3
        #EXT-X-MEDIA-SEQUENCE:42
        #EXT-X-PLAYLIST-TYPE:VOD
        #EXTINF:10.0, some title
        segment0.ts
        #EXT-X-ENDLIST
        """
        let base = URL(string: "https://cdn.example.com/vod/playlist.m3u8")!
        let result = HlsPlaylistRewriter.rewrite(media, baseURL: base, proxyBase: proxyBase)

        XCTAssertTrue(result.contains("#EXTM3U"))
        XCTAssertTrue(result.contains("#EXT-X-TARGETDURATION:10"))
        XCTAssertTrue(result.contains("#EXT-X-VERSION:3"))
        XCTAssertTrue(result.contains("#EXT-X-MEDIA-SEQUENCE:42"))
        XCTAssertTrue(result.contains("#EXT-X-PLAYLIST-TYPE:VOD"))
        XCTAssertTrue(result.contains("#EXT-X-ENDLIST"))
    }

    func testEmptyLinesPreserved() {
        let media = """
        #EXTM3U

        #EXT-X-TARGETDURATION:10

        #EXTINF:10.0,
        segment0.ts

        #EXT-X-ENDLIST
        """
        let base = URL(string: "https://cdn.example.com/vod/playlist.m3u8")!
        let result = HlsPlaylistRewriter.rewrite(media, baseURL: base, proxyBase: proxyBase)

        let emptyLines = result.components(separatedBy: "\n").filter { $0.isEmpty }
        XCTAssertGreaterThanOrEqual(emptyLines.count, 3)
    }

    // MARK: - Content type mapping

    func testContentTypeMapping() {
        XCTAssertEqual(HlsContentType.from(urlString: "segment.ts"), "video/MP2T")
        XCTAssertEqual(HlsContentType.from(urlString: "init.m4s"), "video/iso.segment")
        XCTAssertEqual(HlsContentType.from(urlString: "video.mp4"), "video/mp4")
        XCTAssertEqual(HlsContentType.from(urlString: "audio.aac"), "audio/aac")
        XCTAssertEqual(HlsContentType.from(urlString: "playlist.m3u8"), "application/vnd.apple.mpegurl")
        XCTAssertEqual(HlsContentType.from(urlString: "subs.vtt"), "text/vtt")
        XCTAssertEqual(HlsContentType.from(urlString: "unknown.bin"), "application/octet-stream")
    }

    // MARK: - Edge cases

    func testPlaylistWithNoSegments() {
        let media = """
        #EXTM3U
        #EXT-X-TARGETDURATION:10
        #EXT-X-ENDLIST
        """
        let base = URL(string: "https://cdn.example.com/vod/playlist.m3u8")!
        let result = HlsPlaylistRewriter.rewrite(media, baseURL: base, proxyBase: proxyBase)
        XCTAssertFalse(result.contains("127.0.0.1"))
    }

    func testMixedAbsoluteAndRelativeSegments() {
        let media = """
        #EXTM3U
        #EXT-X-TARGETDURATION:10
        #EXTINF:10.0,
        segment0.ts
        #EXTINF:10.0,
        https://cdn2.example.com/segment1.ts
        """
        let base = URL(string: "https://cdn.example.com/vod/playlist.m3u8")!
        let result = HlsPlaylistRewriter.rewrite(media, baseURL: base, proxyBase: proxyBase)

        let lines = result.components(separatedBy: "\n")
        let segmentLines = lines.filter { $0.hasPrefix("http://127.0.0.1:8765/segment") }
        XCTAssertEqual(segmentLines.count, 2)

        XCTAssertTrue(segmentLines[0].contains("cdn.example.com"))
        XCTAssertTrue(segmentLines[1].contains("cdn2.example.com"))
    }

    func testLivePlaylistWithGrowingSequence() {
        let live = """
        #EXTM3U
        #EXT-X-TARGETDURATION:6
        #EXT-X-MEDIA-SEQUENCE:100
        #EXTINF:6.0,
        seg100.ts
        #EXTINF:6.0,
        seg101.ts
        #EXTINF:6.0,
        seg102.ts
        """
        let base = URL(string: "https://live.example.com/stream/playlist.m3u8")!
        let result = HlsPlaylistRewriter.rewrite(live, baseURL: base, proxyBase: proxyBase)

        XCTAssertTrue(result.contains("#EXT-X-MEDIA-SEQUENCE:100"))
        let lines = result.components(separatedBy: "\n")
        let segmentLines = lines.filter { $0.hasPrefix("http://127.0.0.1:8765/segment") }
        XCTAssertEqual(segmentLines.count, 3)
        XCTAssertFalse(result.contains("#EXT-X-ENDLIST"))
    }

    // MARK: - Strategy propagation via extraQuery

    func testExtraQueryAppendedToSegmentAndPlaylistURLs() {
        let master = """
        #EXTM3U
        #EXT-X-STREAM-INF:BANDWIDTH=800000
        360p/playlist.m3u8
        """
        let base = URL(string: "https://cdn.example.com/live/master.m3u8")!
        let result = HlsPlaylistRewriter.rewrite(master, baseURL: base, proxyBase: proxyBase, extraQuery: "strategy=2")

        let lines = result.components(separatedBy: "\n")
        let playlistLine = lines.first { $0.hasPrefix("http://127.0.0.1:8765/playlist") }!
        XCTAssertTrue(playlistLine.contains("&strategy=2"))
    }

    func testExtraQueryAppendedToSegmentURIs() {
        let media = """
        #EXTM3U
        #EXTINF:10.0,
        segment0.ts
        """
        let base = URL(string: "https://cdn.example.com/vod/playlist.m3u8")!
        let result = HlsPlaylistRewriter.rewrite(media, baseURL: base, proxyBase: proxyBase, extraQuery: "strategy=3")

        let lines = result.components(separatedBy: "\n")
        let segmentLine = lines.first { $0.hasPrefix("http://127.0.0.1:8765/segment") }!
        XCTAssertTrue(segmentLine.contains("&strategy=3"))
    }

    func testExtraQueryAppendedToKeyAndMapURIs() {
        let media = """
        #EXTM3U
        #EXT-X-KEY:METHOD=AES-128,URI="key.bin"
        #EXT-X-MAP:URI="init.mp4"
        #EXTINF:10.0,
        segment0.ts
        """
        let base = URL(string: "https://cdn.example.com/vod/playlist.m3u8")!
        let result = HlsPlaylistRewriter.rewrite(media, baseURL: base, proxyBase: proxyBase, extraQuery: "strategy=1")

        XCTAssertTrue(result.contains("/key?url=") && result.contains("&strategy=1"))
        XCTAssertTrue(result.contains("/segment?url=") && result.contains("&strategy=1"))
    }

    func testNoExtraQueryWhenNil() {
        let media = """
        #EXTM3U
        #EXTINF:10.0,
        segment0.ts
        """
        let base = URL(string: "https://cdn.example.com/vod/playlist.m3u8")!
        let result = HlsPlaylistRewriter.rewrite(media, baseURL: base, proxyBase: proxyBase, extraQuery: nil)

        let lines = result.components(separatedBy: "\n")
        let segmentLine = lines.first { $0.hasPrefix("http://127.0.0.1:8765/segment") }!
        XCTAssertFalse(segmentLine.contains("&strategy="))
    }
}
