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

  describe("once()", () => {
    it("resolves with the next matching event", async () => {
      const emitter = new CacheEventEmitter();
      const promise = emitter.once("cacheHit");

      emitter.emit({ type: "cacheHit", timestamp: 1, key: "k", size: 100, latencyMs: 5 } as any);

      const ev = await promise;
      expect(ev).toMatchObject({ type: "cacheHit", key: "k" });
    });

    it("does not resolve on non-matching event types", async () => {
      const emitter = new CacheEventEmitter();
      const promise = emitter.once("cacheHit", { timeoutMs: 50 });

      emitter.emit({ type: "cacheMiss", timestamp: 1, key: "k" });

      await expect(promise).rejects.toThrow(/timed out/);
    });

    it("auto-unsubscribes after resolving", async () => {
      const emitter = new CacheEventEmitter();
      const promise = emitter.once("cacheHit");

      emitter.emit({ type: "cacheHit", timestamp: 1, key: "k" } as any);
      await promise;

      expect(emitter.listenerCount("cacheHit")).toBe(0);
    });

    it("rejects when the signal aborts", async () => {
      const emitter = new CacheEventEmitter();
      const ac = new AbortController();
      const promise = emitter.once("cacheHit", { signal: ac.signal });

      ac.abort();

      await expect(promise).rejects.toThrow(/aborted/);
      expect(emitter.listenerCount("cacheHit")).toBe(0);
    });

    it("rejects when the timeout elapses", async () => {
      const emitter = new CacheEventEmitter();
      await expect(
        emitter.once("cacheHit", { timeoutMs: 20 })
      ).rejects.toThrow(/timed out/);
      expect(emitter.listenerCount("cacheHit")).toBe(0);
    });

    it("rejects immediately if signal is already aborted", async () => {
      const emitter = new CacheEventEmitter();
      const ac = new AbortController();
      ac.abort();
      await expect(
        emitter.once("cacheHit", { signal: ac.signal })
      ).rejects.toThrow(/aborted/);
    });
  });
});
