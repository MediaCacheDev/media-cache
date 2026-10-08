import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { MediaCache } from "../media-cache.js";
import { connectSignedUrlBridge } from "../sw-register.js";
import { MemoryStorageAdapter } from "../storage/memory-storage.js";

/** Minimal stand-in for `navigator.serviceWorker` (an EventTarget). */
class FakeServiceWorkerContainer {
  private listeners = new Set<(e: MessageEvent) => void>();
  addEventListener(type: string, cb: (e: MessageEvent) => void): void {
    if (type === "message") this.listeners.add(cb);
  }
  removeEventListener(type: string, cb: (e: MessageEvent) => void): void {
    if (type === "message") this.listeners.delete(cb);
  }
  get listenerCount(): number {
    return this.listeners.size;
  }
  dispatch(event: { data: unknown; ports: MessagePort[] }): void {
    for (const l of this.listeners) l(event as unknown as MessageEvent);
  }
}

/** Simulate the SW asking the page to resolve `cacheKey`; resolve with the reply. */
function askPage(
  sw: FakeServiceWorkerContainer,
  cacheKey: string,
  scope: "item" | "cache",
): Promise<{ url?: string; expiresAt?: number; error?: string }> {
  const channel = new MessageChannel();
  const reply = new Promise<{ url?: string; expiresAt?: number; error?: string }>(
    (resolve) => {
      channel.port1.onmessage = (e) => resolve(e.data as never);
    },
  );
  sw.dispatch({
    data: { type: "media-cache:resolve-signed-url", cacheKey, scope },
    ports: [channel.port2],
  });
  return reply;
}

describe("connectSignedUrlBridge (SW→page client round-trip)", () => {
  let sw: FakeServiceWorkerContainer;

  beforeEach(() => {
    sw = new FakeServiceWorkerContainer();
    Object.defineProperty(globalThis, "navigator", {
      value: { serviceWorker: sw },
      configurable: true,
      writable: true,
    });
  });

  afterEach(() => {
    Object.defineProperty(globalThis, "navigator", {
      value: undefined,
      configurable: true,
      writable: true,
    });
  });

  it("runs the per-key (item-scoped) resolver", async () => {
    const cache = new MediaCache({
      storage: new MemoryStorageAdapter(),
      resolveSignedUrl: async (k) => ({ url: `cache://${k}` }),
    });
    cache._registerSignedUrlResolver("video:item", async (k) => ({
      url: `item://${k}`,
      expiresAt: 456,
    }));
    connectSignedUrlBridge(cache);

    expect(await askPage(sw, "video:item", "item")).toEqual({
      url: "item://video:item",
      expiresAt: 456,
    });
    cache.destroy();
  });

  it("item scope does NOT fall back to the cache-level resolver", async () => {
    const cache = new MediaCache({
      storage: new MemoryStorageAdapter(),
      resolveSignedUrl: async (k) => ({ url: `cache://${k}` }),
    });
    connectSignedUrlBridge(cache);

    // No per-key resolver registered for this item key → no-resolver.
    expect(await askPage(sw, "video:unknown", "item")).toEqual({
      error: "no-resolver",
    });
    cache.destroy();
  });

  it("cache scope uses the cache-level resolver", async () => {
    const cache = new MediaCache({
      storage: new MemoryStorageAdapter(),
      resolveSignedUrl: async (k) => ({ url: `cache://${k}`, expiresAt: 789 }),
    });
    connectSignedUrlBridge(cache);

    expect(await askPage(sw, "video:any", "cache")).toEqual({
      url: "cache://video:any",
      expiresAt: 789,
    });
    cache.destroy();
  });

  it("cache scope still prefers a per-key resolver when one exists", async () => {
    const cache = new MediaCache({
      storage: new MemoryStorageAdapter(),
      resolveSignedUrl: async (k) => ({ url: `cache://${k}` }),
    });
    cache._registerSignedUrlResolver("video:both", async (k) => ({
      url: `item://${k}`,
    }));
    connectSignedUrlBridge(cache);

    expect(await askPage(sw, "video:both", "cache")).toMatchObject({
      url: "item://video:both",
    });
    cache.destroy();
  });

  it("replies with an error when no resolver is configured at all", async () => {
    const cache = new MediaCache({ storage: new MemoryStorageAdapter() });
    connectSignedUrlBridge(cache);

    expect(await askPage(sw, "video:none", "cache")).toEqual({
      error: "no-resolver",
    });
    cache.destroy();
  });

  it("propagates resolver errors as an error reply", async () => {
    const cache = new MediaCache({
      storage: new MemoryStorageAdapter(),
      resolveSignedUrl: async () => {
        throw new Error("backend down");
      },
    });
    connectSignedUrlBridge(cache);

    const reply = await askPage(sw, "video:err", "cache");
    expect(reply.error).toContain("backend down");
    cache.destroy();
  });

  it("the unsubscribe function removes the message listener", () => {
    const cache = new MediaCache({ storage: new MemoryStorageAdapter() });
    const off = connectSignedUrlBridge(cache);
    expect(sw.listenerCount).toBe(1);
    off();
    expect(sw.listenerCount).toBe(0);
    cache.destroy();
  });

  it("is a no-op when Service Workers are unavailable", () => {
    Object.defineProperty(globalThis, "navigator", {
      value: undefined,
      configurable: true,
      writable: true,
    });
    const cache = new MediaCache({ storage: new MemoryStorageAdapter() });
    const off = connectSignedUrlBridge(cache);
    expect(typeof off).toBe("function");
    off();
    cache.destroy();
  });
});

describe("cache._resolveSignedUrlForKey precedence", () => {
  it("item scope uses only the per-key resolver", async () => {
    const cache = new MediaCache({
      storage: new MemoryStorageAdapter(),
      resolveSignedUrl: async (k) => ({ url: `cache://${k}` }),
    });
    cache._registerSignedUrlResolver("k1", async (k) => ({ url: `item://${k}` }));

    expect(await cache._resolveSignedUrlForCacheKey("k1", "item")).toMatchObject({
      url: "item://k1",
    });
    expect(await cache._resolveSignedUrlForCacheKey("k2", "item")).toBeNull();
    cache.destroy();
  });

  it("cache scope falls back to the cache-level resolver", async () => {
    const cache = new MediaCache({
      storage: new MemoryStorageAdapter(),
      resolveSignedUrl: async (k) => ({ url: `cache://${k}` }),
    });
    expect(await cache._resolveSignedUrlForCacheKey("k3", "cache")).toMatchObject({
      url: "cache://k3",
    });
    cache.destroy();
  });
});
