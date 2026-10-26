import { describe, it, expect, vi, beforeEach } from "vitest";
import * as RN from "react-native";
const __mockNm = (RN as unknown as { __mockNm: Record<string, ReturnType<typeof vi.fn>> }).__mockNm;

import { NativeMediaCache } from "../native-media-cache";

describe("registerRangeDataSource", () => {
  let cache: NativeMediaCache;

  beforeEach(async () => {
    __mockNm.registerRangeDataSource.mockClear();
    __mockNm.unregisterRangeDataSource.mockClear();
    cache = await NativeMediaCache.create({ name: "range-data-source" });
  });

  it("registers as 'mediacache', progressive, with the cache's own strategy", async () => {
    expect(await cache.registerRangeDataSource()).toBe(true);
    const [instanceId, name, downloadMode, optionsJson] = __mockNm.registerRangeDataSource.mock.calls[0];
    expect(instanceId).toBe(cache.instanceId);
    expect(name).toBe("mediacache");
    expect(downloadMode).toBe("progressive");
    expect(JSON.parse(optionsJson)).not.toHaveProperty("strategy");
  });

  it("sends the download mode, strategy and request options", async () => {
    await cache.registerRangeDataSource("videos", {
      downloadMode: "full",
      strategy: "network-first",
      headers: { authorization: "Bearer t" },
      tags: ["alpha"],
    });
    const [, name, downloadMode, optionsJson] = __mockNm.registerRangeDataSource.mock.calls[0];
    const bundle = JSON.parse(optionsJson);
    expect(name).toBe("videos");
    expect(downloadMode).toBe("full");
    expect(bundle).toMatchObject({
      strategy: "network-first",
      headerKeys: ["authorization"],
      headerValues: ["Bearer t"],
      tags: ["alpha"],
    });
    expect(bundle).not.toHaveProperty("downloadMode");
  });

  it("resolves false when the native module predates it", async () => {
    const register = __mockNm.registerRangeDataSource;
    delete (__mockNm as Record<string, unknown>).registerRangeDataSource;
    try {
      const old = await NativeMediaCache.create({ name: "old-native" });
      expect(await old.registerRangeDataSource()).toBe(false);
    } finally {
      __mockNm.registerRangeDataSource = register;
    }
  });

  it("unregisters by name, and not after destroy", async () => {
    await cache.unregisterRangeDataSource("videos");
    expect(__mockNm.unregisterRangeDataSource).toHaveBeenCalledWith(cache.instanceId, "videos");
    await cache.destroy();
    await cache.unregisterRangeDataSource();
    expect(__mockNm.unregisterRangeDataSource).toHaveBeenCalledTimes(1);
  });
});
