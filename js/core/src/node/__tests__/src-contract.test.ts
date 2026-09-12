/**
 * The test that was missing, and the reason `src` could be wrong for so long:
 * **take the returned `src`, load it, and assert the bytes came from the
 * cache.**
 *
 * The old suite never did this. It asserted `src` against an expected string,
 * and the buggy fallback value was the origin URL — so
 * `expect(result.src).toBe(TEST_URL)` passed while `src` pointed at the
 * network. Anything here that only compared strings would reproduce that hole,
 * so these tests resolve the `src` and check the bytes behind it.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { FilesystemStorageAdapter } from "../filesystem-storage.js";
import { MemoryStorageAdapter } from "../../storage/memory-storage.js";
import { createMediaCache } from "../../media-cache.js";
import { toFileUri, isWebRuntime, blobSrcForWindow } from "../../src-resolution.js";
import type { MediaCache } from "../../types.js";

const URL_KEY = "https://cdn.example.com/media/clip.mp4";
const BODY = "the actual cached bytes";

function respondWith(body: string, contentType = "video/mp4") {
  return vi.fn(
    async () =>
      new Response(new TextEncoder().encode(body), {
        status: 200,
        headers: { "content-type": contentType, "content-length": String(body.length) },
      }),
  );
}

describe("CachedMedia.src on Node — file-backed storage", () => {
  let dir: string;
  let cache: MediaCache;
  let fetchSpy: ReturnType<typeof respondWith>;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "mc-src-fs-"));
    fetchSpy = respondWith(BODY);
    cache = createMediaCache({
      storage: new FilesystemStorageAdapter({ directory: dir }),
      request: fetchSpy,
      logLevel: "silent",
    });
  });

  afterEach(async () => {
    // Awaited, so the final flush has landed before the directory goes. No
    // `maxRetries` needed — if this starts flaking, `destroy()` has regressed.
    await cache.destroy();
    await rm(dir, { recursive: true, force: true });
  });

  it("returns a file:// URI rather than the origin URL", async () => {
    const media = await cache.get(URL_KEY);
    expect(media.src.startsWith("file://")).toBe(true);
    expect(media.src).not.toBe(URL_KEY);
  });

  it("points at the cached bytes — the assertion the old suite never made", async () => {
    const media = await cache.get(URL_KEY);
    const onDisk = await readFile(fileURLToPath(media.src), "utf8");
    expect(onDisk).toBe(BODY);
  });

  it("resolves without touching the network on a second get", async () => {
    await cache.get(URL_KEY);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    const again = await cache.get(URL_KEY);
    expect(again.fromCache).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    // The point: loading `src` cannot reach the network, because it is a path.
    expect(await readFile(fileURLToPath(again.src), "utf8")).toBe(BODY);
  });

  it("never mints a blob URL, which would copy the file into the heap", async () => {
    const mint = vi.spyOn(URL, "createObjectURL");
    const media = await cache.get(URL_KEY);
    expect(mint).not.toHaveBeenCalled();
    expect(media.src.startsWith("blob:")).toBe(false);
    mint.mockRestore();
  });

  it("survives keys whose path needs encoding", async () => {
    const spacey = "https://cdn.example.com/my videos/a b#c.mp4";
    const media = await cache.get(spacey);
    expect(await readFile(fileURLToPath(media.src), "utf8")).toBe(BODY);
  });
});

describe("CachedMedia.src on Node — memory storage", () => {
  let cache: MediaCache;

  afterEach(() => cache?.destroy());

  it("is empty rather than the origin URL, which would silently re-download", async () => {
    const fetchSpy = respondWith(BODY);
    cache = createMediaCache({
      storage: new MemoryStorageAdapter(),
      request: fetchSpy,
      logLevel: "silent",
    });

    const media = await cache.get(URL_KEY);
    expect(media.src).toBe("");
    // The bytes are still reachable; only the URL for them is missing.
    expect(new TextDecoder().decode(await media.data())).toBe(BODY);
  });

  it("warns so the empty src is not a silent surprise", async () => {
    const warn = vi.fn();
    cache = createMediaCache({
      storage: new MemoryStorageAdapter(),
      request: respondWith(BODY),
      logLevel: "warn",
      logger: { log: warn },
    });

    await cache.get(URL_KEY);
    const events = warn.mock.calls.map(([, event]) => event);
    expect(events).toContain("storage.src_unavailable");
  });
});

describe("objectUrl() — the memory-storage escape hatch", () => {
  let cache: MediaCache;

  afterEach(() => cache?.destroy());

  function memoryCache() {
    return createMediaCache({
      storage: new MemoryStorageAdapter(),
      request: respondWith(BODY),
      logLevel: "silent",
    });
  }

  it("mints a blob URL over the cached bytes when asked", async () => {
    cache = memoryCache();
    const media = await cache.get(URL_KEY);
    expect(media.src).toBe("");

    const url = await media.objectUrl();
    expect(url.startsWith("blob:")).toBe(true);
    expect(await (await fetch(url)).text()).toBe(BODY);
    URL.revokeObjectURL(url);
  });

  it("allocates nothing unless it is called", async () => {
    cache = memoryCache();
    const mint = vi.spyOn(URL, "createObjectURL");
    await cache.get(URL_KEY);
    // The whole point of a method rather than a lazy `src` getter: resolving
    // an entry, and the handle reading its `src`, must cost no allocation.
    expect(mint).not.toHaveBeenCalled();
    mint.mockRestore();
  });

  it("is memoised, so two callers share one blob and one revoke suffices", async () => {
    cache = memoryCache();
    const media = await cache.get(URL_KEY);

    const [a, b] = await Promise.all([media.objectUrl(), media.objectUrl()]);
    expect(a).toBe(b);
    URL.revokeObjectURL(a);
  });

  it("is revoked by release(), so the bytes are not pinned forever", async () => {
    cache = memoryCache();
    const revoke = vi.spyOn(URL, "revokeObjectURL");

    const handle = cache.get(URL_KEY);
    const media = await handle;
    const url = await media.objectUrl();

    handle.release();
    await vi.waitFor(() => expect(revoke).toHaveBeenCalledWith(url));
    revoke.mockRestore();
  });

  it("hands back the window's own blob for a ranged read, not a second one", async () => {
    cache = createMediaCache({
      storage: new MemoryStorageAdapter(),
      request: vi.fn(async () =>
        new Response(new TextEncoder().encode(BODY).slice(4, 10), {
          status: 206,
          headers: {
            "content-type": "video/mp4",
            "content-range": `bytes 4-9/${BODY.length}`,
          },
        }),
      ),
      logLevel: "silent",
    });

    const media = await cache.get(URL_KEY, { range: { fromBytes: 4, toBytes: 10 } });
    expect(media.src.startsWith("blob:")).toBe(true);
    expect(await media.objectUrl()).toBe(media.src);
  });
});

describe("src for a byte window", () => {
  it("requires the Blob APIs and says so when they are missing", () => {
    const original = URL.createObjectURL;
    // @ts-expect-error — simulating a runtime without the API.
    URL.createObjectURL = undefined;
    try {
      expect(() => blobSrcForWindow(new ArrayBuffer(4), "video/mp4", "a ranged read")).toThrow(
        /no URL\.createObjectURL/,
      );
    } finally {
      // Restore rather than `delete`: on Node this is an own property of
      // `URL`, so deleting it removes the native implementation for every
      // later test in the process.
      URL.createObjectURL = original;
    }
  });

  it("mints a blob over exactly the window it was given", async () => {
    const bytes = new TextEncoder().encode("0123456789").buffer as ArrayBuffer;
    const src = blobSrcForWindow(bytes.slice(2, 6), "application/octet-stream", "a ranged read");
    expect(src.startsWith("blob:")).toBe(true);
    expect(await (await fetch(src)).text()).toBe("2345");
    URL.revokeObjectURL(src);
  });
});

describe("destroy() is awaitable", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "mc-destroy-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  function fsCache() {
    return createMediaCache({
      storage: new FilesystemStorageAdapter({ directory: dir }),
      request: respondWith(BODY),
      logLevel: "silent",
    });
  }

  it("resolves only once the final index flush has landed", async () => {
    const cache = fsCache();
    await cache.get(URL_KEY);

    await cache.destroy();

    // The whole point: removing the directory immediately afterwards cannot
    // race a write. Without retries, a straggler surfaces as ENOTEMPTY.
    await rm(dir, { recursive: true, force: true });
    await mkdtemp(join(tmpdir(), "mc-destroy-")).then((d) => rm(d, { recursive: true }));
  });

  it("detaches synchronously, before the promise settles", async () => {
    // Memory-backed on purpose: this test keeps using the cache after tearing
    // it down, which would otherwise write files into `dir` behind the
    // teardown and make the removal above fail for an unrelated reason.
    const cache = createMediaCache({
      storage: new MemoryStorageAdapter(),
      request: respondWith(BODY),
      logLevel: "silent",
    });
    const seen: string[] = [];
    cache.on("cacheHit", () => seen.push("hit"));
    await cache.get(URL_KEY);
    const before = seen.length;

    const pending = cache.destroy();
    // Listeners are already gone even though the flush is still in flight, so
    // nothing can fire into a cache the caller believes is torn down.
    await cache.get(URL_KEY).catch(() => {});
    await pending;
    expect(seen.length).toBe(before);
  });

  it("is idempotent — a second call returns the same promise", async () => {
    const cache = fsCache();
    await cache.get(URL_KEY);

    const first = cache.destroy();
    const second = cache.destroy();
    expect(second).toBe(first);
    await first;
  });

  it("never rejects, so an un-awaited destroy() cannot go unhandled", async () => {
    const storage = new FilesystemStorageAdapter({ directory: dir });
    const cache = createMediaCache({ storage, request: respondWith(BODY), logLevel: "silent" });
    await cache.get(URL_KEY);

    // A flush that cannot write is a lost flush, not a crash in teardown.
    vi.spyOn(storage, "write").mockRejectedValue(new Error("disk gone"));
    await expect(cache.destroy()).resolves.toBeUndefined();
  });
});

describe("src resolution primitives", () => {
  it("does not mistake Node for the web", () => {
    // Node has `URL.createObjectURL`, so a feature test would say "web" here.
    // That mistake is the whole reason this helper exists.
    expect(typeof URL.createObjectURL).toBe("function");
    expect(isWebRuntime()).toBe(false);
  });

  it("encodes each path segment without mangling the separators", () => {
    expect(toFileUri("/tmp/my videos/a b.mp4")).toBe("file:///tmp/my%20videos/a%20b.mp4");
    expect(toFileUri("/tmp/a#b.mp4")).toBe("file:///tmp/a%23b.mp4");
  });

  it("leaves an already-schemed src alone", () => {
    // A streaming proxy URL or a path a `cacheWillRead` plugin rewrote.
    expect(toFileUri("https://cdn.example.com/a.mp4")).toBe("https://cdn.example.com/a.mp4");
    expect(toFileUri("file:///already/done.mp4")).toBe("file:///already/done.mp4");
  });

  it("passes through a relative path, which is not ours to interpret", () => {
    expect(toFileUri("relative/path.mp4")).toBe("relative/path.mp4");
  });
});
