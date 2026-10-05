/**
 * Strategies cross the bridge as a type string, or as `{ type, ...options }`
 * when they carry options (design §9.5). These pin that wire form on each path
 * a strategy reaches native through, and that an omitted strategy stays
 * omitted - which is what leaves the entry's or the cache-level one in charge.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
// Vitest aliases `react-native` to `__mocks__/react-native.ts`.
import * as RN from "react-native";
const __mockNm = (RN as unknown as { __mockNm: Record<string, ReturnType<typeof vi.fn>> })
  .__mockNm;

import {
  NativeMediaCache,
  serializeStreamOptions,
  serializeVideoMemberStoreConfig,
} from "../native-media-cache";
import { NetworkFirst } from "../strategies";

function clearMocks(): void {
  for (const fn of Object.values(__mockNm)) {
    if (typeof fn === "function" && "mockClear" in fn) {
      (fn as { mockClear: () => void }).mockClear();
    }
  }
}

describe("strategy on the wire", () => {
  let cache: NativeMediaCache;

  beforeEach(async () => {
    clearMocks();
    // Force the bridge path so the serialised opts are observable on `nm.get`.
    delete (globalThis as { __mc_readBytes?: unknown }).__mc_readBytes;
    const { __resetJSIInstallStateForTests } = await import("../jsi-bridge");
    __resetJSIInstallStateForTests();
    cache = await NativeMediaCache.create({ name: "strategy-dispatch" });
  });

  function nativeGetOpts(): Record<string, unknown> {
    return __mockNm.get.mock.calls[0][2] as Record<string, unknown>;
  }

  it("get sends a descriptor for a strategy with options", async () => {
    await cache.get("https://cdn.test/a.jpg", {
      strategy: new NetworkFirst({ fallbackAfterMs: 250 }),
    });
    expect(nativeGetOpts().strategy).toEqual({ type: "network-first", fallbackAfterMs: 250 });
  });

  it("get sends a custom type as is", async () => {
    await cache.get("https://cdn.test/a.jpg", { strategy: "wifi-only" });
    expect(nativeGetOpts().strategy).toBe("wifi-only");
  });

  it("get leaves an unset strategy off the wire", async () => {
    await cache.get("https://cdn.test/a.jpg");
    expect(nativeGetOpts()).not.toHaveProperty("strategy");
  });

  it("a session with no strategy sends an empty type, meaning the cache-level one", async () => {
    await cache.createStreamingSession("k", "https://cdn.test/v.mp4");
    expect(__mockNm.createStreamingSession.mock.calls[0][4]).toBe("");
  });

  it("a session with a bare type takes the narrow path", async () => {
    await cache.createStreamingSession("k", "https://cdn.test/v.mp4", { strategy: "cache-only" });
    expect(__mockNm.createStreamingSession.mock.calls[0][4]).toBe("cache-only");
    expect(__mockNm.createStreamingSessionWithOptions).not.toHaveBeenCalled();
  });

  it("a session strategy with options takes the options path", async () => {
    await cache.createStreamingSession("k", "https://cdn.test/v.mp4", {
      strategy: { type: "wifi-only", cellularMaxBytes: 5 },
    });
    expect(__mockNm.createStreamingSession).not.toHaveBeenCalled();
    expect(__mockNm.createStreamingSessionWithOptions.mock.calls[0][4].strategy).toEqual({
      type: "wifi-only",
      cellularMaxBytes: 5,
    });
  });

  it("a session on the options path leaves an unset strategy off the wire", async () => {
    await cache.createStreamingSession("k", "https://cdn.test/v.mp4", { prefetchBytes: 1024 });
    expect(__mockNm.createStreamingSessionWithOptions.mock.calls[0][4]).not.toHaveProperty(
      "strategy",
    );
  });

  it("the member store sends a descriptor", () => {
    const c = serializeVideoMemberStoreConfig(
      { strategy: new NetworkFirst({ fallbackAfterMs: 100 }) },
      false,
    );
    expect(c.strategy).toEqual({ type: "network-first", fallbackAfterMs: 100 });
  });

  it("the stream-options bundle sends a descriptor, or the fallback type", () => {
    const strategyOf = (json: string | undefined) =>
      (JSON.parse(json ?? "{}") as Record<string, unknown>).strategy;
    expect(
      strategyOf(
        serializeStreamOptions({ strategy: new NetworkFirst({ fallbackAfterMs: 400 }) }, "cache-first")
          .streamOptionsJson,
      ),
    ).toEqual({ type: "network-first", fallbackAfterMs: 400 });
    expect(
      strategyOf(serializeStreamOptions({ prefetchBytes: 1 }, "stale-while-revalidate").streamOptionsJson),
    ).toBe("stale-while-revalidate");
  });
});
