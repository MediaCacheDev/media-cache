import XCTest
@testable import MediaCacheKit

/// Verifies the Swift `Handle` facade — the per-item event surface that
/// bundles a resolved cache key with the cache so callers can subscribe
/// without juggling key strings.
///
/// Driven by `cache.put()` (which emits `cacheStored`) rather than HTTP
/// so these tests stay hermetic. The full download-lifecycle parity is
/// already covered by the C++ `DownloadProgressTest` suite.
final class HandleTests: XCTestCase {
    private var basePath: String!

    override func setUp() {
        super.setUp()
        basePath = NSTemporaryDirectory() + "mc_handle_\(UUID().uuidString)"
    }

    override func tearDown() {
        try? FileManager.default.removeItem(atPath: basePath)
        super.tearDown()
    }

    private func makeCache() -> MediaCache {
        MediaCache(config: CacheConfig(
            basePath: basePath,
            maxSizeBytes: 50_000_000,
            defaultStrategy: .cacheFirst
        ))
    }

    // ─── cacheKey resolver matches what get/put use internally ──────────

    func testCacheKeyResolverMatchesPutResult() {
        let cache = makeCache()
        let url = "https://example.com/match.bin"

        let resolvedKey = cache.cacheKey(forUrl: url)
        XCTAssertFalse(resolvedKey.isEmpty)

        // `put()` returns the cache key it stored under — must match.
        let stored = try? cache.put(url, data: Data([1, 2, 3]))
        XCTAssertEqual(stored, resolvedKey,
                       "cacheKey(forUrl:) must match the key used by put()")
    }

    func testCacheKeyResolver_RespectsExplicitCacheKey() {
        let cache = makeCache()
        let url = "https://example.com/x.bin"
        let opts = GetOptions(cacheKey: "my-explicit-key")
        XCTAssertEqual(cache.cacheKey(forUrl: url, options: opts), "my-explicit-key")
    }

    /// - The Handle's `key` matches the explicit `cacheKey`, NOT the URL.
    /// - A listener attached via the Handle fires when an event is emitted
    ///   under that explicit key.
    /// - A Handle built for the same URL but with NO explicit key gets a
    ///   different, URL-derived key, and does NOT receive that event.
    func testHandle_WithExplicitCacheKey_RoutesEventsCorrectly() {
        let cache = makeCache()
        let url = "https://example.com/round-trip.bin"

        let handleExplicit = cache.handle(for: url, options: GetOptions(cacheKey: "mykey"))
        let handleUrlDerived = cache.handle(for: url)

        XCTAssertEqual(handleExplicit.key, "mykey")
        XCTAssertNotEqual(handleUrlDerived.key, "mykey",
                          "URL-derived key must differ from the explicit one")

        let lock = NSLock()
        var explicitEvents: [CacheEvent] = []
        var urlEvents: [CacheEvent] = []
        let off1 = handleExplicit.on(EventType.cacheStored) { event in
            lock.lock(); defer { lock.unlock() }
            explicitEvents.append(event)
        }
        let off2 = handleUrlDerived.on(EventType.cacheStored) { event in
            lock.lock(); defer { lock.unlock() }
            urlEvents.append(event)
        }
        defer { off1(); off2() }

        // Drive a put with the SAME explicit key; only the explicit Handle
        // should hear it.
        _ = try? cache.put(url, data: Data([1, 2, 3]),
                           options: PutOptions(cacheKey: "mykey"))
        Thread.sleep(forTimeInterval: 0.05)

        lock.lock(); defer { lock.unlock() }
        XCTAssertEqual(explicitEvents.count, 1)
        XCTAssertEqual(explicitEvents.first?.key, "mykey")
        XCTAssertEqual(urlEvents.count, 0,
                       "URL-derived Handle wrongly received event for explicit cacheKey")
    }

    // ─── Handle.on() — per-key fan-out ───────────────────────────────────

