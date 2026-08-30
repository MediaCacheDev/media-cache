import { describe, it, expect } from "vitest";
import { EVENT_TYPE_MAP } from "../MediaCache";

/**
 * Parity test for `EVENT_TYPE_MAP` integer values.
 *
 * These integer values MUST match the C++ canonical enum at
 * `libmediacache/include/mediacache/event_emitter.h` byte-for-byte. The
 * native bridge serialises events using the integer value, and the JS
 * side looks them up from this map. A drift on either side silently
 * delivers the wrong event type to consumers.
 *
 * Lock the pairs down here so that:
 *   1. Reordering the C++ enum (without updating the TS map) breaks CI.
 *   2. Adding a new event without updating one side breaks CI.
 *   3. Renumbering anything (e.g. inserting a new entry mid-sequence)
 *      breaks CI.
 *
 * Mirror tests:
 *   - `media-cache-android/src/test/java/dev/mediacache/EventTypeMappingTest.kt`
 *   - `MediaCacheKit/Tests/MediaCacheKitTests/EventTypeParityTests.swift`
 *   - `media_cache/test/event_type_parity_test.dart`
 */
describe("EVENT_TYPE_MAP — C++ canonical-enum parity", () => {
  // Source of truth: the C++ canonical enum order.
  // If you add a new event in C++, append it here AND in every mirror test.
  //
  // DELIBERATE EXCLUSION: the C++ enum also defines `CacheProgress` (17), but
  // it is intentionally NOT in this RN JS bridge map. `cacheProgress` is a
  // streaming/video event delivered to app code via the `<StreamingVideo>` /
  // `CachedVideo` component `onCacheProgress` prop — the native view subscribes
  // to the SDK's type-17 event directly and re-emits it as a component event.
  // It never crosses the `MediaCache.on()` numeric bridge, so it is not part of
  // `EventType` / `EVENT_TYPE_MAP` here. The Kotlin/Swift/Dart SDK enums DO
  // include it (their `onCacheProgress` helpers subscribe by value), so their
  // mirror tests list 18 entries — this one lists 0..16 by design.
  //
  // This used to cite a matching deviation in the web core, which no longer
  // holds: `cacheProgress` was added to the JS core's `CacheEventType`, since
  // the config and throttling docs had promised `cache.on("cacheProgress")` all
  // along while it silently matched nothing. RN's omission now rests only on
  // its own reason — the component prop is the delivery route here — so if that
  // ever stops being true, this is a gap to close rather than a parity choice.
  const expected: Array<readonly [string, number]> = [
    ["mediaRequested", 0],
    ["downloadStarted", 1],
    ["downloadProgress", 2],
    ["downloadCompleted", 3],
    ["downloadFailed", 4],
    ["downloadCancelled", 5],
    ["cacheHit", 6],
    ["cacheMiss", 7],
    ["cacheStored", 8],
    ["cacheEvicted", 9],
    ["cacheExpired", 10],
    ["cacheInvalidated", 11],
    ["cacheCleared", 12],
    ["cacheSyncOrphaned", 13],
    ["cacheSyncCompleted", 14],
    ["error", 15],
    ["entryRevalidated", 16],
  ] as const;

  it("has exactly the canonical set of 17 keys", () => {
    expect(Object.keys(EVENT_TYPE_MAP).sort()).toEqual(
      expected.map(([name]) => name).sort(),
    );
  });

  it.each(expected)("maps %s → %d (matches C++ canonical enum)", (name, value) => {
    expect(EVENT_TYPE_MAP[name as keyof typeof EVENT_TYPE_MAP]).toBe(value);
  });

  it("has dense, contiguous integer values starting at 0", () => {
    const values = expected.map(([, v]) => v);
    expect(values[0]).toBe(0);
    for (let i = 0; i < values.length - 1; i++) {
      expect(values[i + 1] - values[i]).toBe(1);
    }
  });

  it("the actual EVENT_TYPE_MAP integer values are dense and unique", () => {
    const ints = Object.values(EVENT_TYPE_MAP).sort((a, b) => a - b);
    expect(new Set(ints).size).toBe(ints.length); // unique
    expect(ints[0]).toBe(0);
    expect(ints[ints.length - 1]).toBe(ints.length - 1); // dense from 0
  });
});
