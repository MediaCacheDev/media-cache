import { describe, it, expect } from "vitest";
import {
  BlobUtilStorageAdapter,
  type BlobUtil,
  type BlobUtilFetchTask,
} from "../blob-util-storage.js";
import type { DownloadToStorageInit } from "../../../types.js";

/**
 * Unit tests for `BlobUtilStorageAdapter.downloadToStorage` - the glue that
 * maps the adapter contract onto `ReactNativeBlobUtil.config({ path }).fetch()`.
 * These mock the library surface so the wiring (method name, args, progress
 * parsing, abort → cancel, result mapping) is verified without a device.
 */

interface FakeOptions {
  status?: number;
  headers?: Record<string, string>;
  bodyLen?: number;
  /** total reported to progress; defaults to bodyLen. <=0 → adapter maps to null. */
  progressTotal?: number;
  /** When true, the task stays pending until cancel() is called (drives abort tests). */
  manualCancel?: boolean;
}

function makeFakeBlobUtil(opts: FakeOptions = {}) {
  const files = new Map<string, number>();
  const dirs = new Set<string>();
  const calls: {
    config: Array<{ path: string }>;
    fetch: Array<{ method: string; url: string; headers?: Record<string, string> }>;
    cancelled: boolean;
  } = { config: [], fetch: [], cancelled: false };

  const bodyLen = opts.bodyLen ?? 27;
  const status = opts.status ?? 200;
  const headers = opts.headers ?? { "Content-Type": "application/octet-stream" };

  const blobUtil: BlobUtil = {
    fs: {
      dirs: { CacheDir: "/cache", DocumentDir: "/docs" },
      writeFile: async () => {},
      readFile: async () => [],
      appendFile: async () => 0,
      unlink: async (p) => {
        files.delete(p);
      },
      mv: async (from, to) => {
        const size = files.get(from);
        if (size !== undefined) {
          files.set(to, size);
          files.delete(from);
        }
      },
      exists: async (p) => files.has(p) || dirs.has(p),
      stat: async (p) => ({ size: files.get(p) ?? 0, type: "file" }),
      ls: async () => [],
      mkdir: async (p) => {
        dirs.add(p);
      },
      isDir: async (p) => dirs.has(p),
    },
    config: ({ path }) => {
      calls.config.push({ path });
      return {
        fetch: (method, url, fetchHeaders) => {
          calls.fetch.push({ method, url, headers: fetchHeaders });
          let progressHandler:
            | ((received: string | number, total: string | number) => void)
            | undefined;
          let rejectFn: (err: Error) => void = () => {};

          const inner = new Promise<{
            info(): { status: number; headers: Record<string, string> };
          }>((resolve, reject) => {
            rejectFn = reject;
            if (!opts.manualCancel) {
              queueMicrotask(() => {
                files.set(path, bodyLen);
                progressHandler?.(String(bodyLen), String(opts.progressTotal ?? bodyLen));
                resolve({ info: () => ({ status, headers }) });
              });
            }
          });

          const task = inner as BlobUtilFetchTask;
          task.progress = (h) => {
            progressHandler = h;
            return task;
          };
          task.cancel = () => {
            calls.cancelled = true;
            if (opts.manualCancel) rejectFn(new Error("aborted"));
          };
          return task;
        },
      };
    },
  };

  return { blobUtil, files, dirs, calls };
}

