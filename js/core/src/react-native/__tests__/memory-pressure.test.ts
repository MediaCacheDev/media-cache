import { describe, it, expect, vi, beforeEach } from "vitest";
import { createMemoryPressureHandler } from "../memory-pressure.js";
import type { MediaCache } from "../../media-cache.js";

function createMockCache(): MediaCache {
  return {
    get: vi.fn() as any,
    has: vi.fn(),
    invalidate: vi.fn(),
    clear: vi.fn(),
    destroy: vi.fn(),
    stats: vi.fn(),
    list: vi.fn(),
  } as unknown as MediaCache;
}

describe("createMemoryPressureHandler", () => {
  let cache: MediaCache;

  beforeEach(() => {
    cache = createMockCache();
  });

  it("returns handler with listenToAppState, trigger, destroy", () => {
    const handler = createMemoryPressureHandler(cache);
    expect(typeof handler.listenToAppState).toBe("function");
    expect(typeof handler.trigger).toBe("function");
    expect(typeof handler.destroy).toBe("function");
  });

  it("trigger invokes onPressure callback with correct level", () => {
    const onPressure = vi.fn();
    const handler = createMemoryPressureHandler(cache, { onPressure });

    handler.trigger("critical");
    expect(onPressure).toHaveBeenCalledWith("critical");

    handler.trigger("moderate");
    expect(onPressure).toHaveBeenCalledWith("moderate");
    expect(onPressure).toHaveBeenCalledTimes(2);
  });

  it("trigger does nothing without onPressure callback", () => {
    const handler = createMemoryPressureHandler(cache);
    expect(() => handler.trigger("critical")).not.toThrow();
  });

  describe("listenToAppState", () => {
    it("subscribes to memoryWarning event", () => {
      const onPressure = vi.fn();
      const handler = createMemoryPressureHandler(cache, { onPressure });

      let memoryWarningCallback: (() => void) | null = null;
      const mockAppState = {
        addEventListener: vi.fn((type: string, cb: () => void) => {
          if (type === "memoryWarning") memoryWarningCallback = cb;
          return { remove: vi.fn() };
        }),
      };

      handler.listenToAppState(mockAppState);
      expect(mockAppState.addEventListener).toHaveBeenCalledWith(
        "memoryWarning",
        expect.any(Function),
      );

      memoryWarningCallback!();
      expect(onPressure).toHaveBeenCalledWith("critical");
    });

    it("handles AppState returning undefined subscription", () => {
      const handler = createMemoryPressureHandler(cache);
      const mockAppState = {
        addEventListener: vi.fn(() => undefined),
      };

      expect(() => handler.listenToAppState(mockAppState)).not.toThrow();
    });
  });

  describe("destroy", () => {
    it("removes AppState subscriptions", () => {
      const onPressure = vi.fn();
      const handler = createMemoryPressureHandler(cache, { onPressure });

      const removeSpy = vi.fn();
      const mockAppState = {
        addEventListener: vi.fn(() => ({ remove: removeSpy })),
      };

      handler.listenToAppState(mockAppState);
      handler.destroy();

      expect(removeSpy).toHaveBeenCalledTimes(1);
    });

    it("is idempotent - second call does not throw", () => {
      const handler = createMemoryPressureHandler(cache);
      const mockAppState = {
        addEventListener: vi.fn(() => ({ remove: vi.fn() })),
      };

      handler.listenToAppState(mockAppState);
      handler.destroy();
      expect(() => handler.destroy()).not.toThrow();
    });

    it("clears listeners so trigger after destroy still fires onPressure", () => {
      const onPressure = vi.fn();
      const handler = createMemoryPressureHandler(cache, { onPressure });

      handler.destroy();
      handler.trigger("critical");
      expect(onPressure).toHaveBeenCalledWith("critical");
    });
  });
});
