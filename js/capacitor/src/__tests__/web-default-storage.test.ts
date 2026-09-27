/**
 * Which storage adapter the web shim builds when the app names none.
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import { MediaCacheWeb } from "../web";
import { CacheApiStorageAdapter, IndexedDBStorageAdapter, OPFSStorageAdapter } from "media-cache/web";

vi.mock("@capacitor/core", () => ({
  WebPlugin: class WebPlugin {
    notifyListeners(_name: string, _data: any) {}
  },
}));

type Resolve = (resolved: Record<string, unknown>) => Promise<unknown>;

function resolveStorage(resolved: Record<string, unknown>): Promise<unknown> {
  const plugin = new MediaCacheWeb() as unknown as { resolveStorage: Resolve };
  return plugin.resolveStorage.call(plugin, resolved);
}

describe("web default storage", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("uses the Cache API when no storage or storageType is given", async () => {
    vi.stubGlobal("caches", { open: async () => ({}) });
    expect(await resolveStorage({ name: "media" })).toBeInstanceOf(CacheApiStorageAdapter);
  });

  it("falls back to IndexedDB where the Cache API is unavailable", async () => {
    vi.stubGlobal("caches", undefined);
    expect(await resolveStorage({ name: "media" })).toBeInstanceOf(IndexedDBStorageAdapter);
  });

  it("honours an explicit storageType over the default", async () => {
    vi.stubGlobal("caches", { open: async () => ({}) });
    expect(await resolveStorage({ name: "media", storageType: "indexeddb" })).toBeInstanceOf(IndexedDBStorageAdapter);
    expect(await resolveStorage({ name: "media", storageType: "opfs" })).toBeInstanceOf(OPFSStorageAdapter);
  });
});
