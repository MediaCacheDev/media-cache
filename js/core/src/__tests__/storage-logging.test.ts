/**
 * Storage adapters are built by the app, so they receive the cache's log through
 * `_attachLog`. The records that matter are the ones where a failed read is
 * reported as an absence: the cache then looks smaller - or emptier - than it is.
 */
import { describe, expect, it, vi } from "vitest";
import { attachLog, createLog, createRecordingLogger } from "../logging/index.js";
import { BlobUtilStorageAdapter } from "../react-native/storage/blob-util-storage.js";

function fakeBlobUtil(overrides: Record<string, unknown> = {}) {
  return {
    fs: {
      dirs: { CacheDir: "/cache", DocumentDir: "/docs" },
      exists: vi.fn(async () => true),
      mkdir: vi.fn(async () => {}),
      ls: vi.fn(async () => ["a", "b"]),
      stat: vi.fn(async () => ({ size: 10 })),
      readFile: vi.fn(async () => [1, 2, 3]),
      writeFile: vi.fn(async () => {}),
      appendFile: vi.fn(async () => {}),
      unlink: vi.fn(async () => {}),
      mv: vi.fn(async () => {}),
      ...overrides,
    },
    config: vi.fn(),
  };
}

function adapter(overrides?: Record<string, unknown>) {
  const blobUtil = fakeBlobUtil(overrides);
  const logger = createRecordingLogger();
  const store = new BlobUtilStorageAdapter({ blobUtil } as never);
  attachLog(store, createLog({ sink: logger, level: "warn" }));
  return { store, logger };
}

describe("storage adapter logging", () => {
  it("reports an unreadable directory rather than pretending the cache is empty", async () => {
    const { store, logger } = adapter({
      ls: vi.fn(async () => {
        throw new Error("EACCES");
      }),
    });

    await expect(store.listCacheKeys()).resolves.toEqual([]);
    expect(logger.records[0]).toMatchObject({
      level: "warn",
      event: "storage.read_failed",
      context: { reason: "list-keys", plugin: "react-native-blob-util" },
    });
  });

  it("reports a zero total, which would otherwise switch eviction off", async () => {
    let calls = 0;
    const { store, logger } = adapter({
      ls: vi.fn(async () => {
        // The first call (listCacheKeys in ensureDir path) succeeds; the total fails.
        calls += 1;
        throw new Error("EIO");
      }),
    });

    await expect(store.getTotalSize()).resolves.toBe(0);
    expect(calls).toBe(1);
    expect(logger.records[0]).toMatchObject({
      level: "warn",
      event: "storage.read_failed",
      context: { reason: "total-size" },
    });
    expect(logger.records[0].context?.message).toContain("eviction");
  });

  it("stays silent on the happy path", async () => {
    const { store, logger } = adapter();

    await store.listCacheKeys();
    await store.getTotalSize();

    expect(logger.records).toEqual([]);
  });

  it("is silent when never attached, as a standalone adapter should be", async () => {
    const blobUtil = fakeBlobUtil({
      ls: vi.fn(async () => {
        throw new Error("EACCES");
      }),
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const store = new BlobUtilStorageAdapter({ blobUtil } as never);

    await expect(store.listCacheKeys()).resolves.toEqual([]);
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });
});
