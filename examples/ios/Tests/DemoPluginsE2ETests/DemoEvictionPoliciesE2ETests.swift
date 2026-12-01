// End-to-end eviction-policy tests for examples/ios.
//
// Sibling to `DemoPluginsE2ETests.swift` - exercises the custom
// `IEvictionPolicy` factory registry instead of the `CachePlugin` hook
// path, but using the exact same distribution-faithful integration
// shape: `MediaCacheKit` consumed purely as a SwiftPM package, demo
// policies compiled into the `DemoPlugins` target from the shared
// `tester-plugins/demo_eviction_policies.cpp` source, factories auto-
// registered via `__attribute__((constructor))` at dyld load time.
//
// Three test cases mirror the Android `EvictionPolicyE2ETest.kt`:
// sanity / priority-prefix behavioral / evict-none behavioral.

import XCTest
import DemoPlugins
import MediaCacheKit

final class DemoEvictionPoliciesE2ETests: XCTestCase {

    override func setUp() {
        super.setUp()
        mc_demo_policy_reset_counters()
    }

    // MARK: - Sanity: library loaded + factories registered

    func testPoliciesLibraryLoaded() {
        XCTAssertEqual(
            mc_demo_policies_loaded(), 1,
            "DemoPlugins target is not linked; __attribute__((constructor)) " +
            "in demo_eviction_policies.cpp did not run"
        )
        for typeName in ["fifo", "priority-prefix", "evict-none"] {
            XCTAssertTrue(
                NativeCustomEvictionPolicy.isRegistered(type: typeName),
                "expected eviction-policy factory '\(typeName)' to be registered"
            )
        }
    }

    // MARK: - Priority-prefix: protected entries survive eviction

    func testPriorityPrefixPolicyProtectsConfiguredPrefix() async throws {
        // 1 MiB per asset, cache capped at ~3.5 MiB → the fourth asset
        // MUST push the budget over and force eviction. `priority-prefix`
        // is configured to shield keys beginning with `pinned/`, so the
        // two pinned/* entries must survive while at least one `free/*`
        // entry is evicted first.
        let oneMiBBody = String(repeating: "x", count: 1 * 1024 * 1024)
        let server = try makeServer(body: oneMiBBody)
        defer { server.stop() }

        let cache = makeCache(
            maxSizeBytes: 3 * 1024 * 1024 + 512 * 1024,
            evictionPolicy: NativeCustomEvictionPolicy(
                type: "priority-prefix",
                config: ["protectedPrefix": "pinned/"]
            )
        )

        _ = try await cache.get(server.url("/a"), options: GetOptions(cacheKey: "pinned/a")).value
        _ = try await cache.get(server.url("/b"), options: GetOptions(cacheKey: "pinned/b")).value
        _ = try await cache.get(server.url("/c"), options: GetOptions(cacheKey: "free/c")).value
        _ = try await cache.get(server.url("/d"), options: GetOptions(cacheKey: "free/d")).value

        XCTAssertTrue(cache.has("pinned/a"), "pinned/a should survive eviction")
        XCTAssertTrue(cache.has("pinned/b"), "pinned/b should survive eviction")
        XCTAssertFalse(
            cache.has("free/c") && cache.has("free/d"),
            "expected at least one 'free/' key to have been evicted"
        )
        XCTAssertGreaterThanOrEqual(
            mc_demo_policy_created_count("priority-prefix"), 1,
            "expected the priority-prefix factory to have been invoked at least once"
        )
        XCTAssertGreaterThanOrEqual(
            mc_demo_policy_candidates_count("priority-prefix"), 1,
            "expected priority-prefix to have produced a non-empty candidate list"
        )
    }

    // MARK: - Evict-none: engine honours empty candidate list

    func testEvictNonePolicyPreventsAllEviction() async throws {
        let oneMiBBody = String(repeating: "y", count: 1 * 1024 * 1024)
        let server = try makeServer(body: oneMiBBody)
        defer { server.stop() }

        let cache = makeCache(
            maxSizeBytes: 2 * 1024 * 1024 + 512 * 1024,  // ~2.5 MiB
            evictionPolicy: NativeCustomEvictionPolicy(type: "evict-none")
        )

        _ = try await cache.get(server.url("/a"), options: GetOptions(cacheKey: "a")).value
        _ = try await cache.get(server.url("/b"), options: GetOptions(cacheKey: "b")).value
        _ = try await cache.get(server.url("/c"), options: GetOptions(cacheKey: "c")).value
        _ = try await cache.get(server.url("/d"), options: GetOptions(cacheKey: "d")).value

        // All four MUST remain - the policy refuses to surrender any
        // candidate, so the eviction pass has nothing to remove even
        // though we're over the size budget.
        for cacheKey in ["a", "b", "c", "d"] {
            XCTAssertTrue(
                cache.has(cacheKey),
                "expected key '\(cacheKey)' to survive because evict-none returned no candidates"
            )
        }
        XCTAssertEqual(
            mc_demo_policy_candidates_count("evict-none"), 0,
            "evict-none must never return a non-empty candidate list"
        )
        XCTAssertGreaterThanOrEqual(
            mc_demo_policy_created_count("evict-none"), 1,
            "expected the evict-none factory to have been invoked at least once"
        )
    }

    // MARK: - Helpers

    private func makeTempDir() -> String {
        let path = NSTemporaryDirectory() +
            "media-cache-demo-policy-tests-\(UUID().uuidString)"
        try? FileManager.default.createDirectory(
            atPath: path, withIntermediateDirectories: true)
        return path
    }

    private func makeCache(
        maxSizeBytes: Int64 = 10 * 1024 * 1024,
        evictionPolicy: NativeCustomEvictionPolicy
    ) -> MediaCache {
        let cfg = CacheConfig(
            basePath: makeTempDir(),
            maxSizeBytes: maxSizeBytes,
            ttl: nil,
            evictionPolicy: evictionPolicy
        )
        return MediaCache(config: cfg)
    }

    private func makeServer(body: String) throws -> DemoPoliciesHTTPServer {
        let s = DemoPoliciesHTTPServer(body: body)
        try s.start()
        return s
    }
}

// ───────────────────────── Lightweight HTTP server ─────────────────────────
//
// Kept local to this suite - same shape as the plugin tests' embedded
// server, separate instance so the two suites can run in parallel
// without port sharing.

import Network

private final class DemoPoliciesHTTPServer {
    private var listener: NWListener!
    private let queue = DispatchQueue(label: "demo-policies-http", attributes: .concurrent)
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
