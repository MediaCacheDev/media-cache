// Native AVPlayer video playback e2e suite (video-e2e-test-plan.md groups
// V1 / V3 / V5) - real AVFoundation decode against the Node test-server's
// ffmpeg fixtures (`make start-test-server`, reached via localhost:4567).
//
// The iOS-flavoured mirror of examples/android's VideoPlaybackE2ETest.kt:
// every test proves *playback liveness* (AVPlayerItem reaches .readyToPlay
// and the playhead advances without an error) while server-side truth comes
// from the test-server control plane: `/_counts` (per-URL request counts),
// `/_ranges` (Range headers seen) and `/_blackhole` (dead-network sim).
//
// Playback goes through the SDK's blessed integrations:
//   - progressive: `cache.playerItem(for:)` → mediacache:// resource loader
//   - HLS:         same API → local HlsProxyServer + VideoMemberStore
//
// Like the rest of MediaCacheKit's tests (`make e2e-native-ios`), this runs
// via `swift test` on the macOS host - the same AVFoundation media stack as
// the simulator. When the test-server is not running, the suite skips
// itself instead of failing. DASH (V4) is Android/web-only - AVPlayer has
// no MPD support. WebM (V1.6) asserts the documented *graceful failure*.
//
// Run: make e2e-ios-playback
//   (or: make start-test-server &&
//        cd MediaCacheKit && swift test --filter VideoPlaybackE2ETests)

import AVFoundation
import Foundation
import MediaCacheKit
import XCTest

final class VideoPlaybackE2ETests: XCTestCase {

    // ── Test-server plumbing ────────────────────────────────────────────

    private static let base = "http://localhost:4567"

    private static let fast = "testvideo-faststart.mp4"
    private static let slow = "testvideo-slowstart.mp4"
    private static let webm = "testvideo.webm"
    private static let long = "testvideo-long.mp4"

    /// `/media/manifest.json` ground truth: name → (bytes, durationSec).
    private static var fixtureMeta: [String: (bytes: Int64, durationSec: Int64)] = [:]

    private var cache: MediaCache!
    private var basePath: String!

    private func media(_ name: String, query: String = "") -> String {
        "\(Self.base)/media/\(name)\(query)"
    }

    private func bytesOf(_ name: String) -> Int64 { Self.fixtureMeta[name]!.bytes }
    private func durationOf(_ name: String) -> Int64 { Self.fixtureMeta[name]!.durationSec }

    override func setUpWithError() throws {
        try ensureServerAndMeta()
        httpPost("/_counts/reset")
        httpPost("/_ranges/reset")
        httpPost("/_blackhole?on=0")

        basePath = NSTemporaryDirectory() + "test_vp_\(UUID().uuidString)"
        cache = MediaCache(config: CacheConfig(
            basePath: basePath,
            maxSizeBytes: 200 * 1024 * 1024
        ))
    }

    override func tearDown() {
        httpPost("/_blackhole?on=0")
        cache = nil
        if let basePath { try? FileManager.default.removeItem(atPath: basePath) }
        super.tearDown()
    }

    private func ensureServerAndMeta() throws {
        if !Self.fixtureMeta.isEmpty { return }
        guard let health = try? httpGet("/health"), health == "ok" else {
            throw XCTSkip(
                "test-server not reachable at \(Self.base) - run `make start-test-server` first"
            )
        }
        let raw = try httpGet("/media/manifest.json")
        let json = try JSONSerialization.jsonObject(with: Data(raw.utf8)) as! [String: [String: Any]]
        for (name, meta) in json {
            Self.fixtureMeta[name] = (
                bytes: (meta["bytes"] as? NSNumber)?.int64Value ?? 0,
                durationSec: (meta["durationSec"] as? NSNumber)?.int64Value ?? 0
            )
        }
    }

    @discardableResult
    private func httpGet(_ pathAndQuery: String) throws -> String {
        try httpRequest(pathAndQuery, method: "GET")
    }

