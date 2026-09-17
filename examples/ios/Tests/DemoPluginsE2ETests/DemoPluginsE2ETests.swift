// End-to-end plugin tests for test-app-ios.
//
// These tests verify that a user-authored C++ `CachePlugin` subclass -
// dropped into the app target via the shared `tester-plugins/` source tree
// - is picked up by MediaCacheKit exactly the way a real consumer's
// integration would be. The `DemoPlugins` SwiftPM target compiles
// `demo_plugins.cpp` once at package-build time, its
// `__attribute__((constructor))` fires when the test binary loads, and
// from then on `NativeCustomCachePlugin(type: "xor-encrypt", ...)` just
// works.
//
// Importantly, test-app-ios depends on MediaCacheKit purely as an
// external SwiftPM package. No private headers, no symlinks into the SDK,
// no internal test helpers. This is the distribution-faithful integration
// path.

import XCTest
import DemoPlugins
import MediaCacheKit

final class DemoPluginsE2ETests: XCTestCase {

    override func setUp() {
        super.setUp()
        mc_demo_reset_counters()
    }

    // MARK: - Sanity: library loaded + factories registered

    func testPluginsLibraryLoaded() {
        XCTAssertEqual(
            mc_demo_plugins_loaded(), 1,
            "DemoPlugins target is not linked; __attribute__((constructor)) did not run"
        )
        for typeName in ["xor-encrypt", "hook-counter", "key-prefix", "evict-veto"] {
            XCTAssertTrue(
                NativeCustomCachePlugin.isRegistered(type: typeName),
                "expected factory '\(typeName)' to be registered"
            )
        }
    }

    // MARK: - XOR round-trip (cacheWillWrite + cacheWillRead)

    func testXorEncryptWritesCiphertextOnMiss_andDecryptsOnHit() async throws {
        // 4-byte payload keeps the assertion code trivial; the XOR key 0x42
        // matches the plugin default in demo_plugins.cpp.
        let server = try makeServer(body: "ABCD")
        defer { server.stop() }

        let cache = makeCache(plugins: [
            NativeCustomCachePlugin(type: "xor-encrypt", config: ["key": 0x42]),
            NativeCustomCachePlugin(type: "hook-counter"),
        ])

        let url = server.url("/xor")

        // First get: cold miss → cacheWillWrite fires → on-disk file is
        // ciphertext. (cacheWillRead does NOT fire on a miss by contract.)
        guard let first = (try await cache.get(url).value) else {
            return XCTFail("expected first get() to succeed")
        }
        XCTAssertFalse(first.fromCache)
        let afterWrite = try Data(contentsOf: URL(fileURLWithPath: first.src))
        XCTAssertEqual(afterWrite.count, 4)
        XCTAssertEqual(afterWrite[0], UInt8(ascii: "A") ^ 0x42)
        XCTAssertEqual(afterWrite[3], UInt8(ascii: "D") ^ 0x42)
        XCTAssertEqual(mc_demo_get_counter("cacheWillWrite"), 1)
        XCTAssertEqual(mc_demo_get_counter("cacheWillRead"), 0)

        // Second get: hit → cacheWillRead fires → XOR self-inverts back to
        // plaintext on disk.
        guard let second = (try await cache.get(url).value) else {
            return XCTFail("expected second get() to succeed")
        }
        XCTAssertTrue(second.fromCache)
        let afterRead = try Data(contentsOf: URL(fileURLWithPath: second.src))
        XCTAssertEqual(String(data: afterRead, encoding: .utf8), "ABCD")
        XCTAssertEqual(mc_demo_get_counter("cacheWillWrite"), 1)
        XCTAssertEqual(mc_demo_get_counter("cacheWillRead"), 1)

        XCTAssertEqual(mc_demo_get_counter("requestWillStart"), 2)
    }

    // MARK: - Key-prefix (cacheKeyWillResolve)

    func testKeyPrefixPluginRewritesCacheKey() async throws {
        let server = try makeServer(body: "prefix-body")
        defer { server.stop() }

        let cache = makeCache(plugins: [
            NativeCustomCachePlugin(type: "key-prefix", config: ["prefix": "demo/"]),
            NativeCustomCachePlugin(type: "hook-counter"),
        ])

        guard let result = (try await cache.get(server.url("/asset")).value) else {
            return XCTFail("expected get() to succeed")
        }
        XCTAssertTrue(
            result.key.hasPrefix("demo/"),
            "expected key to start with 'demo/' but got '\(result.key)'"
        )
        XCTAssertGreaterThanOrEqual(mc_demo_get_counter("cacheKeyWillResolve"), 1)
        XCTAssertTrue(cache.has(result.key))
    }

    // MARK: - Eviction veto (cacheWillEvict)

    func testEvictionVetoProtectsConfiguredKeys() async throws {
        // 1 MiB per asset, cache capped at ~3.5 MiB → pinned/ entries must
        // survive eviction even when a fourth asset pushes the budget.
        let oneMiBBody = String(repeating: "x", count: 1 * 1024 * 1024)
        let server = try makeServer(body: oneMiBBody)
        defer { server.stop() }

        let cache = makeCache(
            maxSizeBytes: 3 * 1024 * 1024 + 512 * 1024,
            plugins: [
                NativeCustomCachePlugin(
                    type: "evict-veto",
                    config: ["protectedPrefix": "pinned/"]
                ),
                NativeCustomCachePlugin(type: "hook-counter"),
            ]
        )

        _ = try await cache.get(server.url("/a"), options: GetOptions(cacheKey: "pinned/a")).value
        _ = try await cache.get(server.url("/b"), options: GetOptions(cacheKey: "pinned/b")).value
        _ = try await cache.get(server.url("/c"), options: GetOptions(cacheKey: "free/c")).value

        // Fourth entry forces eviction.
        _ = try await cache.get(server.url("/d"), options: GetOptions(cacheKey: "free/d")).value

        XCTAssertTrue(cache.has("pinned/a"), "pinned/a should survive eviction")
        XCTAssertTrue(cache.has("pinned/b"), "pinned/b should survive eviction")
        XCTAssertFalse(
            cache.has("free/c") && cache.has("free/d"),
            "expected at least one 'free/' key to have been evicted"
        )
        XCTAssertGreaterThanOrEqual(mc_demo_get_counter("cacheWillEvict"), 1)
    }

    // MARK: - Helpers

    private func makeTempDir() -> String {
        let path = NSTemporaryDirectory() +
            "media-cache-demo-plugin-tests-\(UUID().uuidString)"
        try? FileManager.default.createDirectory(
            atPath: path, withIntermediateDirectories: true)
        return path
    }

    private func makeCache(
        maxSizeBytes: Int64 = 10 * 1024 * 1024,
        plugins: [NativeCustomCachePlugin]
    ) -> MediaCache {
        let cfg = CacheConfig(
            basePath: makeTempDir(),
            maxSizeBytes: maxSizeBytes,
            defaultTTL: nil,
            plugins: plugins
        )
        return MediaCache(config: cfg)
    }

    private func makeServer(body: String) throws -> DemoPluginsHTTPServer {
        let s = DemoPluginsHTTPServer(body: body)
        try s.start()
        return s
    }
}

// ───────────────────────── Lightweight HTTP server ─────────────────────────
//
// Kept local to this suite so these tests don't depend on the SDK's own
// internal test helpers - faithful to the "consumer only uses the public
// MediaCacheKit API" model.

import Network

private final class DemoPluginsHTTPServer {
    private var listener: NWListener!
    private let queue = DispatchQueue(label: "demo-plugins-http", attributes: .concurrent)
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
