/**
 * Web parity for subscription-driven producer cadence (design §10).
 *
 * On native the Capacitor plugin forwards `setProgressCadence` /
 * `clearProgressCadence` to the C ABI; on web there is no ABI, so
 * `MediaCacheWeb` registers the resolved interval on the JS core's event
 * emitter (`registerProgressCadence`). The core download producer resolves
 * its emit interval as `min(configDefault, emitter.minProgressInterval(...))`,
 * so these registrations genuinely retune the *source* — the same contract
 * the native plugins get. These tests assert the emitter reflects each push
 * (finest-wins, replace-on-repush, global floor, relaxation on clear/destroy).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { MediaCacheWeb } from "../web";
import { MemoryStorageAdapter } from "media-cache";
import type { CacheConfig } from "../definitions";

vi.mock("@capacitor/core", () => ({
  WebPlugin: class WebPlugin {
    notifyListeners(_name: string, _data: any) {}
  },
}));

const KIND_DOWNLOAD = 0;

function emitterFor(plugin: MediaCacheWeb, cacheId: string): {
  minProgressInterval(type: string, key: string): number | null;
} {
  // Reach the JS core instance the web shim created for this cacheId, then its
  // (non-enumerable) `_emitter`. Internal access is intentional — this is the
  // exact object the production wiring registers cadence on.
  const cache = (plugin as unknown as { caches: Map<string, any> }).caches.get(cacheId);
  return cache._emitter;
}

describe("MediaCacheWeb — producer cadence wiring", () => {
  let plugin: MediaCacheWeb;
  let cacheId: string;

  beforeEach(async () => {
    const config: CacheConfig = {
      name: "cadence-cache",
      maxSizeBytes: 50_000,
      // Coarse default so a finer `everyMs` push visibly retunes the producer.
      downloadProgressIntervalMs: 5_000,
      web: { storage: new MemoryStorageAdapter() },
    };
    plugin = new MediaCacheWeb();
    const result = await plugin.create({ config });
    cacheId = result.cacheId;
  });

  afterEach(async () => {
    try {
      await plugin.destroy({ cacheId });
    } catch { /* some tests destroy explicitly */ }
  });

  it("forwards the config default to the JS core producer", () => {
    const emitter = emitterFor(plugin, cacheId);
    // No subscriber yet → the emitter reports null and the producer falls back
    // to the configured 5000ms default.
    expect(emitter.minProgressInterval("downloadProgress", "a.mp4")).toBeNull();
  });

  it("registers a per-key push on the core emitter", async () => {
    const emitter = emitterFor(plugin, cacheId);
    await plugin.setProgressCadence!({
      cacheId, kind: KIND_DOWNLOAD, key: "a.mp4", intervalMs: 50, minBytes: -1,
    });
    expect(emitter.minProgressInterval("downloadProgress", "a.mp4")).toBe(50);
    // A key without its own push is unaffected (no global floor set).
    expect(emitter.minProgressInterval("downloadProgress", "b.mp4")).toBeNull();
  });

  it("replaces (does not stack) a re-push for the same key", async () => {
    const emitter = emitterFor(plugin, cacheId);
    // The aggregator only re-pushes when the resolved value moved; the web
    // shim must drop the prior registration so the emitter reflects exactly
    // the latest value rather than min(old, new).
    await plugin.setProgressCadence!({
      cacheId, kind: KIND_DOWNLOAD, key: "a.mp4", intervalMs: 50, minBytes: -1,
    });
    await plugin.setProgressCadence!({
      cacheId, kind: KIND_DOWNLOAD, key: "a.mp4", intervalMs: 200, minBytes: -1,
    });
    expect(emitter.minProgressInterval("downloadProgress", "a.mp4")).toBe(200);
  });

  it("maps the '*' sentinel to a global floor across every key", async () => {
    const emitter = emitterFor(plugin, cacheId);
    await plugin.setProgressCadence!({
      cacheId, kind: KIND_DOWNLOAD, key: "*", intervalMs: 500, minBytes: -1,
    });
    expect(emitter.minProgressInterval("downloadProgress", "x")).toBe(500);
    expect(emitter.minProgressInterval("downloadProgress", "y")).toBe(500);

    // A finer per-key push combines with (wins over) the global floor.
    await plugin.setProgressCadence!({
      cacheId, kind: KIND_DOWNLOAD, key: "x", intervalMs: 40, minBytes: -1,
    });
    expect(emitter.minProgressInterval("downloadProgress", "x")).toBe(40);
    expect(emitter.minProgressInterval("downloadProgress", "y")).toBe(500);
  });

  it("relaxes the producer when a cadence is cleared", async () => {
    const emitter = emitterFor(plugin, cacheId);
    await plugin.setProgressCadence!({
      cacheId, kind: KIND_DOWNLOAD, key: "*", intervalMs: 500, minBytes: -1,
    });
    await plugin.setProgressCadence!({
      cacheId, kind: KIND_DOWNLOAD, key: "a.mp4", intervalMs: 40, minBytes: -1,
    });
    expect(emitter.minProgressInterval("downloadProgress", "a.mp4")).toBe(40);

    // Clearing the per-key entry falls back to the global floor.
    await plugin.clearProgressCadence!({ cacheId, kind: KIND_DOWNLOAD, key: "a.mp4" });
    expect(emitter.minProgressInterval("downloadProgress", "a.mp4")).toBe(500);

    // Clearing the global floor relaxes fully to the configured default.
    await plugin.clearProgressCadence!({ cacheId, kind: KIND_DOWNLOAD, key: "*" });
    expect(emitter.minProgressInterval("downloadProgress", "a.mp4")).toBeNull();
  });

  it("ignores non-positive intervals and unknown kinds", async () => {
    const emitter = emitterFor(plugin, cacheId);
    await plugin.setProgressCadence!({
      cacheId, kind: KIND_DOWNLOAD, key: "a.mp4", intervalMs: 0, minBytes: -1,
    });
    // Unknown kind (2) → no-op, never touches the emitter.
    await plugin.setProgressCadence!({
      cacheId, kind: 2, key: "a.mp4", intervalMs: 50, minBytes: -1,
    });
    expect(emitter.minProgressInterval("downloadProgress", "a.mp4")).toBeNull();
  });

  it("does not throw for an unknown cacheId", async () => {
    await expect(
      plugin.setProgressCadence!({
        cacheId: "does-not-exist", kind: KIND_DOWNLOAD, key: "a", intervalMs: 50, minBytes: -1,
      }),
    ).resolves.toBeUndefined();
    await expect(
      plugin.clearProgressCadence!({ cacheId: "does-not-exist", kind: KIND_DOWNLOAD, key: "a" }),
    ).resolves.toBeUndefined();
  });

  it("disposes live registrations on destroy", async () => {
    const emitter = emitterFor(plugin, cacheId);
    await plugin.setProgressCadence!({
      cacheId, kind: KIND_DOWNLOAD, key: "a.mp4", intervalMs: 40, minBytes: -1,
    });
    expect(emitter.minProgressInterval("downloadProgress", "a.mp4")).toBe(40);
    await plugin.destroy({ cacheId });
    // Emitter is torn down with the cache; the disposer ran so nothing leaks.
    expect(emitter.minProgressInterval("downloadProgress", "a.mp4")).toBeNull();
  });
});