    private func httpPost(_ pathAndQuery: String) {
        _ = try? httpRequest(pathAndQuery, method: "POST")
    }

    private func httpRequest(_ pathAndQuery: String, method: String) throws -> String {
        var request = URLRequest(url: URL(string: "\(Self.base)\(pathAndQuery)")!)
        request.httpMethod = method
        request.timeoutInterval = 5

        var result: Result<String, Error>?
        let sema = DispatchSemaphore(value: 0)
        URLSession.shared.dataTask(with: request) { data, _, error in
            if let error {
                result = .failure(error)
            } else {
                result = .success(String(data: data ?? Data(), encoding: .utf8) ?? "")
            }
            sema.signal()
        }.resume()
        sema.wait()
        return try result!.get()
    }

    /// Sum of server request counts across raw URLs containing [substr].
    private func requestCount(_ substr: String) -> Int {
        guard let raw = try? httpGet("/_counts"),
              let json = try? JSONSerialization.jsonObject(with: Data(raw.utf8)) as? [String: Any],
              let byUrl = json["byUrl"] as? [String: Int] else { return -1 }
        return byUrl.filter { $0.key.contains(substr) }.values.reduce(0, +)
    }

    /// Start offsets of every Range header the server saw for URLs starting
    /// with [pathPrefix]. A missing Range header (plain GET) reports as 0.
    private func requestedFromBytes(_ pathPrefix: String) -> [Int64] {
        guard let raw = try? httpGet("/_ranges?prefix=\(pathPrefix)"),
              let json = try? JSONSerialization.jsonObject(with: Data(raw.utf8)) as? [String: Any],
              let ranges = json["ranges"] as? [Any] else { return [] }
        return ranges.map { header in
            guard let h = header as? String, h.hasPrefix("bytes=") else { return 0 }
            let start = h.dropFirst("bytes=".count).prefix(while: { $0 != "-" })
            return Int64(start) ?? 0
        }
    }

    // ── Player harness ──────────────────────────────────────────────────

    /// Pump the main run loop until `cond` holds (AVPlayer + resource-loader
    /// callbacks need a live run loop on the test thread).
    private func waitUntil(
        _ timeout: TimeInterval, _ what: @autoclosure () -> String,
        file: StaticString = #filePath, line: UInt = #line,
        _ cond: () -> Bool
    ) {
        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline {
            if cond() { return }
            RunLoop.current.run(until: Date().addingTimeInterval(0.1))
        }
        XCTFail("Timed out (\(timeout)s) waiting for: \(what())", file: file, line: line)
    }

    private func positionSec(_ player: AVPlayer) -> Double {
        let t = player.currentTime()
        return t.isValid ? t.seconds : 0
    }

    /// Liveness (§4 assertion 1): item ready, playhead past `targetSec`, no error.
    private func awaitPlayback(
        _ player: AVPlayer, past targetSec: Double, timeout: TimeInterval = 45,
        file: StaticString = #filePath, line: UInt = #line
    ) {
        waitUntil(timeout, "playback past \(targetSec)s (pos=\(positionSec(player)), " +
                  "status=\(player.currentItem?.status.rawValue ?? -1), " +
                  "error=\(String(describing: player.currentItem?.error)))",
                  file: file, line: line) {
            if let error = player.currentItem?.error {
                XCTFail("playback error: \(error)", file: file, line: line)
                return true
            }
            return positionSec(player) >= targetSec
        }
    }

    private func cachedBytes(_ cacheKey: String) -> Int64 {
        cache.bufferedRanges(for: cacheKey).reduce(0) { $0 + $1.length }
    }

    /// Play `url` in FULL mode until every byte is cached, then tear down.
    private func fullyCache(_ url: String, totalBytes: Int64) {
        let item = cache.playerItem(for: URL(string: url)!, downloadMode: .full)
        let player = AVPlayer(playerItem: item)
        player.volume = 0
        player.play()
        awaitPlayback(player, past: 1)
        waitUntil(60, "FULL download complete (\(cachedBytes(url))/\(totalBytes))") {
            cachedBytes(url) >= totalBytes
        }
        player.replaceCurrentItem(with: nil)
    }

