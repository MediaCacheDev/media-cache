import { describe, it, expect } from "vitest";
import { toFacadeStats, toFacadeSyncResult } from "../facade-types.js";

const queue = { active: 0, queued: 0 };

describe("toFacadeStats", () => {
  it("renames what the facades renamed and keeps the byte totals", () => {
    const s = toFacadeStats(
      { totalFiles: 3, totalSizeBytes: 250, maxSizeBytes: 1000 },
      { active: 2, queued: 5 },
    );
    expect(s.entryCount).toBe(3);
    expect(s.totalSizeBytes).toBe(250);
    expect(s.maxSizeBytes).toBe(1000);
    expect(s.activeDownloads).toBe(2);
    expect(s.queuedDownloads).toBe(5);
  });

  it("reports usage on a 0-100 scale, like EvictionManager::usagePercent()", () => {
    const s = toFacadeStats({ totalFiles: 1, totalSizeBytes: 250, maxSizeBytes: 1000 }, queue);
    expect(s.usagePercent).toBe(25);
  });

  it("reports an unbounded cache as a 0 ceiling at 0% rather than dividing by it", () => {
    const s = toFacadeStats({ totalFiles: 1, totalSizeBytes: 250, maxSizeBytes: null }, queue);
    expect(s.maxSizeBytes).toBe(0);
    expect(s.usagePercent).toBe(0);
  });
});

describe("toFacadeSyncResult", () => {
  it("counts the orphan key lists and renames the removed-file count", () => {
    expect(
      toFacadeSyncResult({
        orphanedEntries: ["a", "b"],
        orphanedFiles: ["x", "y", "z"],
        removedOrphanedFiles: 3,
        repairedEntries: 4,
      }),
    ).toEqual({ orphanedEntries: 2, orphanedFiles: 3, removedFiles: 3, repairedEntries: 4 });
  });

  it("reports a clean sync as all zeros", () => {
    expect(
      toFacadeSyncResult({
        orphanedEntries: [],
        orphanedFiles: [],
        removedOrphanedFiles: 0,
        repairedEntries: 0,
      }),
    ).toEqual({ orphanedEntries: 0, orphanedFiles: 0, removedFiles: 0, repairedEntries: 0 });
  });
});
