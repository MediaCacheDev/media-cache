import { describe, it, expect, vi } from "vitest";
import { CacheEventEmitter } from "../event-emitter.js";

describe("CacheEventEmitter", () => {
  it("emits events to listeners", () => {
    const emitter = new CacheEventEmitter();
    const listener = vi.fn();
    emitter.on("cacheHit", listener);

    emitter.emit({ type: "cacheHit", timestamp: 1, cacheKey: "k", size: 100, latencyMs: 5 } as any);

    expect(listener).toHaveBeenCalledOnce();
    expect(listener).toHaveBeenCalledWith(
      expect.objectContaining({ type: "cacheHit", cacheKey: "k" })
    );
  });

  it("returns unsubscribe function", () => {
    const emitter = new CacheEventEmitter();
    const listener = vi.fn();
    const unsub = emitter.on("cacheHit", listener);

    unsub();
    emitter.emit({ type: "cacheHit", timestamp: 1, cacheKey: "k" } as any);

    expect(listener).not.toHaveBeenCalled();
  });

  it("handles multiple listeners", () => {
    const emitter = new CacheEventEmitter();
    const a = vi.fn();
    const b = vi.fn();
    emitter.on("cacheMiss", a);
    emitter.on("cacheMiss", b);

    emitter.emit({ type: "cacheMiss", timestamp: 1, cacheKey: "k" });

    expect(a).toHaveBeenCalledOnce();
    expect(b).toHaveBeenCalledOnce();
  });

  it("does not emit to unrelated event types", () => {
    const emitter = new CacheEventEmitter();
    const listener = vi.fn();
    emitter.on("cacheHit", listener);

    emitter.emit({ type: "cacheMiss", timestamp: 1, cacheKey: "k" });

    expect(listener).not.toHaveBeenCalled();
  });

  it("catches listener errors without breaking", () => {
    const emitter = new CacheEventEmitter();
    const bad = vi.fn(() => { throw new Error("oops"); });
    const good = vi.fn();
    emitter.on("cacheHit", bad);
    emitter.on("cacheHit", good);

    emitter.emit({ type: "cacheHit", timestamp: 1, cacheKey: "k" } as any);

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

      emitter.emit({ type: "cacheHit", timestamp: 1, cacheKey: "k", size: 100, latencyMs: 5 } as any);

      const ev = await promise;
      expect(ev).toMatchObject({ type: "cacheHit", cacheKey: "k" });
    });

    it("does not resolve on non-matching event types", async () => {
      const emitter = new CacheEventEmitter();
      const promise = emitter.once("cacheHit", { timeoutMs: 50 });

      emitter.emit({ type: "cacheMiss", timestamp: 1, cacheKey: "k" });

      await expect(promise).rejects.toThrow(/timed out/);
    });

    it("auto-unsubscribes after resolving", async () => {
      const emitter = new CacheEventEmitter();
      const promise = emitter.once("cacheHit");

      emitter.emit({ type: "cacheHit", timestamp: 1, cacheKey: "k" } as any);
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

  describe("onForKey()", () => {
    it("only delivers events for the subscribed key", () => {
      const emitter = new CacheEventEmitter();
      const a = vi.fn();
      emitter.onForCacheKey("downloadProgress", "a.mp4", a);

      emitter.emit({ type: "downloadProgress", timestamp: 1, cacheKey: "a.mp4", bytesReceived: 10, totalBytes: 100, percent: 0.1 } as any);
      emitter.emit({ type: "downloadProgress", timestamp: 1, cacheKey: "b.mp4", bytesReceived: 10, totalBytes: 100, percent: 0.1 } as any);

      expect(a).toHaveBeenCalledOnce();
      expect(a).toHaveBeenCalledWith(expect.objectContaining({ cacheKey: "a.mp4" }));
    });

    it("delivers to both cache-level and per-key subscribers", () => {
      const emitter = new CacheEventEmitter();
      const all = vi.fn();
      const justA = vi.fn();
      emitter.on("downloadProgress", all);
      emitter.onForCacheKey("downloadProgress", "a.mp4", justA);

      emitter.emit({ type: "downloadProgress", timestamp: 1, cacheKey: "a.mp4", bytesReceived: 10, totalBytes: 100, percent: 0.1 } as any);

      expect(all).toHaveBeenCalledOnce();
      expect(justA).toHaveBeenCalledOnce();
    });

    it("unsubscribe removes only the targeted listener and tears down empty buckets", () => {
      const emitter = new CacheEventEmitter();
      const fn = vi.fn();
      const off = emitter.onForCacheKey("downloadProgress", "a.mp4", fn);

      expect(emitter.listenerCount("downloadProgress", "a.mp4")).toBe(1);
      off();
      expect(emitter.listenerCount("downloadProgress", "a.mp4")).toBe(0);
      expect(emitter.hasListenersFor("downloadProgress")).toBe(false);

      emitter.emit({ type: "downloadProgress", timestamp: 1, cacheKey: "a.mp4" } as any);
      expect(fn).not.toHaveBeenCalled();
    });

    it("once() with key only resolves on a matching key", async () => {
      const emitter = new CacheEventEmitter();
      const promise = emitter.once("downloadProgress", { cacheKey: "a.mp4", timeoutMs: 50 });

      emitter.emit({ type: "downloadProgress", timestamp: 1, cacheKey: "b.mp4" } as any);
      await expect(promise).rejects.toThrow(/timed out/);
    });

    it("once() with key resolves on the matching event", async () => {
      const emitter = new CacheEventEmitter();
      const promise = emitter.once("downloadProgress", { cacheKey: "a.mp4" });
      emitter.emit({ type: "downloadProgress", timestamp: 1, cacheKey: "a.mp4", bytesReceived: 1 } as any);
      const ev = await promise;
      expect(ev).toMatchObject({ cacheKey: "a.mp4" });
    });
  });

  describe("hasListenersFor()", () => {
    it("returns false for an emitter with no listeners", () => {
      const emitter = new CacheEventEmitter();
      expect(emitter.hasListenersFor("downloadProgress")).toBe(false);
      expect(emitter.hasListenersFor("downloadProgress", "a.mp4")).toBe(false);
    });

    it("returns true for cache-level listeners regardless of key", () => {
      const emitter = new CacheEventEmitter();
      emitter.on("downloadProgress", vi.fn());
      expect(emitter.hasListenersFor("downloadProgress")).toBe(true);
      expect(emitter.hasListenersFor("downloadProgress", "a.mp4")).toBe(true);
      expect(emitter.hasListenersFor("downloadProgress", "anything")).toBe(true);
    });

    it("returns true only for the matching key when only per-key listeners exist", () => {
      const emitter = new CacheEventEmitter();
      emitter.onForCacheKey("downloadProgress", "a.mp4", vi.fn());
      expect(emitter.hasListenersFor("downloadProgress")).toBe(true);
      expect(emitter.hasListenersFor("downloadProgress", "a.mp4")).toBe(true);
      expect(emitter.hasListenersFor("downloadProgress", "b.mp4")).toBe(false);
    });

    it("flips back to false after unsubscribe", () => {
      const emitter = new CacheEventEmitter();
      const off = emitter.onForCacheKey("downloadProgress", "a.mp4", vi.fn());
      off();
      expect(emitter.hasListenersFor("downloadProgress", "a.mp4")).toBe(false);
    });
  });

  describe("progress cadence registry (§10)", () => {
    it("returns null when no subscriber requested a rate", () => {
      const emitter = new CacheEventEmitter();
      expect(emitter.minProgressInterval("downloadProgress", "a.mp4")).toBeNull();
    });

    it("tracks the finest (min) per-key request", () => {
      const emitter = new CacheEventEmitter();
      emitter.registerProgressCadence("downloadProgress", "a.mp4", 200);
      emitter.registerProgressCadence("downloadProgress", "a.mp4", 50);
      emitter.registerProgressCadence("downloadProgress", "a.mp4", 100);
      expect(emitter.minProgressInterval("downloadProgress", "a.mp4")).toBe(50);
    });

    it("relaxes to the next-finest when the fastest observer unsubscribes", () => {
      const emitter = new CacheEventEmitter();
      emitter.registerProgressCadence("downloadProgress", "a.mp4", 200);
      const offFast = emitter.registerProgressCadence("downloadProgress", "a.mp4", 50);
      expect(emitter.minProgressInterval("downloadProgress", "a.mp4")).toBe(50);
      offFast();
      expect(emitter.minProgressInterval("downloadProgress", "a.mp4")).toBe(200);
    });

    it("goes back to null (producer default) once every observer leaves", () => {
      const emitter = new CacheEventEmitter();
      const a = emitter.registerProgressCadence("downloadProgress", "a.mp4", 50);
      const b = emitter.registerProgressCadence("downloadProgress", "a.mp4", 50);
      a();
      expect(emitter.minProgressInterval("downloadProgress", "a.mp4")).toBe(50);
      b();
      expect(emitter.minProgressInterval("downloadProgress", "a.mp4")).toBeNull();
    });

    it("a keyless (global) request applies to every key", () => {
      const emitter = new CacheEventEmitter();
      emitter.registerProgressCadence("downloadProgress", null, 75);
      expect(emitter.minProgressInterval("downloadProgress", "a.mp4")).toBe(75);
      expect(emitter.minProgressInterval("downloadProgress", "b.mp4")).toBe(75);
    });

    it("combines the global floor with a finer per-key request", () => {
      const emitter = new CacheEventEmitter();
      emitter.registerProgressCadence("downloadProgress", null, 500);
      emitter.registerProgressCadence("downloadProgress", "a.mp4", 40);
      expect(emitter.minProgressInterval("downloadProgress", "a.mp4")).toBe(40);
      expect(emitter.minProgressInterval("downloadProgress", "b.mp4")).toBe(500);
    });

    it("ignores non-positive everyMs (no-opts subscriber ⇒ producer default)", () => {
      const emitter = new CacheEventEmitter();
      const off1 = emitter.registerProgressCadence("downloadProgress", "a.mp4", 0);
      const off2 = emitter.registerProgressCadence("downloadProgress", "a.mp4", undefined);
      expect(emitter.minProgressInterval("downloadProgress", "a.mp4")).toBeNull();
      // Disposers are inert no-ops, safe to call.
      off1();
      off2();
    });

    it("does not retune non-progress (discrete) event types", () => {
      const emitter = new CacheEventEmitter();
      const off = emitter.registerProgressCadence("cacheStored", "a.mp4", 50);
      expect(emitter.minProgressInterval("cacheStored", "a.mp4")).toBeNull();
      off();
    });

    it("removeAllListeners(type) clears that type's cadence", () => {
      const emitter = new CacheEventEmitter();
      emitter.registerProgressCadence("downloadProgress", "a.mp4", 50);
      emitter.removeAllListeners("downloadProgress");
      expect(emitter.minProgressInterval("downloadProgress", "a.mp4")).toBeNull();
    });
  });
});