    // ═══ Group V1 - progressive stream-while-cache ══════════════════════

    /// V1.1 - cold play, buffered ranges grow from zero, media requests hit origin.
    func test_v1_1_coldPlayFaststartRangesGrowFromZero() {
        let url = media(Self.fast)
        let item = cache.playerItem(for: URL(string: url)!, downloadMode: .progressive)
        let player = AVPlayer(playerItem: item)
        player.volume = 0
        player.play()

        awaitPlayback(player, past: 2)

        let ranges = cache.bufferedRanges(for: url)
        XCTAssertFalse(ranges.isEmpty, "buffered ranges should be non-empty")
        XCTAssertEqual(ranges.first?.fromBytes, 0, "first range should start at byte 0")
        XCTAssertGreaterThan(cachedBytes(url), 0)
        XCTAssertGreaterThan(requestCount("/media/\(Self.fast)"), 0,
                             "origin should have seen media requests")
        player.replaceCurrentItem(with: nil)
    }

    /// V1.2 - warm replay same key: zero media requests.
    func test_v1_2_warmReplayZeroMediaRequests() {
        let url = media(Self.fast)
        fullyCache(url, totalBytes: bytesOf(Self.fast))

        httpPost("/_counts/reset")
        let item = cache.playerItem(for: URL(string: url)!, downloadMode: .progressive)
        let player = AVPlayer(playerItem: item)
        player.volume = 0
        player.play()
        awaitPlayback(player, past: 2)
        player.replaceCurrentItem(with: nil)

        XCTAssertEqual(requestCount("/media/\(Self.fast)"), 0,
                       "warm replay must not touch the origin")
    }

    /// V1.3 - warm replay with the network dead (server destroys media sockets).
    func test_v1_3_offlineReplayAfterFullCache() {
        let url = media(Self.fast)
        fullyCache(url, totalBytes: bytesOf(Self.fast))

        httpPost("/_blackhole?on=1")
        defer { httpPost("/_blackhole?on=0") }

        let item = cache.playerItem(for: URL(string: url)!, downloadMode: .progressive)
        let player = AVPlayer(playerItem: item)
        player.volume = 0
        player.play()
        awaitPlayback(player, past: 2)
        player.replaceCurrentItem(with: nil)
    }

    /// V1.4 - non-faststart MP4 (moov at EOF) still plays. Unlike ExoPlayer
    /// (which seeks to the tail for the moov), AVFoundation walks the file
    /// linearly to EOF before starting - so the assertion here is liveness +
    /// the moov region (file tail) ending up cached, not a tail range jump.
    func test_v1_4_slowstartMoovLastPlays() {
        let url = media(Self.slow)
        let item = cache.playerItem(for: URL(string: url)!, downloadMode: .progressive)
        let player = AVPlayer(playerItem: item)
        player.volume = 0
        player.play()

        awaitPlayback(player, past: 2)
        player.replaceCurrentItem(with: nil)

        // Reaching readyToPlay on a moov-last file requires the tail (moov)
        // bytes - they must be present in the cache.
        let ranges = cache.bufferedRanges(for: url)
        let tailCovered = ranges.contains { $0.toBytes >= bytesOf(Self.slow) }
        XCTAssertTrue(tailCovered,
                      "the moov tail region should be cached, got \(ranges)")
    }

    /// V1.6 - WebM on AVFoundation: documented graceful failure, no crash.
    func test_v1_6_webmFailsGracefully() {
        let url = media(Self.webm)
        let item = cache.playerItem(for: URL(string: url)!, downloadMode: .progressive)
        let player = AVPlayer(playerItem: item)
        player.volume = 0
        player.play()

        waitUntil(30, "AVPlayerItem to fail gracefully on WebM " +
                  "(status=\(item.status.rawValue))") {
            item.status == .failed
        }
        XCTAssertNotNil(item.error, "graceful failure should surface an error")
        player.replaceCurrentItem(with: nil)
    }

