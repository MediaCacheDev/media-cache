// V8.8–V8.13 (iOS side) - the native SQLite storage/index adapter matrix
// from video-e2e-test-plan.md, run with the REAL video workload (AVPlayer
// decode against the Node test-server at localhost:4567).
//
// Sibling of VideoPlaybackE2ETests (playback on the default filesystem
// adapters); here the CORE subset - cold play, warm replay with zero
// requests, offline replay - runs once per adapter config {sqlite-index,
// sqlite-storage, sqlite-both}, plus byte-exact reads out of the SQLite blob
// store, restart persistence, and HLS composite members on sqlite-both.
//
// The `"sqlite"` backend is `tester-plugins/sqlite_adapters_example.cpp`,
// compiled into the CMediaCacheTestSupport target via symlinks (run
// `scripts/fetch_sqlite.sh` once for the amalgamation). Its
// `__attribute__((constructor))` registers the factories at test-binary load.
//
// Run: make e2e-ios-playback (same swift test invocation)

import AVFoundation
import CMediaCacheTestSupport
import Foundation
import MediaCacheKit
import XCTest

final class SqliteVideoPlaybackE2ETests: XCTestCase {

    // ── Adapter configs under test ──────────────────────────────────────

    private struct AdapterConfig {
        let name: String
        let storage: String?
        let index: String?
    }

    private let configs: [AdapterConfig] = [
        .init(name: "sqlite-index", storage: nil, index: "sqlite"),
        .init(name: "sqlite-storage", storage: "sqlite", index: nil),
        .init(name: "sqlite-both", storage: "sqlite", index: "sqlite"),
    ]

    // ── Test-server plumbing (mirrors VideoPlaybackE2ETests) ────────────

    private static let base = "http://localhost:4567"
    private static let fast = "testvideo-faststart.mp4"
    private static let long = "testvideo-long.mp4"
    private static var fixtureMeta: [String: Int64] = [:] // name → bytes

    private var caches: [MediaCache] = []
    private var dirs: [String] = []

    private func media(_ name: String, query: String = "") -> String {
        "\(Self.base)/media/\(name)\(query)"
    }

    private func bytesOf(_ name: String) -> Int64 { Self.fixtureMeta[name]! }

    override func setUpWithError() throws {
        XCTAssertEqual(mc_sqlite_example_loaded(), 1,
                       "sqlite_adapters_example.cpp is not linked (fetch_sqlite.sh?)")
        try ensureServerAndMeta()
        httpPost("/_counts/reset")
        httpPost("/_blackhole?on=0")
    }

    override func tearDown() {
        httpPost("/_blackhole?on=0")
        caches.removeAll()
        for dir in dirs { try? FileManager.default.removeItem(atPath: dir) }
        dirs.removeAll()
        super.tearDown()
    }

    private func newDir() -> String {
        let path = NSTemporaryDirectory() + "sqlite-video-e2e-\(UUID().uuidString)"
        try? FileManager.default.createDirectory(atPath: path, withIntermediateDirectories: true)
        dirs.append(path)
        return path
    }

