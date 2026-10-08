import XCTest
@testable import MediaCacheKit

/// Unit tests for ``ProgressCadence`` - the subscription-driven native
/// producer-cadence aggregator (design §10.6). Pure Swift, no C++ bridge: it
/// collapses many `everyMs` subscriptions into a single resolved interval per
/// `(kind, key)` (min across per-key subscribers + global floor) and pushes only
/// the diffs.
///
/// Mirrors the RN `progress-cadence.test.ts` and the Kotlin
/// `ProgressCadenceTest.kt` matrices so the three aggregators stay behaviourally
/// identical. The native bridge plumbing (Swift → MCNativeCache → C++) is
/// exercised by the C++/C-ABI suite.
final class ProgressCadenceTests: XCTestCase {
    private let kindDownload: Int32 = 0
    private let kindCache: Int32 = 1

    /// Records the push/clear calls the aggregator emits.
    private final class Recorder: @unchecked Sendable {
        var pushed: [(Int32, String, Int32)] = []
        var cleared: [(Int32, String)] = []
        lazy var cadence = ProgressCadence(
            push: { [weak self] kind, cacheKey, interval in self?.pushed.append((kind, cacheKey, interval)) },
            clear: { [weak self] kind, cacheKey in self?.cleared.append((kind, cacheKey)) }
        )
    }

    func testPushesPerKeyIntervalOnFirstSubscribe() {
        let r = Recorder()
        _ = r.cadence.register(kind: kindDownload, cacheKey: "a.mp4", everyMs: 100)
        XCTAssertEqual(r.pushed.count, 1)
        XCTAssertEqual(r.pushed[0].0, kindDownload)
        XCTAssertEqual(r.pushed[0].1, "a.mp4")
        XCTAssertEqual(r.pushed[0].2, 100)
    }

    func testIgnoresNonPositiveEveryMs() {
        let r = Recorder()
        let dispose = r.cadence.register(kind: kindDownload, cacheKey: "a.mp4", everyMs: 0)
        XCTAssertTrue(r.pushed.isEmpty)
        dispose() // inert
        XCTAssertTrue(r.pushed.isEmpty)
    }

    func testPushesOnlyWhenResolvedMinMovesFiner() {
        let r = Recorder()
        _ = r.cadence.register(kind: kindDownload, cacheKey: "a.mp4", everyMs: 100)
        _ = r.cadence.register(kind: kindDownload, cacheKey: "a.mp4", everyMs: 200) // coarser → no push
        _ = r.cadence.register(kind: kindDownload, cacheKey: "a.mp4", everyMs: 50)  // finer → push 50
        XCTAssertEqual(r.pushed.map { $0.2 }, [100, 50])
    }

    func testRelaxesToNextFinestWhenFastestLeaves() {
        let r = Recorder()
        _ = r.cadence.register(kind: kindDownload, cacheKey: "a.mp4", everyMs: 200)
        let offFast = r.cadence.register(kind: kindDownload, cacheKey: "a.mp4", everyMs: 50)
        offFast()
        XCTAssertEqual(r.pushed.map { $0.2 }, [200, 50, 200])
    }

    func testIdempotentDisposer() {
        let r = Recorder()
        _ = r.cadence.register(kind: kindDownload, cacheKey: "a.mp4", everyMs: 200)
        let offFast = r.cadence.register(kind: kindDownload, cacheKey: "a.mp4", everyMs: 50)
        offFast()
        offFast() // second call must be a no-op - no extra relax
        XCTAssertEqual(r.pushed.map { $0.2 }, [200, 50, 200])
    }

    func testClearsKeyOnceLastObserverLeaves() {
        let r = Recorder()
        let a = r.cadence.register(kind: kindDownload, cacheKey: "a.mp4", everyMs: 50)
        let b = r.cadence.register(kind: kindDownload, cacheKey: "a.mp4", everyMs: 50)
        a()
        XCTAssertTrue(r.cleared.isEmpty) // still one live
        b()
        XCTAssertEqual(r.cleared.count, 1)
        XCTAssertEqual(r.cleared[0].0, kindDownload)
        XCTAssertEqual(r.cleared[0].1, "a.mp4")
    }

    func testKeylessRequestPushesGlobalFloor() {
        let r = Recorder()
        _ = r.cadence.register(kind: kindDownload, cacheKey: nil, everyMs: 75)
        XCTAssertEqual(r.pushed.count, 1)
        XCTAssertEqual(r.pushed[0].1, "*")
        XCTAssertEqual(r.pushed[0].2, 75)
    }

    func testCombinesGlobalFloorWithFinerPerKey() {
        let r = Recorder()
        _ = r.cadence.register(kind: kindDownload, cacheKey: nil, everyMs: 500)
        _ = r.cadence.register(kind: kindDownload, cacheKey: "a.mp4", everyMs: 40) // min(500,40)=40
        XCTAssertTrue(r.pushed.contains { $0.1 == "*" && $0.2 == 500 })
        XCTAssertTrue(r.pushed.contains { $0.1 == "a.mp4" && $0.2 == 40 })
    }

    func testRepushesPerKeyWhenGlobalFloorChanges() {
        let r = Recorder()
        _ = r.cadence.register(kind: kindDownload, cacheKey: nil, everyMs: 500)
        _ = r.cadence.register(kind: kindDownload, cacheKey: "a.mp4", everyMs: 300) // min(500,300)=300
        _ = r.cadence.register(kind: kindDownload, cacheKey: nil, everyMs: 80)      // finer global
        XCTAssertTrue(r.pushed.contains { $0.1 == "*" && $0.2 == 80 })
        XCTAssertTrue(r.pushed.contains { $0.1 == "a.mp4" && $0.2 == 80 })
    }

    func testKindsAreIndependent() {
        let r = Recorder()
        _ = r.cadence.register(kind: kindDownload, cacheKey: "a.mp4", everyMs: 100)
        _ = r.cadence.register(kind: kindCache, cacheKey: "a.mp4", everyMs: 50)
        XCTAssertEqual(r.pushed.count, 2)
        XCTAssertTrue(r.pushed.contains { $0.0 == kindDownload && $0.2 == 100 })
        XCTAssertTrue(r.pushed.contains { $0.0 == kindCache && $0.2 == 50 })
    }

    func testPerKeyFallsBackToGlobalAndIsClearedWhenOwnSubLeaves() {
        let r = Recorder()
        _ = r.cadence.register(kind: kindDownload, cacheKey: nil, everyMs: 200)
        let offCacheKey = r.cadence.register(kind: kindDownload, cacheKey: "a.mp4", everyMs: 50)
        offCacheKey() // a.mp4's own sub gone → falls back to global; per-key override cleared
        XCTAssertTrue(r.pushed.contains { $0.1 == "*" && $0.2 == 200 })
        XCTAssertTrue(r.cleared.contains { $0.1 == "a.mp4" })
    }
}