    /// V1.7 - mid-file cold seek: request pattern jumps, no linear walk to the seek point.
    func test_v1_7_midFileColdSeekJumpsRanges() {
        // Throttle so the linear head download can't reach the seek point first.
        let url = media(Self.long, query: "?__throttle_kbps=3000")
        let item = cache.playerItem(for: URL(string: url)!, downloadMode: .progressive)
        let player = AVPlayer(playerItem: item)
        player.volume = 0
        player.play()

        awaitPlayback(player, past: 0.5)

        let seekSec = Double(durationOf(Self.long)) * 0.7
        player.seek(to: CMTime(seconds: seekSec, preferredTimescale: 600))
        waitUntil(45, "playback past seek point (pos=\(positionSec(player)))") {
            if let error = player.currentItem?.error {
                XCTFail("playback error after seek: \(error)")
                return true
            }
            return positionSec(player) >= seekSec + 1
        }
        player.replaceCurrentItem(with: nil)

        let starts = requestedFromBytes("/media/\(Self.long)")
        let jumpThreshold = bytesOf(Self.long) / 2
        XCTAssertTrue(
            starts.contains { $0 >= jumpThreshold },
            "cold seek should produce a ranged jump (starts=\(starts))"
        )
        XCTAssertGreaterThanOrEqual(
            cache.bufferedRanges(for: url).count, 2,
            "expected sparse buffered islands, got \(cache.bufferedRanges(for: url))"
        )
    }

    /// V1.11 - player teardown mid-download: AVFoundation cancels the loading
    /// request (`didCancel` → `playerIdle()` → download cancel), the partial
    /// ranges persist, and a fresh player resumes from the cached head.
    ///
    /// Note on V1.8 (window idling while merely *paused*): not observable at
    /// fixture scale on AVFoundation - AVPlayer requests all-data-to-EOF and
    /// its internal buffer high-water mark exceeds our 4.8MB fixture, so a
    /// paused player happily accepts the whole file. The iOS-native download
    /// control mechanism is the cancel path exercised here (Android covers the
    /// pause/resume window via ProgressiveBufferController).
    func test_v1_11_teardownMidDownloadCancelsAndPersists() {
        // Throttle so the download demonstrably outlives the early teardown.
        let url = media(Self.long, query: "?__throttle_kbps=2000")
        let item = cache.playerItem(for: URL(string: url)!, downloadMode: .progressive)
        let player = AVPlayer(playerItem: item)
        player.volume = 0
        player.play()

        awaitPlayback(player, past: 1)

        // Tear the player down mid-download.
        player.replaceCurrentItem(with: nil)

        // Downloads must stop (plateau) well short of EOF…
        var plateau: Int64 = -1
        waitUntil(45, "downloads to stop after teardown (cached=\(cachedBytes(url)))") {
            let now = cachedBytes(url)
            RunLoop.current.run(until: Date().addingTimeInterval(2.0))
            let later = cachedBytes(url)
            if later == now {
                plateau = later
                return true
            }
            return false
        }
        XCTAssertLessThan(plateau, bytesOf(Self.long),
                          "teardown mid-stream: file must not be fully downloaded")

        // …and the partial head must persist as a readable range.
        let ranges = cache.bufferedRanges(for: url)
        XCTAssertEqual(ranges.first?.fromBytes, 0, "partial head should persist, got \(ranges)")
        XCTAssertGreaterThan(plateau, 0, "some bytes should have been cached")

        // A fresh player on the same key resumes cleanly.
        let item2 = cache.playerItem(for: URL(string: url)!, downloadMode: .progressive)
        let player2 = AVPlayer(playerItem: item2)
        player2.volume = 0
        player2.play()
        awaitPlayback(player2, past: 2)
        player2.replaceCurrentItem(with: nil)
    }