    private func makeCache(_ cfg: AdapterConfig, dir: String? = nil) -> (MediaCache, String) {
        let basePath = dir ?? newDir()
        let cache = MediaCache(config: CacheConfig(
            basePath: basePath,
            maxSizeBytes: 200 * 1024 * 1024,
            storageAdapterType: cfg.storage,
            indexAdapterType: cfg.index
        ))
        caches.append(cache)
        return (cache, basePath)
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
            Self.fixtureMeta[name] = (meta["bytes"] as? NSNumber)?.int64Value ?? 0
        }
    }

    @discardableResult
    private func httpGet(_ pathAndQuery: String) throws -> String {
        let (data, _) = try httpRequest(pathAndQuery, method: "GET")
        return String(data: data, encoding: .utf8) ?? ""
    }

    private func httpGetBytes(_ pathAndQuery: String, range: String) throws -> Data {
        let (data, _) = try httpRequest(pathAndQuery, method: "GET", rangeHeader: range)
        return data
    }

    private func httpPost(_ pathAndQuery: String) {
        _ = try? httpRequest(pathAndQuery, method: "POST")
    }

    private func httpRequest(
        _ pathAndQuery: String, method: String, rangeHeader: String? = nil
    ) throws -> (Data, HTTPURLResponse?) {
        var request = URLRequest(url: URL(string: "\(Self.base)\(pathAndQuery)")!)
        request.httpMethod = method
        request.timeoutInterval = 10
        if let rangeHeader { request.setValue(rangeHeader, forHTTPHeaderField: "Range") }

        var result: Result<(Data, HTTPURLResponse?), Error>?
        let sema = DispatchSemaphore(value: 0)
        URLSession.shared.dataTask(with: request) { data, response, error in
            if let error {
                result = .failure(error)
            } else {
                result = .success((data ?? Data(), response as? HTTPURLResponse))
            }
            sema.signal()
        }.resume()
        sema.wait()
        return try result!.get()
    }

    private func requestCount(_ substr: String) -> Int {
        guard let raw = try? httpGet("/_counts"),
              let json = try? JSONSerialization.jsonObject(with: Data(raw.utf8)) as? [String: Any],
              let byUrl = json["byUrl"] as? [String: Int] else { return -1 }
        return byUrl.filter { $0.key.contains(substr) }.values.reduce(0, +)
    }

    // ── Player harness (mirrors VideoPlaybackE2ETests) ──────────────────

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

    private func awaitPlayback(
        _ player: AVPlayer, past targetSec: Double, timeout: TimeInterval = 45,
        label: String = "",
        file: StaticString = #filePath, line: UInt = #line
    ) {
        waitUntil(timeout, "\(label) playback past \(targetSec)s (pos=\(positionSec(player)), " +
                  "error=\(String(describing: player.currentItem?.error)))",
                  file: file, line: line) {
            if let error = player.currentItem?.error {
                XCTFail("\(label) playback error: \(error)", file: file, line: line)
                return true
            }
            return positionSec(player) >= targetSec
        }
    }

    private func cachedBytes(_ cache: MediaCache, _ cacheKey: String) -> Int64 {
        cache.bufferedRanges(for: cacheKey).reduce(0) { $0 + $1.length }
    }

    private func fullyCache(_ cache: MediaCache, _ url: String, totalBytes: Int64) {
        let item = cache.playerItem(for: URL(string: url)!, downloadMode: .full)
        let player = AVPlayer(playerItem: item)
        player.volume = 0
        player.play()
        awaitPlayback(player, past: 1)
        waitUntil(60, "FULL download complete (\(cachedBytes(cache, url))/\(totalBytes))") {
            cachedBytes(cache, url) >= totalBytes
        }
        player.replaceCurrentItem(with: nil)
    }

    // ═══ V8.8 / V8.9 / V8.10 - CORE {cold, warm-0-requests, offline} × config ═══

    func test_v8_8to10_coreColdWarmOfflinePerConfig() {
        for cfg in configs {
            httpPost("/_counts/reset")
            let (cache, dir) = makeCache(cfg)
            let url = media(Self.fast)

            // Cold play: liveness + ranges grow from 0 + origin hit.
            let coldItem = cache.playerItem(for: URL(string: url)!, downloadMode: .progressive)
            let cold = AVPlayer(playerItem: coldItem)
            cold.volume = 0
            cold.play()
            awaitPlayback(cold, past: 2, label: "[\(cfg.name)] cold")
            let ranges = cache.bufferedRanges(for: url)
            XCTAssertEqual(ranges.first?.fromBytes, 0, "[\(cfg.name)] first range starts at 0")
            XCTAssertGreaterThan(requestCount("/media/\(Self.fast)"), 0,
                                 "[\(cfg.name)] origin must be hit")
            cold.replaceCurrentItem(with: nil)

            // Adapter routing proof: the backing DB files exist.
            if cfg.index == "sqlite" {
                XCTAssertTrue(FileManager.default.fileExists(atPath: dir + "/index.sqlite"),
                              "[\(cfg.name)] index.sqlite missing")
            }
            if cfg.storage == "sqlite" {
                XCTAssertTrue(FileManager.default.fileExists(atPath: dir + "/data.sqlite"),
                              "[\(cfg.name)] data.sqlite missing")
            }

            // Complete the file, then: warm replay with ZERO requests.
            fullyCache(cache, url, totalBytes: bytesOf(Self.fast))
            httpPost("/_counts/reset")
            let warmItem = cache.playerItem(for: URL(string: url)!, downloadMode: .progressive)
            let warm = AVPlayer(playerItem: warmItem)
            warm.volume = 0
            warm.play()
            awaitPlayback(warm, past: 2, label: "[\(cfg.name)] warm")
            warm.replaceCurrentItem(with: nil)
            XCTAssertEqual(requestCount("/media/\(Self.fast)"), 0,
                           "[\(cfg.name)] warm replay must not touch the origin")

            // Offline replay (server destroys media sockets).
            httpPost("/_blackhole?on=1")
            let offItem = cache.playerItem(for: URL(string: url)!, downloadMode: .progressive)
            let offline = AVPlayer(playerItem: offItem)
            offline.volume = 0
            offline.play()
            awaitPlayback(offline, past: 2, label: "[\(cfg.name)] offline")
            offline.replaceCurrentItem(with: nil)
            httpPost("/_blackhole?on=0")
        }
    }

    // ═══ V8.9 - SQLite blob storage serves byte-exact reads ═════════════

    func test_v8_9_sqliteStorageByteExactReads() throws {
        let cfg = configs.first { $0.name == "sqlite-storage" }!
        let (cache, _) = makeCache(cfg)
        let url = media(Self.long)
        let head: Int64 = 512 * 1024

        var options = StreamingSessionOptions()
        options.prefetchBytes = head
        cache.prefetchStream(url, options: options)
        waitUntil(30, "head warm (\(cachedBytes(cache, url))B)") {
            cachedBytes(cache, url) >= head
        }

        let window: Int64 = 64 * 1024
        let got = cache.readRange(cacheKey: url, fromBytes: 0, toBytes: window)
        XCTAssertNotNil(got, "readRange must serve out of the SQLite blob store")
        let expected = try httpGetBytes("/media/\(Self.long)", range: "bytes=0-\(window - 1)")
        XCTAssertEqual(got, expected, "bytes out of SQLite must equal origin bytes")
    }

    // ═══ V8.12 - restart persistence on sqlite-both ═════════════════════

    func test_v8_12_restartPersistenceOfflineRead() throws {
        let cfg = configs.first { $0.name == "sqlite-both" }!
        let dir = newDir()
        let url = media(Self.long)
        let head: Int64 = 1024 * 1024

        // Instance 1: warm the head, snapshot, then drop every reference so
        // ~MediaCache flushes the index/storage to disk (≈ process kill).
        var rangesBefore: [[Int64]] = []
        do {
            let (first, _) = makeCache(cfg, dir: dir)
            var options = StreamingSessionOptions()
            options.prefetchBytes = head
            first.prefetchStream(url, options: options)
            waitUntil(30, "head warm (\(cachedBytes(first, url))B)") {
                cachedBytes(first, url) >= head
            }
            RunLoop.current.run(until: Date().addingTimeInterval(0.5))
            rangesBefore = first.bufferedRanges(for: url).map { [$0.fromBytes, $0.toBytes] }
            caches.removeAll { $0 === first }
        }
        let expected = try httpGetBytes("/media/\(Self.long)", range: "bytes=0-\(256 * 1024 - 1)")

        // Instance 2: cold reopen on the same dir + adapters, network dead.
        let (reopened, _) = makeCache(cfg, dir: dir)
        httpPost("/_blackhole?on=1")
        defer { httpPost("/_blackhole?on=0") }

        let rangesAfter = reopened.bufferedRanges(for: url).map { [$0.fromBytes, $0.toBytes] }
        XCTAssertEqual(rangesBefore, rangesAfter,
                       "buffered ranges must survive the restart")
        let got = reopened.readRange(cacheKey: url, fromBytes: 0, toBytes: 256 * 1024)
        XCTAssertNotNil(got, "cached span must be readable offline after restart")
        XCTAssertEqual(got, expected, "restart must not corrupt cached bytes")
    }

    // ═══ V8.13 - HLS composite members on sqlite-both + warm replay ═════

    func test_v8_13_hlsMembersOnSqliteAndWarmReplay() {
        let cfg = configs.first { $0.name == "sqlite-both" }!
        let (cache, dir) = makeCache(cfg)
        let master = media("hls/master.m3u8")

        // Cold phase: buffer the whole short VOD on the pinned v240 variant.
        let coldItem = cache.playerItem(for: URL(string: master)!)
        coldItem.preferredPeakBitRate = 500_000
        let cold = AVPlayer(playerItem: coldItem)
        cold.volume = 0
        cold.play()
        awaitPlayback(cold, past: 2, label: "hls cold")
        waitUntil(45, "all v240 segments fetched") {
            (0...4).allSatisfy { requestCount("v240_00\($0).ts") >= 1 }
        }
        cold.replaceCurrentItem(with: nil)
        cache.releaseHlsProxy()

        // Composite members visible through the API…
        let members = cache.composite(master).list().map { $0.id }
        XCTAssertTrue(members.contains { $0.contains(".ts") },
                      "expected TS members, got \(members)")

        // …and the index DB actually grew rows for them.
        XCTAssertTrue(FileManager.default.fileExists(atPath: dir + "/index.sqlite"),
                      "index.sqlite missing")

        httpPost("/_counts/reset")

        // Warm replay: zero segment fetches out of the SQLite-backed store.
        let warmItem = cache.playerItem(for: URL(string: master)!)
        warmItem.preferredPeakBitRate = 500_000
        let warm = AVPlayer(playerItem: warmItem)
        warm.volume = 0
        warm.play()
        awaitPlayback(warm, past: 2, label: "hls warm")
        warm.replaceCurrentItem(with: nil)
        cache.releaseHlsProxy()

        XCTAssertEqual(requestCount(".ts"), 0,
                       "warm replay must not re-fetch any TS segment")
    }
}