describe("BlobUtilStorageAdapter.downloadToStorage", () => {
  it("streams to the flat key path via config().fetch and maps the result", async () => {
    const { blobUtil, files, calls } = makeFakeBlobUtil({
      status: 200,
      headers: { ETag: '"abc"', "Cache-Control": "max-age=60" },
      bodyLen: 1234,
    });
    const adapter = new BlobUtilStorageAdapter({ blobUtil });

    const init: DownloadToStorageInit = { headers: { Authorization: "Bearer x" } };
    const res = await adapter.downloadToStorage("https://cdn.test/a.bin", "https://cdn.test/a.bin", init);

    const expectedPath = adapter.getFilePath("https://cdn.test/a.bin");
    expect(calls.config).toEqual([{ path: expectedPath }]);
    expect(calls.fetch).toEqual([
      { method: "GET", url: "https://cdn.test/a.bin", headers: { Authorization: "Bearer x" } },
    ]);
    expect(res.status).toBe(200);
    expect(res.size).toBe(1234);
    expect(files.get(expectedPath)).toBe(1234);
    // Header names lower-cased for the engine's case-insensitive lookups.
    expect(res.headers).toEqual({ etag: '"abc"', "cache-control": "max-age=60" });
  });

  it("forwards byte-progress, parsing string counters and nulling unknown totals", async () => {
    const ticks: Array<{ received: number; total: number | null }> = [];
    const { blobUtil } = makeFakeBlobUtil({ bodyLen: 500, progressTotal: 0 });
    const adapter = new BlobUtilStorageAdapter({ blobUtil });

    await adapter.downloadToStorage("k", "https://cdn.test/k", {
      onProgress: (received, total) => ticks.push({ received, total }),
    });

    expect(ticks).toEqual([{ received: 500, total: null }]);
  });

  it("aborts the in-flight task when the signal fires", async () => {
    const { blobUtil, calls } = makeFakeBlobUtil({ manualCancel: true });
    const adapter = new BlobUtilStorageAdapter({ blobUtil });
    const ctrl = new AbortController();

    const p = adapter.downloadToStorage("k", "https://cdn.test/k", { signal: ctrl.signal });
    // Abort after the adapter has attached its listener (post-ensureDir).
    setTimeout(() => ctrl.abort(), 10);

    await expect(p).rejects.toThrow(/aborted/);
    expect(calls.cancelled).toBe(true);
  });

  it("move() renames a staged file onto its final key, replacing any prior payload", async () => {
    const { blobUtil, files } = makeFakeBlobUtil();
    const adapter = new BlobUtilStorageAdapter({ blobUtil });

    const staging = adapter.getFilePath("k.part");
    const dest = adapter.getFilePath("k");
    files.set(staging, 100);
    files.set(dest, 7);

    await adapter.move("k.part", "k");

    expect(files.get(dest)).toBe(100);
    expect(files.has(staging)).toBe(false);
  });
});

describe("BlobUtilStorageAdapter base directory creation", () => {
  /**
   * The real `ReactNativeBlobUtil.fs.mkdir` rejects with "Folder … already
   * exists" rather than succeeding quietly, so a concurrent first burst must
   * not produce more than one attempt.
   */
  function makeStrictMkdirBlobUtil() {
    const { blobUtil, files, dirs } = makeFakeBlobUtil();
    let mkdirCalls = 0;
    blobUtil.fs.mkdir = async (p: string) => {
      mkdirCalls++;
      if (dirs.has(p)) throw new Error(`Folder '${p}' already exists`);
      dirs.add(p);
    };
    return { blobUtil, files, dirs, mkdirCalls: () => mkdirCalls };
  }

  it("creates the base directory once under a concurrent first burst", async () => {
    const { blobUtil, mkdirCalls } = makeStrictMkdirBlobUtil();
    const adapter = new BlobUtilStorageAdapter({ blobUtil, subdir: "burst" });

    await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        adapter.downloadToStorage(`k${i}`, `https://cdn.test/k${i}`, {}),
      ),
    );

    expect(mkdirCalls()).toBe(1);
  });

  it("retries directory creation after a failed attempt", async () => {
    const { blobUtil } = makeStrictMkdirBlobUtil();
    let failNext = true;
    const inner = blobUtil.fs.mkdir;
    blobUtil.fs.mkdir = async (p: string) => {
      if (failNext) {
        failNext = false;
        throw new Error("transient");
      }
      await inner(p);
    };
    const adapter = new BlobUtilStorageAdapter({ blobUtil, subdir: "retry" });

    await expect(adapter.exists("k")).rejects.toThrow(/transient/);
    await expect(adapter.exists("k")).resolves.toBe(false);
  });
});
