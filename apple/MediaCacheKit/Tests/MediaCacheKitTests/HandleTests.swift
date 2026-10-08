import XCTest
@testable import MediaCacheKit

/// Verifies the Swift `Handle` facade - the per-item event surface that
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
            strategy: .cacheFirst
        ))
    }

    // ─── cacheKey resolver matches what get/put use internally ──────────

    func testCacheKeyResolverMatchesPutResult() {
        let cache = makeCache()
        let url = "https://example.com/match.bin"

        let resolvedCacheKey = cache.cacheKey(forUrl: url)
        XCTAssertFalse(resolvedCacheKey.isEmpty)

        // `put()` returns the cache key it stored under - must match.
        let stored = try? cache.put(url, data: Data([1, 2, 3]))
        XCTAssertEqual(stored, resolvedCacheKey,
                       "cacheKey(forUrl:) must match the key used by put()")
    }

    func testCacheKeyResolver_RespectsExplicitCacheKey() {
        let cache = makeCache()
        let url = "https://example.com/x.bin"
        let opts = GetOptions(cacheKey: "my-explicit-key")
        XCTAssertEqual(cache.cacheKey(forUrl: url, options: opts), "my-explicit-key")
    }

    /// - The Handle's `cacheKey` matches the explicit `cacheKey`, NOT the URL.
    /// - A listener attached via the Handle fires when an event is emitted
    ///   under that explicit key.
    /// - A Handle built for the same URL but with NO explicit key gets a
    ///   different, URL-derived key, and does NOT receive that event.
    func testHandle_WithExplicitCacheKey_RoutesEventsCorrectly() {
        let cache = makeCache()
        let url = "https://example.com/round-trip.bin"

        let handleExplicit = cache.handle(for: url, options: GetOptions(cacheKey: "mykey"))
        let handleUrlDerived = cache.handle(for: url)

        XCTAssertEqual(handleExplicit.cacheKey, "mykey")
        XCTAssertNotEqual(handleUrlDerived.cacheKey, "mykey",
                          "URL-derived key must differ from the explicit one")

        let explicitEvents = EventBox()
        let urlEvents = EventBox()
        let off1 = handleExplicit.on(EventType.cacheStored) { event in
            explicitEvents.append(event)
        }
        let off2 = handleUrlDerived.on(EventType.cacheStored) { event in
            urlEvents.append(event)
        }
        defer { off1(); off2() }

        // Drive a put with the SAME explicit key; only the explicit Handle
        // should hear it.
        _ = try? cache.put(url, data: Data([1, 2, 3]),
                           options: PutOptions(cacheKey: "mykey"))
        Thread.sleep(forTimeInterval: 0.05)

        let explicit = explicitEvents.snapshot()
        let url0 = urlEvents.snapshot()
        XCTAssertEqual(explicit.count, 1)
        XCTAssertEqual(explicit.first?.cacheKey, "mykey")
        XCTAssertEqual(url0.count, 0,
                       "URL-derived Handle wrongly received event for explicit cacheKey")
    }

    // ─── Handle.on() - per-key fan-out ───────────────────────────────────

    func testHandleOn_ReceivesPerKeyEvents() {
        let cache = makeCache()
        let url = "https://example.com/handle.bin"
        let handle = cache.handle(for: url)

        let stored = expectation(description: "cacheStored received")
        let events = EventBox()
        let cancel = handle.on(EventType.cacheStored) { event in
            events.append(event)
            stored.fulfill()
        }
        defer { cancel() }

        _ = try? cache.put(url, data: Data(repeating: 0xAB, count: 1024))
        wait(for: [stored], timeout: 5.0)

        let snap = events.snapshot()
        XCTAssertEqual(snap.count, 1)
        XCTAssertEqual(snap.first?.cacheKey, handle.cacheKey)
    }

    func testHandleOn_DoesNotReceiveEventsForOtherKeys() {
        let cache = makeCache()
        let urlA = "https://example.com/a"
        let urlB = "https://example.com/b"
        let handleA = cache.handle(for: urlA)

        let aEvents = EventBox()
        let cancel = handleA.on(EventType.cacheStored) { event in
            aEvents.append(event)
        }
        defer { cancel() }

        // Drive both stores; only A's event should reach handleA's listener.
        _ = try? cache.put(urlA, data: Data([1]))
        _ = try? cache.put(urlB, data: Data([2]))

        // Allow the C++ -> Obj-C++ -> Swift hop to drain.
        Thread.sleep(forTimeInterval: 0.05)

        let snap = aEvents.snapshot()
        XCTAssertEqual(snap.count, 1)
        XCTAssertEqual(snap.first?.cacheKey, handleA.cacheKey)
    }

    func testHandleOn_UnsubscribeStopsEvents() {
        let cache = makeCache()
        let url = "https://example.com/unsub.bin"
        let handle = cache.handle(for: url)

        let counter = CounterBox()
        let cancel = handle.on(EventType.cacheStored) { _ in
            counter.increment()
        }
        _ = try? cache.put(url, data: Data([1]))
        Thread.sleep(forTimeInterval: 0.05)

        cancel()
        _ = try? cache.put(url, data: Data([2]))
        Thread.sleep(forTimeInterval: 0.05)

        XCTAssertEqual(counter.value, 1, "Cancelled listener still fired")
    }

    // ─── once() - async one-shot wait ────────────────────────────────────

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
        XCTAssertEqual(resolved.cacheKey, handle.cacheKey)
    }

    // ─── hasListeners gate ───────────────────────────────────────────────

    func testHasListenersFor_ReflectsBothTiers() {
        let cache = makeCache()
        let cacheKey = cache.cacheKey(forUrl: "https://example.com/has.bin")

        XCTAssertFalse(cache.hasListeners(forCacheKey: cacheKey, eventType: EventType.downloadProgress))

        let cancel1 = cache.onForCacheKey(EventType.downloadProgress, cacheKey: cacheKey) { _ in }
        XCTAssertTrue(cache.hasListeners(forCacheKey: cacheKey, eventType: EventType.downloadProgress))
        cancel1()
        XCTAssertFalse(cache.hasListeners(forCacheKey: cacheKey, eventType: EventType.downloadProgress))

        // Cache-level listener wins for any key.
        let cancel2 = cache.on(EventType.downloadProgress) { _ in }
        XCTAssertTrue(cache.hasListeners(forCacheKey: cacheKey, eventType: EventType.downloadProgress))
        XCTAssertTrue(cache.hasListeners(forCacheKey: "anything-else", eventType: EventType.downloadProgress))
        cancel2()
    }
}

// MARK: - Test helpers
//
// `cache.on()` callbacks fire from the C++ event-emitter thread, so the
// closures the listeners install are `@Sendable`. Mutating a captured `var`
// from those closures is a hard error under Swift 6 - even if a manual
// `NSLock` guards the mutation, the compiler can't see that. Wrapping the
// state in a small `final class @unchecked Sendable` reference type with
// a private lock makes the mutation a method call on a reference (no
// captured-var write) and silences the warning while keeping the same
// thread-safety guarantee.

private final class EventBox: @unchecked Sendable {
    private let lock = NSLock()
    private var _items: [CacheEvent] = []
    func append(_ event: CacheEvent) {
        lock.lock(); defer { lock.unlock() }
        _items.append(event)
    }
    func snapshot() -> [CacheEvent] {
        lock.lock(); defer { lock.unlock() }
        return _items
    }
}

private final class CounterBox: @unchecked Sendable {
    private let lock = NSLock()
    private var _value: Int = 0
    func increment() {
        lock.lock(); defer { lock.unlock() }
        _value += 1
    }
    var value: Int {
        lock.lock(); defer { lock.unlock() }
        return _value
    }
}