    /// V1.9 - FULL mode keeps downloading to EOF while playback is paused at ~1s.
    func test_v1_9_fullModeDownloadsToEofWhilePaused() {
        let url = media(Self.long)
        let item = cache.playerItem(for: URL(string: url)!, downloadMode: .full)
        let player = AVPlayer(playerItem: item)
        player.volume = 0
        player.play()

        awaitPlayback(player, past: 1)
        player.pause()

        waitUntil(90, "FULL download to EOF while paused (\(cachedBytes(url))/\(bytesOf(Self.long)))") {
            cachedBytes(url) >= bytesOf(Self.long)
        }
        player.replaceCurrentItem(with: nil)
    }

    // ═══ Group V5 - prefetch & fetch-ahead ══════════════════════════════

    /// V5.1 - prefetchBytes: detached head warm of ~256 KB, then requests stop.
    func test_v5_1_prefetchBytesDetachedHeadWarm() {
        let url = media(Self.long)
        let head: Int64 = 256 * 1024

        var options = StreamingSessionOptions()
        options.prefetchBytes = head
        cache.prefetchStream(url, options: options)

        waitUntil(30, "head warm reaches \(head)B (now \(cachedBytes(url))B)") {
            cachedBytes(url) >= head
        }

        // Warm must stop at the head - not run away toward EOF.
        RunLoop.current.run(until: Date().addingTimeInterval(2.0))
        let cached = cachedBytes(url)
        let slack: Int64 = 2 * 1024 * 1024
        XCTAssertLessThan(cached, head + slack,
                          "prefetch should stop near the head")
        XCTAssertLessThan(cached, bytesOf(Self.long), "must not have downloaded to EOF")
        XCTAssertEqual(cache.bufferedRanges(for: url).first?.fromBytes, 0,
                       "warm should start at byte 0")
    }

    /// V5.2 - prefetchSeconds resolves via moov to a duration-proportional head.
    func test_v5_2_prefetchSecondsResolvesProportionalHead() {
        let url = media(Self.long)
        let seconds: Int64 = 5

        var options = StreamingSessionOptions()
        options.prefetchSeconds = seconds
        cache.prefetchStream(url, options: options)

        // ~5s of a 30s / 4.8MB file ≈ 800KB; accept a generous window that
        // still proves "proportional, not whole-file".
        let minExpected = bytesOf(Self.long) * seconds / durationOf(Self.long) / 4
        waitUntil(30, "seconds-based warm reaches \(minExpected)B (now \(cachedBytes(url))B)") {
            cachedBytes(url) >= minExpected
        }
        RunLoop.current.run(until: Date().addingTimeInterval(2.0))
        XCTAssertLessThan(cachedBytes(url), bytesOf(Self.long) * 3 / 4,
                          "prefetchSeconds must not download the whole file")
    }

    /// V5.6 - prefetch-then-play: playback never re-fetches the warmed head.
    func test_v5_6_prefetchThenPlayNoHeadRefetch() {
        let url = media(Self.long)
        let head: Int64 = 512 * 1024

        var options = StreamingSessionOptions()
        options.prefetchBytes = head
        cache.prefetchStream(url, options: options)
        waitUntil(30, "head warm (\(cachedBytes(url))B)") {
            cachedBytes(url) >= head
        }
        RunLoop.current.run(until: Date().addingTimeInterval(1.0))

        httpPost("/_ranges/reset")
        httpPost("/_counts/reset")

        let item = cache.playerItem(for: URL(string: url)!, downloadMode: .progressive)
        let player = AVPlayer(playerItem: item)
        player.volume = 0
        player.play()
        awaitPlayback(player, past: 2)
        player.replaceCurrentItem(with: nil)

        // Any network fetch during playback must start at/after the warmed
        // head (minus chunk-alignment slack) - the head itself is a pure hit.
        let starts = requestedFromBytes("/media/\(Self.long)")
        let slack: Int64 = 512 * 1024
        XCTAssertTrue(
            starts.allSatisfy { $0 >= head - slack },
            "no request may re-fetch the warmed head (starts=\(starts))"
        )
    }

