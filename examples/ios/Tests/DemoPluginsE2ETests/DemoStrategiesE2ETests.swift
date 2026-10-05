// End-to-end custom cache-strategy tests for test-app-ios.
//
// Sibling to `DemoEvictionPoliciesE2ETests.swift` - the same `DemoPlugins`
// target, through the `ICacheStrategy` factory registry. The strategy is
// `counted-cache-first` from the shared `tester-plugins/demo_strategies.cpp`:
// cache-first with an `allowNetwork` option (default true). The handled
// counter tells a refusal by the strategy apart from a request that never
// reached it.
//
// Mirrors the Android `StrategyE2ETest.kt` and the RN / Ionic
// `strategy-custom-*` ops.

import XCTest
import DemoPlugins
import MediaCacheKit

final class DemoStrategiesE2ETests: XCTestCase {

    private let type = "counted-cache-first"

    override func setUp() {
        super.setUp()
        mc_demo_strategy_reset_counters()
    }

    func testStrategiesLibraryLoaded() {
        XCTAssertEqual(
            mc_demo_strategies_loaded(), 1,
            "DemoPlugins target is not linked; __attribute__((constructor)) " +
            "in demo_strategies.cpp did not run"
        )
    }

    func testCustomTypeResolvesPerRequestAndFromStoredEntry() async throws {
        let server = try makeServer()
        defer { server.stop() }
        let cache = makeCache(strategies: [.custom(type)])
        let url = server.url("/by-type")

        let first = try await cache.get(url, strategy: .custom(type)).value
        // No strategy: the entry's stored type picks the strategy again.
        let second = try await cache.get(url).value

        XCTAssertEqual(first?.fromCache, false, "first get should fetch")
        XCTAssertEqual(second?.fromCache, true, "second get should hit through the stored type")
        XCTAssertEqual(mc_demo_strategy_created_count(type), 1, "only the configured instance should exist")
        XCTAssertEqual(mc_demo_strategy_handled_count(type), 2, "both gets should run through the strategy")
    }

    func testConfiguredOptionsReachBareTypeRequest() async throws {
        let server = try makeServer()
        defer { server.stop() }
        let cache = makeCache(strategies: [.custom(type, config: ["allowNetwork": false])])
        let url = server.url("/configured")

        let wasRefused = await refused(cache, url, .custom(type))
        XCTAssertTrue(wasRefused, "allowNetwork=false should refuse an uncached URL")
        XCTAssertFalse(cache.has(url))
        XCTAssertEqual(mc_demo_strategy_created_count(type), 1)
        XCTAssertEqual(
            mc_demo_strategy_handled_count(type), 1,
            "the refusal must come from the strategy, not a lookup failure"
        )
    }

    func testRequestOptionsBuildOneOffInstance() async throws {
        let server = try makeServer()
        defer { server.stop() }
        let cache = makeCache(strategies: [.custom(type)])
        let url = server.url("/request-options")

        let wasRefused = await refused(cache, url, .custom(type, config: ["allowNetwork": false]))
        XCTAssertTrue(wasRefused, "the per-request allowNetwork=false should refuse")
        let after = try await cache.get(url, strategy: .custom(type)).value

        XCTAssertEqual(after?.fromCache, false, "the registered instance should still fetch")
        XCTAssertEqual(mc_demo_strategy_created_count(type), 2, "configured + one per-request instance")
        XCTAssertEqual(mc_demo_strategy_handled_count(type), 2)
    }

    // MARK: - Helpers

    /// A refusal surfaces as a nil result or a thrown error, depending on the path.
    private func refused(_ cache: MediaCache, _ url: String, _ strategy: CacheStrategy) async -> Bool {
        do {
            return try await cache.get(url, strategy: strategy).value == nil
        } catch {
            return true
        }
    }

    private func makeCache(strategies: [CacheStrategy]) -> MediaCache {
        let path = NSTemporaryDirectory() +
            "media-cache-demo-strategy-tests-\(UUID().uuidString)"
        try? FileManager.default.createDirectory(
            atPath: path, withIntermediateDirectories: true)
        return MediaCache(config: CacheConfig(basePath: path, strategies: strategies, ttl: nil))
    }

    private func makeServer() throws -> DemoStrategiesHTTPServer {
        let s = DemoStrategiesHTTPServer(body: String(repeating: "s", count: 4096))
        try s.start()
        return s
    }
}

// ───────────────────────── Lightweight HTTP server ─────────────────────────
//
// Same shape as the policy suite's, a separate instance so the suites can
// run in parallel without sharing a port.

import Network

private final class DemoStrategiesHTTPServer {
    private var listener: NWListener!
    private let queue = DispatchQueue(label: "demo-strategies-http", attributes: .concurrent)
    private let body: Data
    var port: UInt16 { listener.port!.rawValue }

    init(body: String) { self.body = Data(body.utf8) }

    func url(_ path: String) -> String { "http://127.0.0.1:\(port)\(path)" }

    func start() throws {
        listener = try NWListener(using: .tcp, on: .any)
        let ready = DispatchSemaphore(value: 0)
        listener.stateUpdateHandler = { if case .ready = $0 { ready.signal() } }
        listener.newConnectionHandler = { [weak self] c in self?.handle(c) }
        listener.start(queue: queue)
        ready.wait()
    }

    func stop() { listener.cancel() }

    private func handle(_ c: NWConnection) {
        c.start(queue: queue)
        c.receive(minimumIncompleteLength: 1, maximumLength: 65536) {
            [body] _, _, _, _ in
            let hdr = "HTTP/1.1 200 OK\r\nContent-Length: \(body.count)\r\nConnection: close\r\n\r\n"
            var data = Data(hdr.utf8)
            data.append(body)
            c.send(content: data,
                   completion: .contentProcessed { _ in c.cancel() })
        }
    }
}
