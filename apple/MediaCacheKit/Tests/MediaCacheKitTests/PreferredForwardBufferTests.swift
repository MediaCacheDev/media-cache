//
//  PreferredForwardBufferTests.swift
//
//  Network-free unit tests for the fetch-ahead → AVPlayer hint mapping.
//
//  On iOS the sliding fetch-ahead window is expressed to AVPlayer via
//  `AVPlayerItem.preferredForwardBufferDuration` (a hint - the platform doesn't
//  expose an exact byte window like Android's MediaCacheDataSource). These tests pin
//  the resolution order without touching the network: constructing a player item
//  only wires the resource-loader delegate; no bytes are fetched until playback.
//

import XCTest
import AVFoundation
@testable import MediaCacheKit

final class PreferredForwardBufferTests: XCTestCase {
    private func newDir() -> String {
        let dir = NSTemporaryDirectory() + "test_pfb_\(UUID().uuidString)"
        try? FileManager.default.createDirectory(
            atPath: dir, withIntermediateDirectories: true)
        return dir
    }

    // An https URL that is never actually fetched (no play()).
    private let url = URL(string: "https://example.invalid/video.mp4")!

    // Gap #4: a cache-level `fetchAheadSeconds` default now inherits into
    // `preferredForwardBufferDuration` when no per-session override is supplied.
    func test_cacheLevelFetchAhead_setsPreferredForwardBuffer() {
        let cache = MediaCache(config: CacheConfig(
            basePath: newDir(),
            videoPrefetch: VideoPrefetchConfig(fetchAheadSeconds: 25)))
        let item = cache.playerItem(for: url, downloadMode: .progressive)
        XCTAssertEqual(item.preferredForwardBufferDuration, 25, accuracy: 0.001)
    }

    // A per-session `fetchAheadSeconds` wins over the cache-level default.
    func test_perSessionFetchAhead_winsOverCacheDefault() {
        let cache = MediaCache(config: CacheConfig(
            basePath: newDir(),
            videoPrefetch: VideoPrefetchConfig(fetchAheadSeconds: 25)))
        let item = cache.playerItem(
            for: url,
            downloadMode: .progressive,
            options: StreamingSessionOptions(fetchAheadSeconds: 5))
        XCTAssertEqual(item.preferredForwardBufferDuration, 5, accuracy: 0.001)
    }

    // The built-in 10s default is NOT forced onto AVPlayer - the item is left on
    // AVPlayer's automatic behaviour (0) unless the app deliberately configured a
    // different window. This avoids needlessly pinning AVPlayer's buffering.
    func test_defaultFetchAhead_leavesAVPlayerAutomatic() {
        let cache = MediaCache(config: CacheConfig(basePath: newDir()))
        let item = cache.playerItem(for: url, downloadMode: .progressive)
        XCTAssertEqual(item.preferredForwardBufferDuration, 0, accuracy: 0.001)
    }
}
