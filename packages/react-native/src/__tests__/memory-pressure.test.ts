import { describe, it, expect, vi, beforeEach } from "vitest";
import { createMediaCache, MemoryStorageAdapter } from "media-cache-core";
import type { MediaCache } from "media-cache-core";
import { createMemoryPressureHandler } from "../memory-pressure.js";

describe("MemoryPressureHandler", () => {
  let cache: MediaCache;

  beforeEach(() => {
    cache = createMediaCache({
      storage: new MemoryStorageAdapter(),
      request: vi.fn(async () => new Response(new ArrayBuffer(0), { status: 200 })),
    });
  });

  it("creates a handler with correct interface", () => {
    const handler = createMemoryPressureHandler(cache);
    expect(typeof handler.listenToAppState).toBe("function");
    expect(typeof handler.trigger).toBe("function");
    expect(typeof handler.destroy).toBe("function");
    handler.destroy();
  });

  it("calls onPressure callback when triggered manually", () => {
    const onPressure = vi.fn();
    const handler = createMemoryPressureHandler(cache, { onPressure });

    handler.trigger("critical");

    expect(onPressure).toHaveBeenCalledWith("critical");
    handler.destroy();
  });

  it("subscribes to AppState memory warnings", () => {
    const removeListener = vi.fn();
    const mockAppState = {
      addEventListener: vi.fn(() => ({ remove: removeListener })),
    };

    const onPressure = vi.fn();
    const handler = createMemoryPressureHandler(cache, { onPressure });
    handler.listenToAppState(mockAppState);

    expect(mockAppState.addEventListener).toHaveBeenCalledWith(
      "memoryWarning",
      expect.any(Function)
    );

    // Simulate memory warning
    const call = mockAppState.addEventListener.mock.calls[0] as unknown[];
    const callback = call[1] as () => void;
    callback();

    expect(onPressure).toHaveBeenCalledWith("critical");

    // Cleanup unsubscribes
    handler.destroy();
    expect(removeListener).toHaveBeenCalled();
  });

  it("handles multiple pressure levels", () => {
    const levels: string[] = [];
    const handler = createMemoryPressureHandler(cache, {
      onPressure: (level) => levels.push(level),
    });

    handler.trigger("low");
    handler.trigger("moderate");
    handler.trigger("critical");

    expect(levels).toEqual(["low", "moderate", "critical"]);
    handler.destroy();
  });
});
