/**
 * What the unified backend seam lets through.
 *
 * `NativeMediaCache.on` remaps every native event into a `BackendCacheEvent`, and
 * that remap used to copy four fields: type, key, sizeBytes, percent. So the
 * negative-cache payload the plugins had been sending all along - the status,
 * the failure count, the retry time - reached `MediaCache.on(...)` and died at
 * this seam, meaning the same `useCacheEvent('fetchSuppressed', …)` saw less on
 * native than it did on web. `error` was dropped the same way, despite the
 * comment there promising parity with the JS-core seam.
 *
 * These assertions read the delivered backend event, because anything less
 * would not prove the payload survives the remap.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
// Vitest aliases `react-native` to `__mocks__/react-native.ts`.
import * as RN from "react-native";
const __mockNm = (RN as unknown as {
  __mockNm: Record<string, ReturnType<typeof vi.fn>>;
}).__mockNm;
const __emitNativeEvent = (
  RN as unknown as { __emitNativeEvent: (name: string, payload: unknown) => void }
).__emitNativeEvent;
const __resetNativeEvents = (
  RN as unknown as { __resetNativeEvents: () => void }
).__resetNativeEvents;

import { NativeMediaCache } from "../native-media-cache";
import type { BackendCacheEvent } from "../backend-contract";

/** `EVENT_TYPE_MAP` in `native-media-cache.ts`. */
const FETCH_SUPPRESSED = 18;
const DOWNLOAD_COMPLETED = 3;
/** `MediaCache.create` resolves instance id 42 in the mock. */
const INSTANCE = 42;

const KEY = "https://cdn.test/missing.jpg";

describe("NativeMediaCache.on - event payload", () => {
  let backend: NativeMediaCache;

  beforeEach(async () => {
    for (const fn of Object.values(__mockNm)) {
      if (typeof fn === "function" && "mockClear" in fn) {
        (fn as { mockClear: () => void }).mockClear();
      }
    }
    __resetNativeEvents();
    const { __resetJSIInstallStateForTests } = await import("../jsi-bridge");
    __resetJSIInstallStateForTests();
    backend = await NativeMediaCache.create({ name: "backend-event-payload" });
  });

  it("carries the negative-cache payload through the remap", () => {
    const seen: BackendCacheEvent[] = [];
    backend.on("fetchSuppressed", (e) => seen.push(e));

    const suppressUntil = Date.now() + 60_000;
    __emitNativeEvent("MediaCacheEvent", {
      instanceId: INSTANCE,
      type: FETCH_SUPPRESSED,
      cacheKey: KEY,
      reason: "http-404",
      httpStatus: 404,
      consecutiveFailures: 3,
      suppressUntil,
    });

    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({
      type: "fetchSuppressed",
      cacheKey: KEY,
      error: "http-404",
      httpStatus: 404,
      consecutiveFailures: 3,
      suppressUntil,
    });
  });

  it("leaves the fields undefined on an event that has none", () => {
    // The plugins omit them rather than sending zeros, so an ordinary event
    // must arrive with nothing there - not with an HTTP 0 and an epoch retry.
    const seen: BackendCacheEvent[] = [];
    backend.on("downloadCompleted", (e) => seen.push(e));

    __emitNativeEvent("MediaCacheEvent", {
      instanceId: INSTANCE,
      type: DOWNLOAD_COMPLETED,
      cacheKey: KEY,
      sizeBytes: 1024,
    });

    expect(seen).toHaveLength(1);
    expect(seen[0].httpStatus).toBeUndefined();
    expect(seen[0].consecutiveFailures).toBeUndefined();
    expect(seen[0].suppressUntil).toBeUndefined();
    expect(seen[0].error).toBeUndefined();
  });
});
