import { describe, it, expect } from "vitest";
import { RNFSStorageAdapter } from "../rnfs-storage.js";
import type { RNFS, RNFSDownloadOptions } from "../../types.js";
import type { DownloadToStorageInit } from "../../../types.js";

/**
 * Unit tests for `RNFSStorageAdapter.downloadToStorage` - the glue that maps
 * the adapter contract onto `RNFS.downloadFile(...)` + `stopDownload(...)`.
 * Mocks the library surface so the wiring (option names, begin/progress
 * callbacks, abort → stopDownload, result mapping) is verified without a device.
 */

interface FakeOptions {
  statusCode?: number;
  beginHeaders?: Record<string, string>;
  bytesWritten?: number;
  contentLength?: number;
  manualCancel?: boolean;
}

function makeFakeRNFS(opts: FakeOptions = {}) {
  const files = new Map<string, number>();
  const dirs = new Set<string>();
  const calls: {
    download: RNFSDownloadOptions[];
    stopped: number[];
    mkdir: string[];
  } = { download: [], stopped: [], mkdir: [] };

  const statusCode = opts.statusCode ?? 200;
  const bytesWritten = opts.bytesWritten ?? 42;
  const contentLength = opts.contentLength ?? bytesWritten;

  const fs: RNFS = {
    CachesDirectoryPath: "/caches",
    DocumentDirectoryPath: "/docs",
    readFile: async () => "",
    writeFile: async () => {},
    unlink: async (p) => {
      files.delete(p);
    },
    moveFile: async (from, to) => {
      const size = files.get(from);
      if (size !== undefined) {
        files.set(to, size);
        files.delete(from);
      }
    },
    exists: async (p) => files.has(p) || dirs.has(p),
    stat: async (p) => ({ size: files.get(p) ?? 0, isDirectory: () => dirs.has(p) }),
    readDir: async () => [],
    mkdir: async (p) => {
      calls.mkdir.push(p);
      dirs.add(p);
    },
    downloadFile: (options) => {
      calls.download.push(options);
      const jobId = calls.download.length;
      const promise = new Promise<{ jobId: number; statusCode: number; bytesWritten: number }>(
        (resolve, reject) => {
          const finish = () => {
            options.begin?.({ jobId, statusCode, contentLength, headers: opts.beginHeaders ?? {} });
            options.progress?.({ jobId, contentLength, bytesWritten });
            files.set(options.toFile, bytesWritten);
            resolve({ jobId, statusCode, bytesWritten });
          };
          if (opts.manualCancel) {
            (fs as unknown as { __reject?: () => void }).__reject = () =>
              reject(new Error("aborted"));
          } else {
            queueMicrotask(finish);
          }
        }
      );
      return { jobId, promise };
    },
    stopDownload: (jobId) => {
      calls.stopped.push(jobId);
      (fs as unknown as { __reject?: () => void }).__reject?.();
    },
  };

  return { fs, files, dirs, calls };
}

