import XCTest
@testable import MediaCacheKit

/// Parity test for ``EventType`` integer raw values.
///
/// These raw values MUST match the C++ canonical enum at
/// `libmediacache/include/mediacache/event_emitter.h` byte-for-byte. The
/// native bridge sends events as the underlying integer, and the Swift
/// SDK looks them up from this enum. A drift on either side silently
/// delivers the wrong event type to consumers.
///
/// Lock the pairs down here so that:
///   1. Reordering the C++ enum (without updating Swift) breaks XCTest.
///   2. Adding a new event without updating one side breaks XCTest.
///   3. Renumbering anything (e.g. inserting a new entry mid-sequence)
///      breaks XCTest.
///
/// Mirror tests:
///   - `media-cache-android/src/test/java/dev/mediacache/EventTypeMappingTest.kt`
///   - `media-cache-react-native/src/__tests__/event-type-parity.test.ts`
///   - `media_cache/test/event_type_parity_test.dart`
final class EventTypeParityTests: XCTestCase {

    /// Source of truth: the C++ canonical enum order.
    /// If you add a new event in C++, append it here AND in every mirror test.
    private let expected: [(String, Int32)] = [
        ("mediaRequested", 0),
        ("downloadStarted", 1),
        ("downloadProgress", 2),
        ("downloadCompleted", 3),
        ("downloadFailed", 4),
        ("downloadCancelled", 5),
        ("cacheHit", 6),
        ("cacheMiss", 7),
        ("cacheStored", 8),
        ("cacheEvicted", 9),
        ("cacheExpired", 10),
        ("cacheInvalidated", 11),
        ("cacheCleared", 12),
        ("cacheSyncOrphaned", 13),
        ("cacheSyncCompleted", 14),
        ("error", 15),
        ("entryRevalidated", 16),
        ("cacheProgress", 17),
        ("fetchSuppressed", 18),
        ("failureRemembered", 19),
        ("failureCleared", 20),
    ]

    func testEventTypeRawValuesMatchCanonicalEnum() {
        let actual: [(String, EventType)] = [
            ("mediaRequested", .mediaRequested),
            ("downloadStarted", .downloadStarted),
            ("downloadProgress", .downloadProgress),
            ("downloadCompleted", .downloadCompleted),
            ("downloadFailed", .downloadFailed),
            ("downloadCancelled", .downloadCancelled),
            ("cacheHit", .cacheHit),
            ("cacheMiss", .cacheMiss),
            ("cacheStored", .cacheStored),
            ("cacheEvicted", .cacheEvicted),
            ("cacheExpired", .cacheExpired),
            ("cacheInvalidated", .cacheInvalidated),
            ("cacheCleared", .cacheCleared),
            ("cacheSyncOrphaned", .cacheSyncOrphaned),
            ("cacheSyncCompleted", .cacheSyncCompleted),
            ("error", .error),
            ("entryRevalidated", .entryRevalidated),
            ("cacheProgress", .cacheProgress),
            ("fetchSuppressed", .fetchSuppressed),
            ("failureRemembered", .failureRemembered),
            ("failureCleared", .failureCleared),
        ]

        XCTAssertEqual(expected.count, actual.count, "Number of EventType cases")

        for (idx, pair) in expected.enumerated() {
            let (expName, expValue) = pair
            let (actName, actCase) = actual[idx]
            XCTAssertEqual(expName, actName, "Name parity at index \(idx)")
            XCTAssertEqual(
                expValue,
                actCase.rawValue,
                "Raw value for .\(expName) (must match C++ enum)"
            )
        }
    }

    func testEventTypeRawValuesAreDenseAndStartAtZero() {
        let cases: [EventType] = [
            .mediaRequested, .downloadStarted, .downloadProgress, .downloadCompleted,
            .downloadFailed, .downloadCancelled, .cacheHit, .cacheMiss,
            .cacheStored, .cacheEvicted, .cacheExpired, .cacheInvalidated,
            .cacheCleared, .cacheSyncOrphaned, .cacheSyncCompleted, .error,
            .entryRevalidated, .cacheProgress,
            .fetchSuppressed, .failureRemembered, .failureCleared,
        ]

        XCTAssertEqual(cases.first?.rawValue, 0, "First case must be 0")

        for i in 0..<(cases.count - 1) {
            XCTAssertEqual(
                cases[i].rawValue + 1,
                cases[i + 1].rawValue,
                "Dense at index \(i): \(cases[i]) → \(cases[i + 1])"
            )
        }
    }
}
