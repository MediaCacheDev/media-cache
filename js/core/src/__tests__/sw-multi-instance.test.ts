import { describe, it, expect, vi, beforeEach } from "vitest";
import type { SWHandlerConfig } from "../sw/types.js";

// Minimal SW mock to allow handler creation without a real ServiceWorkerGlobalScope
const swListeners: Record<string, Function[]> = {};
const mockSelf = {
  addEventListener: (type: string, fn: Function) => {
    (swListeners[type] ??= []).push(fn);
  },
  clients: { claim: vi.fn() },
};
Object.assign(globalThis, { self: mockSelf });

// Minimal mock for Cache API used by the handler
const cacheStore = new Map<string, Response>();
const mockCaches = {
  open: vi.fn(async (_name: string) => ({
    match: vi.fn(async (url: string) => cacheStore.get(url) ?? null),
  })),
};
Object.assign(globalThis, { caches: mockCaches });

// Stub global fetch for network fallback
const networkFetch = vi.fn<typeof fetch>(async () => new Response("network", { status: 200 }));
vi.stubGlobal("fetch", networkFetch);

// Import after mocking globals
const { createMediaCacheSWHandler } = await import("../sw/handler.js");
const { cacheKeyToUrl } = await import("../sw/key-to-url.js");

function makeFetchEvent(
  url: string,
  method = "GET",
  headers: Record<string, string> = {},
) {
  const result: { event: any; responsePromise: Promise<Response> | null } = {
    event: null,
    responsePromise: null,
  };
  result.event = {
    request: new Request(url, { method, headers }),
    respondWith(p: Promise<Response>) {
      result.responsePromise = p;
    },
    waitUntil(_p: Promise<any>) {},
  };
  return result;
}

