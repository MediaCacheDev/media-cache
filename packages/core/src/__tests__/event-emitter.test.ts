import { describe, it, expect, vi } from "vitest";
import { CacheEventEmitter } from "../event-emitter.js";

describe("CacheEventEmitter", () => {
  it("emits events to listeners", () => {
    const emitter = new CacheEventEmitter();
    const listener = vi.fn();
    emitter.on("cacheHit", listener);

    emitter.emit({ type: "cacheHit", timestamp: 1, key: "k", size: 100, latencyMs: 5 } as any);

    expect(listener).toHaveBeenCalledOnce();
    expect(listener).toHaveBeenCalledWith(
      expect.objectContaining({ type: "cacheHit", key: "k" })
    );
  });

  it("returns unsubscribe function", () => {
    const emitter = new CacheEventEmitter();
    const listener = vi.fn();
    const unsub = emitter.on("cacheHit", listener);

    unsub();
    emitter.emit({ type: "cacheHit", timestamp: 1, key: "k" } as any);

    expect(listener).not.toHaveBeenCalled();
  });

  it("handles multiple listeners", () => {
    const emitter = new CacheEventEmitter();
    const a = vi.fn();
    const b = vi.fn();
    emitter.on("cacheMiss", a);
    emitter.on("cacheMiss", b);

    emitter.emit({ type: "cacheMiss", timestamp: 1, key: "k" });

    expect(a).toHaveBeenCalledOnce();
    expect(b).toHaveBeenCalledOnce();
  });

  it("does not emit to unrelated event types", () => {
    const emitter = new CacheEventEmitter();
    const listener = vi.fn();
    emitter.on("cacheHit", listener);

    emitter.emit({ type: "cacheMiss", timestamp: 1, key: "k" });

    expect(listener).not.toHaveBeenCalled();
  });

  it("catches listener errors without breaking", () => {
    const emitter = new CacheEventEmitter();
    const bad = vi.fn(() => { throw new Error("oops"); });
    const good = vi.fn();
    emitter.on("cacheHit", bad);
    emitter.on("cacheHit", good);

    emitter.emit({ type: "cacheHit", timestamp: 1, key: "k" } as any);

    expect(bad).toHaveBeenCalledOnce();
    expect(good).toHaveBeenCalledOnce();
  });

  it("removes all listeners", () => {
    const emitter = new CacheEventEmitter();
    emitter.on("cacheHit", vi.fn());
    emitter.on("cacheMiss", vi.fn());
    emitter.removeAllListeners();

    expect(emitter.listenerCount("cacheHit")).toBe(0);
    expect(emitter.listenerCount("cacheMiss")).toBe(0);
  });

  it("removes listeners for a specific event type", () => {
    const emitter = new CacheEventEmitter();
    emitter.on("cacheHit", vi.fn());
    emitter.on("cacheMiss", vi.fn());
    emitter.removeAllListeners("cacheHit");

    expect(emitter.listenerCount("cacheHit")).toBe(0);
    expect(emitter.listenerCount("cacheMiss")).toBe(1);
  });
});
