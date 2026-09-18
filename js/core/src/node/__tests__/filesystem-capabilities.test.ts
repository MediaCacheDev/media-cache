/**
 * The optional `StorageAdapter` capabilities a real filesystem can support.
 * Each absent one costs something concrete: without `writeAt` a video cannot be
 * a single growable file, without `move` a staged download is committed by
 * copying it through the heap, and without `downloadToStorage` a cached video
 * is bounded by `--max-old-space-size` rather than by disk.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtemp, rm, writeFile, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FilesystemStorageAdapter } from "../filesystem-storage.js";
import { createMediaCache } from "../../media-cache.js";
import type { MediaCache } from "../../types.js";

const KEY = "https://cdn.example.com/video/movie.mp4";
const text = (buf: ArrayBuffer | null) => (buf ? new TextDecoder().decode(buf) : null);
const buf = (s: string) => new TextEncoder().encode(s).buffer as ArrayBuffer;

describe("FilesystemStorageAdapter - random access", () => {
  let dir: string;
  let storage: FilesystemStorageAdapter;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "mc-fs-ra-"));
    storage = new FilesystemStorageAdapter({ directory: dir });
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("advertises writeAt so the core does not downgrade sparse video storage", () => {
    expect(typeof storage.writeAt).toBe("function");
    expect(typeof storage.readAt).toBe("function");
  });

  it("writes at an offset into a file that does not exist yet", async () => {
    await storage.writeAt(KEY, 4, buf("BBBB"));
    const all = await storage.read(KEY);
    expect(all!.byteLength).toBe(8);
    expect(text(all!.slice(4))).toBe("BBBB");
  });

  it("preserves bytes outside the written window", async () => {
    await storage.write(KEY, buf("AAAAAAAA"));
    await storage.writeAt(KEY, 2, buf("XX"));
    expect(text(await storage.read(KEY))).toBe("AAXXAAAA");
  });

  it("grows a file sparsely rather than truncating it", async () => {
    await storage.write(KEY, buf("AAAA"));
    await storage.writeAt(KEY, 8, buf("BB"));
    expect((await storage.read(KEY))!.byteLength).toBe(10);
  });

  it("reads a window out of the middle", async () => {
    await storage.write(KEY, buf("0123456789"));
    expect(text(await storage.readAt(KEY, 3, 4))).toBe("3456");
  });

  it("returns null reading a key that is not there", async () => {
    expect(await storage.readAt("ghost", 0, 10)).toBeNull();
  });

  it("short-reads at the end of the file instead of over-reporting", async () => {
    await storage.write(KEY, buf("0123"));
    const tail = await storage.readAt(KEY, 2, 100);
    expect(tail!.byteLength).toBe(2);
    expect(text(tail)).toBe("23");
  });

  it("keeps writeAt entries listable under their real key", async () => {
    await storage.writeAt(KEY, 0, buf("data"));
    expect(await storage.listKeys()).toEqual([KEY]);
  });
});

describe("FilesystemStorageAdapter - move", () => {
  let dir: string;
  let storage: FilesystemStorageAdapter;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "mc-fs-move-"));
    storage = new FilesystemStorageAdapter({ directory: dir });
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("commits a staged download onto its final key", async () => {
    await storage.write(`${KEY}.part`, buf("fresh bytes"), { contentType: "video/mp4" });
    await storage.move(`${KEY}.part`, KEY);

    expect(text(await storage.read(KEY))).toBe("fresh bytes");
    expect(await storage.read(`${KEY}.part`)).toBeNull();
  });

  it("replaces an existing destination", async () => {
    await storage.write(KEY, buf("stale"));
    await storage.write(`${KEY}.part`, buf("fresh"));
    await storage.move(`${KEY}.part`, KEY);

    expect(text(await storage.read(KEY))).toBe("fresh");
  });

  it("re-stamps the sidecar so the moved entry lists under its new key", async () => {
    await storage.write(`${KEY}.part`, buf("x"), { contentType: "video/mp4" });
    await storage.move(`${KEY}.part`, KEY);

    expect(await storage.listKeys()).toEqual([KEY]);
    expect(await storage.readContentType(KEY)).toBe("video/mp4");
  });

  it("leaves no sidecar behind at the source", async () => {
    await storage.write(`${KEY}.part`, buf("x"), { contentType: "video/mp4" });
    await storage.move(`${KEY}.part`, KEY);

    expect(await storage.getTotalSize()).toBe(1);
  });
});

describe("FilesystemStorageAdapter - downloadToStorage", () => {
  let dir: string;
  let storage: FilesystemStorageAdapter;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "mc-fs-dl-"));
    storage = new FilesystemStorageAdapter({ directory: dir });
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
    vi.unstubAllGlobals();
  });

  const respondWith = (body: string, init: ResponseInit = {}) =>
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(new TextEncoder().encode(body), {
          status: 200,
          headers: { "content-type": "video/mp4", "content-length": String(body.length) },
          ...init,
        }),
      ),
    );

  it("streams a response to disk and reports what it stored", async () => {
    respondWith("movie-bytes");

    const result = await storage.downloadToStorage(KEY, "https://cdn.example.com/movie.mp4", {});

    expect(result.status).toBe(200);
    expect(result.size).toBe("movie-bytes".length);
    expect(text(await storage.read(KEY))).toBe("movie-bytes");
  });

  it("lower-cases response headers for the engine's TTL/ETag parsing", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(new TextEncoder().encode("x"), {
          status: 200,
          headers: { ETag: '"abc"', "Cache-Control": "max-age=60" },
        }),
      ),
    );

    const result = await storage.downloadToStorage(KEY, "https://cdn.example.com/m.mp4", {});
    expect(result.headers.etag).toBe('"abc"');
    expect(result.headers["cache-control"]).toBe("max-age=60");
  });

  it("records the content type so the SW can serve it back", async () => {
    respondWith("movie-bytes");
    await storage.downloadToStorage(KEY, "https://cdn.example.com/m.mp4", {});
    expect(await storage.readContentType(KEY)).toBe("video/mp4");
  });

  it("reports progress as bytes land", async () => {
    respondWith("0123456789");
    const onProgress = vi.fn();

    await storage.downloadToStorage(KEY, "https://cdn.example.com/m.mp4", { onProgress });

    expect(onProgress).toHaveBeenCalled();
    const [received, total] = onProgress.mock.calls.at(-1)!;
    expect(received).toBe(10);
    expect(total).toBe(10);
  });

  it("never lets an error response clobber a good cached entry", async () => {
    await storage.write(KEY, buf("the good bytes"), { contentType: "video/mp4" });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(new TextEncoder().encode("<html>404</html>"), { status: 404 })),
    );

    const result = await storage.downloadToStorage(KEY, "https://cdn.example.com/m.mp4", {});

    expect(result.status).toBe(404);
    expect(result.size).toBe(0);
    expect(text(await storage.read(KEY))).toBe("the good bytes");
  });

  it("leaves no partial file behind when the transfer fails", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode("half"));
              controller.error(new Error("connection reset"));
            },
          }),
          { status: 200 },
        ),
      ),
    );

    await expect(
      storage.downloadToStorage(KEY, "https://cdn.example.com/m.mp4", {}),
    ).rejects.toThrow();

    expect(await storage.read(KEY)).toBeNull();
    expect(await storage.getTotalSize()).toBe(0);
  });
});

describe("FilesystemStorageAdapter - durability and paths", () => {
  let dir: string;
  let storage: FilesystemStorageAdapter;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "mc-fs-dur-"));
    storage = new FilesystemStorageAdapter({ directory: dir });
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("hands out a real filesystem path for a key", async () => {
    await storage.write(KEY, buf("bytes"));
    const path = await storage.getFilePath(KEY);

    expect(path.startsWith(dir)).toBe(true);
    expect(await readFile(path, "utf8")).toBe("bytes");
  });

  it("gives a path for a key that has not been written yet", async () => {
    expect(await storage.getFilePath(KEY)).toContain("movie.mp4");
  });

  it("leaves no temp files behind after a write", async () => {
    await storage.write(KEY, buf("bytes"));
    const keys = await storage.listKeys();
    expect(keys.every((k) => !k.includes(".tmp-"))).toBe(true);
  });

  it("replaces an entry atomically rather than truncating in place", async () => {
    await storage.write(KEY, buf("original"));
    const path = await storage.getFilePath(KEY);
    const before = (await stat(path)).ino;

    await storage.write(KEY, buf("replacement"));

    // A fresh inode proves the bytes arrived via rename, so a crash mid-write
    // leaves the old entry intact instead of a truncated one.
    expect((await stat(path)).ino).not.toBe(before);
    expect(text(await storage.read(KEY))).toBe("replacement");
  });

  it("creates its base directory lazily without racing on a burst of writes", async () => {
    const fresh = new FilesystemStorageAdapter({ directory: join(dir, "not-yet") });
    await Promise.all(
      Array.from({ length: 25 }, (_, i) => fresh.write(`https://cdn.test/${i}.bin`, buf("x"))),
    );
    expect(await fresh.listKeys()).toHaveLength(25);
  });

  it("ignores a stray temp file left by a crashed write", async () => {
    await storage.write(KEY, buf("bytes"));
    await writeFile(join(dir, "cdn.example.com", "video", "movie.mp4.tmp-abc123"), "junk");

    expect(await storage.listKeys()).toEqual([KEY]);
    expect(await storage.getTotalSize()).toBe(5);
  });
});

describe("Node cache end to end", () => {
  let dir: string;
  let cache: MediaCache | undefined;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "mc-fs-e2e-"));
  });
  afterEach(async () => {
    // Awaited: the shutdown genuinely is awaitable now, so no retries. A
    // reappearance of `ENOTEMPTY` here means something started writing again
    // after `destroy()` resolved.
    await cache?.destroy();
    cache = undefined;
    const clean = { recursive: true, force: true };
    await rm(dir, clean);
    await rm(`${dir}-index`, clean);
  });

  const fetcher = (body = "file-content") =>
    vi.fn(async () =>
      new Response(new TextEncoder().encode(body), {
        status: 200,
        headers: { "Content-Type": "image/jpeg" },
      }),
    );

  it("serves the second read from disk instead of the network", async () => {
    const storage = new FilesystemStorageAdapter({ directory: dir });
    const request = fetcher();
    cache = createMediaCache({ storage, request });

    const first = await cache.get("https://cdn.example.com/a.jpg");
    expect(first.fromCache).toBe(false);

    const second = await cache.get("https://cdn.example.com/a.jpg");
    expect(second.fromCache).toBe(true);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("writes the index as granular records, not one whole-index blob", async () => {
    const storage = new FilesystemStorageAdapter({ directory: dir });
    cache = createMediaCache({ storage, request: fetcher() });

    await cache.get("https://cdn.example.com/a.jpg");
    await cache.get("https://cdn.example.com/b.jpg");

    // The blob-tier fallback would have parked one `__meta_index__` file in the
    // data tree; the granular companion writes one record per entry next door.
    expect(await storage.listKeys()).not.toContain("mediacache::__meta_index__");
    const indexed = await storage
      .createIndexAdapter()
      .getBlob("mediacache::__meta_index__");
    expect(indexed).toBeNull();
  });

  it("reports a size that eviction can act on", async () => {
    const storage = new FilesystemStorageAdapter({ directory: dir });
    cache = createMediaCache({ storage, request: fetcher("0123456789") });

    await cache.get("https://cdn.example.com/a.jpg");

    // A zero here is the failure that lets a Node cache grow without bound.
    expect(await storage.getTotalSize()).toBeGreaterThan(0);
  });

  it("survives a restart against the same directory", async () => {
    const request = fetcher();
    const first = createMediaCache({
      storage: new FilesystemStorageAdapter({ directory: dir }),
      request,
    });
    await first.get("https://cdn.example.com/a.jpg");
    await first.destroy();

    cache = createMediaCache({
      storage: new FilesystemStorageAdapter({ directory: dir }),
      request,
    });
    const reopened = await cache.get("https://cdn.example.com/a.jpg");

    expect(reopened.fromCache).toBe(true);
    expect(request).toHaveBeenCalledTimes(1);
  });
});
