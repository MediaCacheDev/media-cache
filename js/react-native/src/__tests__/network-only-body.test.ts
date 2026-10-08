/**
 * A network-only `get` writes nothing to the store: native holds the body
 * under the reply's `heldBody` token. These cover the JS side of that - reading
 * the body through JSI or the bridge, tying it to the result's lifetime, and
 * `cache.release(cacheKey)`.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as RN from "react-native";
const __mockNm = (RN as unknown as { __mockNm: Record<string, ReturnType<typeof vi.fn>> })
  .__mockNm;

import { NativeMediaCache } from "../native-media-cache";
import { __resetJSIInstallStateForTests, heldBodyTokenOf } from "../jsi-bridge";

type JsiGlobals = {
  __mc_readHeldBody?: (token: string) => ArrayBuffer;
  __mc_holdBody?: (token: string) => object;
};
const jsi = globalThis as JsiGlobals;

const heldReply = {
  src: "blob:abc?offset=0&size=5",
  fromCache: false,
  sizeBytes: 5,
  cacheKey: "https://cdn.test/live.json",
  heldBody: "token-1",
};

function bytes(text: string): ArrayBuffer {
  return new TextEncoder().encode(text).buffer as ArrayBuffer;
}

describe("NativeMediaCache - network-only results", () => {
  let cache: NativeMediaCache;

  beforeEach(async () => {
    for (const fn of Object.values(__mockNm)) {
      if (typeof fn === "function" && "mockClear" in fn) fn.mockClear();
    }
    delete jsi.__mc_readHeldBody;
    delete jsi.__mc_holdBody;
    __resetJSIInstallStateForTests();
    cache = await NativeMediaCache.create({ name: "network-only" });
  });

  function getHeld() {
    __mockNm.get.mockResolvedValueOnce(heldReply);
    return cache.get(heldReply.cacheKey);
  }

  afterEach(() => {
    delete jsi.__mc_readHeldBody;
    delete jsi.__mc_holdBody;
  });

  it("keeps the native src and leaves the token off the result", async () => {
    const result = await getHeld();
    expect(result).toEqual({
      src: heldReply.src,
      fromCache: false,
      sizeBytes: 5,
      cacheKey: heldReply.cacheKey,
      data: expect.any(Function),
      text: expect.any(Function),
      json: expect.any(Function),
    });
    expect(result).not.toHaveProperty("heldBody");
  });

  it("reads the body through JSI when the host fn is installed", async () => {
    const read = vi.fn(() => bytes('{"live":true}'));
    jsi.__mc_readHeldBody = read;
    const result = await getHeld();
    await expect(result!.json()).resolves.toEqual({ live: true });
    expect(read).toHaveBeenCalledWith("token-1");
    expect(__mockNm.readBytes).not.toHaveBeenCalled();
    expect(__mockNm.readHeldBody).not.toHaveBeenCalled();
  });

  it("falls back to the base64 bridge without JSI", async () => {
    __mockNm.readHeldBody.mockResolvedValueOnce(btoa("hello"));
    const result = await getHeld();
    await expect(result!.text()).resolves.toBe("hello");
    expect(__mockNm.readHeldBody).toHaveBeenCalledWith("token-1");
    expect(__mockNm.readBytes).not.toHaveBeenCalled();
  });

  it("surfaces a released body as a rejection", async () => {
    __mockNm.readHeldBody.mockRejectedValueOnce(new Error("network-only body was released: token-1"));
    const result = await getHeld();
    await expect(result!.data()).rejects.toThrow(/released/);
  });

  it("ties the body to the result through a hidden keeper", async () => {
    const keeper = {};
    const hold = vi.fn(() => keeper);
    jsi.__mc_holdBody = hold;
    const result = await getHeld();
    expect(hold).toHaveBeenCalledWith("token-1");
    const held = result as unknown as Record<symbol, unknown>;
    expect(Object.getOwnPropertySymbols(result).map((s) => held[s])).toContain(keeper);
    expect(Object.keys(result!)).toEqual(["src", "fromCache", "sizeBytes", "cacheKey", "data", "text", "json"]);
  });

  it("holds no keeper without JSI, but still knows its token", async () => {
    const result = await getHeld();
    expect(Object.getOwnPropertySymbols(result)).toHaveLength(1);
    expect(heldBodyTokenOf(result)).toBe("token-1");
  });

  it("handle.release() frees only that handle's body", async () => {
    __mockNm.get.mockResolvedValueOnce(heldReply);
    const handle = cache.get(heldReply.cacheKey);
    await handle;
    handle.release();
    expect(__mockNm.releaseHeldBody).toHaveBeenCalledWith("token-1");
    expect(__mockNm.releaseHeldBodies).not.toHaveBeenCalled();
  });

  it("handle.release() before the fetch settles frees the body as it arrives", async () => {
    let reply!: (value: typeof heldReply) => void;
    __mockNm.get.mockReturnValueOnce(new Promise((r) => (reply = r)));
    const handle = cache.get(heldReply.cacheKey);
    handle.release();
    expect(__mockNm.releaseHeldBody).not.toHaveBeenCalled();
    reply(heldReply);
    await handle;
    expect(__mockNm.releaseHeldBody).toHaveBeenCalledWith("token-1");
  });

  it("handle.release() on a stored result calls nothing native", async () => {
    __mockNm.get.mockResolvedValueOnce({ src: "/cache/a.bin", fromCache: true, sizeBytes: 3, cacheKey: "a" });
    const handle = cache.get("https://cdn.test/a.bin");
    await handle;
    handle.release();
    expect(__mockNm.releaseHeldBody).not.toHaveBeenCalled();
  });

  it("release(key) frees the bodies native holds for that key", async () => {
    await cache.release(heldReply.cacheKey);
    expect(__mockNm.releaseHeldBodies).toHaveBeenCalledWith(42, heldReply.cacheKey);
  });

  it("a stored result still reads through readBytes", async () => {
    __mockNm.get.mockResolvedValueOnce({ src: "/cache/a.bin", fromCache: true, sizeBytes: 3, cacheKey: "a" });
    __mockNm.readBytes.mockResolvedValueOnce(btoa("abc"));
    const result = await cache.get("https://cdn.test/a.bin");
    await expect(result!.text()).resolves.toBe("abc");
    expect(__mockNm.readBytes).toHaveBeenCalledWith(42, "a");
    expect(__mockNm.readHeldBody).not.toHaveBeenCalled();
  });
});
