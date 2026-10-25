import XCTest
import CMediaCache
import CMediaCacheTestSupport
@testable import MediaCacheKit

final class CachePluginTests: XCTestCase {

    override func setUp() {
        super.setUp()
        // Idempotent - registers `mc-test-marker` / `mc-test-key-rewriter` once.
        mc_test_register_test_plugins()
        mc_test_marker_reset()
    }

    // MARK: - Factory-registry surface

    func testFactoryRegistered_afterSetup() {
        XCTAssertTrue(NativeCustomCachePlugin.isRegistered(type: "mc-test-marker"))
        XCTAssertTrue(NativeCustomCachePlugin.isRegistered(type: "mc-test-key-rewriter"))
    }

    func testFactoryNotRegistered_returnsFalse() {
        XCTAssertFalse(NativeCustomCachePlugin.isRegistered(type: "mc-nonexistent"))
    }

    func testCreateNativeHandle_succeeds_whenFactoryRegistered() {
        let plugin = NativeCustomCachePlugin(type: "mc-test-marker", config: ["id": "unit-a"])
        let handle = plugin.createNativeHandle()
        XCTAssertNotNil(handle)
        // Handle ownership normally transfers to MCNativeCache; since we never
        // pass it in here, manually release via the C API to avoid a leak.
        mc_cache_plugin_release(OpaquePointer(handle))
    }

    func testCreateNativeHandle_returnsNil_whenFactoryMissing() {
        let plugin = NativeCustomCachePlugin(type: "mc-no-such-factory")
        XCTAssertNil(plugin.createNativeHandle())
    }

    // MARK: - End-to-end plugin execution

    func testPluginFiresOnEveryGet() async throws {
        let server = try makeServer(body: "plugin-body-1")
        defer { server.stop() }

        let cache = makeCache(
            basePath: makeTempDir(),
            plugins: [
                NativeCustomCachePlugin(
                    type: "mc-test-marker",
                    config: ["id": "e2e-basic"]
                )
            ]
        )

        let url = server.url("/alpha")
        _ = try await cache.get(url).value
        // Second call - plugin should fire again.
        _ = try await cache.get(url).value
        _ = try await cache.get(url).value

        XCTAssertGreaterThanOrEqual(mc_test_marker_get_request_count("e2e-basic"), 3)
        XCTAssertEqual(String(cString: mc_test_marker_last_url("e2e-basic")!), url)
    }

    func testPluginScalarConfigCrossesBridge() async throws {
        let server = try makeServer(body: "scalar-config-body")
        defer { server.stop() }

        // Two independent markers, distinguished only by scalar config.
        let cache = makeCache(
            basePath: makeTempDir(),
            plugins: [
                NativeCustomCachePlugin(type: "mc-test-marker", config: ["id": "marker-a"]),
                NativeCustomCachePlugin(type: "mc-test-marker", config: ["id": "marker-b"]),
            ]
        )
        _ = try await cache.get(server.url("/a")).value

        XCTAssertEqual(mc_test_marker_get_request_count("marker-a"), 1)
        XCTAssertEqual(mc_test_marker_get_request_count("marker-b"), 1)
        XCTAssertEqual(mc_test_marker_get_request_count("default"), 0)
    }

    func testKeyRewriterPluginChangesCacheKey() async throws {
        let server = try makeServer(body: "rewriter-body")
        defer { server.stop() }

        let cache = makeCache(
            basePath: makeTempDir(),
            plugins: [
                NativeCustomCachePlugin(
                    type: "mc-test-key-rewriter",
                    config: ["prefix": "plug-"]
                )
            ]
        )

        let result = try await cache.get(server.url("/foo")).value
        XCTAssertNotNil(result)
        // The key-rewriter plugin prepends "plug-" to whatever cacheKey the
        // native core resolved, so the final stored key must start with it.
        XCTAssertTrue(
            result?.cacheKey.hasPrefix("plug-") ?? false,
            "expected key to start with 'plug-' but got '\(result?.cacheKey ?? "<nil>")'"
        )
    }

