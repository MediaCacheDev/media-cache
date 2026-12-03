import { describe, it, expect, vi } from "vitest";
import { MediaCache } from "../../media-cache.js";
import { MemoryStorageAdapter } from "../../storage/memory-storage.js";
import { mediaCacheByteSource, registerRangeDataSource, type ByteSourceFactory } from "../index.js";
import { JsMediaCache } from "../../react-native/js-media-cache.js";

const registered = (name: string) =>
  (globalThis as Record<symbol, Map<string, ByteSourceFactory> | undefined>)[Symbol.for("range-source.dataSources")]?.get(name);

const URL = "https://cdn.example.com/clip.webm";
const SIZE = 700 * 1024;
const body = new Uint8Array(SIZE).map((_, i) => (i * 31) % 251);

/** Serves byte ranges of `body`, counting the bytes it sends. */
function rangeFetcher(options: { delayMs?: number } = {}) {
  let sent = 0;
  const fn = vi.fn(async (_url: string, init?: RequestInit) => {
    const headers = { "Content-Length": String(SIZE), "Accept-Ranges": "bytes", ETag: '"v1"', "Content-Type": "video/webm" };
    if ((init?.method ?? "GET").toUpperCase() === "HEAD") return new Response(null, { status: 200, headers });
    if (options.delayMs) await new Promise((r) => setTimeout(r, options.delayMs));
    const range = ((init?.headers as Record<string, string> | undefined)?.["Range"] ?? "").match(/bytes=(\d+)-(\d*)/);
    const start = range ? Number(range[1]) : 0;
    const end = range && range[2] ? Math.min(Number(range[2]) + 1, SIZE) : SIZE;
    sent += end - start;
    return new Response(body.slice(start, end) as unknown as BodyInit, {
      status: range ? 206 : 200,
      headers: { ...headers, "Content-Length": String(end - start), "Content-Range": `bytes ${start}-${end - 1}/${SIZE}` },
    });
  });
  return { fn, sent: () => sent };
}

function setup(options?: { delayMs?: number }) {
  const fetcher = rangeFetcher(options);
  const cache = new MediaCache({ storage: new MemoryStorageAdapter(), request: fetcher.fn as never });
  return { cache, fetcher };
}

describe("mediaCacheByteSource", () => {
  it("opens with the file's size", async () => {
    const { cache } = setup();
    const source = mediaCacheByteSource(cache, URL);
    expect(await source.open!()).toMatchObject({ size: SIZE });
    source.close!();
    cache.destroy();
  });

  it("reads byte ranges, across chunks and to the end", async () => {
    const { cache } = setup();
    const source = mediaCacheByteSource(cache, URL);
    await source.open!();
    expect(await source.read(0, 1000)).toEqual(body.subarray(0, 1000));
    expect(await source.read(300_000, 400_000)).toEqual(body.subarray(300_000, 700_000));
    expect(await source.read(SIZE - 10, 100)).toEqual(body.subarray(SIZE - 10));
    expect((await source.read(SIZE, 100)).byteLength).toBe(0);
    source.close!();
    cache.destroy();
  });

  it("the entry reports the bytes read so far, and complete once all are", async () => {
    const { cache } = setup();
    const source = mediaCacheByteSource(cache, URL);
    await source.read(0, 1000);
    expect(cache.getMetadataSync(URL)).toMatchObject({ complete: false });
    expect(cache.getMetadataSync(URL)!.bytesReceived).toBeGreaterThanOrEqual(1000);
    expect(cache.getMetadataSync(URL)!.bytesReceived).toBeLessThan(SIZE);

    await source.read(0, SIZE);
    expect(cache.getMetadataSync(URL)).toMatchObject({ bytesReceived: SIZE, complete: true });
    source.close!();
    cache.destroy();
  });

  it("reads without open, as a player may", async () => {
    const { cache } = setup();
    const source = mediaCacheByteSource(cache, URL);
    expect(await source.read(5, 10)).toEqual(body.subarray(5, 15));
    source.close!();
    cache.destroy();
  });

  it("fetches each byte once, then reads from the cache", async () => {
    const { cache, fetcher } = setup();
    const first = mediaCacheByteSource(cache, URL);
    for (let offset = 0; offset < SIZE; offset += 128 * 1024) await first.read(offset, 128 * 1024);
    first.close!();
    const sent = fetcher.sent();
    expect(sent).toBe(SIZE);

    const again = mediaCacheByteSource(cache, URL);
    expect(await again.read(0, SIZE)).toEqual(body);
    expect(fetcher.sent()).toBe(sent);
    again.close!();
    cache.destroy();
  });

  it("rejects an aborted read with the signal's reason", async () => {
    const { cache } = setup({ delayMs: 200 });
    const source = mediaCacheByteSource(cache, URL);
    await source.open!();
    const controller = new AbortController();
    const read = source.read(400_000, 100_000, controller.signal);
    controller.abort(new DOMException("seeked away", "AbortError"));
    await expect(read).rejects.toMatchObject({ name: "AbortError" });
    source.close!();
    cache.destroy();
  });

  it("registers by name for range-source-web, sending the player's headers too", async () => {
    const { cache, fetcher } = setup();
    const unregister = registerRangeDataSource(cache, "mediacache", { headers: { "x-app": "1" } });
    const source = registered("mediacache")!(URL, { headers: { "x-token": "t" } });
    expect(await source.read(0, 10)).toEqual(body.subarray(0, 10));
    const sentHeaders = fetcher.fn.mock.calls.map(([, init]) => init?.headers as Record<string, string>);
    expect(sentHeaders.some((h) => h?.["x-app"] === "1" && h?.["x-token"] === "t")).toBe(true);
    source.close!();

    const replaced = registerRangeDataSource(cache, "mediacache");
    unregister();
    expect(registered("mediacache")).toBeDefined();
    replaced();
    expect(registered("mediacache")).toBeUndefined();
    cache.destroy();
  });

  it("registers a JsMediaCache where there is a page, and destroy unregisters it", async () => {
    const fetcher = rangeFetcher();
    const noPage = new JsMediaCache({ storage: new MemoryStorageAdapter(), request: fetcher.fn as never });
    expect(await noPage.registerRangeDataSource()).toBe(false);
    await noPage.destroy();

    vi.stubGlobal("document", { addEventListener() {}, removeEventListener() {}, visibilityState: "visible" });
    try {
      const cache = new JsMediaCache({ storage: new MemoryStorageAdapter(), request: fetcher.fn as never });
      expect(await cache.registerRangeDataSource("rn-web")).toBe(true);
      const source = registered("rn-web")!(URL);
      expect(await source.read(100, 10)).toEqual(body.subarray(100, 110));
      // What the facade reports for a streamed file is what the core reports.
      const entry = cache.getMetadataSync(URL)!;
      expect(entry.cachedBytes).toBeGreaterThanOrEqual(10);
      expect(entry).toMatchObject({ totalSize: SIZE, complete: false });
      source.close!();
      await cache.destroy();
      expect(registered("rn-web")).toBeUndefined();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("fails reads after close", async () => {
    const { cache } = setup();
    const source = mediaCacheByteSource(cache, URL);
    await source.read(0, 10);
    source.close!();
    await expect(source.read(0, 10)).rejects.toThrow("closed");
    cache.destroy();
  });
});
