import XCTest
@testable import MediaCacheKit

/// Collects records so a test can say what the SDK reported, not merely that it
/// did not crash. Thread-safe because the native bridge delivers from download
/// and eviction threads.
final class RecordingLogger: MediaCacheLogger, @unchecked Sendable {
    struct Record {
        let level: LogLevel
        let event: String
        let context: [String: Any]
    }

    private let lock = NSLock()
    private var records: [Record] = []

    func log(level: LogLevel, event: String, context: [String: Any]) {
        lock.lock(); defer { lock.unlock() }
        records.append(Record(level: level, event: event, context: context))
    }

    var all: [Record] {
        lock.lock(); defer { lock.unlock() }
        return records
    }

    func events(_ name: String) -> [Record] { all.filter { $0.event == name } }

    /// Polls, because native records arrive on their own threads.
    func waitFor(_ event: String, timeout: TimeInterval = 5) -> Record? {
        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline {
            if let hit = events(event).first { return hit }
            Thread.sleep(forTimeInterval: 0.02)
        }
        return nil
    }
}

// MARK: - The facade

final class LoggingFacadeTests: XCTestCase {

    func testRecordsBelowTheThresholdAreNotDelivered() {
        let sink = RecordingLogger()
        let log = MediaCacheLog(sink: sink, threshold: .warn)

        log.trace("t"); log.debug("d"); log.info("i")
        log.warn("w"); log.error("e")

        XCTAssertEqual(sink.all.map(\.event), ["w", "e"])
    }

    func testContextIsNotBuiltWhenTheLevelIsOff() {
        let sink = RecordingLogger()
        let log = MediaCacheLog(sink: sink, threshold: .warn)
        var built = 0

        log.debug("d", { built += 1; return [:] }())

        XCTAssertEqual(built, 0, "the autoclosure ran for a level nobody is listening to")
        log.warn("w", { built += 1; return [:] }())
        XCTAssertEqual(built, 1)
    }

    func testBoundFieldsRideOnEveryRecord() {
        let sink = RecordingLogger()
        let log = MediaCacheLog(sink: sink, threshold: .trace).with([LogFields.cacheKey: "k"])

        log.info("one")
        log.info("two", [LogFields.bytes: 4])

        XCTAssertEqual(sink.all.count, 2)
        XCTAssertEqual(sink.all[0].context[LogFields.cacheKey] as? String, "k")
        XCTAssertEqual(sink.all[1].context[LogFields.cacheKey] as? String, "k")
        XCTAssertEqual(sink.all[1].context[LogFields.bytes] as? Int, 4)
    }

    func testTheSilentLoggerEmitsNothing() {
        // Types constructed outside a cache use this; it must not need a sink.
        MediaCacheLog.silent.error("boom")
    }

    func testSerializedWrapperDeliversEveryRecordOnce() {
        let sink = RecordingLogger()
        let queue = DispatchQueue(label: "test.serialized")
        let serialized = sink.serialized(on: queue)

        DispatchQueue.concurrentPerform(iterations: 50) { i in
            serialized.log(level: .info, event: "e", context: [LogFields.count: i])
        }
        queue.sync {}

        XCTAssertEqual(sink.all.count, 50)
    }
}

// MARK: - Redaction

final class LoggingRedactionTests: XCTestCase {

    private func emit(_ context: [String: Any], redactUrls: Bool = true) -> [String: Any] {
        let sink = RecordingLogger()
        MediaCacheLog(sink: sink, threshold: .trace, redactUrls: redactUrls).info("e", context)
        return sink.all[0].context
    }

    func testSignedUrlsLoseTheirSignature() {
        let out = emit([
            LogFields.url: "https://cdn.example.com/a.mp4?X-Amz-Signature=deadbeef&X-Amz-Expires=900"
        ])
        XCTAssertEqual(out[LogFields.url] as? String, "https://cdn.example.com/a.mp4?…")
    }

    func testCredentialsInUserinfoGoToo() {
        let out = emit([LogFields.url: "https://user:pass@cdn.example.com/a.mp4?sig=x"])
        XCTAssertEqual(out[LogFields.url] as? String, "https://cdn.example.com/a.mp4?…")
    }

    /// The default cache key *is* the request URL, so a name-based rule alone
    /// leaks the signature on the first signed request.
    func testASignedUrlUsedAsACacheKeyIsRedactedToo() {
        let out = emit([LogFields.cacheKey: "https://cdn.example.com/a.mp4?X-Amz-Signature=deadbeef"])
        XCTAssertEqual(out[LogFields.cacheKey] as? String, "https://cdn.example.com/a.mp4?…")
    }