describe("SW multi-instance routing", () => {
  beforeEach(() => {
    cacheStore.clear();
    mockCaches.open.mockClear();
    networkFetch.mockClear();
    networkFetch.mockResolvedValue(new Response("network", { status: 200 }));
  });

  it("single-instance (no instances map) works unchanged", async () => {
    const handler = createMediaCacheSWHandler({
      cacheName: "mc-default",
    });

    const cacheKey = "https://cdn.example.com/img.jpg";
    cacheStore.set(cacheKeyToUrl(cacheKey), new Response("cached-data"));

    const fe = makeFetchEvent(cacheKey);
    handler(fe.event as any);

    expect(fe.responsePromise).not.toBeNull();
    const resp = await fe.responsePromise!;
    expect(await resp.text()).toBe("cached-data");
    expect(mockCaches.open).toHaveBeenCalledWith("mc-default");
  });

  it("with no config reads the CacheApiStorageAdapter's default bucket", async () => {
    const handler = createMediaCacheSWHandler();

    const cacheKey = "https://cdn.example.com/img.jpg";
    cacheStore.set(cacheKeyToUrl(cacheKey), new Response("cached-data"));

    const fe = makeFetchEvent(cacheKey);
    handler(fe.event as any);

    const resp = await fe.responsePromise!;
    expect(await resp.text()).toBe("cached-data");
    expect(mockCaches.open).toHaveBeenCalledWith("mediacache");
  });

  it("request without __mc uses top-level config", async () => {
    const handler = createMediaCacheSWHandler({
      cacheName: "mc-default",
      instances: {
        images: { cacheName: "mc-images" },
      },
    });

    const cacheKey = "https://cdn.example.com/file.bin";
    cacheStore.set(cacheKeyToUrl(cacheKey), new Response("default-cache"));

    const fe = makeFetchEvent(cacheKey);
    handler(fe.event as any);

    expect(fe.responsePromise).not.toBeNull();
    const resp = await fe.responsePromise!;
    expect(await resp.text()).toBe("default-cache");
    expect(mockCaches.open).toHaveBeenCalledWith("mc-default");
  });

  it("request with __mc=images routes to instances.images config", async () => {
    const handler = createMediaCacheSWHandler({
      cacheName: "mc-default",
      instances: {
        images: { cacheName: "mc-images" },
      },
    });

    const cacheKey = "https://cdn.example.com/photo.jpg";
    cacheStore.set(cacheKeyToUrl(cacheKey), new Response("image-data"));

    const fe = makeFetchEvent(`${cacheKey}?__mc=images`);
    handler(fe.event as any);

    expect(fe.responsePromise).not.toBeNull();
    const resp = await fe.responsePromise!;
    expect(await resp.text()).toBe("image-data");
    expect(mockCaches.open).toHaveBeenCalledWith("mc-images");
  });

  it("request with __mc=video routes to instances.video storage", async () => {
    const videoStorage = {
      read: vi.fn(async (cacheKey: string) =>
        cacheKey === "https://cdn.example.com/clip.mp4"
          ? new Uint8Array([1, 2, 3]).buffer
          : null,
      ),
    };

    const handler = createMediaCacheSWHandler({
      cacheName: "mc-default",
      instances: {
        video: { cacheName: "mc-video", storage: videoStorage },
      },
    });

    const fe = makeFetchEvent("https://cdn.example.com/clip.mp4?__mc=video");
    handler(fe.event as any);

    expect(fe.responsePromise).not.toBeNull();
    const resp = await fe.responsePromise!;
    expect(resp.status).toBe(200);
    const buf = await resp.arrayBuffer();
    expect(new Uint8Array(buf)).toEqual(new Uint8Array([1, 2, 3]));
    expect(videoStorage.read).toHaveBeenCalledWith("https://cdn.example.com/clip.mp4");
  });

  it("unknown __mc value falls back to top-level config", async () => {
    const handler = createMediaCacheSWHandler({
      cacheName: "mc-default",
      instances: {
        images: { cacheName: "mc-images" },
      },
    });

    const fe = makeFetchEvent("https://cdn.example.com/file.bin?__mc=unknown");
    handler(fe.event as any);

    expect(fe.responsePromise).not.toBeNull();
    const resp = await fe.responsePromise!;
    expect(await resp.text()).toBe("network");
    expect(mockCaches.open).toHaveBeenCalledWith("mc-default");
  });

  it("__mc is stripped before resolveKey runs", async () => {
    const resolveKey = vi.fn((url: string) => new URL(url).pathname);

    const handler = createMediaCacheSWHandler({
      cacheName: "mc-default",
      instances: {
        images: { cacheName: "mc-images", resolveKey },
      },
    });

    const fe = makeFetchEvent("https://cdn.example.com/photo.jpg?__mc=images");
    handler(fe.event as any);
    await fe.responsePromise;

    expect(resolveKey).toHaveBeenCalledWith("https://cdn.example.com/photo.jpg");
  });

  it("urlPatterns filter still applies for requests without __mc", async () => {
    const handler = createMediaCacheSWHandler({
      cacheName: "mc-default",
      urlPatterns: [/^https:\/\/cdn\.example\.com/],
      instances: {
        images: { cacheName: "mc-images" },
      },
    });

    const fe = makeFetchEvent("https://api.example.com/data");
    handler(fe.event as any);
    expect(fe.responsePromise).toBeNull();
  });

  it("__mc bypasses urlPatterns filter (instance routing takes priority)", async () => {
    const handler = createMediaCacheSWHandler({
      cacheName: "mc-default",
      urlPatterns: [/^https:\/\/cdn\.example\.com/],
      instances: {
        images: { cacheName: "mc-images" },
      },
    });

    const cacheKey = "https://other-cdn.example.com/photo.jpg";
    cacheStore.set(cacheKeyToUrl(cacheKey), new Response("from-images"));

    const fe = makeFetchEvent(`${cacheKey}?__mc=images`);
    handler(fe.event as any);

    expect(fe.responsePromise).not.toBeNull();
    const resp = await fe.responsePromise!;
    expect(await resp.text()).toBe("from-images");
    expect(mockCaches.open).toHaveBeenCalledWith("mc-images");
  });

  it("instance inherits top-level resolveKey when not overridden", async () => {
    const topResolveKey = vi.fn((url: string) => new URL(url).pathname);

    const handler = createMediaCacheSWHandler({
      cacheName: "mc-default",
      resolveKey: topResolveKey,
      instances: {
        images: { cacheName: "mc-images" },
      },
    });

    const fe = makeFetchEvent("https://cdn.example.com/photo.jpg?__mc=images");
    handler(fe.event as any);
    await fe.responsePromise;

    expect(topResolveKey).toHaveBeenCalledWith("https://cdn.example.com/photo.jpg");
  });

  it("network fallback uses clean URL (without __mc)", async () => {
    const handler = createMediaCacheSWHandler({
      cacheName: "mc-default",
      instances: {
        images: { cacheName: "mc-images" },
      },
    });

    const fe = makeFetchEvent("https://cdn.example.com/miss.jpg?__mc=images");
    handler(fe.event as any);

    expect(fe.responsePromise).not.toBeNull();
    await fe.responsePromise;
    expect(networkFetch).toHaveBeenCalled();
    const calledRequest = networkFetch.mock.calls[0][0] as Request;
    expect(calledRequest.url).toBe("https://cdn.example.com/miss.jpg");
  });
});