    func testUnregisteredPluginIsSkipped_cacheStillFunctional() async throws {
        let server = try makeServer(body: "skip-body")
        defer { server.stop() }

        // Pass a plugin whose factory is NOT registered. createNativeHandle()
        // returns nil, and MediaCache should tolerate that without crashing.
        let cache = makeCache(
            basePath: makeTempDir(),
            plugins: [
                NativeCustomCachePlugin(type: "mc-totally-unknown"),
                NativeCustomCachePlugin(type: "mc-test-marker", config: ["id": "tolerant"]),
            ]
        )
        _ = try await cache.get(server.url("/tolerant")).value

        XCTAssertEqual(mc_test_marker_get_request_count("tolerant"), 1)
    }

    // MARK: - A plugin that answers failures

    func testPluginAnswersAFailedGetWithItsFallback() async throws {
        let server = try makeServer(body: "placeholder-body")
        defer { server.stop() }
        let placeholder = server.url("/placeholder")
        mc_test_register_gatekeeper("/blocked/", placeholder)
        XCTAssertTrue(NativeCustomCachePlugin.isRegistered(type: "mc-test-gatekeeper"))

        let cache = makeCache(
            basePath: makeTempDir(),
            plugins: [NativeCustomCachePlugin(type: "mc-test-gatekeeper")]
        )
        let stored = try await cache.get(placeholder).value
        XCTAssertEqual(stored?.fromFallback, false)

        let answered = try await cache.get(server.url("/blocked/photo.jpg")).value
        XCTAssertEqual(answered?.fromFallback, true)
        XCTAssertEqual(answered?.fromCache, true)
        XCTAssertEqual(answered?.cacheKey, stored?.cacheKey)
        XCTAssertEqual(try answered.map { String(decoding: try $0.data(), as: UTF8.self) }, "placeholder-body")
    }

    // MARK: - A custom strategy

    func testCustomStrategyIsSelectedByTypeAndServesItsCachedCopy() async throws {
        let server = try makeServer(body: "strategy-body")
        let url = server.url("/strategy.bin")
        XCTAssertEqual(mc_test_register_stale_fallback(-1), 0)

        let cache = makeCache(basePath: makeTempDir(), plugins: [])
        let fetched = try await cache.get(url, strategy: .custom("mc-test-stale-fallback")).value
        XCTAssertEqual(fetched?.fromCache, false)
        XCTAssertEqual(try fetched.map { String(decoding: try $0.data(), as: UTF8.self) }, "strategy-body")

        server.stop()
        let cached = try await cache.get(url, strategy: .custom("mc-test-stale-fallback")).value
        XCTAssertEqual(cached?.fromCache, true)
        XCTAssertEqual(try cached.map { String(decoding: try $0.data(), as: UTF8.self) }, "strategy-body")
    }

    // MARK: - Helpers

    private func makeTempDir() -> String {
        let path = NSTemporaryDirectory() +
            "media-cache-plugin-tests-\(UUID().uuidString)"
        try? FileManager.default.createDirectory(
            atPath: path, withIntermediateDirectories: true)
        return path
    }

    private func makeCache(basePath: String,
                           plugins: [NativeCustomCachePlugin]) -> MediaCache {
        let cfg = CacheConfig(
            basePath: basePath,
            maxSizeBytes: 10 * 1024 * 1024,
            ttl: nil,
            plugins: plugins
        )
        return MediaCache(config: cfg)
    }

    private func makeServer(body: String) throws -> PluginTestHTTPServer {
        let s = PluginTestHTTPServer(body: body)
        try s.start()
        return s
    }
}

// ───────────────────────── Lightweight HTTP server ─────────────────────────
//
// Minimal stand-alone HTTP server tailored to these plugin tests. We keep it
// deliberately simple (one fixed body, always 200) so the tests stay focused
// on verifying plugin wiring, not fetcher state machines.

import Network

private final class PluginTestHTTPServer {
    private var listener: NWListener!
    private let queue = DispatchQueue(label: "plugin-tests-http", attributes: .concurrent)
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