describe("RNFSStorageAdapter.downloadToStorage", () => {
  it("downloads to the resolved path and maps status + begin-callback headers", async () => {
    const { fs, files, calls } = makeFakeRNFS({
      statusCode: 200,
      beginHeaders: { ETag: '"v1"', "Content-Length": "42" },
      bytesWritten: 42,
    });
    const adapter = new RNFSStorageAdapter({ fs });

    const init: DownloadToStorageInit = { headers: { Authorization: "Bearer y" } };
    const res = await adapter.downloadToStorage("https://cdn.test/a.bin", "https://cdn.test/a.bin", init);

    const dest = adapter.getFilePath("https://cdn.test/a.bin");
    expect(calls.download).toHaveLength(1);
    expect(calls.download[0].fromUrl).toBe("https://cdn.test/a.bin");
    expect(calls.download[0].toFile).toBe(dest);
    expect(calls.download[0].headers).toEqual({ Authorization: "Bearer y" });

    expect(res.status).toBe(200);
    expect(res.size).toBe(42);
    expect(files.get(dest)).toBe(42);
    // Headers come from the begin callback, lower-cased.
    expect(res.headers).toEqual({ etag: '"v1"', "content-length": "42" });
  });

  it("forwards progress and only sets progressInterval when a callback is supplied", async () => {
    const ticks: Array<{ received: number; total: number | null }> = [];
    const { fs, calls } = makeFakeRNFS({ bytesWritten: 80, contentLength: 0 });
    const adapter = new RNFSStorageAdapter({ fs });

    await adapter.downloadToStorage("k", "https://cdn.test/k", {
      onProgress: (received, total) => ticks.push({ received, total }),
    });

    expect(ticks).toEqual([{ received: 80, total: null }]);
    expect(calls.download[0].progressInterval).toBe(250);
    expect(typeof calls.download[0].progress).toBe("function");
  });

  it("does not wire progress when no callback is supplied", async () => {
    const { fs, calls } = makeFakeRNFS();
    const adapter = new RNFSStorageAdapter({ fs });
    await adapter.downloadToStorage("k", "https://cdn.test/k", {});
    expect(calls.download[0].progress).toBeUndefined();
    expect(calls.download[0].progressInterval).toBeUndefined();
  });

  it("stops the in-flight job when the signal aborts", async () => {
    const { fs, calls } = makeFakeRNFS({ manualCancel: true });
    const adapter = new RNFSStorageAdapter({ fs });
    const ctrl = new AbortController();

    const p = adapter.downloadToStorage("k", "https://cdn.test/k", { signal: ctrl.signal });
    // Abort after the adapter has attached its listener (post-ensureDir).
    setTimeout(() => ctrl.abort(), 10);

    await expect(p).rejects.toThrow(/aborted/);
    expect(calls.stopped).toEqual([1]);
  });

  it("move() renames a staged file onto its final key, replacing any prior payload", async () => {
    const { fs, files } = makeFakeRNFS();
    const adapter = new RNFSStorageAdapter({ fs });

    const stagingKey = "k.part";
    const finalKey = "k";
    const staging = adapter.getFilePath(stagingKey);
    const dest = adapter.getFilePath(finalKey);

    // Seed a staged file and a stale pre-existing destination.
    files.set(staging, 100);
    files.set(dest, 7);

    await adapter.move(stagingKey, finalKey);

    expect(files.get(dest)).toBe(100); // replaced
    expect(files.has(staging)).toBe(false); // staging consumed
  });
});

describe("RNFSStorageAdapter key paths", () => {
  const BASE = "/caches/media-cache";

  it.each([
    "../../../docs/secret.db",
    "mediacache::../../../docs/secret.db",
    "https://cdn.test/a/../../../../docs/x",
    "./..",
    "..",
  ])("keeps %j inside the cache directory", (cacheKey) => {
    const { fs } = makeFakeRNFS();
    const path = new RNFSStorageAdapter({ fs }).getFilePath(cacheKey);
    expect(path.startsWith(`${BASE}/`)).toBe(true);
    const segments = path.slice(BASE.length + 1).split("/");
    expect(segments).not.toContain("..");
    expect(segments).not.toContain(".");
  });

  it("maps keys without dot segments to the same paths as before", () => {
    const { fs } = makeFakeRNFS();
    const adapter = new RNFSStorageAdapter({ fs });
    expect(adapter.getFilePath("https://cdn.test/a/b.mp4")).toBe(`${BASE}/cdn.test/a/b.mp4`);
    expect(adapter.getFilePath("mediacache::https://cdn.test/v.mp4?t=1")).toBe(
      `${BASE}/mediacache__https_/cdn.test/v.mp4_t=1`,
    );
    expect(adapter.getFilePath("clips/..hidden/a.b")).toBe(`${BASE}/clips/..hidden/a.b`);
  });
});
