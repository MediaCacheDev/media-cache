// @vitest-environment jsdom
/**
 * On the web the JS engine hands out `blob:` srcs (without a Service Worker),
 * and the facade's two release calls revoke them: `handle.release()` its own,
 * `cache.release(cacheKey)` every one minted for the key.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { JsMediaCache } from "../js-media-cache.js";
import { MemoryStorageAdapter } from "../../storage/memory-storage.js";

const URL_A = "https://cdn.test/a.bin";
const BODY = new TextEncoder().encode("release-me");

describe("JsMediaCache - releasing blob srcs on the web", () => {
  let minted = 0;
  let revoke: ReturnType<typeof vi.fn>;
  let cache: JsMediaCache;

  beforeEach(() => {
    minted = 0;
    revoke = vi.fn();
    URL.createObjectURL = vi.fn(() => `blob:test/${++minted}`);
    URL.revokeObjectURL = revoke as unknown as typeof URL.revokeObjectURL;
    cache = new JsMediaCache({
      storage: new MemoryStorageAdapter(),
      request: async () => new Response(BODY as BodyInit, { status: 200 }),
    });
  });

  afterEach(() => cache.destroy());

  it("serves a blob src", async () => {
    const result = await cache.get(URL_A);
    expect(result.src).toMatch(/^blob:test\//);
  });

  it("handle.release() revokes that handle's blob", async () => {
    const handle = cache.get(URL_A);
    const { src } = await handle;
    handle.release();
    expect(revoke).toHaveBeenCalledWith(src);
  });

  it("cache.release(key) revokes every blob handed out for the key", async () => {
    const first = await cache.get(URL_A);
    const second = await cache.get(URL_A);
    await cache.release(first.cacheKey);
    expect(revoke).toHaveBeenCalledWith(first.src);
    expect(revoke).toHaveBeenCalledWith(second.src);
  });

  it("cache.release(key) leaves other keys alone", async () => {
    const result = await cache.get(URL_A);
    await cache.release("https://cdn.test/other.bin");
    expect(revoke).not.toHaveBeenCalledWith(result.src);
  });
});