    func testHandleOn_ReceivesPerKeyEvents() {
        let cache = makeCache()
        let url = "https://example.com/handle.bin"
        let handle = cache.handle(for: url)

        let stored = expectation(description: "cacheStored received")
        let received = NSLock()
        var events: [CacheEvent] = []
        let cancel = handle.on(EventType.cacheStored) { event in
            received.lock(); defer { received.unlock() }
            events.append(event)
            stored.fulfill()
        }
        defer { cancel() }

        _ = try? cache.put(url, data: Data(repeating: 0xAB, count: 1024))
        wait(for: [stored], timeout: 5.0)

        received.lock(); defer { received.unlock() }
        XCTAssertEqual(events.count, 1)
        XCTAssertEqual(events.first?.key, handle.key)
    }

    func testHandleOn_DoesNotReceiveEventsForOtherKeys() {
        let cache = makeCache()
        let urlA = "https://example.com/a"
        let urlB = "https://example.com/b"
        let handleA = cache.handle(for: urlA)

        let lock = NSLock()
        var aEvents: [CacheEvent] = []
        let cancel = handleA.on(EventType.cacheStored) { event in
            lock.lock(); defer { lock.unlock() }
            aEvents.append(event)
        }
        defer { cancel() }

        // Drive both stores; only A's event should reach handleA's listener.
        _ = try? cache.put(urlA, data: Data([1]))
        _ = try? cache.put(urlB, data: Data([2]))

        // Allow the C++ -> Obj-C++ -> Swift hop to drain.
        Thread.sleep(forTimeInterval: 0.05)

        lock.lock(); defer { lock.unlock() }
        XCTAssertEqual(aEvents.count, 1)
        XCTAssertEqual(aEvents.first?.key, handleA.key)
    }

    func testHandleOn_UnsubscribeStopsEvents() {
        let cache = makeCache()
        let url = "https://example.com/unsub.bin"
        let handle = cache.handle(for: url)

        let lock = NSLock()
        var count = 0
        let cancel = handle.on(EventType.cacheStored) { _ in
            lock.lock(); defer { lock.unlock() }
            count += 1
        }
        _ = try? cache.put(url, data: Data([1]))
        Thread.sleep(forTimeInterval: 0.05)

        cancel()
        _ = try? cache.put(url, data: Data([2]))
        Thread.sleep(forTimeInterval: 0.05)

        lock.lock(); defer { lock.unlock() }
        XCTAssertEqual(count, 1, "Cancelled listener still fired")
    }

    // ─── once() — async one-shot wait ────────────────────────────────────

    func testHandleOnce_ResolvesWithFirstMatchingEvent() async throws {
        let cache = makeCache()
        let url = "https://example.com/once.bin"
        let handle = cache.handle(for: url)

        async let event = handle.once(EventType.cacheStored, timeoutMs: 5_000)
        // Tiny sleep to let the once() task install its listener before
        // the synchronous put() fires the event.
        try await Task.sleep(nanoseconds: 50_000_000)
        _ = try? cache.put(url, data: Data([1, 2, 3]))

        let resolved = try await event
        XCTAssertEqual(resolved.type, EventType.cacheStored)
        XCTAssertEqual(resolved.key, handle.key)
    }

    // ─── hasListeners gate ───────────────────────────────────────────────

    func testHasListenersFor_ReflectsBothTiers() {
        let cache = makeCache()
        let key = cache.cacheKey(forUrl: "https://example.com/has.bin")

        XCTAssertFalse(cache.hasListeners(forKey: key, eventType: EventType.downloadProgress))

        let cancel1 = cache.onForKey(EventType.downloadProgress, key: key) { _ in }
        XCTAssertTrue(cache.hasListeners(forKey: key, eventType: EventType.downloadProgress))
        cancel1()
        XCTAssertFalse(cache.hasListeners(forKey: key, eventType: EventType.downloadProgress))

        // Cache-level listener wins for any key.
        let cancel2 = cache.on(EventType.downloadProgress) { _ in }
        XCTAssertTrue(cache.hasListeners(forKey: key, eventType: EventType.downloadProgress))
        XCTAssertTrue(cache.hasListeners(forKey: "anything-else", eventType: EventType.downloadProgress))
        cancel2()
    }
}
