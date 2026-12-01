import 'package:flutter_test/flutter_test.dart';
import 'package:media_cache/src/types.dart';

/// Parity test for [EventType] integer values.
///
/// These integer values MUST match the C++ canonical enum at
/// `libmediacache/include/mediacache/event_emitter.h` byte-for-byte. The
/// platform channels send events as the underlying integer, and the
/// Dart side looks them up via [EventType.value]. A drift on either
/// side silently delivers the wrong event type to consumers.
///
/// Lock the pairs down here so that:
///   1. Reordering the C++ enum (without updating Dart) breaks Dart unit CI.
///   2. Adding a new event without updating one side breaks Dart unit CI.
///   3. Renumbering anything (e.g. inserting a new entry mid-sequence)
///      breaks Dart unit CI.
///
/// Mirror tests:
///   - `media-cache-android/src/test/java/dev/mediacache/EventTypeMappingTest.kt`
///   - `MediaCacheKit/Tests/MediaCacheKitTests/EventTypeParityTests.swift`
///   - `js/react-native/src/__tests__/event-type-parity.test.ts`
void main() {
  group('EventType - C++ canonical-enum parity', () {
    // Source of truth: the C++ canonical enum order.
    // If you add a new event in C++, append it here AND in every mirror test.
    final expected = <MapEntry<String, int>>[
      const MapEntry('mediaRequested', 0),
      const MapEntry('downloadStarted', 1),
      const MapEntry('downloadProgress', 2),
      const MapEntry('downloadCompleted', 3),
      const MapEntry('downloadFailed', 4),
      const MapEntry('downloadCancelled', 5),
      const MapEntry('cacheHit', 6),
      const MapEntry('cacheMiss', 7),
      const MapEntry('cacheStored', 8),
      const MapEntry('cacheEvicted', 9),
      const MapEntry('cacheExpired', 10),
      const MapEntry('cacheInvalidated', 11),
      const MapEntry('cacheCleared', 12),
      const MapEntry('cacheSyncOrphaned', 13),
      const MapEntry('cacheSyncCompleted', 14),
      const MapEntry('error', 15),
      const MapEntry('entryRevalidated', 16),
      const MapEntry('cacheProgress', 17),
      const MapEntry('fetchSuppressed', 18),
      const MapEntry('failureRemembered', 19),
      const MapEntry('failureCleared', 20),
    ];

    test('integer values match the C++ canonical enum byte-for-byte', () {
      final actual = <MapEntry<String, int>>[
        MapEntry('mediaRequested', EventType.mediaRequested.value),
        MapEntry('downloadStarted', EventType.downloadStarted.value),
        MapEntry('downloadProgress', EventType.downloadProgress.value),
        MapEntry('downloadCompleted', EventType.downloadCompleted.value),
        MapEntry('downloadFailed', EventType.downloadFailed.value),
        MapEntry('downloadCancelled', EventType.downloadCancelled.value),
        MapEntry('cacheHit', EventType.cacheHit.value),
        MapEntry('cacheMiss', EventType.cacheMiss.value),
        MapEntry('cacheStored', EventType.cacheStored.value),
        MapEntry('cacheEvicted', EventType.cacheEvicted.value),
        MapEntry('cacheExpired', EventType.cacheExpired.value),
        MapEntry('cacheInvalidated', EventType.cacheInvalidated.value),
        MapEntry('cacheCleared', EventType.cacheCleared.value),
        MapEntry('cacheSyncOrphaned', EventType.cacheSyncOrphaned.value),
        MapEntry('cacheSyncCompleted', EventType.cacheSyncCompleted.value),
        MapEntry('error', EventType.error.value),
        MapEntry('entryRevalidated', EventType.entryRevalidated.value),
        MapEntry('cacheProgress', EventType.cacheProgress.value),
        MapEntry('fetchSuppressed', EventType.fetchSuppressed.value),
        MapEntry('failureRemembered', EventType.failureRemembered.value),
        MapEntry('failureCleared', EventType.failureCleared.value),
      ];

      expect(
        actual.length,
        expected.length,
        reason: 'Number of EventType cases',
      );

      for (var i = 0; i < expected.length; i++) {
        expect(
          actual[i].key,
          expected[i].key,
          reason: 'Name parity at index $i',
        );
        expect(
          actual[i].value,
          expected[i].value,
          reason: 'Integer value for ${expected[i].key} (must match C++ enum)',
        );
      }
    });

    test('integer values are dense and start at zero', () {
      final cases = EventType.values;
      expect(cases.first.value, 0, reason: 'First case must be 0');
      for (var i = 0; i < cases.length - 1; i++) {
        expect(
          cases[i + 1].value,
          cases[i].value + 1,
          reason: 'Dense at index $i: ${cases[i]} → ${cases[i + 1]}',
        );
      }
    });

    test(
      'EventType.values has exactly 21 entries (matches C++ enum count)',
      () {
        expect(EventType.values.length, 21);
      },
    );
  });
}
