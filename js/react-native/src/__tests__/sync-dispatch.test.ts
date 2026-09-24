/**
 * Dispatch tests for index sync.
 *
 * Two things have to survive the bridge. The `sync` config group must always
 * cross - unlike the other optional groups its defaults are "do something", so
 * an absent group would leave the native side guessing. And `sync()`'s
 * `removeOrphans` has three states where the bridge only carries numbers:
 * negative means "inherit the configured policy", which is what a bare call
 * must send.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
// Vitest aliases `react-native` to `__mocks__/react-native.ts`.
import * as RN from "react-native";
const __mockNm = (RN as unknown as { __mockNm: Record<string, ReturnType<typeof vi.fn>> })
  .__mockNm;

import { NativeMediaCache } from "../native-media-cache";

function createConfig(): Record<string, unknown> {
  const createMock = __mockNm.create as ReturnType<typeof vi.fn>;
  return createMock.mock.calls[0][0] as Record<string, unknown>;
}

function syncGroup(): Record<string, unknown> {
  return createConfig().sync as Record<string, unknown>;
}

describe("NativeMediaCache sync dispatch", () => {
  beforeEach(() => {
    for (const fn of Object.values(__mockNm)) {
      if (typeof fn === "function" && "mockClear" in fn) {
        (fn as { mockClear: () => void }).mockClear();
      }
    }
  });

  it("sends the sync group with repair-only defaults when unconfigured", async () => {
    await NativeMediaCache.create({ name: "sync-defaults" });
    expect(syncGroup()).toEqual({
      onStartup: true,
      periodic: false,
      intervalMs: 3_600_000,
      removeOrphanedFiles: false,
    });
  });

  it("forwards an explicit sync group verbatim", async () => {
    await NativeMediaCache.create({
      name: "sync-configured",
      sync: { onStartup: false, periodic: true, intervalMs: 60_000, removeOrphanedFiles: true },
    });
    expect(syncGroup()).toEqual({
      onStartup: false,
      periodic: true,
      intervalMs: 60_000,
      removeOrphanedFiles: true,
    });
  });

  it("treats an intervalMs on its own as asking for the timer", async () => {
    await NativeMediaCache.create({ name: "sync-interval", sync: { intervalMs: 30_000 } });
    expect(syncGroup().periodic).toBe(true);
    expect(syncGroup().intervalMs).toBe(30_000);
  });

  it("sends -1 for a bare sync() so native inherits the configured policy", async () => {
    const cache = await NativeMediaCache.create({ name: "sync-bare" });
    await cache.sync();
    expect(__mockNm.sync).toHaveBeenCalledWith(expect.any(Number), -1);
  });

  it("sends 1 / 0 for an explicit removeOrphans", async () => {
    const cache = await NativeMediaCache.create({ name: "sync-explicit" });
    await cache.sync({ removeOrphans: true });
    expect(__mockNm.sync).toHaveBeenLastCalledWith(expect.any(Number), 1);
    await cache.sync({ removeOrphans: false });
    expect(__mockNm.sync).toHaveBeenLastCalledWith(expect.any(Number), 0);
  });
});