    // ═══ Group V3 - HLS via local proxy + VideoMemberStore ══════════════

    /// Members of the composite entry anchored to the master manifest URL.
    private func compositeMembers(_ manifestUrl: String) -> [String] {
        cache.composite(manifestUrl).list().map { $0.id }
    }

    /// V3.1 - cold HLS VOD play; composite members = playlists + segments.
    func test_v3_1_hlsColdPlayCompositeMembers() {
        let master = media("hls/master.m3u8")
        let item = cache.playerItem(for: URL(string: master)!)
        item.preferredPeakBitRate = 500_000 // pin ABR to v240 for determinism
        let player = AVPlayer(playerItem: item)
        player.volume = 0
        player.play()

        awaitPlayback(player, past: 2)
        player.replaceCurrentItem(with: nil)
        cache.releaseHlsProxy()

        let members = compositeMembers(master)
        XCTAssertTrue(members.contains { $0.contains(".m3u8") || $0 == "manifest" },
                      "expected a playlist member, got \(members)")
        XCTAssertTrue(members.contains { $0.contains(".ts") },
                      "expected TS segment members, got \(members)")
    }

    /// V3.2 - warm HLS replay: zero segment fetches.
    func test_v3_2_hlsWarmReplayZeroSegmentFetches() {
        let master = media("hls/master.m3u8")

        // Cold phase: buffer the whole (short) VOD so every v240 segment lands.
        let coldItem = cache.playerItem(for: URL(string: master)!)
        coldItem.preferredPeakBitRate = 500_000
        let cold = AVPlayer(playerItem: coldItem)
        cold.volume = 0
        cold.play()
        awaitPlayback(cold, past: 2)
        waitUntil(60, "all v240 segments fetched") {
            (0...4).allSatisfy { requestCount("v240_00\($0).ts") >= 1 }
        }
        cold.replaceCurrentItem(with: nil)
        cache.releaseHlsProxy()

        httpPost("/_counts/reset")

        // Warm phase: same bitrate cap pins the player to v240 again.
        let warmItem = cache.playerItem(for: URL(string: master)!)
        warmItem.preferredPeakBitRate = 500_000
        let warm = AVPlayer(playerItem: warmItem)
        warm.volume = 0
        warm.play()
        awaitPlayback(warm, past: 2)
        warm.replaceCurrentItem(with: nil)
        cache.releaseHlsProxy()

        XCTAssertEqual(requestCount(".ts"), 0,
                       "warm replay must not re-fetch any TS segment")
    }

    /// V3.8 - warmVideoSection(0–4s) then play: warmed segments are not re-fetched.
    func test_v3_8_warmSectionThenPlayZeroSegmentFetchesInSpan() {
        let master = media("hls/master.m3u8")

        let store = cache.createVideoMemberStore(VideoMemberStoreConfig(format: "hls"))
        let result = cache.warmVideoSection(store, url: master, fromSeconds: 0, toSeconds: 4,
                                            bitrate: "lowest")
        XCTAssertGreaterThan(result.membersWarmed, 0,
                             "warmVideoSection should warm members")

        httpPost("/_counts/reset")

        // Cap ABR to the lowest variant so playback uses the warmed v240 span.
        let item = cache.playerItem(for: URL(string: master)!)
        item.preferredPeakBitRate = 500_000
        let player = AVPlayer(playerItem: item)
        player.volume = 0
        player.play()
        awaitPlayback(player, past: 3)
        player.replaceCurrentItem(with: nil)
        cache.releaseHlsProxy()

        // Segments covering [0, 4s) (2s each) must be served from cache. The
        // player may prebuffer beyond the span - that's expected and allowed.
        XCTAssertEqual(requestCount("v240_000.ts"), 0, "v240_000.ts must be a cache hit")
        XCTAssertEqual(requestCount("v240_001.ts"), 0, "v240_001.ts must be a cache hit")
    }
}