    func testPlainUrlsAndAppAuthoredKeysAreUntouched() {
        let out = emit([
            LogFields.url: "https://cdn.example.com/a.mp4",
            LogFields.cacheKey: "video?id=7",
            LogFields.reason: "why?",
        ])
        XCTAssertEqual(out[LogFields.url] as? String, "https://cdn.example.com/a.mp4")
        XCTAssertEqual(out[LogFields.cacheKey] as? String, "video?id=7")
        XCTAssertEqual(out[LogFields.reason] as? String, "why?")
    }

    func testItCanBeTurnedOffForLocalDebugging() {
        let raw = "https://cdn.example.com/a.mp4?X-Amz-Signature=deadbeef"
        let out = emit([LogFields.url: raw], redactUrls: false)
        XCTAssertEqual(out[LogFields.url] as? String, raw)
    }
}

// MARK: - The native bridge

final class NativeLoggingBridgeTests: XCTestCase {

    private var basePath: String!

    override func setUp() {
        super.setUp()
        basePath = NSTemporaryDirectory() + "mc_log_\(ProcessInfo.processInfo.globallyUniqueString)"
    }

    override func tearDown() {
        try? FileManager.default.removeItem(atPath: basePath)
        super.tearDown()
    }

    private func makeCache(
        logger: MediaCacheLogger?,
        level: LogLevel = .debug,
        forwardTrace: Bool = false
    ) -> MediaCache {
        MediaCache(config: CacheConfig(
            basePath: basePath,
            maxSizeBytes: 4 * 1024 * 1024,
            logLevel: level,
            logger: logger,
            forwardTrace: forwardTrace
        ))
    }

    func testCoreLifecycleRecordsReachASwiftLogger() {
        let sink = RecordingLogger()
        var cache: MediaCache? = makeCache(logger: sink, level: .info)

        // Construction is logged from inside the C++ constructor, which is why
        // the logger is installed before the cache exists rather than after.
        let created = sink.waitFor(LogEvents.lifecycleCreated)
        XCTAssertNotNil(created, "no lifecycle.created — the callback was not installed in time")
        XCTAssertEqual(created?.level, .info)
        XCTAssertEqual(created?.context[LogFields.basePath] as? String, basePath)

        cache = nil
        XCTAssertNotNil(sink.waitFor(LogEvents.lifecycleDestroyed),
                        "teardown records need the bridge to outlive the cache")
        _ = cache
    }

    func testFieldsKeepTheirTypesAcrossTheBoundary() {
        let sink = RecordingLogger()
        let cache = makeCache(logger: sink, level: .info)
        defer { _ = cache }

        guard let created = sink.waitFor(LogEvents.lifecycleCreated) else {
            return XCTFail("no record to inspect")
        }
        // An int that arrives as a string means the marshalling lost the type
        // and every numeric filter in the host's log pipeline breaks.
        XCTAssertTrue(created.context[LogFields.maxSizeBytes] is NSNumber)
        XCTAssertEqual((created.context[LogFields.maxSizeBytes] as? NSNumber)?.int64Value,
                       4 * 1024 * 1024)
    }

    func testTheNativeLevelGateHoldsBeforeTheBridge() {
        let sink = RecordingLogger()
        let cache = makeCache(logger: sink, level: .error)
        defer { _ = cache }

        Thread.sleep(forTimeInterval: 0.2)
        XCTAssertTrue(sink.events(LogEvents.lifecycleCreated).isEmpty,
                      "an info record crossed a bridge configured for error only")
    }

    func testATrapdoorLoggerDoesNotTakeDownTheCache() {
        struct ThrowingLogger: MediaCacheLogger {
            func log(level: LogLevel, event: String, context: [String: Any]) {
                NSException(name: .genericException, reason: "sink is broken", userInfo: nil).raise()
            }
        }
        let cache = makeCache(logger: ThrowingLogger(), level: .debug)
        // If the raise unwound into C++ this would never return.
        XCTAssertFalse(cache.has("nothing"))
    }

    func testANilLoggerLeavesTheCoreOnTheUnifiedLog() {
        // No sink installed: the core must not call into Swift at all, and the
        // cache must still work.
        let cache = makeCache(logger: nil, level: .debug)
        XCTAssertFalse(cache.has("nothing"))
    }

    func testRedactionAppliesToRecordsFromTheCore() {
        let sink = RecordingLogger()
        let cache = makeCache(logger: sink, level: .debug)
        defer { _ = cache }

        _ = cache.get("https://cdn.example.invalid/a.mp4?X-Amz-Signature=deadbeef",
                      options: GetOptions(strategy: .cacheOnly))
        Thread.sleep(forTimeInterval: 0.3)

        for record in sink.all {
            for (key, value) in record.context {
                guard let text = value as? String else { continue }
                XCTAssertFalse(text.contains("deadbeef"),
                               "\(record.event) leaked a signature in \(key)")
            }
        }
    }
}
