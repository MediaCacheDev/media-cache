import { describe, it, expect } from "vitest";
import { ExpoStorageAdapter } from "../expo-storage.js";
import type { ExpoFS } from "../../types.js";
import type { DownloadToStorageInit } from "../../../types.js";

/**
 * Unit tests for `ExpoStorageAdapter.downloadToStorage` - the glue that maps
 * the adapter contract onto `FileSystem.downloadAsync(url, fileUri, ...)`.
 * Mocks the library surface so the wiring (args, parent-dir creation, result
 * mapping) is verified without a device. `downloadAsync` exposes no byte
 * progress, so the adapter intentionally ignores `init.onProgress`.
 */

interface FakeOptions {
  status?: number;
  headers?: Record<string, string>;
  bodyLen?: number;
}

function makeFakeExpoFS(opts: FakeOptions = {}) {
  const files = new Map<string, number>();
  const dirs = new Set<string>();
  const calls: {
    download: Array<{ url: string; fileUri: string; headers?: Record<string, string> }>;
    mkdir: string[];
  } = { download: [], mkdir: [] };

  const status = opts.status ?? 200;
  const headers = opts.headers ?? {};
  const bodyLen = opts.bodyLen ?? 64;

  const fs: ExpoFS = {
    cacheDirectory: "file:///cache/",
    documentDirectory: "file:///docs/",
    readAsStringAsync: async () => "",
    writeAsStringAsync: async () => {},
    deleteAsync: async (uri) => {
      files.delete(uri);
    },
    moveAsync: async ({ from, to }) => {
      const size = files.get(from);
      if (size !== undefined) {
        files.set(to, size);
        files.delete(from);
      }
    },
    getInfoAsync: async (uri) => ({
      exists: files.has(uri) || dirs.has(uri),
      size: files.get(uri),
      isDirectory: dirs.has(uri),
      uri,
    }),
    makeDirectoryAsync: async (uri) => {
      calls.mkdir.push(uri);
      dirs.add(uri);
    },
    readDirectoryAsync: async () => [],
    downloadAsync: async (url, fileUri, options) => {
      calls.download.push({ url, fileUri, headers: options?.headers });
      files.set(fileUri, bodyLen);
      return { status, headers, uri: fileUri };
    },
  };

  return { fs, files, dirs, calls };
}

describe("ExpoStorageAdapter.downloadToStorage", () => {
  it("downloads to the resolved uri, creates parent dirs, and maps the result", async () => {
    const { fs, files, calls } = makeFakeExpoFS({
      status: 200,
      headers: { ETag: '"e1"', "Cache-Control": "max-age=30" },
      bodyLen: 999,
    });
    const adapter = new ExpoStorageAdapter({ fs });

    const init: DownloadToStorageInit = { headers: { Authorization: "Bearer z" } };
    const res = await adapter.downloadToStorage("https://cdn.test/a.bin", "https://cdn.test/a.bin", init);

    const uri = adapter.getFilePath("https://cdn.test/a.bin");
    expect(calls.download).toEqual([
      { url: "https://cdn.test/a.bin", fileUri: uri, headers: { Authorization: "Bearer z" } },
    ]);
    // Mirror layout: the nested parent directory was created.
    expect(calls.mkdir).toContain(uri.substring(0, uri.lastIndexOf("/")));

    expect(res.status).toBe(200);
    expect(res.size).toBe(999);
    expect(files.get(uri)).toBe(999);
    expect(res.headers).toEqual({ etag: '"e1"', "cache-control": "max-age=30" });
  });

  it("ignores onProgress (downloadAsync has no byte-progress callback)", async () => {
    const ticks: number[] = [];
    const { fs } = makeFakeExpoFS({ bodyLen: 10 });
    const adapter = new ExpoStorageAdapter({ fs });

    const res = await adapter.downloadToStorage("k", "https://cdn.test/k", {
      onProgress: (received) => ticks.push(received),
    });

    expect(ticks).toEqual([]);
    expect(res.size).toBe(10);
  });

  it("move() renames a staged file onto its final key, replacing any prior payload", async () => {
    const { fs, files } = makeFakeExpoFS();
    const adapter = new ExpoStorageAdapter({ fs });

    const staging = adapter.getFilePath("k.part");
    const dest = adapter.getFilePath("k");
    files.set(staging, 100);
    files.set(dest, 7);

    await adapter.move("k.part", "k");

    expect(files.get(dest)).toBe(100);
    expect(files.has(staging)).toBe(false);
  });
});

describe("ExpoStorageAdapter key paths", () => {
  const BASE = "file:///cache/media-cache";

  it.each([
    "../../../docs/secret.db",
    "mediacache::../../../docs/secret.db",
    "https://cdn.test/a/../../../../docs/x",
    "./..",
    "..",
  ])("keeps %j inside the cache directory", (cacheKey) => {
    const { fs } = makeFakeExpoFS();
    const uri = new ExpoStorageAdapter({ fs }).getFilePath(cacheKey);
    expect(uri.startsWith(`${BASE}/`)).toBe(true);
    const segments = uri.slice(BASE.length + 1).split("/");
    expect(segments).not.toContain("..");
    expect(segments).not.toContain(".");
  });

  it("maps keys without dot segments to the same paths as before", () => {
    const { fs } = makeFakeExpoFS();
    const adapter = new ExpoStorageAdapter({ fs });
    expect(adapter.getFilePath("https://cdn.test/a/b.mp4")).toBe(`${BASE}/cdn.test/a/b.mp4`);
    expect(adapter.getFilePath("mediacache::https://cdn.test/v.mp4?t=1")).toBe(
      `${BASE}/mediacache__https_/cdn.test/v.mp4_t=1`,
    );
    expect(adapter.getFilePath("clips/..hidden/a.b")).toBe(`${BASE}/clips/..hidden/a.b`);
  });
});
