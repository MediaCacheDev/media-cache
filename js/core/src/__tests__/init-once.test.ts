import { describe, it, expect, vi, afterEach } from "vitest";
import { createMediaCache } from "../media-cache.js";
import { MetadataStore } from "../metadata-store.js";
import { MemoryStorageAdapter } from "../storage/memory-storage.js";
import type { MediaCache } from "../types.js";

/**
 * One index load per cache, however many callers race for it.
 *
 * The index is read into memory whole, so a duplicate load is not just a
 * wasted pass over IndexedDB: `load()` re-`set`s every key from disk, and a
 * load finishing late overwrites entries an earlier one already handed out,
 * discarding access bookkeeping the coalesced write-back had not persisted
 * yet. The gate used to be a boolean set after the awaits, which every caller
 * arriving during the load read as `false`.
 */
describe("initialization runs once", () => {
  const instances: MediaCache[] = [];

  afterEach(() => {
    for (const c of instances) c.destroy();
    instances.length = 0;
    vi.restoreAllMocks();
  });

  function make(config: Parameters<typeof createMediaCache>[0] = {}) {
    const cache = createMediaCache({ storage: new MemoryStorageAdapter(), ...config });
    instances.push(cache);
    return cache;
  }

  it("loads the index once when several calls race the first one", async () => {
    const load = vi.spyOn(MetadataStore.prototype, "load");
    const cache = make({ sync: { onStartup: false } });

    await Promise.all([
      cache.has("https://cdn.example.com/a.jpg"),
      cache.has("https://cdn.example.com/b.jpg"),
      cache.has("https://cdn.example.com/c.jpg"),
    ]);

    expect(load).toHaveBeenCalledTimes(1);
  });

  it("loads the index once on a default cold start, which begins during construction", async () => {
    const load = vi.spyOn(MetadataStore.prototype, "load");
    // The startup reconciliation pass is on by default and is not awaited, so
    // it opens the init window before the caller's first call arrives.
    const cache = make();
    expect(load).toHaveBeenCalledTimes(1);

    await cache.has("https://cdn.example.com/a.jpg");

    expect(load).toHaveBeenCalledTimes(1);
  });

  it("lets the next caller retry after a failed init rather than caching the rejection", async () => {
    const load = vi
      .spyOn(MetadataStore.prototype, "load")
      .mockRejectedValueOnce(new Error("index unreadable"));
    const cache = make({ sync: { onStartup: false } });

    await expect(cache.has("https://cdn.example.com/a.jpg")).rejects.toThrow("index unreadable");

    await expect(cache.has("https://cdn.example.com/a.jpg")).resolves.toBe(false);
    expect(load).toHaveBeenCalledTimes(2);
  });
});
