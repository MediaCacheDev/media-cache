import { describe, it, expect } from "vitest";
import { EVENT_TYPE_MAP } from "../native-media-cache";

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
describe("EVENT_TYPE_MAP - C++ canonical-enum parity", () => {
  // Source of truth: the C++ canonical enum order.
  // If you add a new event in C++, append it here AND in every mirror test.
  //
  // DELIBERATE EXCLUSION: the C++ enum also defines `CacheProgress` (17), but
  // it is intentionally NOT in this RN JS bridge map. `cacheProgress` is a
  // streaming/video event delivered to app code via the `<StreamingVideo>` /
  // `CachedVideo` component `onCacheProgress` prop - the native view subscribes
  // to the SDK's type-17 event directly and re-emits it as a component event.
  // It never crosses the `NativeMediaCache.on()` numeric bridge, so it is not part of
  // `EventType` / `EVENT_TYPE_MAP` here. The Kotlin/Swift/Dart SDK enums DO
  // include it (their `onCacheProgress` helpers subscribe by value), so their
  // mirror tests list 21 entries - this one skips 17 by design.
  //
  // The web core deviates the same way and for the same reason: `cacheProgress`
  // is a StreamHandle event there, not a `CacheEventType`. It was briefly made
  // one and reverted - the cadence gate lives in the stream layer, so a bus
  // subscriber got no throttling at all. High-frequency progress belongs on the
  // surface that can throttle it, which is the handle on web and the component
  // prop here. Native keeps it on the bus because the C++ core gates it.
  //
  // The negative-cache events (18-20) ARE here. They read like the same
  // exclusion - `fetchSuppressed` fires once per render in the pathology it
  // exists for - but the reason to exclude 17 was that it already had a better
  // surface, the component prop. These have none, and suppression is invisible
  // by construction: no request, no failure, nothing in the network tab. The
  // event is the only evidence, so it has to reach `NativeMediaCache.on()`, which
  // has its own `everyMs` throttle for anyone who needs one.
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
    // 17 = cacheProgress, deliberately absent - see above.
    ["fetchSuppressed", 18],
    ["failureRemembered", 19],
    ["failureCleared", 20],
  ] as const;

  it("has exactly the canonical set of 20 keys", () => {
    expect(Object.keys(EVENT_TYPE_MAP).sort()).toEqual(
      expected.map(([name]) => name).sort(),
    );
  });

  it.each(expected)("maps %s → %d (matches C++ canonical enum)", (name, value) => {
    expect(EVENT_TYPE_MAP[name as keyof typeof EVENT_TYPE_MAP]).toBe(value);
  });

  it("is contiguous apart from the one documented hole at 17", () => {
    const values = expected.map(([, v]) => v);
    expect(values[0]).toBe(0);
    for (let i = 0; i < values.length - 1; i++) {
      const step = values[i + 1] - values[i];
      // The only permitted gap is the cacheProgress slot. Any other jump means
      // the C++ enum was renumbered, or an event was added on one side only.
      expect(step === 1 || (values[i] === 16 && values[i + 1] === 18)).toBe(true);
    }
  });

  it("the actual EVENT_TYPE_MAP integer values are unique and in range", () => {
    const ints = Object.values(EVENT_TYPE_MAP).sort((a, b) => a - b);
    expect(new Set(ints).size).toBe(ints.length); // unique
    expect(ints[0]).toBe(0);
    // One slot short of the count, because 17 is skipped.
    expect(ints[ints.length - 1]).toBe(ints.length);
    expect(ints).not.toContain(17);
  });
});
